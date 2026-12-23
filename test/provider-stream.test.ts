import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Message,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai";
import { createAcpStreamSimple } from "../src/provider/stream";
import { AcpSessionHost } from "../src/session/host";
import { digestMessage, planTurn, type SessionLedger } from "../src/session/reconcile";
import { type AcpServerConfig, defaultCalculateCost, type HostBindings } from "../src/types";
import { makeModel, TestEventStream } from "./stream-helpers";

const MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/mock-acp-server.ts", import.meta.url));

const SAMPLE_TOOLS: Tool[] = [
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
	{
		name: "slow_tool",
		description: "Slow tool",
		parameters: { type: "object", properties: { ms: { type: "number" } } },
	},
];

let tmpRoot = "";
const hostsToDispose: AcpSessionHost[] = [];

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-stream-test-"));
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

async function collectStream(stream: AssistantMessageEventStream): Promise<{
	events: AssistantMessageEvent[];
	message: AssistantMessage;
}> {
	const events: AssistantMessageEvent[] = [];
	for await (const ev of stream) {
		events.push(ev);
	}
	return { events, message: await stream.result() };
}

describe("ACP provider streamSimple end-to-end", () => {
	test("streams thinking + text + usage + cost and applies model & reasoning effort", async () => {
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1" },
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const { events, message } = await collectStream(
			streamSimple(
				makeModel("mock", "mock-pro"),
				{
					systemPrompt: ["Be concise."],
					messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 1 }],
					tools: SAMPLE_TOOLS,
				},
				{
					sessionId: "s-single",
					cwd: tmpRoot,
					providerSessionState: stateMap,
					reasoning: "high",
				},
			),
		);

		expect(events[0]?.type).toBe("start");
		expect(events.some(e => e.type === "thinking_start")).toBe(true);
		expect(events.some(e => e.type === "thinking_end")).toBe(true);
		expect(events.some(e => e.type === "text_start")).toBe(true);
		expect(events.some(e => e.type === "text_end")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");

		expect(message.stopReason).toBe("stop");
		expect(message.content[0]).toEqual({ type: "thinking", thinking: "Let me think..." });
		expect(message.content[1]).toEqual({ type: "text", text: "hello model=mock-pro effort=high" });
		expect(message.usage.input).toBe(120);
		expect(message.usage.output).toBe(30);
		expect(message.usage.cacheRead).toBe(10);
		expect(message.usage.cost.total).toBeGreaterThan(0);
	});

	for (const scenario of ["cache retention disabled", "no provider session state", "process-cached TCP tools", "text-only ACP"] as const) {
		test(`submits a plan and exposes the host's execution tools with ${scenario}`, async () => {
			const tcp = scenario === "process-cached TCP tools";
			const supportsImage = scenario !== "text-only ACP";
			const streamSimple = createAcpStreamSimple({
				serverId: "mock",
				config: {
					command: process.execPath,
					args: ["run", MOCK_SERVER_PATH, ...(tcp ? ["--mcp-port", "{mcpPort}"] : [])],
					env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: tcp ? "tcp" : "http", MOCK_SUPPORTS_IMAGE: supportsImage ? "1" : "0" },
					mcpTransport: tcp ? "tcp" : "http",
				},
				hostBindings: makeBindings(),
				onHostCreated: host => hostsToDispose.push(host),
			});
			const model = makeModel("mock");
			const options = scenario === "no provider session state"
				? { cwd: tmpRoot }
				: {
					cwd: tmpRoot,
					sessionId: "plan",
					providerSessionState: new Map<string, ProviderSessionState>(),
					cacheRetention: tcp ? undefined : "none" as const,
				};
			const bash: Tool = {
				name: "bash",
				description: "Run an OMP tool command",
				parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			};
			const edit: Tool = { name: "edit", description: "Edit a file", parameters: { type: "object" } };
			const messages: Message[] = [];
			if (tcp) {
				messages.push({ role: "user", content: "PLAN_PROBE: warm", timestamp: 0 });
				messages.push(await streamSimple(model, { messages, tools: [edit] }, options).result());
			}
			messages.push(
				{ role: "developer", content: "PLAN_PROBE: submit your plan by calling bash with `propose acp-parity`.", timestamp: 1 },
				{
					role: "user",
					content: [
						{ type: "text", text: "Caption A" },
						{ type: "image", data: "aGlzdG9yeQ==", mimeType: "image/png" },
						{ type: "text", text: "Caption B" },
						{ type: "image", data: "c2Vjb25k", mimeType: "image/png" },
					],
					timestamp: 2,
				},
			);

			const plan = await streamSimple(model, { messages, tools: [bash] }, options).result();
			expect(plan.stopReason).toBe("toolUse");
			const proposal = plan.content.find(part => part.type === "toolCall");
			expect(proposal?.name).toBe("bash");
			expect(proposal?.arguments).toEqual({ command: "propose acp-parity" });
			if (!proposal) throw new Error("Missing host plan proposal");

			// Only the host approves the plan and supplies the next turn's expanded tool list.
			messages.push(plan, {
				role: "toolResult",
				toolCallId: proposal.id,
				toolName: proposal.name,
				content: [
					{ type: "text", text: `${"long result\n".repeat(450)}Result caption` },
					{ type: "image", data: "cmVzdWx0", mimeType: "image/png" },
					{ type: "text", text: "PLAN_PROBE: approved" },
				],
				isError: false,
				timestamp: 3,
			});
			const execution = await streamSimple(model, { messages, tools: [bash, edit] }, options).result();
			expect(execution.stopReason).toBe("stop");
			expect(execution.content).toEqual([{ type: "text", text: "Execution tools available" }]);
		});
	}

	for (const transport of ["stdio", "http", "tcp"] as const) {
		test(`executes parallel tool batching, mid-turn steering, and usage delta splitting over ${transport}`, async () => {
			const cfg: AcpServerConfig =
				transport === "tcp"
					? {
						command: process.execPath,
						args: ["run", MOCK_SERVER_PATH, "--mcp-port", "{mcpPort}"],
						env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "tcp" },
						mcpTransport: "tcp",
					}
					: {
						command: process.execPath,
						args: ["run", MOCK_SERVER_PATH],
						env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: transport },
						mcpTransport: transport,
					};

			const stateMap = new Map<string, ProviderSessionState>();
			const streamSimple = createAcpStreamSimple({
				serverId: `mock-${transport}`,
				config: cfg,
				hostBindings: makeBindings(),
				onHostCreated: host => hostsToDispose.push(host),
			});

			const model = makeModel(`mock-${transport}`, "mock-fast");
			const messages: Message[] = [{ role: "user", content: "PARALLEL_TOOLS", timestamp: 1 }];

			// Step 1: parks at parallel tool batch
			const step1 = await collectStream(
				streamSimple(
					model,
					{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
					{ sessionId: `sess-${transport}`, cwd: tmpRoot, providerSessionState: stateMap },
				),
			);

			expect(step1.message.stopReason).toBe("toolUse");
			const toolCalls = step1.message.content.filter(b => b.type === "toolCall");
			expect(toolCalls).toHaveLength(2);
			expect(toolCalls.map(c => c.name).sort()).toEqual(["grep", "read"]);
			// Interim usage reported on Step 1
			expect(step1.message.usage.input).toBe(100);
			expect(step1.message.usage.output).toBe(20);
			expect(step1.message.usage.contextTokens).toBe(500);

			// Step 2: provide both tool results plus a mid-turn user steering message
			const readCall = toolCalls.find(c => c.name === "read")!;
			const grepCall = toolCalls.find(c => c.name === "grep")!;
			messages.push(step1.message);
			messages.push({
				role: "toolResult",
				toolCallId: readCall.id,
				toolName: "read",
				content: [{ type: "text", text: "ALPHA_BODY" }],
				isError: false,
				timestamp: 2,
			});
			messages.push({
				role: "toolResult",
				toolCallId: grepCall.id,
				toolName: "grep",
				content: [{ type: "text", text: "BETA_MATCH" }],
				isError: false,
				timestamp: 3,
			});
			messages.push({
				role: "user",
				content: "Focus on summary only",
				steering: true,
				timestamp: 4,
			});

			const step2 = await collectStream(
				streamSimple(
					model,
					{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
					{ sessionId: `sess-${transport}`, cwd: tmpRoot, providerSessionState: stateMap },
				),
			);

			expect(step2.message.stopReason).toBe("stop");
			const textBlock = step2.message.content.find(b => b.type === "text");
			expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain("ALPHA_BODY");
			expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain("BETA_MATCH");
			expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain(
				"<host_context_update>\nFocus on summary only\n</host_context_update>",
			);
			// Usage delta split: 180 - 100 = 80 input, 55 - 20 = 35 output (no double-counting!)
			expect(step2.message.usage.input).toBe(80);
			expect(step2.message.usage.output).toBe(35);
		});
	}

	test("delivers supported steering images to live HTTP MCP with ordered distinct parts and no duplicate late execution", async () => {
		const logPath = path.join(tmpRoot, "steer-image-events.jsonl");
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: {
				BUN_BE_BUN: "1",
				MOCK_TRANSPORT: "http",
				MOCK_SUPPORTS_IMAGE: "1",
				MOCK_EVENT_LOG: logPath,
			},
			mcpTransport: "http",
			holdLimitMs: 5_000,
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-steer-img",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-steer-img", "mock-fast");
		const messages: Message[] = [{ role: "user", content: "STEER_IMAGE_PROBE", timestamp: 1 }];

		const step1 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-steer-img", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step1.message.stopReason).toBe("toolUse");
		const calls = step1.message.content.filter(b => b.type === "toolCall");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.name).toBe("read");
		expect(calls[0]!.arguments).toEqual({ path: "alpha.txt" });

		messages.push(
			step1.message,
			{
				role: "toolResult",
				toolCallId: calls[0]!.id,
				toolName: "read",
				content: [
					{ type: "text", text: "RESULT_BODY" },
					{ type: "image", data: "cmVzdWx0", mimeType: "image/png" },
				],
				isError: false,
				timestamp: 2,
			},
			{
				role: "user",
				content: [
					{ type: "text", text: "STEER_BEFORE" },
					{ type: "image", data: "c3RlZXItMQ==", mimeType: "image/png" },
					{ type: "text", text: "STEER_MIDDLE" },
					{ type: "image", data: "c3RlZXItMg==", mimeType: "image/jpeg" },
					{ type: "text", text: "STEER_AFTER" },
				],
				steering: true,
				timestamp: 3,
			},
		);

		const step2 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-steer-img", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step2.message.stopReason).toBe("stop");
		expect(step2.message.content.filter(b => b.type === "toolCall")).toHaveLength(0);

		const rawText = step2.message.content.find(b => b.type === "text");
		const parts = JSON.parse(rawText && rawText.type === "text" ? rawText.text : "[]") as Array<{
			type: string;
			text?: string;
			data?: string;
			mimeType?: string;
		}>;

		const imageParts = parts.filter(part => part.type === "image");
		expect(imageParts).toEqual([
			{ type: "image", mimeType: "image/png", data: "cmVzdWx0" },
			{ type: "image", mimeType: "image/png", data: "c3RlZXItMQ==" },
			{ type: "image", mimeType: "image/jpeg", data: "c3RlZXItMg==" },
		]);
		expect(new Set(imageParts.map(part => `${part.mimeType}:${part.data}`)).size).toBe(3);

		const tokens = parts.flatMap(part =>
			part.type === "image"
				? [`img:${part.mimeType}:${part.data}`]
				: (part.text?.match(/RESULT_BODY|STEER_BEFORE|STEER_MIDDLE|STEER_AFTER|\[Image attachment\]/g) ?? []),
		);
		expect(tokens).toEqual([
			"RESULT_BODY",
			"img:image/png:cmVzdWx0",
			"STEER_BEFORE",
			"img:image/png:c3RlZXItMQ==",
			"STEER_MIDDLE",
			"img:image/jpeg:c3RlZXItMg==",
			"STEER_AFTER",
		]);

		const textJoined = parts
			.filter(part => part.type === "text")
			.map(part => part.text ?? "")
			.join("\n");
		expect(textJoined).not.toContain("[Image attachment]");
		expect(textJoined).toContain("<host_context_update>");
		expect(textJoined).toContain("</host_context_update>");

		messages.push(step2.message, { role: "user", content: "SINGLE_TURN", timestamp: 4 });
		const step3 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-steer-img", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step3.message.stopReason).toBe("stop");
		expect(step3.message.content.filter(b => b.type === "toolCall")).toHaveLength(0);
		const step3Text = step3.message.content.find(b => b.type === "text");
		expect(step3Text && step3Text.type === "text" ? step3Text.text : "").toContain("hello model=mock-fast");

		const rawEvents = await fs.readFile(logPath, "utf8");
		const events = rawEvents
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean)
			.map(line => JSON.parse(line) as { event: string; name?: string });
		expect(events.filter(e => e.event === "session/new")).toHaveLength(1);
		expect(events.filter(e => e.event === "session/prompt")).toHaveLength(2);
		expect(events.filter(e => e.event === "mcp/tools_call")).toHaveLength(1);
		expect(events.filter(e => e.event === "late_tool_fired")).toHaveLength(0);
	});

	test("denies native ACP tool permission requests", async () => {
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1" },
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-perm",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const res = await collectStream(
			streamSimple(
				makeModel("mock-perm"),
				{ messages: [{ role: "user", content: "NATIVE_TOOL_TRY", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-perm", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);

		const textBlock = res.message.content.find(b => b.type === "text");
		expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toBe("native_perm=deny_native");
	});

	test("resumes via session/load after idle process stop and replays history after compaction", async () => {
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1", MOCK_SUPPORTS_LOAD: "1" },
			idleTimeoutMs: 40,
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const createdHosts: AcpSessionHost[] = [];
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-idle",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => {
				createdHosts.push(host);
				hostsToDispose.push(host);
			},
		});

		const model = makeModel("mock-idle", "mock-fast");
		const messages: Message[] = [{ role: "user", content: "SINGLE_TURN", timestamp: 1 }];
		const t1 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-idle", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		messages.push(t1.message);

		// Wait for real idleTimeoutMs timer to reap the idle subprocess while preserving ledger
		await new Promise<void>(resolve => {
			setTimeout(resolve, 120);
		});
		expect(createdHosts[0]!.hasLiveProcess).toBe(false);
		expect(createdHosts[0]!.ledger?.acpSessionId).toBe("mock-sess-1");

		// Turn 2 should spawn a fresh process and invoke session/load("mock-sess-1")
		messages.push({ role: "user", content: "CHECK_LOADED", timestamp: 2 });
		const t2 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-idle", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		const t2Text = t2.message.content.find(b => b.type === "text");
		expect(t2Text && t2Text.type === "text" ? t2Text.text : "").toContain("loadedFrom=mock-sess-1");

		// Turn 3 simulates compaction rewriting history -> triggers fresh_replay with <conversation_history>
		const compactedMessages: Message[] = [
			{ role: "user", content: "Summary of earlier work", timestamp: 10 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_RAW_THOUGHT" },
					{ type: "text", text: "Understood summary." },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude",
				usage: t1.message.usage,
				stopReason: "stop",
				timestamp: 11,
			},
			{ role: "user", content: "Next step please", timestamp: 12 },
		];
		const t3 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages: compactedMessages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-idle", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		const t3Text = t3.message.content.find(b => b.type === "text");
		const rendered = t3Text && t3Text.type === "text" ? t3Text.text : "";
		expect(rendered).toContain("<conversation_history>");
		expect(rendered).toContain("Understood summary.");
		expect(rendered).not.toContain("SECRET_RAW_THOUGHT");
		expect(rendered).toContain("Next step please");
	});

	test("recovers cleanly via <late_tool_result> when tool execution exceeds holdLimitMs", async () => {
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "http" },
			mcpTransport: "http",
			holdLimitMs: 60,
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-hold",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-hold");
		const messages: Message[] = [{ role: "user", content: "HOLD_TIMEOUT", timestamp: 1 }];
		const step1 = await collectStream(
			streamSimple(
				model,
				{ messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-hold", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);

		expect(step1.message.stopReason).toBe("toolUse");
		const call = step1.message.content.find(b => b.type === "toolCall")!;
		expect(call.name).toBe("slow_tool");

		// Exceed holdLimitMs (60ms) before returning the tool result (deliberate real timer integration test)
		await new Promise<void>(resolve => {
			setTimeout(resolve, 140);
		});

		messages.push(step1.message);
		messages.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "slow_tool",
			content: [{ type: "text", text: "SLOW_RESULT_VALUE" }],
			isError: false,
			timestamp: 2,
		});

		const step2 = await collectStream(
			streamSimple(
				model,
				{ messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-hold", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step2.message.stopReason).toBe("stop");
		const textBlock = step2.message.content.find(b => b.type === "text");
		expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain("LATE_RECEIVED:");
		expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain("SLOW_RESULT_VALUE");
	});
	for (const trigger of ["HOLD_TIMEOUT", "SETTLED_HOLD"] as const) {
		test(`reaps ${trigger} after holdLimitMs + idleTimeoutMs and replays late result once on new process`, async () => {
			const eventLogPath = path.join(tmpRoot, `${trigger.toLowerCase()}-events.jsonl`);
			const readEvents = async () =>
				(await fs.readFile(eventLogPath, "utf8"))
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as { pid: number; event: string });
			const cfg: AcpServerConfig = {
				command: process.execPath,
				args: ["run", MOCK_SERVER_PATH],
				env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "http", MOCK_EVENT_LOG: eventLogPath },
				mcpTransport: "http",
				holdLimitMs: 80,
				idleTimeoutMs: 40,
			};
			const stateMap = new Map<string, ProviderSessionState>();
			const createdHosts: AcpSessionHost[] = [];
			const streamSimple = createAcpStreamSimple({
				serverId: `mock-reap-${trigger.toLowerCase()}`,
				config: cfg,
				hostBindings: makeBindings(),
				onHostCreated: host => {
					createdHosts.push(host);
					hostsToDispose.push(host);
				},
			});
			const model = makeModel(`mock-reap-${trigger.toLowerCase()}`);
			const sessionId = `s-reap-${trigger.toLowerCase()}`;
			const messages: Message[] = [{ role: "user", content: trigger, timestamp: 1 }];
			const step1 = await collectStream(
				streamSimple(model, { messages, tools: SAMPLE_TOOLS }, { sessionId, cwd: tmpRoot, providerSessionState: stateMap }),
			);
			expect(step1.message.stopReason).toBe("toolUse");
			const call = step1.message.content.find(b => b.type === "toolCall")!;
			expect(call.name).toBe("slow_tool");
			const beforeExpiry = await readEvents();
			const step1Pid = beforeExpiry.find(ev => ev.event === "session/new")?.pid;
			expect(step1Pid).toBeDefined();
			expect(beforeExpiry.filter(ev => ev.event === "session/prompt")).toHaveLength(1);

			// Wait for abandoned fixture process to exit after holdLimitMs (80ms) + idleTimeoutMs (40ms)
			const exitDeadline = Date.now() + 2_000;
			let beforeReplay = await readEvents();
			while (
				!beforeReplay.some(ev => ev.event === "exit" && ev.pid === step1Pid) &&
				Date.now() < exitDeadline
			) {
				const wait = Promise.withResolvers<void>();
				setTimeout(wait.resolve, 20);
				await wait.promise;
				beforeReplay = await readEvents();
			}
			expect(createdHosts[0]!.hasLiveProcess).toBe(false);
			expect(beforeReplay.some(ev => ev.event === "exit" && ev.pid === step1Pid)).toBe(true);
			expect(beforeReplay.filter(ev => ev.event === "session/prompt")).toHaveLength(1);
			const marker = `LATE_AFTER_IDLE_${trigger}`;
			messages.push(step1.message, {
				role: "toolResult",
				toolCallId: call.id,
				toolName: "slow_tool",
				content: [{ type: "text", text: marker }],
				isError: false,
				timestamp: 2,
			});
			const step2 = await collectStream(
				streamSimple(model, { messages, tools: SAMPLE_TOOLS }, { sessionId, cwd: tmpRoot, providerSessionState: stateMap }),
			);
			expect(step2.message.stopReason).toBe("stop");
			expect(step2.message.content.filter(b => b.type === "toolCall")).toHaveLength(0);
			const textBlock = step2.message.content.find(b => b.type === "text");
			const out = textBlock && textBlock.type === "text" ? textBlock.text : "";
			expect(out).toContain("LATE_RECEIVED:");
			expect(out.split(marker).length - 1).toBe(1);
			const afterReplay = await readEvents();
			expect(afterReplay.filter(ev => ev.event === "session/prompt")).toHaveLength(2);
			const exitIdx = afterReplay.findIndex(ev => ev.event === "exit" && ev.pid === step1Pid);
			const newProcessIdx = afterReplay.findIndex(ev => ev.event === "session/new" && ev.pid !== step1Pid);
			expect(exitIdx).toBeGreaterThanOrEqual(0);
			expect(newProcessIdx).toBeGreaterThan(exitIdx);
		});
	}
	const makeYieldHarness = (serverId: string, overrides?: Partial<AcpServerConfig>) => {
		const terminalReason = Symbol.for("pi-agent-core.terminal-tool-result");
		const cfg: AcpServerConfig = {
			command: process.execPath, args: ["run", MOCK_SERVER_PATH], mcpTransport: "http",
			env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "http" }, holdLimitMs: 5_000, idleTimeoutMs: 5_000,
			...overrides,
		};
		const tools: Tool[] = [
			...SAMPLE_TOOLS,
			{ name: "yield", description: "Yield control", parameters: { type: "object", properties: { data: { type: "object" } } } },
		];
		const stateMap = new Map<string, ProviderSessionState>();
		const createdHosts: AcpSessionHost[] = [];
		const streamSimple = createAcpStreamSimple({
			serverId, config: cfg, hostBindings: makeBindings(),
			onHostCreated: host => { createdHosts.push(host); hostsToDispose.push(host); },
		});
		const model = makeModel(serverId);
		const textOf = (msg: AssistantMessage) => msg.content.map(b => (b.type === "text" ? b.text : "")).join("");
		return { terminalReason, tools, stateMap, createdHosts, streamSimple, model, textOf };
	};

	test("keeps parked yield worker alive until current controller receives terminal abort", async () => {
		const { terminalReason, tools, stateMap, createdHosts, streamSimple, model, textOf } = makeYieldHarness("mock-yield-terminal");
		const opts = (signal: AbortSignal) => ({ sessionId: "s-yield-terminal", cwd: tmpRoot, providerSessionState: stateMap, signal });
		const oldController = new AbortController();
		const messages: Message[] = [{ role: "user", content: "YIELD_PROBE", timestamp: 1 }];
		const step1 = await collectStream(streamSimple(model, { messages, tools }, opts(oldController.signal)));
		expect(step1.message.stopReason).toBe("toolUse");
		const call1 = step1.message.content.find(b => b.type === "toolCall")!;
		expect(call1.name).toBe("yield");
		expect(createdHosts[0]!.hasLiveProcess).toBe(true);

		// Rejected/non-terminal parked yield must deliver rejection via MCP and continue on the same live worker
		messages.push(step1.message, {
			role: "toolResult", toolCallId: call1.id, toolName: "yield",
			content: [{ type: "text", text: "YIELD_REJECTED_BY_OMP" }], isError: true, timestamp: 2,
		});
		const step2 = await collectStream(streamSimple(model, { messages, tools }, opts(oldController.signal)));
		expect(step2.message.stopReason).toBe("stop");
		expect(textOf(step2.message)).toContain("YIELD_REJECTED_BY_OMP");
		expect(createdHosts).toHaveLength(1);
		expect(createdHosts[0]!.isDisposed).toBe(false);
		expect(createdHosts[0]!.hasLiveProcess).toBe(true);
		const currentController = new AbortController();
		messages.push(step2.message, { role: "user", content: "YIELD_PROBE", timestamp: 3 });
		const step3 = await collectStream(streamSimple(model, { messages, tools }, opts(currentController.signal)));
		expect(step3.message.stopReason).toBe("toolUse");
		expect(step3.message.content.find(b => b.type === "toolCall")?.name).toBe("yield");
		const worker = createdHosts.at(-1)!;
		oldController.abort(terminalReason);
		expect(worker.isDisposed).toBe(false);
		expect(worker.hasLiveProcess).toBe(true);

		currentController.abort(terminalReason);
		expect(worker.isDisposed).toBe(true);
		expect(worker.hasLiveProcess).toBe(false);
		await worker.dispose();
	});

	test("disposes detached yield worker immediately on terminal abort before idle expiry", async () => {
		const { terminalReason, tools, stateMap, createdHosts, streamSimple, model } = makeYieldHarness(
			"mock-yield-late-terminal",
			{ holdLimitMs: 40, idleTimeoutMs: 5_000 },
		);
		const currentController = new AbortController();
		const step1 = await collectStream(
			streamSimple(
				model,
				{ messages: [{ role: "user", content: "YIELD_PROBE", timestamp: 1 }], tools },
				{ sessionId: "s-yield-late-terminal", cwd: tmpRoot, providerSessionState: stateMap, signal: currentController.signal },
			),
		);
		expect(step1.message.stopReason).toBe("toolUse");
		expect(step1.message.content.find(b => b.type === "toolCall")?.name).toBe("yield");
		const worker = createdHosts[0]!;
		expect(worker.hasLiveProcess).toBe(true);

		// Wait past holdLimitMs (40ms) detach while staying well before idleTimeoutMs (5000ms)
		const wait = Promise.withResolvers<void>();
		setTimeout(wait.resolve, 250);
		await wait.promise;

		expect(worker.isDisposed).toBe(false);
		expect(worker.hasLiveProcess).toBe(true);

		currentController.abort(terminalReason);
		expect(worker.isDisposed).toBe(true);
		expect(worker.hasLiveProcess).toBe(false);
		await worker.dispose();
	});

	test("aborts cleanly on AbortSignal and retries session/new without _meta on -32602", async () => {
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1", MOCK_FAIL_META_32602: "1" },
			sessionMeta: { custom: { system: "{systemPrompt}" } },
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-abort",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-abort");

		// 1. Test -32602 _meta fallback prepends <system_instructions>
		const fallbackRes = await collectStream(
			streamSimple(
				model,
				{
					systemPrompt: ["FOLLOW_THIS_RULE"],
					messages: [{ role: "user", content: "PING_META", timestamp: 1 }],
					tools: SAMPLE_TOOLS,
				},
				{ sessionId: "s-meta", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		const metaText = fallbackRes.message.content.find(b => b.type === "text");
		const metaOut = metaText && metaText.type === "text" ? metaText.text : "";
		expect(metaOut).toContain("meta=no");
		expect(metaOut).toContain("<system_instructions>");
		expect(metaOut).toContain("FOLLOW_THIS_RULE");

		// 2. Test AbortSignal cancels an active slow prompt cleanly
		const controller = new AbortController();
		const stream = streamSimple(
			model,
			{ messages: [{ role: "user", content: "ABORT_SLOW", timestamp: 2 }], tools: SAMPLE_TOOLS },
			{
				sessionId: "s-abort",
				cwd: tmpRoot,
				providerSessionState: stateMap,
				signal: controller.signal,
			},
		);

		const abortEvents: AssistantMessageEvent[] = [];
		for await (const ev of stream) {
			abortEvents.push(ev);
			if (ev.type === "text_delta") {
				controller.abort();
			}
		}
		const abortedMsg = await stream.result();
		expect(abortedMsg.stopReason).toBe("aborted");
		expect(abortEvents.at(-1)?.type).toBe("error");
	});

	test("replays instead of deadlocking when a parallel tool batch returns partial, duplicate, or foreign results", async () => {
		// 1. Unit assertions on planTurn bijection rules
		const userMsg: Message = { role: "user", content: "hi", timestamp: 1 };
		const ledger: SessionLedger = {
			acpSessionId: "s-1",
			compatibilityKey: "k-1",
			digests: [digestMessage(userMsg)],
			supportsLoadSession: true,
		};
		const expected = new Set(["call_a", "call_b"]);
		const tr = (id: string): Message => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		});

		// Missing call_b (partial batch) -> fresh_replay
		expect(
			planTurn([userMsg, tr("call_a")], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Duplicate call_a -> fresh_replay
		expect(
			planTurn([userMsg, tr("call_a"), tr("call_a")], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Foreign call_x -> fresh_replay
		expect(
			planTurn([userMsg, tr("call_a"), tr("call_x")], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("fresh_replay");

		// Exact 1-to-1 match (order-independent) -> resolve_parked
		expect(
			planTurn([userMsg, tr("call_b"), tr("call_a")], ledger, {
				hasParkedCalls: true,
				hasLiveProcess: true,
				compatibilityMatches: true,
				expectedCallIds: expected,
			}).kind,
		).toBe("resolve_parked");

		// 2. End-to-end partial-batch recovery without deadlock against live mock ACP subprocess
		const cfg: AcpServerConfig = {
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "http" },
			mcpTransport: "http",
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock-partial",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});

		const model = makeModel("mock-partial", "mock-fast");
		const messages: Message[] = [{ role: "user", content: "PARALLEL_TOOLS", timestamp: 1 }];

		const step1 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-partial", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step1.message.stopReason).toBe("toolUse");
		const calls = step1.message.content.filter(b => b.type === "toolCall");
		expect(calls).toHaveLength(2);

		// Supply ONLY the first tool result (omit the second) — must fall back to fresh_replay instead of deadlocking!
		const onlyFirst = calls[0]!;
		messages.push(step1.message);
		messages.push({
			role: "toolResult",
			toolCallId: onlyFirst.id,
			toolName: onlyFirst.name,
			content: [{ type: "text", text: "PARTIAL_ONLY_DATA" }],
			isError: false,
			timestamp: 2,
		});
		messages.push({ role: "user", content: "Continue after partial result", timestamp: 3 });

		const step2 = await collectStream(
			streamSimple(
				model,
				{ systemPrompt: ["Sys"], messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-partial", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step2.message.stopReason).toBe("stop");
		const textBlock = step2.message.content.find(b => b.type === "text");
		const output = textBlock && textBlock.type === "text" ? textBlock.text : "";
		expect(output).toContain("<conversation_history>");
		expect(output).toContain("PARTIAL_ONLY_DATA");
		expect(output).toContain("Continue after partial result");
	});

	test("surfaces agent quota notices as retryable 429 errors without committing text", async () => {
		const cfg: AcpServerConfig = {
			name: "Mock Agent",
			command: process.execPath,
			args: ["run", MOCK_SERVER_PATH],
			env: { BUN_BE_BUN: "1" },
		};
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId: "mock",
			config: cfg,
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});
		const run = (prompt: string, sessionId: string) =>
			collectStream(
				streamSimple(
					makeModel("mock"),
					{ systemPrompt: ["Sys"], messages: [{ role: "user", content: prompt, timestamp: 1 }], tools: SAMPLE_TOOLS },
					{ sessionId, cwd: tmpRoot, providerSessionState: stateMap },
				),
			);

		for (const [prompt, sessionId] of [
			["QUOTA_FINAL", "s-quota-final"],
			["QUOTA_RETRY", "s-quota-retry"],
		] as const) {
			const { events, message } = await run(prompt, sessionId);
			expect(message.stopReason).toBe("error");
			expect(message.errorStatus).toBe(429);
			expect(message.errorMessage).toContain("RESOURCE_EXHAUSTED (code 429)");
			expect(message.errorMessage).not.toContain("rate limited:");
			const visible = message.content
				.map(b => (b.type === "text" ? b.text : ""))
				.join("")
				.trim();
			expect(visible).toBe("");
			expect(events.some(e => e.type === "text_delta" && e.delta.includes("RESOURCE_EXHAUSTED"))).toBe(false);
		}

		// A non-quota warning line is ordinary output.
		const prose = await run("WARNING_PROSE", "s-warning-prose");
		expect(prose.message.stopReason).toBe("stop");
		const proseText = prose.message.content.find(b => b.type === "text");
		expect(proseText && proseText.type === "text" ? proseText.text : "").toBe("Done.\n⚠ Note: file was large");
	});

	test("preserves rate-limit details and only spends the host retry budget when warranted", async () => {
		const exhaustedId = 0x1400; // AIError.Flag.Class | AIError.Flag.RetriesExhausted
		const hostBindings = { ...makeBindings(), retriesExhaustedErrorId: exhaustedId };
		const run = (prompt: string, serverRetriesRateLimits: boolean) => {
			const config = {
				command: process.execPath,
				args: ["run", MOCK_SERVER_PATH],
				env: { BUN_BE_BUN: "1" },
				serverRetriesRateLimits,
			};
			return createAcpStreamSimple({ serverId: "mock", config, hostBindings })(
				makeModel("mock"),
				{ messages: [{ role: "user", content: prompt, timestamp: 1 }] },
				{ cwd: tmpRoot },
			).result();
		};

		const quota = await run("HARD_QUOTA_NOTICE", false);
		expect(quota).toMatchObject({
			stopReason: "error", errorStatus: 429, errorId: exhaustedId, content: [],
		});
		expect(quota.errorClassificationMessage).toBeUndefined();
		expect(quota.errorMessage).toContain("Resets in 1h20m38s.");

		const rpc = await run("RATE_LIMIT_RPC", false);
		expect(rpc).toMatchObject({ stopReason: "error", errorStatus: 429 });
		expect(rpc.errorId).toBeUndefined();
		expect(rpc.errorMessage).toContain("retry in 3000ms");
		expect((await run("RATE_LIMIT_RPC", true)).errorId).toBe(exhaustedId);

		const generic = await run("TRANSIENT_429_NOTICE", false);
		expect(generic).toMatchObject({
			stopReason: "error",
			errorStatus: 429,
			errorClassificationMessage: "HTTP 429: Too many requests",
			content: [],
		});
		expect(generic.errorId).toBeUndefined();
		expect(generic.errorMessage).toContain("Resource has been exhausted (e.g. check quota).");
		expect((await run("TRANSIENT_429_NOTICE", true)).errorId).toBe(exhaustedId);
		expect((await run("QUOTA_FINAL", false)).errorClassificationMessage).toBe("HTTP 429: Too many requests");
		const partial = await run("TRANSIENT_429_NOTICE AFTER_OUTPUT", true);
		expect(partial).toMatchObject({
			stopReason: "error", errorStatus: 429, content: [{ type: "text", text: "Partial answer\n" }],
		});
	});

	function makeStallStream(serverId: string, extra: Partial<AcpServerConfig>) {
		const stateMap = new Map<string, ProviderSessionState>();
		const streamSimple = createAcpStreamSimple({
			serverId,
			config: {
				command: process.execPath,
				args: ["run", MOCK_SERVER_PATH],
				env: { BUN_BE_BUN: "1", ...(extra.mcpTransport === "http" ? { MOCK_TRANSPORT: "http" } : {}) },
				...extra,
			},
			hostBindings: makeBindings(),
			onHostCreated: host => hostsToDispose.push(host),
		});
		return { stateMap, streamSimple };
	}

	const textOf = (msg: AssistantMessage) => msg.content.map(b => (b.type === "text" ? b.text : "")).join("");

	test("times out when only unrelated or wrong-session updates arrive", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-noisy", { promptIdleTimeoutMs: 120 });
		const { events, message } = await collectStream(
			streamSimple(
				makeModel("mock-noisy"),
				{ messages: [{ role: "user", content: "NOISY_STALL", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-noisy", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(events.at(-1)?.type).toBe("error");
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("timed out");
		expect(message.errorStatus).not.toBe(429);
		expect(textOf(message)).toBe("");
	});

	test("reports partial output timeout as non-429 error", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-partial-timeout", { promptIdleTimeoutMs: 120 });
		const { events, message } = await collectStream(
			streamSimple(
				makeModel("mock-partial-timeout"),
				{ messages: [{ role: "user", content: "ABORT_SLOW", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-partial-timeout", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(events.at(-1)?.type).toBe("error");
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("timed out");
		expect(message.errorStatus).not.toBe(429);
		expect(textOf(message)).toBe("partial...");
	});

	test("completes when repeated meaningful progress exceeds total idle timeout", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-progress", { promptIdleTimeoutMs: 200 });
		const { message } = await collectStream(
			streamSimple(
				makeModel("mock-progress"),
				{ messages: [{ role: "user", content: "SLOW_PROGRESS", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-progress", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(message.stopReason).toBe("stop");
		expect(textOf(message)).toBe("p0 p1 p2 p3 p4");
	});

	test("preserves aborted stopReason when caller abort beats idle timeout", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-abort-timeout", { promptIdleTimeoutMs: 400 });
		const controller = new AbortController();
		const stream = streamSimple(
			makeModel("mock-abort-timeout"),
			{ messages: [{ role: "user", content: "ABORT_SLOW", timestamp: 1 }], tools: SAMPLE_TOOLS },
			{ sessionId: "s-abort-timeout", cwd: tmpRoot, providerSessionState: stateMap, signal: controller.signal },
		);
		const events: AssistantMessageEvent[] = [];
		for await (const ev of stream) {
			events.push(ev);
			if (ev.type === "text_delta") controller.abort();
		}
		const message = await stream.result();
		expect(events.at(-1)?.type).toBe("error");
		expect(message.stopReason).toBe("aborted");
		expect(message.errorMessage ?? "").not.toContain("timed out");
	});

	test("does not time out while a parked user tool call waits longer than promptIdleTimeoutMs", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-parked-safe", {
			mcpTransport: "http",
			holdLimitMs: 2000,
			promptIdleTimeoutMs: 100,
		});
		const model = makeModel("mock-parked-safe");
		const messages: Message[] = [{ role: "user", content: "HOLD_TIMEOUT", timestamp: 1 }];
		const step1 = await collectStream(
			streamSimple(
				model,
				{ messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-parked-safe", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step1.message.stopReason).toBe("toolUse");
		const call = step1.message.content.find(b => b.type === "toolCall")!;

		// Real delay required: live subprocess watchdog uses platform clock (must exceed 100ms, stay under 2000ms holdLimitMs).
		const wait = Promise.withResolvers<void>();
		setTimeout(wait.resolve, 250);
		await wait.promise;

		messages.push(step1.message, {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "PARKED_OK" }],
			isError: false,
			timestamp: 2,
		});
		const step2 = await collectStream(
			streamSimple(
				model,
				{ messages, tools: SAMPLE_TOOLS },
				{ sessionId: "s-parked-safe", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(step2.message.stopReason).toBe("stop");
		expect(step2.message.errorMessage).toBeUndefined();
		expect(step2.message.errorStatus).toBeUndefined();
		expect(textOf(step2.message)).toBe("");
	});

	test("uses promptWorkIdleTimeoutMs while a backend tool call is pending", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-backend-busy", {
			promptIdleTimeoutMs: 120,
			promptWorkIdleTimeoutMs: 1000,
		});
		const { message } = await collectStream(
			streamSimple(
				makeModel("mock-backend-busy"),
				{ messages: [{ role: "user", content: "BACKEND_TOOL_SLOW", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-backend-busy", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(message.stopReason).toBe("stop");
		expect(textOf(message)).toBe("BACKEND_DONE");
	});

	test("ignores late cancelled output on a subsequent turn", async () => {
		const { stateMap, streamSimple } = makeStallStream("mock-late-cancel", { promptIdleTimeoutMs: 120 });
		const model = makeModel("mock-late-cancel");
		const first = await collectStream(
			streamSimple(
				model,
				{ messages: [{ role: "user", content: "ABORT_SLOW LATE_AFTER_CANCEL", timestamp: 1 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-late-cancel", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(first.message.stopReason).toBe("error");
		expect(first.message.errorMessage).toContain("timed out");
		expect(first.message.errorStatus).not.toBe(429);

		const second = await collectStream(
			streamSimple(
				model,
				{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 2 }], tools: SAMPLE_TOOLS },
				{ sessionId: "s-late-cancel", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(second.message.stopReason).toBe("stop");
		expect(textOf(second.message)).toContain("hello model=mock-pro");
		expect(textOf(second.message)).not.toContain("LATE_CANCELLED_OUTPUT");
		expect(textOf(second.message)).not.toContain("partial...");
	});
});
