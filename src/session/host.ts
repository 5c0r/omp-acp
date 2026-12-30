import type { Context, Message, Model, ProviderSessionState, SimpleStreamOptions, Tool, Usage } from "@oh-my-pi/pi-ai";
import { AcpSubprocessClient } from "../acp/client";
import {
	AcpRpcError,
	type ContentBlock,
	type InitializeResponse,
	type McpServerSpec,
	type NewSessionResponse,
	type PromptResponse,
	type SessionNotification,
	type SessionUpdateUsage,
} from "../acp/protocol";
import { resolveForkMeta, resolveLaunchSpec, resolveSessionMeta } from "../config/interpolate";
import { isPlainRecord, resolveEffectiveTransportMode, usesMcpUrlPlaceholder } from "../config/schema";
import { stageServerFiles } from "../config/stage";
import { McpToolBridge, type ParkedToolCall } from "../mcp/bridge";
import { restoreToolDescriptions, toMcpTool } from "../mcp/schema";
import { extractModelEntriesFromSession, parseEffortOption } from "../provider/discovery";
import type { AcpDiagnostics } from "../diagnostics";
import type { AcpServerConfig, AcpServerMetadata, EffortMapping, ModelSelectorStrategy } from "../types";
import { compilePromptCloak, type PromptCloakMatcher } from "./prompt-cloak";
import {
	buildBridgeSystemPrompt,
	buildLateToolResultBlocks,
	buildReplayBlocks,
	captureToolIdentities,
	computeCompatibilityKey,
	computeSessionKey,
	digestMessage,
	formatToolResultForMcp,
	isSideRequest,
	normalizeSystemPrompt,
	planTurn,
	ReplayBudgetError,
	type SessionLedger,
	stableStringify,
	userMessageToContentBlocks,
} from "./reconcile";
import {
	type ForkCandidate,
	hasForkCapability,
	hasResumeCapability,
	isExplicitSetupRejection,
	parseCompactionUpdate,
	prependSystemInstructions,
	SessionRecoveryState,
} from "./recovery";
import {
	AgentNoticeFilter,
	isGenericResourceExhaustedDetail,
	isHardQuotaDetail,
	isQuotaExhaustedDetail,
	type NoticeChunk,
} from "./notice-filter";
import { PromptWatchdog } from "./prompt-watchdog";
import { mapAcpUsage, type StepWriter, subtractUsage, zeroUsage } from "./step-writer";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_HOLD_LIMIT_MS = 165_000;
const DETACH_CANCEL_TIMEOUT_MS = 200;
const DETACH_DRAIN_TIMEOUT_MS = 5_000;
// Matches OMP agent-loop.ts terminal-tool-result abort reason without a runtime import.
const TERMINAL_TOOL_RESULT_REASON = Symbol.for("pi-agent-core.terminal-tool-result");

export interface AcpSessionHostOptions {
	serverId: string;
	config: AcpServerConfig;
	agentDir: string;
	metadata?: AcpServerMetadata;
	toolToJsonSchema?: (tool: Tool) => Record<string, unknown>;
	retriesExhaustedErrorId?: number;
	onMetadataUpdate?: (metadata: AcpServerMetadata) => void;
	diagnostics?: AcpDiagnostics;
	sessionId?: string;
	onDisposed?: (host: AcpSessionHost) => void;
}

interface ActivePromptState {
	sessionId: string;
	client: AcpSubprocessClient;
	epoch: number;
	promise: Promise<PromptResponse>;
	settled: boolean;
	response?: PromptResponse;
	error?: Error;
	reportedUsage: Usage;
	latestUsageUpdate?: SessionUpdateUsage;
	notices: AgentNoticeFilter;
	quotaDetail?: string;
	onQuota?: (detail: string) => void;
	onUpdate?: (notification: SessionNotification) => void;
}

type StepOutcome =
	| { kind: "tool_batch"; batch: ParkedToolCall[] }
	| { kind: "prompt_done"; response: PromptResponse }
	| { kind: "prompt_error"; error: Error }
	| { kind: "prompt_timeout"; timeoutMs: number; busy: boolean }
	| { kind: "rate_limited"; detail: string }
	| { kind: "aborted" };

function emitChunks(writer: StepWriter | undefined, chunks: readonly NoticeChunk[]): void {
	for (const chunk of chunks) {
		if (chunk.kind === "text") writer?.text(chunk.text);
		else writer?.thinking(chunk.text);
	}
}

