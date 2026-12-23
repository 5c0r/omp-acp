import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Tool } from "@oh-my-pi/pi-ai";
import type { McpServerSpec } from "../acp/protocol";
import { isPlainRecord } from "../config/schema";
import type { McpToolDefinition, McpToolOutput } from "../types";
import { toMcpTool } from "./schema";

export const MCP_SERVER_NAME = "omp";
export const MCP_PROTOCOL_VERSION = "2025-06-18";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_COALESCE_MS = 10;
const MAX_SSE_SUBSCRIBERS = 8;
const MAX_SSE_PENDING_BYTES = 64 * 1024;
const MAX_SSE_COALESCED_UPDATES = 64;
const SSE_DRAIN_TIMEOUT_MS = 5_000;
const BASH_PROPOSE_PATTERN = /^propose\s+[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOOLS_LIST_CHANGED_EVENT = `event: message\ndata: ${JSON.stringify({
	jsonrpc: "2.0",
	method: "notifications/tools/list_changed",
})}\n\n`;

type McpListedTool = McpToolDefinition & { _meta?: Record<string, unknown> };

interface SseSubscriber {
	readonly notify: () => void;
	readonly close: (destroy: boolean) => void;
}

export interface ParkedToolCall {
	readonly callId: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	settle(output: McpToolOutput): void;
	reject(error: Error): void;
}

export interface McpToolBridgeOptions {
	toolToJsonSchema?: (tool: Tool) => Record<string, unknown>;
	coalesceMs?: number;
	liveToolUpdates?: boolean;
	mcpToolMeta?: Record<string, unknown>;
}

class SocketCleanupRegistry {
	readonly #paths = new Set<string>();
	#installed = false;

	track(sockPath: string): void {
		this.#paths.add(sockPath);
		if (!this.#installed) {
			this.#installed = true;
			process.once("exit", () => {
				for (const p of this.#paths) {
					try {
						fsSync.unlinkSync(p);
					} catch {
						// Socket already removed.
					}
				}
				this.#paths.clear();
			});
		}
	}

	untrack(sockPath: string): void {
		this.#paths.delete(sockPath);
	}
}

const globalSocketCleanup = new SocketCleanupRegistry();

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function buildUnixSocketPath(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	const name = `omp-acp-${uid}-${process.pid}-${randomBytes(4).toString("hex")}.sock`;
	const candidate = path.join(os.tmpdir(), name);
	// macOS AF_UNIX sun_path limit is 104 bytes.
	if (Buffer.byteLength(candidate, "utf8") > 96) {
		return path.join("/tmp", name);
	}
	return candidate;
}

function clonePlainRecord(record: Record<string, unknown>): Record<string, unknown> {
	return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function cloneToolMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!isPlainRecord(meta)) return undefined;
	const cloned = clonePlainRecord(meta);
	return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function canonicalJson(value: unknown): string {
	if (value === undefined) return "undefined";
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(item => (item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : canonicalJson(item))).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	const parts: string[] = [];
	for (const key of keys) {
		const entry = record[key];
		if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
		parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
	}
	return `{${parts.join(",")}}`;
}

function acceptsEventStream(header: string | string[] | undefined): boolean {
	if (header === undefined) return false;
	const raw = Array.isArray(header) ? header.join(",") : header;
	for (const part of raw.split(",")) {
		const segments = part.split(";");
		const mediaType = segments[0]?.trim().toLowerCase();
		if (mediaType !== "text/event-stream") continue;
		let rejected = false;
		for (let i = 1; i < segments.length; i++) {
			const param = segments[i]!.trim().toLowerCase();
			if (!param.startsWith("q=")) continue;
			const q = Number.parseFloat(param.slice(2).trim());
			if (!Number.isFinite(q) || q <= 0) {
				rejected = true;
				break;
			}
		}
		if (!rejected) return true;
	}
	return false;
}

function isPriorityToolCall(name: string, args: Record<string, unknown>): boolean {
	if (name === "ask" || name === "propose") return true;
	if (name !== "bash") return false;
	return typeof args.command === "string" && BASH_PROPOSE_PATTERN.test(args.command.trim());
}

export class McpToolBridge {
	readonly #token = randomBytes(24).toString("hex");
	readonly #toolToJsonSchema?: (tool: Tool) => Record<string, unknown>;
	readonly #coalesceMs: number;
	readonly #liveToolUpdates: boolean;
	readonly #mcpToolMeta: Record<string, unknown> | undefined;

	readonly #parkedCalls = new Map<string, ParkedToolCall>();
	readonly #queuedCalls: ParkedToolCall[] = [];
	readonly #activeSockets = new Set<net.Socket>();
	readonly #sseSubscribers = new Set<SseSubscriber>();

	#tools: McpListedTool[] = [];
	#toolsByName = new Map<string, McpListedTool>();
	#toolsSignature = "[]";
	#stepHandler: ((batch: ParkedToolCall[]) => void) | undefined;
	#coalesceImmediate: NodeTimeout | undefined;
	#coalesceTimer: NodeTimeout | undefined;
	#coalesceUrgent = false;
	#seq = 0;

	#httpServer: http.Server | undefined;
	#httpUrl: string | undefined;
	#unixServer: net.Server | undefined;
	#unixSocketPath: string | undefined;
	#tcpServer: net.Server | undefined;
	#tcpPort: number | undefined;
	#closed = false;

	constructor(options: McpToolBridgeOptions = {}) {
		this.#toolToJsonSchema = options.toolToJsonSchema;
		this.#coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
		this.#liveToolUpdates = options.liveToolUpdates === true;
		this.#mcpToolMeta = cloneToolMeta(options.mcpToolMeta);
	}

	get tcpPort(): number | undefined {
		return this.#tcpPort;
	}

	get httpUrl(): string | undefined {
		return this.#httpUrl;
	}

	get unixSocketPath(): string | undefined {
		return this.#unixSocketPath;
	}

	get tools(): readonly McpToolDefinition[] {
		return this.#tools;
	}

	get hasToolSubscribers(): boolean {
		return this.#sseSubscribers.size > 0;
	}

	setTools(tools: readonly Tool[]): void {
		const nextList: McpListedTool[] = [];
		const nextMap = new Map<string, McpListedTool>();
		for (const tool of tools) {
			const base: McpListedTool = toMcpTool(tool, this.#toolToJsonSchema);
			let meta: Record<string, unknown> | undefined;
			if (this.#mcpToolMeta) {
				meta = isPlainRecord(base._meta)
					? { ...clonePlainRecord(this.#mcpToolMeta), ...clonePlainRecord(base._meta) }
					: clonePlainRecord(this.#mcpToolMeta);
			} else if (isPlainRecord(base._meta)) {
				meta = clonePlainRecord(base._meta);
			}
			const def: McpListedTool = meta ? { ...base, _meta: meta } : base;
			nextList.push(def);
			nextMap.set(def.name, def);
		}
		const nextSignature = canonicalJson(nextList);
		const changed = nextSignature !== this.#toolsSignature;
		this.#tools = nextList;
		this.#toolsByName = nextMap;
		this.#toolsSignature = nextSignature;
		this.#rejectRemovedQueuedCalls(nextMap);
		if (changed) {
			this.#broadcastToolsListChanged();
		}
	}

	hasParkedCalls(): boolean {
		return this.#parkedCalls.size > 0;
	}

	hasQueuedCalls(): boolean {
		return this.#queuedCalls.length > 0;
	}

	parkedCallIds(): string[] {
		return [...this.#parkedCalls.keys()];
	}

	attachStepHandler(handler: (batch: ParkedToolCall[]) => void): () => void {
		this.#stepHandler = handler;
		if (this.#queuedCalls.length > 0) {
			this.#scheduleCoalesceFlush(true);
		}
		return () => {
			if (this.#stepHandler === handler) {
				this.#stepHandler = undefined;
				this.#clearCoalesceTimers();
			}
		};
	}

	resolveCall(callId: string, output: McpToolOutput): boolean {
		const parked = this.#parkedCalls.get(callId);
		if (!parked) return false;
		this.#parkedCalls.delete(callId);
		parked.settle(output);
		return true;
	}

	cancelPendingCalls(reason: string): void {
		this.#clearCoalesceTimers();
		this.#stepHandler = undefined;
		this.#queuedCalls.length = 0;
		const pending = [...this.#parkedCalls.values()];
		this.#parkedCalls.clear();
		for (const call of pending) {
			call.settle({
				content: [{ type: "text", text: reason }],
				isError: true,
			});
		}
	}

	async startHttp(): Promise<McpServerSpec> {
		if (this.#closed) throw new Error("McpToolBridge is already closed");
		if (this.#httpUrl) {
			return {
				type: "http",
				name: MCP_SERVER_NAME,
				url: this.#httpUrl,
				headers: [{ name: "Authorization", value: `Bearer ${this.#token}` }],
			};
		}

		const { promise, resolve, reject } = Promise.withResolvers<number>();
		const server = http.createServer((req, res) => {
			void this.#handleHttpRequest(req, res);
		});
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.unref?.();
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("Failed to resolve HTTP MCP bridge address"));
				return;
			}
			resolve(addr.port);
		});

		const port = await promise;
		this.#httpServer = server;
		this.#httpUrl = `http://127.0.0.1:${port}/mcp`;

		return {
			type: "http",
			name: MCP_SERVER_NAME,
			url: this.#httpUrl,
			headers: [{ name: "Authorization", value: `Bearer ${this.#token}` }],
		};
	}

	async startStdio(): Promise<McpServerSpec> {
		if (this.#closed) throw new Error("McpToolBridge is already closed");
		const relayScriptPath = fileURLToPath(new URL("./stdio-relay.ts", import.meta.url));
		if (this.#unixSocketPath) {
			return {
				name: MCP_SERVER_NAME,
				command: process.execPath,
				args: ["run", relayScriptPath],
				env: [
					{ name: "BUN_BE_BUN", value: "1" },
					{ name: "OMP_ACP_SOCK", value: this.#unixSocketPath },
					{ name: "OMP_ACP_TOKEN", value: this.#token },
				],
			};
		}

		const socketPath = buildUnixSocketPath();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const server = net.createServer(socket => {
			this.#attachStreamSocket(socket, true);
		});
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.unref?.();
			resolve();
		});
		await promise;

		try {
			await fs.chmod(socketPath, 0o600);
		} catch {
			// Best effort on platforms that ignore chmod on Unix sockets.
		}

		this.#unixServer = server;
		this.#unixSocketPath = socketPath;
		globalSocketCleanup.track(socketPath);

		return {
			name: MCP_SERVER_NAME,
			command: process.execPath,
			args: ["run", relayScriptPath],
			env: [
				{ name: "BUN_BE_BUN", value: "1" },
				{ name: "OMP_ACP_SOCK", value: socketPath },
				{ name: "OMP_ACP_TOKEN", value: this.#token },
			],
		};
	}

	async startTcp(): Promise<{ port: number }> {
		if (this.#closed) throw new Error("McpToolBridge is already closed");
		if (this.#tcpPort !== undefined) {
			return { port: this.#tcpPort };
		}

		const { promise, resolve, reject } = Promise.withResolvers<number>();
		const server = net.createServer(socket => {
			this.#attachStreamSocket(socket, false);
		});
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.unref?.();
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("Failed to resolve TCP MCP bridge address"));
				return;
			}
			resolve(addr.port);
		});

		const port = await promise;
		this.#tcpServer = server;
		this.#tcpPort = port;
		return { port };
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.cancelPendingCalls("MCP bridge closed");

		for (const subscriber of [...this.#sseSubscribers]) {
			subscriber.close(true);
		}
		this.#sseSubscribers.clear();

		for (const socket of this.#activeSockets) {
			try {
				socket.destroy?.();
			} catch {
				// Ignore teardown error.
			}
		}
		this.#activeSockets.clear();

		const closes: Promise<void>[] = [];
		if (this.#httpServer) {
			const srv = this.#httpServer;
			this.#httpServer = undefined;
			this.#httpUrl = undefined;
			srv.closeAllConnections?.();
			const { promise, resolve } = Promise.withResolvers<void>();
			srv.close(() => resolve());
			closes.push(promise);
		}
		if (this.#unixServer) {
			const srv = this.#unixServer;
			this.#unixServer = undefined;
			const { promise, resolve } = Promise.withResolvers<void>();
			srv.close(() => resolve());
			closes.push(promise);
		}
		if (this.#tcpServer) {
			const srv = this.#tcpServer;
			this.#tcpServer = undefined;
			this.#tcpPort = undefined;
			const { promise, resolve } = Promise.withResolvers<void>();
			srv.close(() => resolve());
			closes.push(promise);
		}

		await Promise.all(closes);

		if (this.#unixSocketPath) {
			const sockPath = this.#unixSocketPath;
			this.#unixSocketPath = undefined;
			globalSocketCleanup.untrack(sockPath);
			await fs.unlink(sockPath).catch(() => undefined);
		}
	}

	#clearCoalesceTimers(): void {
		if (this.#coalesceImmediate) {
			clearImmediate(this.#coalesceImmediate);
			this.#coalesceImmediate = undefined;
		}
		if (this.#coalesceTimer) {
			clearTimeout(this.#coalesceTimer);
			this.#coalesceTimer = undefined;
		}
		this.#coalesceUrgent = false;
	}

	#scheduleCoalesceFlush(immediateOnly: boolean): void {
		if (!this.#stepHandler) return;
		if (immediateOnly) {
			this.#coalesceUrgent = true;
			if (this.#coalesceTimer) {
				clearTimeout(this.#coalesceTimer);
				this.#coalesceTimer = undefined;
			}
		}
		if (this.#coalesceImmediate || this.#coalesceTimer) return;

		this.#coalesceImmediate = setImmediate(() => {
			this.#coalesceImmediate = undefined;
			const urgent = this.#coalesceUrgent;
			this.#coalesceUrgent = false;
			if (!this.#stepHandler) return;
			if (urgent || this.#coalesceMs <= 0) {
				this.#flushQueuedCalls();
				return;
			}
			this.#coalesceTimer = setTimeout(() => {
				this.#coalesceTimer = undefined;
				this.#flushQueuedCalls();
			}, this.#coalesceMs);
		});
	}

	#flushQueuedCalls(): void {
		this.#clearCoalesceTimers();
		const handler = this.#stepHandler;
		if (!handler || this.#queuedCalls.length === 0) return;
		const batch = this.#queuedCalls.splice(0, this.#queuedCalls.length);
		this.#stepHandler = undefined;
		handler(batch);
	}

	#rejectRemovedQueuedCalls(allowedTools: ReadonlyMap<string, McpListedTool>): void {
		if (this.#queuedCalls.length === 0) return;
		const removed: ParkedToolCall[] = [];
		let writeIdx = 0;
		for (const call of this.#queuedCalls) {
			if (allowedTools.has(call.name)) {
				this.#queuedCalls[writeIdx++] = call;
			} else {
				removed.push(call);
				this.#parkedCalls.delete(call.callId);
			}
		}
		this.#queuedCalls.length = writeIdx;
		if (this.#queuedCalls.length === 0) {
			this.#clearCoalesceTimers();
		}
		for (const call of removed) {
			call.settle({
				content: [
					{
						type: "text",
						text: `Tool "${call.name}" is not available in this omp session.`,
					},
				],
				isError: true,
			});
		}
	}

	#broadcastToolsListChanged(): void {
		if (this.#closed || !this.#liveToolUpdates || this.#sseSubscribers.size === 0) return;
		for (const subscriber of [...this.#sseSubscribers]) {
			subscriber.notify();
		}
	}

	#handleSseSubscribe(req: http.IncomingMessage, res: http.ServerResponse): void {
		if (this.#closed) {
			res.writeHead(503, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "MCP bridge is closed" }));
			return;
		}
		if (this.#sseSubscribers.size >= MAX_SSE_SUBSCRIBERS) {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Too many SSE subscribers" }));
			return;
		}

		let closed = false;
		let waitingDrain = false;
		let pendingDirty = false;
		let coalescedCount = 0;
		let drainTimer: NodeTimeout | undefined;

		const clearDrainTimer = () => {
			if (drainTimer) {
				clearTimeout(drainTimer);
				drainTimer = undefined;
			}
		};

		const closeSubscriber = (destroy: boolean) => {
			if (closed) return;
			closed = true;
			clearDrainTimer();
			this.#sseSubscribers.delete(subscriber);
			try {
				if (destroy) {
					res.destroy?.();
				} else if (!res.writableEnded) {
					res.end();
				}
			} catch {
				// Ignore teardown error.
			}
		};

		const writeEvent = () => {
			if (closed || res.destroyed || res.writableEnded) {
				closeSubscriber(false);
				return;
			}
			if ((res.writableLength ?? 0) > MAX_SSE_PENDING_BYTES) {
				closeSubscriber(true);
				return;
			}
			let ok = false;
			try {
				ok = res.write(TOOLS_LIST_CHANGED_EVENT, err => {
					if (err) closeSubscriber(true);
				});
			} catch {
				closeSubscriber(true);
				return;
			}
			if (!ok) {
				waitingDrain = true;
				clearDrainTimer();
				drainTimer = setTimeout(() => {
					drainTimer = undefined;
					closeSubscriber(true);
				}, SSE_DRAIN_TIMEOUT_MS);
				drainTimer.unref?.();
			}
		};

		const subscriber: SseSubscriber = {
			notify: () => {
				if (closed || res.destroyed || res.writableEnded) {
					closeSubscriber(false);
					return;
				}
				if (waitingDrain) {
					if ((res.writableLength ?? 0) > MAX_SSE_PENDING_BYTES) {
						closeSubscriber(true);
						return;
					}
					pendingDirty = true;
					coalescedCount += 1;
					if (coalescedCount > MAX_SSE_COALESCED_UPDATES) {
						closeSubscriber(true);
					}
					return;
				}
				writeEvent();
			},
			close: closeSubscriber,
		};

		res.on("drain", () => {
			if (closed) return;
			waitingDrain = false;
			coalescedCount = 0;
			clearDrainTimer();
			if (pendingDirty) {
				pendingDirty = false;
				writeEvent();
			}
		});
		res.on("close", () => closeSubscriber(false));
		res.on("finish", () => closeSubscriber(false));
		res.on("error", () => closeSubscriber(true));
		req.on("aborted", () => closeSubscriber(true));
		req.on("error", () => closeSubscriber(true));

		this.#sseSubscribers.add(subscriber);
		try {
			res.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});
			res.flushHeaders?.();
		} catch {
			closeSubscriber(true);
		}
	}

	async #handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const reqUrl = req.url ?? "/";
		const pathname = reqUrl.split("?")[0];
		if (pathname !== "/mcp") {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Not found" }));
			return;
		}

		const authHeader = req.headers.authorization;
		const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
		const expectedAuth = `Bearer ${this.#token}`;
		if (typeof rawAuth !== "string" || !constantTimeEquals(rawAuth, expectedAuth)) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Unauthorized" }));
			return;
		}

		if (req.method === "GET") {
			if (!this.#liveToolUpdates) {
				res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Method Not Allowed" }));
				return;
			}
			if (!acceptsEventStream(req.headers.accept)) {
				res.writeHead(406, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Accept header must include text/event-stream" }));
				return;
			}
			this.#handleSseSubscribe(req, res);
			return;
		}

		if (req.method === "DELETE" || req.method !== "POST") {
			const allow = this.#liveToolUpdates ? "GET, POST" : "POST";
			res.writeHead(405, { Allow: allow, "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Method Not Allowed" }));
			return;
		}

		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const { promise: bodyPromise, resolve: resolveBody, reject: rejectBody } = Promise.withResolvers<string>();

		req.on("data", chunk => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
			totalBytes += buf.length;
			if (totalBytes > MAX_BODY_BYTES) {
				rejectBody(new Error("Request payload too large"));
				req.destroy?.();
				return;
			}
			chunks.push(buf);
		});
		req.on("end", () => {
			resolveBody(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", rejectBody);

		let bodyText: string;
		try {
			bodyText = await bodyPromise;
		} catch (error) {
			res.writeHead(413, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(bodyText);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				}),
			);
			return;
		}

		if (Array.isArray(parsed)) {
			const results = await Promise.all(parsed.map(item => this.#handleRpcMessage(item, "http")));
			const responses = results.filter((r): r is Record<string, unknown> => r !== null);
			if (responses.length === 0) {
				res.writeHead(202);
				res.end();
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(responses));
			return;
		}

		const response = await this.#handleRpcMessage(parsed, "http");
		if (response === null) {
			res.writeHead(202);
			res.end();
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(response));
	}

	#attachStreamSocket(socket: net.Socket, requireHandshake: boolean): void {
		if (this.#closed) {
			socket.destroy?.();
			return;
		}
		socket.setNoDelay?.(true);
		this.#activeSockets.add(socket);

		const decoder = new TextDecoder();
		let buffer = "";
		let authenticated = !requireHandshake;
		let socketClosed = false;

		const cleanup = () => {
			socketClosed = true;
			this.#activeSockets.delete(socket);
		};
		socket.on("close", cleanup);
		socket.on("error", () => {
			cleanup();
			socket.destroy?.();
		});

		socket.on("data", chunk => {
			if (socketClosed) return;
			buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
			if (buffer.length > MAX_BODY_BYTES) {
				socket.destroy?.();
				return;
			}
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				let line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				const trimmed = line.trim();
				if (trimmed.length > 0) {
					if (!authenticated) {
						if (!this.#verifyHandshakeLine(trimmed)) {
							socket.destroy?.();
							return;
						}
						authenticated = true;
					} else {
						void this.#handleStreamLine(socket, trimmed, () => socketClosed);
					}
				}
				nl = buffer.indexOf("\n");
			}
		});
	}

	#verifyHandshakeLine(line: string): boolean {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return false;
		}
		if (!isPlainRecord(parsed)) return false;
		if (parsed.type !== "hello" || typeof parsed.token !== "string") return false;
		return constantTimeEquals(parsed.token, this.#token);
	}

	async #handleStreamLine(socket: net.Socket, line: string, isSocketClosed: () => boolean): Promise<void> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		const response = await this.#handleRpcMessage(parsed, "stream");
		if (response === null || isSocketClosed()) return;
		try {
			socket.write(`${JSON.stringify(response)}\n`);
		} catch {
			socket.destroy?.();
		}
	}

	async #handleRpcMessage(
		raw: unknown,
		transport: "http" | "stream" = "stream",
	): Promise<Record<string, unknown> | null> {
		if (!isPlainRecord(raw) || raw.jsonrpc !== "2.0") {
			const id = isPlainRecord(raw) && (typeof raw.id === "string" || typeof raw.id === "number") ? raw.id : null;
			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32600, message: "Invalid Request" },
			};
		}

		const hasId = Object.hasOwn(raw, "id") && raw.id !== undefined && raw.id !== null;
		const id = hasId && (typeof raw.id === "string" || typeof raw.id === "number") ? raw.id : undefined;
		const method = typeof raw.method === "string" ? raw.method : "";
		const params = isPlainRecord(raw.params) ? raw.params : {};

		// Notifications receive no JSON-RPC response.
		if (id === undefined) {
			return null;
		}

		switch (method) {
			case "initialize":
				return {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: MCP_PROTOCOL_VERSION,
						capabilities: {
							tools: this.#liveToolUpdates && transport === "http" ? { listChanged: true } : {},
						},
						serverInfo: { name: MCP_SERVER_NAME, version: "0.1.0" },
					},
				};
			case "ping":
				return { jsonrpc: "2.0", id, result: {} };
			case "tools/list":
				return { jsonrpc: "2.0", id, result: { tools: this.#tools } };
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : undefined;
				if (!name || !this.#toolsByName.has(name)) {
					return {
						jsonrpc: "2.0",
						id,
						result: {
							content: [
								{
									type: "text",
									text: `Tool "${name ?? ""}" is not available in this omp session.`,
								},
							],
							isError: true,
						},
					};
				}

				const rawArgs = params.arguments;
				if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
					return {
						jsonrpc: "2.0",
						id,
						result: {
							content: [
								{
									type: "text",
									text: `Tool "${name}" requires a JSON object arguments payload.`,
								},
							],
							isError: true,
						},
					};
				}

				const output = await this.#parkToolCall(name, rawArgs ? { ...rawArgs } : {});
				return { jsonrpc: "2.0", id, result: output };
			}
			default:
				return {
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${method}` },
				};
		}
	}

	#parkToolCall(name: string, args: Record<string, unknown>): Promise<McpToolOutput> {
		if (this.#closed) {
			return Promise.resolve({
				content: [{ type: "text", text: "MCP bridge is closed." }],
				isError: true,
			});
		}

		const { promise, resolve, reject } = Promise.withResolvers<McpToolOutput>();
		const callId = `acp_call_${++this.#seq}_${randomUUID().slice(0, 8)}`;
		let settled = false;

		const parked: ParkedToolCall = {
			callId,
			name,
			arguments: args,
			settle: output => {
				if (settled) return;
				settled = true;
				resolve(output);
			},
			reject: error => {
				if (settled) return;
				settled = true;
				reject(error);
			},
		};

		this.#parkedCalls.set(callId, parked);
		this.#queuedCalls.push(parked);

		if (this.#stepHandler) {
			this.#scheduleCoalesceFlush(isPriorityToolCall(name, args));
		}

		return promise;
	}
}
