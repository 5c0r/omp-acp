import type { AnyMessage, JsonRpcId, Stream } from "@oh-my-pi/pi-utils/acp";
import { isPlainRecord } from "../config/schema";

const OUTBOUND_TRACKER = Symbol("omp-acp.outbound-tracker");
const JSON_LINE_BREAKERS = /[\u0085\u2028\u2029]/g;
const MAX_MALFORMED_LINES = 16;

export interface OutboundRequestTracker {
	readonly method: string;
	readonly wireMethod?: string;
	readonly wireParams?: unknown;
	wireId?: JsonRpcId;
	aborted: boolean;
	settled: boolean;
}

export interface ChildProcessAcpTransportOptions {
	input: ReadableStreamLike;
	output: WritableStreamLike;
	onDiagnostic?: (line: string) => void;
}

/**
 * Bridges Node `ChildProcess` stdio pipes to OMP's Web-Stream ACP `Stream`.
 * Preserves malformed-stdout diagnostics, CRLF/chunked NDJSON decoding,
 * backpressure-aware serialized stdin writes, per-request `$/cancel_request`,
 * and legacy `session/set_model` wire rewriting without duplicating RPC state.
 */
export class ChildProcessAcpTransport {
	readonly #input: ReadableStreamLike;
	readonly #output: WritableStreamLike;
	readonly #onDiagnostic?: (line: string) => void;
	readonly #decoder = new TextDecoder();
	readonly #malformedLines: string[] = [];

	#buffer = "";
	#writeChain: Promise<void> = Promise.resolve();
	#closed = false;
	#outputClosed = false;
	#readableEnded = false;
	#hadValidFrame = false;
	#closeError: Error | undefined;
	#readableController: ReadableStreamDefaultController<AnyMessage> | undefined;

	readonly stream: Stream;

