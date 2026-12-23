import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import type { Tool } from "@oh-my-pi/pi-ai";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, McpToolBridge, type ParkedToolCall } from "../src/mcp/bridge";
import { isPlainRecord } from "../src/config/schema";
import { toMcpTool } from "../src/mcp/schema";

const SAMPLE_TOOLS: Tool[] = [
	{
		name: "read",
		description: "Read a file",
		parameters: {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "grep",
		description: "Search text",
		parameters: {
			toJsonSchema: () => ({
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "object",
				properties: { pattern: { type: "string" } },
				required: ["pattern"],
			}),
		},
	},
];

describe("toMcpTool schema normalization", () => {
	test("strips $schema, supports ArkType-style toJsonSchema, and guarantees object properties", () => {
		const readTool = toMcpTool(SAMPLE_TOOLS[0]!);
		expect(readTool.name).toBe("read");
		expect(readTool.inputSchema.$schema).toBeUndefined();
		expect(readTool.inputSchema.type).toBe("object");
		expect(readTool.inputSchema.required).toEqual(["path"]);
		expect(readTool.inputSchema.additionalProperties).toBe(false);

		const grepTool = toMcpTool(SAMPLE_TOOLS[1]!);
		expect(grepTool.inputSchema.$schema).toBeUndefined();
		expect(grepTool.inputSchema.properties).toEqual({ pattern: { type: "string" } });

		const emptyTool = toMcpTool({ name: "ping", description: "Ping", parameters: {} });
		expect(emptyTool.inputSchema).toEqual({ type: "object", properties: {} });
	});
});

describe("McpToolBridge HTTP transport", () => {
	test("enforces Bearer auth, handles 405/202, unknown tools, invalid args, and coalesces parallel tool calls", async () => {
		const bridge = new McpToolBridge({ coalesceMs: 10 });
		bridge.setTools(SAMPLE_TOOLS);
		const spec = await bridge.startHttp();
		expect("type" in spec && spec.type === "http").toBe(true);
		if (!("type" in spec)) throw new Error("expected http spec");

		const authHeader = spec.headers?.[0]?.value ?? "";
		const post = (body: unknown, auth = authHeader) =>
			fetch(spec.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(auth ? { Authorization: auth } : {}),
				},
				body: JSON.stringify(body),
			});

		try {
			// Unauthorized rejected
			const unauth = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, "Bearer wrong");
			expect(unauth.status).toBe(401);

			// GET SSE probe returns 405
			const getRes = await fetch(spec.url, { method: "GET", headers: { Authorization: authHeader } });
			expect(getRes.status).toBe(405);

			// initialize
			const initRes = await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json();
			expect(initRes.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
			expect(initRes.result.serverInfo.name).toBe(MCP_SERVER_NAME);

			// notifications/initialized -> 202
			const notifRes = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
			expect(notifRes.status).toBe(202);

			// tools/list
			const listRes = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
			expect(listRes.result.tools.map((t: { name: string }) => t.name)).toEqual(["read", "grep"]);

			// Unknown tool returns isError without parking
			const unknownRes = await (
				await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bash", arguments: {} } })
			).json();
			expect(unknownRes.result.isError).toBe(true);
			expect(unknownRes.result.content[0].text).toContain("not available");
			expect(bridge.hasParkedCalls()).toBe(false);

			// Non-object arguments returns isError without parking
			const badArgsRes = await (
				await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read", arguments: ["bad"] } })
			).json();
			expect(badArgsRes.result.isError).toBe(true);
			expect(badArgsRes.result.content[0].text).toContain("JSON object");

			// Coalesce two concurrent tools/call requests into one batch
			const batchPromise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batchPromise.resolve(batch));

			const call1Promise = post({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "read", arguments: { path: "a.txt" } },
			});
			const call2Promise = post({
				jsonrpc: "2.0",
				id: 11,
				method: "tools/call",
				params: { name: "grep", arguments: { pattern: "hello" } },
			});

			const batch = await batchPromise.promise;
			expect(batch.length).toBe(2);
			expect(batch.map(c => c.name).sort()).toEqual(["grep", "read"]);

			for (const call of batch) {
				const resolved = bridge.resolveCall(call.callId, {
					content: [{ type: "text", text: `ok:${call.name}` }],
				});
				expect(resolved).toBe(true);
			}

			const [res1, res2] = await Promise.all([call1Promise.then(r => r.json()), call2Promise.then(r => r.json())]);
			expect(res1.result.content[0].text).toBe("ok:read");
			expect(res2.result.content[0].text).toBe("ok:grep");
		} finally {
			await bridge.close();
		}
	});

	test("augments hashline edit input.description over HTTP tools/list without mutating inputs or duplicating", async () => {
		const hashlineDesc = "Hashline patches existing files. Each file: [PATH#TAG]. PUT N.=M:";
		const explicitDoc = "Patch instructions for the target files.";
		const makeTool = (name: string, description: string, input: Record<string, unknown>, extra = {}) =>
			({ name, description, parameters: { type: "object", properties: { input }, required: ["input"], ...extra } }) as Tool;
		const hashlineEdit = makeTool("edit", hashlineDesc, { type: "string", description: explicitDoc, minLength: 1 }, { $schema: "https://json-schema.org/draft/2020-12/schema", additionalProperties: false });
		const nonEditTool = makeTool("note", hashlineDesc, { type: "string", description: "Plain note body." });
		const plainEdit = makeTool("edit", "Replaces exact text snippets in existing files.", { type: "string", description: "Exact replacement payload." });
		const nonStringEdit = makeTool("edit", hashlineDesc, { type: "number", description: "Numeric payload." });
		const originalSnapshot = structuredClone(hashlineEdit);
		const bridge = new McpToolBridge();
		const spec = await bridge.startHttp();
		if (!("type" in spec)) throw new Error("expected http spec");
		const auth = spec.headers?.[0]?.value ?? "";
		type ListedTool = { name: string; inputSchema: Record<string, unknown> };
		const list = async (id: number, tools: Tool[]): Promise<ListedTool[]> => {
			bridge.setTools(tools);
			const res = await postJson(spec.url, { jsonrpc: "2.0", id, method: "tools/list" }, auth);
			expect(res.status).toBe(200);
			return ((await res.json()) as { result: { tools: ListedTool[] } }).result.tools;
		};
		const inputOf = (tools: ListedTool[], name: string) =>
			(tools.find(t => t.name === name)!.inputSchema.properties as Record<string, Record<string, unknown>>).input!;
		try {
			const first = await list(1, [hashlineEdit, nonEditTool]);
			const edit1Schema = first.find(t => t.name === "edit")!.inputSchema;
			const edit1Input = inputOf(first, "edit");
			const edit1Desc = edit1Input.description as string;
			expect(edit1Desc).toContain(explicitDoc);
			expect(edit1Desc).toMatch(/\[[^\]\s]+#[0-9A-Fa-f]{4}\]/);
			expect(edit1Desc).toMatch(/PUT 3\.=3:\n\+[^\n]+/);
			expect(edit1Desc).toMatch(/PUT >5:\n\+[^\n]+/);
			expect(edit1Schema).toMatchObject({ type: "object", required: ["input"], additionalProperties: false });
			expect(edit1Schema.$schema).toBeUndefined();
			expect(edit1Input).toMatchObject({ type: "string", minLength: 1 });
			expect(hashlineEdit).toEqual(originalSnapshot);
			expect(inputOf(first, "note").description).toBe("Plain note body.");

			const second = await list(2, [hashlineEdit, nonEditTool]);
			expect(inputOf(second, "edit").description).toBe(edit1Desc);
			expect(hashlineEdit).toEqual(originalSnapshot);

			const third = await list(3, [plainEdit, nonEditTool]);
			expect(inputOf(third, "edit").description).toBe("Exact replacement payload.");

			const fourth = await list(4, [nonStringEdit]);
			expect(inputOf(fourth, "edit").description).toBe("Numeric payload.");
		} finally {
			await bridge.close();
		}
	});
});

