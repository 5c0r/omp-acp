import { isPlainRecord } from "../config/schema";
import { AcpRpcError } from "./protocol";

export interface NdjsonRpcOptions {
	input: ReadableStreamLike;
	output: WritableStreamLike;
	onRequest?: (method: string, params: unknown) => Promise<unknown>;
	onNotification?: (method: string, params: unknown) => void;
	onDiagnostic?: (line: string) => void;
	onClose?: (error?: Error) => void;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cleanup?: () => void;
}

export class NdjsonRpcConnection {
	readonly #input: ReadableStreamLike;
	readonly #output: WritableStreamLike;
	readonly #onRequest?: (method: string, params: unknown) => Promise<unknown>;
	readonly #onNotification?: (method: string, params: unknown) => void;
	readonly #onDiagnostic?: (line: string) => void;
	readonly #onClose?: (error?: Error) => void;

	readonly #pending = new Map<number, PendingRequest>();
	readonly #decoder = new TextDecoder();
	readonly #malformedLines: string[] = [];

	#nextId = 1;
	#buffer = "";
	#writeChain: Promise<void> = Promise.resolve();
	#closed = false;
	#hadValidFrame = false;

	constructor(options: NdjsonRpcOptions) {
		this.#input = options.input;
		this.#output = options.output;
		this.#onRequest = options.onRequest;
		this.#onNotification = options.onNotification;
		this.#onDiagnostic = options.onDiagnostic;
		this.#onClose = options.onClose;

		this.#input.on("data", chunk => {
			this.#onData(chunk);
		});
		this.#input.on("end", () => {
			this.#handleDisconnect(this.#eofError());
		});
		this.#input.on("close", () => {
			this.#handleDisconnect(this.#eofError());
		});
		this.#input.on("error", err => {
			this.#handleDisconnect(err);
		});
		this.#output.on("error", err => {
			this.#handleDisconnect(err);
		});
	}

	get isClosed(): boolean {
		return this.#closed;
	}

	get malformedStdoutLines(): readonly string[] {
		return this.#malformedLines;
	}

	request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
		if (this.#closed) {
			return Promise.reject(new Error(`ACP RPC connection is closed (method: ${method})`));
		}
		if (signal?.aborted) {
			return Promise.reject(new Error(`ACP RPC request aborted before send (${method})`));
		}

		const id = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				if (!this.#pending.delete(id)) return;
				void this.notify("$/cancel_request", { requestId: id }).catch(() => undefined);
				reject(new Error(`ACP RPC request aborted (${method})`));
			};

			const pending: PendingRequest = {
				resolve: value => resolve(value as T),
				reject,
				cleanup: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
			};

			this.#pending.set(id, pending);
			signal?.addEventListener("abort", onAbort, { once: true });

			const payload: Record<string, unknown> = {
				jsonrpc: "2.0",
				id,
				method,
			};
			if (params !== undefined) payload.params = params;

			void this.#enqueueWrite(payload).catch(error => {
				const entry = this.#pending.get(id);
				if (!entry) return;
				this.#pending.delete(id);
				entry.cleanup?.();
				entry.reject(error instanceof Error ? error : new Error(String(error)));
			});
		});
	}

	notify(method: string, params?: unknown): Promise<void> {
		if (this.#closed) {
			return Promise.reject(new Error(`ACP RPC connection is closed (notification: ${method})`));
		}
		const payload: Record<string, unknown> = {
			jsonrpc: "2.0",
			method,
		};
		if (params !== undefined) payload.params = params;
		return this.#enqueueWrite(payload);
	}

	close(reason?: Error): void {
		this.#handleDisconnect(reason ?? new Error("ACP RPC connection closed"));
	}

	#eofError(): Error {
		if (!this.#hadValidFrame && this.#malformedLines.length > 0) {
			return new Error(
				`ACP stdout closed before JSON-RPC handshake; non-JSON stdout: ${this.#malformedLines.slice(-4).join(" | ")}`,
			);
		}
		return new Error("ACP RPC stdout reached EOF");
	}

	#enqueueWrite(message: Record<string, unknown>): Promise<void> {
		const line = `${JSON.stringify(message)}\n`;
		const next = this.#writeChain.then(
			() => this.#writeLine(line),
			() => this.#writeLine(line),
		);
		this.#writeChain = next.catch(() => undefined);
		return next;
	}

	#writeLine(line: string): Promise<void> {
		if (this.#closed || this.#output.writableEnded || this.#output.destroyed) {
			return Promise.reject(new Error("ACP RPC output stream is closed"));
		}
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error | null) => {
				if (settled) return;
				settled = true;
				if (err) reject(err);
				else resolve();
			};
			try {
				const ok = this.#output.write(line, err => {
					if (err) finish(err);
				});
				if (ok) {
					finish();
				} else {
					this.#output.once("drain", () => finish());
					this.#output.once("close", () => finish(new Error("ACP RPC output stream closed while draining")));
				}
			} catch (error) {
				finish(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	#onData(chunk: Buffer | string): void {
		if (this.#closed) return;
		this.#buffer += typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
		let newlineIndex = this.#buffer.indexOf("\n");
		while (newlineIndex >= 0) {
			let line = this.#buffer.slice(0, newlineIndex);
			this.#buffer = this.#buffer.slice(newlineIndex + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			const trimmed = line.trim();
			if (trimmed.length > 0) {
				this.#handleLine(trimmed);
			}
			newlineIndex = this.#buffer.indexOf("\n");
		}
	}

	#handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			if (this.#malformedLines.length >= 16) this.#malformedLines.shift();
			this.#malformedLines.push(line.slice(0, 256));
			this.#onDiagnostic?.(`malformed-json: ${line.slice(0, 256)}`);
			return;
		}
		if (!isPlainRecord(parsed) || parsed.jsonrpc !== "2.0") {
			this.#onDiagnostic?.(`non-jsonrpc-frame: ${line.slice(0, 256)}`);
			return;
		}
		this.#hadValidFrame = true;

		const hasId = Object.hasOwn(parsed, "id") && parsed.id !== undefined && parsed.id !== null;
		const method = typeof parsed.method === "string" ? parsed.method : undefined;

		if (method !== undefined && hasId) {
			const id = parsed.id;
			if (typeof id !== "number" && typeof id !== "string") return;
			void this.#dispatchInboundRequest(id, method, parsed.params);
			return;
		}

		if (method !== undefined) {
			this.#onNotification?.(method, parsed.params);
			return;
		}

		if (hasId && typeof parsed.id === "number") {
			const pending = this.#pending.get(parsed.id);
			if (!pending) return;
			this.#pending.delete(parsed.id);
			pending.cleanup?.();

			if (isPlainRecord(parsed.error)) {
				const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
				const message =
					typeof parsed.error.message === "string" ? parsed.error.message : "Unknown JSON-RPC error";
				pending.reject(new AcpRpcError(code, message, parsed.error.data));
			} else {
				pending.resolve(parsed.result);
			}
		}
	}

	async #dispatchInboundRequest(id: number | string, method: string, params: unknown): Promise<void> {
		if (!this.#onRequest) {
			void this.#enqueueWrite({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			}).catch(() => undefined);
			return;
		}
		try {
			const result = await this.#onRequest(method, params);
			if (this.#closed) return;
			await this.#enqueueWrite({ jsonrpc: "2.0", id, result });
		} catch (error) {
			if (this.#closed) return;
			const code = error instanceof AcpRpcError ? error.code : -32603;
			const message = error instanceof Error ? error.message : String(error);
			void this.#enqueueWrite({
				jsonrpc: "2.0",
				id,
				error: { code, message },
			}).catch(() => undefined);
		}
	}

	#handleDisconnect(error: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		const entries = [...this.#pending.values()];
		this.#pending.clear();
		for (const pending of entries) {
			pending.cleanup?.();
			pending.reject(error);
		}
		this.#onClose?.(error);
	}
}
