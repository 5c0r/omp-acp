import { type ChildProcess, spawn } from "node:child_process";
import { RequestError, RpcConnection } from "@oh-my-pi/pi-utils/acp";
import { isPlainRecord } from "../config/schema";
import {
	AcpRpcError,
	type ContentBlock,
	type InitializeResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type NewSessionRequest,
	type NewSessionResponse,
	type PermissionToolCall,
	PROTOCOL_VERSION,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "./protocol";
import { ChildProcessAcpTransport } from "./stream";

const SECRET_PATTERN = /(Bearer\s+\S+|sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,})/g;
const BRIDGED_TOOL_NAME_PATTERN = /^(?:mcp__omp__|mcp_omp_|mcp_ide-tools_|omp__)([A-Za-z0-9_.-]+)$/;
const BARE_IDENTIFIER_PATTERN = /^[A-Za-z0-9_.:/-]+$/;
const PREFIXED_TOOL_TOKEN_PATTERN = /^(?:mcp__|omp__|[A-Za-z0-9-]+__)[A-Za-z0-9_.-]+$/i;
const MAX_STDERR_LINES = 64;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_TRACKED_TOOL_CALLS = 512;
const MAX_DIAGNOSTICS = 64;

export function redactSecrets(input: string): string {
	return input.replace(SECRET_PATTERN, "[REDACTED]");
}

class StderrRingBuffer {
	readonly #lines: string[] = [];
	readonly #decoder = new TextDecoder();
	#bytes = 0;
	#partial = "";

	pushChunk(chunk: Buffer | string): void {
		this.#partial += typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
		let nl = this.#partial.indexOf("\n");
		while (nl >= 0) {
			let line = this.#partial.slice(0, nl);
			this.#partial = this.#partial.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			this.#pushLine(line);
			nl = this.#partial.indexOf("\n");
		}
		if (this.#partial.length > 4096) {
			this.#pushLine(this.#partial);
			this.#partial = "";
		}
	}

	formatTail(): string {
		const combined = this.#partial.length > 0 ? [...this.#lines, redactSecrets(this.#partial)] : this.#lines;
		return combined.join("\n").trim();
	}

	#pushLine(raw: string): void {
		const clean = redactSecrets(raw);
		const lineBytes = Buffer.byteLength(clean, "utf8") + 1;
		this.#lines.push(clean);
		this.#bytes += lineBytes;
		while (this.#lines.length > MAX_STDERR_LINES || (this.#bytes > MAX_STDERR_BYTES && this.#lines.length > 1)) {
			const removed = this.#lines.shift();
			if (removed !== undefined) {
				this.#bytes -= Buffer.byteLength(removed, "utf8") + 1;
			}
		}
	}
}

export interface ActivePromptScope {
	readonly sessionId: string;
	readonly generation: number;
}

interface ToolCallEvidence {
	invalid: boolean;
	readonly metaServers: Set<string>;
	readonly metaTools: Set<string>;
	readonly rawInputServers: Set<string>;
	readonly rawInputTools: Set<string>;
	readonly bridgedTools: Set<string>;
	readonly unbridgedNames: Set<string>;
	readonly unbridgedTitles: Set<string>;
}

interface TrackedToolCall {
	readonly evidence: ToolCallEvidence;
	readonly snapshot: PermissionToolCall;
}

const trackerEvidenceMaps = new WeakMap<ToolCallTracker, Map<string, TrackedToolCall>>();

function createEmptyEvidence(): ToolCallEvidence {
	return {
		invalid: false,
		metaServers: new Set<string>(),
		metaTools: new Set<string>(),
		rawInputServers: new Set<string>(),
		rawInputTools: new Set<string>(),
		bridgedTools: new Set<string>(),
		unbridgedNames: new Set<string>(),
		unbridgedTitles: new Set<string>(),
	};
}

function cloneEvidence(source: ToolCallEvidence): ToolCallEvidence {
	return {
		invalid: source.invalid,
		metaServers: new Set(source.metaServers),
		metaTools: new Set(source.metaTools),
		rawInputServers: new Set(source.rawInputServers),
		rawInputTools: new Set(source.rawInputTools),
		bridgedTools: new Set(source.bridgedTools),
		unbridgedNames: new Set(source.unbridgedNames),
		unbridgedTitles: new Set(source.unbridgedTitles),
	};
}

