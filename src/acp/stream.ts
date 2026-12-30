import type { AnyMessage, Stream } from "@oh-my-pi/pi-utils/acp";
import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";
import { isPlainRecord } from "../config/schema";

interface ChildProcessAcpTransportOptions {
	input: ReadableStreamLike;
	output: WritableStreamLike;
	onDiagnostic?: (line: string) => void;
}

/** Unlike ndJsonStream, tolerate banners on stdout and report them if the handshake never arrives. */
export class ChildProcessAcpTransport {
	readonly stream: Stream;
	readonly #decoder = new TextDecoder();
	readonly #onDiagnostic?: (line: string) => void;
	#controller?: ReadableStreamDefaultController<AnyMessage>;
	#buffer = "";
	#banners: string[] | undefined = [];
	#draining?: (error: Error) => void;

	constructor({ input, output, onDiagnostic }: ChildProcessAcpTransportOptions) {
		this.#onDiagnostic = onDiagnostic;
		this.stream = {
			readable: new ReadableStream<AnyMessage>({
				start: controller => {
					this.#controller = controller;
				},
			}),
			// RpcConnection serializes writes, including notifications and permission replies.
			writable: new WritableStream<AnyMessage>({
				write: message => this.#write(output, message),
			}),
		};

		input.on("data", chunk => {
			if (!this.#controller) return;
			this.#buffer += typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
			let start = 0;
			let end: number;
			while ((end = this.#buffer.indexOf("\n", start)) !== -1) {
				this.#acceptLine(this.#buffer.slice(start, end).trim());
				start = end + 1;
			}
			if (start) this.#buffer = this.#buffer.slice(start);
		});
		const eof = () => {
			if (!this.#controller) return;
			this.#acceptLine((this.#buffer + this.#decoder.decode()).trim());
			if (this.#banners?.length) {
				this.close(new Error(`ACP stdout closed before JSON-RPC handshake; non-JSON stdout: ${this.#banners.join(" | ")}`));
			} else {
				// A clean close drains queued responses, including an unterminated final line.
				this.close();
			}
		};
		input.once("end", eof);
		input.once("close", eof);
		input.on("error", error => this.close(error));
		output.on("error", error => this.close(error));
	}

	close(error?: Error): void {
		if (!this.#controller) return;
		if (error) this.#controller.error(error);
		else this.#controller.close();
		this.#controller = undefined;
		this.#buffer = "";
		this.#draining?.(error ?? new Error("ACP RPC output stream closed while draining"));
	}

	#acceptLine(line: string): void {
		if (!line) return;
		let frame: unknown;
		try {
			frame = JSON.parse(line);
		} catch {
			const snippet = line.slice(0, 256);
			if (this.#banners?.length === 4) this.#banners.shift();
			this.#banners?.push(snippet);
			this.#onDiagnostic?.(`malformed-json: ${snippet}`);
			return;
		}
		if (!isPlainRecord(frame) || frame.jsonrpc !== "2.0") {
			this.#onDiagnostic?.(`non-jsonrpc-frame: ${line.slice(0, 256)}`);
			return;
		}
		const { id, method, params, error, result } = frame;
		if (id != null && typeof id !== "number" && typeof id !== "string") return;
		this.#banners = undefined;
		if (method !== undefined) {
			if (typeof method !== "string") return;
			if (id == null) this.#controller?.enqueue({ jsonrpc: "2.0", method, params });
			else this.#controller?.enqueue({ jsonrpc: "2.0", id, method, params });
		} else if (id != null) {
			if (error == null || ("result" in frame && !isPlainRecord(error))) {
				this.#controller?.enqueue({ jsonrpc: "2.0", id, result });
				return;
			}
			// Don't let malformed error fields escape RpcConnection's response handler.
			const details = isPlainRecord(error) ? error : undefined;
			const code = typeof details?.code === "number" ? details.code : -32603;
			const text = details ? details.message : error;
			const message = typeof text === "string" ? text : "Unknown JSON-RPC error";
			this.#controller?.enqueue({ jsonrpc: "2.0", id, error: { code, message, data: details?.data } });
		}
	}

	#write(output: WritableStreamLike, message: AnyMessage): Promise<void> {
		if (!this.#controller || output.writableEnded || output.destroyed) {
			throw new Error("ACP RPC output stream is closed");
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const onDrain = () => finish();
		const onClose = () => finish(new Error("ACP RPC output stream closed while draining"));
		let settled = false;
		const finish = (error?: Error | null) => {
			if (settled) return;
			settled = true;
			if (this.#draining) {
				output.removeListener("drain", onDrain);
				output.removeListener("close", onClose);
				this.#draining = undefined;
			}
			if (error) reject(error);
			else resolve();
		};
		const ready = output.write(`${stringifyJsonLine(message)}\n`, error => {
			if (error) finish(error);
		});
		if (ready) finish();
		else if (!settled) {
			this.#draining = finish;
			output.once("drain", onDrain);
			output.once("close", onClose);
		}
		return promise;
	}
}
