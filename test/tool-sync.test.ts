import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Message,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai";
import { createAcpStreamSimple } from "../src/provider/stream";
import type { AcpSessionHost } from "../src/session/host";
import { type AcpServerConfig, defaultCalculateCost, type HostBindings } from "../src/types";
import { makeModel, TestEventStream } from "./stream-helpers";

const MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/mock-acp-server.ts", import.meta.url));

const READ_TOOL: Tool = {
	name: "read",
	description: "Read file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const GREP_TOOL: Tool = {
	name: "grep",
	description: "Grep text",
	parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
};

const EDIT_TOOL: Tool = {
	name: "edit",
	description: "Edit file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

interface MockEvent {
	pid: number;
	event: string;
	sessionId?: string;
	name?: string;
	isError?: boolean;
	count?: number;
	names?: string[];
	subscribed?: boolean;
	status?: number;
}

interface ProbeSummary {
	sessionId: string;
	subscribed: boolean;
	sseStatus?: number;
	listChangedCount: number;
	listCount: number;
	toolNames: string[];
	deniedCall?: { isError: boolean; text: string };
	executedCall?: { isError: boolean; text: string };
	prevSessionId?: string;
	sessionChanged?: boolean;
	urlChanged?: boolean;
	headersChanged?: boolean;
	probes?: {
		stalePostToOld: { ok: boolean; status?: number; error?: string };
		staleGetToOld: { ok: boolean; status?: number; error?: string };
		oldHeadersPostToNew: { ok: boolean; status?: number; error?: string };
		oldHeadersGetToNew: { ok: boolean; status?: number; error?: string };
		newHeadersPostToOld: { ok: boolean; status?: number; error?: string };
		newPostToNew: { ok: boolean; status?: number; error?: string };
	};
}

let tmpRoot = "";
const hostsToDispose: AcpSessionHost[] = [];

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-tool-sync-test-"));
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

async function collectMessage(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const _ of stream) {
		// drain stream to completion
	}
	return stream.result();
}

function parseSummary(message: AssistantMessage): ProbeSummary {
	const block = message.content.find(part => part.type === "text");
	if (!block || block.type !== "text") {
		throw new Error(`Expected JSON text summary, got stopReason=${message.stopReason} error=${message.errorMessage ?? ""}`);
	}
	return JSON.parse(block.text) as ProbeSummary;
}

async function readEvents(logPath: string): Promise<MockEvent[]> {
	const raw = await fs.readFile(logPath, "utf8");
	return raw
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean)
		.map(line => JSON.parse(line) as MockEvent);
}