describe("McpToolBridge stdio relay transport (BUN_BE_BUN=1)", () => {
	test("spawns stdio-relay.ts over Unix socket, parks tool calls, and cleans up socket file", async () => {
		const bridge = new McpToolBridge({ coalesceMs: 5 });
		bridge.setTools(SAMPLE_TOOLS);
		const spec = await bridge.startStdio();
		expect("command" in spec).toBe(true);
		if (!("command" in spec)) throw new Error("expected stdio spec");

		const sockPath = bridge.unixSocketPath!;
		expect(fs.existsSync(sockPath)).toBe(true);

		const childEnv: Record<string, string | undefined> = { ...process.env };
		for (const item of spec.env ?? []) {
			childEnv[item.name] = item.value;
		}

		const relay = spawn(spec.command, spec.args ?? [], {
			env: childEnv,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const responses = new Map<number, { resolve: (v: Record<string, unknown>) => void }>();
		let buf = "";
		relay.stdout?.on("data", chunk => {
			buf += chunk.toString();
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					const id = parsed.id as number;
					const waiter = responses.get(id);
					if (waiter) {
						responses.delete(id);
						waiter.resolve(parsed);
					}
				}
				nl = buf.indexOf("\n");
			}
		});

		const sendRpc = (id: number, method: string, params?: unknown) => {
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			responses.set(id, { resolve });
			relay.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
			return promise;
		};

		try {
			const init = await sendRpc(1, "initialize", {});
			expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("omp");

			const list = await sendRpc(2, "tools/list");
			expect((list.result as { tools: Array<{ name: string }> }).tools.map(t => t.name)).toEqual(["read", "grep"]);

			const batchPromise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batchPromise.resolve(batch));

			const callPromise = sendRpc(3, "tools/call", { name: "read", arguments: { path: "package.json" } });
			const batch = await batchPromise.promise;
			expect(batch.length).toBe(1);
			expect(batch[0]!.name).toBe("read");
			expect(batch[0]!.arguments).toEqual({ path: "package.json" });

			bridge.resolveCall(batch[0]!.callId, {
				content: [{ type: "text", text: "file-contents" }],
			});

			const callRes = await callPromise;
			expect((callRes.result as { content: Array<{ text: string }> }).content[0]!.text).toBe("file-contents");

			const exitPromise = Promise.withResolvers<number | null>();
			relay.once("exit", code => exitPromise.resolve(code));
			relay.stdin?.end();
			expect(await exitPromise.promise).toBe(0);
		} finally {
			relay.kill();
			await bridge.close();
		}

		expect(fs.existsSync(sockPath)).toBe(false);
	});
});

