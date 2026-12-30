import { spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as path from "node:path";
import type {
	AssistantMessageEventStream,
	Context,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { AcpSubprocessClient, redactSecrets } from "./acp/client";
import { addUserAcpServer } from "./config/add";
import { ensureDefaultAcpConfig } from "./config/defaults";
import { expandLeadingTilde, resolveLaunchSpec } from "./config/interpolate";
import { checkProjectServerId, getProjectAcpConfigPath, getUserAcpConfigPath, loadAcpConfig } from "./config/load";
import { resolveEffectiveTransportMode, usesMcpUrlPlaceholder, validateServerId } from "./config/schema";
import { AcpDiagnostics } from "./diagnostics";
import { McpToolBridge } from "./mcp/bridge";
import { buildProviderModels, discoverAcpModels } from "./provider/discovery";
import { AcpRuntimePool } from "./provider/runtime-pool";
import { createAcpStreamSimple } from "./provider/stream";
import { AcpQuotaReader } from "./provider/usage";
import type { AcpSessionHost } from "./session/host";
import { stableStringify } from "./session/reconcile";
import { StepWriter } from "./session/step-writer";
import type { AcpDiscoveredServer, AcpServerConfig, AcpServerMetadata, HostBindings, LoadedAcpConfig } from "./types";
const AUTH_CREDENTIAL_EXPIRES = 4_102_444_800_000;
const ENABLED_SENTINEL = "omp-acp:enabled";
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/g;
const ACP_ACTIONS = [
	{ name: "status", description: "Show server status and configuration paths" },
	{ name: "add", usage: " [id]", description: "Add a server to this profile" },
	{ name: "reload", description: "Reload configuration and refresh models" },
	{ name: "doctor", usage: " [id]", description: "Check one server or all enabled servers" },
	{ name: "usage", usage: " [id]", description: "Show one ACP server's quota or why it is unavailable" },
];
const ACP_USAGE = `/acp [${ACP_ACTIONS.map(({ name, usage = "" }) => name + usage).join(" | ")}]`;

function completeAcpArgs(prefix: string, configs: ReadonlyMap<string, AcpServerConfig>) {
	const [action, id, extra] = prefix.trimStart().toLowerCase().split(/\s+/, 3);
	if (id === undefined) {
		const matches = ACP_ACTIONS
			.filter(({ name }) => name.startsWith(action))
			.map(({ name, usage = "", description }) => ({
				value: `${name} `,
				label: name,
				description,
				hint: name.slice(action.length) + usage || undefined,
			}));
		return matches.length ? matches : null;
	}
	if ((action !== "doctor" && action !== "usage") || extra !== undefined) return null;

	// OMP replaces the entire argument prefix, not just the server ID.
	const matches = [...configs]
		.filter(([key, config]) => config.enabled !== false && key.startsWith(id))
		.filter(([, config]) => action !== "usage" || config.usage?.enabled)
		.map(([key, config]) => ({ value: `${action} ${key} `, label: key, description: config.name }));
	return matches.length ? matches : null;
}

function parseCommandArgs(text: string): string[] | undefined {
	const value = text.trim();
	if (!value) return [];
	if (!value.startsWith("[")) return /["']/.test(value) ? undefined : value.split(/\s+/);
	try {
		const args: unknown = JSON.parse(value);
		if (Array.isArray(args) && args.every(arg => typeof arg === "string" && !arg.includes("\0"))) return args;
	} catch {
		// Avoid printing arguments, which may contain secrets.
	}
	return undefined;
}

function resolveCommandBinary(command: string): string | null {
	const expanded = expandLeadingTilde(command);
	if (expanded.includes(path.sep) || path.isAbsolute(expanded)) {
		return fsSync.existsSync(expanded) ? expanded : null;
	}
	return Bun.which(expanded);
}

interface InFlightDiscovery {
	config: AcpServerConfig;
	epoch: number;
	controller: AbortController;
	promise: Promise<readonly ProviderModelConfig[]>;
}

interface ActiveProbe {
	controller: AbortController;
	promise: Promise<unknown>;
}

export class AcpProviderManager {
	readonly #hostBindings: HostBindings;
	readonly #configs = new Map<string, AcpServerConfig>();
	readonly #configDigests = new Map<string, string>();
	readonly #registeredIds = new Set<string>();
	readonly #metadata = new Map<string, AcpServerMetadata>();
	readonly #models = new Map<string, ProviderModelConfig[]>();
	readonly #hosts = new Map<string, Set<AcpSessionHost>>();
	readonly #pools = new Map<string, AcpRuntimePool>();
	readonly #closingPools = new Set<Promise<void>>();
	readonly #epochs = new Map<string, number>();
	readonly #inFlightDiscoveries = new Map<string, InFlightDiscovery>();
	readonly #activeDoctorProbes = new Map<string, Set<ActiveProbe>>();
	readonly #quotaReaders = new Map<string, AcpQuotaReader>();
	#quotaUI?: ExtensionContext["ui"];
	readonly #diagnostics = new Map<string, AcpDiagnostics>();

	#pi: ExtensionAPI | undefined;
	#cwd: string;
	#warnings: string[] = [];
	#sources: string[] = [];
	#shuttingDown = false;

	constructor(hostBindings: HostBindings, cwd = process.cwd()) {
		this.#hostBindings = hostBindings;
		this.#cwd = cwd;
	}

	async initialize(pi: ExtensionAPI, cwd = this.#cwd): Promise<void> {
		this.#pi = pi;
		this.#cwd = cwd;
		this.#shuttingDown = false;
		const agentDir = this.#hostBindings.getAgentDir();
		await ensureDefaultAcpConfig(agentDir);

		const loaded = await loadAcpConfig({ agentDir, cwd: this.#cwd });
		await this.#applyLoadedConfig(loaded);

		pi.registerCommand("acp", {
			description: "Manage ACP providers, check quota or diagnose a connection",
			getArgumentCompletions: prefix => completeAcpArgs(prefix, this.#configs),
			handler: async (args, ctx) => {
				await this.handleCommand(args, ctx);
			},
		});

		const bindIndicators = (_event: unknown, ctx: ExtensionContext) => {
			this.#quotaUI = ctx.hasUI ? ctx.ui : undefined;
			for (const id of this.#quotaReaders.keys()) this.#renderQuota(id);
		};
		pi.on("session_start", bindIndicators);
		pi.on("session_switch", bindIndicators);
		pi.on("session_shutdown", async () => {
			await this.closeAll();
		});
	}

	streamSimple(
		model: Model,
		context: Context,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const serverId = model.provider;
		const config = this.#configs.get(serverId);
		if (this.#shuttingDown || !config || config.enabled === false) {
			const stream = this.#hostBindings.createStream();
			const writer = new StepWriter(model, stream, this.#hostBindings.calculateCost);
			writer.fail(new Error(`ACP provider "${serverId}" is not configured or is disabled in acp.yml`));
			return stream;
		}

		const epoch = this.#getEpoch(serverId);
		const diagnostics = this.#diagnostics.get(serverId);
		const runtimePool = config.runtime?.reuse === true ? this.#getOrCreatePool(serverId, config) : undefined;
		const handler = createAcpStreamSimple({
			serverId,
			config,
			hostBindings: this.#hostBindings,
			runtimePool,
			diagnostics,
			getMetadata: () =>
				this.#isConfigEpochCurrent(serverId, config, epoch) ? this.#metadata.get(serverId) : undefined,
			onMetadataUpdate: (meta) => {
				if (!this.#isConfigEpochCurrent(serverId, config, epoch)) {
					diagnostics?.record("reason.stale_metadata");
					return;
				}
				this.#metadata.set(serverId, meta);
			},
			onHostCreated: (host) => {
				this.#trackHost(serverId, host);
				if (!this.#isConfigEpochCurrent(serverId, config, epoch)) {
					void host.dispose().catch(() => undefined);
				}
			},
			onHostDisposed: (host) => this.#untrackHost(serverId, host),
		});

		return handler(model, context, options);
	}

	async fetchModels(serverId: string): Promise<readonly ProviderModelConfig[]> {
		const config = this.#configs.get(serverId);
		if (this.#shuttingDown || !config || config.enabled === false) {
			return [];
		}

		const epoch = this.#getEpoch(serverId);
		const diagnostics = this.#diagnostics.get(serverId);
		const existing = this.#inFlightDiscoveries.get(serverId);
		if (existing) {
			if (existing.config === config && existing.epoch === epoch && !existing.controller.signal.aborted) {
				diagnostics?.record("discovery.join");
				return existing.promise;
			}
			this.#inFlightDiscoveries.delete(serverId);
			if (!existing.controller.signal.aborted) {
				existing.controller.abort(new Error(`ACP discovery invalidated for "${serverId}"`));
			}
		}

		const controller = new AbortController();
		const entry: InFlightDiscovery = {
			config,
			epoch,
			controller,
			promise: Promise.resolve([]),
		};
		const promise = (async (): Promise<readonly ProviderModelConfig[]> => {
			try {
				const result = await discoverAcpModels(
					serverId,
					config,
					this.#hostBindings.getAgentDir(),
					this.#cwd,
					{ signal: controller.signal, diagnostics },
				);
				if (this.#isDiscoveryStale(serverId, config, epoch, controller.signal)) {
					diagnostics?.record("reason.stale_metadata");
					return [];
				}
				if (!result.metadata.lastDiscoveryError) {
					this.#metadata.set(serverId, result.metadata);
					this.#models.set(serverId, result.models);
					return result.models;
				}
				const existingMeta = this.#metadata.get(serverId);
				if (!existingMeta || existingMeta.lastDiscoveryError) {
					this.#metadata.set(serverId, result.metadata);
					this.#models.set(serverId, result.models);
					return result.models;
				}
				return this.#models.get(serverId) ?? result.models;
			} finally {
				if (this.#inFlightDiscoveries.get(serverId) === entry) {
					this.#inFlightDiscoveries.delete(serverId);
				}
			}
		})();
		entry.promise = promise;
		this.#inFlightDiscoveries.set(serverId, entry);
		return promise;
	}

	async login(serverId: string, callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
		const config = this.#configs.get(serverId);
		if (!config) {
			throw new Error(`Unknown ACP provider "${serverId}"`);
		}

		if (config.loginArgs && config.loginArgs.length > 0) {
			return this.#loginViaCli(serverId, config, callbacks);
		}
		return this.#loginViaAcpRpc(serverId, config, callbacks);
	}

	async reload(cwd = this.#cwd): Promise<LoadedAcpConfig> {
		const startedAt = Date.now();
		this.#cwd = cwd;
		const loaded = await loadAcpConfig({
			agentDir: this.#hostBindings.getAgentDir(),
			cwd: this.#cwd,
		});
		await this.#applyLoadedConfig(loaded);
		const elapsedMs = Math.max(0, Date.now() - startedAt);
		for (const diag of this.#diagnostics.values()) {
			diag.record("config.reload", elapsedMs);
		}
		return loaded;
	}

	async handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const tokens = args.trim().split(/\s+/).filter(Boolean);
		const sub = (tokens[0] ?? "status").toLowerCase();

		if (sub === "add" && tokens.length <= 2) {
			await this.#addServer(tokens[1], ctx);
			return;
		}

		if (sub === "status") {
			const text = this.formatStatus(ctx.cwd, ctx.modelRegistry);
			const hasWarnings = this.#warnings.length > 0 ||
				[...this.#metadata.values()].some((m) => Boolean(m.lastDiscoveryError));
			ctx.ui.notify(text, hasWarnings ? "warning" : "info");
			return;
		}

		if (sub === "reload") {
			const loaded = await this.reload(ctx.cwd);
			await ctx.modelRegistry.refreshRuntimeProviders("online");
			const enabledCount = [...loaded.servers.values()].filter((s) => s.enabled !== false).length;
			const lines = [`Reloaded ACP providers (${enabledCount} enabled).`];
			if (loaded.warnings.length > 0) {
				lines.push("Warnings:");
				for (const warning of loaded.warnings) {
					lines.push(`  - ${warning}`);
				}
			}
			ctx.ui.notify(lines.join("\n"), loaded.warnings.length > 0 ? "warning" : "info");
			return;
		}

		if (sub === "usage" && tokens.length <= 2) {
			const current = ctx.model?.provider;
			let id = tokens[1];
			if (!id && current && this.#quotaReaders.has(current)) id = current;
			if (!id && this.#quotaReaders.size === 1) id = [...this.#quotaReaders.keys()][0];
			const reader = this.#quotaReaders.get(id);
			if (!reader) {
				const choices = [...this.#quotaReaders.keys()].join(", ");
				ctx.ui.notify(choices ? `Choose a quota-enabled server: /acp usage <id> (${choices})` :
					"No quota readers enabled. Set usage.enabled: true in your user acp.yml.", "warning");
				return;
			}
			const report = await reader.read();
			if (this.#quotaReaders.get(reader.provider.id) === reader) {
				ctx.ui.notify(`ACP ${id} · ${reader.describe(true)}`, report ? "info" : "warning");
			}
			return;
		}

		if (sub === "doctor") {
			const targetId = tokens[1];
			const report = await this.runDoctor(targetId, ctx.cwd);
			ctx.ui.notify(report.text, report.ok ? "info" : "warning");
			return;
		}

		ctx.ui.notify(`Usage: ${ACP_USAGE}`, "info");
	}

	async #addServer(suppliedId: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
		const { ui, modelRegistry } = ctx;
		const agentDir = this.#hostBindings.getAgentDir();
		const file = getUserAcpConfigPath(agentDir);
		if (!ctx.hasUI) {
			ui.notify(`Adding a server requires interactive OMP. Edit ${file} and run /acp reload or /restart.`, "warning");
			return;
		}

		const id = suppliedId ?? (await ui.input("ACP provider ID", "e.g. local-agent"))?.trim();
		if (id === undefined) return;
		const invalidId = validateServerId(id);
		if (invalidId) {
			ui.notify(`Invalid ACP provider ID: ${invalidId}`, "error");
			return;
		}
		if (this.#configs.has(id) || modelRegistry.hasProvider(id)) {
			ui.notify(`Provider "${id}" already exists. Choose another ID.`, "error");
			return;
		}
		const command = (await ui.input("ACP executable (without arguments)", "Command on PATH or absolute path"))?.trim();
		if (command === undefined) return;
		if (!command || command.includes("\0")) {
			ui.notify("Enter an executable name or path.", "error");
			return;
		}
		const rawArgs = await ui.input("Arguments (Enter for none, no secrets)", 'acp --stdio or ["--name","two words"]');
		if (rawArgs === undefined) return;
		const args = parseCommandArgs(rawArgs);
		if (!args) {
			ui.notify('Use space-separated arguments or a JSON array of strings, e.g. ["--name","two words"].', "error");
			return;
		}

		const load = "Save and load now";
		const restart = "Save and prepare /restart";
		const choice = await ui.select(
			`Add ${id} to ${file}?\nExecutable and arguments: ${JSON.stringify([command, ...args])}`,
			[load, restart, "Save only", "Cancel"],
		);
		if (!choice || choice === "Cancel") return;
		const conflict = await checkProjectServerId(ctx.cwd, id);
		if (conflict) {
			ui.notify(conflict, "error");
			return;
		}
		try {
			await addUserAcpServer(agentDir, id, command, args);
		} catch (error) {
			ui.notify(`Could not add ${id} to ${file}: ${error instanceof Error ? error.message : "write failed"}`, "error");
			return;
		}

		const saved = `Saved ${id} to ${file}.`;
		if (choice !== load) {
			if (choice === restart && !ui.getEditorText()) {
				ui.setEditorText("/restart");
				ui.notify(`${saved} Press Enter to run /restart, or clear it to stay here.`, "info");
			} else {
				ui.notify(`${saved} Run /acp reload or /restart to load it.`, "info");
			}
			return;
		}

		try {
			// Register only the reviewed entry. A full reload could activate unrelated pending edits.
			const config = { command, args, enabled: true };
			this.#configs.set(id, config);
			this.#configDigests.set(id, stableStringify(config));
			this.#registerProvider(id, config);
			await modelRegistry.refreshDiscoverableProviders([id], "online");
			const count = modelRegistry.getProviderModels(id).length;
			if (this.#metadata.get(id)?.lastDiscoveryError || !count) {
				ui.notify(`${saved} No live catalog. Check /acp doctor ${id} and /login ${id}, then /acp reload or /restart.`, "warning");
				return;
			}
			ui.notify(`${saved} Loaded ${count} model${count === 1 ? "" : "s"}. Choose one with /model.`, "info");
		} catch {
			ui.notify(`${saved} Live loading failed. Run /acp reload or /restart, then /acp doctor ${id}.`, "warning");
		}
	}

	#renderQuota(id: string): void {
		if (!this.#quotaUI) return;
		const reader = this.#quotaReaders.get(id);
		const enabled = this.#configs.get(id)?.usage?.showIndicator;
		try {
			this.#quotaUI.setStatus(`omp-acp.usage.${id}`, enabled && reader ? `ACP ${id} · ${reader.describe()}` : undefined);
		} catch {
			// A detached UI must not interrupt usage reporting or teardown.
		}
	}

	formatStatus(cwd = this.#cwd, registry?: ExtensionContext["modelRegistry"]): string {
		const agentDir = this.#hostBindings.getAgentDir();
		const lines: string[] = [
			"ACP Providers (omp-acp)",
			`  User config:    ${getUserAcpConfigPath(agentDir)}`,
			`  Project config: ${getProjectAcpConfigPath(cwd)}`,
			`  Commands:       ${ACP_USAGE}`,
		];

		if (this.#configs.size === 0) {
			lines.push("  Servers: none configured");
		} else {
			lines.push("  Servers:");
			for (const [id, config] of this.#configs) {
				const enabled = config.enabled !== false;
				const binary = resolveCommandBinary(config.command);
				const transport = resolveEffectiveTransportMode(config);
				// OMP can restore a provider's catalog without calling fetchDynamicModels.
				const modelCount = enabled
					? registry?.getProviderModels(id).length || this.#models.get(id)?.length || 0
					: 0;
				const meta = this.#metadata.get(id);
				const pool = this.#pools.get(id);
				const idleSessions = pool?.idleCount ?? 0;
				const activeSessions = [...(this.#hosts.get(id) ?? [])].filter(
					(h) => h.hasLiveProcess && !pool?.has(h),
				).length;
				const statusParts = [
					enabled ? "enabled" : "disabled",
					...(config.name && config.name !== id ? [config.name] : []),
					`transport=${transport}`,
					`bin=${binary ?? `MISSING (${config.command})`}`,
					`models=${modelCount}`,
					`active=${activeSessions}`,
					`idle=${idleSessions}`,
				];
				lines.push(`    - ${id}: ${statusParts.join(", ")}`);
				const quota = this.#quotaReaders.get(id);
				if (quota) lines.push(`      quota: ${quota.describe()}`);
				if (meta?.lastDiscoveryError) {
					lines.push(`      error: ${meta.lastDiscoveryError}`);
				}
				const diag = this.#diagnostics.get(id);
				if (diag) {
					const summary = diag.summary();
					if (summary) {
						lines.push(`      diagnostics: ${summary}`);
					}
				}
			}
		}

		if (this.#warnings.length > 0) {
			lines.push("  Config warnings:");
			for (const warning of this.#warnings) {
				lines.push(`    - ${warning}`);
			}
		}

		return lines.join("\n");
	}

	async runDoctor(
		serverId: string | undefined,
		cwd = this.#cwd,
	): Promise<{ ok: boolean; text: string }> {
		this.#cwd = cwd;
		const targets = serverId
			? this.#configs.has(serverId) ? [[serverId, this.#configs.get(serverId)!] as const] : []
			: [...this.#configs.entries()].filter(([, cfg]) => cfg.enabled !== false);

		if (serverId && targets.length === 0) {
			return { ok: false, text: `ACP doctor: unknown server "${serverId}".` };
		}
		if (targets.length === 0) {
			return { ok: false, text: "ACP doctor: no enabled ACP servers configured." };
		}

		let allOk = true;
		const lines: string[] = ["ACP Doctor Report:"];

		for (const [id, cfg] of targets) {
			const binary = resolveCommandBinary(cfg.command);
			const transport = resolveEffectiveTransportMode(cfg);
			const epoch = this.#getEpoch(id);
			const diag = this.#diagnostics.get(id);
			const doctorController = new AbortController();
			const probe: ActiveProbe = { controller: doctorController, promise: Promise.resolve() };
			this.#trackDoctorProbe(id, probe);

			let bridgeOk: { ok: boolean; error?: string } = { ok: false, error: "aborted" };
			let discovered: AcpDiscoveredServer | undefined;
			let stale = false;
			const runProbe = (async () => {
				bridgeOk = await this.#selfCheckBridge(transport);
				if (this.#isDiscoveryStale(id, cfg, epoch, doctorController.signal)) {
					stale = true;
					diag?.record("reason.stale_metadata");
					return;
				}
				discovered = await discoverAcpModels(id, cfg, this.#hostBindings.getAgentDir(), cwd, {
					signal: doctorController.signal,
					diagnostics: diag,
				});
				stale = this.#isDiscoveryStale(id, cfg, epoch, doctorController.signal);
				if (stale) {
					diag?.record("reason.stale_metadata");
					return;
				}
				const meta = discovered.metadata;
				if (!meta.lastDiscoveryError) {
					this.#metadata.set(id, meta);
					this.#models.set(id, discovered.models);
				} else {
					// Doctor must never overwrite a previously healthy entry with an error/fallback.
					const prevMeta = this.#metadata.get(id);
					if (!prevMeta || prevMeta.lastDiscoveryError) {
						this.#metadata.set(id, meta);
						this.#models.set(id, discovered.models);
					}
				}
			})();
			probe.promise = runProbe;
			try {
				await runProbe;
			} finally {
				this.#untrackDoctorProbe(id, probe);
			}

			const meta = discovered?.metadata;
			const ok = bridgeOk.ok && Boolean(meta && !meta.lastDiscoveryError) && !stale;
			if (!ok) allOk = false;

			lines.push(`- ${id} [${ok ? "OK" : "ERROR"}]`);
			lines.push(`    binary: ${binary ?? `not found (${cfg.command})`}`);
			lines.push(`    mcp-bridge (${transport}): ${bridgeOk.ok ? "ok" : bridgeOk.error}`);
			if (stale) {
				lines.push("    discovery error: probe invalidated by reload, login, or shutdown");
			} else if (meta?.lastDiscoveryError) {
				lines.push(`    discovery error: ${meta.lastDiscoveryError}`);
			} else if (meta && discovered) {
				const caps = [
					`protocol=v${meta.protocolVersion ?? 1}`,
					`loadSession=${meta.supportsLoadSession}`,
					`mcp.http=${meta.supportsHttpMcp}`,
					`image=${meta.supportsImagePrompt}`,
				].join(", ");
				lines.push(`    capabilities: ${caps}`);
				lines.push(
					`    models (${discovered.models.length}): ${discovered.models.map((m) => m.id).join(", ") || "(none)"
					}`,
				);
				if (meta.effortMapping) {
					lines.push(
						`    effort (${meta.effortMapping.optionId}): ${meta.effortMapping.efforts.join(", ")}`,
					);
				}
			}
			if (diag) {
				const summary = diag.summary();
				if (summary) {
					lines.push(`    diagnostics: ${summary}`);
				}
			}
		}

		return { ok: allOk, text: lines.join("\n") };
	}

	async closeAll(): Promise<void> {
		this.#shuttingDown = true;
		const probeCleanups: Promise<unknown>[] = [];
		for (const entry of this.#inFlightDiscoveries.values()) {
			probeCleanups.push(entry.promise.catch(() => undefined));
		}
		for (const set of this.#activeDoctorProbes.values()) {
			for (const probe of set) {
				probeCleanups.push(probe.promise.catch(() => undefined));
			}
		}
		const serverIds = new Set<string>([
			...this.#configs.keys(),
			...this.#inFlightDiscoveries.keys(),
			...this.#activeDoctorProbes.keys(),
			...this.#quotaReaders.keys(),
			...this.#hosts.keys(),
			...this.#pools.keys(),
			...this.#metadata.keys(),
			...this.#models.keys(),
		]);
		for (const id of serverIds) {
			probeCleanups.push(this.#invalidateServer(id));
		}
		this.#quotaUI = undefined;
		const disposals: Promise<void>[] = [];
		for (const [serverId, set] of this.#hosts) {
			const diag = this.#diagnostics.get(serverId);
			if (diag) {
				for (let i = 0; i < set.size; i++) {
					diag.record("reason.dispose_shutdown");
				}
			}
			for (const host of [...set]) {
				disposals.push(host.dispose());
			}
			set.clear();
		}
		this.#hosts.clear();
		await Promise.all([...disposals, ...probeCleanups, ...this.#closingPools]);
	}

	getWarnings(): readonly string[] {
		return this.#warnings;
	}

	getSources(): readonly string[] {
		return this.#sources;
	}

	getMetadata(serverId: string): AcpServerMetadata | undefined {
		return this.#metadata.get(serverId);
	}

	async #applyLoadedConfig(loaded: LoadedAcpConfig): Promise<void> {
		this.#shuttingDown = false;
		this.#warnings = [...loaded.warnings];
		this.#sources = [...loaded.sources];

		const nextEnabledIds = new Set<string>();
		const nextDigests = new Map<string, string>();
		for (const [id, cfg] of loaded.servers) {
			nextDigests.set(id, stableStringify(cfg));
			if (cfg.enabled !== false) {
				nextEnabledIds.add(id);
			}
		}

		const changedIds = new Set<string>();
		const removedOrDisabledIds = new Set<string>();

		// Close hosts and invalidate discovery for removed, disabled, or modified servers.
		for (const prevId of [...this.#configs.keys()]) {
			const nextCfg = loaded.servers.get(prevId);
			const nextDigest = nextDigests.get(prevId);
			const prevDigest = this.#configDigests.get(prevId);
			if (!nextCfg || nextCfg.enabled === false) {
				removedOrDisabledIds.add(prevId);
				const poolClosure = this.#invalidateServer(prevId);
				await this.#closeHostsForServer(prevId, "reason.dispose_reload");
				await poolClosure;
			} else if (nextDigest !== prevDigest) {
				changedIds.add(prevId);
				const poolClosure = this.#invalidateServer(prevId);
				await this.#closeHostsForServer(prevId, "reason.dispose_reload");
				await poolClosure;
			}
		}

		// OMP retains an existing usage override when re-registering without one.
		if (this.#pi) {
			for (const regId of [...this.#registeredIds]) {
				const droppedUsage = this.#configs.get(regId)?.usage?.enabled && !loaded.servers.get(regId)?.usage?.enabled;
				if (!nextEnabledIds.has(regId) || droppedUsage) {
					this.#pi.unregisterProvider(regId);
					this.#registeredIds.delete(regId);
				}
			}
		}

		// Keep identical config object references for unchanged servers so retained hosts stay valid.
		const nextConfigs = new Map<string, AcpServerConfig>();
		const nextStoredDigests = new Map<string, string>();
		for (const [id, cfg] of loaded.servers) {
			const prevCfg = this.#configs.get(id);
			const prevDigest = this.#configDigests.get(id);
			const digest = nextDigests.get(id)!;
			const unchanged = prevCfg !== undefined &&
				prevDigest === digest &&
				!removedOrDisabledIds.has(id) &&
				!changedIds.has(id);
			if (unchanged) {
				nextConfigs.set(id, prevCfg);
				nextStoredDigests.set(id, prevDigest!);
			} else {
				nextConfigs.set(id, cfg);
				nextStoredDigests.set(id, digest);
			}
		}

		this.#configs.clear();
		this.#configDigests.clear();
		for (const [id, cfg] of nextConfigs) {
			this.#configs.set(id, cfg);
			this.#configDigests.set(id, nextStoredDigests.get(id)!);
		}

		// Invalidate any stale probe that slipped in while closing old hosts.
		const stalePoolClosures: Promise<void>[] = [];
		for (const id of [...changedIds, ...removedOrDisabledIds]) {
			if (this.#inFlightDiscoveries.has(id) || this.#activeDoctorProbes.has(id) || this.#pools.has(id)) {
				stalePoolClosures.push(this.#invalidateServer(id));
			}
		}
		if (stalePoolClosures.length > 0) {
			await Promise.all(stalePoolClosures);
		}

		// Instantiate AcpDiagnostics only when config.diagnostics === true; preserve on unchanged reload.
		for (const prevId of [...this.#diagnostics.keys()]) {
			const cfg = this.#configs.get(prevId);
			if (!cfg || cfg.enabled === false || cfg.diagnostics !== true) {
				this.#diagnostics.delete(prevId);
			}
		}
		for (const [id, cfg] of this.#configs) {
			if (cfg.enabled === false || cfg.diagnostics !== true) continue;
			if (!this.#diagnostics.has(id) || changedIds.has(id)) {
				this.#diagnostics.set(id, new AcpDiagnostics());
			}
		}

		// Register all enabled servers.
		if (this.#pi) {
			for (const [serverId, serverConfig] of this.#configs) {
				if (serverConfig.enabled === false) continue;
				this.#registerProvider(serverId, serverConfig);
			}
		}
	}

	#registerProvider(serverId: string, config: AcpServerConfig): void {
		const staticModels = config.models?.length
			? buildProviderModels([], config, { supportsImagePrompt: false })
			: [];
		let quota = this.#quotaReaders.get(serverId);
		if (!quota && config.usage?.enabled) {
			quota = new AcpQuotaReader(serverId, config, this.#hostBindings.getAgentDir(), config.usage, () => this.#renderQuota(serverId));
			this.#quotaReaders.set(serverId, quota);
			this.#renderQuota(serverId);
		}
		this.#pi!.registerProvider(serverId, {
			api: "acp",
			baseUrl: `acp://${serverId}`,
			apiKey: ENABLED_SENTINEL,
			...(quota ? { usage: quota.provider } : {}),
			...(staticModels.length > 0 ? { models: staticModels } : {}),
			streamSimple: (model, context, options) => this.streamSimple(model, context, options),
			fetchDynamicModels: async () => this.fetchModels(serverId),
			oauth: {
				name: config.name ?? `${serverId} (ACP)`,
				login: (callbacks) => this.login(serverId, callbacks),
				refreshToken: async credentials => credentials,
				getApiKey: () => ENABLED_SENTINEL,
			},
		});
		this.#registeredIds.add(serverId);
	}

	#getEpoch(serverId: string): number {
		return this.#epochs.get(serverId) ?? 0;
	}

	#isConfigEpochCurrent(serverId: string, config: AcpServerConfig, epoch: number): boolean {
		return !this.#shuttingDown && this.#configs.get(serverId) === config && this.#getEpoch(serverId) === epoch;
	}

	#isDiscoveryStale(serverId: string, config: AcpServerConfig, epoch: number, signal: AbortSignal): boolean {
		return signal.aborted || !this.#isConfigEpochCurrent(serverId, config, epoch);
	}

	async #invalidateServer(serverId: string, reason: "retire" | "login" = "retire"): Promise<void> {
		this.#epochs.set(serverId, this.#getEpoch(serverId) + 1);

		const inFlight = this.#inFlightDiscoveries.get(serverId);
		if (inFlight) {
			this.#inFlightDiscoveries.delete(serverId);
			if (!inFlight.controller.signal.aborted) {
				inFlight.controller.abort(new Error(`ACP discovery invalidated for "${serverId}"`));
			}
		}

		const doctorSet = this.#activeDoctorProbes.get(serverId);
		if (doctorSet) {
			this.#activeDoctorProbes.delete(serverId);
			for (const probe of doctorSet) {
				if (!probe.controller.signal.aborted) {
					probe.controller.abort(new Error(`ACP doctor probe invalidated for "${serverId}"`));
				}
			}
		}

		this.#metadata.delete(serverId);
		this.#models.delete(serverId);
		const quota = this.#quotaReaders.get(serverId);
		if (quota && reason === "retire") {
			this.#quotaReaders.delete(serverId);
			this.#renderQuota(serverId);
		}
		await Promise.all([this.#invalidatePool(serverId), quota?.invalidate(reason === "retire")]);
	}

	#getOrCreatePool(serverId: string, config: AcpServerConfig): AcpRuntimePool {
		let pool = this.#pools.get(serverId);
		if (!pool) {
			pool = new AcpRuntimePool(config);
			this.#pools.set(serverId, pool);
		}
		return pool;
	}

	#invalidatePool(serverId: string): Promise<void> {
		const pool = this.#pools.get(serverId);
		if (!pool) return Promise.resolve();
		this.#pools.delete(serverId);
		const promise = pool.close().catch(() => undefined);
		this.#closingPools.add(promise);
		void promise.finally(() => {
			this.#closingPools.delete(promise);
		});
		return promise;
	}

	#trackDoctorProbe(serverId: string, probe: ActiveProbe): void {
		let set = this.#activeDoctorProbes.get(serverId);
		if (!set) {
			set = new Set<ActiveProbe>();
			this.#activeDoctorProbes.set(serverId, set);
		}
		set.add(probe);
	}

	#untrackDoctorProbe(serverId: string, probe: ActiveProbe): void {
		const set = this.#activeDoctorProbes.get(serverId);
		if (!set) return;
		set.delete(probe);
		if (set.size === 0) {
			this.#activeDoctorProbes.delete(serverId);
		}
	}

	#trackHost(serverId: string, host: AcpSessionHost): void {
		let set = this.#hosts.get(serverId);
		if (!set) {
			set = new Set<AcpSessionHost>();
			this.#hosts.set(serverId, set);
		}
		set.add(host);
	}

	#untrackHost(serverId: string, host: AcpSessionHost): void {
		const set = this.#hosts.get(serverId);
		if (!set) return;
		set.delete(host);
		if (set.size === 0) {
			this.#hosts.delete(serverId);
		}
	}

	async #closeHostsForServer(serverId: string, reason?: "reason.dispose_reload"): Promise<void> {
		const set = this.#hosts.get(serverId);
		if (!set) return;
		const diag = this.#diagnostics.get(serverId);
		if (diag && reason) {
			for (let i = 0; i < set.size; i++) {
				diag.record(reason);
			}
		}
		const disposals = [...set].map((host) => host.dispose());
		set.clear();
		this.#hosts.delete(serverId);
		await Promise.all(disposals);
	}

	async #selfCheckBridge(transport: "auto" | "stdio" | "http" | "tcp"): Promise<{ ok: boolean; error?: string }> {
		const bridge = new McpToolBridge();
		try {
			if (transport === "tcp") {
				await bridge.startTcp();
			} else if (transport === "http") {
				await bridge.startHttp();
			} else {
				await bridge.startStdio();
			}
			return { ok: true };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			await bridge.close().catch(() => undefined);
		}
	}

	async #loginViaCli(
		serverId: string,
		config: AcpServerConfig,
		callbacks: OAuthLoginCallbacks,
	): Promise<OAuthCredentials> {
		const loginArgs = config.loginArgs ?? [];
		const launch = resolveLaunchSpec(
			serverId,
			{ ...config, args: loginArgs },
			{ agentDir: this.#hostBindings.getAgentDir() },
		);

		const child = spawn(launch.command, launch.args, {
			cwd: this.#cwd,
			env: launch.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const seenUrls = new Set<string>();
		const outputLines: string[] = [];
		const handleChunk = (chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			for (const rawLine of text.split(/\r?\n/)) {
				const clean = redactSecrets(rawLine.trim());
				if (!clean) continue;
				if (outputLines.length >= 32) outputLines.shift();
				outputLines.push(clean);
				callbacks.onProgress?.(clean);
				const matches = rawLine.match(URL_PATTERN);
				if (matches) {
					for (const url of matches) {
						if (!seenUrls.has(url)) {
							seenUrls.add(url);
							callbacks.onAuth({ url });
						}
					}
				}
			}
		};

		child.stdout?.on("data", handleChunk);
		child.stderr?.on("data", handleChunk);

		const { promise, resolve, reject } = Promise.withResolvers<number | null>();
		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			reject(new Error(`Login aborted for ACP server "${serverId}"`));
		};
		callbacks.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (err) => reject(err));
		child.once("exit", (code) => resolve(code));

		try {
			const code = await promise;
			if (code !== 0) {
				const cmdDisplay = `${config.command} ${loginArgs.join(" ")}`.trim();
				const detail = outputLines.length > 0 ? `\n${outputLines.slice(-6).join("\n")}` : "";
				throw new Error(
					`Run "${cmdDisplay}" in a terminal, then run /acp reload (exit code ${code ?? "signal"}).${detail}`,
				);
			}
			if (!this.#shuttingDown && this.#configs.get(serverId) === config) {
				await this.#invalidateServer(serverId, "login");
			}
			return {
				access: ENABLED_SENTINEL,
				refresh: ENABLED_SENTINEL,
				expires: AUTH_CREDENTIAL_EXPIRES,
			};
		} finally {
			callbacks.signal?.removeEventListener("abort", onAbort);
		}
	}

	async #loginViaAcpRpc(
		serverId: string,
		config: AcpServerConfig,
		callbacks: OAuthLoginCallbacks,
	): Promise<OAuthCredentials> {
		let bridge: McpToolBridge | undefined;
		let client: AcpSubprocessClient | undefined;
		try {
			if (resolveEffectiveTransportMode(config) === "tcp") {
				bridge ??= new McpToolBridge();
				await bridge.startTcp();
			}
			if (usesMcpUrlPlaceholder(config)) {
				bridge ??= new McpToolBridge();
				await bridge.startHttp();
			}
			const launch = resolveLaunchSpec(serverId, config, {
				agentDir: this.#hostBindings.getAgentDir(),
				mcpPort: bridge?.tcpPort,
				mcpUrl: bridge?.httpUrl,
			});
			client = new AcpSubprocessClient({
				command: launch.command,
				args: launch.args,
				cwd: this.#cwd,
				env: launch.env,
				allowedToolNames: [],
			});

			const init = await client.initialize(callbacks.signal);
			const method = init.authMethods?.[0];
			if (method) {
				callbacks.onProgress?.(`Authenticating ${serverId} via ACP (${method.name || method.id})...`);
				await client.authenticate({ methodId: method.id }, callbacks.signal);
			}
			if (!this.#shuttingDown && this.#configs.get(serverId) === config) {
				await this.#invalidateServer(serverId, "login");
			}
			return {
				access: ENABLED_SENTINEL,
				refresh: ENABLED_SENTINEL,
				expires: AUTH_CREDENTIAL_EXPIRES,
			};
		} finally {
			if (client) await client.close().catch(() => undefined);
			if (bridge) await bridge.close().catch(() => undefined);
		}
	}
}
