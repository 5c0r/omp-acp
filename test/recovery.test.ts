import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, AssistantMessageEventStream, Message, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createAcpStreamSimple } from "../src/provider/stream";
import type { AcpSessionHost } from "../src/session/host";
import { type AcpServerConfig, defaultCalculateCost, type HostBindings } from "../src/types";
import { makeModel, TestEventStream } from "./stream-helpers";

const RECOVERY_SERVER_PATH = fileURLToPath(new URL("./fixtures/recovery-server.mjs", import.meta.url));

interface RpcEntry {
	pid: number;
	method: string;
	id?: number;
	params?: Record<string, unknown>;
}

interface RecoverySetup {
	overridePath: string;
	rpcLogPath: string;
	stateMap: Map<string, ProviderSessionState>;
	hosts: AcpSessionHost[];
	send: (sessionId: string, messages: Message[], systemPrompt?: string[], options?: SimpleStreamOptions) => Promise<AssistantMessage>;
}

let tmpRoot = "";
const hostsToDispose: AcpSessionHost[] = [];

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-recovery-test-"));
});

afterEach(async () => {
	for (const host of hostsToDispose.splice(0, hostsToDispose.length)) {
		await host.dispose();
	}
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

function makeBindings(): HostBindings {
	return {
		getAgentDir: () => path.join(tmpRoot, "agent"),
		createStream: () => new TestEventStream(),
		calculateCost: defaultCalculateCost,
	};
}

async function collectStream(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const _event of stream) {
		// Drain until terminal event.
	}
	return stream.result();
}

function textOf(message: AssistantMessage): string {
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function promptText(entry: RpcEntry | undefined): string {
	const blocks = entry?.params?.prompt;
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => {
			if (
				block &&
				typeof block === "object" &&
				"type" in block &&
				block.type === "text" &&
				"text" in block &&
				typeof block.text === "string"
			) {
				return block.text;
			}
			return "";
		})
		.join("\n");
}

async function readRpcLog(logPath: string): Promise<RpcEntry[]> {
	let raw = "";
	try {
		raw = await fs.readFile(logPath, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	return raw
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as RpcEntry);
}

async function writeOverride(overridePath: string, override: Record<string, unknown>): Promise<void> {
	await fs.writeFile(overridePath, JSON.stringify(override), "utf8");
}

function makeSetup(
	name: string,
	scenario: Record<string, unknown>,
	configOverride: Partial<AcpServerConfig> = {},
): RecoverySetup {
	const rpcLogPath = path.join(tmpRoot, `${name}.rpc.jsonl`);
	const overridePath = path.join(tmpRoot, `${name}.override.json`);
	const config: AcpServerConfig = {
		command: process.execPath,
		args: ["run", RECOVERY_SERVER_PATH],
		startupTimeoutMs: 5_000,
		...configOverride,
		env: {
			BUN_BE_BUN: "1",
			RECOVERY_SCENARIO: JSON.stringify({ ...scenario, rpcLogPath, overridePath }),
			...configOverride.env,
		},
	};
	const stateMap = new Map<string, ProviderSessionState>();
	const hosts: AcpSessionHost[] = [];
	const model = makeModel(name, "mock-pro");
	const streamSimple = createAcpStreamSimple({
		serverId: name,
		config,
		hostBindings: makeBindings(),
		onHostCreated: (host) => {
			hosts.push(host);
			hostsToDispose.push(host);
		},
	});

	return {
		overridePath,
		rpcLogPath,
		stateMap,
		hosts,
		send: (sessionId, messages, systemPrompt = [], options) =>
			collectStream(
				streamSimple(
					model,
					{ systemPrompt, messages },
					{ sessionId, cwd: tmpRoot, providerSessionState: stateMap, ...options },
				),
			),
	};
}

describe("ACP session recovery regressions", () => {
	test("fits accumulated tool history on the wire and sends only the next delta", async () => {
		const setup = makeSetup("adaptive-replay", {}, { maxReplayBytes: 512 });
		const result: Message = {
			role: "toolResult", toolName: "read", toolCallId: "old", isError: false, timestamp: 1,
			content: [{ type: "text", text: "old output".repeat(100) }],
		};
		const question: Message = { role: "user", content: "question", timestamp: 2 };
		const next: Message = { role: "user", content: "NEXT", timestamp: 3 };
		// A trailing result is pending, not history. Never shorten it to fit.
		expect((await setup.send("pending", [result, question])).stopReason).toBe("error");
		const reply = await setup.send("warm", [next]);
		const history = [result, reply, question];
		const answer = await setup.send("cold", history);
		expect(answer.stopReason).toBe("stop");
		expect((await setup.send("cold", [...history, answer, next])).stopReason).toBe("stop");

		const prompts = (await readRpcLog(setup.rpcLogPath)).filter(entry => entry.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		expect(promptText(prompts[1])).toContain("[... omitted]");
		expect(promptText(prompts[1])).toContain("question");
		expect(promptText(prompts[2])).toBe("NEXT");
	});

	test("prefers session/resume after idle closeActiveProcess without replaying history or seeding", async () => {
		const setup = makeSetup("resume-idle", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [{ messageId: "m-1", text: "ANS_1" }],
		});

		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-resume", [u1]);
		expect(t1.stopReason).toBe("stop");
		expect(textOf(t1)).toBe("ANS_1");
		expect(setup.hosts[0]!.ledger?.acpSessionId).toBe("s-1");

		const firstLog = await readRpcLog(setup.rpcLogPath);
		const firstPid = firstLog[0]!.pid;

		await setup.hosts[0]!.closeActiveProcess();
		expect(setup.hosts[0]!.hasLiveProcess).toBe(false);

		await writeOverride(setup.overridePath, {
			nextSessionId: "s-fresh-unused",
			promptScript: { messageId: "m-2", text: "ANS_2" },
		});

		const u2: Message = { role: "user", content: "TURN_2", timestamp: 2 };
		const t2 = await setup.send("s-resume", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");
		expect(textOf(t2)).toBe("ANS_2");

		const log = await readRpcLog(setup.rpcLogPath);
		const secondProc = log.filter((entry) => entry.pid !== firstPid);
		expect(secondProc.map((entry) => entry.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
		expect(secondProc[1]!.params?.sessionId).toBe("s-1");
		expect(secondProc[2]!.params?.sessionId).toBe("s-1");

		const prompts = log.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(promptText(prompts[0])).toContain("TURN_1");
		expect(promptText(prompts[0])).not.toContain("<conversation_history>");
		expect(promptText(prompts[1])).toContain("TURN_2");
		expect(promptText(prompts[1])).not.toContain("<conversation_history>");
		expect(promptText(prompts[1])).not.toContain("<system_instructions>");
		expect(promptText(prompts[1])).not.toContain("TURN_1");
	});

	test("falls back from explicitly rejected session/resume to session/load", async () => {
		const setup = makeSetup("resume-to-load", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [{ text: "ANS_1" }],
		});

		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-load-fb", [u1]);
		expect(t1.stopReason).toBe("stop");

		const firstPid = (await readRpcLog(setup.rpcLogPath))[0]!.pid;
		await setup.hosts[0]!.closeActiveProcess();

		await writeOverride(setup.overridePath, {
			resumeError: { code: -32601, message: "session/resume unsupported" },
			nextSessionId: "s-fresh-unused",
			promptScript: { text: "LOADED_ANS" },
		});

		const u2: Message = { role: "user", content: "TURN_2", timestamp: 2 };
		const t2 = await setup.send("s-load-fb", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");
		expect(textOf(t2)).toBe("LOADED_ANS");

		const log = await readRpcLog(setup.rpcLogPath);
		const secondProc = log.filter((entry) => entry.pid !== firstPid);
		expect(secondProc.map((entry) => entry.method)).toEqual([
			"initialize",
			"session/resume",
			"session/load",
			"session/prompt",
		]);
		expect(secondProc[1]!.params?.sessionId).toBe("s-1");
		expect(secondProc[2]!.params?.sessionId).toBe("s-1");
		expect(secondProc[3]!.params?.sessionId).toBe("s-1");
		expect(promptText(secondProc[3])).toContain("TURN_2");
		expect(promptText(secondProc[3])).not.toContain("<conversation_history>");
		expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(2);
	});

	test("uses fresh session replay when neither resume nor load is advertised", async () => {
		const setup = makeSetup("unsupported-fresh", {
			agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } },
			promptScripts: [{ text: "ANS_1" }],
		});

		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-fresh", [u1]);
		expect(t1.stopReason).toBe("stop");

		const firstPid = (await readRpcLog(setup.rpcLogPath))[0]!.pid;
		await setup.hosts[0]!.closeActiveProcess();

		await writeOverride(setup.overridePath, {
			nextSessionId: "s-fresh-2",
			promptScript: { text: "FRESH_ANS" },
		});

		const u2: Message = { role: "user", content: "TURN_2", timestamp: 2 };
		const t2 = await setup.send("s-fresh", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");
		expect(textOf(t2)).toBe("FRESH_ANS");

		const log = await readRpcLog(setup.rpcLogPath);
		const secondProc = log.filter((entry) => entry.pid !== firstPid);
		expect(secondProc.map((entry) => entry.method)).toEqual(["initialize", "session/new", "session/prompt"]);
		expect(secondProc[2]!.params?.sessionId).toBe("s-fresh-2");
		const replay = promptText(secondProc[2]);
		expect(replay).toContain("<conversation_history>");
		expect(replay).toContain("TURN_1");
		expect(replay).toContain("ANS_1");
		expect(replay).toContain("TURN_2");
		expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(2);
	});

	test("stops without load, fresh session, or replay on uncertain resume error", async () => {
		const setup = makeSetup("uncertain-resume", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [{ text: "ANS_1" }],
		});

		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-uncertain", [u1]);
		expect(t1.stopReason).toBe("stop");

		const firstPid = (await readRpcLog(setup.rpcLogPath))[0]!.pid;
		await setup.hosts[0]!.closeActiveProcess();

		await writeOverride(setup.overridePath, {
			resumeError: { code: -32603, message: "ambiguous resume transport failure" },
			nextSessionId: "s-fresh-must-not-run",
			promptScript: { text: "MUST_NOT_RUN" },
		});

		const u2: Message = { role: "user", content: "TURN_2", timestamp: 2 };
		const t2 = await setup.send("s-uncertain", [u1, t1, u2]);
		expect(t2.stopReason).toBe("error");

		const log = await readRpcLog(setup.rpcLogPath);
		const secondProc = log.filter((entry) => entry.pid !== firstPid);
		expect(secondProc.map((entry) => entry.method)).toEqual(["initialize", "session/resume"]);
		expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
	});

	test("completed compaction hides summary and refreshes system policy exactly once", async () => {
		const setup = makeSetup("compaction-refresh", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [
				{
					messageId: "m-1",
					text: "AFTER_COMPACT",
					updates: [
						{ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" },
						{
							sessionUpdate: "compaction_summary_chunk",
							compactionId: "cmp-1",
							content: { type: "text", text: "HIDDEN_COMPACT_SUMMARY" },
						},
						{
							sessionUpdate: "compaction_update",
							compactionId: "cmp-1",
							status: "completed",
							summary: [{ type: "text", text: "HIDDEN_COMPACT_SUMMARY" }],
						},
					],
				},
				{ messageId: "m-2", text: "TURN_2_ANS" },
				{ messageId: "m-3", text: "TURN_3_ANS" },
			],
		});

		const policy = ["POLICY_MARKER_V1"];
		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-compact", [u1], policy);
		expect(t1.stopReason).toBe("stop");
		expect(textOf(t1)).toBe("AFTER_COMPACT");
		expect(textOf(t1)).not.toContain("HIDDEN_COMPACT_SUMMARY");

		const u2: Message = { role: "user", content: "TURN_2", timestamp: 2 };
		const t2 = await setup.send("s-compact", [u1, t1, u2], policy);
		expect(t2.stopReason).toBe("stop");
		expect(textOf(t2)).toBe("TURN_2_ANS");

		const u3: Message = { role: "user", content: "TURN_3", timestamp: 3 };
		const t3 = await setup.send("s-compact", [u1, t1, u2, t2, u3], policy);
		expect(t3.stopReason).toBe("stop");
		expect(textOf(t3)).toBe("TURN_3_ANS");

		const log = await readRpcLog(setup.rpcLogPath);
		const init = log.find((entry) => entry.method === "initialize");
		const rawCaps = init?.params?.clientCapabilities;
		const rawSession = rawCaps && typeof rawCaps === "object" && "session" in rawCaps ? rawCaps.session : undefined;
		const rawCompaction = rawSession && typeof rawSession === "object" && "compaction" in rawSession
			? rawSession.compaction
			: undefined;
		expect(rawCompaction).toEqual({});

		const prompts = log.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		expect(promptText(prompts[0])).toContain("POLICY_MARKER_V1");
		expect(promptText(prompts[1])).toContain("<system_instructions>");
		expect(promptText(prompts[1])).toContain("POLICY_MARKER_V1");
		expect(promptText(prompts[1])).toContain("TURN_2");
		expect(promptText(prompts[2])).toContain("TURN_3");
		expect(promptText(prompts[2])).not.toContain("<system_instructions>");
		expect(promptText(prompts[2])).not.toContain("POLICY_MARKER_V1");
	});

	test("forks at first assistant messageId on edited 2nd user and sends revised suffix only", async () => {
		const setup = makeSetup(
			"fork-edit",
			{
				agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, close: {}, resume: {} } },
				forkSessionId: "s-fork-1",
				promptScripts: [
					{ messageId: "a-msg-1", text: "ANS_1" },
					{ messageId: "a-msg-2", text: "ANS_2" },
					{ messageId: "a-msg-2-revised", text: "ANS_2_REVISED" },
				],
			},
			{ forkMeta: { target: "{messageId}" } },
		);

		const u1: Message = { role: "user", content: "USER_1", timestamp: 1 };
		const t1 = await setup.send("s-fork", [u1]);
		expect(t1.stopReason).toBe("stop");

		const u2: Message = { role: "user", content: "USER_2_ORIG", timestamp: 2 };
		const t2 = await setup.send("s-fork", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");

		const u2Edited: Message = { role: "user", content: "USER_2_EDITED", timestamp: 3 };
		const t3 = await setup.send("s-fork", [u1, t1, u2Edited]);
		expect(t3.stopReason).toBe("stop");
		expect(textOf(t3)).toBe("ANS_2_REVISED");

		const log = await readRpcLog(setup.rpcLogPath);
		const forkIndex = log.findIndex((entry) => entry.method === "session/fork");
		expect(forkIndex).toBeGreaterThanOrEqual(0);
		const forkEntry = log[forkIndex]!;
		expect(forkEntry.params?.sessionId).toBe("s-1");
		expect(forkEntry.params?._meta).toEqual({ target: "a-msg-1" });

		const closeSourceIndex = log.findIndex(
			(entry, idx) => idx > forkIndex && entry.method === "session/close" && entry.params?.sessionId === "s-1",
		);
		expect(closeSourceIndex).toBeGreaterThan(forkIndex);
		expect(
			log.slice(0, forkIndex).some((entry) =>
				entry.method === "session/close" && entry.params?.sessionId === "s-1"
			),
		).toBe(false);

		expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
		const prompts = log.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		expect(prompts[2]!.params?.sessionId).toBe("s-fork-1");
		const suffixText = promptText(prompts[2]);
		expect(suffixText).toContain("USER_2_EDITED");
		expect(suffixText).not.toContain("USER_1");
		expect(suffixText).not.toContain("ANS_1");
		expect(suffixText).not.toContain("USER_2_ORIG");
		expect(suffixText).not.toContain("<conversation_history>");
		expect(suffixText).not.toContain("<system_instructions>");
	});

	test("falls back to fresh replay when session/fork is explicitly rejected", async () => {
		const setup = makeSetup(
			"fork-reject-fallback",
			{
				agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, close: {}, resume: {} } },
				promptScripts: [
					{ messageId: "a-msg-1", text: "ANS_1" },
					{ messageId: "a-msg-2", text: "ANS_2" },
				],
			},
			{ forkMeta: { target: "{messageId}" } },
		);

		const u1: Message = { role: "user", content: "USER_1", timestamp: 1 };
		const t1 = await setup.send("s-fork-fb", [u1]);
		const u2: Message = { role: "user", content: "USER_2_ORIG", timestamp: 2 };
		const t2 = await setup.send("s-fork-fb", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");

		await writeOverride(setup.overridePath, {
			forkError: { code: -32601, message: "fork unsupported" },
			nextSessionId: "s-fresh-2",
			promptScript: { text: "FALLBACK_ANS" },
		});

		const u2Edited: Message = { role: "user", content: "USER_2_EDITED", timestamp: 3 };
		const t3 = await setup.send("s-fork-fb", [u1, t1, u2Edited]);
		expect(t3.stopReason).toBe("stop");
		expect(textOf(t3)).toBe("FALLBACK_ANS");

		const log = await readRpcLog(setup.rpcLogPath);
		const forks = log.filter((entry) => entry.method === "session/fork");
		expect(forks).toHaveLength(1);
		expect(forks[0]!.params?._meta).toEqual({ target: "a-msg-1" });

		const prompts = log.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		expect(prompts[2]!.params?.sessionId).toBe("s-fresh-2");
		const replay = promptText(prompts[2]);
		expect(replay).toContain("<conversation_history>");
		expect(replay).toContain("USER_1");
		expect(replay).toContain("ANS_1");
		expect(replay).toContain("USER_2_EDITED");
	});

	test("refuses to fallback or reprompt on uncertain session/fork error", async () => {
		const setup = makeSetup(
			"fork-uncertain",
			{
				agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, close: {}, resume: {} } },
				promptScripts: [
					{ messageId: "a-msg-1", text: "ANS_1" },
					{ messageId: "a-msg-2", text: "ANS_2" },
				],
			},
			{ forkMeta: { target: "{messageId}" } },
		);

		const u1: Message = { role: "user", content: "USER_1", timestamp: 1 };
		const t1 = await setup.send("s-fork-unc", [u1]);
		const u2: Message = { role: "user", content: "USER_2_ORIG", timestamp: 2 };
		const t2 = await setup.send("s-fork-unc", [u1, t1, u2]);
		expect(t2.stopReason).toBe("stop");

		await writeOverride(setup.overridePath, {
			forkError: { code: -32603, message: "ambiguous fork dispatch error" },
			nextSessionId: "s-fresh-must-not-run",
			promptScript: { text: "MUST_NOT_RUN" },
		});

		const u2Edited: Message = { role: "user", content: "USER_2_EDITED", timestamp: 3 };
		const t3 = await setup.send("s-fork-unc", [u1, t1, u2Edited]);
		expect(t3.stopReason).toBe("error");

		const log = await readRpcLog(setup.rpcLogPath);
		expect(log.filter((entry) => entry.method === "session/fork")).toHaveLength(1);
		expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
		expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(2);
	});

	test("asks OMP to compact cold history, not warm deltas, and accepts a shorter retry", async () => {
		const setup = makeSetup("cold-recovery", {}, {
			maxReplayBytes: 188_000,
			sessionMeta: { systemPrompt: { append: "{systemPrompt}" } },
		});
		const history: Message[] = [];
		for (let i = 0; i < 3; i++) {
			history.push({ role: "user", content: "界".repeat(24_000), timestamp: i });
			const reply = await setup.send("parent", history);
			expect(reply.stopReason).toBe("stop");
			history.push(reply);
		}
		const host = setup.hosts[0]!;
		await host.closeActiveProcess();
		const next: Message = { role: "user", content: "KEEP_LATEST", timestamp: 4 };
		const rejected = await setup.send("parent", [...history, next]);
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorRequiresCompaction).toBe(true);
		expect(rejected.errorMessage).toMatch(/prompt is too long.*188000/);
		expect(rejected.errorMessage).not.toContain("界");
		expect(host.hasLiveProcess).toBe(false);
		expect(host.activeSessionId).toBeUndefined();
		const beforeRetry = await readRpcLog(setup.rpcLogPath);
		expect(beforeRetry.filter(entry => entry.method === "initialize")).toHaveLength(1);
		expect(beforeRetry.filter(entry => entry.method === "session/new")).toHaveLength(1);
		expect(beforeRetry.filter(entry => entry.method === "session/prompt")).toHaveLength(3);

		// OMP owns the rewrite and retry. The provider must not replay the failed input itself.
		const summary: Message = { role: "user", content: "SHORT_SUMMARY", timestamp: 3 };
		const retry = await setup.send("parent", [summary, next]);
		expect(retry.stopReason).toBe("stop");
		expect(retry.errorRequiresCompaction).toBeUndefined();
		const prompts = (await readRpcLog(setup.rpcLogPath)).filter(entry => entry.method === "session/prompt");
		expect(prompts).toHaveLength(4);
		expect(promptText(prompts[3])).toBe("SHORT_SUMMARY\nKEEP_LATEST");
	});

	test("tries a supported resume before applying the budget to a replay fallback", async () => {
		const setup = makeSetup("budget-resume", {
			agentCapabilities: { sessionCapabilities: { resume: {} } },
		}, { maxReplayBytes: 512, sessionMeta: { policy: "{systemPrompt}" } });
		const big: Message = { role: "user", content: "x".repeat(512), timestamp: 1 };
		const first = await setup.send("parent", [big]);
		const host = setup.hosts[0]!;
		await host.closeActiveProcess();
		const messages: Message[] = [big, first, { role: "user", content: "DELTA", timestamp: 2 }];
		const resumed = await setup.send("parent", messages);
		expect(resumed.stopReason).toBe("stop");
		await host.closeActiveProcess();
		await writeOverride(setup.overridePath, { resumeError: { code: -32601, message: "unsupported" } });
		const fallback = await setup.send("parent", [...messages, resumed, { role: "user", content: "NEXT", timestamp: 3 }]);
		expect(fallback.errorRequiresCompaction).toBe(true);
		expect(host.hasLiveProcess).toBe(false);
		const log = await readRpcLog(setup.rpcLogPath);
		expect(log.filter(entry => entry.method === "session/resume")).toHaveLength(2);
		expect(log.filter(entry => entry.method === "session/new")).toHaveLength(1);
		expect(log.filter(entry => entry.method === "session/prompt").map(promptText)).toEqual([big.content, "DELTA"]);
	});

	test("concurrent one-offs sharing a live id and state leave the next turn on the original session", async () => {
		const setup = makeSetup("one-off", {});
		const first: Message = { role: "user", content: "PARENT", timestamp: 1 };
		const reply = await setup.send("parent", [first]);
		const results = await Promise.all(["TITLE", "SUMMARY"].map(content =>
			setup.send("parent", [{ role: "user", content, timestamp: 2 }], [], { oneOff: true })
		));
		for (const result of results) expect(result.stopReason).toBe("stop");

		const next: Message = { role: "user", content: "NEXT", timestamp: 3 };
		const followUp = await setup.send("parent", [first, reply, next]);
		expect(followUp.stopReason).toBe("stop");
		const prompts = (await readRpcLog(setup.rpcLogPath)).filter(entry => entry.method === "session/prompt");
		expect(prompts).toHaveLength(4);
		expect(new Set(prompts.slice(0, 3).map(entry => entry.pid)).size).toBe(3);
		expect(prompts[3]!.pid).toBe(prompts[0]!.pid);
		expect(promptText(prompts[3])).toBe("NEXT");
	});

	test("a child can request compaction; a forked summary can resize without disturbing its parent", async () => {
		const setup = makeSetup("cold-fork", {}, { maxReplayBytes: 512 });
		const first: Message = { role: "user", content: "PARENT", timestamp: 1 };
		const reply = await setup.send("parent", [first]);
		const parent = setup.hosts[0]!;
		const next: Message = { role: "user", content: "NEXT", timestamp: 3 };
		const big: Message = { role: "user", content: "x".repeat(600), timestamp: 2 };
		const child = await setup.send("child", [big, reply, next], [], {
			cursorRole: "fork",
			parentSessionId: "parent",
			parentProviderSessionState: setup.stateMap,
			providerSessionState: new Map(),
		});
		expect(child.errorRequiresCompaction).toBe(true);
		const oneOff = await setup.send("child", [big, reply, next], [], {
			oneOff: true,
			parentSessionId: "parent",
			parentProviderSessionState: setup.stateMap,
			providerSessionState: new Map(),
		});
		expect(oneOff.errorMessage).toMatch(/side prompt is too long/);
		expect(oneOff.errorRequiresCompaction).toBeUndefined();
		const side = await setup.send("probe", [big, reply, next], [], {
			parentSessionId: "parent",
			parentProviderSessionState: setup.stateMap,
		});
		expect(side.stopReason).toBe("error");
		expect(side.errorRequiresCompaction).toBeUndefined();
		// OMP sends summary windows as a single user message with the live session's id and map.
		const summary = await setup.send("parent", [big], [], { cursorRole: "fork" });
		expect(summary.errorMessage).toMatch(/prompt is too long/);
		expect(summary.errorRequiresCompaction).toBeUndefined();
		expect(parent.hasLiveProcess).toBe(true);
		expect((await setup.send("parent", [first, reply, next])).stopReason).toBe("stop");
		const log = await readRpcLog(setup.rpcLogPath);
		expect(log.filter(entry => entry.method === "initialize")).toHaveLength(1);
		expect(log.filter(entry => entry.method === "session/new")).toHaveLength(1);
		expect(promptText(log.filter(entry => entry.method === "session/prompt").at(-1))).toBe("NEXT");
	});

	test("rechecks the inline policy before a metadata fallback and counts pending tool output", async () => {
		const config = { maxReplayBytes: 512, sessionMeta: { policy: "{systemPrompt}" } };
		const setup = makeSetup("cold-meta", { rejectMeta: true }, config);
		const input: Message = { role: "user", content: "x".repeat(512), timestamp: 1 };
		const rejected = await setup.send("metadata", [input]);
		expect(rejected.errorMessage).toMatch(/shorten/i);
		expect(rejected.errorRequiresCompaction).toBeUndefined();
		expect((await readRpcLog(setup.rpcLogPath)).map(entry => entry.method)).toEqual(["initialize", "session/new"]);
		expect(setup.hosts[0]!.hasLiveProcess).toBe(false);

		await writeOverride(setup.overridePath, { rejectMeta: false });
		const ok = await setup.send("metadata", [input]);
		expect(ok.stopReason).toBe("stop");
		const pending: Message = {
			role: "toolResult", toolCallId: "id", toolName: "read", isError: false, timestamp: 2,
			content: [{ type: "text", text: "é".repeat(256) }],
		};
		const tooMuch = await setup.send("tools", [input, ok, pending, { role: "developer", content: "go", timestamp: 3 }]);
		expect(tooMuch.errorMessage).toMatch(/shorten/i);
		expect(tooMuch.errorRequiresCompaction).toBeUndefined();
		expect((await readRpcLog(setup.rpcLogPath)).filter(entry => entry.method === "session/prompt")).toHaveLength(1);
	});

	test("rejects a current input that cannot fit even without history", async () => {
		const setup = makeSetup(
			"max-replay-bytes",
			{
				agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } },
				promptScripts: [{ text: "SHORT_OK" }],
			},
			{ maxReplayBytes: 512 },
		);

		const u1: Message = { role: "user", content: "HI", timestamp: 1 };
		const t1 = await setup.send("s-budget", [u1]);
		expect(t1.stopReason).toBe("stop");

		await setup.hosts[0]!.closeActiveProcess();
		await writeOverride(setup.overridePath, {
			nextSessionId: "s-fresh-2",
			promptScript: { text: "MUST_NOT_PROMPT" },
		});

		const bigUser: Message = { role: "user", content: "x".repeat(600), timestamp: 2 };
		const t2 = await setup.send("s-budget", [u1, t1, bigUser]);
		expect(t2.stopReason).toBe("error");
		expect(t2.errorRequiresCompaction).toBeUndefined();
		expect(t2.errorMessage).toMatch(/shorten/i);
		expect(t2.errorMessage).not.toMatch(/prompt is too long|compact/i);
		expect(setup.hosts[0]!.hasLiveProcess).toBe(false);

		const log = await readRpcLog(setup.rpcLogPath);
		expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
		expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
	});
});

