import type { DeveloperMessage, Message, UserMessage } from "@oh-my-pi/pi-ai";
import { AcpRpcError, type ContentBlock, type InitializeResponse, type SessionUpdate } from "../acp/protocol";
import { isPlainRecord } from "../config/schema";
import { digestMessage } from "./reconcile";

export const MAX_FORK_CHECKPOINTS = 8;
const MAX_TRACKED_COMPACTIONS = 128;

const EXPLICIT_SETUP_REJECTION_CODES: Readonly<Record<number, true>> = {
	[-32601]: true,
	[-32602]: true,
	[-32002]: true,
};

const COMPACTION_EVENT_TYPES: Readonly<Record<string, true>> = {
	compaction: true,
	compaction_update: true,
	compaction_lifecycle: true,
	context_compaction: true,
};

const COMPLETED_STATUSES: Readonly<Record<string, true>> = {
	completed: true,
	complete: true,
	done: true,
	finished: true,
	succeeded: true,
};

const FAILED_STATUSES: Readonly<Record<string, true>> = {
	failed: true,
	error: true,
	cancelled: true,
	canceled: true,
	aborted: true,
};

const IN_PROGRESS_STATUSES: Readonly<Record<string, true>> = {
	started: true,
	start: true,
	in_progress: true,
	"in-progress": true,
	running: true,
	pending: true,
	active: true,
	summarizing: true,
};

export interface ToolIdentity {
	toolCallId: string;
	toolName: string;
	isError: boolean;
}

export type CompactionStatus = "in_progress" | "completed" | "failed";

export type CompactionUpdateEvent =
	| { kind: "none" }
	| {
		kind: "compaction";
		id?: string;
		status?: CompactionStatus;
	};

export interface ForkCheckpoint {
	readonly ownerSessionId: string | undefined;
	readonly sourceSessionId: string;
	readonly compatibilityKey: string;
	readonly sessionKey: string;
	readonly hasTools: boolean;
	readonly stableBridgeGuidance: boolean;
	readonly messageId: string;
	readonly digests: readonly string[];
	readonly toolIdentities: ReadonlyMap<number, ToolIdentity>;
}

export interface ForkCandidate {
	readonly checkpoint: ForkCheckpoint;
	readonly suffixMessages: Array<UserMessage | DeveloperMessage>;
}

export function isExplicitSetupRejection(error: unknown): boolean {
	return error instanceof AcpRpcError && Object.hasOwn(EXPLICIT_SETUP_REJECTION_CODES, error.code);
}

export function hasResumeCapability(init: InitializeResponse | undefined): boolean {
	const sessionCaps = init?.agentCapabilities?.sessionCapabilities;
	return isPlainRecord(sessionCaps) && isPlainRecord(sessionCaps.resume);
}

export function hasForkCapability(init: InitializeResponse | undefined): boolean {
	const sessionCaps = init?.agentCapabilities?.sessionCapabilities;
	return isPlainRecord(sessionCaps) && isPlainRecord(sessionCaps.fork);
}

export function buildSystemInstructionsBlock(systemPrompt: string): ContentBlock | undefined {
	const trimmed = systemPrompt.trim();
	if (trimmed.length === 0) return undefined;
	return {
		type: "text",
		text: `<system_instructions>\n${trimmed}\n</system_instructions>`,
	};
}

export function prependSystemInstructions(blocks: ContentBlock[], systemPrompt: string): ContentBlock[] {
	const header = buildSystemInstructionsBlock(systemPrompt);
	return header ? [header, ...blocks] : blocks;
}

function normalizeCompactionStatus(value: unknown): CompactionStatus | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (Object.hasOwn(COMPLETED_STATUSES, normalized)) return "completed";
	if (Object.hasOwn(FAILED_STATUSES, normalized)) return "failed";
	if (Object.hasOwn(IN_PROGRESS_STATUSES, normalized)) return "in_progress";
	return undefined;
}

function readCompactionId(record: Record<string, unknown>): string | undefined {
	for (const key of ["compactionId", "id", "eventId"] as const) {
		const value = record[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value;
		}
	}
	return undefined;
}