async function settleWithin(
	promise: Promise<unknown>,
	timeoutMs: number,
): Promise<"resolved" | "rejected" | "timeout"> {
	const timedOut = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timedOut.resolve("timeout"), timeoutMs);
	timer.unref?.();
	try {
		return await Promise.race([
			promise.then(
				() => "resolved" as const,
				() => "rejected" as const,
			),
			timedOut.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

export class AcpSessionHost implements ProviderSessionState {
	readonly serverId: string;
	readonly #config: AcpServerConfig;
	readonly #agentDir: string;
	readonly #toolToJsonSchema?: (tool: Tool) => Record<string, unknown>;
	readonly #onMetadataUpdate?: (metadata: AcpServerMetadata) => void;
	readonly #retriesExhaustedErrorId?: number;
	readonly #diagnostics?: AcpDiagnostics;
	readonly #promptCloak: PromptCloakMatcher | undefined;
	readonly #sessionId: string | undefined;
	#onDisposed: ((host: AcpSessionHost) => void) | undefined;
	#client: AcpSubprocessClient | undefined;
	#bridge: McpToolBridge | undefined;
	#mcpSpec: McpServerSpec | undefined;
	#init: InitializeResponse | undefined;
	#processCwd: string | undefined;
	#activeSessionId: string | undefined;
	readonly #initialModelSelector: ModelSelectorStrategy;
	readonly #initialEffortMapping: EffortMapping | undefined;
	#modelSelector: ModelSelectorStrategy;
	#effortMapping: EffortMapping | undefined;
	#appliedModelId: string | undefined;
	#appliedEffortWire: string | undefined;
	#ledger: SessionLedger | undefined;
	readonly #recovery = new SessionRecoveryState();

	#activePrompt: ActivePromptState | undefined;
	#activeWriter: StepWriter | undefined;
	#hideThinkingSummary = false;
	#holdTimer: NodeTimeout | undefined;
	#clearParkedAbort: (() => void) | undefined;
	#idleTimer: NodeTimeout | undefined;
	readonly #emittedBatchCallIds = new Set<string>();
	readonly #detachedCallIds = new Set<string>();
	#detachingPromise: Promise<void> | undefined;

	#stepChain: Promise<void> = Promise.resolve();
	#disposed = false;
	#disposePromise: Promise<void> | undefined;
	#processEpoch = 0;
	#launchController: AbortController | undefined;
	#launchingClient: AcpSubprocessClient | undefined;
	#inFlightLaunch: Promise<void> | undefined;
	#sessionUpdateUnsub: (() => void) | undefined;
	#sessionGeneration = 0;
	#everExposedTools = false;
	#dirty = false;
	#unhealthy = false;
	#hadDetached = false;
	#pendingSteps = 0;
	#releasePromise: Promise<void> | undefined;
	#bridgeMode: "tcp" | "launch_http" | "session_http" | "stdio" | undefined;
	#bridgeBoundToSession = false;
	#appliedBridgeToolsKey: string | undefined;

	constructor(options: AcpSessionHostOptions) {
		this.serverId = options.serverId;
		this.#config = options.config;
		this.#agentDir = options.agentDir;
		this.#toolToJsonSchema = options.toolToJsonSchema;
		this.#onMetadataUpdate = options.onMetadataUpdate;
		this.#retriesExhaustedErrorId = options.retriesExhaustedErrorId;
		this.#diagnostics = options.diagnostics;
		this.#promptCloak = compilePromptCloak(options.config.promptCloak);
		this.#sessionId = typeof options.sessionId === "string" && options.sessionId.length > 0
			? options.sessionId
			: undefined;
		this.#onDisposed = options.onDisposed;
		this.#initialModelSelector = options.metadata?.modelSelector ?? { kind: "none" };
		this.#initialEffortMapping = options.metadata?.effortMapping;
		this.#modelSelector = this.#initialModelSelector;
		this.#effortMapping = this.#initialEffortMapping;
	}

	get isDisposed(): boolean {
		return this.#disposed;
	}

	get config(): AcpServerConfig {
		return this.#config;
	}

	get sessionId(): string | undefined {
		return this.#sessionId;
	}

	get hasLiveProcess(): boolean {
		return this.#client !== undefined && !this.#client.isClosed;
	}

	get activeSessionId(): string | undefined {
		return this.#activeSessionId;
	}

	get ledger(): SessionLedger | undefined {
		return this.#ledger;
	}

	runStep(
		model: Model,
		context: Context,
		options: SimpleStreamOptions | undefined,
		writer: StepWriter,
	): Promise<void> {
		this.#pendingSteps++;
		const next = this.#stepChain.then(
			() => this.#executeStep(model, context, options, writer),
			() => this.#executeStep(model, context, options, writer),
		);
		const tracked = next.finally(() => {
			this.#pendingSteps--;
		});
		this.#stepChain = tracked.catch(() => undefined);
		return tracked;
	}

	close(): void {
		void this.dispose();
	}

	releaseSession(sessionId: string): void {
		if (this.#sessionId === undefined || this.#sessionId !== sessionId) {
			return;
		}
		this.close();
	}

	async releaseForReuse(): Promise<boolean> {
		if (!this.#canReleaseForReuse()) {
			return false;
		}
		this.#clearSessionUpdateSubscription();
		this.#clearIdleTimer();
		const epoch = this.#processEpoch;
		const client = this.#client!;
		const bridge = this.#bridge!;
		const sessionId = this.#activeSessionId!;

		const releaseDone = Promise.withResolvers<void>();
		this.#releasePromise = releaseDone.promise;
		this.#stepChain = this.#stepChain.then(
			() => releaseDone.promise,
			() => releaseDone.promise,
		);

		try {
			const closed = await client.closeSession({ sessionId }).catch(() => false);
			if (
				this.#disposed ||
				this.#disposePromise !== undefined ||
				this.#processEpoch !== epoch ||
				this.#client !== client ||
				this.#bridge !== bridge
			) {
				return false;
			}
			if (!closed || client.isClosed) {
				this.#unhealthy = true;
				this.#dirty = true;
				this.#clearIdleTimer();
				this.#clearHoldTimer();
				this.#clearSessionUpdateSubscription();
				this.#ledger = undefined;
				this.#activeSessionId = undefined;
				await this.closeActiveProcess();
				return false;
			}
			const sameState =
				this.#activeSessionId === sessionId &&
				!this.#everExposedTools &&
				!this.#dirty &&
				!this.#unhealthy &&
				!this.#hadDetached &&
				this.#activePrompt === undefined &&
				this.#activeWriter === undefined &&
				this.#detachingPromise === undefined &&
				this.#emittedBatchCallIds.size === 0 &&
				this.#detachedCallIds.size === 0 &&
				!bridge.hasParkedCalls() &&
				!bridge.hasQueuedCalls() &&
				bridge.tools.length === 0;
			if (!sameState) {
				this.#unhealthy = true;
				this.#dirty = true;
				this.#clearIdleTimer();
				this.#clearHoldTimer();
				this.#clearSessionUpdateSubscription();
				this.#ledger = undefined;
				this.#activeSessionId = undefined;
				await this.closeActiveProcess();
				return false;
			}
			this.#resetSessionStateForReuse(client, bridge);
			if (this.#bridgeMode === "session_http") {
				this.#bridge = undefined;
				this.#mcpSpec = undefined;
				this.#appliedBridgeToolsKey = undefined;
				this.#bridgeBoundToSession = false;
				const mcpStopStartedAt = Date.now();
				await bridge.close().catch(() => undefined);
				this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
				if (
					this.#disposed ||
					this.#disposePromise !== undefined ||
					this.#processEpoch !== epoch ||
					this.#client !== client
				) {
					return false;
				}
			}
			if (this.#pendingSteps > 0) {
				return false;
			}
			return true;
		} finally {
			if (this.#releasePromise === releaseDone.promise) {
				this.#releasePromise = undefined;
			}
			releaseDone.resolve();
		}
	}

	#canReleaseForReuse(): boolean {
		if (this.#disposed || this.#disposePromise !== undefined) return false;
		if (this.#sessionId !== undefined) return false;
		if (this.#everExposedTools) return false;
		if (this.#dirty || this.#unhealthy || this.#hadDetached) return false;
		if (this.#pendingSteps > 0 || this.#releasePromise !== undefined) return false;
		if (this.#inFlightLaunch !== undefined || this.#launchController !== undefined || this.#launchingClient !== undefined) {
			return false;
		}
		if (this.#detachingPromise !== undefined) return false;
		if (this.#activePrompt !== undefined || this.#activeWriter !== undefined) return false;
		if (this.#emittedBatchCallIds.size > 0 || this.#detachedCallIds.size > 0) return false;
		const client = this.#client;
		const bridge = this.#bridge;
		if (!client || client.isClosed || !bridge || !this.#init || !this.#activeSessionId) return false;
		if (!client.supportsSessionClose) return false;
		if (bridge.hasParkedCalls() || bridge.hasQueuedCalls() || bridge.tools.length > 0) return false;
		if (!this.#ledger || this.#ledger.acpSessionId !== this.#activeSessionId) return false;
		return true;
	}

	#resetSessionStateForReuse(client: AcpSubprocessClient, bridge: McpToolBridge): void {
		this.#clearIdleTimer();
		this.#clearHoldTimer();
		this.#clearSessionUpdateSubscription();
		this.#ledger = undefined;
		this.#recovery.clearAll();
		this.#activeSessionId = undefined;
		this.#activePrompt = undefined;
		this.#activeWriter = undefined;
		this.#emittedBatchCallIds.clear();
		this.#detachedCallIds.clear();
		this.#hideThinkingSummary = false;
		this.#appliedModelId = undefined;
		this.#appliedEffortWire = undefined;
		this.#modelSelector = this.#initialModelSelector;
		this.#effortMapping = this.#initialEffortMapping;
		this.#dirty = true;
		bridge.cancelPendingCalls("ACP session closed for reuse");
		if (this.#bridgeMode !== "session_http") {
			bridge.setTools([]);
			this.#appliedBridgeToolsKey = "[]";
		}
		client.setAllowedToolNames([]);
	}

	#beginSessionUpdateSubscription(client: AcpSubprocessClient, epoch: number): number {
		this.#clearSessionUpdateSubscription();
		const sessionGeneration = ++this.#sessionGeneration;
		this.#sessionUpdateUnsub = client.onSessionUpdate((notification) =>
			this.#handleSessionUpdate(notification, client, epoch, sessionGeneration),
		);
		return sessionGeneration;
	}

	#clearSessionUpdateSubscription(): void {
		this.#sessionGeneration++;
		if (this.#sessionUpdateUnsub) {
			this.#sessionUpdateUnsub();
			this.#sessionUpdateUnsub = undefined;
		}
	}

	dispose(): Promise<void> {
		if (this.#disposePromise) return this.#disposePromise;
		this.#disposed = true;
		this.#clearHoldTimer();
		this.#clearIdleTimer();
		this.#emittedBatchCallIds.clear();
		this.#detachedCallIds.clear();
		this.#ledger = undefined;
		this.#recovery.clearAll();
		const disposeStartedAt = Date.now();
		const closePromise = this.closeActiveProcess();
		this.#disposePromise = closePromise.finally(() => {
			this.#diagnostics?.record("host.dispose", Math.max(0, Date.now() - disposeStartedAt));
		});
		this.#notifyDisposed();
		return this.#disposePromise;
	}

	#notifyDisposed(): void {
		const callback = this.#onDisposed;
		if (!callback) return;
		this.#onDisposed = undefined;
		callback(this);
	}

	async closeActiveProcess(): Promise<void> {
		this.#processEpoch++;
		this.#clearHoldTimer();
		this.#clearIdleTimer();
		this.#clearSessionUpdateSubscription();
		this.#unhealthy = false;
		this.#hadDetached = false;
		this.#dirty = true;
		const activePrompt = this.#activePrompt;
		this.#activePrompt = undefined;
		this.#emittedBatchCallIds.clear();
		this.#recovery.clearCheckpoints();
		this.#recovery.clearPendingPromptState();
		this.#activeSessionId = undefined;
		this.#appliedModelId = undefined;
		this.#appliedEffortWire = undefined;
		this.#mcpSpec = undefined;
		this.#init = undefined;
		this.#processCwd = undefined;
		this.#bridgeMode = undefined;
		this.#bridgeBoundToSession = false;
		this.#appliedBridgeToolsKey = undefined;

		const bridge = this.#bridge;
		this.#bridge = undefined;
		const client = this.#client;
		this.#client = undefined;

		const launchController = this.#launchController;
		this.#launchController = undefined;
		const launchingClient = this.#launchingClient;
		this.#launchingClient = undefined;
		const inFlightLaunch = this.#inFlightLaunch;

		if (launchController && !launchController.signal.aborted) {
			launchController.abort(new Error(`ACP session host for "${this.serverId}" has been closed`));
		}

		bridge?.cancelPendingCalls("ACP session closed");
		if (launchingClient && launchingClient !== client) {
			await launchingClient.close().catch(() => undefined);
		}
		if (client) {
			await client.close(activePrompt && !activePrompt.settled ? activePrompt.sessionId : undefined).catch(() => undefined);
		}
		if (bridge) {
			const mcpStopStartedAt = Date.now();
			await bridge.close().catch(() => undefined);
			this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
		}
		if (inFlightLaunch) {
			await inFlightLaunch;
		}
	}

	async #executeStep(
		model: Model,
		context: Context,
		options: SimpleStreamOptions | undefined,
		writer: StepWriter,
	): Promise<void> {
		if (this.#disposed) {
			writer.fail(new Error(`ACP session host for "${this.serverId}" has been closed`));
			return;
		}
		this.#dirty = true;
		const tools = restoreToolDescriptions(context.tools ?? [], context.systemPrompt);
		if (tools.length > 0) {
			this.#everExposedTools = true;
		}
		if (options?.signal?.aborted) {
			writer.abort();
			return;
		}

		this.#clearIdleTimer();
		this.#clearHoldTimer();
		this.#hideThinkingSummary = options?.hideThinkingSummary === true;

		const cwd = options?.cwd ?? process.cwd();
		const toolsKey = stableStringify(tools.map((tool) => toMcpTool(tool, this.#toolToJsonSchema)));

		if (this.#detachingPromise) {
			await this.#detachingPromise;
			this.#clearIdleTimer();
			this.#clearHoldTimer();
			if (this.#disposed) {
				writer.fail(this.#closedError());
				return;
			}
		}

		const currentBridge = this.#bridge;
		const isLaunchBoundBridge =
			this.#bridgeMode === "tcp" ||
			this.#bridgeMode === "launch_http" ||
			currentBridge?.tcpPort !== undefined ||
			usesMcpUrlPlaceholder(this.#config);
		// Bridges advertised at process launch can be cached across session/new.
		const processToolsChanged =
			currentBridge !== undefined &&
			isLaunchBoundBridge &&
			this.#appliedBridgeToolsKey !== toolsKey;

		if (this.#client && (this.#processCwd !== cwd || processToolsChanged)) {
			await this.closeActiveProcess();
			if (this.#disposed) {
				writer.fail(this.#closedError());
				return;
			}
		}

		let cloakedSystemPrompt: string | undefined;
		if (this.#promptCloak) {
			const cloakResult = this.#promptCloak(normalizeSystemPrompt(context.systemPrompt));
			cloakedSystemPrompt = cloakResult.text;
			if (cloakResult.matched.length > 0) {
				this.#diagnostics?.record("host.prompt_cloak_match");
			}
		}

		const computeTurnInputs = () => {
			const useStableBridgeGuidance =
				this.#config.liveToolUpdates === true &&
				this.#bridgeMode === "session_http" &&
				tools.length > 0;
			const systemPrompt = buildBridgeSystemPrompt(
				cloakedSystemPrompt ?? context.systemPrompt,
				tools,
				useStableBridgeGuidance ? { stableToolList: true } : undefined,
			);
			const sessionKey = computeSessionKey(cwd, systemPrompt);
			const compatibilityKey = computeCompatibilityKey(cwd, systemPrompt, tools, this.#toolToJsonSchema);
			const compatibilityMatches = this.#ledger?.compatibilityKey === compatibilityKey;
			const activeBridge = this.#bridge;
			const canLiveUpdateTools =
				!compatibilityMatches &&
				useStableBridgeGuidance &&
				activeBridge !== undefined &&
				activeBridge.hasToolSubscribers === true &&
				activeBridge.tools.length > 0 &&
				this.hasLiveProcess &&
				this.#activeSessionId !== undefined &&
				!this.#unhealthy &&
				!this.#hadDetached &&
				(!this.#activePrompt || this.#activePrompt.settled) &&
				this.#emittedBatchCallIds.size === 0 &&
				this.#detachedCallIds.size === 0 &&
				!activeBridge.hasParkedCalls() &&
				!activeBridge.hasQueuedCalls() &&
				this.#ledger !== undefined &&
				this.#ledger.acpSessionId === this.#activeSessionId &&
				this.#ledger.stableBridgeGuidance === true &&
				this.#ledger.hasTools === true &&
				this.#ledger.sessionKey === sessionKey;
			const expectedCallIds = this.#detachedCallIds.size > 0 ? this.#detachedCallIds : this.#emittedBatchCallIds;
			const plan = planTurn(context.messages, this.#ledger, {
				hasParkedCalls: this.#emittedBatchCallIds.size > 0,
				hasDetachedCalls: this.#detachedCallIds.size > 0,
				hasLiveProcess: this.hasLiveProcess && this.#activeSessionId !== undefined,
				compatibilityMatches: compatibilityMatches || canLiveUpdateTools,
				expectedCallIds,
			});
			return { useStableBridgeGuidance, systemPrompt, sessionKey, compatibilityKey, canLiveUpdateTools, plan };
		};

		let useStableBridgeGuidance = false;
		let systemPrompt = "";
		let sessionKey = "";
		let compatibilityKey = "";
		let preserveParentOnError = false;
		try {
			// If we are not continuing a parked turn (or compaction intervened during pending tools),
			// ensure no stale parked prompt remains open.
			const reconstructingAfterCompaction = this.#recovery.needsCompactionReconstruct;
			const prePlan = this.hasLiveProcess ? computeTurnInputs().plan : undefined;
			if (prePlan?.kind !== "resolve_parked" || reconstructingAfterCompaction) {
				this.#emittedBatchCallIds.clear();
				this.#detachedCallIds.clear();
				if (this.#activePrompt && !this.#activePrompt.settled) {
					await this.closeActiveProcess();
				}
			}
			// Don't launch a worker for a replay known to fail locally. Defer when
			// we might reattach or the server's MCP capabilities affect inline text.
			let checkedReplay: ContentBlock[] | undefined;
			if (
				this.#config.maxReplayBytes !== undefined && !this.hasLiveProcess &&
				!this.#ledger?.supportsResumeSession && !this.#ledger?.supportsLoadSession
			) {
				const { consumedSystemPrompt } = resolveSessionMeta(this.#config.sessionMeta, "");
				if (consumedSystemPrompt || !this.#config.liveToolUpdates || tools.length === 0) {
					const inline = consumedSystemPrompt ? undefined : buildBridgeSystemPrompt(cloakedSystemPrompt ?? context.systemPrompt, tools);
					checkedReplay = buildReplayBlocks(context.messages, inline, this.#config.maxReplayBytes);
				}
			}
			await this.#ensureProcess(cwd, tools, toolsKey, options?.signal);
			if (this.#disposed || !this.#client || !this.#bridge) {
				throw this.#closedError();
			}
			let stepEpoch = this.#processEpoch;
			let client = this.#client;
			let bridge = this.#bridge;

			const turnInputs = computeTurnInputs();
			useStableBridgeGuidance = turnInputs.useStableBridgeGuidance;
			systemPrompt = turnInputs.systemPrompt;
			sessionKey = turnInputs.sessionKey;
			compatibilityKey = turnInputs.compatibilityKey;
			const { canLiveUpdateTools } = turnInputs;
			const plan = reconstructingAfterCompaction
				? { kind: "fresh_replay" as const, messages: context.messages }
				: turnInputs.plan;

			if (plan.kind !== "resolve_parked" && (bridge.hasParkedCalls() || bridge.hasQueuedCalls())) {
				bridge.cancelPendingCalls("Tool calls are not allowed for this ACP turn.");
			}

			let promptToRun: ContentBlock[] | undefined;

			if (plan.kind === "fresh_replay") {
				const currentToolIdentities = captureToolIdentities(context.messages);
				const canAttemptFork =
					!reconstructingAfterCompaction &&
					this.hasLiveProcess &&
					!client.isClosed &&
					this.#activeSessionId !== undefined &&
					!this.#unhealthy &&
					!this.#hadDetached &&
					(!this.#activePrompt || this.#activePrompt.settled) &&
					this.#emittedBatchCallIds.size === 0 &&
					this.#detachedCallIds.size === 0 &&
					!bridge.hasParkedCalls() &&
					!bridge.hasQueuedCalls() &&
					client.supportsSessionFork &&
					hasForkCapability(this.#init) &&
					this.#config.forkMeta !== undefined;
				const forkCandidate = canAttemptFork
					? this.#recovery.findForkCandidate({
						ownerSessionId: this.#sessionId,
						sourceSessionId: this.#activeSessionId!,
						compatibilityKey,
						sessionKey,
						hasTools: tools.length > 0,
						stableBridgeGuidance: useStableBridgeGuidance,
						messages: context.messages,
						currentToolIdentities,
					})
					: undefined;

				let forked = false;
				if (forkCandidate) {
					const forkResult = await this.#tryForkSession(
						forkCandidate,
						this.#activeSessionId!,
						cwd,
						tools,
						toolsKey,
						model,
						options,
						stepEpoch,
						options?.signal,
					);
					if (forkResult.status === "uncertain") {
						preserveParentOnError = true;
						throw forkResult.error;
					}
					if (forkResult.status === "forked") {
						forked = true;
						bridge = forkResult.bridge;
						promptToRun = forkCandidate.suffixMessages.flatMap(userMessageToContentBlocks);
						if (promptToRun.length === 0) {
							promptToRun = [{ type: "text", text: "Continue." }];
						}
					}
				}

				if (!forked) {
					if (reconstructingAfterCompaction) {
						this.#diagnostics?.record("route.compaction_reconstruct");
					}
					if (this.#ledger !== undefined) {
						this.#diagnostics?.record("reason.fallback");
					}
					this.#diagnostics?.record("route.fresh_replay");
					if (this.#activeSessionId) {
						const oldSessionId = this.#activeSessionId;
						this.#clearSessionUpdateSubscription();
						this.#activeSessionId = undefined;
						const closed = client.supportsSessionClose
							? await client.closeSession({ sessionId: oldSessionId }, options?.signal).catch(() => false)
							: false;
						this.#throwIfStaleEpoch(stepEpoch);
						if (!closed || client.isClosed) {
							await this.closeActiveProcess();
							if (this.#disposed) {
								throw this.#closedError();
							}
							options?.signal?.throwIfAborted();
							await this.#ensureProcess(cwd, tools, toolsKey, options?.signal);
							if (this.#disposed || !this.#client || !this.#bridge) {
								throw this.#closedError();
							}
							stepEpoch = this.#processEpoch;
							client = this.#client;
							bridge = this.#bridge;
						} else {
							this.#clearIdleTimer();
							this.#ledger = undefined;
							this.#appliedModelId = undefined;
							this.#appliedEffortWire = undefined;
							this.#modelSelector = this.#initialModelSelector;
							this.#effortMapping = this.#initialEffortMapping;
						}
					}
					const prepared = await this.#prepareFreshReplayPrompt(
						client,
						tools,
						toolsKey,
						cwd,
						systemPrompt,
						plan.messages,
						model,
						options,
						stepEpoch,
						checkedReplay,
					);
					bridge = prepared.bridge;
					promptToRun = prepared.prompt;
				}
			} else if (plan.kind === "resume_load") {
				const attached = await this.#tryAttachSession(
					this.#ledger!.acpSessionId,
					cwd,
					systemPrompt,
					tools,
					toolsKey,
					model,
					options,
					stepEpoch,
					options?.signal,
				);
				bridge = attached.bridge;
				if (attached.attached) {
					promptToRun = plan.deltaMessages.flatMap(userMessageToContentBlocks);
					if (promptToRun.length === 0) {
						promptToRun = [{ type: "text", text: "Continue." }];
					}
					const refreshForCompaction = this.#recovery.consumeInstructionRefresh();
					if (attached.needsInstructionRefresh || refreshForCompaction) {
						promptToRun = prependSystemInstructions(promptToRun, systemPrompt);
					}
				} else {
					this.#diagnostics?.record("reason.fallback");
					this.#diagnostics?.record("route.fresh_replay");
					const prepared = await this.#prepareFreshReplayPrompt(
						client,
						tools,
						toolsKey,
						cwd,
						systemPrompt,
						context.messages,
						model,
						options,
						stepEpoch,
					);
					bridge = prepared.bridge;
					promptToRun = prepared.prompt;
				}
			} else if (plan.kind === "delta_prompt") {
				if (canLiveUpdateTools) {
					this.#setBridgeTools(bridge, tools, toolsKey);
					client.setAllowedToolNames(tools.map((t) => t.name));
				}
				await this.#applyModelAndEffort(this.#activeSessionId!, model, options, false, options?.signal);
				promptToRun = plan.deltaMessages.flatMap(userMessageToContentBlocks);
				if (promptToRun.length === 0) {
					promptToRun = [{ type: "text", text: "Continue." }];
				}
				if (this.#recovery.consumeInstructionRefresh()) {
					promptToRun = prependSystemInstructions(promptToRun, systemPrompt);
				}
				this.#diagnostics?.record("route.delta");
			} else {
				// resolve_parked
				const detachedResults = plan.toolResults.filter((tr) => this.#detachedCallIds.has(tr.toolCallId));
				const liveResults = plan.toolResults.filter((tr) => !this.#detachedCallIds.has(tr.toolCallId));

				if (detachedResults.length > 0 && liveResults.length === 0) {
					this.#detachedCallIds.clear();
					if (!this.#activeSessionId) {
						this.#diagnostics?.record("reason.fallback");
						this.#diagnostics?.record("route.fresh_replay");
						const prepared = await this.#prepareFreshReplayPrompt(
							client,
							tools,
							toolsKey,
							cwd,
							systemPrompt,
							context.messages,
							model,
							options,
							stepEpoch,
						);
						bridge = prepared.bridge;
						promptToRun = prepared.prompt;
					} else {
						await this.#applyModelAndEffort(this.#activeSessionId, model, options, false, options?.signal);
						promptToRun = buildLateToolResultBlocks(detachedResults, plan.steering);
						if (this.#recovery.consumeInstructionRefresh()) {
							promptToRun = prependSystemInstructions(promptToRun, systemPrompt);
						}
						this.#diagnostics?.record("route.resolve_parked");
					}
				} else {
					this.#emittedBatchCallIds.clear();
					if (!this.#activePrompt || this.#activePrompt.epoch !== stepEpoch || this.#activePrompt.client !== client) {
						// Process died while parked; fall back to fresh replay.
						this.#diagnostics?.record("reason.fallback");
						this.#diagnostics?.record("route.fresh_replay");
						const prepared = await this.#prepareFreshReplayPrompt(
							client,
							tools,
							toolsKey,
							cwd,
							systemPrompt,
							context.messages,
							model,
							options,
							stepEpoch,
						);
						bridge = prepared.bridge;
						promptToRun = prepared.prompt;
					} else {
						// Set writer BEFORE resolving MCP calls so streaming response chunks flow directly into this step.
						this.#activeWriter = writer;
						this.#diagnostics?.record("route.resolve_parked");
						const supportsImages = this.#init?.agentCapabilities?.promptCapabilities?.image === true;
						for (let i = 0; i < liveResults.length; i++) {
							const tr = liveResults[i]!;
							const isLast = i === liveResults.length - 1;
							const output = formatToolResultForMcp(tr, isLast ? plan.steering : [], { supportsImages });
							bridge.resolveCall(tr.toolCallId, output);
						}
					}
				}
			}
			this.#throwIfStaleEpoch(stepEpoch);
			if (promptToRun) {
				this.#activeWriter = writer;
				this.#startPrompt(this.#activeSessionId!, promptToRun);
			}

			const activePrompt = this.#activePrompt;
			if (!activePrompt || activePrompt.epoch !== stepEpoch || activePrompt.client !== client) {
				throw new Error("ACP turn started without an active prompt");
			}

			const allowTools = tools.length > 0 || plan.kind === "resolve_parked";
			const outcome = await this.#awaitStepOutcome(activePrompt, bridge, options?.signal, allowTools);

			if (outcome.kind === "aborted") {
				this.#activeWriter = undefined;
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				this.#diagnostics?.record("host.cancel");
				this.#diagnostics?.record("reason.cancel");
				writer.abort();
				await this.closeActiveProcess();
				return;
			}

			if (outcome.kind === "prompt_timeout") {
				this.#activeWriter = undefined;
				if (options?.signal?.aborted) {
					this.#ledger = undefined;
					this.#recovery.clearForNewSession();
					this.#diagnostics?.record("host.cancel");
					this.#diagnostics?.record("reason.cancel");
					writer.abort();
					await this.closeActiveProcess();
					return;
				}
				if (this.#disposed || this.#processEpoch !== stepEpoch || this.#client !== client) {
					writer.fail(this.#closedError());
					return;
				}
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				emitChunks(writer, activePrompt.notices.release());
				this.#diagnostics?.record("reason.prompt_timeout");
				const label = this.#config.name ?? this.serverId;
				const error = new Error(
					outcome.busy
						? `ACP server "${label}" prompt timed out after ${outcome.timeoutMs}ms waiting for backend tool progress`
						: `ACP server "${label}" prompt timed out after ${outcome.timeoutMs}ms without progress`,
				);
				writer.fail(error);
				await this.closeActiveProcess();
				return;
			}

			if (outcome.kind === "prompt_error") {
				this.#activeWriter = undefined;
				this.#activePrompt = undefined;
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				if (options?.signal?.aborted) {
					this.#diagnostics?.record("host.cancel");
					this.#diagnostics?.record("reason.cancel");
					writer.abort();
					await this.closeActiveProcess();
					return;
				}
				if (!this.#disposed) {
					this.#diagnostics?.record("reason.error");
				}
				writer.fail(this.#normalizePromptError(outcome.error));
				if (this.#client?.isClosed) {
					await this.closeActiveProcess();
				} else {
					this.#unhealthy = true;
				}
				return;
			}
			if (outcome.kind === "rate_limited") {
				// The agent reported upstream quota exhaustion as text. Fail with a 429 before
				// any of it commits so omp can retry, rotate, or walk its fallback chain; the
				// next turn replays into a fresh session.
				this.#activeWriter = undefined;
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				if (options?.signal?.aborted) {
					this.#diagnostics?.record("host.cancel");
					this.#diagnostics?.record("reason.cancel");
					writer.abort();
					await this.closeActiveProcess();
					return;
				}
				this.#diagnostics?.record("reason.error");
				writer.fail(this.#rateLimitError(outcome.detail));
				await this.closeActiveProcess();
				return;
			}
			if (outcome.kind === "tool_batch") {
				this.#activeWriter = undefined;
				this.#emittedBatchCallIds.clear();
				emitChunks(writer, activePrompt.notices.release());
				for (const call of outcome.batch) {
					this.#emittedBatchCallIds.add(call.callId);
					writer.toolCall({
						type: "toolCall",
						id: call.callId,
						name: call.name,
						arguments: call.arguments,
					});
				}
				if (activePrompt.latestUsageUpdate) {
					const interimRaw = mapAcpUsage(undefined, activePrompt.latestUsageUpdate);
					const delta = subtractUsage(interimRaw, activePrompt.reportedUsage);
					if (delta.totalTokens > 0 || delta.contextTokens !== undefined) {
						writer.applyUsage(delta);
						activePrompt.reportedUsage = interimRaw;
					}
				}
				if (!this.#disposed && this.#processEpoch === stepEpoch) {
					this.#ledger = {
						acpSessionId: this.#activeSessionId!,
						compatibilityKey,
						sessionKey,
						hasTools: tools.length > 0,
						stableBridgeGuidance: useStableBridgeGuidance,
						digests: [...context.messages.map(digestMessage), digestMessage(writer.output)],
						toolIdentities: captureToolIdentities(context.messages),
						supportsLoadSession: this.#init?.agentCapabilities?.loadSession === true,
						supportsResumeSession: client.supportsSessionResume,
					};
					this.#recovery.markToolBatchEmitted();
					this.#armHoldTimer(activePrompt, options?.signal);
				}
				writer.finish("toolUse");
				return;
			}

			// prompt_done
			this.#activeWriter = undefined;
			this.#activePrompt = undefined;

			if (options?.signal?.aborted) {
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				this.#diagnostics?.record("host.cancel");
				this.#diagnostics?.record("reason.cancel");
				writer.abort();
				await this.closeActiveProcess();
				return;
			}

			const tail = activePrompt.notices.end();
			const quotaDetail = activePrompt.quotaDetail ?? tail.quotaDetail;
			if (quotaDetail) {
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				this.#diagnostics?.record("reason.error");
				writer.fail(this.#rateLimitError(quotaDetail));
				await this.closeActiveProcess();
				return;
			}
			emitChunks(writer, tail.visible);

			if (outcome.response.stopReason === "cancelled") {
				this.#ledger = undefined;
				this.#recovery.clearForNewSession();
				this.#diagnostics?.record("reason.cancel");
				writer.abort("ACP prompt was cancelled");
				await this.closeActiveProcess();
				return;
			}
			const finalRaw = mapAcpUsage(outcome.response.usage, activePrompt.latestUsageUpdate);
			const deltaUsage = subtractUsage(finalRaw, activePrompt.reportedUsage);
			writer.applyUsage(deltaUsage);

			const toolIdentities = captureToolIdentities(context.messages);
			if (!this.#disposed && this.#processEpoch === stepEpoch) {
				this.#ledger = {
					acpSessionId: this.#activeSessionId!,
					compatibilityKey,
					sessionKey,
					hasTools: tools.length > 0,
					stableBridgeGuidance: useStableBridgeGuidance,
					digests: [...context.messages.map(digestMessage), digestMessage(writer.output)],
					toolIdentities,
					supportsLoadSession: this.#init?.agentCapabilities?.loadSession === true,
					supportsResumeSession: client.supportsSessionResume,
				};
			}

			const stopReason = outcome.response.stopReason === "max_tokens" ? "length" : "stop";
			writer.finish(stopReason);
			if (!this.#disposed && this.#processEpoch === stepEpoch) {
				const isCleanSession =
					this.#client === client &&
					!client.isClosed &&
					this.#activeSessionId !== undefined &&
					this.#ledger?.acpSessionId === this.#activeSessionId &&
					!this.#unhealthy &&
					!this.#hadDetached &&
					this.#emittedBatchCallIds.size === 0 &&
					this.#detachedCallIds.size === 0 &&
					!bridge.hasParkedCalls() &&
					!bridge.hasQueuedCalls();
				if (stopReason === "stop" && isCleanSession) {
					this.#dirty = false;
				}
				if (outcome.response.stopReason === "end_turn" && stopReason === "stop" && isCleanSession) {
					const captured = this.#recovery.captureEndTurnCheckpoint({
						ownerSessionId: this.#sessionId,
						sourceSessionId: this.#activeSessionId!,
						compatibilityKey,
						sessionKey,
						hasTools: tools.length > 0,
						stableBridgeGuidance: useStableBridgeGuidance,
						digests: this.#ledger!.digests,
						toolIdentities,
					});
					if (captured) {
						this.#diagnostics?.record("route.checkpoint_capture");
					}
				} else {
					this.#recovery.clearPendingPromptState();
				}
				this.#armIdleTimer();
			}
		} catch (error) {
			this.#activeWriter = undefined;
			if (
				preserveParentOnError &&
				!this.#disposed &&
				!options?.signal?.aborted &&
				this.#client !== undefined &&
				!this.#client.isClosed
			) {
				this.#diagnostics?.record("reason.error");
				writer.fail(error instanceof Error ? this.#normalizePromptError(error) : error);
				if (!this.#activePrompt) {
					this.#armIdleTimer();
				}
				return;
			}
			this.#ledger = undefined;
			this.#recovery.clearForNewSession();
			if (options?.signal?.aborted) {
				this.#diagnostics?.record("host.cancel");
				this.#diagnostics?.record("reason.cancel");
				writer.abort();
				if (!this.#disposed) {
					await this.closeActiveProcess();
				}
				return;
			}
			if (!this.#disposed) {
				this.#diagnostics?.record("reason.error");
			}
			if (error instanceof ReplayBudgetError) {
				if (!this.#disposed) await this.closeActiveProcess();
				if (options?.signal?.aborted) {
					writer.abort();
				} else if (isSideRequest(options)) {
					// OMP's summarizer halves its serialized window on overflow text.
					// A side request must never ask to compact the parent session.
					writer.fail(new Error(`ACP side prompt is too long (${error.size}). Use a smaller input window.`));
				} else {
					writer.fail(error, { requiresCompaction: error.canCompact });
				}
				return;
			}
			writer.fail(error instanceof Error ? this.#normalizePromptError(error) : error);
			if (!this.#disposed && this.#client?.isClosed) {
				await this.closeActiveProcess();
			} else if (!this.#disposed && this.#client) {
				this.#unhealthy = true;
			}
		}
	}

	#closedError(): Error {
		return new Error(`ACP session host for "${this.serverId}" has been closed`);
	}

	#throwIfStaleEpoch(epoch: number): void {
		if (this.#disposed || this.#processEpoch !== epoch) {
			throw this.#closedError();
		}
	}

	#createBridge(tools: readonly Tool[]): McpToolBridge {
		const bridge = new McpToolBridge({
			toolToJsonSchema: this.#toolToJsonSchema,
			liveToolUpdates: this.#config.liveToolUpdates === true,
			...(this.#config.mcpToolMeta !== undefined ? { mcpToolMeta: this.#config.mcpToolMeta } : {}),
		});
		bridge.setTools(tools);
		return bridge;
	}

	#setBridgeTools(bridge: McpToolBridge, tools: readonly Tool[], toolsKey: string): void {
		if (this.#appliedBridgeToolsKey === toolsKey) return;
		bridge.setTools(tools);
		this.#appliedBridgeToolsKey = toolsKey;
	}

	async #rotateSessionHttpBridge(
		tools: readonly Tool[],
		toolsKey: string,
		epoch: number,
		signal?: AbortSignal,
	): Promise<McpToolBridge> {
		const oldBridge = this.#bridge;
		this.#bridge = undefined;
		this.#mcpSpec = undefined;
		this.#appliedBridgeToolsKey = undefined;
		this.#bridgeBoundToSession = false;

		if (oldBridge) {
			oldBridge.cancelPendingCalls("ACP session rotated");
			const mcpStopStartedAt = Date.now();
			await oldBridge.close().catch(() => undefined);
			this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
		}

		this.#throwIfStaleEpoch(epoch);
		signal?.throwIfAborted();

		const newBridge = this.#createBridge(tools);
		let newSpec: McpServerSpec;
		try {
			const mcpStartedAt = Date.now();
			newSpec = await newBridge.startHttp();
			this.#diagnostics?.record("host.mcp_start", Math.max(0, Date.now() - mcpStartedAt));
		} catch (error) {
			const mcpStopStartedAt = Date.now();
			await newBridge.close().catch(() => undefined);
			this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
			throw error;
		}

		if (this.#disposed || this.#processEpoch !== epoch || signal?.aborted) {
			const mcpStopStartedAt = Date.now();
			await newBridge.close().catch(() => undefined);
			this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
			signal?.throwIfAborted();
			throw this.#closedError();
		}

		this.#bridge = newBridge;
		this.#mcpSpec = newSpec;
		this.#appliedBridgeToolsKey = toolsKey;
		this.#bridgeBoundToSession = false;
		return newBridge;
	}

	async #ensureBridgeForNewSession(
		client: AcpSubprocessClient,
		tools: readonly Tool[],
		toolsKey: string,
		epoch: number,
		signal?: AbortSignal,
	): Promise<McpToolBridge> {
		let bridge = this.#bridge;
		if (this.#bridgeMode === "session_http" && (!bridge || this.#bridgeBoundToSession)) {
			bridge = await this.#rotateSessionHttpBridge(tools, toolsKey, epoch, signal);
		}
		if (!bridge) {
			throw this.#closedError();
		}
		this.#setBridgeTools(bridge, tools, toolsKey);
		client.setAllowedToolNames(tools.map((t) => t.name));
		return bridge;
	}

	async #ensureProcess(cwd: string, tools: readonly Tool[], toolsKey: string, signal?: AbortSignal): Promise<void> {
		if (this.#disposed) {
			throw this.#closedError();
		}
		if (this.#client && !this.#client.isClosed) {
			if (this.#bridge) {
				return;
			}
			if (this.#bridgeMode === "session_http") {
				await this.#rotateSessionHttpBridge(tools, toolsKey, this.#processEpoch, signal);
				return;
			}
		}
		await this.closeActiveProcess();
		if (this.#disposed) {
			throw this.#closedError();
		}

		const epoch = this.#processEpoch;
		const launchStartedAt = Date.now();
		const startupTimeoutMs = this.#config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
		const startupController = new AbortController();
		this.#launchController = startupController;
		const launchDone = Promise.withResolvers<void>();
		this.#inFlightLaunch = launchDone.promise;
		let timedOut = false;

		const onExternalAbort = () => startupController.abort(signal?.reason);
		signal?.addEventListener("abort", onExternalAbort, { once: true });
		const timer = setTimeout(() => {
			if (this.#disposed || this.#processEpoch !== epoch || startupController.signal.aborted) {
				return;
			}
			timedOut = true;
			this.#diagnostics?.record("reason.startup_timeout");
			startupController.abort(
				new Error(`ACP server "${this.serverId}" startup timed out after ${startupTimeoutMs}ms`),
			);
		}, startupTimeoutMs);
		timer.unref?.();

		const ensureValid = () => {
			if (this.#disposed || this.#processEpoch !== epoch) {
				throw this.#closedError();
			}
			if (startupController.signal.aborted) {
				throw startupController.signal.reason instanceof Error
					? startupController.signal.reason
					: new Error(`ACP server "${this.serverId}" startup aborted`);
			}
		};

		if (tools.length > 0) {
			this.#everExposedTools = true;
		}
		const bridge = this.#createBridge(tools);
		let client: AcpSubprocessClient | undefined;
		let bridgeStarted = false;

		try {
			ensureValid();
			const transportMode = resolveEffectiveTransportMode(this.#config);
			const hasUrlPlaceholder = usesMcpUrlPlaceholder(this.#config);
			let mcpSpec: McpServerSpec | undefined;
			let bridgeMode: "tcp" | "launch_http" | "session_http" | "stdio" = "stdio";

			if (transportMode === "tcp") {
				const mcpStartedAt = Date.now();
				await bridge.startTcp();
				bridgeStarted = true;
				bridgeMode = "tcp";
				this.#diagnostics?.record("host.mcp_start", Math.max(0, Date.now() - mcpStartedAt));
				ensureValid();
			}
			if (hasUrlPlaceholder) {
				const mcpStartedAt = Date.now();
				mcpSpec = await bridge.startHttp();
				bridgeStarted = true;
				bridgeMode = "launch_http";
				this.#diagnostics?.record("host.mcp_start", Math.max(0, Date.now() - mcpStartedAt));
				ensureValid();
			}

			const launch = resolveLaunchSpec(this.serverId, this.#config, {
				agentDir: this.#agentDir,
				mcpPort: bridge.tcpPort,
				mcpUrl: bridge.httpUrl,
			});
			await stageServerFiles(launch.stateDir, this.#config.stageFiles);
			ensureValid();

			let createdClient: AcpSubprocessClient;
			createdClient = new AcpSubprocessClient({
				command: launch.command,
				args: launch.args,
				cwd,
				env: launch.env,
				allowedToolNames: tools.map((t) => t.name),
			});
			client = createdClient;
			this.#launchingClient = client;
			ensureValid();

			const init = await client.initialize(startupController.signal);
			ensureValid();

			if (transportMode !== "tcp" && !mcpSpec) {
				const supportsHttp = init.agentCapabilities?.mcpCapabilities?.http === true;
				if (transportMode === "http" && !supportsHttp) {
					throw new Error(
						`ACP server "${this.serverId}" does not advertise HTTP MCP support (mcpCapabilities.http)`,
					);
				}
				const preferHttp = transportMode === "http" || (transportMode !== "stdio" && supportsHttp);
				const mcpStartedAt = Date.now();
				mcpSpec = preferHttp ? await bridge.startHttp() : await bridge.startStdio();
				bridgeStarted = true;
				bridgeMode = preferHttp ? "session_http" : "stdio";
				this.#diagnostics?.record("host.mcp_start", Math.max(0, Date.now() - mcpStartedAt));
				ensureValid();
			}

			if (this.#disposed || this.#processEpoch !== epoch) {
				throw this.#closedError();
			}
			this.#client = client;
			this.#bridge = bridge;
			this.#bridgeMode = bridgeMode;
			this.#bridgeBoundToSession = false;
			this.#appliedBridgeToolsKey = toolsKey;
			this.#mcpSpec = mcpSpec;
			this.#init = init;
			this.#processCwd = cwd;
		} catch (error) {
			if (!timedOut && !this.#disposed && this.#processEpoch === epoch && !signal?.aborted) {
				this.#diagnostics?.record("reason.error");
			}
			if (client) await client.close().catch(() => undefined);
			const mcpStopStartedAt = bridgeStarted ? Date.now() : undefined;
			await bridge.close().catch(() => undefined);
			if (mcpStopStartedAt !== undefined) {
				this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
			}
			throw error;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onExternalAbort);
			if (this.#launchController === startupController) {
				this.#launchController = undefined;
			}
			if (this.#launchingClient === client) {
				this.#launchingClient = undefined;
			}
			if (this.#inFlightLaunch === launchDone.promise) {
				this.#inFlightLaunch = undefined;
			}
			this.#diagnostics?.record("host.start", Math.max(0, Date.now() - launchStartedAt));
			launchDone.resolve();
		}
	}

	async #prepareFreshReplayPrompt(
		client: AcpSubprocessClient,
		tools: readonly Tool[],
		toolsKey: string,
		cwd: string,
		systemPrompt: string,
		messages: readonly Message[],
		model: Model,
		options: SimpleStreamOptions | undefined,
		epoch: number,
		checkedReplay?: ContentBlock[],
	): Promise<{ bridge: McpToolBridge; prompt: ContentBlock[] }> {
		this.#throwIfStaleEpoch(epoch);
		const signal = options?.signal;
		const { meta, consumedSystemPrompt } = resolveSessionMeta(this.#config.sessionMeta, systemPrompt);
		const buildPrompt = (instructions?: string) => buildReplayBlocks(messages, instructions, this.#config.maxReplayBytes);
		let prompt = checkedReplay ?? buildPrompt(consumedSystemPrompt ? undefined : systemPrompt);
		const bridge = await this.#ensureBridgeForNewSession(client, tools, toolsKey, epoch, signal);
		const startedAt = Date.now();
		try {
			this.#throwIfStaleEpoch(epoch);
			const mcpServers = this.#mcpSpec ? [this.#mcpSpec] : [];

			let created: NewSessionResponse;
			if (this.#bridgeMode === "session_http") {
				this.#bridgeBoundToSession = true;
			}
			try {
				created = await client.newSession(
					{ cwd, mcpServers, ...(meta ? { _meta: meta } : {}) },
					signal,
				);
			} catch (error) {
				if (meta && error instanceof AcpRpcError && error.code === -32602) {
					// A server rejecting metadata moves the policy into the replay budget.
					if (consumedSystemPrompt) prompt = buildPrompt(systemPrompt);
					created = await client.newSession({ cwd, mcpServers }, signal);
				} else {
					throw error;
				}
			}

			this.#throwIfStaleEpoch(epoch);
			this.#beginSessionUpdateSubscription(client, epoch);
			this.#activeSessionId = created.sessionId;
			this.#appliedModelId = undefined;
			this.#appliedEffortWire = undefined;
			this.#recovery.clearForNewSession();
			this.#updateMetadataFromSession(created);
			await this.#applyStaticSessionOptions(created.sessionId, signal);
			this.#throwIfStaleEpoch(epoch);
			await this.#applyModelAndEffort(created.sessionId, model, options, false, signal);
			this.#throwIfStaleEpoch(epoch);
			return { bridge, prompt };
		} finally {
			this.#diagnostics?.record("host.new_session", Math.max(0, Date.now() - startedAt));
		}
	}

	async #tryForkSession(
		candidate: ForkCandidate,
		parentSessionId: string,
		cwd: string,
		tools: readonly Tool[],
		toolsKey: string,
		model: Model,
		options: SimpleStreamOptions | undefined,
		epoch: number,
		signal?: AbortSignal,
	): Promise<
		| { status: "forked"; childSessionId: string; bridge: McpToolBridge }
		| { status: "rejected" }
		| { status: "uncertain"; error: unknown }
	> {
		const startedAt = Date.now();
		const client = this.#client!;
		const parentBridge = this.#bridge!;
		let childBridge: McpToolBridge | undefined;
		let createdFreshBridge = false;
		let childSpec = this.#mcpSpec;

		const closeChildBridge = async (): Promise<void> => {
			if (!createdFreshBridge || !childBridge) return;
			const toClose = childBridge;
			createdFreshBridge = false;
			childBridge = undefined;
			toClose.cancelPendingCalls("ACP fork failed");
			const mcpStopStartedAt = Date.now();
			await toClose.close().catch(() => undefined);
			this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
		};

		try {
			this.#throwIfStaleEpoch(epoch);
			const forkMeta = resolveForkMeta(this.#config.forkMeta!, candidate.checkpoint.messageId);

			if (this.#bridgeMode === "session_http" || this.#bridgeMode === "stdio") {
				const candidateBridge = this.#createBridge(tools);
				childBridge = candidateBridge;
				createdFreshBridge = true;
				try {
					const mcpStartedAt = Date.now();
					childSpec =
						this.#bridgeMode === "session_http"
							? await candidateBridge.startHttp()
							: await candidateBridge.startStdio();
					this.#diagnostics?.record("host.mcp_start", Math.max(0, Date.now() - mcpStartedAt));
				} catch (error) {
					await closeChildBridge();
					return { status: "uncertain", error };
				}
			}

			let forked: NewSessionResponse;
			try {
				forked = await client.forkSession(
					{
						sessionId: parentSessionId,
						cwd,
						mcpServers: childSpec ? [childSpec] : [],
						_meta: forkMeta,
					},
					signal,
				);
			} catch (error) {
				await closeChildBridge();
				if (signal?.aborted || this.#disposed || this.#processEpoch !== epoch) {
					throw error;
				}
				if (isExplicitSetupRejection(error)) {
					this.#diagnostics?.record("route.fork_fallback");
					return { status: "rejected" };
				}
				return { status: "uncertain", error };
			}

			if (this.#disposed || this.#processEpoch !== epoch || signal?.aborted) {
				await closeChildBridge();
				signal?.throwIfAborted();
				throw this.#closedError();
			}

			const childSessionId = typeof forked?.sessionId === "string" ? forked.sessionId : "";
			if (childSessionId.length === 0 || childSessionId === parentSessionId) {
				await closeChildBridge();
				return {
					status: "uncertain",
					error: new Error("ACP session/fork did not return a distinct child sessionId"),
				};
			}

			let activeBridge = parentBridge;
			if (createdFreshBridge && childBridge) {
				activeBridge = childBridge;
				createdFreshBridge = false;
				this.#bridge = activeBridge;
				this.#mcpSpec = childSpec;
				this.#appliedBridgeToolsKey = toolsKey;
				this.#bridgeBoundToSession = this.#bridgeMode === "session_http";
				parentBridge.cancelPendingCalls("ACP session forked");
				const mcpStopStartedAt = Date.now();
				await parentBridge.close().catch(() => undefined);
				this.#diagnostics?.record("host.mcp_stop", Math.max(0, Date.now() - mcpStopStartedAt));
			} else {
				this.#setBridgeTools(parentBridge, tools, toolsKey);
			}
			this.#throwIfStaleEpoch(epoch);
			client.setAllowedToolNames(tools.map((t) => t.name));
			this.#beginSessionUpdateSubscription(client, epoch);
			this.#activeSessionId = childSessionId;
			this.#appliedModelId = undefined;
			this.#appliedEffortWire = undefined;
			this.#recovery.clearForNewSession();
			this.#updateMetadataFromSession(forked);

			if (client.supportsSessionClose) {
				await client.closeSession({ sessionId: parentSessionId }, signal).catch(() => false);
			}
			this.#throwIfStaleEpoch(epoch);
			await this.#applyStaticSessionOptions(childSessionId, signal);
			this.#throwIfStaleEpoch(epoch);
			await this.#applyModelAndEffort(childSessionId, model, options, false, signal);
			this.#throwIfStaleEpoch(epoch);
			this.#diagnostics?.record("route.fork");
			return { status: "forked", childSessionId, bridge: activeBridge };
		} finally {
			await closeChildBridge();
			this.#diagnostics?.record("host.fork_session", Math.max(0, Date.now() - startedAt));
		}
	}

	async #tryAttachSession(
		sessionId: string,
		cwd: string,
		systemPrompt: string,
		tools: readonly Tool[],
		toolsKey: string,
		model: Model,
		options: SimpleStreamOptions | undefined,
		epoch: number,
		signal?: AbortSignal,
	): Promise<{ attached: boolean; needsInstructionRefresh: boolean; bridge: McpToolBridge }> {
		const client = this.#client!;
		let bridge = this.#bridge!;
		const initialMeta = resolveSessionMeta(this.#config.sessionMeta, systemPrompt);
		const canResume = client.supportsSessionResume && hasResumeCapability(this.#init);
		const canLoad = this.#init?.agentCapabilities?.loadSession === true;

		const attempt = async (mode: "resume" | "load") => {
			const startedAt = Date.now();
			const stage = mode === "resume" ? "host.resume_session" : "host.load_session";
			try {
				this.#throwIfStaleEpoch(epoch);
				const mcpServers = this.#mcpSpec ? [this.#mcpSpec] : [];
				let meta = initialMeta.meta;
				let consumedSystemPrompt = initialMeta.consumedSystemPrompt;
				if (this.#bridgeMode === "session_http") {
					this.#bridgeBoundToSession = true;
				}
				const call = (withMeta: boolean) => {
					const params = {
						sessionId,
						cwd,
						mcpServers,
						...(withMeta && meta ? { _meta: meta } : {}),
					};
					return mode === "resume" ? client.resumeSession(params, signal) : client.loadSession(params, signal);
				};

				let response;
				try {
					response = await call(true);
				} catch (error) {
					if (meta && error instanceof AcpRpcError && error.code === -32602) {
						meta = undefined;
						consumedSystemPrompt = false;
						response = await call(false);
					} else {
						throw error;
					}
				}
				return { ok: true as const, response, consumedSystemPrompt };
			} catch (error) {
				if (signal?.aborted || this.#disposed || this.#processEpoch !== epoch) {
					throw error;
				}
				if (isExplicitSetupRejection(error)) {
					return { ok: false as const };
				}
				throw error;
			} finally {
				this.#diagnostics?.record(stage, Math.max(0, Date.now() - startedAt));
			}
		};

		let selectedMode: "resume" | "load" | undefined;
		let result: { ok: true; response: Pick<NewSessionResponse, "configOptions" | "models">; consumedSystemPrompt: boolean } | undefined;

		if (canResume) {
			const res = await attempt("resume");
			if (res.ok) {
				selectedMode = "resume";
				result = res;
			} else {
				this.#diagnostics?.record("route.resume_fallback");
			}
		}

		if (!result && canLoad) {
			if (canResume && this.#bridgeMode === "session_http") {
				bridge = await this.#ensureBridgeForNewSession(client, tools, toolsKey, epoch, signal);
			}
			const res = await attempt("load");
			if (res.ok) {
				selectedMode = "load";
				result = res;
			} else if (!canResume) {
				this.#diagnostics?.record("route.resume_fallback");
			}
		}

		if (!result || !selectedMode) {
			return { attached: false, needsInstructionRefresh: false, bridge };
		}

		this.#throwIfStaleEpoch(epoch);
		this.#beginSessionUpdateSubscription(client, epoch);
		this.#activeSessionId = sessionId;
		this.#appliedModelId = undefined;
		this.#appliedEffortWire = undefined;
		this.#updateMetadataFromSession(result.response);
		await this.#applyStaticSessionOptions(sessionId, signal);
		this.#throwIfStaleEpoch(epoch);
		await this.#applyModelAndEffort(sessionId, model, options, false, signal);
		this.#throwIfStaleEpoch(epoch);
		this.#diagnostics?.record(selectedMode === "resume" ? "route.resume" : "route.load");
		return {
			attached: true,
			needsInstructionRefresh: initialMeta.consumedSystemPrompt && !result.consumedSystemPrompt,
			bridge,
		};
	}
	#updateMetadataFromSession(session: Pick<NewSessionResponse, "configOptions" | "models">): void {
		if (this.#disposed || !this.#init) return;
		const { selector } = extractModelEntriesFromSession(this.serverId, this.#config, this.#init, session);
		const effortMapping = parseEffortOption(session.configOptions, this.#config.effortOptionId);
		if (selector.kind !== "none" || this.#modelSelector.kind === "none") {
			this.#modelSelector = selector;
		}
		if (effortMapping) {
			this.#effortMapping = effortMapping;
		}
		// Record the server's active model/effort so we skip redundant set_model / set_config_option RPCs.
		if (selector.kind === "configOption") {
			const modelOpt = session.configOptions?.find((opt) =>
				opt.type === "select" && opt.id === selector.optionId
			);
			if (modelOpt && typeof modelOpt.currentValue === "string") {
				this.#appliedModelId = modelOpt.currentValue;
			}
		} else if (selector.kind === "legacySetModel" && typeof session.models?.currentModelId === "string") {
			this.#appliedModelId = session.models.currentModelId;
		}
		if (effortMapping?.defaultWireValue) {
			this.#appliedEffortWire = effortMapping.defaultWireValue;
		}
		this.#onMetadataUpdate?.({
			serverId: this.serverId,
			agentName: this.#init.agentInfo?.title ?? this.#init.agentInfo?.name,
			agentVersion: this.#init.agentInfo?.version,
			protocolVersion: this.#init.protocolVersion,
			supportsLoadSession: this.#init.agentCapabilities?.loadSession === true,
			supportsHttpMcp: this.#init.agentCapabilities?.mcpCapabilities?.http === true,
			supportsImagePrompt: this.#init.agentCapabilities?.promptCapabilities?.image === true,
			modelSelector: this.#modelSelector,
			...(this.#effortMapping ? { effortMapping: this.#effortMapping } : {}),
			discoveredAt: Date.now(),
		});
	}

	async #applyStaticSessionOptions(sessionId: string, signal?: AbortSignal): Promise<void> {
		const client = this.#client!;
		if (this.#config.mode) {
			try {
				await client.setSessionMode({ sessionId, modeId: this.#config.mode }, signal);
			} catch (error) {
				if (error instanceof AcpRpcError && error.code === -32601) {
					await client
						.setSessionConfigOption({ sessionId, configId: "mode", value: this.#config.mode }, signal)
						.catch(() => undefined);
				} else {
					throw error;
				}
			}
		}

		for (const [configId, value] of Object.entries(this.#config.options ?? {})) {
			await client.setSessionConfigOption({ sessionId, configId, value }, signal);
		}
	}

	async #applyModelAndEffort(
		sessionId: string,
		model: Model,
		options: SimpleStreamOptions | undefined,
		force: boolean,
		signal?: AbortSignal,
	): Promise<void> {
		const client = this.#client!;

		if (force || this.#appliedModelId !== model.id) {
			if (this.#modelSelector.kind === "configOption") {
				await client.setSessionConfigOption(
					{ sessionId, configId: this.#modelSelector.optionId, value: model.id },
					signal,
				);
			} else if (this.#modelSelector.kind === "legacySetModel") {
				await client.setSessionModel({ sessionId, modelId: model.id }, signal);
			}
			this.#appliedModelId = model.id;
		}

		if (this.#effortMapping) {
			let targetWire: string | undefined;
			if (options?.disableReasoning) {
				targetWire = this.#effortMapping.wireByEffort.minimal;
			} else if (options?.reasoning && options.reasoning !== "persistent") {
				targetWire = this.#effortMapping.wireByEffort[options.reasoning];
			}

			if (targetWire !== undefined && (force || this.#appliedEffortWire !== targetWire)) {
				await client.setSessionConfigOption(
					{ sessionId, configId: this.#effortMapping.optionId, value: targetWire },
					signal,
				);
				this.#appliedEffortWire = targetWire;
			}
		}
	}

	#startPrompt(sessionId: string, blocks: ContentBlock[]): ActivePromptState {
		const client = this.#client!;
		const epoch = this.#processEpoch;
		this.#recovery.beginPrompt();
		if (this.#init?.agentCapabilities?.promptCapabilities?.image !== true) {
			for (let i = 0; i < blocks.length; i++) {
				if (blocks[i]?.type === "image") blocks[i] = { type: "text", text: "[Image attachment]" };
			}
		}
		const promptStartedAt = Date.now();
		const rawPromise = client.prompt({ sessionId, prompt: blocks });
		const state: ActivePromptState = {
			sessionId,
			client,
			epoch,
			promise: rawPromise,
			settled: false,
			reportedUsage: zeroUsage(),
			notices: new AgentNoticeFilter(),
		};
		// Attach completion handlers immediately so unhandled rejections never escape.
		rawPromise.then(
			(response) => {
				state.settled = true;
				state.response = response;
				this.#diagnostics?.record("host.prompt", Math.max(0, Date.now() - promptStartedAt));
			},
			(error) => {
				state.settled = true;
				state.error = error instanceof Error ? error : new Error(String(error));
				this.#diagnostics?.record("host.prompt", Math.max(0, Date.now() - promptStartedAt));
			},
		);
		this.#activePrompt = state;
		return state;
	}

	async #awaitStepOutcome(
		activePrompt: ActivePromptState,
		bridge: McpToolBridge,
		signal?: AbortSignal,
		allowTools = true,
	): Promise<StepOutcome> {
		if (signal?.aborted) {
			return { kind: "aborted" };
		}
		if (activePrompt.quotaDetail) {
			return { kind: "rate_limited", detail: activePrompt.quotaDetail };
		}

		const { promise, resolve } = Promise.withResolvers<StepOutcome>();
		let settled = false;
		const finish = (outcome: StepOutcome) => {
			if (settled) return;
			settled = true;
			resolve(outcome);
		};

		const isCurrent = () =>
			!this.#disposed &&
			this.#processEpoch === activePrompt.epoch &&
			this.#client === activePrompt.client &&
			this.#activeSessionId === activePrompt.sessionId &&
			this.#activePrompt === activePrompt &&
			!activePrompt.settled;

		const watchdog = new PromptWatchdog({
			sessionId: activePrompt.sessionId,
			idleTimeoutMs: this.#config.promptIdleTimeoutMs,
			workIdleTimeoutMs: this.#config.promptWorkIdleTimeoutMs,
			isCurrent,
			onTimeout: ({ timeoutMs, busy }) => {
				if (signal?.aborted) {
					finish({ kind: "aborted" });
					return;
				}
				finish({ kind: "prompt_timeout", timeoutMs, busy });
			},
		});

		const detachHandler = allowTools
			? bridge.attachStepHandler((batch) => {
				finish({ kind: "tool_batch", batch });
			})
			: () => undefined;

		const onAbort = () => finish({ kind: "aborted" });
		signal?.addEventListener("abort", onAbort, { once: true });
		activePrompt.onQuota = (detail) => finish({ kind: "rate_limited", detail });
		activePrompt.onUpdate = watchdog.enabled
			? (notification) => {
				watchdog.observe(notification);
			}
			: undefined;

		activePrompt.promise.then(
			(response) => {
				if (allowTools && bridge.hasQueuedCalls()) {
					// Give the attached step handler's setImmediate flush priority when calls arrived concurrently.
					setImmediate(() => finish({ kind: "prompt_done", response }));
					return;
				}
				finish({ kind: "prompt_done", response });
			},
			(error) => {
				finish({
					kind: "prompt_error",
					error: error instanceof Error ? error : new Error(String(error)),
				});
			},
		);

		if (!settled) {
			watchdog.arm();
		}
		try {
			return await promise;
		} finally {
			watchdog.disarm();
			detachHandler();
			signal?.removeEventListener("abort", onAbort);
			activePrompt.onQuota = undefined;
			activePrompt.onUpdate = undefined;
		}
	}

	#handleSessionUpdate(
		notification: SessionNotification,
		client?: AcpSubprocessClient,
		epoch?: number,
		sessionGeneration?: number,
	): void {
		if (this.#disposed) return;
		if (epoch !== undefined && this.#processEpoch !== epoch) return;
		if (sessionGeneration !== undefined && this.#sessionGeneration !== sessionGeneration) return;
		if (client !== undefined && this.#client !== client) return;
		if (notification.sessionId !== this.#activeSessionId) return;
		const update = notification.update;
		const prompt = this.#activePrompt;
		if (
			prompt &&
			(prompt.sessionId !== notification.sessionId ||
				prompt.client !== this.#client ||
				prompt.epoch !== this.#processEpoch ||
				prompt.settled)
		) {
			return;
		}

		const compactionEvent = parseCompactionUpdate(update);
		if (compactionEvent.kind === "compaction") {
			const hasPendingTools =
				this.#emittedBatchCallIds.size > 0 ||
				this.#detachedCallIds.size > 0 ||
				(this.#bridge?.hasParkedCalls() ?? false) ||
				(this.#bridge?.hasQueuedCalls() ?? false);
			const { newlyCompleted } = this.#recovery.observeCompaction(compactionEvent, {
				hasPendingTools,
				hasActivePrompt: prompt !== undefined,
			});
			if (newlyCompleted) {
				this.#diagnostics?.record("route.compaction_completed");
			}
			return;
		}

		if (update.sessionUpdate === "usage_update") {
			if (prompt) {
				prompt.latestUsageUpdate = update as SessionUpdateUsage;
			}
			return;
		}

		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (prompt && !prompt.quotaDetail) {
				prompt.onUpdate?.(notification);
			}
			return;
		}

		if (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "agent_message_chunk") {
			if (update.sessionUpdate === "agent_message_chunk" && prompt && !prompt.quotaDetail) {
				this.#recovery.observeMessageChunk("messageId" in update ? update.messageId : undefined);
			}
			if (update.sessionUpdate === "agent_thought_chunk" && this.#hideThinkingSummary) {
				if (prompt && !prompt.quotaDetail) {
					prompt.onUpdate?.(notification);
				}
				return;
			}
			const content = "content" in update ? update.content : undefined;
			if (!content || typeof content !== "object" || !("text" in content) || typeof content.text !== "string") {
				return;
			}
			const kind = update.sessionUpdate === "agent_thought_chunk" ? "thinking" : "text";
			if (!prompt) {
				emitChunks(this.#activeWriter, [{ kind, text: content.text }]);
				return;
			}
			if (prompt.quotaDetail) return;
			const result = prompt.notices.push(kind, content.text);
			emitChunks(this.#activeWriter, result.visible);
			if (result.quotaDetail) {
				prompt.quotaDetail = result.quotaDetail;
				prompt.onQuota?.(result.quotaDetail);
				return;
			}
			prompt.onUpdate?.(notification);
		}
	}

	#normalizePromptError(error: Error): Error {
		if (error instanceof AcpRpcError) {
			const data = isPlainRecord(error.data) ? error.data : undefined;
			const rawStatus = data?.status ?? data?.statusCode ?? data?.httpStatus;
			if (rawStatus === 429 || error.code === 429 || isQuotaExhaustedDetail(error.message)) {
				const rawMs = data?.retryAfterMs ?? data?.retry_after_ms;
				const rawSec = data?.retryAfter ?? data?.retry_after;
				const retryAfterMs = typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0
					? rawMs
					: typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec > 0
						? rawSec * 1000
						: undefined;
				return this.#rateLimitError(error.message, retryAfterMs);
			}
		}
		return error;
	}

	#rateLimitError(
		detail: string,
		retryAfterMs?: number,
	): Error & { status: number; errorId?: number; errorClassificationMessage?: string } {
		const label = this.#config.name ?? this.serverId;
		const hasRetryHint = /\b(?:retry in|retryDelay|retry-after|resets?\s+in)\b/i.test(detail);
		const message = retryAfterMs !== undefined && !hasRetryHint
			? `${label}: ${detail}. Please retry in ${Math.round(retryAfterMs)}ms.`
			: `${label}: ${detail}`;
		const exhausted = (isHardQuotaDetail(detail) || this.#config.serverRetriesRateLimits === true) &&
			this.#retriesExhaustedErrorId !== undefined;
		// Generic gRPC ResourceExhausted boilerplate triggers UsageLimit (30m guessed block)
		// in OMP unless classified through a neutral 429 string; keep raw errorMessage intact.
		const errorClassificationMessage = isGenericResourceExhaustedDetail(detail)
			? "HTTP 429: Too many requests"
			: undefined;
		return Object.assign(new Error(message), {
			status: 429,
			...(exhausted ? { errorId: this.#retriesExhaustedErrorId } : {}),
			...(errorClassificationMessage !== undefined ? { errorClassificationMessage } : {}),
		});
	}

	#armHoldTimer(activePrompt: ActivePromptState, signal?: AbortSignal): void {
		this.#clearHoldTimer();
		const holdLimitMs = this.#config.holdLimitMs ?? DEFAULT_HOLD_LIMIT_MS;
		const epoch = activePrompt.epoch;
		const client = activePrompt.client;
		const sessionId = activePrompt.sessionId;
		const isCurrentOwner = (allowDetached = false) =>
			!this.#disposed &&
			this.#processEpoch === epoch &&
			this.#client === client &&
			this.#activeSessionId === sessionId &&
			!this.#activeWriter &&
			(this.#activePrompt === activePrompt ||
				(allowDetached && this.#activePrompt === undefined && this.#detachedCallIds.size > 0));
		if (signal) {
			let released = false;
			const onParkedAbort = () => {
				if (released) return;
				released = true;
				this.#clearParkedAbort = undefined;
				if (signal.reason !== TERMINAL_TOOL_RESULT_REASON || !isCurrentOwner(true)) {
					return;
				}
				this.close();
			};
			if (signal.aborted) {
				onParkedAbort();
				if (this.#disposed) {
					return;
				}
			} else {
				signal.addEventListener("abort", onParkedAbort, { once: true });
				this.#clearParkedAbort = () => {
					released = true;
					signal.removeEventListener("abort", onParkedAbort);
				};
			}
		}
		this.#holdTimer = setTimeout(() => {
			this.#holdTimer = undefined;
			if (!isCurrentOwner()) {
				return;
			}
			let detachPromise: Promise<void>;
			detachPromise = this.#detachParkedPrompt(activePrompt).finally(() => {
				if (this.#detachingPromise === detachPromise) {
					this.#detachingPromise = undefined;
				}
			});
			this.#detachingPromise = detachPromise;
		}, holdLimitMs);
		this.#holdTimer.unref?.();
	}

	async #detachParkedPrompt(activePrompt: ActivePromptState): Promise<void> {
		const bridge = this.#bridge;
		const client = this.#client;
		const epoch = activePrompt.epoch;
		if (
			this.#disposed ||
			this.#processEpoch !== epoch ||
			this.#client !== activePrompt.client ||
			this.#activeSessionId !== activePrompt.sessionId ||
			this.#activePrompt !== activePrompt ||
			!bridge ||
			!client
		) {
			return;
		}

		this.#hadDetached = true;
		this.#dirty = true;
		for (const callId of this.#emittedBatchCallIds) {
			this.#detachedCallIds.add(callId);
		}
		this.#emittedBatchCallIds.clear();

		let cancelResult: "resolved" | "rejected" | "timeout" = "resolved";
		if (!activePrompt.settled) {
			this.#diagnostics?.record("host.cancel");
			cancelResult = await settleWithin(
				client.cancel({ sessionId: activePrompt.sessionId }),
				DETACH_CANCEL_TIMEOUT_MS,
			);
			if (this.#disposed || this.#processEpoch !== epoch || this.#client !== client) {
				return;
			}
		}

		bridge.cancelPendingCalls(
			"Tool execution exceeded MCP hold deadline; result will be delivered in the next prompt.",
		);

		const drainResult = cancelResult === "resolved"
			? await settleWithin(activePrompt.promise, DETACH_DRAIN_TIMEOUT_MS)
			: "timeout";
		if (this.#disposed || this.#processEpoch !== epoch || this.#client !== client) {
			return;
		}

		const drainUncertain =
			cancelResult !== "resolved" ||
			drainResult !== "resolved" ||
			!activePrompt.settled ||
			client.isClosed;
		if (this.#activePrompt === activePrompt) {
			this.#clearHoldTimer(!drainUncertain && this.#detachedCallIds.size > 0);
			this.#activePrompt = undefined;
		}
		if (drainUncertain) {
			await this.closeActiveProcess();
		} else if (!this.#activePrompt && !this.#activeWriter) {
			this.#armIdleTimer();
		}
	}

	#clearHoldTimer(keepParkedAbort = false): void {
		if (this.#holdTimer) {
			clearTimeout(this.#holdTimer);
			this.#holdTimer = undefined;
		}
		if (!keepParkedAbort && this.#clearParkedAbort) {
			const clearParkedAbort = this.#clearParkedAbort;
			this.#clearParkedAbort = undefined;
			clearParkedAbort();
		}
	}

	#armIdleTimer(): void {
		this.#clearIdleTimer();
		const idleTimeoutMs = this.#config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		const epoch = this.#processEpoch;
		const client = this.#client;
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			if (
				this.#disposed ||
				this.#processEpoch !== epoch ||
				this.#client !== client ||
				this.#activePrompt ||
				this.#activeWriter ||
				this.#bridge?.hasParkedCalls()
			) {
				return;
			}
			// Stop idle child process while preserving this.#ledger for session/load or fresh_replay.
			this.#diagnostics?.record("reason.idle_timeout");
			void this.closeActiveProcess();
		}, idleTimeoutMs);
	}

	#clearIdleTimer(): void {
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
		}
	}
}