describe("McpToolBridge TCP NDJSON transport", () => {
	test("handles raw loopback NDJSON MCP and cancelPendingCalls", async () => {
		const bridge = new McpToolBridge({ coalesceMs: 5 });
		bridge.setTools(SAMPLE_TOOLS);
		const { port } = await bridge.startTcp();
		expect(port).toBeGreaterThan(0);

		const socket = net.createConnection({ host: "127.0.0.1", port });
		const pending = new Map<number, (msg: Record<string, unknown>) => void>();
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					const fn = pending.get(parsed.id as number);
					if (fn) {
						pending.delete(parsed.id as number);
						fn(parsed);
					}
				}
				nl = buf.indexOf("\n");
			}
		});

		const rpc = (id: number, method: string, params?: unknown) => {
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			pending.set(id, resolve);
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
			return promise;
		};

		try {
			const ping = await rpc(1, "ping");
			expect(ping.result).toEqual({});

			const batchPromise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batchPromise.resolve(batch));

			const callPromise = rpc(2, "tools/call", { name: "read", arguments: { path: "slow.txt" } });
			await batchPromise.promise;

			bridge.cancelPendingCalls("Turn aborted by user");
			const cancelled = await callPromise;
			expect((cancelled.result as { isError: boolean; content: Array<{ text: string }> }).isError).toBe(true);
			expect((cancelled.result as { content: Array<{ text: string }> }).content[0]!.text).toBe("Turn aborted by user");
		} finally {
			socket.destroy?.();
			await bridge.close();
		}
	});
});

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await sleep(10);
	}
}

function postJson(url: string, body: unknown, auth?: string) {
	return fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(auth !== undefined ? { Authorization: auth } : {}),
		},
		body: JSON.stringify(body),
	});
}

function parseSseJson(frame: string): Record<string, unknown> {
	const dataLines = frame
		.split("\n")
		.filter(line => line.startsWith("data:"))
		.map(line => line.slice(5).trimStart());
	return JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
}

interface SseClient {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly events: string[];
	readonly closed: Promise<void>;
	waitForEvents(count: number, timeoutMs?: number): Promise<string[]>;
	pause(): void;
	destroy(): void;
}

