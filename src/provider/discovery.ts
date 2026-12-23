import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { StandardEffort } from "@oh-my-pi/pi-ai";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { AcpSubprocessClient } from "../acp/client";
import {
	AcpRpcError,
	type InitializeResponse,
	type NewSessionResponse,
	type SessionConfigOption,
	type SessionConfigSelectOption,
	type SessionNotification,
	type SessionUpdateUsage,
} from "../acp/protocol";
import { resolveLaunchSpec, resolveSessionMeta } from "../config/interpolate";
import { isPlainRecord, resolveEffectiveTransportMode, usesMcpUrlPlaceholder } from "../config/schema";
import { stageServerFiles } from "../config/stage";
import type { AcpDiagnostics } from "../diagnostics";
import { McpToolBridge } from "../mcp/bridge";
import type {
	AcpDiscoveredServer,
	AcpModelDefinition,
	AcpServerConfig,
	AcpServerMetadata,
	EffortMapping,
	ModelSelectorStrategy,
} from "../types";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
const DEFAULT_INITIAL_USAGE_WAIT_MS = 150;
const DEFAULT_SWITCH_USAGE_WAIT_MS = 150;
const DEFAULT_SWITCH_RPC_TIMEOUT_MS = 500;
const DEFAULT_USAGE_PROBE_BUDGET_MS = 2_000;
const EFFORT_OPTION_ID_PATTERN = /^(thinking_level|thought_level|thinking|reasoning_effort|effort)$/i;
const AUTH_ERROR_PATTERN = /login|authenticate|unauthenticated|api[_ -]?key|not signed in/i;

const CANONICAL_EFFORT_ORDER: readonly StandardEffort[] = ["minimal", "low", "medium", "high", "xhigh"];

const EFFORT_VALUE_MAP: Readonly<Record<string, StandardEffort>> = {
	minimal: "minimal",
	min: "minimal",
	none: "minimal",
	off: "minimal",
	low: "low",
	lite: "low",
	medium: "medium",
	med: "medium",
	normal: "medium",
	default: "medium",
	standard: "medium",
	high: "high",
	deep: "high",
	xhigh: "xhigh",
	max: "xhigh",
	ultra: "xhigh",
	maximum: "xhigh",
};

export function flattenSelectOptions(options: unknown): SessionConfigSelectOption[] {
	if (!Array.isArray(options)) return [];
	const out: SessionConfigSelectOption[] = [];
	const seen = new Set<string>();

	const pushItem = (raw: unknown) => {
		if (!isPlainRecord(raw)) return;
		if (typeof raw.value === "string" && raw.value.length > 0) {
			if (seen.has(raw.value)) return;
			seen.add(raw.value);
			out.push({
				value: raw.value,
				name: typeof raw.name === "string" ? raw.name : undefined,
				description: typeof raw.description === "string" ? raw.description : undefined,
			});
			return;
		}
		if (Array.isArray(raw.options)) {
			for (const nested of raw.options) {
				pushItem(nested);
			}
		}
	};

	for (const entry of options) {
		pushItem(entry);
	}
	return out;
}

export function mapWireValueToEffort(wireValue: string): StandardEffort | undefined {
	const key = wireValue.trim().toLowerCase();
	if (!Object.hasOwn(EFFORT_VALUE_MAP, key)) return undefined;
	return EFFORT_VALUE_MAP[key];
}

export function parseEffortOption(
	configOptions: readonly SessionConfigOption[] | undefined,
	effortOptionIdOverride?: string,
): EffortMapping | undefined {
	if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined;

	const match = effortOptionIdOverride
		? configOptions.find(opt => opt.type === "select" && opt.id === effortOptionIdOverride)
		: configOptions.find(
			opt =>
				opt.type === "select" &&
				(opt.category === "thought_level" || EFFORT_OPTION_ID_PATTERN.test(opt.id)),
		);

	if (!match || match.type !== "select") return undefined;

	const choices = flattenSelectOptions(match.options);
	const wireByEffort: Partial<Record<StandardEffort, string>> = {};
	for (const choice of choices) {
		const canonical = mapWireValueToEffort(choice.value);
		if (canonical && wireByEffort[canonical] === undefined) {
			wireByEffort[canonical] = choice.value;
		}
	}

	const efforts = CANONICAL_EFFORT_ORDER.filter(level => wireByEffort[level] !== undefined);
	if (efforts.length === 0) return undefined;

	const defaultWireValue = typeof match.currentValue === "string" ? match.currentValue : undefined;
	const defaultEffort = defaultWireValue ? mapWireValueToEffort(defaultWireValue) : undefined;

	return {
		optionId: match.id,
		efforts,
		wireByEffort,
		...(defaultEffort ? { defaultEffort } : {}),
		...(defaultWireValue ? { defaultWireValue } : {}),
	};
}

