import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { AcpSubprocessClient } from "../acp/client";
import { AcpRpcError } from "../acp/protocol";
import { isPlainRecord } from "../config/schema";
import { McpToolBridge } from "../mcp/bridge";
import type { AcpServerConfig, AcpUsageConfig } from "../types";
import { prepareProbeLaunch } from "./probe";
import { parseQuotaReport } from "./quota";
import { probeCommandQuota } from "./usage-command";

interface Probe {
	controller: AbortController;
	promise: Promise<UsageReport | null>;
	waiters: number;
}

/** A quota slash command is a session/prompt on the wire. Never send it speculatively. */
async function probeQuota(
	id: string, config: AcpServerConfig, agentDir: string,
	usage: Extract<AcpUsageConfig, { format: "markdown-quota" }>, signal: AbortSignal,
): Promise<UsageReport | string> {
	const bridge = new McpToolBridge();
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-quota-"));
	let client: AcpSubprocessClient | undefined;
	let sessionId: string | undefined;
	let receiving = false;
	let text = "";
	let invalid = false;
	const advertised = new Map<string, boolean>();
	function recordCommands(source: string, commands: unknown): void {
		const available = Array.isArray(commands) && commands.some(item =>
			isPlainRecord(item) && (item.name === usage.command.slice(1) || item.name === usage.command)
		);
		advertised.set(source, available);
		if (available && source === sessionId) ready.resolve();
	}
	const ready = Promise.withResolvers<void>();
	try {
		const launch = await prepareProbeLaunch(id, config, agentDir, bridge, signal);
		client = new AcpSubprocessClient({
			command: launch.command, args: launch.args, env: launch.env, cwd, allowedToolNames: [],
			onSessionUpdate({ sessionId: source, update }) {
				if (sessionId !== undefined && source !== sessionId) return;
				if (update.sessionUpdate === "available_commands_update") {
					// Notifications may precede the session/new response. Each list replaces the previous one.
					recordCommands(source, update.availableCommands);
				}
				if (!receiving || invalid) return;
				if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") invalid = true;
				if (update.sessionUpdate !== "agent_message_chunk") return;
				const content = update.content;
				if (!isPlainRecord(content) || content.type !== "text" || typeof content.text !== "string") return;
				if (text.length + content.text.length > 64 * 1024) invalid = true;
				else text += content.text;
			},
		});
		await client.initialize(signal);
		const session = await client.newSession({ cwd, mcpServers: [] }, signal);
		sessionId = session.sessionId;
		if (!sessionId) return "no session ID";
		if (!advertised.has(sessionId) && session.availableCommands) recordCommands(sessionId, session.availableCommands);
		if (!advertised.get(sessionId)) {
			signal.throwIfAborted();
			signal.addEventListener("abort", ready.resolve, { once: true });
			await Promise.race([ready.promise, client.exited]);
		}
		if (client.isClosed) return "server disconnected";
		if (!advertised.get(sessionId)) return `${usage.command} not advertised`;
		signal.throwIfAborted();
		receiving = true;
		const response = await client.prompt({ sessionId, prompt: [{ type: "text", text: usage.command }] }, signal);
		receiving = false;
		if (invalid) return "unexpected tool call or oversized reply";
		if (response.stopReason !== "end_turn") return "command interrupted";
		if (!text.trim()) return "empty reply";
		if (/no account quota summary|account quota is (?:not available|unavailable)|unable to retrieve account quota/i.test(text)) {
			return "no account quota reported";
		}
		const report = parseQuotaReport(id, text, usage);
		if (report) return report;
		// Shape only: CLI output can contain private account details.
		const percentages = text.match(/\d+(?:\.\d+)?%/g)?.length ?? 0;
		return `unrecognized quota format (${text.trim().split(/\r?\n/).length} lines, ${percentages} percentages)`;
	} catch (error) {
		if (error instanceof AcpRpcError && error.code === -32000) return `sign in with /login ${id}`;
		if (signal.aborted) return "timed out";
		return receiving ? "command failed" : `connection failed · /acp doctor ${id}`;
	} finally {
		signal.removeEventListener("abort", ready.resolve);
		if (client && sessionId && !signal.aborted) {
			await client.closeSession({ sessionId }, signal).catch(() => undefined);
		}
		await client?.close(receiving ? sessionId : undefined).catch(() => undefined);
		await bridge.close().catch(() => undefined);
		await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** One quota reader per configured CLI profile. Neither the indicator nor its expiry polls the server. */
export class AcpQuotaReader {
	readonly provider: UsageProvider;
	readonly #probe: (signal: AbortSignal) => Promise<UsageReport | string>;
	readonly #usage: AcpUsageConfig;
	readonly #changed: () => void;
	#pending?: Probe;
	#cached?: UsageReport;
	#expiry?: NodeTimeout;
	#closed = false;
	#state = "not checked";

	constructor(id: string, config: AcpServerConfig, agentDir: string, usage: AcpUsageConfig, changed: () => void) {
		this.#usage = usage;
		this.#probe = usage.format === "command-json"
			? signal => probeCommandQuota(id, config, agentDir, usage, signal)
			: signal => probeQuota(id, config, agentDir, usage, signal);
		this.#changed = changed;
		this.provider = {
			id,
			onDemandOnly: usage.onDemandOnly,
			minRefreshIntervalMs: usage.cacheTtlMs,
			validatesCredentials: false,
			retainLastGoodOnFailure: false,
			// OMP sees an opaque sentinel, not the CLI account. Never reuse persisted reports across registrations.
			cacheVersion: Number.parseInt(randomBytes(6).toString("hex"), 16),
			fetchUsage: async ({ provider, signal }) => provider === id ? this.read(signal) : null,
		};
	}

	describe(detailed = false): string {
		if (this.#pending) return "checking quota…";
		if (!this.#cached) return `${this.#state} · /acp usage ${this.provider.id}`;
		const pools = new Map<string, Map<string, string>>();
		for (const { scope, window, amount } of this.#cached.limits) {
			if (!window || !scope.tier) continue;
			const windows = pools.get(scope.tier) ?? new Map<string, string>();
			const reset = detailed && window.resetsAt !== undefined
				? ` (resets ${new Date(window.resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "";
			const percent = amount.remaining > 0 && amount.remaining < 0.1 ? "<0.1" : Number(amount.remaining.toFixed(1));
			windows.set(window.id, `${window.id} ${percent}%${reset}`);
			pools.set(scope.tier, windows);
		}
		const rows = [...pools].map(([pool, windows]) => `${pool}: ${[...windows.values()].join(" · ")}`);
		const asOf = new Date(this.#cached.fetchedAt).toTimeString().slice(0, 5);
		return detailed ? `Quota left at ${asOf}\n${rows.join("\n")}` : `quota left · ${rows.join(" | ")} · ${asOf}`;
	}

	#expiresAt(report: UsageReport): number {
		return report.limits.reduce((expiry, limit) => Math.min(expiry, limit.window?.resetsAt ?? expiry),
			report.fetchedAt + this.#usage.cacheTtlMs);
	}

	#start(): Probe {
		this.#cached = undefined;
		clearTimeout(this.#expiry);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort("timeout"), this.#usage.timeoutMs);
		const promise = this.#probe(controller.signal)
			.catch(() => "probe failed") // Never display raw CLI errors, headers or message content.
			.then(result => {
				if (this.#closed || this.#pending?.controller !== controller) return null;
				if (controller.signal.aborted || typeof result === "string") {
					this.#state = controller.signal.reason === "cancelled" ? "cancelled" :
						typeof result === "string" ? result : "timed out";
					return null;
				}
				this.#cached = result;
				this.#expiry = setTimeout(() => {
					this.#cached = undefined;
					this.#state = "quota expired";
					this.#changed();
				}, Math.max(0, this.#expiresAt(result) - Date.now()));
				this.#expiry.unref?.();
				return result;
			})
			.finally(() => {
				clearTimeout(timer);
				if (this.#pending?.controller === controller) {
					this.#pending = undefined;
					this.#changed();
				}
			});
		this.#pending = { controller, promise, waiters: 0 };
		this.#changed();
		return this.#pending;
	}

	async read(signal?: AbortSignal): Promise<UsageReport | null> {
		if (this.#closed || signal?.aborted) return null;
		if (this.#cached && Date.now() < this.#expiresAt(this.#cached)) return structuredClone(this.#cached);
		const pending = this.#pending ?? this.#start();
		pending.waiters++;
		const cancelled = Promise.withResolvers<null>();
		const onAbort = () => cancelled.resolve(null);
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const report = await Promise.race([pending.promise, cancelled.promise]);
			return signal?.aborted || pending.controller.signal.aborted ? null : structuredClone(report);
		} finally {
			signal?.removeEventListener("abort", onAbort);
			if (--pending.waiters === 0 && signal?.aborted) pending.controller.abort("cancelled");
		}
	}

	async invalidate(retire: boolean): Promise<void> {
		if (retire) this.#closed = true;
		else this.provider.cacheVersion = Number.parseInt(randomBytes(6).toString("hex"), 16);
		this.#cached = undefined;
		clearTimeout(this.#expiry);
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.controller.abort();
		this.#state = "not checked";
		if (!retire) this.#changed();
		await pending?.promise;
	}
}