function isValidToken(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function applyToolCallPatch(evidence: ToolCallEvidence, patch: Partial<PermissionToolCall> | undefined): void {
	if (!patch) return;

	if (patch._meta !== undefined && patch._meta !== null) {
		if (!isPlainRecord(patch._meta)) {
			evidence.invalid = true;
		} else if (Object.hasOwn(patch._meta, "mcp") && patch._meta.mcp !== undefined) {
			const mcp = patch._meta.mcp;
			if (!isPlainRecord(mcp)) {
				evidence.invalid = true;
			} else {
				if (Object.hasOwn(mcp, "server") && mcp.server !== undefined) {
					if (!isValidToken(mcp.server)) {
						evidence.invalid = true;
					} else {
						evidence.metaServers.add(mcp.server);
						if (mcp.server !== "omp") evidence.invalid = true;
					}
				}
				if (Object.hasOwn(mcp, "tool") && mcp.tool !== undefined) {
					if (!isValidToken(mcp.tool)) {
						evidence.invalid = true;
					} else {
						evidence.metaTools.add(mcp.tool);
					}
				}
			}
		}
	}

	if (isPlainRecord(patch.rawInput)) {
		const raw = patch.rawInput;
		if (Object.hasOwn(raw, "ServerName") && raw.ServerName !== undefined) {
			if (!isValidToken(raw.ServerName)) {
				evidence.invalid = true;
			} else {
				evidence.rawInputServers.add(raw.ServerName);
				if (raw.ServerName !== "omp") evidence.invalid = true;
			}
		}
		if (Object.hasOwn(raw, "ToolName") && raw.ToolName !== undefined) {
			if (!isValidToken(raw.ToolName)) {
				evidence.invalid = true;
			} else {
				evidence.rawInputTools.add(raw.ToolName);
			}
		}
	}

	if (patch.name !== undefined && patch.name !== null) {
		if (typeof patch.name !== "string") {
			evidence.invalid = true;
		} else {
			const trimmed = patch.name.trim();
			if (trimmed.length > 0) {
				const match = BRIDGED_TOOL_NAME_PATTERN.exec(trimmed);
				if (match?.[1]) {
					evidence.bridgedTools.add(match[1]);
				} else {
					evidence.unbridgedNames.add(trimmed);
				}
			}
		}
	}

	if (patch.title !== undefined && patch.title !== null) {
		if (typeof patch.title !== "string") {
			evidence.invalid = true;
		} else {
			const trimmed = patch.title.trim();
			if (trimmed.length > 0) {
				const match = BRIDGED_TOOL_NAME_PATTERN.exec(trimmed);
				if (match?.[1]) {
					evidence.bridgedTools.add(match[1]);
				} else if (BARE_IDENTIFIER_PATTERN.test(trimmed)) {
					evidence.unbridgedTitles.add(trimmed);
				} else {
					for (const token of trimmed.split(/\s+/)) {
						const cleaned = token.replace(/^[("'[{]+|[)"'\]}:;,]+$/g, "");
						if (!PREFIXED_TOOL_TOKEN_PATTERN.test(cleaned)) continue;
						const tokenMatch = BRIDGED_TOOL_NAME_PATTERN.exec(cleaned);
						evidence.unbridgedTitles.add(tokenMatch?.[1] ?? cleaned);
					}
				}
			}
		}
	}
}

function resolveBridgedToolName(evidence: ToolCallEvidence): string | undefined {
	if (evidence.invalid) return undefined;

	for (const server of evidence.metaServers) {
		if (server !== "omp") return undefined;
	}
	for (const server of evidence.rawInputServers) {
		if (server !== "omp") return undefined;
	}

	const resolvedTools = new Set<string>();
	for (const tool of evidence.metaTools) resolvedTools.add(tool);
	for (const tool of evidence.rawInputTools) resolvedTools.add(tool);
	for (const tool of evidence.bridgedTools) resolvedTools.add(tool);

	if (resolvedTools.size !== 1) return undefined;
	const [toolName] = resolvedTools;
	if (!toolName) return undefined;

	const hasCompleteMeta = evidence.metaServers.has("omp") && evidence.metaTools.size === 1;
	const hasCompleteRawInput = evidence.rawInputServers.has("omp") && evidence.rawInputTools.size === 1;
	const hasBridgedName = evidence.bridgedTools.size === 1;
	if (!hasCompleteMeta && !hasCompleteRawInput && !hasBridgedName) {
		return undefined;
	}

	for (const name of evidence.unbridgedNames) {
		if (name !== toolName) return undefined;
	}
	for (const title of evidence.unbridgedTitles) {
		if (title !== toolName) return undefined;
	}

	return toolName;
}

function findOptionIdByKind(options: readonly unknown[], kind: string): string | undefined {
	for (const opt of options) {
		if (isPlainRecord(opt) && opt.kind === kind && typeof opt.optionId === "string" && opt.optionId.length > 0) {
			return opt.optionId;
		}
	}
	return undefined;
}

function denyPermission(options: readonly unknown[]): RequestPermissionResponse {
	const rejectOnceId = findOptionIdByKind(options, "reject_once");
	if (rejectOnceId) {
		return { outcome: { outcome: "selected", optionId: rejectOnceId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

export class ToolCallTracker {
	#nextGeneration = 0;
	#activePrompt: ActivePromptScope | undefined;
	readonly #entries = new Map<string, TrackedToolCall>();

	constructor() {
		trackerEvidenceMaps.set(this, this.#entries);
	}

	get activePrompt(): ActivePromptScope | undefined {
		return this.#activePrompt;
	}

	beginPrompt(sessionId: string): ActivePromptScope {
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw new Error("Prompt sessionId must be a non-empty string");
		}
		this.#entries.clear();
		const scope: ActivePromptScope = {
			sessionId,
			generation: ++this.#nextGeneration,
		};
		this.#activePrompt = scope;
		return scope;
	}

	endPrompt(scope: ActivePromptScope): void {
		if (
			this.#activePrompt &&
			this.#activePrompt.sessionId === scope.sessionId &&
			this.#activePrompt.generation === scope.generation
		) {
			this.#activePrompt = undefined;
			this.#entries.clear();
		}
	}

	clear(): void {
		this.#activePrompt = undefined;
		this.#entries.clear();
	}

	matchesScope(sessionId: string, generation?: number): boolean {
		const active = this.#activePrompt;
		if (!active || active.sessionId !== sessionId) return false;
		if (generation !== undefined && active.generation !== generation) return false;
		return true;
	}

	record(
		sessionId: string,
		toolCallId: string,
		patch: Partial<PermissionToolCall>,
		generation?: number,
	): boolean {
		if (!this.matchesScope(sessionId, generation)) return false;
		if (typeof toolCallId !== "string" || toolCallId.length === 0) return false;
		const existing = this.#entries.get(toolCallId);
		if (existing) {
			this.#entries.delete(toolCallId);
		}
		const evidence = existing ? cloneEvidence(existing.evidence) : createEmptyEvidence();
		if (patch.toolCallId !== undefined && patch.toolCallId !== toolCallId) {
			evidence.invalid = true;
		}
		applyToolCallPatch(evidence, patch);
		const prev = existing?.snapshot;
		const snapshot: PermissionToolCall = {
			toolCallId,
			title: patch.title ?? prev?.title,
			name: patch.name ?? prev?.name,
			kind: patch.kind ?? prev?.kind,
			rawInput: patch.rawInput !== undefined ? patch.rawInput : prev?.rawInput,
			_meta: patch._meta ?? prev?._meta,
		};
		this.#entries.set(toolCallId, { evidence, snapshot });
		while (this.#entries.size > MAX_TRACKED_TOOL_CALLS) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
		return true;
	}

	get(sessionId: string, toolCallId: string, generation?: number): PermissionToolCall | undefined {
		if (!this.matchesScope(sessionId, generation)) return undefined;
		const entry = this.#entries.get(toolCallId);
		if (!entry) return undefined;
		this.#entries.delete(toolCallId);
		this.#entries.set(toolCallId, entry);
		return entry.evidence.invalid ? undefined : entry.snapshot;
	}
}

export function evaluatePermissionRequest(
	request: RequestPermissionRequest,
	allowedToolNames: ReadonlySet<string>,
	tracker?: ToolCallTracker,
	expectedScope?: ActivePromptScope,
): RequestPermissionResponse {
	const options = Array.isArray(request.options) ? request.options : [];
	if (typeof request.sessionId !== "string" || request.sessionId.length === 0) {
		return denyPermission(options);
	}

	const rawToolCall = isPlainRecord(request.toolCall)
		? (request.toolCall as PermissionToolCall)
		: undefined;
	if (!rawToolCall) {
		return denyPermission(options);
	}

	let trackedEvidence: ToolCallEvidence | undefined;
	if (tracker) {
		if (expectedScope && expectedScope.sessionId !== request.sessionId) {
			return denyPermission(options);
		}
		if (!tracker.matchesScope(request.sessionId, expectedScope?.generation)) {
			return denyPermission(options);
		}
		if (typeof rawToolCall.toolCallId === "string" && rawToolCall.toolCallId.length > 0) {
			const map = trackerEvidenceMaps.get(tracker);
			const entry = map?.get(rawToolCall.toolCallId);
			if (entry && map) {
				map.delete(rawToolCall.toolCallId);
				map.set(rawToolCall.toolCallId, entry);
				trackedEvidence = entry.evidence;
			}
		}
	} else if (expectedScope !== undefined && expectedScope.sessionId !== request.sessionId) {
		return denyPermission(options);
	}

	const evidence = trackedEvidence ? cloneEvidence(trackedEvidence) : createEmptyEvidence();
	if (
		rawToolCall.toolCallId !== undefined &&
		(typeof rawToolCall.toolCallId !== "string" || rawToolCall.toolCallId.length === 0)
	) {
		evidence.invalid = true;
	}
	applyToolCallPatch(evidence, rawToolCall);

	const bridgedName = resolveBridgedToolName(evidence);
	const authorized = bridgedName !== undefined && allowedToolNames.has(bridgedName);

	if (authorized) {
		const allowOnceId = findOptionIdByKind(options, "allow_once");
		if (allowOnceId) {
			return { outcome: { outcome: "selected", optionId: allowOnceId } };
		}
		return { outcome: { outcome: "cancelled" } };
	}

	return denyPermission(options);
}

class ProcessReaper {
	readonly #pids = new Set<number>();
	#installed = false;

	track(pid: number): void {
		if (!Number.isInteger(pid) || pid <= 0) return;
		this.#pids.add(pid);
		if (!this.#installed) {
			this.#installed = true;
			process.once("exit", () => {
				for (const trackedPid of this.#pids) {
					killProcessTree(trackedPid, "SIGKILL");
				}
				this.#pids.clear();
			});
		}
	}

	untrack(pid: number): void {
		this.#pids.delete(pid);
	}
}

export const globalProcessReaper = new ProcessReaper();

export function killProcessTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// Fall back to direct PID kill if process group no longer exists.
		}
	}
	try {
		process.kill(pid, signal);
	} catch {
		// Process already exited.
	}
}

async function waitWithTimeout<T>(promise: Promise<T>, ms: number): Promise<boolean> {
	let timer: NodeTimeout | undefined;
	try {
		const outcome = await Promise.race([
			promise.then(() => true),
			new Promise<boolean>(resolve => {
				timer = setTimeout(() => resolve(false), ms);
				timer.unref?.();
			}),
		]);
		return outcome;
	} finally {
		clearTimeout(timer);
	}
}

export interface AcpClientSpawnOptions {
	command: string;
	args?: string[];
	cwd: string;
	env?: Record<string, string | undefined>;
	allowedToolNames?: Iterable<string>;
	onSessionUpdate?: (notification: SessionNotification) => void;
}

export class AcpSubprocessClient {
	readonly #child: ChildProcess;
	readonly #rpc: RpcConnection;
	readonly #stderr = new StderrRingBuffer();
	readonly #toolTracker = new ToolCallTracker();
	readonly #diagnostics: string[] = [];
	readonly #updateListeners = new Set<(notification: SessionNotification) => void>();
	readonly #exitedPromise: Promise<{ code: number | null; signal: string | null }>;

	#allowedToolNames: Set<string>;
	#exited = false;
	#closed = false;
	#spawnError: Error | undefined;
	#supportsSessionClose = false;
	#supportsSessionResume = false;
	#supportsSessionFork = false;

	constructor(options: AcpClientSpawnOptions) {
		this.#allowedToolNames = new Set(options.allowedToolNames ?? []);
		if (options.onSessionUpdate) {
			this.#updateListeners.add(options.onSessionUpdate);
		}

		const child = spawn(options.command, options.args ?? [], {
			cwd: options.cwd,
			env: options.env ?? process.env,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#child = child;
		if (child.pid !== undefined) {
			globalProcessReaper.track(child.pid);
		}

		child.stderr?.on("data", chunk => {
			this.#stderr.pushChunk(chunk);
		});

		this.#exitedPromise = new Promise<{ code: number | null; signal: string | null }>(resolve => {
			let done = false;
			const finish = (code: number | null, signal: string | null) => {
				if (done) return;
				done = true;
				this.#exited = true;
				if (child.pid !== undefined) {
					globalProcessReaper.untrack(child.pid);
				}
				resolve({ code, signal });
			};
			child.once("exit", (code, signal) => finish(code, signal));
			child.once("error", err => {
				this.#spawnError = err;
				finish(null, null);
				this.#rpc.close(this.#withStderr(err));
			});
		});

		if (!child.stdout || !child.stdin) {
			throw new Error(`Failed to attach stdio pipes for ACP subprocess "${options.command}"`);
		}

		const transport = new ChildProcessAcpTransport({
			input: child.stdout,
			output: child.stdin,
			onDiagnostic: line => {
				if (this.#diagnostics.length >= MAX_DIAGNOSTICS) this.#diagnostics.shift();
				this.#diagnostics.push(line);
			},
		});
		this.#rpc = new RpcConnection(
			transport.stream,
			(method, params, notification, signal) =>
				notification ? this.#handleNotification(method, params) : this.#handleInboundRequest(method, params, signal),
			{ honorsInboundCancellation: true },
		);
		// RpcConnection.close() rejects requests but doesn't stop its stream reader.
		this.#rpc.signal.addEventListener("abort", () => transport.close(), { once: true });
	}

	get pid(): number | undefined {
		return this.#child.pid;
	}

	get isClosed(): boolean {
		return this.#closed || this.#exited || this.#rpc.signal.aborted;
	}

	get exited(): Promise<{ code: number | null; signal: string | null }> {
		return this.#exitedPromise;
	}

	get supportsSessionClose(): boolean {
		return this.#supportsSessionClose;
	}

	get supportsSessionResume(): boolean {
		return this.#supportsSessionResume;
	}

	get supportsSessionFork(): boolean {
		return this.#supportsSessionFork;
	}

	stderrTail(): string {
		return this.#stderr.formatTail();
	}

	diagnostics(): readonly string[] {
		return this.#diagnostics;
	}

	setAllowedToolNames(names: Iterable<string>): void {
		this.#allowedToolNames = new Set(names);
	}

	onSessionUpdate(listener: (notification: SessionNotification) => void): () => void {
		this.#updateListeners.add(listener);
		return () => {
			this.#updateListeners.delete(listener);
		};
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
		this.#supportsSessionClose = false;
		this.#supportsSessionResume = false;
		this.#supportsSessionFork = false;
		const response = await this.#call<InitializeResponse>(
			"initialize",
			{
				protocolVersion: PROTOCOL_VERSION,
				clientInfo: { name: "omp-acp", version: "0.1.0" },
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					session: {
						compaction: {},
					},
				},
			},
			signal,
		);
		const sessionCaps =
			isPlainRecord(response?.agentCapabilities) && isPlainRecord(response.agentCapabilities.sessionCapabilities)
				? response.agentCapabilities.sessionCapabilities
				: undefined;
		this.#supportsSessionClose = isPlainRecord(sessionCaps?.close);
		this.#supportsSessionResume = isPlainRecord(sessionCaps?.resume);
		this.#supportsSessionFork = isPlainRecord(sessionCaps?.fork);
		return response;
	}

	async authenticate(params: { methodId: string }, signal?: AbortSignal): Promise<unknown> {
		return this.#call("authenticate", params, signal);
	}

	async newSession(params: NewSessionRequest, signal?: AbortSignal): Promise<NewSessionResponse> {
		return this.#call<NewSessionResponse>("session/new", params, signal);
	}

	async loadSession(params: LoadSessionRequest, signal?: AbortSignal): Promise<LoadSessionResponse> {
		return this.#call<LoadSessionResponse>("session/load", params, signal);
	}

	async resumeSession(params: LoadSessionRequest, signal?: AbortSignal): Promise<LoadSessionResponse> {
		if (!this.#supportsSessionResume) {
			throw new AcpRpcError(-32601, "Agent does not advertise sessionCapabilities.resume");
		}
		try {
			return await this.#call<LoadSessionResponse>("session/resume", params, signal);
		} catch (error) {
			if (error instanceof AcpRpcError && error.code === -32601) {
				this.#supportsSessionResume = false;
			}
			throw error;
		}
	}

	async forkSession(params: LoadSessionRequest, signal?: AbortSignal): Promise<NewSessionResponse> {
		if (!this.#supportsSessionFork) {
			throw new AcpRpcError(-32601, "Agent does not advertise sessionCapabilities.fork");
		}
		try {
			return await this.#call<NewSessionResponse>("session/fork", params, signal);
		} catch (error) {
			if (error instanceof AcpRpcError && error.code === -32601) {
				this.#supportsSessionFork = false;
			}
			throw error;
		}
	}

	async closeSession(params: { sessionId: string }, signal?: AbortSignal, timeoutMs = 500): Promise<boolean> {
		if (this.#toolTracker.matchesScope(params.sessionId)) {
			this.#toolTracker.clear();
		}
		if (!this.#supportsSessionClose) {
			return false;
		}
		if (signal?.aborted || Number.isNaN(timeoutMs) || timeoutMs <= 0) {
			return false;
		}
		const controller = new AbortController();
		let onExternalAbort: (() => void) | undefined;
		if (signal) {
			onExternalAbort = () => controller.abort(signal.reason ?? new Error("session/close aborted"));
			signal.addEventListener("abort", onExternalAbort, { once: true });
		}
		const timer = Number.isFinite(timeoutMs)
			? setTimeout(() => controller.abort(new Error("session/close timed out")), timeoutMs)
			: undefined;
		timer?.unref?.();
		try {
			await this.#call("session/close", params, controller.signal);
			return true;
		} catch (error) {
			if (error instanceof AcpRpcError) {
				if (error.code === -32002) {
					return true;
				}
				if (error.code === -32601) {
					this.#supportsSessionClose = false;
					return false;
				}
			}
			if (controller.signal.aborted || signal?.aborted) {
				return false;
			}
			throw error;
		} finally {
			clearTimeout(timer);
			if (signal && onExternalAbort) {
				signal.removeEventListener("abort", onExternalAbort);
			}
		}
	}

	async setSessionMode(params: { sessionId: string; modeId: string }, signal?: AbortSignal): Promise<unknown> {
		return this.#call("session/set_mode", params, signal);
	}

	async setSessionConfigOption(
		params: { sessionId: string; configId: string; value: string | boolean },
		signal?: AbortSignal,
	): Promise<unknown> {
		return this.#call("session/set_config_option", params, signal);
	}

	async setSessionModel(params: { sessionId: string; modelId: string }, signal?: AbortSignal): Promise<unknown> {
		return this.#call("session/set_model", params, signal);
	}

	async prompt(params: { sessionId: string; prompt: ContentBlock[] }, signal?: AbortSignal): Promise<PromptResponse> {
		const scope = this.#toolTracker.beginPrompt(params.sessionId);
		try {
			return await this.#call<PromptResponse>("session/prompt", params, signal);
		} finally {
			this.#toolTracker.endPrompt(scope);
		}
	}

	async cancel(params: { sessionId: string }): Promise<void> {
		if (this.#rpc.signal.aborted) return;
		await this.#rpc.notify("session/cancel", params);
	}

	async close(activeSessionId?: string): Promise<void> {
		if (this.#closed) {
			await waitWithTimeout(this.#exitedPromise, 1_000);
			return;
		}
		this.#closed = true;

		const sessionToCancel = activeSessionId ?? this.#toolTracker.activePrompt?.sessionId;
		this.#toolTracker.clear();
		if (sessionToCancel && !this.#exited && !this.#rpc.signal.aborted) {
			await waitWithTimeout(
				this.cancel({ sessionId: sessionToCancel }).catch(() => undefined),
				200,
			);
		}

		this.#rpc.close(new Error("ACP client closed"));
		try {
			this.#child.stdin?.end();
		} catch {
			// Ignore already-ended stdin.
		}

		if (!this.#exited) {
			const exitedAfterEof = await waitWithTimeout(this.#exitedPromise, 250);
			if (!exitedAfterEof && this.#child.pid !== undefined) {
				killProcessTree(this.#child.pid, "SIGTERM");
				const exitedAfterTerm = await waitWithTimeout(this.#exitedPromise, 500);
				if (!exitedAfterTerm && this.#child.pid !== undefined) {
					killProcessTree(this.#child.pid, "SIGKILL");
					await waitWithTimeout(this.#exitedPromise, 1_000);
				}
			}
		}

		if (this.#child.pid !== undefined) {
			globalProcessReaper.untrack(this.#child.pid);
		}
	}

	async #call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
		if (this.#spawnError) {
			throw this.#withStderr(this.#spawnError);
		}
		if (this.#closed || this.#rpc.signal.aborted) {
			throw this.#withStderr(new Error(`ACP RPC connection is closed (method: ${method})`));
		}
		if (signal?.aborted) throw new Error(`ACP RPC request aborted before send (${method})`);
		try {
			if (!signal) return await this.#rpc.request<T>(method, params);
			const { promise, cancel } = this.#rpc.requestCancellable<T>(method, params);
			signal.addEventListener("abort", cancel, { once: true });
			try {
				return await promise;
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		} catch (error) {
			if (signal?.aborted && error instanceof RequestError && error.code === -32800) {
				throw new Error(`ACP RPC request aborted (${method})`);
			}
			// Give stderr and async spawn errors a brief drain when the child dies during a request.
			if (!this.#exited && !signal?.aborted) {
				await waitWithTimeout(this.#exitedPromise, 50);
			}
			if (this.#spawnError) {
				throw this.#withStderr(this.#spawnError);
			}
			throw this.#enrichError(error);
		}
	}

	#enrichError(error: unknown): Error {
		if (error instanceof RequestError) {
			if (error.code === -32000 || error.code === -32603) {
				const tail = this.#stderr.formatTail();
				if (tail.length > 0 && !error.message.includes("\nstderr:\n")) {
					return new AcpRpcError(error.code, `${error.message}\nstderr:\n${tail}`, error.data);
				}
			}
			return new AcpRpcError(error.code, error.message, error.data);
		}
		if (this.#rpc.signal.aborted && error instanceof Error && error.message === "Connection closed") {
			return this.#withStderr(new Error("ACP RPC stdout reached EOF"));
		}
		const err = error instanceof Error ? error : new Error(String(error));
		return this.#withStderr(err);
	}

	#withStderr(error: Error): Error {
		const tail = this.#stderr.formatTail();
		if (tail.length === 0 || error.message.includes("\nstderr:\n")) {
			return error;
		}
		const wrapped = new Error(`${error.message}\nstderr:\n${tail}`);
		if ("code" in error && typeof error.code === "string") {
			(wrapped as Error & { code?: string }).code = error.code;
		}
		return wrapped;
	}

	async #handleInboundRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		if (method === "session/request_permission") {
			if (signal?.aborted || !isPlainRecord(params)) {
				return { outcome: { outcome: "cancelled" } } satisfies RequestPermissionResponse;
			}
			const req = params as unknown as RequestPermissionRequest;
			return evaluatePermissionRequest(req, this.#allowedToolNames, this.#toolTracker, this.#toolTracker.activePrompt);
		}
		throw RequestError.methodNotFound(method);
	}

	#handleNotification(method: string, params: unknown): void {
		if (method !== "session/update" || !isPlainRecord(params)) return;
		if (typeof params.sessionId !== "string" || !isPlainRecord(params.update)) return;
		const notification = params as unknown as SessionNotification;
		const update = notification.update;

		if (
			(update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
			typeof update.toolCallId === "string" &&
			update.toolCallId.length > 0
		) {
			this.#toolTracker.record(notification.sessionId, update.toolCallId, {
				toolCallId: update.toolCallId,
				title: update.title as string | undefined,
				name: update.name as string | undefined,
				kind: update.kind as string | undefined,
				rawInput: update.rawInput,
				_meta: update._meta as Record<string, unknown> | undefined,
			});
		}

		for (const listener of this.#updateListeners) {
			listener(notification);
		}
	}
}