export function extractModelEntriesFromSession(
	serverId: string,
	config: AcpServerConfig,
	init: InitializeResponse,
	session: Pick<NewSessionResponse, "configOptions" | "models">,
): { entries: Array<{ id: string; name: string }>; selector: ModelSelectorStrategy } {
	const configOptions = session.configOptions ?? [];
	const modelOpt = configOptions.find(
		opt => opt.type === "select" && (opt.category === "model" || opt.id === "model"),
	);
	if (modelOpt && modelOpt.type === "select") {
		const choices = flattenSelectOptions(modelOpt.options);
		if (choices.length > 0) {
			return {
				entries: choices.map(choice => ({
					id: choice.value,
					name: choice.name && choice.name.trim().length > 0 ? choice.name : choice.value,
				})),
				selector: {
					kind: "configOption",
					optionId: modelOpt.id,
					availableValues: choices.map(choice => choice.value),
				},
			};
		}
	}

	const legacyModels = session.models?.availableModels;
	if (Array.isArray(legacyModels) && legacyModels.length > 0) {
		const valid = legacyModels.filter(m => typeof m.modelId === "string" && m.modelId.trim().length > 0);
		if (valid.length > 0) {
			return {
				entries: valid.map(m => ({
					id: m.modelId,
					name: m.name && m.name.trim().length > 0 ? m.name : m.modelId,
				})),
				selector: {
					kind: "legacySetModel",
					availableValues: valid.map(m => m.modelId),
				},
			};
		}
	}

	const fallbackName = init.agentInfo?.title || init.agentInfo?.name || config.name || serverId;
	return {
		entries: [{ id: "default", name: fallbackName }],
		selector: { kind: "none" },
	};
}

function applyModelPatch(base: ProviderModelConfig, patch: Partial<AcpModelDefinition>): ProviderModelConfig {
	return {
		...base,
		...(patch.name !== undefined ? { name: patch.name } : {}),
		...(patch.reasoning !== undefined ? { reasoning: patch.reasoning } : {}),
		...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
		...(patch.input !== undefined ? { input: [...patch.input] } : {}),
		...(patch.cost !== undefined ? { cost: { ...patch.cost } } : {}),
		...(patch.contextWindow !== undefined ? { contextWindow: patch.contextWindow } : {}),
		...(patch.maxTokens !== undefined ? { maxTokens: patch.maxTokens } : {}),
	};
}

export function buildProviderModels(
	discovered: readonly { id: string; name: string }[],
	config: AcpServerConfig,
	options: {
		supportsImagePrompt: boolean;
		effortMapping?: EffortMapping;
		discoveredContextWindows?: ReadonlyMap<string, number>;
	},
): ProviderModelConfig[] {
	const defaultInput: ("text" | "image" | "audio")[] = options.supportsImagePrompt ? ["text", "image"] : ["text"];
	const hasEffort = Boolean(options.effortMapping && options.effortMapping.efforts.length > 0);
	const defaultThinking = hasEffort
		? {
			mode: "effort" as const,
			efforts: options.effortMapping!.efforts,
			...(options.effortMapping!.defaultEffort ? { defaultLevel: options.effortMapping!.defaultEffort } : {}),
		}
		: undefined;

	const byId = new Map<string, ProviderModelConfig>();
	const orderedIds: string[] = [];

	const defaultRow = (id: string, name: string): ProviderModelConfig => ({
		id,
		name,
		reasoning: hasEffort,
		...(defaultThinking ? { thinking: defaultThinking } : {}),
		input: [...defaultInput],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	});

	for (const entry of discovered) {
		if (!byId.has(entry.id)) orderedIds.push(entry.id);
		const row = defaultRow(entry.id, entry.name);
		const probedContext = options.discoveredContextWindows?.get(entry.id);
		if (probedContext !== undefined) {
			row.contextWindow = probedContext;
		}
		byId.set(entry.id, row);
	}

	for (const staticDef of config.models ?? []) {
		const existing = byId.get(staticDef.id);
		if (existing) {
			byId.set(staticDef.id, applyModelPatch(existing, staticDef));
		} else {
			orderedIds.push(staticDef.id);
			byId.set(staticDef.id, applyModelPatch(defaultRow(staticDef.id, staticDef.name ?? staticDef.id), staticDef));
		}
	}

	const overrides = config.modelOverrides ?? {};
	return orderedIds.map(id => {
		const row = byId.get(id)!;
		const patch = overrides[id];
		return patch ? applyModelPatch(row, patch) : row;
	});
}


