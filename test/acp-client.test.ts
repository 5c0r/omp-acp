import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	Tool,
} from "@oh-my-pi/pi-ai";
import { AcpSubprocessClient, evaluatePermissionRequest, redactSecrets, ToolCallTracker } from "../src/acp/client";
import { AcpRpcError, type PermissionToolCall, type SessionUpdateChunk } from "../src/acp/protocol";
import { ChildProcessAcpTransport } from "../src/acp/stream";
import { AcpSessionHost } from "../src/session/host";
import { StepWriter } from "../src/session/step-writer";
import { defaultCalculateCost } from "../src/types";

const BUN_BIN = process.execPath;

function spawnInlineScript(script: string, allowedToolNames: string[] = []): AcpSubprocessClient {
	return new AcpSubprocessClient({
		command: BUN_BIN,
		args: ["-e", script],
		cwd: os.tmpdir(),
		env: { ...process.env, BUN_BE_BUN: "1" },
		allowedToolNames,
	});
}

describe("ACP permission gating", () => {
	test("selects first allow_once even when multiple allow_once options exist", () => {
		const allowed = new Set(["read", "bash"]);
		const res = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: { toolCallId: "tc1", title: "mcp__omp__read" },
				options: [
					{ optionId: "opt_reject", name: "Reject", kind: "reject_once" },
					{ optionId: "opt_allow_1", name: "Allow once A", kind: "allow_once" },
					{ optionId: "opt_allow_2", name: "Allow once B", kind: "allow_once" },
				],
			},
			allowed,
		);
		expect(res).toEqual({ outcome: { outcome: "selected", optionId: "opt_allow_1" } });
	});

	test("never escalates to allow_always when allow_once is absent and prefers allow_once regardless of order", () => {
		const refusedAlways = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: {
					toolCallId: "tc2",
					_meta: { mcp: { server: "omp", tool: "grep" } },
				},
				options: [
					{ optionId: "opt_always", name: "Allow always", kind: "allow_always" },
					{ optionId: "opt_reject", name: "Reject", kind: "reject_once" },
				],
			},
			new Set(["grep"]),
		);
		expect(refusedAlways).toEqual({ outcome: { outcome: "cancelled" } });

		const prefersOnce = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: {
					toolCallId: "tc2b",
					_meta: { mcp: { server: "omp", tool: "grep" } },
				},
				options: [
					{ optionId: "opt_always", name: "Allow always", kind: "allow_always" },
					{ optionId: "opt_once", name: "Allow once", kind: "allow_once" },
					{ optionId: "opt_reject", name: "Reject", kind: "reject_once" },
				],
			},
			new Set(["grep"]),
		);
		expect(prefersOnce).toEqual({ outcome: { outcome: "selected", optionId: "opt_once" } });
	});

	test("inherits announced metadata on follow-up permission request omitting title/kind within active prompt scope", () => {
		const tracker = new ToolCallTracker();
		const scope = tracker.beginPrompt("s1");
		try {
			expect(
				tracker.record("s1", "tc_follow", {
					title: "mcp_ide-tools_edit",
					kind: "edit",
				}),
			).toBe(true);
			const res = evaluatePermissionRequest(
				{
					sessionId: "s1",
					toolCall: { toolCallId: "tc_follow" },
					options: [
						{ optionId: "allow_1", name: "Allow", kind: "allow_once" },
						{ optionId: "reject_1", name: "Reject", kind: "reject_once" },
					],
				},
				new Set(["edit"]),
				tracker,
				scope,
			);
			expect(res).toEqual({ outcome: { outcome: "selected", optionId: "allow_1" } });
		} finally {
			tracker.endPrompt(scope);
		}
	});

	test("authorizes rawInput ServerName/ToolName and rejects native or foreign tools", () => {
		const allowed = new Set(["read"]);
		const ok = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: { toolCallId: "tc3", rawInput: { ServerName: "omp", ToolName: "read" } },
				options: [
					{ optionId: "a", name: "Allow", kind: "allow_once" },
					{ optionId: "r", name: "Reject", kind: "reject_once" },
				],
			},
			allowed,
		);
		expect(ok).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

		// Native ACP built-in tool rejected
		const nativeDenied = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: { toolCallId: "tc4", title: "read_file", kind: "read" },
				options: [
					{ optionId: "a", name: "Allow", kind: "allow_once" },
					{ optionId: "r", name: "Reject", kind: "reject_once" },
				],
			},
			allowed,
		);
		expect(nativeDenied).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

		// Foreign MCP server rejected and falls back to cancelled when reject_once is absent
		const foreignCancelled = evaluatePermissionRequest(
			{
				sessionId: "s1",
				toolCall: { toolCallId: "tc5", _meta: { mcp: { server: "foreign", tool: "read" } } },
				options: [{ optionId: "a", name: "Allow", kind: "allow_once" }],
			},
			allowed,
		);
		expect(foreignCancelled).toEqual({ outcome: { outcome: "cancelled" } });
	});

	test("enforces per-session and active prompt generation isolation in ToolCallTracker", () => {
		const allowed = new Set(["read"]);
		const opts = [
			{ optionId: "a", name: "Allow", kind: "allow_once" },
			{ optionId: "r", name: "Reject", kind: "reject_once" },
		];
		const tracker = new ToolCallTracker();

		// Claims before any active prompt are ignored and fail closed
		expect(tracker.record("s1", "tc_pre", { title: "mcp__omp__read" })).toBe(false);
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_pre", title: "mcp__omp__read" }, options: opts },
				allowed,
				tracker,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

		// Missing or empty sessionId and missing toolCall fail closed even without a tracker
		expect(
			evaluatePermissionRequest(
				{ sessionId: "", toolCall: { toolCallId: "tc_x", title: "mcp__omp__read" }, options: opts },
				allowed,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(
			evaluatePermissionRequest({ sessionId: "s1", options: opts }, allowed),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_x", title: "mcp__omp__read" }, options: opts },
				allowed,
				undefined,
				{ sessionId: "s2", generation: 1 },
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

		const scope1 = tracker.beginPrompt("s1");
		expect(tracker.record("s1", "tc_shared", { title: "mcp__omp__read" }, scope1.generation)).toBe(true);
		expect(tracker.record("s2", "tc_shared", { title: "mcp__omp__read" })).toBe(false);
		expect(tracker.get("s2", "tc_shared")).toBeUndefined();
		expect(tracker.get("s1", "tc_shared", scope1.generation)?.title).toBe("mcp__omp__read");

		// Foreign session claim is denied even with a self-contained bridged name
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s2", toolCall: { toolCallId: "tc_shared" }, options: opts },
				allowed,
				tracker,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s2", toolCall: { toolCallId: "tc_shared", title: "mcp__omp__read" }, options: opts },
				allowed,
				tracker,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_shared" }, options: opts },
				allowed,
				tracker,
				scope1,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

		// Ending scope1 rejects late updates and late permission requests
		tracker.endPrompt(scope1);
		expect(tracker.record("s1", "tc_late", { title: "mcp__omp__read" }, scope1.generation)).toBe(false);
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_shared", title: "mcp__omp__read" }, options: opts },
				allowed,
				tracker,
				scope1,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

		// Turn 2 on same session does not inherit previous-turn IDs; stale endPrompt does not clear it
		const scope2 = tracker.beginPrompt("s1");
		expect(scope2.generation).toBeGreaterThan(scope1.generation);
		tracker.endPrompt(scope1);
		expect(tracker.activePrompt).toEqual(scope2);
		expect(tracker.record("s1", "tc_stale", { title: "mcp__omp__read" }, scope1.generation)).toBe(false);
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_shared" }, options: opts },
				allowed,
				tracker,
				scope2,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s1", toolCall: { toolCallId: "tc_shared", title: "mcp__omp__read" }, options: opts },
				allowed,
				tracker,
				scope1,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

		// Switching active prompt to s2 does not inherit s1 IDs and stale endPrompt(scope2) is ignored
		expect(tracker.record("s1", "tc_cross", { title: "mcp__omp__read" }, scope2.generation)).toBe(true);
		const scope3 = tracker.beginPrompt("s2");
		tracker.endPrompt(scope2);
		expect(tracker.activePrompt).toEqual(scope3);
		expect(
			evaluatePermissionRequest(
				{ sessionId: "s2", toolCall: { toolCallId: "tc_cross" }, options: opts },
				allowed,
				tracker,
				scope3,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		tracker.endPrompt(scope3);
		expect(tracker.activePrompt).toBeUndefined();
	});

	test("allows unambiguous split metadata and fails closed on partial or malformed ownership", () => {
		const allowed = new Set(["read"]);
		const opts = [
			{ optionId: "a", name: "Allow", kind: "allow_once" },
			{ optionId: "r", name: "Reject", kind: "reject_once" },
		];
		const tracker = new ToolCallTracker();
		const scope = tracker.beginPrompt("s1");
		try {
			// Split _meta.mcp across tool_call and tool_call_update
			tracker.record("s1", "tc_split_meta", { _meta: { mcp: { server: "omp" } } }, scope.generation);
			tracker.record("s1", "tc_split_meta", { _meta: { mcp: { tool: "read" } } }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{ sessionId: "s1", toolCall: { toolCallId: "tc_split_meta" }, options: opts },
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

			// Split rawInput across announcement and permission request
			tracker.record("s1", "tc_split_raw", { rawInput: { ServerName: "omp" } }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{
						sessionId: "s1",
						toolCall: { toolCallId: "tc_split_raw", rawInput: { ToolName: "read", path: "a.txt" } },
						options: opts,
					},
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

			// Bridged name + agreeing unprefixed name + descriptive title containing dunder filename
			tracker.record("s1", "tc_prose", { title: "mcp__omp__read", rawInput: { path: "__init__.py" } }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{
						sessionId: "s1",
						toolCall: { toolCallId: "tc_prose", name: "read", title: "Read __init__.py" },
						options: opts,
					},
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "a" } });

			// Partial cross-channel evidence without any complete ownership source fails closed
			tracker.record("s1", "tc_partial_cross", { _meta: { mcp: { server: "omp" } } }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{
						sessionId: "s1",
						toolCall: { toolCallId: "tc_partial_cross", rawInput: { ToolName: "read" } },
						options: opts,
					},
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

			// Malformed _meta.mcp or rawInput ownership fields fail closed
			for (const bad of [
				{ toolCallId: "tc_bad_1", title: "mcp__omp__read", _meta: { mcp: null } },
				{ toolCallId: "tc_bad_2", title: "mcp__omp__read", _meta: { mcp: "omp:read" } },
				{ toolCallId: "tc_bad_3", title: "mcp__omp__read", rawInput: { ServerName: "omp", ToolName: "" } },
				{ toolCallId: "tc_bad_4", title: "mcp__omp__read", rawInput: { ServerName: 123, ToolName: "read" } },
				{ toolCallId: "tc_bad_5", _meta: { mcp: { tool: "read" } } },
				{ toolCallId: "tc_bad_6", rawInput: { ToolName: "read" } },
			]) {
				expect(
					evaluatePermissionRequest(
						{ sessionId: "s1", toolCall: bad as unknown as PermissionToolCall, options: opts },
						allowed,
						tracker,
						scope,
					),
				).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
			}
		} finally {
			tracker.endPrompt(scope);
		}
	});

	test("rejects conflicting structured evidence, names, and metadata including poisoned tracker updates", () => {
		const allowed = new Set(["read", "grep"]);
		const opts = [
			{ optionId: "a", name: "Allow", kind: "allow_once" },
			{ optionId: "r", name: "Reject", kind: "reject_once" },
		];

		for (const conflicting of [
			{ toolCallId: "c1", title: "mcp__omp__read", _meta: { mcp: { server: "foreign", tool: "read" } } },
			{ toolCallId: "c2", title: "mcp__omp__read", rawInput: { ServerName: "foreign", ToolName: "read" } },
			{ toolCallId: "c3", _meta: { mcp: { server: "omp", tool: "read" } }, rawInput: { ServerName: "omp", ToolName: "grep" } },
			{ toolCallId: "c4", _meta: { mcp: { server: "omp", tool: "read" } }, name: "mcp__omp__grep" },
			{ toolCallId: "c5", _meta: { mcp: { server: "omp", tool: "read" } }, name: "bash" },
			{ toolCallId: "c6", _meta: { mcp: { server: "omp", tool: "read" } }, title: "bash" },
			{ toolCallId: "c7", _meta: { mcp: { server: "omp", tool: "read" } }, title: "mcp__foreign__read" },
			{ toolCallId: "c8", name: "mcp__omp__read", title: "mcp__omp__grep" },
			{ toolCallId: "c9", _meta: { mcp: { server: "omp", tool: "read" } }, title: "Call mcp__omp__grep" },
		]) {
			expect(
				evaluatePermissionRequest(
					{ sessionId: "s1", toolCall: conflicting, options: opts },
					allowed,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		}

		const tracker = new ToolCallTracker();
		const scope = tracker.beginPrompt("s1");
		try {
			// Foreign claim followed by omp claim remains poisoned
			tracker.record("s1", "tc_poison_foreign", { _meta: { mcp: { server: "foreign", tool: "read" } } }, scope.generation);
			tracker.record("s1", "tc_poison_foreign", { _meta: { mcp: { server: "omp", tool: "read" } } }, scope.generation);
			expect(tracker.get("s1", "tc_poison_foreign", scope.generation)).toBeUndefined();
			expect(
				evaluatePermissionRequest(
					{ sessionId: "s1", toolCall: { toolCallId: "tc_poison_foreign" }, options: opts },
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

			// Mid-turn title switch remains poisoned
			tracker.record("s1", "tc_poison_title", { title: "mcp__omp__read" }, scope.generation);
			tracker.record("s1", "tc_poison_title", { title: "bash" }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{ sessionId: "s1", toolCall: { toolCallId: "tc_poison_title" }, options: opts },
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "r" } });

			// Conflicting permission request is denied without mutating a clean tracker entry
			tracker.record("s1", "tc_clean", { title: "mcp__omp__read" }, scope.generation);
			expect(
				evaluatePermissionRequest(
					{
						sessionId: "s1",
						toolCall: { toolCallId: "tc_clean", rawInput: { ServerName: "foreign", ToolName: "read" } },
						options: opts,
					},
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
			expect(
				evaluatePermissionRequest(
					{ sessionId: "s1", toolCall: { toolCallId: "tc_clean" }, options: opts },
					allowed,
					tracker,
					scope,
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "a" } });
		} finally {
			tracker.endPrompt(scope);
		}
	});
});

describe("AcpSubprocessClient NDJSON framing, stderr capture, and teardown", () => {
	test("handles chunked NDJSON, CRLF, malformed stdout lines, permission roundtrip, and unadvertised closeSession", async () => {
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let nextId = 100;
			let closeCount = 0;
			let outChain = Promise.resolve();
			function send(obj) {
				const raw = JSON.stringify(obj) + "\\r\\n";
				outChain = outChain.then(() => {
					process.stdout.write(raw.slice(0, 12));
				}).then(() => {
					process.stdout.write(raw.slice(12));
				});
			}
			const pending = new Map();
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write("non-json-banner-line\\n\\n");
						send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "test-acp" } } });
					} else if (msg.method === "session/new") {
						send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } });
					} else if (msg.method === "session/prompt") {
						// Announce tool_call first, then request permission omitting title
						send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc_9", title: "mcp__omp__read" } } });
						const permId = nextId++;
						pending.set(permId, msg.id);
						send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "tc_9" }, options: [{ optionId: "ok_once", name: "Allow", kind: "allow_once" }, { optionId: "no_once", name: "Deny", kind: "reject_once" }] } });
					} else if (msg.method === "session/close") {
						closeCount++;
						send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
					} else if (msg.method === "session/set_mode") {
						send({ jsonrpc: "2.0", id: msg.id, result: { closeCount } });
					} else if (msg.id && pending.has(msg.id)) {
						const promptId = pending.get(msg.id);
						pending.delete(msg.id);
						const allowed = msg.result?.outcome?.optionId === "ok_once";
						send({ jsonrpc: "2.0", id: promptId, result: { stopReason: allowed ? "end_turn" : "refusal" } });
					}
				}
			});
		`;

		const client = spawnInlineScript(script, ["read"]);
		try {
			const init = await client.initialize();
			expect(init.protocolVersion).toBe(1);
			expect(init.agentInfo?.name).toBe("test-acp");
			expect(client.diagnostics().some(d => d.includes("non-json-banner-line"))).toBe(true);

			const sess = await client.newSession({ cwd: os.tmpdir(), mcpServers: [] });
			expect(sess.sessionId).toBe("sess-1");

			const promptRes = await client.prompt({
				sessionId: sess.sessionId,
				prompt: [{ type: "text", text: "hi" }],
			});
			expect(promptRes.stopReason).toBe("end_turn");

			expect(client.supportsSessionClose).toBe(false);
			expect(await client.closeSession({ sessionId: sess.sessionId })).toBe(false);
			expect(await client.setSessionMode({ sessionId: sess.sessionId, modeId: "stats" })).toEqual({ closeCount: 0 });
		} finally {
			await client.close();
		}
	});

	test("captures and redacts stderr on crash and on -32000 RPC error", async () => {
		expect(redactSecrets("Authorization: Bearer secret_tok_123 sk-1234567890abcdef AIzaSyAbCdEfGhIjKlMnOpQrSt")).toBe(
			"Authorization: [REDACTED] [REDACTED] [REDACTED]",
		);

		const crashClient = spawnInlineScript(`
			process.stderr.write("fatal auth failure Bearer my_secret_token_999\\n");
			process.exit(1);
		`);
		try {
			await expect(crashClient.initialize()).rejects.toThrow(/stderr:\nfatal auth failure \[REDACTED\]/);
		} finally {
			await crashClient.close();
		}

		const rpcErrClient = spawnInlineScript(`
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", chunk => {
				for (const line of chunk.split("\\n")) {
					if (!line.trim()) continue;
					const msg = JSON.parse(line);
					process.stderr.write("auth needed with key sk-abcdefghijklmno\\n");
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }) + "\\n");
				}
			});
		`);
		try {
			let caught: unknown;
			try {
				await rpcErrClient.initialize();
			} catch (err) {
				caught = err;
			}
			expect(caught instanceof AcpRpcError).toBe(true);
			expect((caught as AcpRpcError).code).toBe(-32000);
			expect((caught as AcpRpcError).message).toContain("stderr:\nauth needed with key [REDACTED]");
		} finally {
			await rpcErrClient.close();
		}
	});

	test("close() escalates to SIGKILL when child ignores SIGTERM", async () => {
		const stubClient = spawnInlineScript(`
			process.on("SIGTERM", () => {});
			setInterval(() => {}, 10_000);
		`);
		const pid = stubClient.pid;
		expect(pid).toBeDefined();
		await stubClient.close();
		const exitInfo = await stubClient.exited;
		expect(exitInfo.signal === "SIGKILL" || exitInfo.code !== null).toBe(true);

		let alive = true;
		try {
			process.kill(pid!, 0);
		} catch {
			alive = false;
		}
		expect(alive).toBe(false);
	}, 10_000);

	test("isolates permission identity across sessions, turns, late claims, and overlapping prompts", async () => {
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let nextId = 200;
			const pending = new Map();
			const overlap = {};

			function send(obj) {
				process.stdout.write(JSON.stringify(obj) + "\\n");
			}
			function askPerm(sessionId, toolCall, options = [
				{ optionId: "ok_once", name: "Allow", kind: "allow_once" },
				{ optionId: "no_once", name: "Deny", kind: "reject_once" },
			]) {
				const permId = nextId++;
				return new Promise(resolve => {
					pending.set(permId, msg => {
						const outcome = msg.result?.outcome;
						resolve(outcome?.outcome === "selected" ? outcome.optionId : outcome?.outcome);
					});
					send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId, toolCall, options } });
				});
			}
			function emitUpdate(sessionId, update) {
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
			}

			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === undefined && msg.id !== undefined && pending.has(msg.id)) {
						const fn = pending.get(msg.id);
						pending.delete(msg.id);
						fn(msg);
						continue;
					}
					if (msg.method === "initialize") {
						send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "perm-test" } } });
					} else if (msg.method === "session/prompt") {
						const text = msg.params?.prompt?.[0]?.text ?? "";
						const sessionId = msg.params?.sessionId;
						if (text === "turn-1") {
							void (async () => {
								emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_reuse", title: "mcp__omp__read" });
								emitUpdate("sess-2", { sessionUpdate: "tool_call", toolCallId: "tc_foreign", title: "mcp__omp__read" });
								const results = {
									foreignSelfContained: await askPerm("sess-2", { toolCallId: "tc_foreign", title: "mcp__omp__read" }),
									foreignUpdateIgnored: await askPerm(sessionId, { toolCallId: "tc_foreign" }),
									legitReuse: await askPerm(sessionId, { toolCallId: "tc_reuse" }),
									noAllowAlways: await askPerm(
										sessionId,
										{ toolCallId: "tc_always", title: "mcp__omp__read" },
										[
											{ optionId: "always_1", name: "Always", kind: "allow_always" },
											{ optionId: "no_once", name: "Deny", kind: "reject_once" },
										],
									),
								};
								send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", _meta: results } });
							})();
						} else if (text === "turn-2") {
							void (async () => {
								emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_conflict", title: "mcp__omp__read" });
								emitUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc_conflict", _meta: { mcp: { server: "foreign", tool: "read" } } });
								const results = {
									reusedFromTurn1: await askPerm(sessionId, { toolCallId: "tc_reuse" }),
									lateFromBetweenTurns: await askPerm(sessionId, { toolCallId: "tc_late" }),
									poisonedConflict: await askPerm(sessionId, { toolCallId: "tc_conflict" }),
								};
								send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", _meta: results } });
							})();
						} else if (text === "turn-sess-2") {
							void (async () => {
								const results = {
									reusedAcrossSessions: await askPerm(sessionId, { toolCallId: "tc_reuse" }),
								};
								send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", _meta: results } });
							})();
						} else if (text === "overlap-1") {
							overlap.id1 = msg.id;
							emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_ov1", title: "mcp__omp__read" });
							emitUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready-ov1" } });
						} else if (text === "overlap-2") {
							overlap.id2 = msg.id;
							void (async () => {
								overlap.ov1WhileOv2 = await askPerm("sess-1", { toolCallId: "tc_ov1", title: "mcp__omp__read" });
								emitUpdate("sess-2", { sessionUpdate: "tool_call", toolCallId: "tc_ov2", title: "mcp__omp__read" });
								send({ jsonrpc: "2.0", id: overlap.id1, result: { stopReason: "end_turn" } });
							})();
						}
					} else if (msg.method === "session/set_mode") {
						const modeId = msg.params?.modeId;
						if (modeId === "emit-late") {
							void (async () => {
								emitUpdate("sess-1", { sessionUpdate: "tool_call", toolCallId: "tc_late", title: "mcp__omp__read" });
								const lateOutcome = await askPerm("sess-1", { toolCallId: "tc_late", title: "mcp__omp__read" });
								send({ jsonrpc: "2.0", id: msg.id, result: { lateOutcome } });
							})();
						} else if (modeId === "finish-ov2") {
							void (async () => {
								const ov2AfterOv1Finally = await askPerm("sess-2", { toolCallId: "tc_ov2" });
								send({ jsonrpc: "2.0", id: overlap.id2, result: { stopReason: "end_turn" } });
								send({ jsonrpc: "2.0", id: msg.id, result: { ov1WhileOv2: overlap.ov1WhileOv2, ov2AfterOv1Finally } });
							})();
						}
					}
				}
			});
		`;

		const { promise: readyOv1, resolve: resolveReadyOv1 } = Promise.withResolvers<void>();
		const client = spawnInlineScript(script, ["read"]);
		client.onSessionUpdate(notification => {
			const update = notification.update as { sessionUpdate?: string; content?: { text?: string } };
			if (update.sessionUpdate === "agent_message_chunk" && update.content?.text === "ready-ov1") {
				resolveReadyOv1();
			}
		});
		try {
			await client.initialize();

			const t1 = await client.prompt({ sessionId: "sess-1", prompt: [{ type: "text", text: "turn-1" }] });
			expect(t1._meta).toEqual({
				foreignSelfContained: "no_once",
				foreignUpdateIgnored: "no_once",
				legitReuse: "ok_once",
				noAllowAlways: "cancelled",
			});

			const late = await client.setSessionMode({ sessionId: "sess-1", modeId: "emit-late" });
			expect(late).toEqual({ lateOutcome: "no_once" });

			const t2 = await client.prompt({ sessionId: "sess-1", prompt: [{ type: "text", text: "turn-2" }] });
			expect(t2._meta).toEqual({
				reusedFromTurn1: "no_once",
				lateFromBetweenTurns: "no_once",
				poisonedConflict: "no_once",
			});

			const t3 = await client.prompt({ sessionId: "sess-2", prompt: [{ type: "text", text: "turn-sess-2" }] });
			expect(t3._meta).toEqual({
				reusedAcrossSessions: "no_once",
			});

			const p1 = client.prompt({ sessionId: "sess-1", prompt: [{ type: "text", text: "overlap-1" }] });
			await readyOv1;
			const p2 = client.prompt({ sessionId: "sess-2", prompt: [{ type: "text", text: "overlap-2" }] });
			await p1;
			const overlapResults = await client.setSessionMode({ sessionId: "sess-2", modeId: "finish-ov2" });
			await p2;
			expect(overlapResults).toEqual({
				ov1WhileOv2: "no_once",
				ov2AfterOv1Finally: "ok_once",
			});
		} finally {
			await client.close();
		}
	});

	test("negotiates sessionCapabilities.close strictly and returns booleans with signal and timeout deadlines", async () => {
		for (const badValue of [true, null, []]) {
			const badClient = spawnInlineScript(`
				process.stdin.setEncoding("utf8");
				let buf = "";
				let closeCount = 0;
				process.stdin.on("data", chunk => {
					buf += chunk;
					let nl;
					while ((nl = buf.indexOf("\\n")) >= 0) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) continue;
						const msg = JSON.parse(line);
						if (msg.method === "initialize") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: ${JSON.stringify(badValue)} } } } }) + "\\n");
						} else if (msg.method === "session/close") {
							closeCount++;
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
						} else if (msg.method === "session/set_mode") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { closeCount } }) + "\\n");
						}
					}
				});
			`);
			try {
				await badClient.initialize();
				expect(badClient.supportsSessionClose).toBe(false);
				expect(await badClient.closeSession({ sessionId: "s-bad" })).toBe(false);
				expect(await badClient.setSessionMode({ sessionId: "s-bad", modeId: "stats" })).toEqual({ closeCount: 0 });
			} finally {
				await badClient.close();
			}
		}

		const closeClient = spawnInlineScript(`
			process.stdin.setEncoding("utf8");
			let buf = "";
			let closeCount = 0;
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }) + "\\n");
					} else if (msg.method === "session/close") {
						closeCount++;
						const sid = msg.params?.sessionId;
						if (sid === "ok") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
						} else if (sid === "absent") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Not found" } }) + "\\n");
						} else if (sid === "err") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Boom" } }) + "\\n");
						} else if (sid === "hang") {
							// Intentionally never respond
						} else if (sid === "unsupported") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
						}
					} else if (msg.method === "session/set_mode") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { closeCount } }) + "\\n");
					}
				}
			});
		`);
		try {
			await closeClient.initialize();
			expect(closeClient.supportsSessionClose).toBe(true);
			expect(await closeClient.closeSession({ sessionId: "ok" })).toBe(true);
			expect(await closeClient.closeSession({ sessionId: "absent" })).toBe(true);

			const preAborted = new AbortController();
			preAborted.abort(new Error("already aborted"));
			expect(await closeClient.closeSession({ sessionId: "ok" }, preAborted.signal)).toBe(false);
			expect(await closeClient.setSessionMode({ sessionId: "ok", modeId: "stats" })).toEqual({ closeCount: 2 });

			// Exercises real timeoutMs and AbortSignal.timeout deadlines against a hanging subprocess RPC.
			expect(await closeClient.closeSession({ sessionId: "hang" }, undefined, 30)).toBe(false);
			expect(await closeClient.closeSession({ sessionId: "hang" }, AbortSignal.timeout(30), 5_000)).toBe(false);

			let caught: unknown;
			try {
				await closeClient.closeSession({ sessionId: "err" });
			} catch (err) {
				caught = err;
			}
			expect(caught instanceof AcpRpcError).toBe(true);
			expect((caught as AcpRpcError).code).toBe(-32000);

			expect(await closeClient.closeSession({ sessionId: "unsupported" })).toBe(false);
			expect(closeClient.supportsSessionClose).toBe(false);
			expect(await closeClient.setSessionMode({ sessionId: "ok", modeId: "stats" })).toEqual({ closeCount: 6 });
			expect(await closeClient.closeSession({ sessionId: "ok" })).toBe(false);
			expect(await closeClient.setSessionMode({ sessionId: "ok", modeId: "stats" })).toEqual({ closeCount: 6 });
		} finally {
			await closeClient.close();
		}
	});

	test("advertises session.compaction and strictly gates session/resume and session/fork over the wire", async () => {
		const uninitClient = spawnInlineScript(`
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", () => {});
		`);
		try {
			expect(uninitClient.supportsSessionResume).toBe(false);
			expect(uninitClient.supportsSessionFork).toBe(false);
			let resumeErr: unknown;
			try {
				await uninitClient.resumeSession({ sessionId: "s0", cwd: os.tmpdir(), mcpServers: [] });
			} catch (err) {
				resumeErr = err;
			}
			expect(resumeErr instanceof AcpRpcError).toBe(true);
			expect((resumeErr as AcpRpcError).code).toBe(-32601);

			let forkErr: unknown;
			try {
				await uninitClient.forkSession({ sessionId: "s0", cwd: os.tmpdir(), mcpServers: [] });
			} catch (err) {
				forkErr = err;
			}
			expect(forkErr instanceof AcpRpcError).toBe(true);
			expect((forkErr as AcpRpcError).code).toBe(-32601);
		} finally {
			await uninitClient.close();
		}

		const absentCaps = [
			{ loadSession: true },
			{ loadSession: true, sessionCapabilities: { resume: true, fork: true } },
			{ sessionCapabilities: { resume: null, fork: null } },
			{ sessionCapabilities: { resume: [], fork: [] } },
		];
		for (const agentCapabilities of absentCaps) {
			const badClient = spawnInlineScript(`
				process.stdin.setEncoding("utf8");
				let buf = "";
				let initCaps = null;
				let resumeCount = 0;
				let forkCount = 0;
				process.stdin.on("data", chunk => {
					buf += chunk;
					let nl;
					while ((nl = buf.indexOf("\\n")) >= 0) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) continue;
						const msg = JSON.parse(line);
						if (msg.method === "initialize") {
							initCaps = msg.params?.clientCapabilities ?? null;
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: ${JSON.stringify(agentCapabilities)} } }) + "\\n");
						} else if (msg.method === "session/resume") {
							resumeCount++;
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
						} else if (msg.method === "session/fork") {
							forkCount++;
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "unexpected" } }) + "\\n");
						} else if (msg.method === "session/set_mode") {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { initCaps, resumeCount, forkCount } }) + "\\n");
						}
					}
				});
			`);
			try {
				await badClient.initialize();
				expect(badClient.supportsSessionResume).toBe(false);
				expect(badClient.supportsSessionFork).toBe(false);

				let resumeErr: unknown;
				try {
					await badClient.resumeSession({ sessionId: "s-bad", cwd: os.tmpdir(), mcpServers: [] });
				} catch (err) {
					resumeErr = err;
				}
				expect(resumeErr instanceof AcpRpcError).toBe(true);
				expect((resumeErr as AcpRpcError).code).toBe(-32601);

				let forkErr: unknown;
				try {
					await badClient.forkSession({ sessionId: "s-bad", cwd: os.tmpdir(), mcpServers: [] });
				} catch (err) {
					forkErr = err;
				}
				expect(forkErr instanceof AcpRpcError).toBe(true);
				expect((forkErr as AcpRpcError).code).toBe(-32601);

				expect(await badClient.setSessionMode({ sessionId: "s-bad", modeId: "stats" })).toEqual({
					initCaps: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
						session: { compaction: {} },
					},
					resumeCount: 0,
					forkCount: 0,
				});
			} finally {
				await badClient.close();
			}
		}

		const resumeOnlyClient = spawnInlineScript(`
			process.stdin.setEncoding("utf8");
			let buf = "";
			let forkCount = 0;
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } }) + "\\n");
					} else if (msg.method === "session/fork") {
						forkCount++;
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "unexpected" } }) + "\\n");
					} else if (msg.method === "session/set_mode") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { forkCount } }) + "\\n");
					}
				}
			});
		`);
		try {
			await resumeOnlyClient.initialize();
			expect(resumeOnlyClient.supportsSessionResume).toBe(true);
			expect(resumeOnlyClient.supportsSessionFork).toBe(false);
			let forkErr: unknown;
			try {
				await resumeOnlyClient.forkSession({ sessionId: "s-only", cwd: os.tmpdir(), mcpServers: [] });
			} catch (err) {
				forkErr = err;
			}
			expect(forkErr instanceof AcpRpcError).toBe(true);
			expect((forkErr as AcpRpcError).code).toBe(-32601);
			expect(await resumeOnlyClient.setSessionMode({ sessionId: "s-only", modeId: "stats" })).toEqual({ forkCount: 0 });
		} finally {
			await resumeOnlyClient.close();
		}
	});

	test("supports advertised resume/fork with chunk messageId identity, exact error propagation, aborts, and session-scoped tracking", async () => {
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let nextPermId = 500;
			let resumeCount = 0;
			let forkCount = 0;
			const hangingIds = [];
			const cancelledIds = [];
			const seenResumeParams = [];
			const seenForkParams = [];
			const pendingPerms = new Map();
			let activePromptId = null;
			let pendingForkId = null;
			let permDuringResume = null;
			let permOtherDuringFork = null;
			let permActiveDuringFork = null;

			function send(obj) {
				process.stdout.write(JSON.stringify(obj) + "\\n");
			}

			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "$/cancel_request") {
						cancelledIds.push(msg.params?.requestId);
					} else if (msg.method === "initialize") {
						send({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								protocolVersion: 1,
								agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
							},
						});
					} else if (msg.method === "session/resume") {
						resumeCount++;
						seenResumeParams.push(msg.params);
						const sid = msg.params?.sessionId;
						if (sid === "ok") {
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: "ok",
									update: {
										sessionUpdate: "agent_message_chunk",
										messageId: "msg-42",
										content: { type: "text", text: "replayed" },
									},
								},
							});
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: "ok",
									update: {
										sessionUpdate: "user_message_chunk",
										messageId: "msg-u-1",
										content: { type: "text", text: "question" },
									},
								},
							});
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: "ok",
									update: {
										sessionUpdate: "agent_message_chunk",
										content: { type: "text", text: "no-id" },
									},
								},
							});
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: "ok",
									update: {
										sessionUpdate: "tool_call",
										toolCallId: "tc-replay",
										title: "mcp__omp__read",
									},
								},
							});
							const permId = nextPermId++;
							pendingPerms.set(permId, { kind: "resume", rpcId: msg.id });
							send({
								jsonrpc: "2.0",
								id: permId,
								method: "session/request_permission",
								params: {
									sessionId: "ok",
									toolCall: { toolCallId: "tc-replay" },
									options: [
										{ optionId: "allow_1", name: "Allow", kind: "allow_once" },
										{ optionId: "deny_1", name: "Deny", kind: "reject_once" },
									],
								},
							});
						} else if (sid === "err-auth") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Auth required" } });
						} else if (sid === "err-absent") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Not found" } });
						} else if (sid === "err-invalid") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params" } });
						} else if (sid === "err-uncertain") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: "ERR_MAYBE", message: "Uncertain" } });
						} else if (sid === "hang") {
							hangingIds.push(msg.id);
						} else if (sid === "unsupported") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
						}
					} else if (msg.method === "session/prompt") {
						activePromptId = msg.id;
						send({
							jsonrpc: "2.0",
							method: "session/update",
							params: {
								sessionId: msg.params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: "tc-active", title: "mcp__omp__read" },
							},
						});
						send({
							jsonrpc: "2.0",
							method: "session/update",
							params: {
								sessionId: msg.params.sessionId,
								update: {
									sessionUpdate: "agent_message_chunk",
									messageId: "msg-ready",
									content: { type: "text", text: "ready" },
								},
							},
						});
					} else if (msg.method === "session/fork") {
						forkCount++;
						seenForkParams.push(msg.params);
						const sid = msg.params?.sessionId;
						if (sid === "sess-other") {
							pendingForkId = msg.id;
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: "sess-other",
									update: { sessionUpdate: "tool_call", toolCallId: "tc-other", title: "mcp__omp__read" },
								},
							});
							const permId = nextPermId++;
							pendingPerms.set(permId, { kind: "fork-other" });
							send({
								jsonrpc: "2.0",
								id: permId,
								method: "session/request_permission",
								params: {
									sessionId: "sess-other",
									toolCall: { toolCallId: "tc-other" },
									options: [
										{ optionId: "allow_1", name: "Allow", kind: "allow_once" },
										{ optionId: "deny_1", name: "Deny", kind: "reject_once" },
									],
								},
							});
						} else if (sid === "err-absent") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Not found" } });
						} else if (sid === "err-internal") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error" } });
						} else if (sid === "hang") {
							hangingIds.push(msg.id);
						} else if (sid === "unsupported") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
						}
					} else if (msg.method === "session/set_mode") {
						send({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								resumeCount,
								forkCount,
								hangingIds,
								cancelledIds,
								permDuringResume,
								permOtherDuringFork,
								permActiveDuringFork,
								lastResumeMeta: seenResumeParams.at(-1)?._meta ?? null,
								lastForkMeta: seenForkParams.at(-1)?._meta ?? null,
							},
						});
					} else if (msg.id !== undefined && pendingPerms.has(msg.id)) {
						const entry = pendingPerms.get(msg.id);
						pendingPerms.delete(msg.id);
						if (entry.kind === "resume") {
							permDuringResume = msg.result?.outcome ?? null;
							send({
								jsonrpc: "2.0",
								id: entry.rpcId,
								result: { modes: { currentModeId: "default", availableModes: [] } },
							});
						} else if (entry.kind === "fork-other") {
							permOtherDuringFork = msg.result?.outcome ?? null;
							send({ jsonrpc: "2.0", id: pendingForkId, result: { sessionId: "sess-forked-1" } });
							const permId = nextPermId++;
							pendingPerms.set(permId, { kind: "fork-active" });
							send({
								jsonrpc: "2.0",
								id: permId,
								method: "session/request_permission",
								params: {
									sessionId: "sess-active",
									toolCall: { toolCallId: "tc-active" },
									options: [
										{ optionId: "allow_1", name: "Allow", kind: "allow_once" },
										{ optionId: "deny_1", name: "Deny", kind: "reject_once" },
									],
								},
							});
						} else if (entry.kind === "fork-active") {
							permActiveDuringFork = msg.result?.outcome ?? null;
							send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
						}
					}
				}
			});
		`;

		const client = spawnInlineScript(script, ["read"]);
		const receivedChunks: Array<{ sessionId: string; update: SessionUpdateChunk }> = [];
		const ready = Promise.withResolvers<void>();
		client.onSessionUpdate(notification => {
			const update = notification.update as SessionUpdateChunk;
			if (
				update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "user_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk"
			) {
				receivedChunks.push({ sessionId: notification.sessionId, update });
				if (update.messageId === "msg-ready") ready.resolve();
			}
		});

		try {
			await client.initialize();
			expect(client.supportsSessionResume).toBe(true);
			expect(client.supportsSessionFork).toBe(true);

			const resumed = await client.resumeSession({
				sessionId: "ok",
				cwd: os.tmpdir(),
				mcpServers: [],
				_meta: { trace: "r1" },
			});
			expect(resumed).toEqual({ modes: { currentModeId: "default", availableModes: [] } });
			expect(receivedChunks).toEqual([
				{
					sessionId: "ok",
					update: {
						sessionUpdate: "agent_message_chunk",
						messageId: "msg-42",
						content: { type: "text", text: "replayed" },
					},
				},
				{
					sessionId: "ok",
					update: {
						sessionUpdate: "user_message_chunk",
						messageId: "msg-u-1",
						content: { type: "text", text: "question" },
					},
				},
				{
					sessionId: "ok",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "no-id" },
					},
				},
			]);

			// Concurrent fork during active prompt preserves active session-scoped tracking and returns forked identity.
			const promptPromise = client.prompt({
				sessionId: "sess-active",
				prompt: [{ type: "text", text: "go" }],
			});
			await ready.promise;
			const forked = await client.forkSession({
				sessionId: "sess-other",
				cwd: os.tmpdir(),
				mcpServers: [],
				_meta: { forkFrom: "msg-42" },
			});
			expect(forked).toEqual({ sessionId: "sess-forked-1" });
			expect((await promptPromise).stopReason).toBe("end_turn");

			const stats = (await client.setSessionMode({ sessionId: "ok", modeId: "stats" })) as Record<string, unknown>;
			expect(stats.permDuringResume).toEqual({ outcome: "selected", optionId: "deny_1" });
			expect(stats.permOtherDuringFork).toEqual({ outcome: "selected", optionId: "deny_1" });
			expect(stats.permActiveDuringFork).toEqual({ outcome: "selected", optionId: "allow_1" });
			expect(stats.lastResumeMeta).toEqual({ trace: "r1" });
			expect(stats.lastForkMeta).toEqual({ forkFrom: "msg-42" });

			// Uncertain and non-32601 errors propagate intact without clearing capabilities or normalizing to -32601.
			for (const [sid, expectedCode] of [
				["err-auth", -32000],
				["err-absent", -32002],
				["err-invalid", -32602],
				["err-uncertain", -32603],
			] as const) {
				let err: unknown;
				try {
					await client.resumeSession({ sessionId: sid, cwd: os.tmpdir(), mcpServers: [] });
				} catch (caught) {
					err = caught;
				}
				expect(err instanceof AcpRpcError).toBe(true);
				expect((err as AcpRpcError).code).toBe(expectedCode);
				expect(client.supportsSessionResume).toBe(true);
			}

			for (const [sid, expectedCode] of [
				["err-absent", -32002],
				["err-internal", -32603],
			] as const) {
				let err: unknown;
				try {
					await client.forkSession({ sessionId: sid, cwd: os.tmpdir(), mcpServers: [] });
				} catch (caught) {
					err = caught;
				}
				expect(err instanceof AcpRpcError).toBe(true);
				expect((err as AcpRpcError).code).toBe(expectedCode);
				expect(client.supportsSessionFork).toBe(true);
			}

			// Pre-aborted and in-flight aborts do not send extra RPCs, cancel hung RPCs, and do not normalize to -32601.
			const preAborted = new AbortController();
			preAborted.abort(new Error("already aborted"));
			for (const call of [
				() => client.resumeSession({ sessionId: "ok", cwd: os.tmpdir(), mcpServers: [] }, preAborted.signal),
				() => client.forkSession({ sessionId: "sess-other", cwd: os.tmpdir(), mcpServers: [] }, preAborted.signal),
			]) {
				let err: unknown;
				try {
					await call();
				} catch (caught) {
					err = caught;
				}
				expect(err instanceof AcpRpcError).toBe(false);
				expect((err as Error).message).toMatch(/aborted/);
			}
			expect(client.supportsSessionResume).toBe(true);
			expect(client.supportsSessionFork).toBe(true);

			const beforeAbortStats = (await client.setSessionMode({ sessionId: "ok", modeId: "stats" })) as Record<
				string,
				unknown
			>;
			expect(beforeAbortStats.resumeCount).toBe(5);
			expect(beforeAbortStats.forkCount).toBe(3);

			for (const call of [
				() => client.resumeSession({ sessionId: "hang", cwd: os.tmpdir(), mcpServers: [] }, AbortSignal.timeout(30)),
				() => client.forkSession({ sessionId: "hang", cwd: os.tmpdir(), mcpServers: [] }, AbortSignal.timeout(30)),
			]) {
				let err: unknown;
				try {
					await call();
				} catch (caught) {
					err = caught;
				}
				expect(err instanceof AcpRpcError).toBe(false);
				expect((err as Error).message).toMatch(/aborted/);
			}
			const afterAbortStats = (await client.setSessionMode({ sessionId: "ok", modeId: "stats" })) as Record<
				string,
				unknown
			>;
			expect(afterAbortStats.resumeCount).toBe(6);
			expect(afterAbortStats.forkCount).toBe(4);
			expect(afterAbortStats.cancelledIds).toHaveLength(2);
			expect(afterAbortStats.cancelledIds).toEqual(afterAbortStats.hangingIds);
			expect(client.supportsSessionResume).toBe(true);
			expect(client.supportsSessionFork).toBe(true);

			// Explicit -32601 clears cached capability so subsequent calls gate locally without wire sends.
			let resumeUnsupported: unknown;
			try {
				await client.resumeSession({ sessionId: "unsupported", cwd: os.tmpdir(), mcpServers: [] });
			} catch (caught) {
				resumeUnsupported = caught;
			}
			expect(resumeUnsupported instanceof AcpRpcError).toBe(true);
			expect((resumeUnsupported as AcpRpcError).code).toBe(-32601);
			expect(client.supportsSessionResume).toBe(false);

			let resumeGated: unknown;
			try {
				await client.resumeSession({ sessionId: "ok", cwd: os.tmpdir(), mcpServers: [] });
			} catch (caught) {
				resumeGated = caught;
			}
			expect(resumeGated instanceof AcpRpcError).toBe(true);
			expect((resumeGated as AcpRpcError).code).toBe(-32601);

			let forkUnsupported: unknown;
			try {
				await client.forkSession({ sessionId: "unsupported", cwd: os.tmpdir(), mcpServers: [] });
			} catch (caught) {
				forkUnsupported = caught;
			}
			expect(forkUnsupported instanceof AcpRpcError).toBe(true);
			expect((forkUnsupported as AcpRpcError).code).toBe(-32601);
			expect(client.supportsSessionFork).toBe(false);

			let forkGated: unknown;
			try {
				await client.forkSession({ sessionId: "sess-other", cwd: os.tmpdir(), mcpServers: [] });
			} catch (caught) {
				forkGated = caught;
			}
			expect(forkGated instanceof AcpRpcError).toBe(true);
			expect((forkGated as AcpRpcError).code).toBe(-32601);

			const finalStats = (await client.setSessionMode({ sessionId: "ok", modeId: "stats" })) as Record<
				string,
				unknown
			>;
			expect(finalStats.resumeCount).toBe(7);
			expect(finalStats.forkCount).toBe(5);
		} finally {
			await client.close();
		}
	});

	test("supports legacy session/set_model, spec-compliant $/cancel_request with late replies, fast EOF drain, pre-handshake non-JSON errors, and unsupported client RPCs", async () => {
		// 1. Legacy session/set_model, $/cancel_request { requestId }, late reply tolerance, line-breaker escaping,
		//    inbound unsupported method -32601, and graceful close() session/cancel notification.
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let nextInboundId = 900;
			const modelCalls = [];
			const cancelledRequestIds = [];
			const sessionCancels = [];
			const inboundErrors = [];
			let rawPromptLine = "";
			let pendingModelHangId = null;
			let activePromptId = null;

			function send(obj) {
				process.stdout.write(JSON.stringify(obj) + "\\n");
			}

			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const rawLine = buf.slice(0, nl);
					const line = rawLine.trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "$/cancel_request") {
						const rid = msg.params?.requestId;
						cancelledRequestIds.push(rid);
						if (rid === pendingModelHangId) {
							// A late response must not resolve the next request.
							send({ jsonrpc: "2.0", id: rid, result: { late: true } });
							pendingModelHangId = null;
						}
					} else if (msg.method === "session/cancel") {
						sessionCancels.push(msg.params?.sessionId ?? null);
						process.stderr.write("CANCELLED:" + String(msg.params?.sessionId ?? "") + "\\n");
						if (activePromptId !== null) {
							send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } });
							activePromptId = null;
						}
					} else if (msg.method === "initialize") {
						send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "wire-edge" } } });
					} else if (msg.method === "session/set_model") {
						modelCalls.push({ idType: typeof msg.id, id: msg.id, params: msg.params });
						if (msg.params?.modelId === "hang-model") {
							pendingModelHangId = msg.id;
						} else if (msg.params?.modelId === "bad-model") {
							send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model" } });
						} else {
							send({ jsonrpc: "2.0", id: msg.id, result: { activeModel: msg.params?.modelId } });
						}
					} else if (msg.method === "session/prompt") {
						rawPromptLine = rawLine;
						const text = msg.params?.prompt?.[0]?.text ?? "";
						if (text === "hold-open") {
							activePromptId = msg.id;
							send({
								jsonrpc: "2.0",
								method: "session/update",
								params: {
									sessionId: msg.params.sessionId,
									update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "holding" } },
								},
							});
						} else {
							const reqId = nextInboundId++;
							send({ jsonrpc: "2.0", id: reqId, method: "fs/read_text_file", params: { sessionId: msg.params.sessionId, path: "/etc/hosts" } });
							activePromptId = msg.id;
						}
					} else if (msg.method === "session/set_mode") {
						send({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								modelCalls,
								cancelledRequestIds,
								sessionCancels,
								inboundErrors,
								escapedLineBreakers:
									rawPromptLine.includes("\\\\u2028") &&
									rawPromptLine.includes("\\\\u2029") &&
									rawPromptLine.includes("\\\\u0085"),
							},
						});
					} else if (msg.id !== undefined && msg.error) {
						inboundErrors.push({ id: msg.id, code: msg.error.code });
						if (activePromptId !== null) {
							send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
							activePromptId = null;
						}
					}
				}
			});
		`;

		const client = spawnInlineScript(script, []);
		try {
			await client.initialize();

			// Legacy session/set_model roundtrip + RPC error mapping.
			expect(await client.setSessionModel({ sessionId: "s-1", modelId: "claude-opus" })).toEqual({
				activeModel: "claude-opus",
			});
			let modelErr: unknown;
			try {
				await client.setSessionModel({ sessionId: "s-1", modelId: "bad-model" });
			} catch (err) {
				modelErr = err;
			}
			expect(modelErr instanceof AcpRpcError).toBe(true);
			expect((modelErr as AcpRpcError).code).toBe(-32602);

			// Aborting a hung legacy session/set_model sends $/cancel_request with { requestId } and survives late reply.
			let hangErr: unknown;
			try {
				await client.setSessionModel({ sessionId: "s-1", modelId: "hang-model" }, AbortSignal.timeout(30));
			} catch (err) {
				hangErr = err;
			}
			expect(hangErr instanceof AcpRpcError).toBe(false);
			expect((hangErr as Error).message).toMatch(/aborted/);

			// Line-breaker escaping on outbound frames + inbound unsupported method returns -32601.
			const promptRes = await client.prompt({
				sessionId: "s-1",
				prompt: [{ type: "text", text: "a\u2028b\u2029c\u0085d" }],
			});
			expect(promptRes.stopReason).toBe("end_turn");

			const stats = (await client.setSessionMode({ sessionId: "s-1", modeId: "stats" })) as {
				modelCalls: Array<{ idType: string; id: number; params: { sessionId: string; modelId: string } }>;
				cancelledRequestIds: number[];
				inboundErrors: Array<{ id: number; code: number }>;
				escapedLineBreakers: boolean;
			};
			expect(stats.modelCalls.map(c => c.params)).toEqual([
				{ sessionId: "s-1", modelId: "claude-opus" },
				{ sessionId: "s-1", modelId: "bad-model" },
				{ sessionId: "s-1", modelId: "hang-model" },
			]);
			expect(stats.modelCalls.every(c => c.idType === "number")).toBe(true);
			expect(stats.cancelledRequestIds).toEqual([stats.modelCalls[2]!.id]);
			expect(stats.inboundErrors).toEqual([{ id: 900, code: -32601 }]);
			expect(stats.escapedLineBreakers).toBe(true);

			// Active prompt cancellation during graceful close().
			const holding = Promise.withResolvers<void>();
			client.onSessionUpdate(n => {
				const update = n.update as SessionUpdateChunk;
				if (
					update.sessionUpdate === "agent_message_chunk" &&
					update.content &&
					"text" in update.content &&
					update.content.text === "holding"
				) {
					holding.resolve();
				}
			});
			const openPrompt = client.prompt({
				sessionId: "s-1",
				prompt: [{ type: "text", text: "hold-open" }],
			});
			void openPrompt.catch(() => undefined);
			await holding.promise;
			await client.close();
			expect(client.isClosed).toBe(true);
			expect(client.stderrTail()).toContain("CANCELLED:s-1");
		} finally {
			await client.close();
		}

		// 2. Fast-exiting child writes a response and immediately closes stdout: buffered response must still drain.
		const fastExitClient = spawnInlineScript(`
			process.stdin.setEncoding("utf8");
			process.stdin.once("data", chunk => {
				const msg = JSON.parse(chunk.trim());
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fast-exit" } } }) + "\\n", () => {
					process.exit(0);
				});
			});
		`);
		try {
			const init = await fastExitClient.initialize();
			expect(init.agentInfo?.name).toBe("fast-exit");
		} finally {
			await fastExitClient.close();
		}

		// 3. Non-JSON stdout followed by immediate EOF surfaces the handshake diagnostic error.
		const bannerOnlyClient = spawnInlineScript(`
			process.stdout.write("not json at all\\nstill not json\\n", () => process.exit(0));
		`);
		try {
			await expect(bannerOnlyClient.initialize()).rejects.toThrow(
				/ACP stdout closed before JSON-RPC handshake; non-JSON stdout: not json at all \| still not json/,
			);
		} finally {
			await bannerOnlyClient.close();
		}
	});

	test("cancels only the targeted request while a concurrent model switch is in flight", async () => {
		const client = spawnInlineScript(`
			import { createInterface } from "node:readline";
			let first, second;
			const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
			for await (const line of createInterface({ input: process.stdin })) {
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					send({ id: msg.id, result: { protocolVersion: 1 } });
				} else if (msg.method === "session/set_model") {
					if (!first) first = msg;
					else {
						second = msg;
						send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "ready" } } });
					}
				} else if (msg.method === "$/cancel_request") {
					send({ id: first.id, result: { late: true } });
					send({ id: second.id, result: {
						targeted: msg.params.requestId === first.id, modelId: second.params.modelId,
					} });
				} else if (msg.method === "session/set_mode") {
					send({ id: msg.id, error: { code: -32800, message: "Cancelled by peer", data: { reason: "busy" } } });
				}
			}
		`);
		try {
			await client.initialize();
			const first = new AbortController();
			const second = new AbortController();
			client.onSessionUpdate(() => first.abort());
			const cancelled = client.setSessionModel({ sessionId: "s", modelId: "cancel" }, first.signal);
			const kept = client.setSessionModel({ sessionId: "s", modelId: "keep" }, second.signal);
			await expect(cancelled).rejects.toThrow(/aborted/);
			expect(await kept).toEqual({ targeted: true, modelId: "keep" });

			// A peer-initiated cancellation must retain its RPC error and data.
			const error = await client.setSessionMode({ sessionId: "s", modeId: "busy" }, second.signal).catch((e: unknown) => e);
			if (!(error instanceof AcpRpcError)) throw new Error("Expected an ACP error from the peer");
			expect(error.code).toBe(-32800);
			expect(error.data).toEqual({ reason: "busy" });
		} finally {
			await client.close();
		}
	});

	test("normalizes non-object JSON-RPC error payloads without coercing hostile shapes and keeps subsequent RPCs working", async () => {
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			function send(obj) {
				process.stdout.write(JSON.stringify(obj) + "\\n");
			}
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "malformed-err" } } });
					} else if (msg.method === "session/set_mode") {
						if (msg.params?.modeId === "hostile-array") {
							send({ jsonrpc: "2.0", id: msg.id, error: [{ toString: null, valueOf: null }] });
						} else if (msg.params?.modeId === "literal-string") {
							send({ jsonrpc: "2.0", id: msg.id, error: "literal failure" });
						} else if (msg.params?.modeId === "numeric") {
							send({ jsonrpc: "2.0", id: msg.id, error: 42 });
						} else {
							send({ jsonrpc: "2.0", id: msg.id, result: { ok: msg.params?.modeId } });
						}
					}
				}
			});
		`;

		const client = spawnInlineScript(script, []);
		try {
			await client.initialize();

			for (const [modeId, expectedMessage] of [
				["hostile-array", "Unknown JSON-RPC error"],
				["literal-string", "literal failure"],
				["numeric", "Unknown JSON-RPC error"],
			] as const) {
				let caught: unknown;
				try {
					await client.setSessionMode({ sessionId: "s-1", modeId });
				} catch (err) {
					caught = err;
				}
				expect(caught instanceof AcpRpcError).toBe(true);
				expect((caught as AcpRpcError).code).toBe(-32603);
				expect((caught as AcpRpcError).message).toBe(expectedMessage);

				// Connection must remain healthy and serve the next RPC after each malformed error.
				expect(await client.setSessionMode({ sessionId: "s-1", modeId: `after-${modeId}` })).toEqual({
					ok: `after-${modeId}`,
				});
			}
		} finally {
			await client.close();
		}
	});

	test("removes drain and close listeners after repeated backpressure cycles without leaking", async () => {
		type AnyListener = ((...args: never[]) => void) | (() => void) | ((err: Error) => void);
		const createMockStreams = (writeMode: () => "backpressure" | "sync-error") => {
			const listeners = new Map<string, Set<AnyListener>>();
			const onceFlags = new WeakSet<AnyListener>();
			let writeWaiter = Promise.withResolvers<void>();
			const add = (event: string, fn: AnyListener, once: boolean) => {
				let set = listeners.get(event);
				if (!set) {
					set = new Set();
					listeners.set(event, set);
				}
				if (once) onceFlags.add(fn);
				set.add(fn);
			};
			const remove = (event: string, fn: AnyListener) => {
				listeners.get(event)?.delete(fn);
			};
			const emit = (event: string) => {
				const set = listeners.get(event);
				if (!set) return;
				for (const fn of [...set]) {
					if (onceFlags.has(fn)) set.delete(fn);
					(fn as () => void)();
				}
			};
			const listenerCount = (event: string) => listeners.get(event)?.size ?? 0;
			const waitWrite = async () => {
				await writeWaiter.promise;
				writeWaiter = Promise.withResolvers<void>();
			};

			const input: ReadableStreamLike = {
				on() {
					return this;
				},
				once() {
					return this;
				},
			};
			const output: WritableStreamLike = {
				write(_chunk, cb) {
					writeWaiter.resolve();
					if (writeMode() === "sync-error") {
						cb?.(new Error("sync write failure"));
						return false;
					}
					return false;
				},
				end() {
					return this;
				},
				on(event: string, fn: AnyListener) {
					add(event, fn, false);
					return this;
				},
				once(event: string, fn: AnyListener) {
					add(event, fn, true);
					return this;
				},
				removeListener(event: string, fn: AnyListener) {
					remove(event, fn);
					return this;
				},
			};
			return { input, output, emit, listenerCount, waitWrite };
		};

		// 1. Repeated write() => false + drain cycles return both drain and close listener counts to 0.
		const drainMock = createMockStreams(() => "backpressure");
		const drainTransport = new ChildProcessAcpTransport({ input: drainMock.input, output: drainMock.output });
		const drainWriter = drainTransport.stream.writable.getWriter();
		try {
			expect(drainMock.listenerCount("drain")).toBe(0);
			expect(drainMock.listenerCount("close")).toBe(0);

			for (let i = 0; i < 20; i++) {
				const pendingWrite = drainWriter.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `s-${i}` } });
				await drainMock.waitWrite();
				expect(drainMock.listenerCount("drain")).toBe(1);
				expect(drainMock.listenerCount("close")).toBe(1);
				drainMock.emit("drain");
				await pendingWrite;
				expect(drainMock.listenerCount("drain")).toBe(0);
				expect(drainMock.listenerCount("close")).toBe(0);
			}

			// Close while draining removes the unused drain listener too.
			const interruptedWrite = drainWriter.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s-close" } });
			await drainMock.waitWrite();
			expect(drainMock.listenerCount("drain")).toBe(1);
			expect(drainMock.listenerCount("close")).toBe(1);
			drainMock.emit("close");
			await expect(interruptedWrite).rejects.toThrow(/closed while draining/);
			expect(drainMock.listenerCount("drain")).toBe(0);
			expect(drainMock.listenerCount("close")).toBe(0);
		} finally {
			drainWriter.releaseLock();
			drainTransport.close();
		}

		// 2. Synchronous error callback while returning false never leaves drain/close listeners behind.
		const errMock = createMockStreams(() => "sync-error");
		const errTransport = new ChildProcessAcpTransport({ input: errMock.input, output: errMock.output });
		const errWriter = errTransport.stream.writable.getWriter();
		try {
			await expect(
				errWriter.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s-err" } }),
			).rejects.toThrow(/sync write failure/);
			expect(errMock.listenerCount("drain")).toBe(0);
			expect(errMock.listenerCount("close")).toBe(0);
		} finally {
			errWriter.releaseLock();
			errTransport.close();
		}
	});
});

class TestEventStream implements AssistantMessageEventStream {
	readonly #queue: AssistantMessageEvent[] = [];
	readonly #waiters: Array<(res: IteratorResult<AssistantMessageEvent>) => void> = [];
	readonly #resultPromise = Promise.withResolvers<AssistantMessage>();
	#done = false;
	#finalMessage: AssistantMessage | undefined;

	get done(): boolean {
		return this.#done;
	}

	push(event: AssistantMessageEvent): void {
		if (this.#done) return;
		if (event.type === "done") this.#finalMessage = event.message;
		if (event.type === "error") this.#finalMessage = event.error;
		const waiter = this.#waiters.shift();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.#queue.push(event);
		}
	}

	end(result?: AssistantMessage): void {
		if (this.#done) return;
		this.#done = true;
		const finalMsg = result ?? this.#finalMessage;
		if (finalMsg) this.#resultPromise.resolve(finalMsg);
		while (this.#waiters.length > 0) {
			this.#waiters.shift()!({ value: undefined, done: true });
		}
	}

	result(): Promise<AssistantMessage> {
		return this.#resultPromise.promise;
	}

	[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		return {
			next: (): Promise<IteratorResult<AssistantMessageEvent>> => {
				if (this.#queue.length > 0) {
					return Promise.resolve({ value: this.#queue.shift()!, done: false });
				}
				if (this.#done) {
					return Promise.resolve({ value: undefined, done: true });
				}
				const { promise, resolve } = Promise.withResolvers<IteratorResult<AssistantMessageEvent>>();
				this.#waiters.push(resolve);
				return promise;
			},
		};
	}
}

function makeTestModel(id = "mock-1"): Model {
	return {
		id,
		name: id,
		api: "acp",
		provider: "test-acp",
		baseUrl: "acp://test-acp",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 16_000,
	};
}

function makeHost(script: string, sessionId?: string): AcpSessionHost {
	return new AcpSessionHost({
		serverId: "test-acp",
		config: {
			command: BUN_BIN,
			args: ["-e", script],
			env: { ...process.env, BUN_BE_BUN: "1" },
		},
		agentDir: os.tmpdir(),
		sessionId,
	});
}

function makeWriter(model = makeTestModel()): StepWriter {
	return new StepWriter(model, new TestEventStream(), defaultCalculateCost);
}

function extractWriterText(writer: StepWriter): string {
	return writer.output.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("");
}

describe("AcpSessionHost close capability and releaseForReuse", () => {
	test("reuses a clean tool-free host after confirmed close, resets state, and rejects late owned calls", async () => {
		const script = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let sessionSeq = 0;
			let closeCount = 0;
			let setConfigCount = 0;
			let nextId = 100;
			const pending = new Map();
			function send(obj) {
				process.stdout.write(JSON.stringify(obj) + "\\n");
			}
			function askPerm(sessionId, toolCall) {
				const { promise, resolve } = Promise.withResolvers();
				const id = nextId++;
				pending.set(id, resolve);
				send({
					jsonrpc: "2.0",
					id,
					method: "session/request_permission",
					params: {
						sessionId,
						toolCall,
						options: [
							{ optionId: "ok_once", name: "Allow", kind: "allow_once" },
							{ optionId: "no_once", name: "Deny", kind: "reject_once" },
						],
					},
				});
				return promise;
			}
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.id && pending.has(msg.id)) {
						const resolve = pending.get(msg.id);
						pending.delete(msg.id);
						resolve(msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? "unknown");
					} else if (msg.method === "initialize") {
						send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
					} else if (msg.method === "session/new") {
						const sid = "sess-" + (++sessionSeq);
						const configOptions = sid === "sess-1"
							? [{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }]
							: [];
						send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
					} else if (msg.method === "session/set_config_option") {
						setConfigCount++;
						send({ jsonrpc: "2.0", id: msg.id, result: {} });
					} else if (msg.method === "session/close") {
						closeCount++;
						send({ jsonrpc: "2.0", id: msg.id, result: {} });
					} else if (msg.method === "session/prompt") {
						const sid = msg.params.sessionId;
						void (async () => {
							let latePerm = "skip";
							let lateOldPerm = "skip";
							if (sid === "sess-2") {
								send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LEAKED" } } } });
								lateOldPerm = await askPerm("sess-1", { toolCallId: "tc_old", title: "mcp__omp__read" });
								latePerm = await askPerm(sid, { toolCallId: "tc_late", title: "mcp__omp__read" });
							}
							send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ pid: process.pid, sid, closeCount, setConfigCount, lateOldPerm, latePerm }) } } } });
							send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
						})();
					}
				}
			});
		`;

		const model = makeTestModel();
		const seenEffortMappings: Array<unknown> = [];
		const host = new AcpSessionHost({
			serverId: "test-acp",
			config: {
				command: BUN_BIN,
				args: ["-e", script],
				env: { ...process.env, BUN_BE_BUN: "1" },
			},
			agentDir: os.tmpdir(),
			onMetadataUpdate: meta => seenEffortMappings.push(meta.effortMapping),
		});
		try {
			const w1 = makeWriter(model);
			await host.runStep(
				model,
				{ messages: [{ role: "user", content: "turn 1", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir(), reasoning: "low" },
				w1,
			);
			expect(w1.output.stopReason).toBe("stop");
			expect(host.activeSessionId).toBe("sess-1");
			expect(host.ledger).toBeDefined();

			const firstPayload = JSON.parse(extractWriterText(w1)) as {
				pid: number;
				sid: string;
				closeCount: number;
				setConfigCount: number;
				lateOldPerm: string;
				latePerm: string;
			};
			expect(firstPayload.sid).toBe("sess-1");
			expect(firstPayload.closeCount).toBe(0);
			expect(firstPayload.setConfigCount).toBe(1);
			expect(seenEffortMappings[0]).toBeDefined();

			expect(await host.releaseForReuse()).toBe(true);
			expect(host.ledger).toBeUndefined();
			expect(host.activeSessionId).toBeUndefined();
			expect(host.hasLiveProcess).toBe(true);
			expect(await host.releaseForReuse()).toBe(false);

			const w2 = makeWriter(model);
			await host.runStep(
				model,
				{ messages: [{ role: "user", content: "turn 2", timestamp: 2 }], tools: [] },
				{ cwd: os.tmpdir(), reasoning: "low" },
				w2,
			);
			expect(w2.output.stopReason).toBe("stop");
			const secondText = extractWriterText(w2);
			expect(secondText).not.toContain("LEAKED");
			const secondPayload = JSON.parse(secondText) as {
				pid: number;
				sid: string;
				closeCount: number;
				setConfigCount: number;
				lateOldPerm: string;
				latePerm: string;
			};
			expect(secondPayload.pid).toBe(firstPayload.pid);
			expect(secondPayload.sid).toBe("sess-2");
			expect(secondPayload.closeCount).toBe(1);
			expect(secondPayload.setConfigCount).toBe(1);
			expect(seenEffortMappings[1]).toBeUndefined();
			expect(secondPayload.lateOldPerm).toBe("no_once");
			expect(secondPayload.latePerm).toBe("no_once");
		} finally {
			await host.dispose();
		}
	});
	test("rejects releaseForReuse for unsafe states and skips close RPC on unadvertised capability", async () => {
		const unsupportedScript = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let closeCount = 0;
			let sessionSeq = 0;
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "u-" + (++sessionSeq) } }) + "\\n");
					} else if (msg.method === "session/close") {
						closeCount++;
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
					} else if (msg.method === "session/prompt") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ pid: process.pid, closeCount }) } } } }) + "\\n");
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
					}
				}
			});
		`;

		const model = makeTestModel();
		const unsupportedHost = makeHost(unsupportedScript);
		try {
			const w1 = makeWriter(model);
			await unsupportedHost.runStep(
				model,
				{ messages: [{ role: "user", content: "one", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				w1,
			);
			const p1 = JSON.parse(extractWriterText(w1) || "{}") as { pid: number; closeCount: number };
			expect(await unsupportedHost.releaseForReuse()).toBe(false);

			const w2 = makeWriter(model);
			await unsupportedHost.runStep(
				model,
				{ messages: [{ role: "user", content: "different", timestamp: 2 }], tools: [] },
				{ cwd: os.tmpdir() },
				w2,
			);
			const p2 = JSON.parse(extractWriterText(w2) || "{}") as { pid: number; closeCount: number };
			expect(p2.pid).not.toBe(p1.pid);
			expect(p2.closeCount).toBe(0);
		} finally {
			await unsupportedHost.dispose();
		}

		const supportedScript = `
			process.stdin.setEncoding("utf8");
			let buf = "";
			let sessionSeq = 0;
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } }) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + (++sessionSeq) } }) + "\\n");
					} else if (msg.method === "session/close") {
						if (msg.params?.sessionId === "s-hang") {
							// Never reply to test close timeout / epoch change.
						} else {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
						}
					} else if (msg.method === "session/prompt") {
						const text = msg.params.prompt.map(block => block.text ?? "").join(" ");
						if (text.includes("MAX_TOKENS")) {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "max_tokens" } }) + "\\n");
						} else if (text.includes("PROMPT_ERR")) {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "boom" } }) + "\\n");
						} else if (text.includes("HOLD_PROMPT")) {
							// Intentionally remain pending until disposed.
						} else {
							process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
						}
					}
				}
			});
		`;

		const retained = makeHost(supportedScript, "retained-1");
		try {
			await retained.runStep(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			expect(await retained.releaseForReuse()).toBe(false);
		} finally {
			await retained.dispose();
		}

		const sampleTool: Tool = { name: "read", description: "Read", parameters: { type: "object" } };
		const toolHost = makeHost(supportedScript);
		try {
			await toolHost.runStep(
				model,
				{ messages: [{ role: "user", content: "with tool", timestamp: 1 }], tools: [sampleTool] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			expect(await toolHost.releaseForReuse()).toBe(false);
			await toolHost.runStep(
				model,
				{ messages: [{ role: "user", content: "without tool", timestamp: 2 }], tools: [] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			expect(await toolHost.releaseForReuse()).toBe(false);
		} finally {
			await toolHost.dispose();
		}

		const dirtyHost = makeHost(supportedScript);
		try {
			const w = makeWriter(model);
			await dirtyHost.runStep(
				model,
				{ messages: [{ role: "user", content: "MAX_TOKENS", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				w,
			);
			expect(w.output.stopReason).toBe("length");
			expect(await dirtyHost.releaseForReuse()).toBe(false);
		} finally {
			await dirtyHost.dispose();
		}

		const errHost = makeHost(supportedScript);
		try {
			const w = makeWriter(model);
			await errHost.runStep(
				model,
				{ messages: [{ role: "user", content: "PROMPT_ERR", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				w,
			);
			expect(w.output.stopReason).toBe("error");
			expect(await errHost.releaseForReuse()).toBe(false);
		} finally {
			await errHost.dispose();
		}

		const pendingHost = makeHost(supportedScript);
		try {
			const stepPromise = pendingHost.runStep(
				model,
				{ messages: [{ role: "user", content: "HOLD_PROMPT", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			expect(await pendingHost.releaseForReuse()).toBe(false);
			await pendingHost.dispose();
			await stepPromise;
			expect(await pendingHost.releaseForReuse()).toBe(false);
		} finally {
			await pendingHost.dispose();
		}

		const hangCloseScript = supportedScript.replace('msg.params?.sessionId === "s-hang"', "true");
		const timeoutHost = makeHost(hangCloseScript);
		try {
			await timeoutHost.runStep(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			// Exercises real closeSession default deadline timeout against a hanging subprocess.
			expect(await timeoutHost.releaseForReuse()).toBe(false);
			expect(timeoutHost.hasLiveProcess).toBe(false);
		} finally {
			await timeoutHost.dispose();
		}

		const epochHost = makeHost(hangCloseScript);
		try {
			await epochHost.runStep(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
				{ cwd: os.tmpdir() },
				makeWriter(model),
			);
			const releasePromise = epochHost.releaseForReuse();
			await epochHost.closeActiveProcess();
			expect(await releasePromise).toBe(false);
		} finally {
			await epochHost.dispose();
		}
	});
});