async function openRawSse(urlStr: string, options: { auth?: string; accept?: string } = {}): Promise<SseClient> {
	const parsed = new URL(urlStr);
	const host = parsed.hostname;
	const port = Number(parsed.port);
	const socket = net.createConnection({ host, port });
	const headersPromise = Promise.withResolvers<{ status: number; headers: Record<string, string> }>();
	const closedPromise = Promise.withResolvers<void>();

	const events: string[] = [];
	const waiters: Array<{ count: number; resolve: (ev: string[]) => void }> = [];
	let rawBuf = "";
	let wireBuf = "";
	let chunked = false;
	let headersParsed = false;

	const flushWaiters = () => {
		for (let i = waiters.length - 1; i >= 0; i--) {
			const waiter = waiters[i]!;
			if (events.length >= waiter.count) {
				waiters.splice(i, 1);
				waiter.resolve(events.slice(0, waiter.count));
			}
		}
	};

	const decodeChunked = (text: string): string => {
		wireBuf += text;
		let decoded = "";
		while (true) {
			const crlf = wireBuf.indexOf("\r\n");
			if (crlf < 0) break;
			const sizeHex = wireBuf.slice(0, crlf).split(";")[0]!.trim();
			const size = Number.parseInt(sizeHex, 16);
			if (!Number.isFinite(size) || size < 0) break;
			if (size === 0) {
				wireBuf = "";
				break;
			}
			const chunkStart = crlf + 2;
			const chunkEnd = chunkStart + size;
			if (wireBuf.length < chunkEnd + 2) break;
			decoded += wireBuf.slice(chunkStart, chunkEnd);
			wireBuf = wireBuf.slice(chunkEnd + 2);
		}
		return decoded;
	};

	const processBody = (chunkText: string) => {
		rawBuf += chunkText.replace(/\r\n/g, "\n");
		let sep = rawBuf.indexOf("\n\n");
		while (sep >= 0) {
			const frame = rawBuf.slice(0, sep);
			rawBuf = rawBuf.slice(sep + 2);
			if (frame.length > 0) {
				events.push(frame);
				flushWaiters();
			}
			sep = rawBuf.indexOf("\n\n");
		}
	};

	socket.on("data", chunk => {
		const text = typeof chunk === "string" ? chunk : chunk.toString();
		if (!headersParsed) {
			rawBuf += text;
			const headerEnd = rawBuf.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const headerBlock = rawBuf.slice(0, headerEnd);
			const rest = rawBuf.slice(headerEnd + 4);
			rawBuf = "";
			headersParsed = true;
			const lines = headerBlock.split("\r\n");
			const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(lines[0] ?? "");
			const status = statusMatch ? Number(statusMatch[1]) : 0;
			const headers: Record<string, string> = {};
			for (let i = 1; i < lines.length; i++) {
				const line = lines[i]!;
				const colon = line.indexOf(":");
				if (colon > 0) {
					headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
				}
			}
			chunked = (headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked");
			headersPromise.resolve({ status, headers });
			if (rest.length > 0) {
				processBody(chunked ? decodeChunked(rest) : rest);
			}
		} else {
			processBody(chunked ? decodeChunked(text) : text);
		}
	});

	socket.on("error", err => {
		if (!headersParsed) headersPromise.reject(err);
		closedPromise.resolve();
	});
	socket.on("close", () => {
		if (!headersParsed) headersPromise.reject(new Error("Connection closed before response headers"));
		closedPromise.resolve();
	});

	const reqLines = [
		`GET ${parsed.pathname} HTTP/1.1`,
		`Host: ${host}:${port}`,
		"Connection: keep-alive",
	];
	if (options.auth !== undefined) reqLines.push(`Authorization: ${options.auth}`);
	if (options.accept !== undefined) reqLines.push(`Accept: ${options.accept}`);
	socket.write(`${reqLines.join("\r\n")}\r\n\r\n`);

	const parsedHeaders = await headersPromise.promise;
	return {
		status: parsedHeaders.status,
		headers: parsedHeaders.headers,
		events,
		closed: closedPromise.promise,
		waitForEvents: (count: number, timeoutMs = 1500) => {
			if (events.length >= count) {
				return Promise.resolve(events.slice(0, count));
			}
			const { promise, resolve, reject } = Promise.withResolvers<string[]>();
			const timer = setTimeout(() => {
				const idx = waiters.findIndex(w => w.resolve === resolve);
				if (idx >= 0) waiters.splice(idx, 1);
				reject(new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`));
			}, timeoutMs);
			timer.unref?.();
			waiters.push({
				count,
				resolve: ev => {
					clearTimeout(timer);
					resolve(ev);
				},
			});
			return promise;
		},
		pause: () => socket.pause?.(),
		destroy: () => socket.destroy?.(),
	};
}

async function openTcpRpc(port: number) {
	const socket = net.createConnection({ host: "127.0.0.1", port });
	const pending = new Map<number, (msg: Record<string, unknown>) => void>();
	let buf = "";
	socket.on("data", chunk => {
		buf += chunk.toString();
		let nl = buf.indexOf("\n");
		while (nl >= 0) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (line) {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				const fn = pending.get(parsed.id as number);
				if (fn) {
					pending.delete(parsed.id as number);
					fn(parsed);
				}
			}
			nl = buf.indexOf("\n");
		}
	});
	return {
		rpc: (id: number, method: string, params?: unknown) => {
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			pending.set(id, resolve);
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
			return promise;
		},
		close: () => socket.destroy?.(),
	};
}

describe("McpToolBridge liveToolUpdates and mcpToolMeta", () => {
	test("listChanged is opt-in and HTTP-only, and GET preserves 405 when disabled", async () => {
		const disabledBridge = new McpToolBridge({ liveToolUpdates: false });
		disabledBridge.setTools(SAMPLE_TOOLS);
		const disabledSpec = await disabledBridge.startHttp();
		if (!("type" in disabledSpec)) throw new Error("expected http spec");
		const disabledAuth = disabledSpec.headers?.[0]?.value ?? "";

		const liveBridge = new McpToolBridge({ liveToolUpdates: true });
		liveBridge.setTools(SAMPLE_TOOLS);
		const liveSpec = await liveBridge.startHttp();
		if (!("type" in liveSpec)) throw new Error("expected http spec");
		const liveAuth = liveSpec.headers?.[0]?.value ?? "";
		const { port } = await liveBridge.startTcp();
		const tcpClient = await openTcpRpc(port);
		const stdioSpec = await liveBridge.startStdio();
		if (!("command" in stdioSpec)) throw new Error("expected stdio spec");
		const childEnv: Record<string, string | undefined> = { ...process.env };
		for (const item of stdioSpec.env ?? []) childEnv[item.name] = item.value;
		const relay = spawn(stdioSpec.command, stdioSpec.args ?? [], {
			env: childEnv,
			stdio: ["pipe", "pipe", "pipe"],
		});

		try {
			const disabledInit = await (
				await postJson(disabledSpec.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, disabledAuth)
			).json();
			expect(disabledInit.result.capabilities.tools).toEqual({});

			const disabledGet = await fetch(disabledSpec.url, {
				method: "GET",
				headers: { Authorization: disabledAuth, Accept: "text/event-stream" },
			});
			expect(disabledGet.status).toBe(405);
			expect(disabledGet.headers.get("allow")).toBe("POST");
			expect(disabledBridge.hasToolSubscribers).toBe(false);

			const liveHttpInit = await (
				await postJson(liveSpec.url, { jsonrpc: "2.0", id: 2, method: "initialize", params: {} }, liveAuth)
			).json();
			expect(liveHttpInit.result.capabilities.tools).toEqual({ listChanged: true });

			const tcpInit = await tcpClient.rpc(3, "initialize", {});
			const tcpResult = isPlainRecord(tcpInit.result) ? tcpInit.result : undefined;
			const tcpCaps = tcpResult && isPlainRecord(tcpResult.capabilities) ? tcpResult.capabilities : undefined;
			expect(tcpCaps?.tools).toEqual({});

			const stdioInitPromise = Promise.withResolvers<Record<string, unknown>>();
			let stdioBuf = "";
			relay.stdout?.on("data", chunk => {
				stdioBuf += chunk.toString();
				const nl = stdioBuf.indexOf("\n");
				if (nl >= 0) {
					stdioInitPromise.resolve(JSON.parse(stdioBuf.slice(0, nl)) as Record<string, unknown>);
				}
			});
			relay.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: {} })}\n`);
			const stdioInit = await stdioInitPromise.promise;
			const stdioResult = isPlainRecord(stdioInit.result) ? stdioInit.result : undefined;
			const stdioCaps = stdioResult && isPlainRecord(stdioResult.capabilities) ? stdioResult.capabilities : undefined;
			expect(stdioCaps?.tools).toEqual({});
		} finally {
			tcpClient.close();
			relay.kill();
			await disabledBridge.close();
			await liveBridge.close();
		}
	});

	test("passes cloned optional mcpToolMeta as _meta on tools/list and omits when absent or empty", async () => {
		const nestedMeta = { tier: 1 };
		const sourceMeta: Record<string, unknown> = { source: "omp", nested: nestedMeta };
		const withMeta = new McpToolBridge({ mcpToolMeta: sourceMeta });
		nestedMeta.tier = 999;
		withMeta.setTools(SAMPLE_TOOLS);
		const withMetaSpec = await withMeta.startHttp();
		if (!("type" in withMetaSpec)) throw new Error("expected http spec");
		const withMetaAuth = withMetaSpec.headers?.[0]?.value ?? "";

		const emptyMeta = new McpToolBridge({ mcpToolMeta: {} });
		emptyMeta.setTools(SAMPLE_TOOLS);
		const emptyMetaSpec = await emptyMeta.startHttp();
		if (!("type" in emptyMetaSpec)) throw new Error("expected http spec");
		const emptyMetaAuth = emptyMetaSpec.headers?.[0]?.value ?? "";

		const noMeta = new McpToolBridge();
		noMeta.setTools(SAMPLE_TOOLS);
		const noMetaSpec = await noMeta.startHttp();
		if (!("type" in noMetaSpec)) throw new Error("expected http spec");
		const noMetaAuth = noMetaSpec.headers?.[0]?.value ?? "";

		try {
			const metaList = await (
				await postJson(withMetaSpec.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, withMetaAuth)
			).json();
			expect(metaList.result.tools[0]._meta).toEqual({ source: "omp", nested: { tier: 1 } });
			expect(metaList.result.tools[1]._meta).toEqual({ source: "omp", nested: { tier: 1 } });

			const emptyList = await (
				await postJson(emptyMetaSpec.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, emptyMetaAuth)
			).json();
			expect(Object.hasOwn(emptyList.result.tools[0], "_meta")).toBe(false);

			const plainList = await (
				await postJson(noMetaSpec.url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, noMetaAuth)
			).json();
			expect(Object.hasOwn(plainList.result.tools[0], "_meta")).toBe(false);
		} finally {
			await withMeta.close();
			await emptyMeta.close();
			await noMeta.close();
		}
	});

	test("enforces auth, Accept text/event-stream, max 8 subscribers, and cleanup on disconnect and close", async () => {
		const bridge = new McpToolBridge({ liveToolUpdates: true });
		bridge.setTools(SAMPLE_TOOLS);
		const spec = await bridge.startHttp();
		if (!("type" in spec)) throw new Error("expected http spec");
		const auth = spec.headers?.[0]?.value ?? "";
		const subscribers: SseClient[] = [];

		try {
			const unauth = await fetch(spec.url, {
				method: "GET",
				headers: { Accept: "text/event-stream" },
			});
			expect(unauth.status).toBe(401);
			expect(bridge.hasToolSubscribers).toBe(false);

			for (const accept of [undefined, "application/json", "*/*", "text/event-stream;q=0"]) {
				const badAccept = await fetch(spec.url, {
					method: "GET",
					headers: {
						Authorization: auth,
						...(accept !== undefined ? { Accept: accept } : {}),
					},
				});
				expect(badAccept.status).toBe(406);
			}
			expect(bridge.hasToolSubscribers).toBe(false);

			const del = await fetch(spec.url, {
				method: "DELETE",
				headers: { Authorization: auth },
			});
			expect(del.status).toBe(405);
			expect(del.headers.get("allow")).toBe("GET, POST");

			for (let i = 0; i < 8; i++) {
				const accept = i === 0 ? "application/json, text/event-stream; charset=utf-8" : "text/event-stream";
				const client = await openRawSse(spec.url, { auth, accept });
				expect(client.status).toBe(200);
				expect(client.headers["content-type"]).toContain("text/event-stream");
				subscribers.push(client);
			}
			expect(bridge.hasToolSubscribers).toBe(true);

			const overflow = await fetch(spec.url, {
				method: "GET",
				headers: { Authorization: auth, Accept: "text/event-stream" },
			});
			expect(overflow.status).toBe(429);

			subscribers.shift()!.destroy();
			const deadline = Date.now() + 1500;
			let replacement: SseClient | undefined;
			while (Date.now() < deadline) {
				const attempt = await openRawSse(spec.url, { auth, accept: "text/event-stream" });
				if (attempt.status === 200) {
					replacement = attempt;
					break;
				}
				attempt.destroy();
				await sleep(10);
			}
			expect(replacement).toBeDefined();
			subscribers.push(replacement!);

			await bridge.close();
			expect(bridge.hasToolSubscribers).toBe(false);
			await Promise.all(subscribers.map(client => client.closed));
		} finally {
			for (const client of subscribers) client.destroy();
			await bridge.close();
		}
	});

	test("emits exactly on effective tool list changes (including description and _meta), isolates subscribers, and tolerates slow clients", async () => {
		const bridgeA = new McpToolBridge({
			liveToolUpdates: true,
			mcpToolMeta: { origin: "bridge-a" },
		});
		const bridgeB = new McpToolBridge({
			liveToolUpdates: true,
			mcpToolMeta: { origin: "bridge-b" },
		});

		bridgeA.setTools([
			{
				name: "read",
				description: "Read v1",
				parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
			},
			{
				name: "grep",
				description: "Search text",
				parameters: { type: "object", properties: { pattern: { type: "string" } } },
			},
		]);
		bridgeB.setTools(SAMPLE_TOOLS);

		const specA = await bridgeA.startHttp();
		const specB = await bridgeB.startHttp();
		if (!("type" in specA) || !("type" in specB)) throw new Error("expected http specs");
		const authA = specA.headers?.[0]?.value ?? "";
		const authB = specB.headers?.[0]?.value ?? "";

		const subA1 = await openRawSse(specA.url, { auth: authA, accept: "text/event-stream" });
		const subA2 = await openRawSse(specA.url, { auth: authA, accept: "text/event-stream" });
		const slowA = await openRawSse(specA.url, { auth: authA, accept: "text/event-stream" });
		const subB = await openRawSse(specB.url, { auth: authB, accept: "text/event-stream" });
		slowA.pause();

		try {
			// Same effective list with reordered JSON object keys -> no notification.
			bridgeA.setTools([
				{
					name: "read",
					description: "Read v1",
					parameters: { properties: { b: { type: "number" }, a: { type: "string" } }, type: "object" },
				},
				{
					name: "grep",
					description: "Search text",
					parameters: { properties: { pattern: { type: "string" } }, type: "object" },
				},
			]);
			await sleep(40);
			expect(subA1.events.length).toBe(0);
			expect(subA2.events.length).toBe(0);

			// Description change -> emits exactly one notification.
			bridgeA.setTools([
				{
					name: "read",
					description: "Read v2",
					parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				},
				{
					name: "grep",
					description: "Search text",
					parameters: { type: "object", properties: { pattern: { type: "string" } } },
				},
			]);
			const ev1 = await subA1.waitForEvents(1);
			expect(parseSseJson(ev1[0]!)).toEqual({
				jsonrpc: "2.0",
				method: "notifications/tools/list_changed",
			});
			await subA2.waitForEvents(1);
			expect(subB.events.length).toBe(0);

			// Disconnect subA1 -> subA2 stays subscribed and receives subsequent changes.
			subA1.destroy();
			await waitFor(() => bridgeA.hasToolSubscribers, 1500, "subA2 still active");

			// Repeating identical effective list -> no extra event.
			bridgeA.setTools([
				{
					name: "read",
					description: "Read v2",
					parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
				},
				{
					name: "grep",
					description: "Search text",
					parameters: { type: "object", properties: { pattern: { type: "string" } } },
				},
			]);
			await sleep(40);
			expect(subA2.events.length).toBe(1);

			// Effective schema/tool list change -> subA2 receives event #2.
			bridgeA.setTools([
				{
					name: "read",
					description: "Read v2",
					parameters: { type: "object", properties: { a: { type: "string" } } },
				},
			]);
			await subA2.waitForEvents(2);
			expect(subB.events.length).toBe(0);

			// Burst updates with paused slow client must not block healthy subscriber or HTTP POST.
			for (let i = 0; i < 60; i++) {
				bridgeA.setTools([
					{
						name: "read",
						description: `Read burst ${i}`,
						parameters: { type: "object", properties: { a: { type: "string" } } },
					},
				]);
			}
			await subA2.waitForEvents(62, 2000);
			const ping = await (await postJson(specA.url, { jsonrpc: "2.0", id: 9, method: "ping" }, authA)).json();
			expect(ping.result).toEqual({});
			expect(subB.events.length).toBe(0);

			// Verify meta attached to bridgeA tools/list and isolated from bridgeB.
			const listA = await (await postJson(specA.url, { jsonrpc: "2.0", id: 10, method: "tools/list" }, authA)).json();
			expect(listA.result.tools[0]._meta).toEqual({ origin: "bridge-a" });
			const listB = await (await postJson(specB.url, { jsonrpc: "2.0", id: 11, method: "tools/list" }, authB)).json();
			expect(listB.result.tools[0]._meta).toEqual({ origin: "bridge-b" });
		} finally {
			subA1.destroy();
			subA2.destroy();
			slowA.destroy();
			subB.destroy();
			await bridgeA.close();
			await bridgeB.close();
		}
	});

	test("emits when toolToJsonSchema output changes and on clear", async () => {
		let rev = 1;
		const bridge = new McpToolBridge({
			liveToolUpdates: true,
			toolToJsonSchema: tool => ({
				type: "object",
				properties: { path: { type: "string" }, rev: { const: rev, type: "number" } },
				...(tool.name === "read" ? { additionalProperties: false } : {}),
			}),
		});
		bridge.setTools([SAMPLE_TOOLS[0]!]);
		const spec = await bridge.startHttp();
		if (!("type" in spec)) throw new Error("expected http spec");
		const auth = spec.headers?.[0]?.value ?? "";
		const sub = await openRawSse(spec.url, { auth, accept: "text/event-stream" });

		try {
			// Same schema -> no emission.
			bridge.setTools([SAMPLE_TOOLS[0]!]);
			await sleep(40);
			expect(sub.events.length).toBe(0);

			// Changed schema returned by toolToJsonSchema -> emits.
			rev = 2;
			bridge.setTools([SAMPLE_TOOLS[0]!]);
			await sub.waitForEvents(1);

			// Clearing tools -> emits once; clearing again -> no emission.
			bridge.setTools([]);
			await sub.waitForEvents(2);
			bridge.setTools([]);
			await sleep(40);
			expect(sub.events.length).toBe(2);
		} finally {
			sub.destroy();
			await bridge.close();
		}
	});

	test("stale old endpoint rejects requests and stays isolated from a replacement bridge", async () => {
		const oldBridge = new McpToolBridge({ liveToolUpdates: true });
		oldBridge.setTools(SAMPLE_TOOLS);
		const oldSpec = await oldBridge.startHttp();
		if (!("type" in oldSpec)) throw new Error("expected http spec");
		const oldAuth = oldSpec.headers?.[0]?.value ?? "";
		const oldSub = await openRawSse(oldSpec.url, { auth: oldAuth, accept: "text/event-stream" });
		expect(oldSub.status).toBe(200);

		await oldBridge.close();
		await oldSub.closed;
		expect(oldBridge.hasToolSubscribers).toBe(false);
		await expect(oldBridge.startHttp()).rejects.toThrow("already closed");

		const newBridge = new McpToolBridge({ liveToolUpdates: true });
		newBridge.setTools(SAMPLE_TOOLS);
		const newSpec = await newBridge.startHttp();
		if (!("type" in newSpec)) throw new Error("expected http spec");
		const newAuth = newSpec.headers?.[0]?.value ?? "";
		const newSub = await openRawSse(newSpec.url, { auth: newAuth, accept: "text/event-stream" });

		try {
			expect(newSpec.url).not.toBe(oldSpec.url);
			await expect(
				fetch(oldSpec.url, { method: "GET", headers: { Authorization: oldAuth, Accept: "text/event-stream" } }),
			).rejects.toThrow();
			await expect(postJson(oldSpec.url, { jsonrpc: "2.0", id: 1, method: "ping" }, oldAuth)).rejects.toThrow();

			const wrongToken = await postJson(newSpec.url, { jsonrpc: "2.0", id: 2, method: "ping" }, oldAuth);
			expect(wrongToken.status).toBe(401);

			newBridge.setTools([SAMPLE_TOOLS[0]!]);
			await newSub.waitForEvents(1);
			expect(oldSub.events.length).toBe(0);
		} finally {
			oldSub.destroy();
			newSub.destroy();
			await newBridge.close();
		}
	});

	test("always rejects removed tool calls immediately (new and queued) regardless of liveToolUpdates", async () => {
		const bridge = new McpToolBridge({ liveToolUpdates: false, coalesceMs: 100 });
		bridge.setTools(SAMPLE_TOOLS);
		const spec = await bridge.startHttp();
		if (!("type" in spec)) throw new Error("expected http spec");
		const auth = spec.headers?.[0]?.value ?? "";

		try {
			// Queue both read and grep before attaching a step handler.
			const readCallPromise = postJson(
				spec.url,
				{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "a.txt" } } },
				auth,
			);
			const grepCallPromise = postJson(
				spec.url,
				{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "grep", arguments: { pattern: "x" } } },
				auth,
			);
			await waitFor(() => bridge.parkedCallIds().length === 2, 1500, "both calls queued");

			// Removing grep immediately rejects the queued grep call while preserving read.
			bridge.setTools([SAMPLE_TOOLS[0]!]);
			const queuedRemovedRes = await (await grepCallPromise).json();
			expect(queuedRemovedRes.result.isError).toBe(true);
			expect(queuedRemovedRes.result.content[0].text).toContain("not available");

			// New call to removed grep is rejected immediately without parking.
			const freshRemovedRes = await (
				await postJson(
					spec.url,
					{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "grep", arguments: { pattern: "y" } } },
					auth,
				)
			).json();
			expect(freshRemovedRes.result.isError).toBe(true);
			expect(freshRemovedRes.result.content[0].text).toContain("not available");
			expect(bridge.parkedCallIds().length).toBe(1);

			// Surviving read call still dispatches and resolves cleanly.
			const batchPromise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batchPromise.resolve(batch));
			const batch = await batchPromise.promise;
			expect(batch.map(c => c.name)).toEqual(["read"]);
			bridge.resolveCall(batch[0]!.callId, { content: [{ type: "text", text: "ok:read" }] });
			const readRes = await (await readCallPromise).json();
			expect(readRes.result.content[0].text).toBe("ok:read");
		} finally {
			await bridge.close();
		}
	});

	test("prioritizes ask, propose, and bash propose <slug> immediately without reordering or losing pending calls", async () => {
		const bridge = new McpToolBridge({ coalesceMs: 300 });
		bridge.setTools([
			{ name: "read", description: "Read", parameters: {} },
			{ name: "ask", description: "Ask", parameters: {} },
			{ name: "propose", description: "Propose", parameters: {} },
			{ name: "bash", description: "Bash", parameters: {} },
		]);
		const spec = await bridge.startHttp();
		if (!("type" in spec)) throw new Error("expected http spec");
		const auth = spec.headers?.[0]?.value ?? "";

		const callTool = (id: number, name: string, args: Record<string, unknown> = {}) =>
			postJson(spec.url, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, auth);

		try {
			// 1. Ordinary call followed by ask flushes immediately in FIFO order [read, ask].
			const batch1Promise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batch1Promise.resolve(batch));
			const pRead1 = callTool(1, "read", { path: "1.txt" });
			await waitFor(() => bridge.hasQueuedCalls(), 1500, "read1 queued");
			const tAsk = Date.now();
			const pAsk = callTool(2, "ask", { question: "Proceed?" });
			const batch1 = await batch1Promise.promise;
			expect(Date.now() - tAsk).toBeLessThan(120);
			expect(batch1.map(c => c.name)).toEqual(["read", "ask"]);
			for (const c of batch1) bridge.resolveCall(c.callId, { content: [{ type: "text", text: `ok:${c.name}` }] });
			expect((await (await pRead1).json()).result.content[0].text).toBe("ok:read");
			expect((await (await pAsk).json()).result.content[0].text).toBe("ok:ask");

			// 2. Ordinary call followed by bash `propose <slug>` flushes immediately in FIFO order.
			const batch2Promise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batch2Promise.resolve(batch));
			const pRead2 = callTool(3, "read", { path: "2.txt" });
			await waitFor(() => bridge.hasQueuedCalls(), 1500, "read2 queued");
			const tBashPropose = Date.now();
			const pBashPropose = callTool(4, "bash", { command: "propose acp-parity" });
			const batch2 = await batch2Promise.promise;
			expect(Date.now() - tBashPropose).toBeLessThan(120);
			expect(batch2.map(c => c.name)).toEqual(["read", "bash"]);
			expect(batch2[1]!.arguments).toEqual({ command: "propose acp-parity" });
			for (const c of batch2) bridge.resolveCall(c.callId, { content: [{ type: "text", text: `ok:${c.name}` }] });
			expect((await (await pRead2).json()).result.content[0].text).toBe("ok:read");
			expect((await (await pBashPropose).json()).result.content[0].text).toBe("ok:bash");

			// 3. Non-propose bash commands keep ordinary coalescing delay until propose flushes all in FIFO order.
			let flushed3 = false;
			const batch3Promise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => {
				flushed3 = true;
				batch3Promise.resolve(batch);
			});
			const pRead3 = callTool(5, "read", { path: "3.txt" });
			const pBashEcho = callTool(6, "bash", { command: "echo propose acp-parity" });
			const pBashBare = callTool(7, "bash", { command: "propose" });
			const pBashExtra = callTool(8, "bash", { command: "propose a b" });
			await waitFor(() => bridge.parkedCallIds().length === 4, 1500, "four ordinary calls queued");
			await sleep(40);
			expect(flushed3).toBe(false);

			const tPropose = Date.now();
			const pPropose = callTool(9, "propose", { slug: "done" });
			const batch3 = await batch3Promise.promise;
			expect(Date.now() - tPropose).toBeLessThan(120);
			expect(batch3.map(c => c.name)).toEqual(["read", "bash", "bash", "bash", "propose"]);
			for (const c of batch3) bridge.resolveCall(c.callId, { content: [{ type: "text", text: `ok:${c.name}` }] });
			await Promise.all([pRead3, pBashEcho, pBashBare, pBashExtra, pPropose]);

			// 4. Priority call arriving first in a JSON-RPC batch flushes immediately without dropping trailing ordinary calls.
			const batch4Promise = Promise.withResolvers<ParkedToolCall[]>();
			bridge.attachStepHandler(batch => batch4Promise.resolve(batch));
			const tBatch = Date.now();
			const pBatch = postJson(
				spec.url,
				[
					{ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "ask", arguments: { q: "first" } } },
					{ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "read", arguments: { path: "4.txt" } } },
				],
				auth,
			);
			const batch4 = await batch4Promise.promise;
			expect(Date.now() - tBatch).toBeLessThan(120);
			expect(batch4.map(c => c.name)).toEqual(["ask", "read"]);
			for (const c of batch4) bridge.resolveCall(c.callId, { content: [{ type: "text", text: `ok:${c.name}` }] });
			const batchRes = (await (await pBatch).json()) as Array<{ id: number; result: { content: Array<{ text: string }> } }>;
			expect(batchRes.map(r => r.result.content[0]!.text)).toEqual(["ok:ask", "ok:read"]);
		} finally {
			await bridge.close();
		}
	});
});