export function parseCompactionUpdate(update: SessionUpdate): CompactionUpdateEvent {
	const type = update.sessionUpdate;
	let implicitStatus: CompactionStatus | undefined;
	if (type === "compaction_started") {
		implicitStatus = "in_progress";
	} else if (type === "compaction_completed") {
		implicitStatus = "completed";
	} else if (type === "compaction_failed" || type === "compaction_cancelled" || type === "compaction_canceled") {
		implicitStatus = "failed";
	} else if (!Object.hasOwn(COMPACTION_EVENT_TYPES, type)) {
		return { kind: "none" };
	}

	const record = update as Record<string, unknown>;
	const id = readCompactionId(record);
	const explicitStatus =
		normalizeCompactionStatus(record.status) ??
		normalizeCompactionStatus(record.state) ??
		normalizeCompactionStatus(record.phase);

	return {
		kind: "compaction",
		...(id !== undefined ? { id } : {}),
		...(explicitStatus !== undefined
			? { status: explicitStatus }
			: implicitStatus !== undefined
				? { status: implicitStatus }
				: {}),
	};
}

function cloneToolIdentities(source: ReadonlyMap<number, ToolIdentity>): Map<number, ToolIdentity> {
	const cloned = new Map<number, ToolIdentity>();
	for (const [index, identity] of source) {
		cloned.set(index, {
			toolCallId: identity.toolCallId,
			toolName: identity.toolName,
			isError: identity.isError,
		});
	}
	return cloned;
}

function toolIdentitiesMatchPrefix(
	prefixLength: number,
	expected: ReadonlyMap<number, ToolIdentity>,
	current: ReadonlyMap<number, ToolIdentity>,
): boolean {
	for (const [index, entry] of expected) {
		if (index >= prefixLength) continue;
		const actual = current.get(index);
		if (
			!actual ||
			actual.toolCallId !== entry.toolCallId ||
			actual.toolName !== entry.toolName ||
			actual.isError !== entry.isError
		) {
			return false;
		}
	}
	for (const index of current.keys()) {
		if (index >= prefixLength) continue;
		if (!expected.has(index)) {
			return false;
		}
	}
	return true;
}

export class SessionRecoveryState {
	#checkpoints: ForkCheckpoint[] = [];
	readonly #compactions = new Map<string, CompactionStatus>();
	#instructionRefreshPending = false;
	#compactedDuringPendingTools = false;
	#compactionDuringActivePrompt = false;
	#pendingMessageId: string | undefined;

	get checkpoints(): readonly ForkCheckpoint[] {
		return this.#checkpoints;
	}

	get instructionRefreshPending(): boolean {
		return this.#instructionRefreshPending;
	}

	get needsCompactionReconstruct(): boolean {
		return this.#compactedDuringPendingTools;
	}

	beginPrompt(): void {
		this.#pendingMessageId = undefined;
		this.#compactionDuringActivePrompt = false;
	}

	observeMessageChunk(messageId: unknown): void {
		if (typeof messageId === "string" && messageId.trim().length > 0) {
			this.#pendingMessageId = messageId;
		}
	}

	observeCompaction(
		event: CompactionUpdateEvent,
		options: { hasPendingTools: boolean; hasActivePrompt: boolean },
	): { newlyCompleted: boolean } {
		if (event.kind !== "compaction") {
			return { newlyCompleted: false };
		}

		if (event.id !== undefined) {
			const previous = this.#compactions.get(event.id);
			if (previous === "completed") {
				this.#compactions.delete(event.id);
				this.#compactions.set(event.id, "completed");
				return { newlyCompleted: false };
			}
			const next: CompactionStatus = event.status ?? previous ?? "in_progress";
			this.#compactions.delete(event.id);
			this.#compactions.set(event.id, next);
			while (this.#compactions.size > MAX_TRACKED_COMPACTIONS) {
				const oldest = this.#compactions.keys().next().value;
				if (oldest === undefined) break;
				this.#compactions.delete(oldest);
			}
			if (next !== "completed") {
				return { newlyCompleted: false };
			}
		} else if (event.status !== "completed") {
			return { newlyCompleted: false };
		}

		this.clearCheckpoints();
		this.#instructionRefreshPending = true;
		if (options.hasActivePrompt) {
			this.#compactionDuringActivePrompt = true;
		}
		if (options.hasPendingTools) {
			this.#compactedDuringPendingTools = true;
		}
		return { newlyCompleted: true };
	}

	markToolBatchEmitted(): void {
		if (this.#compactionDuringActivePrompt) {
			this.#compactedDuringPendingTools = true;
		}
		this.#compactionDuringActivePrompt = false;
		this.#pendingMessageId = undefined;
	}