describe("ACP warm HTTP tool sync and endpoint/token rotation", () => {
	test("syncs add, remove, and restore in-session via authenticated GET + tools/list_changed without extra prompts or notifications", async () => {
		const logPath = path.join(tmpRoot, "warm-sync-events.jsonl");
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: {
				BUN_BE_BUN: "1",
				MOCK_TRANSPORT: "http",
				MOCK_SSE: "1",
				MOCK_EVENT_LOG: logPath,
			},
			mcpTransport: "http",
			liveToolUpdates: true,
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-sync",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-sync", "mock-fast");
		const systemPrompt = ["Same instructions across ordinary turns."];
		const opts = { sessionId: "s-warm-sync", cwd: tmpRoot, providerSessionState: stateMap };
		const messages: Message[] = [];

		// Turn 1: initial nonempty tool list [read, grep]
		messages.push({ role: "user", content: "TOOL_SYNC_PROBE:init", timestamp: 1 });
		const t1Msg = await collectMessage(streamSimple(model, { systemPrompt, messages, tools: [READ_TOOL, GREP_TOOL] }, opts));
		expect(t1Msg.stopReason).toBe("stop");
		const t1 = parseSummary(t1Msg);
		expect(t1.subscribed).toBe(true);
		expect(t1.sseStatus).toBe(200);
		expect(t1.listChangedCount).toBe(0);
		expect(t1.listCount).toBe(1);
		expect(t1.toolNames).toEqual(["read", "grep"]);
		const acpSessionId = t1.sessionId;
		messages.push(t1Msg);

		// Turn 2: add edit -> same ACP session, fresh tools/list via tools/list_changed
		messages.push({ role: "user", content: "TOOL_SYNC_PROBE:wait_changed:1", timestamp: 2 });
		const t2Msg = await collectMessage(
			streamSimple(model, { systemPrompt, messages, tools: [READ_TOOL, GREP_TOOL, EDIT_TOOL] }, opts),
		);
		expect(t2Msg.stopReason).toBe("stop");
		const t2 = parseSummary(t2Msg);
		expect(t2.sessionId).toBe(acpSessionId);
		expect(t2.subscribed).toBe(true);
		expect(t2.listChangedCount).toBe(1);
		expect(t2.listCount).toBe(2);
		expect(t2.toolNames).toEqual(["read", "grep", "edit"]);
		messages.push(t2Msg);

		// Turn 3: unchanged schema (fresh object clones) -> no notification, no refresh
		messages.push({ role: "user", content: "TOOL_SYNC_PROBE:unchanged:1", timestamp: 3 });
		const t3Msg = await collectMessage(
			streamSimple(
				model,
				{ systemPrompt, messages, tools: [structuredClone(READ_TOOL), structuredClone(GREP_TOOL), structuredClone(EDIT_TOOL)] },
				opts,
			),
		);
		expect(t3Msg.stopReason).toBe("stop");
		const t3 = parseSummary(t3Msg);
		expect(t3.sessionId).toBe(acpSessionId);
		expect(t3.listChangedCount).toBe(1);
		expect(t3.listCount).toBe(2);
		expect(t3.toolNames).toEqual(["read", "grep", "edit"]);
		messages.push(t3Msg);

		// Turn 4: remove edit -> same ACP session, fresh list omits edit, calling edit is denied without execution
		messages.push({ role: "user", content: "TOOL_SYNC_PROBE:deny:2:edit", timestamp: 4 });
		const t4Msg = await collectMessage(
			streamSimple(model, { systemPrompt, messages, tools: [READ_TOOL, GREP_TOOL] }, opts),
		);
		expect(t4Msg.stopReason).toBe("stop");
		expect(t4Msg.content.filter(part => part.type === "toolCall")).toHaveLength(0);
		const t4 = parseSummary(t4Msg);
		expect(t4.sessionId).toBe(acpSessionId);
		expect(t4.listChangedCount).toBe(2);
		expect(t4.listCount).toBe(3);
		expect(t4.toolNames).toEqual(["read", "grep"]);
		expect(t4.deniedCall?.isError).toBe(true);
		expect(t4.deniedCall?.text).toContain("not available");
		messages.push(t4Msg);

		// Turn 5: restore edit -> same ACP session, fresh list includes edit, executes exactly once
		messages.push({ role: "user", content: "TOOL_SYNC_PROBE:call:3:edit", timestamp: 5 });
		const t5Step1 = await collectMessage(
			streamSimple(model, { systemPrompt, messages, tools: [READ_TOOL, GREP_TOOL, EDIT_TOOL] }, opts),
		);
		expect(t5Step1.stopReason).toBe("toolUse");
		const restoredCalls = t5Step1.content.filter(part => part.type === "toolCall");
		expect(restoredCalls).toHaveLength(1);
		expect(restoredCalls[0]!.name).toBe("edit");
		expect(restoredCalls[0]!.arguments).toEqual({ path: "restored.txt" });

		messages.push(t5Step1, {
			role: "toolResult",
			toolCallId: restoredCalls[0]!.id,
			toolName: "edit",
			content: [{ type: "text", text: "RESTORED_OK" }],
			isError: false,
			timestamp: 6,
		});
		const t5Step2 = await collectMessage(
			streamSimple(model, { systemPrompt, messages, tools: [READ_TOOL, GREP_TOOL, EDIT_TOOL] }, opts),
		);
		expect(t5Step2.stopReason).toBe("stop");
		expect(t5Step2.content.filter(part => part.type === "toolCall")).toHaveLength(0);
		const t5 = parseSummary(t5Step2);
		expect(t5.sessionId).toBe(acpSessionId);
		expect(t5.listChangedCount).toBe(3);
		expect(t5.listCount).toBe(4);
		expect(t5.toolNames).toEqual(["read", "grep", "edit"]);
		expect(t5.executedCall).toEqual({ isError: false, text: "RESTORED_OK" });

		const events = await readEvents(logPath);
		expect(events.filter(e => e.event === "initialize")).toHaveLength(1);
		expect(events.filter(e => e.event === "session/new")).toHaveLength(1);
		expect(events.filter(e => e.event === "session/load")).toHaveLength(0);
		expect(events.filter(e => e.event === "session/close")).toHaveLength(0);
		expect(events.filter(e => e.event === "session/prompt")).toHaveLength(5);
		expect(events.filter(e => e.event === "mcp/sse_open")).toHaveLength(1);
		expect(events.filter(e => e.event === "mcp/tools_list_changed")).toHaveLength(3);
		expect(events.filter(e => e.event === "mcp/tools_list")).toHaveLength(4);
		const editCalls = events.filter(e => e.event === "mcp/tools_call" && e.name === "edit");
		expect(editCalls).toHaveLength(2);
		expect(editCalls[0]!.isError).toBe(true);
		expect(editCalls[1]!.isError).toBe(false);
	});

	test("rotates HTTP MCP endpoint and token on independent replay with policy change and rejects stale requests", async () => {
		const logPath = path.join(tmpRoot, "rotate-events.jsonl");
		const stalePath = path.join(tmpRoot, "stale-mcp.json");
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: {
				BUN_BE_BUN: "1",
				MOCK_TRANSPORT: "http",
				MOCK_SSE: "1",
				MOCK_EVENT_LOG: logPath,
				MOCK_STALE_CHECK_PATH: stalePath,
			},
			mcpTransport: "http",
			liveToolUpdates: true,
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-rotate",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-rotate", "mock-fast");
		const opts = { sessionId: "s-rotate", cwd: tmpRoot, providerSessionState: stateMap };

		// Session 1: Policy A with [read, edit]
		const t1Msg = await collectMessage(
			streamSimple(
				model,
				{
					systemPrompt: ["Policy A: read and edit allowed."],
					messages: [{ role: "user", content: "TOOL_SYNC_PROBE:replay_save", timestamp: 1 }],
					tools: [READ_TOOL, EDIT_TOOL],
				},
				opts,
			),
		);
		expect(t1Msg.stopReason).toBe("stop");
		const t1 = parseSummary(t1Msg);
		expect(t1.subscribed).toBe(true);
		expect(t1.sseStatus).toBe(200);
		expect(t1.toolNames).toEqual(["read", "edit"]);

		// Independent replay with Policy B (changed instructions + narrower tool set)
		const t2Msg = await collectMessage(
			streamSimple(
				model,
				{
					systemPrompt: ["Policy B: read-only."],
					messages: [{ role: "user", content: "TOOL_SYNC_PROBE:replay_check", timestamp: 2 }],
					tools: [READ_TOOL],
				},
				opts,
			),
		);
		expect(t2Msg.stopReason).toBe("stop");
		expect(t2Msg.content.filter(part => part.type === "toolCall")).toHaveLength(0);
		const t2TextBlock = t2Msg.content.find(part => part.type === "text");
		expect(t2TextBlock && t2TextBlock.type === "text" ? t2TextBlock.text : "").not.toContain("Bearer ");

		const t2 = parseSummary(t2Msg);
		expect(t2.sessionChanged).toBe(true);
		expect(t2.sessionId).not.toBe(t1.sessionId);
		expect(t2.urlChanged).toBe(true);
		expect(t2.headersChanged).toBe(true);
		expect(t2.subscribed).toBe(true);
		expect(t2.sseStatus).toBe(200);
		expect(t2.toolNames).toEqual(["read"]);
		expect(t2.deniedCall?.isError).toBe(true);
		expect(t2.deniedCall?.text).toContain("not available");

		expect(t2.probes?.stalePostToOld.ok).toBe(false);
		expect(t2.probes?.staleGetToOld.ok).toBe(false);
		expect(t2.probes?.oldHeadersPostToNew).toMatchObject({ ok: false, status: 401 });
		expect(t2.probes?.oldHeadersGetToNew).toMatchObject({ ok: false, status: 401 });
		expect(t2.probes?.newHeadersPostToOld.ok).toBe(false);
		expect(t2.probes?.newPostToNew).toEqual({ ok: true, status: 200 });

		const rawLog = await fs.readFile(logPath, "utf8");
		expect(rawLog).not.toContain("Bearer ");
		const events = await readEvents(logPath);
		expect(events.filter(e => e.event === "session/new")).toHaveLength(2);
		expect(events.filter(e => e.event === "session/prompt")).toHaveLength(2);
		expect(events.filter(e => e.event === "mcp/tools_call" && e.name === "edit")).toHaveLength(1);
	});
});