class SessionUsageTracker {
	readonly #pendingBySession = new Map<string, { seq: number; size: number }>();
	#sessionId: string | undefined;
	#seq = 0;
	#latestSize: number | undefined;
	#waiter: { afterSeq: number; resolve: (size: number) => void } | undefined;

	get seq(): number {
		return this.#seq;
	}

	attachSession(sessionId: string): void {
		this.#sessionId = sessionId;
		const buffered = this.#pendingBySession.get(sessionId);
		this.#pendingBySession.clear();
		if (buffered) {
			this.#seq = buffered.seq;
			this.#latestSize = buffered.size;
		}
	}

	handleNotification(notification: SessionNotification): void {
		if (notification.update.sessionUpdate !== "usage_update") return;
		const size = (notification.update as SessionUpdateUsage).size;
		if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return;

		if (this.#sessionId === undefined) {
			this.#pendingBySession.set(notification.sessionId, { seq: ++this.#seq, size });
			return;
		}
		if (notification.sessionId !== this.#sessionId) return;

		this.#seq += 1;
		this.#latestSize = size;
		if (this.#waiter && this.#seq > this.#waiter.afterSeq) {
			const { resolve } = this.#waiter;
			this.#waiter = undefined;
			resolve(size);
		}
	}

	waitForUpdateAfter(afterSeq: number, waitMs: number, signal?: AbortSignal): Promise<number | undefined> {
		if (this.#seq > afterSeq && this.#latestSize !== undefined) {
			return Promise.resolve(this.#latestSize);
		}
		if (waitMs <= 0 || signal?.aborted) {
			return Promise.resolve(undefined);
		}
		const { promise, resolve } = Promise.withResolvers<number | undefined>();
		let settled = false;
		const finish = (value: number | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (this.#waiter === waiter) {
				this.#waiter = undefined;
			}
			resolve(value);
		};
		const onAbort = () => finish(undefined);
		const waiter = { afterSeq, resolve: (size: number) => finish(size) };
		this.#waiter = waiter;
		const timer = setTimeout(() => finish(undefined), waitMs);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
		return promise;
	}
}

function resolveInitialModelId(
	session: Pick<NewSessionResponse, "configOptions" | "models">,
	selector: ModelSelectorStrategy,
): string | undefined {
	if (selector.kind === "none") {
		return "default";
	}
	if (selector.kind === "configOption") {
		const opt = session.configOptions?.find(item => item.type === "select" && item.id === selector.optionId);
		if (opt && typeof opt.currentValue === "string" && selector.availableValues.includes(opt.currentValue)) {
			return opt.currentValue;
		}
		return undefined;
	}
	const currentModelId = session.models?.currentModelId;
	if (typeof currentModelId === "string" && selector.availableValues.includes(currentModelId)) {
		return currentModelId;
	}
	return undefined;
}

function collectModelsNeedingContext(
	entries: readonly { id: string }[],
	config: AcpServerConfig,
): Set<string> {
	const explicitIds = new Set<string>();
	for (const staticDef of config.models ?? []) {
		if (staticDef.contextWindow !== undefined) explicitIds.add(staticDef.id);
	}
	for (const [id, patch] of Object.entries(config.modelOverrides ?? {})) {
		if (patch.contextWindow !== undefined) explicitIds.add(id);
	}
	return new Set(entries.filter(entry => !explicitIds.has(entry.id)).map(entry => entry.id));
}

async function probeUsageContextWindows(
	client: AcpSubprocessClient,
	tracker: SessionUsageTracker,
	session: NewSessionResponse,
	selector: ModelSelectorStrategy,
	modelsNeedingContext: ReadonlySet<string>,
	discoverySignal: AbortSignal,
): Promise<Map<string, number>> {
	const discovered = new Map<string, number>();
	if (modelsNeedingContext.size === 0) {
		return discovered;
	}
	const deadline = Date.now() + DEFAULT_USAGE_PROBE_BUDGET_MS;

	try {
		const initialWaitMs = Math.min(DEFAULT_INITIAL_USAGE_WAIT_MS, Math.max(0, deadline - Date.now()));
		const initialSize = await tracker.waitForUpdateAfter(0, initialWaitMs, discoverySignal);
		if (initialSize === undefined) {
			return discovered;
		}

		const initialModelId = resolveInitialModelId(session, selector);
		if (initialModelId !== undefined && modelsNeedingContext.has(initialModelId)) {
			discovered.set(initialModelId, initialSize);
		}
		if (selector.kind === "none") {
			return discovered;
		}

		for (const modelId of selector.availableValues) {
			if (modelId === initialModelId || !modelsNeedingContext.has(modelId)) continue;
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0 || discoverySignal.aborted || client.isClosed) break;

			const seqBefore = tracker.seq;
			const switchSignal = AbortSignal.any([
				discoverySignal,
				AbortSignal.timeout(Math.min(DEFAULT_SWITCH_RPC_TIMEOUT_MS, remainingMs)),
			]);
			try {
				if (selector.kind === "configOption") {
					await client.setSessionConfigOption(
						{ sessionId: session.sessionId, configId: selector.optionId, value: modelId },
						switchSignal,
					);
				} else {
					await client.setSessionModel(
						{ sessionId: session.sessionId, modelId },
						switchSignal,
					);
				}
			} catch (error) {
				// A timed-out switch may still emit updates; don't attribute them to the next model.
				if (switchSignal.aborted || client.isClosed || (error instanceof AcpRpcError && error.code === -32601)) {
					break;
				}
				continue;
			}

			const waitMs = Math.min(DEFAULT_SWITCH_USAGE_WAIT_MS, Math.max(0, deadline - Date.now()));
			const nextSize = await tracker.waitForUpdateAfter(seqBefore, waitMs, discoverySignal);
			if (nextSize !== undefined) {
				discovered.set(modelId, nextSize);
			}
		}
	} catch {
		// Optional context probing must never fail model discovery.
	}

	return discovered;
}

function formatDiscoveryError(serverId: string, config: AcpServerConfig, error: unknown): string {
	const code =
		typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	const message = error instanceof Error ? error.message : String(error);

	if (code === "ENOENT" || /ENOENT|Executable not found|No such file/i.test(message)) {
		return `Binary "${config.command}" not found on PATH for ACP server "${serverId}"`;
	}
	if (error instanceof AcpRpcError && error.code === -32000) {
		return `ACP server "${serverId}" requires authentication (run /login ${serverId}): ${message}`;
	}
	if (AUTH_ERROR_PATTERN.test(message)) {
		return `ACP server "${serverId}" appears unauthenticated (run /login ${serverId}): ${message}`;
	}
	return message;
}

export interface DiscoverAcpModelsOptions {
	signal?: AbortSignal;
	diagnostics?: AcpDiagnostics;
}

export async function discoverAcpModels(
	serverId: string,
	config: AcpServerConfig,
	agentDir: string,
	_cwd: string,
	options?: DiscoverAcpModelsOptions,
): Promise<AcpDiscoveredServer> {
	const timeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
	const externalSignal = options?.signal;
	const diagnostics = options?.diagnostics;
	const startedAt = Date.now();
	const timeoutController = new AbortController();
	let timedOut = false;
	let timer: NodeTimeout | undefined;
	let probeDir: string | undefined;
	let bridge: McpToolBridge | undefined;
	let client: AcpSubprocessClient | undefined;
	let openedSessionId: string | undefined;

	const onExternalAbort = () => {
		timeoutController.abort(externalSignal?.reason ?? new Error(`ACP discovery aborted for "${serverId}"`));
	};
	if (externalSignal) {
		if (externalSignal.aborted) {
			onExternalAbort();
		} else {
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}

	try {
		timeoutController.signal.throwIfAborted();
		probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-probe-"));
		timeoutController.signal.throwIfAborted();
		const transportMode = resolveEffectiveTransportMode(config);
		if (transportMode === "tcp") {
			bridge ??= new McpToolBridge();
			await bridge.startTcp();
			timeoutController.signal.throwIfAborted();
		}
		if (usesMcpUrlPlaceholder(config)) {
			bridge ??= new McpToolBridge();
			await bridge.startHttp();
			timeoutController.signal.throwIfAborted();
		}

		const launch = resolveLaunchSpec(serverId, config, {
			agentDir,
			mcpPort: bridge?.tcpPort,
			mcpUrl: bridge?.httpUrl,
		});
		await stageServerFiles(launch.stateDir, config.stageFiles);
		timeoutController.signal.throwIfAborted();

		timer = setTimeout(() => {
			if (!externalSignal?.aborted) {
				timedOut = true;
			}
			timeoutController.abort(new Error(`ACP discovery timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();

		const usageTracker = new SessionUsageTracker();
		client = new AcpSubprocessClient({
			command: launch.command,
			args: launch.args,
			cwd: probeDir,
			env: launch.env,
			allowedToolNames: [],
			onSessionUpdate: notification => usageTracker.handleNotification(notification),
		});

		const init = await client.initialize(timeoutController.signal);
		timeoutController.signal.throwIfAborted();
		const probeMeta = resolveSessionMeta(config.sessionMeta, "").meta;

		let session: NewSessionResponse;
		try {
			session = await client.newSession(
				{
					cwd: probeDir,
					mcpServers: [],
					...(probeMeta ? { _meta: probeMeta } : {}),
				},
				timeoutController.signal,
			);
		} catch (error) {
			if (probeMeta && error instanceof AcpRpcError && error.code === -32602) {
				session = await client.newSession({ cwd: probeDir, mcpServers: [] }, timeoutController.signal);
			} else {
				throw error;
			}
		}
		openedSessionId = session.sessionId;
		timeoutController.signal.throwIfAborted();
		usageTracker.attachSession(session.sessionId);

		const { entries, selector } = extractModelEntriesFromSession(serverId, config, init, session);
		const effortMapping = parseEffortOption(session.configOptions, config.effortOptionId);
		const supportsImagePrompt = init.agentCapabilities?.promptCapabilities?.image === true;
		const modelsNeedingContext = collectModelsNeedingContext(entries, config);
		let discoveredContextWindows = new Map<string, number>();
		if (modelsNeedingContext.size > 0) {
			const probeStartedAt = Date.now();
			try {
				discoveredContextWindows = await probeUsageContextWindows(
					client,
					usageTracker,
					session,
					selector,
					modelsNeedingContext,
					timeoutController.signal,
				);
			} finally {
				diagnostics?.record("discovery.probe", Math.max(0, Date.now() - probeStartedAt));
			}
		}
		timeoutController.signal.throwIfAborted();
		const models = buildProviderModels(entries, config, {
			supportsImagePrompt,
			effortMapping,
			discoveredContextWindows,
		});

		const metadata: AcpServerMetadata = {
			serverId,
			agentName: init.agentInfo?.title ?? init.agentInfo?.name,
			agentVersion: init.agentInfo?.version,
			protocolVersion: init.protocolVersion,
			supportsLoadSession: init.agentCapabilities?.loadSession === true,
			supportsHttpMcp: init.agentCapabilities?.mcpCapabilities?.http === true,
			supportsImagePrompt,
			modelSelector: selector,
			...(effortMapping ? { effortMapping } : {}),
			discoveredAt: Date.now(),
		};

		return { models, metadata };
	} catch (error) {
		if (externalSignal?.aborted) {
			diagnostics?.record("reason.cancel");
		} else if (timedOut) {
			diagnostics?.record("reason.startup_timeout");
			diagnostics?.record("reason.fallback");
		} else {
			diagnostics?.record("reason.error");
			diagnostics?.record("reason.fallback");
		}
		const formattedError = formatDiscoveryError(serverId, config, error);
		const fallbackModels = buildProviderModels([], config, { supportsImagePrompt: false });
		const metadata: AcpServerMetadata = {
			serverId,
			supportsLoadSession: false,
			supportsHttpMcp: false,
			supportsImagePrompt: false,
			modelSelector: { kind: "none" },
			discoveredAt: Date.now(),
			lastDiscoveryError: formattedError,
		};
		return { models: fallbackModels, metadata };
	} finally {
		clearTimeout(timer);
		externalSignal?.removeEventListener("abort", onExternalAbort);
		if (client && client.supportsSessionClose && openedSessionId && !timeoutController.signal.aborted) {
			await client.closeSession({ sessionId: openedSessionId }, timeoutController.signal).catch(() => undefined);
		}
		if (client) {
			await client.close().catch(() => undefined);
		}
		if (bridge) {
			await bridge.close().catch(() => undefined);
		}
		if (probeDir) {
			await fs.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
		}
		diagnostics?.record("discovery.run", Math.max(0, Date.now() - startedAt));
	}
}
