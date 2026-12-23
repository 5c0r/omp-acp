import type { SessionNotification, SessionUpdate } from "../acp/protocol";

export const DEFAULT_PROMPT_WORK_IDLE_TIMEOUT_MS = 3_600_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const TERMINAL_TOOL_STATUSES: Readonly<Record<string, true>> = {
	completed: true,
	failed: true,
	cancelled: true,
	canceled: true,
	error: true,
};

export interface PromptWatchdogTimeout {
	readonly timeoutMs: number;
	readonly busy: boolean;
}

export interface PromptWatchdogOptions {
	readonly sessionId: string;
	readonly idleTimeoutMs: number | undefined;
	readonly workIdleTimeoutMs?: number;
	readonly onTimeout: (info: PromptWatchdogTimeout) => void;
	readonly isCurrent?: () => boolean;
}

function clampTimeoutMs(ms: number): number {
	return Math.max(1, Math.min(Math.ceil(ms), MAX_TIMEOUT_MS));
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isMeaningfulChunk(update: SessionUpdate): boolean {
	const content = "content" in update ? update.content : undefined;
	if (!content || typeof content !== "object") return false;
	const text = "text" in content ? content.text : undefined;
	return typeof text === "string" && text.trim().length > 0;
}

function hasMeaningfulToolProgress(update: Record<string, unknown>): boolean {
	return (
		isNonEmptyString(update.status) ||
		isNonEmptyString(update.title) ||
		isNonEmptyString(update.name) ||
		isNonEmptyString(update.kind) ||
		(update.rawInput !== undefined && update.rawInput !== null) ||
		(update.rawOutput !== undefined && update.rawOutput !== null) ||
		(Array.isArray(update.content) && update.content.length > 0) ||
		(Array.isArray(update.locations) && update.locations.length > 0)
	);
}

/**
 * Step-scoped progress watchdog for an in-flight ACP prompt.
 *
 * Disabled completely when `idleTimeoutMs` is omitted or invalid, even if
 * `workIdleTimeoutMs` is configured. Metadata-only updates and updates for
 * other sessions are ignored. While one or more backend ACP tool calls are
 * outstanding in the current step, the longer busy timeout applies.
 */
export class PromptWatchdog {
	readonly #sessionId: string;
	readonly #idleTimeoutMs: number | undefined;
	readonly #workIdleTimeoutMs: number | undefined;
	readonly #onTimeout: (info: PromptWatchdogTimeout) => void;
	readonly #isCurrent: (() => boolean) | undefined;
	readonly #pendingToolCalls = new Set<string>();

	#timer: NodeTimeout | undefined;
	#generation = 0;
	#active = false;
	#disposed = false;

	constructor(options: PromptWatchdogOptions) {
		this.#sessionId = options.sessionId;
		this.#onTimeout = options.onTimeout;
		this.#isCurrent = options.isCurrent;
		if (
			typeof options.idleTimeoutMs === "number" &&
			Number.isFinite(options.idleTimeoutMs) &&
			options.idleTimeoutMs > 0
		) {
			const idleMs = clampTimeoutMs(options.idleTimeoutMs);
			const rawWorkMs = options.workIdleTimeoutMs;
			const workMs =
				typeof rawWorkMs === "number" && Number.isFinite(rawWorkMs) && rawWorkMs > 0
					? clampTimeoutMs(rawWorkMs)
					: clampTimeoutMs(Math.max(idleMs, DEFAULT_PROMPT_WORK_IDLE_TIMEOUT_MS));
			this.#idleTimeoutMs = idleMs;
			this.#workIdleTimeoutMs = workMs;
		}
	}

	get enabled(): boolean {
		return this.#idleTimeoutMs !== undefined;
	}

	get active(): boolean {
		return this.#active && !this.#disposed;
	}

	get hasPendingToolCalls(): boolean {
		return this.#pendingToolCalls.size > 0;
	}

	arm(): void {
		if (this.#disposed || this.#idleTimeoutMs === undefined) return;
		this.#active = true;
		this.#schedule();
	}

	observe(notification: SessionNotification): boolean {
		if (!this.#active || this.#disposed || this.#idleTimeoutMs === undefined) return false;
		if (this.#isCurrent && !this.#isCurrent()) {
			this.disarm();
			return false;
		}
		if (notification.sessionId !== this.#sessionId) return false;
		if (!this.#recordUpdate(notification.update)) return false;
		this.#schedule();
		return true;
	}

	disarm(): void {
		this.#disposed = true;
		this.#active = false;
		this.#generation++;
		this.#pendingToolCalls.clear();
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	#recordUpdate(update: SessionUpdate): boolean {
		if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
			return isMeaningfulChunk(update);
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			const record = update as Record<string, unknown>;
			const toolCallId = isNonEmptyString(record.toolCallId) ? record.toolCallId : undefined;
			const status = isNonEmptyString(record.status) ? record.status : undefined;
			const isStart = update.sessionUpdate === "tool_call";
			const isNewStart = isStart && toolCallId !== undefined && !this.#pendingToolCalls.has(toolCallId);
			const meaningful = hasMeaningfulToolProgress(record) || isNewStart;
			if (!meaningful) return false;

			if (toolCallId !== undefined) {
				if (status !== undefined && TERMINAL_TOOL_STATUSES[status.trim().toLowerCase()] === true) {
					this.#pendingToolCalls.delete(toolCallId);
				} else if (isStart || status !== undefined) {
					this.#pendingToolCalls.add(toolCallId);
				}
			}
			return true;
		}
		return false;
	}

	#schedule(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		const generation = ++this.#generation;
		const busy = this.#pendingToolCalls.size > 0;
		const timeoutMs = busy ? this.#workIdleTimeoutMs! : this.#idleTimeoutMs!;
		this.#timer = setTimeout(() => {
			if (this.#disposed || !this.#active || this.#generation !== generation) return;
			this.#timer = undefined;
			if (this.#isCurrent && !this.#isCurrent()) {
				this.disarm();
				return;
			}
			this.disarm();
			this.#onTimeout({ timeoutMs, busy });
		}, timeoutMs);
		this.#timer.unref?.();
	}
}
