import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, ProviderSessionState, Tool } from "@oh-my-pi/pi-ai";
import { AcpRuntimePool, workerKey } from "../src/provider/runtime-pool";
import { createAcpStreamSimple } from "../src/provider/stream";
import { type AcpServerConfig, defaultCalculateCost, type HostBindings } from "../src/types";
import { makeModel, TestEventStream } from "./stream-helpers";

const MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/mock-acp-server.ts", import.meta.url));

const READ_GREP_TOOLS: Tool[] = [
	{
		name: "read",
		description: "Read file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	},
	{
		name: "grep",
		description: "Grep text",
		parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
	},
];

const PROBE_TOOLS: Tool[] = [
	{
		name: "probe",
		description: "Probe tool",
		parameters: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
	},
];

interface MockEvent {
	pid: number;
	event: string;
	sessionId?: string;
	cwd?: string;
	mode?: string;
	tag?: string;
}

let tmpRoot = "";
const poolsToClose: AcpRuntimePool[] = [];
const stateMapsToClose: Map<string, ProviderSessionState>[] = [];

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-pool-test-"));
});

afterEach(async () => {
	for (const stateMap of stateMapsToClose.splice(0, stateMapsToClose.length)) {
		for (const state of stateMap.values()) {
			state.close();
		}
		stateMap.clear();
	}
	for (const pool of poolsToClose.splice(0, poolsToClose.length)) {
		await pool.close();
	}
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

function textOf(message: AssistantMessage): string {
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

async function readEvents(logPath: string): Promise<MockEvent[]> {
	let raw = "";
	try {
		raw = await fs.readFile(logPath, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	return raw
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as MockEvent);
}

async function waitForExitCount(logPath: string, minCount: number, timeoutMs = 2000): Promise<MockEvent[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const events = await readEvents(logPath);
		if (events.filter(e => e.event === "exit").length >= minCount) {
			return events;
		}
		// Sync put() eviction disposes the subprocess in the background without exposing a promise; poll for its real exit event.
		const tick = Promise.withResolvers<void>();
		setTimeout(tick.resolve, 10);
		await tick.promise;
	}
	throw new Error(`Timed out waiting for ${minCount} mock server exit events in ${logPath}`);
}

function makeSetup(serverId: string, extra: Partial<AcpServerConfig> = {}) {
	const logPath = path.join(tmpRoot, `${serverId}.events.jsonl`);
	const config: AcpServerConfig = {
		command: process.execPath,
		args: ["run", MOCK_SERVER_PATH, ...(extra.mcpTransport === "tcp" ? ["--mcp-port", "{mcpPort}"] : [])],
		runtime: { reuse: true },
		...extra,
		env: {
			BUN_BE_BUN: "1",
			MOCK_EVENT_LOG: logPath,
			...extra.env,
		},
	};
	const pool = new AcpRuntimePool(config);
	poolsToClose.push(pool);
	const bindings: HostBindings = {
		getAgentDir: () => path.join(tmpRoot, "agent"),
		createStream: () => new TestEventStream(),
		calculateCost: defaultCalculateCost,
	};
	const streamSimple = createAcpStreamSimple({
		serverId,
		config,
		hostBindings: bindings,
		runtimePool: pool,
	});
	return { logPath, pool, streamSimple };
}

describe("AcpRuntimePool integration", () => {
	test("reuses one process across 20 unique sessions for sequential tool-free ephemeral requests", async () => {
		const { logPath, pool, streamSimple } = makeSetup("reuse-20");
		const model = makeModel("reuse-20");

		for (let i = 0; i < 20; i++) {
			const message = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp: i + 1 }] },
				{ cwd: tmpRoot },
			).result();
			expect(message.stopReason).toBe("stop");
			expect(textOf(message)).toBe("hello model=mock-pro effort=medium");
		}

		expect(pool.idleCount).toBe(1);
		const events = await readEvents(logPath);
		const inits = events.filter(e => e.event === "initialize");
		const news = events.filter(e => e.event === "session/new");
		const closes = events.filter(e => e.event === "session/close");

		expect(inits).toHaveLength(1);
		expect(news).toHaveLength(20);
		expect(closes).toHaveLength(20);
		expect(new Set(news.map(e => e.pid)).size).toBe(1);
		expect(new Set(news.map(e => e.sessionId)).size).toBe(20);
		expect(new Set(closes.map(e => e.sessionId)).size).toBe(20);

		await pool.close();
		expect(pool.idleCount).toBe(0);
	});

	test("isolates pooled workers by cwd and apiKey without exposing credentials", async () => {
		const dirA = path.join(tmpRoot, "cwd-a");
		const dirB = path.join(tmpRoot, "cwd-b");
		await fs.mkdir(dirA);
		await fs.mkdir(dirB);

		const kA = workerKey(dirA, "secret-alpha");
		const kB = workerKey(dirB, "secret-alpha");
		const kAuth = workerKey(dirA, "secret-beta");
		const kNone = workerKey(dirA);
		expect(new Set([kA, kB, kAuth, kNone]).size).toBe(4);
		expect(kA).not.toContain("secret-alpha");
		expect(kAuth).not.toContain("secret-beta");

		const { logPath, pool, streamSimple } = makeSetup("isolation", {
			runtime: { reuse: true, maxIdleProcesses: 3 },
		});
		const model = makeModel("isolation");

		const run = async (cwd: string, apiKey: string, timestamp: number): Promise<number> => {
			const before = (await readEvents(logPath)).length;
			const message = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp }] },
				{ cwd, apiKey },
			).result();
			expect(message.stopReason).toBe("stop");
			const created = (await readEvents(logPath)).slice(before).filter(e => e.event === "session/new");
			expect(created).toHaveLength(1);
			expect(created[0]!.cwd).toBe(cwd);
			return created[0]!.pid;
		};

		const pidA = await run(dirA, "secret-alpha", 1);
		const pidB = await run(dirB, "secret-alpha", 2);
		const pidBeta = await run(dirA, "secret-beta", 3);
		expect(new Set([pidA, pidB, pidBeta]).size).toBe(3);
		expect(pool.idleCount).toBe(3);

		expect(await run(dirA, "secret-alpha", 4)).toBe(pidA);
		expect(await run(dirB, "secret-alpha", 5)).toBe(pidB);
		expect(await run(dirA, "secret-beta", 6)).toBe(pidBeta);
		expect((await readEvents(logPath)).filter(e => e.event === "initialize")).toHaveLength(3);
	});

	const closeScenarios: Array<{ name: string; env: Record<string, string>; expectedCloseMode?: string }> = [
		{ name: "unsupported close", env: { MOCK_SUPPORTS_CLOSE: "0" } },
		{ name: "method missing", env: { MOCK_SUPPORTS_CLOSE: "1", MOCK_CLOSE_MODE: "missing" }, expectedCloseMode: "missing" },
		{ name: "close timeout", env: { MOCK_SUPPORTS_CLOSE: "1", MOCK_CLOSE_MODE: "timeout" }, expectedCloseMode: "timeout" },
	];
	for (const scenario of closeScenarios) {
		test(`prevents reuse on ${scenario.name}`, async () => {
			const serverId = scenario.name.replaceAll(" ", "-");
			const { logPath, pool, streamSimple } = makeSetup(serverId, { env: scenario.env });
			const model = makeModel(serverId);

			for (let i = 0; i < 2; i++) {
				const message = await streamSimple(
					model,
					{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp: i + 1 }] },
					{ cwd: tmpRoot },
				).result();
				expect(message.stopReason).toBe("stop");
				expect(pool.idleCount).toBe(0);
			}

			const events = await readEvents(logPath);
			const news = events.filter(e => e.event === "session/new");
			expect(news).toHaveLength(2);
			expect(news[0]!.pid).not.toBe(news[1]!.pid);
			if (scenario.expectedCloseMode !== undefined) {
				expect(
					events.some(e => e.event === "session/close" && e.pid === news[0]!.pid && e.mode === scenario.expectedCloseMode),
				).toBe(true);
			}
		});
	}

	test("evicts excess idle workers at maxIdleProcesses and closes all workers on shutdown", async () => {
		const dir1 = path.join(tmpRoot, "d1");
		const dir2 = path.join(tmpRoot, "d2");
		const dir3 = path.join(tmpRoot, "d3");
		await fs.mkdir(dir1);
		await fs.mkdir(dir2);
		await fs.mkdir(dir3);

		const { logPath, pool, streamSimple } = makeSetup("evict", {
			runtime: { reuse: true, maxIdleProcesses: 2 },
		});
		const model = makeModel("evict");

		const run = async (cwd: string, timestamp: number): Promise<number> => {
			const before = (await readEvents(logPath)).length;
			const message = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp }] },
				{ cwd },
			).result();
			expect(message.stopReason).toBe("stop");
			const created = (await readEvents(logPath)).slice(before).filter(e => e.event === "session/new");
			expect(created).toHaveLength(1);
			return created[0]!.pid;
		};

		const pid1 = await run(dir1, 1);
		expect(pool.idleCount).toBe(1);
		const pid2 = await run(dir2, 2);
		expect(pool.idleCount).toBe(2);
		const pid3 = await run(dir3, 3);
		expect(pool.idleCount).toBe(2);
		expect(new Set([pid1, pid2, pid3]).size).toBe(3);

		const afterEvict = await waitForExitCount(logPath, 1);
		const evictedPids = afterEvict.filter(e => e.event === "exit").map(e => e.pid);
		expect(evictedPids).toHaveLength(1);
		expect([pid1, pid2]).toContain(evictedPids[0]!);

		await pool.close();
		expect(pool.idleCount).toBe(0);
		const finalExits = new Set((await readEvents(logPath)).filter(e => e.event === "exit").map(e => e.pid));
		expect(finalExits.has(pid1)).toBe(true);
		expect(finalExits.has(pid2)).toBe(true);
		expect(finalExits.has(pid3)).toBe(true);

		await pool.close();
		expect(pool.idleCount).toBe(0);
	});

	test("serves sequential tool-free child requests from the pool while a retained parent is parked", async () => {
		const { logPath, pool, streamSimple } = makeSetup("parallel", {
			mcpTransport: "http",
			env: { MOCK_TRANSPORT: "http" },
		});
		const model = makeModel("parallel");
		const parentState = new Map<string, ProviderSessionState>();
		stateMapsToClose.push(parentState);

		const messages: Message[] = [{ role: "user", content: "PARALLEL_TOOLS", timestamp: 1 }];
		const step1 = await streamSimple(
			model,
			{ systemPrompt: ["Sys"], messages, tools: READ_GREP_TOOLS },
			{ sessionId: "parent-1", cwd: tmpRoot, providerSessionState: parentState },
		).result();
		expect(step1.stopReason).toBe("toolUse");
		const toolCalls = step1.content.filter(part => part.type === "toolCall");
		expect(toolCalls).toHaveLength(2);
		const readCall = toolCalls.find(call => call.name === "read")!;
		const grepCall = toolCalls.find(call => call.name === "grep")!;

		const eventsAfterParent = await readEvents(logPath);
		const parentPid = eventsAfterParent.find(e => e.event === "session/new")!.pid;

		const runChild = async (prevCount: number, timestamp: number): Promise<{ pid: number; count: number }> => {
			const child = await streamSimple(
				model,
				{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp }] },
				{
					cwd: tmpRoot,
					sessionId: "parent-1",
					parentSessionId: "parent-1",
					providerSessionState: parentState,
					parentProviderSessionState: parentState,
				},
			).result();
			expect(child.stopReason).toBe("stop");
			const events = await readEvents(logPath);
			const created = events.slice(prevCount).filter(e => e.event === "session/new");
			expect(created).toHaveLength(1);
			return { pid: created[0]!.pid, count: events.length };
		};

		const child1 = await runChild(eventsAfterParent.length, 2);
		expect(child1.pid).not.toBe(parentPid);
		expect(pool.idleCount).toBe(1);

		const child2 = await runChild(child1.count, 3);
		expect(child2.pid).toBe(child1.pid);
		expect(pool.idleCount).toBe(1);

		messages.push(
			step1,
			{
				role: "toolResult",
				toolCallId: readCall.id,
				toolName: "read",
				content: [{ type: "text", text: "ALPHA_BODY" }],
				isError: false,
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: grepCall.id,
				toolName: "grep",
				content: [{ type: "text", text: "BETA_MATCH" }],
				isError: false,
				timestamp: 5,
			},
		);
		const step2 = await streamSimple(
			model,
			{ systemPrompt: ["Sys"], messages, tools: READ_GREP_TOOLS },
			{ sessionId: "parent-1", cwd: tmpRoot, providerSessionState: parentState },
		).result();
		expect(step2.stopReason).toBe("stop");
		expect(textOf(step2)).toContain("ALPHA_BODY");
		expect(textOf(step2)).toContain("BETA_MATCH");
		expect((await readEvents(logPath)).filter(e => e.event === "initialize")).toHaveLength(2);
	});
	test("spawns separate active workers for simultaneous eligible ephemeral requests and returns both to idle pool bounded at 2", async () => {
		const { logPath, pool, streamSimple } = makeSetup("concurrent-ephemeral", {
			runtime: { reuse: true, maxIdleProcesses: 2 },
		});
		const model = makeModel("concurrent-ephemeral");
		const [res1, res2] = await Promise.all([
			streamSimple(model, { messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 1 }] }, { cwd: tmpRoot, sessionId: "ephemeral-1" }).result(),
			streamSimple(model, { messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 2 }] }, { cwd: tmpRoot, sessionId: "ephemeral-2" }).result(),
		]);
		expect(res1.stopReason).toBe("stop");
		expect(res2.stopReason).toBe("stop");
		const events = await readEvents(logPath);
		const initPids = events.filter(e => e.event === "initialize").map(e => e.pid);
		expect(initPids).toHaveLength(2);
		expect(new Set(initPids).size).toBe(2);
		expect(pool.idleCount).toBe(2);
	});

	test("never reuses tool-capable TCP processes so late tool calls from A cannot reach B", async () => {
		const { logPath, pool, streamSimple } = makeSetup("tcp-late", {
			mcpTransport: "tcp",
			env: { MOCK_TRANSPORT: "tcp" },
		});
		const model = makeModel("tcp-late");

		const resA = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "ARM_LATE_TOOL", timestamp: 1 }], tools: PROBE_TOOLS },
			{ cwd: tmpRoot, apiKey: "same-key" },
		).result();
		expect(resA.stopReason).toBe("stop");
		expect(textOf(resA)).toBe("A_DONE");
		expect(pool.idleCount).toBe(0);

		const eventsAfterA = await readEvents(logPath);
		const newsA = eventsAfterA.filter(e => e.event === "session/new");
		expect(newsA).toHaveLength(1);
		const pidA = newsA[0]!.pid;

		const resB = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "CALL_PROBE:from-B", timestamp: 2 }], tools: PROBE_TOOLS },
			{ cwd: tmpRoot, apiKey: "same-key" },
		).result();
		expect(resB.stopReason).toBe("toolUse");
		const callsB = resB.content.filter(part => part.type === "toolCall");
		expect(callsB).toHaveLength(1);
		expect(callsB[0]!.name).toBe("probe");
		expect(callsB[0]!.arguments).toEqual({ tag: "from-B" });
		expect(pool.idleCount).toBe(0);

		const eventsAfterB = await readEvents(logPath);
		const newsB = eventsAfterB.slice(eventsAfterA.length).filter(e => e.event === "session/new");
		expect(newsB).toHaveLength(1);
		expect(newsB[0]!.pid).not.toBe(pidA);
		expect(eventsAfterB.filter(e => e.event === "late_tool_fired")).toHaveLength(0);
	});
});
