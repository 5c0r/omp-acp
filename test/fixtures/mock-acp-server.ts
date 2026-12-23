/**
 * Deterministic mock ACP v1 server for integration testing of omp-acp.
 * Supports HTTP, stdio (spawning McpServerSpec), and TCP (--mcp-port) MCP bridges.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";

const transportPref = process.env.MOCK_TRANSPORT ?? "stdio";
const enableSse = process.env.MOCK_SSE === "1";
const failMeta32602 = process.env.MOCK_FAIL_META_32602 === "1";
const supportsLoad = process.env.MOCK_SUPPORTS_LOAD !== "0";
const supportsClose = process.env.MOCK_SUPPORTS_CLOSE !== "0";
const closeMode = process.env.MOCK_CLOSE_MODE ?? "ok";
const eventLogPath = process.env.MOCK_EVENT_LOG;
const staleCheckPath = process.env.MOCK_STALE_CHECK_PATH;

// src/host.d.ts declares only a subset of node:fs.
const fsSync = fs as typeof fs & {
	appendFileSync(filePath: string, data: string): void;
	readFileSync(filePath: string, encoding: "utf8"): string;
	writeFileSync(filePath: string, data: string, options?: { mode?: number }): void;
};

function logEvent(event: string, extra: Record<string, unknown> = {}): void {
	if (!eventLogPath) return;
	fsSync.appendFileSync(eventLogPath, `${JSON.stringify({ pid: process.pid, event, ...extra })}\n`);
}

function getArgValue(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
	return undefined;
}

const tcpMcpPortRaw = getArgValue("--mcp-port");
const tcpMcpPort = tcpMcpPortRaw ? Number(tcpMcpPortRaw) : undefined;

interface HttpHeaderEntry {
	name: string;
	value: string;
}

interface HttpMcpSnapshot {
	url: string;
	subscribed: boolean;
	sseStatus?: number;
	listChangedCount: number;
	listCount: number;
	toolNames: string[];
}

interface SavedMcpEndpoint {
	sessionId: string;
	url: string;
	headers: HttpHeaderEntry[];
}

interface HttpProbeResult {
	ok: boolean;
	status?: number;
	error?: string;
}

interface SseBodyStream {
	getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
}

interface McpClientHandle {
	call(method: string, params?: unknown): Promise<Record<string, unknown>>;
	close(): void;
	subscribe?(sessionId: string): Promise<void>;
	listToolsFresh?(reason: string): Promise<string[]>;
	waitForToolsRefresh?(minCount: number, timeoutMs?: number): Promise<void>;
	getHttpSnapshot?(): HttpMcpSnapshot;
	getEndpointInfo?(): SavedMcpEndpoint;
}

let rpcNextId = 1;
const pendingClientRequests = new Map<number, (msg: Record<string, unknown>) => void>();

function sendStdout(obj: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function requestClient(method: string, params: unknown): Promise<Record<string, unknown>> {
	const id = rpcNextId++;
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	pendingClientRequests.set(id, resolve);
	sendStdout({ jsonrpc: "2.0", id, method, params });
	return promise;
}

function sendUpdate(sessionId: string, update: Record<string, unknown>): void {
	sendStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function headersToRecord(headers: readonly HttpHeaderEntry[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const h of headers) out[h.name] = h.value;
	return out;
}

function normalizeHeaders(headers: readonly HttpHeaderEntry[]): Array<[string, string]> {
	return headers
		.map(h => [h.name.toLowerCase(), h.value] as [string, string])
		.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
}

async function probeHttpPost(url: string, headers: readonly HttpHeaderEntry[]): Promise<HttpProbeResult> {
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headersToRecord(headers) },
			body: JSON.stringify({ jsonrpc: "2.0", id: 999, method: "tools/list" }),
		});
		void res.body?.cancel?.().catch(() => undefined);
		return { ok: res.ok, status: res.status };
	} catch {
		return { ok: false, error: "fetch_error" };
	}
}

async function probeHttpGet(url: string, headers: readonly HttpHeaderEntry[]): Promise<HttpProbeResult> {
	const controller = new AbortController();
	try {
		const res = await fetch(url, {
			method: "GET",
			headers: { Accept: "text/event-stream", ...headersToRecord(headers) },
			signal: controller.signal,
		});
		const result: HttpProbeResult = { ok: res.ok, status: res.status };
		controller.abort();
		void res.body?.cancel?.().catch(() => undefined);
		return result;
	} catch {
		controller.abort();
		return { ok: false, error: "fetch_error" };
	}
}

let lastSavedMcp: SavedMcpEndpoint | undefined;

function saveMcpEndpoint(entry: SavedMcpEndpoint): void {
	lastSavedMcp = entry;
	if (staleCheckPath) {
		fsSync.writeFileSync(staleCheckPath, JSON.stringify(entry), { mode: 0o600 });
	}
}

function loadSavedMcpEndpoint(): SavedMcpEndpoint | undefined {
	if (lastSavedMcp) return lastSavedMcp;
	if (staleCheckPath && fs.existsSync(staleCheckPath)) {
		return JSON.parse(fsSync.readFileSync(staleCheckPath, "utf8")) as SavedMcpEndpoint;
	}
	return undefined;
}

function createHttpMcpClient(
	url: string,
	headers: HttpHeaderEntry[],
	sessionId?: string,
): McpClientHandle {
	let idSeq = 1;
	let closed = false;
	let sseAbort: AbortController | undefined;
	const rawHeaders = headers.map(h => ({ name: h.name, value: h.value }));
	const authHdrs = headersToRecord(rawHeaders);
	const postHdrs: Record<string, string> = { "Content-Type": "application/json", ...authHdrs };
	const state = {
		subscribed: false,
		sseStatus: undefined as number | undefined,
		listChangedCount: 0,
		lastRefreshedAtCount: 0,
		appliedRefreshSeq: -1,
		listCount: 0,
		cachedTools: [] as string[],
	};
	const refreshWaiters: Array<{
		minCount: number;
		resolve: () => void;
		reject: (error: Error) => void;
		timer: NodeTimeout;
	}> = [];

	const flushWaiters = () => {
		for (let i = refreshWaiters.length - 1; i >= 0; i--) {
			const w = refreshWaiters[i]!;
			if (state.listChangedCount >= w.minCount && state.lastRefreshedAtCount >= w.minCount) {
				clearTimeout(w.timer);
				refreshWaiters.splice(i, 1);
				w.resolve();
			}
		}
	};

	const call = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
		const res = await fetch(url, {
			method: "POST",
			headers: postHdrs,
			body: JSON.stringify({ jsonrpc: "2.0", id: idSeq++, method, ...(params !== undefined ? { params } : {}) }),
		});
		return (await res.json()) as Record<string, unknown>;
	};

	const listToolsFresh = async (reason: string, refreshSeq = 0): Promise<string[]> => {
		const listed = await call("tools/list");
		const tools = (listed.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? [];
		const names = tools.map(t => t.name);
		state.listCount++;
		if (refreshSeq >= state.appliedRefreshSeq) {
			state.appliedRefreshSeq = refreshSeq;
			state.cachedTools = names;
		}
		logEvent("mcp/tools_list", { sessionId, reason, count: names.length, names });
		return names;
	};

	const onToolsListChanged = () => {
		const seq = ++state.listChangedCount;
		logEvent("mcp/tools_list_changed", { sessionId, count: seq });
		void listToolsFresh("notification", seq)
			.then(() => {
				if (seq > state.lastRefreshedAtCount) state.lastRefreshedAtCount = seq;
				flushWaiters();
			})
			.catch(error => {
				logEvent("mcp/tools_list_error", { sessionId, message: String(error) });
				if (seq > state.lastRefreshedAtCount) state.lastRefreshedAtCount = seq;
				flushWaiters();
			});
	};

	const consumeSse = async (body: SseBodyStream): Promise<void> => {
		const decoder = new TextDecoder();
		let buf = "";
		try {
			const reader = body.getReader();
			while (!closed) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const carry = buf.endsWith("\r") ? "\r" : "";
				let clean = (carry ? buf.slice(0, -1) : buf).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
				let boundary = clean.indexOf("\n\n");
				while (boundary >= 0) {
					const rawEvent = clean.slice(0, boundary);
					clean = clean.slice(boundary + 2);
					const dataLines: string[] = [];
					for (const line of rawEvent.split("\n")) {
						if (!line || line.startsWith(":")) continue;
						if (line.startsWith("data:")) {
							const val = line.slice(5);
							dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
						}
					}
					if (dataLines.length > 0) {
						let msg: Record<string, unknown> | undefined;
						try {
							msg = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
						} catch {
							msg = undefined;
						}
						if (msg?.method === "notifications/tools/list_changed") {
							onToolsListChanged();
						}
					}
					boundary = clean.indexOf("\n\n");
				}
				buf = clean + carry;
			}
		} catch (error) {
			if (!closed && !(error instanceof Error && error.name === "AbortError")) {
				logEvent("mcp/sse_error", { sessionId, message: String(error) });
			}
		}
	};

	return {
		call,
		listToolsFresh: (reason: string) => listToolsFresh(reason, 0),
		async subscribe(sid: string): Promise<void> {
			if (closed) return;
			const controller = new AbortController();
			sseAbort = controller;
			try {
				const res = await fetch(url, {
					method: "GET",
					headers: { Accept: "text/event-stream", ...authHdrs },
					signal: controller.signal,
				});
				state.sseStatus = res.status;
				if (res.status === 200 && res.body) {
					state.subscribed = true;
					logEvent("mcp/sse_open", { sessionId: sid, status: res.status, subscribed: true });
					void consumeSse(res.body);
				} else {
					state.subscribed = false;
					logEvent("mcp/sse_open", { sessionId: sid, status: res.status, subscribed: false });
					void res.body?.cancel?.().catch(() => undefined);
				}
			} catch (error) {
				state.subscribed = false;
				if (!closed) {
					logEvent("mcp/sse_open", { sessionId: sid, subscribed: false, error: String(error) });
				}
			}
		},
		waitForToolsRefresh(minCount: number, timeoutMs = 2_000): Promise<void> {
			if (state.listChangedCount >= minCount && state.lastRefreshedAtCount >= minCount) {
				return Promise.resolve();
			}
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const entry = {
				minCount,
				resolve,
				reject,
				timer: setTimeout(() => {
					const idx = refreshWaiters.indexOf(entry);
					if (idx >= 0) refreshWaiters.splice(idx, 1);
					reject(
						new Error(
							`Timed out waiting for tools/list_changed >= ${minCount} (got ${state.listChangedCount}, refreshed ${state.lastRefreshedAtCount})`,
						),
					);
				}, timeoutMs),
			};
			refreshWaiters.push(entry);
			return promise;
		},
		getHttpSnapshot(): HttpMcpSnapshot {
			return {
				url,
				subscribed: state.subscribed,
				...(state.sseStatus !== undefined ? { sseStatus: state.sseStatus } : {}),
				listChangedCount: state.listChangedCount,
				listCount: state.listCount,
				toolNames: [...state.cachedTools],
			};
		},
		getEndpointInfo(): SavedMcpEndpoint {
			return {
				sessionId: sessionId ?? "",
				url,
				headers: rawHeaders.map(h => ({ name: h.name, value: h.value })),
			};
		},
		close() {
			closed = true;
			sseAbort?.abort();
			for (const w of refreshWaiters.splice(0)) {
				clearTimeout(w.timer);
				w.reject(new Error("MCP HTTP client closed"));
			}
		},
	};
}

function createStreamMcpClient(
	streamIn: { on(ev: "data", cb: (c: Buffer | string) => void): unknown },
	streamOut: { write(s: string): unknown },
	onClose: () => void,
): McpClientHandle {
	let idSeq = 1;
	const pending = new Map<number, (v: Record<string, unknown>) => void>();
	let buf = "";

	streamIn.on("data", chunk => {
		buf += chunk.toString();
		let nl = buf.indexOf("\n");
		while (nl >= 0) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (line) {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				const id = parsed.id as number;
				const fn = pending.get(id);
				if (fn) {
					pending.delete(id);
					fn(parsed);
				}
			}
			nl = buf.indexOf("\n");
		}
	});

	return {
		call(method: string, params?: unknown): Promise<Record<string, unknown>> {
			const id = idSeq++;
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			pending.set(id, resolve);
			streamOut.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
			return promise;
		},
		close: onClose,
	};
}

function createStdioMcpClient(spec: {
	command: string;
	args?: string[];
	env?: Array<{ name: string; value: string }>;
}): McpClientHandle {
	const childEnv: Record<string, string | undefined> = { ...process.env };
	for (const item of spec.env ?? []) childEnv[item.name] = item.value;
	const child: ChildProcess = spawn(spec.command, spec.args ?? [], {
		env: childEnv,
		stdio: ["pipe", "pipe", "pipe"],
	});
	return createStreamMcpClient(child.stdout!, child.stdin!, () => {
		try {
			child.stdin?.end();
			child.kill();
		} catch {
			// ignore
		}
	});
}

function createTcpMcpClient(port: number): McpClientHandle {
	const sock = net.createConnection({ host: "127.0.0.1", port });
	return createStreamMcpClient(sock, sock, () => {
		try {
			sock.destroy?.();
		} catch {
			// ignore
		}
	});
}

interface SessionState {
	id: string;
	mcp?: McpClientHandle;
	mcpInitialized?: boolean;
	selectedModel: string;
	selectedEffort: string;
	loadedFromId?: string;
	cancelled: boolean;
	onCancel?: Array<() => void>;
	metaReceived?: unknown;
}

const sessions = new Map<string, SessionState>();
let sessionSeq = 0;

function connectMcpForSession(mcpServers: unknown, sessionId?: string): McpClientHandle | undefined {
	if (tcpMcpPort !== undefined && Number.isFinite(tcpMcpPort)) {
		return createTcpMcpClient(tcpMcpPort);
	}
	if (!Array.isArray(mcpServers)) return undefined;
	const ompServer = mcpServers.find(
		(s): s is Record<string, unknown> => typeof s === "object" && s !== null && (s as { name?: unknown }).name === "omp",
	);
	if (!ompServer) return undefined;
	if (ompServer.type === "http" && typeof ompServer.url === "string") {
		return createHttpMcpClient(
			ompServer.url,
			Array.isArray(ompServer.headers) ? (ompServer.headers as HttpHeaderEntry[]) : [],
			sessionId,
		);
	}
	if (typeof ompServer.command === "string") {
		return createStdioMcpClient({
			command: ompServer.command,
			args: Array.isArray(ompServer.args) ? (ompServer.args as string[]) : [],
			env: Array.isArray(ompServer.env) ? (ompServer.env as Array<{ name: string; value: string }>) : [],
		});
	}
	return undefined;
}

function sessionConfigOptions(selectedModel: string, selectedEffort: string) {
	return [
		{
			id: "model",
			category: "model",
			type: "select",
			currentValue: selectedModel,
			options: [
				{ value: "mock-fast", name: "Mock Fast" },
				{ value: "mock-pro", name: "Mock Pro" },
			],
		},
		{
			id: "thought_level",
			category: "thought_level",
			type: "select",
			currentValue: selectedEffort,
			options: [
				{ value: "off", name: "Off" },
				{ value: "low", name: "Low" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
				{ value: "max", name: "Max" },
			],
		},
	];
}

function promptText(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map(b => {
			if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text") {
				return String((b as { text?: unknown }).text ?? "");
			}
			return "";
		})
		.join("\n");
}

function extractMcpText(resp: Record<string, unknown>): string {
	const result = resp.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
	const parts = (result?.content ?? []).map(c => c.text ?? "").join("|");
	return result?.isError ? `ERR:${parts}` : parts;
}

let processTools: Array<{ name: string }> | undefined;
let armedLateTool: { mcp: McpClientHandle; tool: string; tag: string } | undefined;

async function listPlanTools(mcp?: McpClientHandle): Promise<Array<{ name: string }>> {
	if (tcpMcpPort !== undefined && processTools) return processTools;
	const listed = await mcp?.call("tools/list");
	const tools = (listed?.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? [];
	if (tcpMcpPort !== undefined) processTools = tools;
	return tools;
}

function waitForCancel(sess: SessionState, intervalMs?: number, onTick?: () => void): Promise<void> {
	if (sess.cancelled) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = intervalMs && onTick ? (onTick(), setInterval(onTick, intervalMs)) : undefined;
	(sess.onCancel ??= []).push(() => {
		clearInterval(timer);
		resolve();
	});
	return promise;
}

async function sleepOrCancel(sess: SessionState, ms: number): Promise<boolean> {
	if (sess.cancelled) return true;
	const { promise, resolve } = Promise.withResolvers<void>();
	let cancelled = false;
	const onCancel = () => {
		cancelled = true;
		clearTimeout(timer);
		resolve();
	};
	const timer = setTimeout(() => {
		const idx = sess.onCancel?.indexOf(onCancel) ?? -1;
		if (idx >= 0) sess.onCancel!.splice(idx, 1);
		resolve();
	}, ms);
	(sess.onCancel ??= []).push(onCancel);
	await promise;
	return cancelled || sess.cancelled;
}
async function handlePrompt(id: number, params: Record<string, unknown>): Promise<void> {
	const sessionId = String(params.sessionId ?? "");
	const sess = sessions.get(sessionId);
	if (!sess) {
		sendStdout({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown session ${sessionId}` } });
		return;
	}
	sess.cancelled = false;
	logEvent("session/prompt", { sessionId });
	const text = promptText(params.prompt);

	if (text.includes("TOOL_SYNC_PROBE:")) {
		const mcp = sess.mcp;
		if (!mcp || !mcp.getHttpSnapshot || !mcp.listToolsFresh || !mcp.waitForToolsRefresh || !mcp.getEndpointInfo) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No HTTP MCP client attached" } });
			return;
		}
		const action = [...text.matchAll(/TOOL_SYNC_PROBE:([^\s\n]+)/g)].at(-1)?.[1] ?? "";
		if (!sess.mcpInitialized) {
			await mcp.call("initialize", {});
			sess.mcpInitialized = true;
		}
		const summary: Record<string, unknown> = { sessionId };
		try {
			if (action === "init") {
				await mcp.listToolsFresh("initial");
			} else if (action.startsWith("wait_changed:")) {
				const minCount = Number(action.slice("wait_changed:".length));
				await mcp.waitForToolsRefresh(minCount);
			} else if (action.startsWith("unchanged:")) {
				await sleepOrCancel(sess, 50);
			} else if (action.startsWith("deny:") || action.startsWith("call:")) {
				const parts = action.split(":");
				const isDeny = parts[0] === "deny";
				const minCount = Number(parts[1]);
				const toolName = parts[2] ?? "";
				await mcp.waitForToolsRefresh(minCount);
				const args = { path: isDeny ? "denied.txt" : "restored.txt" };
				const resp = await mcp.call("tools/call", { name: toolName, arguments: args });
				const isError = (resp.result as { isError?: boolean } | undefined)?.isError === true;
				const resultText = extractMcpText(resp);
				logEvent("mcp/tools_call", { sessionId, name: toolName, args, isError });
				summary[isDeny ? "deniedCall" : "executedCall"] = { isError, text: resultText };
			} else if (action === "replay_save") {
				await mcp.listToolsFresh("initial");
				saveMcpEndpoint(mcp.getEndpointInfo());
			} else if (action === "replay_check") {
				await mcp.listToolsFresh("replay");
				const prev = loadSavedMcpEndpoint();
				if (!prev) {
					sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No saved MCP endpoint for replay check" } });
					return;
				}
				const curr = mcp.getEndpointInfo();
				const deniedResp = await mcp.call("tools/call", { name: "edit", arguments: { path: "denied.txt" } });
				const deniedIsError = (deniedResp.result as { isError?: boolean } | undefined)?.isError === true;
				const deniedText = extractMcpText(deniedResp);
				logEvent("mcp/tools_call", { sessionId, name: "edit", args: { path: "denied.txt" }, isError: deniedIsError });
				const [
					stalePostToOld,
					staleGetToOld,
					oldHeadersPostToNew,
					oldHeadersGetToNew,
					newHeadersPostToOld,
					newPostToNew,
				] = await Promise.all([
					probeHttpPost(prev.url, prev.headers),
					probeHttpGet(prev.url, prev.headers),
					probeHttpPost(curr.url, prev.headers),
					probeHttpGet(curr.url, prev.headers),
					probeHttpPost(prev.url, curr.headers),
					probeHttpPost(curr.url, curr.headers),
				]);
				summary.prevSessionId = prev.sessionId;
				summary.sessionChanged = prev.sessionId !== sessionId;
				summary.urlChanged = prev.url !== curr.url;
				summary.headersChanged = JSON.stringify(normalizeHeaders(prev.headers)) !== JSON.stringify(normalizeHeaders(curr.headers));
				summary.deniedCall = { isError: deniedIsError, text: deniedText };
				summary.probes = {
					stalePostToOld,
					staleGetToOld,
					oldHeadersPostToNew,
					oldHeadersGetToNew,
					newHeadersPostToOld,
					newPostToNew,
				};
			} else {
				sendStdout({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown TOOL_SYNC_PROBE action: ${action}` } });
				return;
			}
		} catch (error) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
			return;
		}
		const snap = mcp.getHttpSnapshot();
		Object.assign(summary, {
			subscribed: snap.subscribed,
			...(snap.sseStatus !== undefined ? { sseStatus: snap.sseStatus } : {}),
			listChangedCount: snap.listChangedCount,
			listCount: snap.listCount,
			toolNames: snap.toolNames,
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: JSON.stringify(summary) },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("STEER_IMAGE_PROBE")) {
		const mcp = sess.mcp;
		if (!mcp) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No MCP client attached" } });
			return;
		}
		await mcp.call("initialize", {});
		await listPlanTools(mcp);
		const resp = await mcp.call("tools/call", { name: "read", arguments: { path: "alpha.txt" } });
		const result = resp.result as {
			content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
			isError?: boolean;
		} | undefined;
		const content = result?.content ?? [];
		logEvent("mcp/tools_call", {
			sessionId,
			name: "read",
			args: { path: "alpha.txt" },
			isError: result?.isError === true,
			partCount: content.length,
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: JSON.stringify(content) },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("ARM_LATE_TOOL")) {
		const mcp = sess.mcp;
		if (!mcp) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No MCP client attached" } });
			return;
		}
		await mcp.call("initialize", {});
		await listPlanTools(mcp);
		armedLateTool = { mcp, tool: "probe", tag: "late-from-A" };
		sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A_DONE" } });
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("CALL_PROBE:")) {
		const mcp = sess.mcp;
		if (!mcp) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No MCP client attached" } });
			return;
		}
		const tag = text.match(/CALL_PROBE:(\S+)/)?.[1] ?? "unknown";
		await mcp.call("initialize", {});
		await listPlanTools(mcp);
		const r = await mcp.call("tools/call", { name: "probe", arguments: { tag } });
		sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: extractMcpText(r) } });
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("PLAN_PROBE: submit") && !text.includes("PLAN_PROBE: approved")) {
		const tools = await listPlanTools(sess.mcp);
		const hasPlanTools = tools.some(tool => tool.name === "bash") && !tools.some(tool => tool.name === "edit");
		const reply = hasPlanTools
			? extractMcpText(await sess.mcp!.call("tools/call", {
				name: "bash",
				arguments: { command: "propose acp-parity" },
			}))
			: "Missing plan-mode tool surface";
		sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("PLAN_PROBE: approved")) {
		const tools = await listPlanTools(sess.mcp);
		const order = (params.prompt as Array<{ type: string; text?: string; data?: string }>)
			.flatMap(block => block.type === "image" ? [block.data] : block.text?.match(/Caption [AB]|Result caption|\[Image attachment\]|PLAN_PROBE: approved/g) ?? []);
		const image = process.env.MOCK_SUPPORTS_IMAGE !== "0";
		const expectedOrder = [
			"Caption A", image ? "aGlzdG9yeQ==" : "[Image attachment]",
			"Caption B", image ? "c2Vjb25k" : "[Image attachment]",
			"Result caption", image ? "cmVzdWx0" : "[Image attachment]", "PLAN_PROBE: approved",
		];
		const reply = !tools.some(tool => tool.name === "edit")
			? "Missing execution tools"
			: order.join(",") !== expectedOrder.join(",")
				? "Incorrect replay content order"
				: "Execution tools available";
		sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("PLAN_PROBE: warm")) await listPlanTools(sess.mcp);

	if (text.includes("SINGLE_TURN")) {
		sendUpdate(sessionId, {
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: "Let me think..." },
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: {
				type: "text",
				text: `hello model=${sess.selectedModel} effort=${sess.selectedEffort}`,
			},
		});
		sendStdout({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 10, totalTokens: 160 },
			},
		});
		return;
	}

	if (text.includes("RATE_LIMIT_RPC")) {
		sendStdout({
			jsonrpc: "2.0",
			id,
			error: { code: -32603, message: "Too many requests", data: { status: 429, retryAfterMs: 3000 } },
		});
		return;
	}

	if (text.includes("HARD_QUOTA_NOTICE") || text.includes("TRANSIENT_429_NOTICE")) {
		const detail = text.includes("HARD_QUOTA_NOTICE")
			? "5-hour third-party usage limit reached. Resets in 1h20m38s."
			: "transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).";
		if (text.includes("AFTER_OUTPUT")) {
			sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial answer\n" } });
		}
		sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `⚠ ${detail}` } });
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("QUOTA_FINAL")) {
		// agy ≥1.5.14 style: retries silently, then ends the turn on one "⚠ <error>" line, split across chunks.
		for (const part of ["\n⚠ RESOURCE_EXH", "AUSTED (code 429): Resource has been exhausted (e.g. check quota).\n"]) {
			sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
		}
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("QUOTA_RETRY")) {
		// Older agy style: streams each retry attempt as text and keeps retrying until cancelled.
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): quota\n" },
		});
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (sess.cancelled) resolve();
			else setTimeout(check, 10);
		};
		check();
		await promise;
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		return;
	}

	if (text.includes("WARNING_PROSE")) {
		// A non-quota warning line must still reach the user.
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "Done.\n⚠ Note: file was large" },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("PARALLEL_TOOLS") && !text.includes("<conversation_history>")) {
		const mcp = sess.mcp;
		if (!mcp) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32603, message: "No MCP client attached" } });
			return;
		}
		await mcp.call("initialize", {});
		const listed = await mcp.call("tools/list");
		const toolCount = ((listed.result as { tools?: unknown[] })?.tools ?? []).length;

		sendUpdate(sessionId, {
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: `Inspecting with ${toolCount} tools` },
		});
		sendUpdate(sessionId, {
			sessionUpdate: "usage_update",
			used: 500,
			usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
		});

		// Fire two MCP calls concurrently
		const [r1, r2] = await Promise.all([
			mcp.call("tools/call", { name: "read", arguments: { path: "alpha.txt" } }),
			mcp.call("tools/call", { name: "grep", arguments: { pattern: "beta" } }),
		]);

		const t1 = extractMcpText(r1);
		const t2 = extractMcpText(r2);

		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `DONE r1=[${t1}] r2=[${t2}]` },
		});

		// Cumulative usage across the entire prompt (180 in, 55 out -> step 2 delta should be 80 in, 35 out!)
		sendStdout({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 180, outputTokens: 55, totalTokens: 235 },
			},
		});
		return;
	}

	if (text.includes("NATIVE_TOOL_TRY")) {
		sendUpdate(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "native_1",
			title: "bash",
			kind: "execute",
		});
		const perm = await requestClient("session/request_permission", {
			sessionId,
			toolCall: { toolCallId: "native_1" },
			options: [
				{ optionId: "allow_native", name: "Allow", kind: "allow_once" },
				{ optionId: "deny_native", name: "Deny", kind: "reject_once" },
			],
		});
		const outcome = (perm.result as { outcome?: { optionId?: string; outcome?: string } })?.outcome;
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `native_perm=${outcome?.optionId ?? outcome?.outcome}` },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("<late_tool_result")) {
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `LATE_RECEIVED:${text}` },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("YIELD_PROBE")) {
		const mcp = sess.mcp!;
		await mcp.call("initialize", {});
		const r = await mcp.call("tools/call", { name: "yield", arguments: { data: { ok: true } } });
		const txt = extractMcpText(r);
		if (!sess.cancelled) {
			sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: txt } });
		}
		sendStdout({
			jsonrpc: "2.0",
			id,
			result: { stopReason: sess.cancelled ? "cancelled" : "end_turn" },
		});
		return;
	}

	if (text.includes("SETTLED_HOLD")) {
		const mcp = sess.mcp!;
		await mcp.call("initialize", {});
		mcp.call("tools/call", { name: "slow_tool", arguments: { ms: 150 } }).catch(() => undefined);
		await sleepOrCancel(sess, 50);
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: sess.cancelled ? "cancelled" : "end_turn" } });
		return;
	}

	if (text.includes("HOLD_TIMEOUT")) {
		const mcp = sess.mcp!;
		await mcp.call("initialize", {});
		const r = await mcp.call("tools/call", { name: "slow_tool", arguments: { ms: 150 } });
		const txt = extractMcpText(r);
		sendStdout({
			jsonrpc: "2.0",
			id,
			result: { stopReason: sess.cancelled || txt.includes("ERR:") ? "cancelled" : "end_turn" },
		});
		return;
	}

	if (text.includes("ABORT_SLOW")) {
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "partial..." },
		});
		await waitForCancel(sess);
		if (!sessions.has(sessionId)) return;
		if (text.includes("LATE_AFTER_CANCEL")) {
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "LATE_CANCELLED_OUTPUT" },
			});
		}
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		return;
	}
	if (text.includes("NOISY_STALL")) {
		await waitForCancel(sess, 20, () => {
			sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 1, size: 100 });
			sendUpdate(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
			sendUpdate("wrong-session", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "noise" } });
		});
		if (!sessions.has(sessionId)) return;
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		return;
	}

	if (text.includes("SLOW_PROGRESS")) {
		for (let i = 0; i < 5; i++) {
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: i < 4 ? `p${i} ` : `p${i}` },
			});
			if (i < 4 && (await sleepOrCancel(sess, 75))) {
				sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
				return;
			}
		}
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("BACKEND_TOOL_SLOW")) {
		sendUpdate(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "bt_1",
			title: "slow_backend",
			kind: "execute",
			status: "in_progress",
		});
		if (await sleepOrCancel(sess, 280)) {
			sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
			return;
		}
		sendUpdate(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId: "bt_1",
			status: "completed",
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "BACKEND_DONE" },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	if (text.includes("CHECK_LOADED")) {
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: `loadedFrom=${sess.loadedFromId ?? "none"} prompt=${text}` },
		});
		sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	// Default echo response (useful for history replay & -32602 system_instructions checks)
	sendUpdate(sessionId, {
		sessionUpdate: "agent_message_chunk",
		content: {
			type: "text",
			text: `ECHO(session=${sessionId},model=${sess.selectedModel},meta=${sess.metaReceived ? "yes" : "no"}):${text}`,
		},
	});
	sendStdout({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

let inBuf = "";
process.stdin.setEncoding?.("utf8");
process.stdin.on("data", chunk => {
	inBuf += chunk;
	let nl = inBuf.indexOf("\n");
	while (nl >= 0) {
		const line = inBuf.slice(0, nl).trim();
		inBuf = inBuf.slice(nl + 1);
		if (line) {
			const msg = JSON.parse(line) as Record<string, unknown>;
			handleMessage(msg);
		}
		nl = inBuf.indexOf("\n");
	}
});

process.stdin.on("end", () => {
	armedLateTool?.mcp.close();
	for (const s of sessions.values()) s.mcp?.close();
	logEvent("exit");
	process.exit(0);
});

function handleMessage(msg: Record<string, unknown>): void {
	const method = typeof msg.method === "string" ? msg.method : undefined;
	const id = typeof msg.id === "number" ? msg.id : undefined;
	const params = (typeof msg.params === "object" && msg.params !== null ? msg.params : {}) as Record<string, unknown>;

	if (!method && id !== undefined) {
		const resolver = pendingClientRequests.get(id);
		if (resolver) {
			pendingClientRequests.delete(id);
			resolver(msg);
		}
		return;
	}

	if (method === "initialize" && id !== undefined) {
		logEvent("initialize");
		sendStdout({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "mock-acp", title: "Mock ACP", version: "1.0.0" },
				agentCapabilities: {
					loadSession: supportsLoad,
					promptCapabilities: { image: process.env.MOCK_SUPPORTS_IMAGE !== "0" },
					mcpCapabilities: { http: transportPref === "http" },
					...(supportsClose ? { sessionCapabilities: { close: {} } } : {}),
				},
			},
		});
		return;
	}

	if (method === "session/new" && id !== undefined) {
		if (failMeta32602 && params._meta !== undefined) {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: _meta unsupported" } });
			return;
		}
		const sessionId = `mock-sess-${++sessionSeq}`;
		logEvent("session/new", { sessionId, cwd: params.cwd });
		if (armedLateTool) {
			const late = armedLateTool;
			armedLateTool = undefined;
			logEvent("late_tool_fired", { sessionId, tag: late.tag });
			void late.mcp.call("tools/call", { name: late.tool, arguments: { tag: late.tag } }).catch(() => undefined);
		}
		const mcp = connectMcpForSession(params.mcpServers, sessionId);
		sessions.set(sessionId, {
			id: sessionId,
			mcp,
			selectedModel: "mock-fast",
			selectedEffort: "medium",
			cancelled: false,
			metaReceived: params._meta,
		});
		const respond = () => {
			sendStdout({
				jsonrpc: "2.0",
				id,
				result: {
					sessionId,
					configOptions: sessionConfigOptions("mock-fast", "medium"),
				},
			});
		};
		if (enableSse && mcp?.subscribe) {
			void mcp.subscribe(sessionId).catch(() => undefined).finally(respond);
		} else {
			respond();
		}
		return;
	}

	if (method === "session/load" && id !== undefined) {
		const sessionId = String(params.sessionId ?? "");
		logEvent("session/load", { sessionId, cwd: params.cwd });
		const mcp = connectMcpForSession(params.mcpServers, sessionId);
		sessions.set(sessionId, {
			id: sessionId,
			mcp,
			selectedModel: "mock-fast",
			selectedEffort: "medium",
			loadedFromId: sessionId,
			cancelled: false,
			metaReceived: params._meta,
		});
		const respond = () => {
			sendStdout({
				jsonrpc: "2.0",
				id,
				result: {
					configOptions: sessionConfigOptions("mock-fast", "medium"),
				},
			});
		};
		if (enableSse && mcp?.subscribe) {
			void mcp.subscribe(sessionId).catch(() => undefined).finally(respond);
		} else {
			respond();
		}
		return;
	}

	if (method === "session/set_config_option" && id !== undefined) {
		const sess = sessions.get(String(params.sessionId ?? ""));
		if (sess) {
			if (params.configId === "model" && typeof params.value === "string") {
				sess.selectedModel = params.value;
			} else if (params.configId === "thought_level" && typeof params.value === "string") {
				sess.selectedEffort = params.value;
			}
		}
		sendStdout({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/close" && id !== undefined) {
		const sessionId = String(params.sessionId ?? "");
		logEvent("session/close", { sessionId, mode: closeMode });
		if (closeMode === "missing") {
			sendStdout({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: session/close" } });
			return;
		}
		if (closeMode === "timeout") {
			return;
		}
		const sess = sessions.get(sessionId);
		if (sess) {
			sess.cancelled = true;
			for (const fn of sess.onCancel?.splice(0) ?? []) fn();
			if (sess.mcp && sess.mcp !== armedLateTool?.mcp) {
				sess.mcp.close();
			}
		}
		sessions.delete(sessionId);
		sendStdout({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/cancel") {
		const sess = sessions.get(String(params.sessionId ?? ""));
		if (sess) {
			sess.cancelled = true;
			for (const fn of sess.onCancel?.splice(0) ?? []) fn();
		}
		return;
	}

	if (method === "session/prompt" && id !== undefined) {
		void handlePrompt(id, params);
	}
}