	captureEndTurnCheckpoint(params: {
		ownerSessionId: string | undefined;
		sourceSessionId: string;
		compatibilityKey: string;
		sessionKey: string;
		hasTools: boolean;
		stableBridgeGuidance: boolean;
		digests: readonly string[];
		toolIdentities: ReadonlyMap<number, ToolIdentity>;
	}): boolean {
		const messageId = this.#pendingMessageId;
		this.#pendingMessageId = undefined;
		this.#compactionDuringActivePrompt = false;
		if (!messageId) {
			return false;
		}

		const existingIndex = this.#checkpoints.findIndex(
			(cp) =>
				cp.ownerSessionId === params.ownerSessionId &&
				cp.sourceSessionId === params.sourceSessionId &&
				cp.messageId === messageId &&
				cp.digests.length === params.digests.length,
		);
		if (existingIndex >= 0) {
			this.#checkpoints.splice(existingIndex, 1);
		}

		this.#checkpoints.push({
			ownerSessionId: params.ownerSessionId,
			sourceSessionId: params.sourceSessionId,
			compatibilityKey: params.compatibilityKey,
			sessionKey: params.sessionKey,
			hasTools: params.hasTools,
			stableBridgeGuidance: params.stableBridgeGuidance,
			messageId,
			digests: [...params.digests],
			toolIdentities: cloneToolIdentities(params.toolIdentities),
		});

		while (this.#checkpoints.length > MAX_FORK_CHECKPOINTS) {
			this.#checkpoints.shift();
		}
		return true;
	}

	findForkCandidate(params: {
		ownerSessionId: string | undefined;
		sourceSessionId: string;
		compatibilityKey: string;
		sessionKey: string;
		hasTools: boolean;
		stableBridgeGuidance: boolean;
		messages: readonly Message[];
		currentToolIdentities: ReadonlyMap<number, ToolIdentity>;
	}): ForkCandidate | undefined {
		if (this.#compactedDuringPendingTools) {
			return undefined;
		}

		let best: ForkCandidate | undefined;
		for (let idx = this.#checkpoints.length - 1; idx >= 0; idx--) {
			const cp = this.#checkpoints[idx]!;
			if (cp.ownerSessionId !== params.ownerSessionId) continue;
			if (cp.sourceSessionId !== params.sourceSessionId) continue;
			if (cp.compatibilityKey !== params.compatibilityKey) continue;
			if (cp.sessionKey !== params.sessionKey) continue;
			if (cp.hasTools !== params.hasTools) continue;
			if (cp.stableBridgeGuidance !== params.stableBridgeGuidance) continue;

			const prefixLength = cp.digests.length;
			if (params.messages.length <= prefixLength) continue;
			if (best && prefixLength <= best.checkpoint.digests.length) continue;

			let prefixMatches = true;
			for (let i = 0; i < prefixLength; i++) {
				if (digestMessage(params.messages[i]!) !== cp.digests[i]) {
					prefixMatches = false;
					break;
				}
			}
			if (!prefixMatches) continue;
			if (!toolIdentitiesMatchPrefix(prefixLength, cp.toolIdentities, params.currentToolIdentities)) continue;

			const suffix = params.messages.slice(prefixLength);
			if (suffix.length === 0 || !suffix.every((msg) => msg.role === "user" || msg.role === "developer")) {
				continue;
			}

			best = {
				checkpoint: cp,
				suffixMessages: suffix as Array<UserMessage | DeveloperMessage>,
			};
		}

		return best;
	}

	consumeInstructionRefresh(): boolean {
		if (!this.#instructionRefreshPending) return false;
		this.#instructionRefreshPending = false;
		return true;
	}

	clearPendingPromptState(): void {
		this.#pendingMessageId = undefined;
		this.#compactionDuringActivePrompt = false;
	}

	clearCheckpoints(): void {
		this.#checkpoints = [];
		this.#pendingMessageId = undefined;
	}

	clearForNewSession(): void {
		this.#checkpoints = [];
		this.#compactions.clear();
		this.#instructionRefreshPending = false;
		this.#compactedDuringPendingTools = false;
		this.#compactionDuringActivePrompt = false;
		this.#pendingMessageId = undefined;
	}

	clearAll(): void {
		this.clearForNewSession();
	}
}