describe("promptCloak wire regressions", () => {
	const cloakConfig = (enabled = true, extra: Partial<AcpServerConfig> = {}): Partial<AcpServerConfig> => ({
		...extra,
		promptCloak: {
			enabled,
			rules: [
				{ id: "item", phrase: "Acme Widget", replacement: "Redacted Item" },
				{ id: "chain", phrase: "Redacted Item", replacement: "DOUBLE_REWRITE" },
				{ id: "bridge", phrase: "No tools are available", replacement: "BRIDGE_MODIFIED" },
			],
		},
	});
	const appendOf = (entry: RpcEntry | undefined): string =>
		(entry?.params?._meta as { systemPrompt?: { append?: string } } | undefined)?.systemPrompt?.append ?? "";
	const expectCloaked = (text: string) => {
		expect(text).toContain("Redacted Item");
		expect(text).not.toContain("acme   widget");
		expect(text).not.toContain("DOUBLE_REWRITE");
		expect(text).toContain("No tools are available");
		expect(text).not.toContain("BRIDGE_MODIFIED");
	};

	test("cloaks _meta systemPrompt only, leaves literal/messages/bridge intact, reuses warm session", async () => {
		const setup = makeSetup(
			"cloak-meta-warm",
			{ promptScripts: [{ text: "ANS_1" }, { text: "ANS_2" }] },
			cloakConfig(true, { sessionMeta: { systemPrompt: { append: "{systemPrompt}" }, literal: "Acme Widget" } }),
		);
		const msgs: Message[] = [
			{ role: "user", content: "USER_KEEP Acme Widget", timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "tc-1",
				toolName: "read",
				content: [{ type: "text", text: "TOOL_KEEP Acme Widget" }],
				isError: false,
				timestamp: 2,
			},
			{ role: "developer", content: "STEER_KEEP Acme Widget", timestamp: 3 },
		];
		const policy = ["Policy: acme   widget rule.", "Literal: $& $$"];
		const t1 = await setup.send("s-cloak", msgs, policy);
		const t2 = await setup.send("s-cloak", [...msgs, t1, { role: "user", content: "TURN_2", timestamp: 4 }], [
			"Policy: Acme Widget rule.",
			"Literal: $& $$",
		]);
		expect(policy[0]).toBe("Policy: acme   widget rule.");
		expect(t1.stopReason).toBe("stop");
		expect(t2.stopReason).toBe("stop");
		const log = await readRpcLog(setup.rpcLogPath);
		const news = log.filter((entry) => entry.method === "session/new");
		expect(news).toHaveLength(1);
		expect((news[0]!.params?._meta as Record<string, unknown> | undefined)?.literal).toBe("Acme Widget");
		expectCloaked(appendOf(news[0]));
		expect(appendOf(news[0])).toContain("Literal: $& $$");
		const prompts = log.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(promptText(prompts[0])).toContain("USER_KEEP Acme Widget");
		expect(promptText(prompts[0])).toContain("TOOL_KEEP Acme Widget");
		expect(promptText(prompts[0])).toContain("STEER_KEEP Acme Widget");
		expect(promptText(prompts[0])).not.toContain("Redacted Item");
		expect(prompts[1]!.params?.sessionId).toBe("s-1");
		expect(promptText(prompts[1])).toContain("TURN_2");
		expect(promptText(prompts[1])).not.toContain("<system_instructions>");
	});

	test("cloaks fresh prompt without metadata and after compaction", async () => {
		const setup = makeSetup("cloak-compact", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [{
				text: "AFTER_COMPACT",
				updates: [{ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" }, {
					sessionUpdate: "compaction_update",
					compactionId: "cmp-1",
					status: "completed",
				}],
			}, { text: "TURN_2_ANS" }],
		}, cloakConfig(true));
		const policy = ["Policy: acme   widget rule."];
		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-cloak-cmp", [u1], policy);
		expect(
			(await setup.send("s-cloak-cmp", [u1, t1, { role: "user", content: "TURN_2", timestamp: 2 }], policy))
				.stopReason,
		).toBe("stop");
		const prompts = (await readRpcLog(setup.rpcLogPath)).filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		for (const p of prompts) expectCloaked(promptText(p));
		expect(promptText(prompts[1])).toContain("<system_instructions>");
	});

	test("leaves systemPrompt untouched when promptCloak is disabled", async () => {
		const setup = makeSetup(
			"cloak-disabled",
			{ promptScripts: [{ text: "ANS_1" }] },
			cloakConfig(false, { sessionMeta: { systemPrompt: { append: "{systemPrompt}" }, literal: "Acme Widget" } }),
		);
		expect(
			(await setup.send("s-cloak-off", [{ role: "user", content: "HI", timestamp: 1 }], [
				"Policy: acme   widget rule.",
			])).stopReason,
		).toBe("stop");
		const news = (await readRpcLog(setup.rpcLogPath)).filter((entry) => entry.method === "session/new");
		expect(appendOf(news[0])).toContain("acme   widget");
		expect(appendOf(news[0])).not.toContain("Redacted Item");
	});

	test("resumes cloaked session after closeActiveProcess", async () => {
		const setup = makeSetup("cloak-resume", {
			agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
			promptScripts: [{ messageId: "m-1", text: "ANS_1" }],
		}, cloakConfig(true, { sessionMeta: { systemPrompt: { append: "{systemPrompt}" } } }));
		const policy = ["Policy: acme   widget rule."];
		const u1: Message = { role: "user", content: "TURN_1", timestamp: 1 };
		const t1 = await setup.send("s-cloak-res", [u1], policy);
		const firstPid = (await readRpcLog(setup.rpcLogPath))[0]!.pid;
		await setup.hosts[0]!.closeActiveProcess();
		await writeOverride(setup.overridePath, {
			nextSessionId: "s-fresh-unused",
			promptScript: { messageId: "m-2", text: "ANS_2" },
		});
		expect(
			(await setup.send("s-cloak-res", [u1, t1, { role: "user", content: "TURN_2", timestamp: 2 }], policy))
				.stopReason,
		).toBe("stop");
		const secondProc = (await readRpcLog(setup.rpcLogPath)).filter((entry) => entry.pid !== firstPid);
		expect(secondProc.map((entry) => entry.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
		expect(secondProc[1]!.params?.sessionId).toBe("s-1");
		expectCloaked(appendOf(secondProc[1]));
		expect(promptText(secondProc[2])).toContain("TURN_2");
		expect(promptText(secondProc[2])).not.toContain("<conversation_history>");
	});
});