	constructor(options: ChildProcessAcpTransportOptions) {
		this.#input = options.input;
		this.#output = options.output;
		this.#onDiagnostic = options.onDiagnostic;

		const writable = new WritableStream<AnyMessage>({
			write: async message => {
				await this.#handleOutboundMessage(message);
			},
		});

		const readable = new ReadableStream<AnyMessage>({
			start: controller => {
				this.#readableController = controller;
			},
			cancel: () => {
				this.#readableEnded = true;
			},
		});

		this.stream = { writable, readable };

		this.#input.on("data", chunk => {
			this.#onData(chunk);
		});
		this.#input.on("end", () => {
			this.#handleInputEof();
		});
		this.#input.on("close", () => {
			this.#handleInputEof();
		});
		this.#input.on("error", err => {
			this.#handleStreamError(err);
		});
		this.#output.on("error", err => {
			this.#handleOutputError(err);
		});
	}

	get isClosed(): boolean {
		return this.#closed;
	}

	get closeError(): Error | undefined {
		return this.#closeError;
	}

	get malformedStdoutLines(): readonly string[] {
		return this.#malformedLines;
	}

	prepareOutbound<T extends object>(
		method: string,
		params: T,
		rewrite?: { method: string; params: unknown },
	): { tracker: OutboundRequestTracker; taggedParams: T } {
		const tracker: OutboundRequestTracker = {
			method,
			wireMethod: rewrite?.method,
			wireParams: rewrite?.params,
			aborted: false,
			settled: false,
		};
		return {
			tracker,
			taggedParams: { ...params, [OUTBOUND_TRACKER]: tracker },
		};
	}

	cancelOutbound(tracker: OutboundRequestTracker): void {
		if (tracker.aborted) return;
		tracker.aborted = true;
		if (tracker.wireId === undefined) return;
		const requestId = tracker.wireId;
		if (!this.#closed && !this.#outputClosed) {
			void this.#enqueueWrite({
				jsonrpc: "2.0",
				method: "$/cancel_request",
				params: { requestId },
			}).catch(() => undefined);
		}
		this.#enqueueReadable({
			jsonrpc: "2.0",
			id: requestId,
			error: { code: -32800, message: "Request cancelled" },
		});
	}

	close(reason?: Error): void {
		const error = reason ?? new Error("ACP RPC connection closed");
		this.#closeError ??= error;
		this.#closed = true;
		this.#outputClosed = true;
		this.#errorReadable(error);
	}

	async #handleOutboundMessage(message: AnyMessage): Promise<void> {
		let wireMessage: Record<string, unknown> = message as unknown as Record<string, unknown>;
		if ("method" in message && "id" in message && isPlainRecord(message.params)) {
			const tracker = (message.params as Record<symbol, unknown>)[OUTBOUND_TRACKER] as
				| OutboundRequestTracker
				| undefined;
			if (tracker) {
				tracker.wireId = message.id;
				if (tracker.aborted) {
					this.#enqueueReadable({
						jsonrpc: "2.0",
						id: message.id,
						error: { code: -32800, message: "Request cancelled" },
					});
					return;
				}
				if (tracker.wireMethod !== undefined) {
					wireMessage = {
						jsonrpc: "2.0",
						id: message.id,
						method: tracker.wireMethod,
						...(tracker.wireParams === undefined ? {} : { params: tracker.wireParams }),
					};
				}
			}
		}
		await this.#enqueueWrite(wireMessage);
	}

	#enqueueWrite(message: Record<string, unknown>): Promise<void> {
		const line = `${JSON.stringify(message).replace(
			JSON_LINE_BREAKERS,
			ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
		)}\n`;
		const next = this.#writeChain.then(
			() => this.#writeLine(line),
			() => this.#writeLine(line),
		);
		this.#writeChain = next.catch(() => undefined);
		return next;
	}

	#writeLine(line: string): Promise<void> {
		if (this.#closed || this.#outputClosed || this.#output.writableEnded || this.#output.destroyed) {
			return Promise.reject(new Error("ACP RPC output stream is closed"));
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let settled = false;
		let attachedDrainListeners = false;
		const onDrain = () => finish();
		const onClose = () => finish(new Error("ACP RPC output stream closed while draining"));
		const finish = (err?: Error | null) => {
			if (settled) return;
			settled = true;
			if (attachedDrainListeners) {
				this.#output.removeListener?.("drain", onDrain);
				this.#output.removeListener?.("close", onClose);
			}
			if (err) reject(err);
			else resolve();
		};
		try {
			const ok = this.#output.write(line, err => {
				if (err) finish(err);
			});
			if (ok) {
				finish();
			} else if (!settled) {
				attachedDrainListeners = true;
				this.#output.once("drain", onDrain);
				this.#output.once("close", onClose);
			}
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
		}
		return promise;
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
			if (this.#malformedLines.length >= MAX_MALFORMED_LINES) this.#malformedLines.shift();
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

		if (Object.hasOwn(parsed, "method")) {
			if (method === undefined) {
				this.#onDiagnostic?.(`non-jsonrpc-frame: ${line.slice(0, 256)}`);
				return;
			}
			if (hasId) {
				if (typeof parsed.id !== "number" && typeof parsed.id !== "string") {
					this.#onDiagnostic?.(`non-jsonrpc-frame: ${line.slice(0, 256)}`);
					return;
				}
				this.#enqueueReadable({
					jsonrpc: "2.0",
					id: parsed.id,
					method,
					...(Object.hasOwn(parsed, "params") ? { params: parsed.params } : {}),
				});
				return;
			}
			this.#enqueueReadable({
				jsonrpc: "2.0",
				method,
				...(Object.hasOwn(parsed, "params") ? { params: parsed.params } : {}),
			});
			return;
		}

		if (!hasId || (typeof parsed.id !== "number" && typeof parsed.id !== "string")) {
			return;
		}

		if (isPlainRecord(parsed.error)) {
			const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
			const message = typeof parsed.error.message === "string" ? parsed.error.message : "Unknown JSON-RPC error";
			this.#enqueueReadable({
				jsonrpc: "2.0",
				id: parsed.id,
				error: parsed.error.data === undefined ? { code, message } : { code, message, data: parsed.error.data },
			});
			return;
		}

		if (Object.hasOwn(parsed, "error") && parsed.error !== undefined && parsed.error !== null && !Object.hasOwn(parsed, "result")) {
			const message = typeof parsed.error === "string" ? parsed.error : "Unknown JSON-RPC error";
			this.#enqueueReadable({
				jsonrpc: "2.0",
				id: parsed.id,
				error: { code: -32603, message },
			});
			return;
		}

		this.#enqueueReadable({
			jsonrpc: "2.0",
			id: parsed.id,
			result: parsed.result,
		});
	}

	#handleInputEof(): void {
		if (this.#closed) return;
		const remaining = `${this.#buffer}${this.#decoder.decode()}`.trim();
		this.#buffer = "";
		if (remaining.length > 0) {
			this.#handleLine(remaining);
		}
		const error = this.#eofError();
		this.#closeError ??= error;
		this.#closed = true;
		if (!this.#hadValidFrame && this.#malformedLines.length > 0) {
			this.#errorReadable(error);
		} else {
			this.#closeReadable();
		}
	}

	#handleStreamError(error: Error): void {
		if (this.#closed) return;
		this.#closeError ??= error;
		this.#closed = true;
		this.#errorReadable(error);
	}

	#handleOutputError(error: Error): void {
		this.#outputClosed = true;
		if (this.#closed) return;
		this.#closeError ??= error;
		this.#closed = true;
		this.#closeReadable();
	}

	#eofError(): Error {
		if (!this.#hadValidFrame && this.#malformedLines.length > 0) {
			return new Error(
				`ACP stdout closed before JSON-RPC handshake; non-JSON stdout: ${this.#malformedLines.slice(-4).join(" | ")}`,
			);
		}
		return new Error("ACP RPC stdout reached EOF");
	}

	#enqueueReadable(message: AnyMessage): void {
		if (this.#readableEnded || !this.#readableController) return;
		this.#readableController.enqueue(message);
	}

	#closeReadable(): void {
		if (this.#readableEnded || !this.#readableController) return;
		this.#readableEnded = true;
		this.#readableController.close();
	}

	#errorReadable(error: Error): void {
		if (this.#readableEnded || !this.#readableController) return;
		this.#readableEnded = true;
		this.#readableController.error(error);
	}
}
