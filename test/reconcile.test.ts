import { describe, expect, test } from "bun:test";
import type { AssistantMessage, DeveloperMessage, Message, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { ContentBlock } from "../src/acp/protocol";
import {
	assertReplayBudget,
	captureToolIdentities,
	digestMessage,
	planTurn,
	type SessionLedger,
} from "../src/session/reconcile";

function makeUser(text: string, timestamp = 1): UserMessage {
	return { role: "user", content: text, timestamp };
}

function makeDeveloper(text: string, timestamp = 1): DeveloperMessage {
	return { role: "developer", content: text, timestamp };
}

function makeAssistant(text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "acp",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function makeToolResult(
	toolCallId: string,
	text: string,
	options?: { toolName?: string; isError?: boolean; timestamp?: number; prunedAt?: number },
): ToolResultMessage {
	const msg: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName: options?.toolName ?? "read",
		content: [{ type: "text", text }],
		isError: options?.isError ?? false,
		timestamp: options?.timestamp ?? 3,
	};
	if (options?.prunedAt !== undefined) {
		msg.prunedAt = options.prunedAt;
	}
	return msg;
}

function makeLedger(
	history: readonly Message[],
	overrides?: Partial<SessionLedger>,
): SessionLedger {
	return {
		acpSessionId: "sess-1",
		compatibilityKey: "compat-1",
		digests: history.map(digestMessage),
		toolIdentities: captureToolIdentities(history),
		supportsLoadSession: false,
		...overrides,
	};
}

describe("captureToolIdentities", () => {
	test("records original index and identity only for toolResult messages", () => {
		const history: Message[] = [
			makeUser("hi"),
			makeAssistant("calling"),
			makeToolResult("call_1", "alpha", { toolName: "read", isError: false }),
			makeDeveloper("note"),
			makeToolResult("call_2", "boom", { toolName: "bash", isError: true }),
		];

		const identities = captureToolIdentities(history);
		expect(identities.size).toBe(2);
		expect(identities.get(0)).toBeUndefined();
		expect(identities.get(1)).toBeUndefined();
		expect(identities.get(2)).toEqual({ toolCallId: "call_1", toolName: "read", isError: false });
		expect(identities.get(3)).toBeUndefined();
		expect(identities.get(4)).toEqual({ toolCallId: "call_2", toolName: "bash", isError: true });
	});

	test("returns an empty map when no tool results exist", () => {
		expect(captureToolIdentities([]).size).toBe(0);
		expect(captureToolIdentities([makeUser("hello"), makeAssistant("world")]).size).toBe(0);
	});
});

describe("planTurn pruned historical tool results", () => {
	test("permits pruned historical toolResult on same index and identity with live compatible ledger", () => {
		const original = makeToolResult("call_1", "very large file contents", { toolName: "read", isError: false });
		const history: Message[] = [makeUser("inspect"), makeAssistant("checking"), original];
		const ledger = makeLedger(history);

		const pruned = makeToolResult("call_1", "[pruned]", {
			toolName: "read",
			isError: false,
			prunedAt: 1_700_000_000_000,
		});
		const nextUser = makeUser("continue", 4);

		const plan = planTurn([history[0]!, history[1]!, pruned, nextUser], ledger, {
			hasParkedCalls: false,
			hasLiveProcess: true,
			compatibilityMatches: true,
		});

		expect(plan).toEqual({ kind: "delta_prompt", deltaMessages: [nextUser] });
	});

	test("rejects version-agnostic edit without prunedAt", () => {
		const history: Message[] = [makeUser("inspect"), makeToolResult("call_1", "original")];
		const ledger = makeLedger(history);
		const edited = makeToolResult("call_1", "[pruned]");

		expect(
			planTurn([history[0]!, edited, makeUser("next")], ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");
	});

	test("rejects non-positive and non-finite prunedAt values", () => {
		const history: Message[] = [makeUser("inspect"), makeToolResult("call_1", "original")];
		const ledger = makeLedger(history);

		for (const badPrunedAt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const edited = makeToolResult("call_1", "[pruned]", { prunedAt: badPrunedAt });
			expect(
				planTurn([history[0]!, edited, makeUser("next")], ledger, {
					hasParkedCalls: false,
					hasLiveProcess: true,
					compatibilityMatches: true,
				}).kind,
			).toBe("fresh_replay");
		}
	});

	test("rejects pruned toolResult when toolCallId, toolName, or isError changes", () => {
		const history: Message[] = [
			makeUser("inspect"),
			makeToolResult("call_1", "original", { toolName: "read", isError: false }),
		];
		const ledger = makeLedger(history);

		const changedCases = [
			makeToolResult("call_other", "[pruned]", { toolName: "read", isError: false, prunedAt: 100 }),
			makeToolResult("call_1", "[pruned]", { toolName: "grep", isError: false, prunedAt: 100 }),
			makeToolResult("call_1", "[pruned]", { toolName: "read", isError: true, prunedAt: 100 }),
		];

		for (const mutated of changedCases) {
			expect(
				planTurn([history[0]!, mutated, makeUser("next")], ledger, {
					hasParkedCalls: false,
					hasLiveProcess: true,
					compatibilityMatches: true,
				}).kind,
			).toBe("fresh_replay");
		}
	});

	test("rejects pruned toolResult moved to a different index or swapped with another toolResult", () => {
		const trA = makeToolResult("call_a", "a-body", { toolName: "read", isError: false });
		const trB = makeToolResult("call_b", "b-body", { toolName: "read", isError: false });
		const history: Message[] = [makeUser("inspect"), trA, trB];
		const ledger = makeLedger(history);

		const swapped = [
			history[0]!,
			makeToolResult("call_b", "[pruned]", { toolName: "read", isError: false, prunedAt: 100 }),
			makeToolResult("call_a", "[pruned]", { toolName: "read", isError: false, prunedAt: 100 }),
			makeUser("next"),
		];
		expect(
			planTurn(swapped, ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");

		const shifted = [
			makeDeveloper("inserted"),
			history[0]!,
			makeToolResult("call_a", "[pruned]", { toolName: "read", isError: false, prunedAt: 100 }),
			trB,
			makeUser("next"),
		];
		expect(
			planTurn(shifted, ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");
	});

	test("rejects edits to user, developer, or assistant messages", () => {
		const history: Message[] = [
			makeUser("original-user"),
			makeDeveloper("original-dev"),
			makeAssistant("original-assistant"),
			makeToolResult("call_1", "body"),
		];
		const ledger = makeLedger(history);
		const pruned = makeToolResult("call_1", "[pruned]", { prunedAt: 100 });

		expect(
			planTurn([makeUser("edited"), history[1]!, history[2]!, pruned, makeUser("next")], ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");

		expect(
			planTurn([history[0]!, makeDeveloper("edited"), history[2]!, pruned, makeUser("next")], ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");

		expect(
			planTurn([history[0]!, history[1]!, makeAssistant("edited"), pruned, makeUser("next")], ledger, {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");
	});

	test("rejects pruned toolResult when process is not live, ledger lacks acpSessionId, compatibility fails, or toolIdentities missing", () => {
		const history: Message[] = [makeUser("inspect"), makeToolResult("call_1", "original")];
		const pruned = makeToolResult("call_1", "[pruned]", { prunedAt: 100 });
		const nextMessages = [history[0]!, pruned, makeUser("next")];

		// Disconnected process even when load/resume advertised
		expect(
			planTurn(
				nextMessages,
				makeLedger(history, { supportsLoadSession: true, supportsResumeSession: true }),
				{
					hasParkedCalls: false,
					hasLiveProcess: false,
					compatibilityMatches: true,
				},
			).kind,
		).toBe("fresh_replay");

		// Empty acpSessionId (stale disconnected ledger)
		expect(
			planTurn(nextMessages, makeLedger(history, { acpSessionId: "" }), {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");

		// Incompatible ledger
		expect(
			planTurn(nextMessages, makeLedger(history), {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: false,
			}).kind,
		).toBe("fresh_replay");

		// Missing toolIdentities snapshot
		expect(
			planTurn(nextMessages, makeLedger(history, { toolIdentities: undefined }), {
				hasParkedCalls: false,
				hasLiveProcess: true,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");
	});
});

describe("planTurn tool-batch checks", () => {
	test("keeps bijection and ordering checks intact with pruned historical tool results", () => {
		const history: Message[] = [makeUser("start"), makeToolResult("old_call", "large output")];
		const ledger = makeLedger(history);
		const prunedOld = makeToolResult("old_call", "[pruned]", { prunedAt: 50 });
		const expected = new Set(["call_a", "call_b"]);
		const steering = makeUser("extra steering", 10);

		const trA = makeToolResult("call_a", "ok-a");
		const trB = makeToolResult("call_b", "ok-b");

		// Complete order-independent batch + trailing steering -> resolve_parked
		expect(
			planTurn([history[0]!, prunedOld, trB, trA, steering], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}),
		).toEqual({ kind: "resolve_parked", toolResults: [trB, trA], steering: [steering] });

		// Detached calls also resolve cleanly with pruned history
		expect(
			planTurn([history[0]!, prunedOld, trA, trB], ledger, {
				hasParkedCalls: false,
				hasDetachedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("resolve_parked");

		// Partial batch -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Duplicate call -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA, trA], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Foreign call -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA, makeToolResult("call_x", "x")], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Tool result after steering -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA, steering, trB], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Empty expectedCallIds -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA, trB], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: new Set(),
			}).kind,
		).toBe("fresh_replay");

		// Unexpected assistant message in tool tail -> fresh_replay
		expect(
			planTurn([history[0]!, prunedOld, trA, makeAssistant("oops"), trB], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");
	});
});

describe("planTurn resume and load advertisement", () => {
	test("returns resume_load when either resume or load is advertised on a disconnected matching ledger", () => {
		const history: Message[] = [makeUser("hi"), makeAssistant("hello")];
		const nextUser = makeUser("follow up", 5);
		const messages = [...history, nextUser];

		expect(
			planTurn(messages, makeLedger(history, { supportsLoadSession: false, supportsResumeSession: true }), {
				hasParkedCalls: false,
				hasLiveProcess: false,
				compatibilityMatches: true,
			}),
		).toEqual({ kind: "resume_load", deltaMessages: [nextUser] });

		expect(
			planTurn(messages, makeLedger(history, { supportsLoadSession: true, supportsResumeSession: false }), {
				hasParkedCalls: false,
				hasLiveProcess: false,
				compatibilityMatches: true,
			}),
		).toEqual({ kind: "resume_load", deltaMessages: [nextUser] });

		expect(
			planTurn(messages, makeLedger(history, { supportsLoadSession: true, supportsResumeSession: true }), {
				hasParkedCalls: false,
				hasLiveProcess: false,
				compatibilityMatches: true,
			}),
		).toEqual({ kind: "resume_load", deltaMessages: [nextUser] });

		expect(
			planTurn(messages, makeLedger(history, { supportsLoadSession: false, supportsResumeSession: false }), {
				hasParkedCalls: false,
				hasLiveProcess: false,
				compatibilityMatches: true,
			}).kind,
		).toBe("fresh_replay");

		expect(
			planTurn(
				messages,
				makeLedger(history, { acpSessionId: "", supportsLoadSession: true, supportsResumeSession: true }),
				{
					hasParkedCalls: false,
					hasLiveProcess: false,
					compatibilityMatches: true,
				},
			).kind,
		).toBe("fresh_replay");
	});

	test("prefers delta_prompt when process is live even if resume or load is advertised", () => {
		const history: Message[] = [makeUser("hi"), makeAssistant("hello")];
		const nextUser = makeUser("follow up", 5);

		expect(
			planTurn(
				[...history, nextUser],
				makeLedger(history, { supportsLoadSession: true, supportsResumeSession: true }),
				{
					hasParkedCalls: false,
					hasLiveProcess: true,
					compatibilityMatches: true,
				},
			),
		).toEqual({ kind: "delta_prompt", deltaMessages: [nextUser] });
	});
});

describe("assertReplayBudget", () => {
	test("does not throw when maxReplayBytes is omitted", () => {
		const blocks: ContentBlock[] = [{ type: "text", text: "a".repeat(1000) }];
		expect(() => assertReplayBudget(blocks)).not.toThrow();
	});

	test("counts actual UTF-8 bytes of text blocks and ignores base64/non-text blocks", () => {
		const largeBase64 = "A".repeat(10_000);
		const blocks: ContentBlock[] = [
			{ type: "image", data: largeBase64, mimeType: "image/png" },
			{ type: "audio", data: largeBase64, mimeType: "audio/wav" },
			{ type: "resource_link", uri: "file:///tmp/very/long/path/that/must/not/be/counted" },
			{ type: "text", text: "é" }, // 2 UTF-8 bytes (1 UTF-16 code unit)
			{ type: "text", text: "中" }, // 3 UTF-8 bytes (1 UTF-16 code unit)
			{ type: "text", text: "😀" }, // 4 UTF-8 bytes (2 UTF-16 code units)
		];

		// Exact match: 2 + 3 + 4 = 9 UTF-8 bytes (UTF-16 length would be 4)
		expect(() => assertReplayBudget(blocks, 9)).not.toThrow();
		expect(() => assertReplayBudget(blocks, 0)).toThrow(/prompt is too long/i);

		let caught: unknown;
		try {
			assertReplayBudget(blocks, 8);
		} catch (error) {
			caught = error;
		}
		expect(caught instanceof Error).toBe(true);
		const message = (caught as Error).message;
		expect(message).toContain("prompt is too long");
		expect(message).toContain("compact");
		// Verify no truncation or mutation occurred
		expect(blocks).toHaveLength(6);
		expect(blocks[3]).toEqual({ type: "text", text: "é" });
		expect(blocks[4]).toEqual({ type: "text", text: "中" });
		expect(blocks[5]).toEqual({ type: "text", text: "😀" });
	});

	test("allows non-text-only blocks when maxReplayBytes is 0", () => {
		const blocks: ContentBlock[] = [
			{ type: "image", data: "QUJD", mimeType: "image/png" },
			{ type: "audio", data: "QUJD", mimeType: "audio/wav" },
			{ type: "resource_link", uri: "file:///tmp/x" },
		];
		expect(() => assertReplayBudget(blocks, 0)).not.toThrow();
	});
});
