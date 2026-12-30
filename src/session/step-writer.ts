import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	TextContent,
	ThinkingContent,
	ToolCall,
	Usage,
} from "@oh-my-pi/pi-ai";
import type { AcpUsage, SessionUpdateUsage } from "../acp/protocol";

export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export function mapAcpUsage(usage?: AcpUsage, usageUpdate?: SessionUpdateUsage): Usage {
	const src = usage ?? usageUpdate?.usage;
	const input = src?.inputTokens ?? src?.input_tokens ?? 0;
	const output = src?.outputTokens ?? src?.output_tokens ?? 0;
	const cacheRead = src?.cachedReadTokens ?? src?.cached_read_tokens ?? 0;
	const cacheWrite = src?.cachedWriteTokens ?? src?.cached_write_tokens ?? 0;
	const reasoningTokens = src?.thoughtTokens ?? src?.thought_tokens;
	const totalTokens = src?.totalTokens ?? src?.total_tokens ?? input + output + cacheRead + cacheWrite;
	const contextTokens = usageUpdate?.used ?? src?.used;

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		...(contextTokens !== undefined ? { contextTokens } : {}),
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export function subtractUsage(current: Usage, baseline: Usage): Usage {
	const input = Math.max(0, current.input - baseline.input);
	const output = Math.max(0, current.output - baseline.output);
	const cacheRead = Math.max(0, current.cacheRead - baseline.cacheRead);
	const cacheWrite = Math.max(0, current.cacheWrite - baseline.cacheWrite);
	const reasoningTokens =
		current.reasoningTokens !== undefined
			? Math.max(0, current.reasoningTokens - (baseline.reasoningTokens ?? 0))
			: undefined;

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		...(current.contextTokens !== undefined ? { contextTokens: current.contextTokens } : {}),
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export class StepWriter {
	readonly output: AssistantMessage;
	readonly #model: Model;
	readonly #stream: AssistantMessageEventStream;
	readonly #calculateCost: (model: Model, usage: Usage) => void;
	readonly #startedAt: number;

	#textIndex: number | undefined;
	#thinkingIndex: number | undefined;
	#firstTokenAt: number | undefined;
	#ended = false;
	#deferDepth = 0;
	#pendingTerminal: (() => void) | undefined;

	constructor(
		model: Model,
		stream: AssistantMessageEventStream,
		calculateCost: (model: Model, usage: Usage) => void,
	) {
		this.#model = model;
		this.#stream = stream;
		this.#calculateCost = calculateCost;
		this.#startedAt = Date.now();
		this.output = {
			role: "assistant",
			content: [],
			api: "acp",
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: "stop",
			timestamp: this.#startedAt,
		};
		this.#stream.push({ type: "start", partial: this.output });
	}

	get done(): boolean {
		return this.#ended;
	}

	deferTerminal(): () => void {
		this.#deferDepth++;
		let flushed = false;
		return () => {
			if (flushed) return;
			flushed = true;
			this.#deferDepth = Math.max(0, this.#deferDepth - 1);
			if (this.#deferDepth === 0 && this.#pendingTerminal) {
				const publish = this.#pendingTerminal;
				this.#pendingTerminal = undefined;
				publish();
			}
		};
	}

	thinking(delta: string): void {
		if (this.#ended || delta.length === 0) return;
		this.#recordFirstToken();
		this.#endText();

		if (this.#thinkingIndex === undefined) {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			this.#thinkingIndex = this.output.content.push(block) - 1;
			this.#stream.push({
				type: "thinking_start",
				contentIndex: this.#thinkingIndex,
				partial: this.output,
			});
		}

		const block = this.output.content[this.#thinkingIndex] as ThinkingContent;
		block.thinking += delta;
		this.#stream.push({
			type: "thinking_delta",
			contentIndex: this.#thinkingIndex,
			delta,
			partial: this.output,
		});
	}

	text(delta: string): void {
		if (this.#ended || delta.length === 0) return;
		this.#recordFirstToken();
		this.#endThinking();

		if (this.#textIndex === undefined) {
			const block: TextContent = { type: "text", text: "" };
			this.#textIndex = this.output.content.push(block) - 1;
			this.#stream.push({
				type: "text_start",
				contentIndex: this.#textIndex,
				partial: this.output,
			});
		}

		const block = this.output.content[this.#textIndex] as TextContent;
		block.text += delta;
		this.#stream.push({
			type: "text_delta",
			contentIndex: this.#textIndex,
			delta,
			partial: this.output,
		});
	}

	toolCall(call: ToolCall): void {
		if (this.#ended) return;
		this.#recordFirstToken();
		this.#endThinking();
		this.#endText();

		const index = this.output.content.push(call) - 1;
		this.#stream.push({
			type: "toolcall_start",
			contentIndex: index,
			partial: this.output,
		});
		this.#stream.push({
			type: "toolcall_delta",
			contentIndex: index,
			delta: JSON.stringify(call.arguments),
			partial: this.output,
		});
		this.#stream.push({
			type: "toolcall_end",
			contentIndex: index,
			toolCall: call,
			partial: this.output,
		});
	}

	applyUsage(usage: Usage): void {
		if (this.#ended) return;
		this.output.usage = usage;
		this.#calculateCost(this.#model, this.output.usage);
	}

	finish(reason: "stop" | "length" | "toolUse"): void {
		if (this.#ended) return;
		this.#endThinking();
		this.#endText();
		this.#ended = true;

		this.output.stopReason = reason;
		this.output.duration = Date.now() - this.#startedAt;
		if (this.#firstTokenAt !== undefined) {
			this.output.ttft = this.#firstTokenAt - this.#startedAt;
		}
		this.#calculateCost(this.#model, this.output.usage);
		this.#publishTerminal(() => {
			this.#stream.push({ type: "done", reason, message: this.output });
			this.#stream.end(this.output);
		});
	}

	fail(error: unknown, recovery?: { requiresCompaction: boolean }): void {
		if (this.#ended) return;
		this.#endThinking();
		this.#endText();
		this.#ended = true;

		this.output.stopReason = "error";
		this.output.errorMessage = error instanceof Error ? error.message : String(error);
		if (recovery?.requiresCompaction) this.output.errorRequiresCompaction = true;
		const status: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
		if (typeof status === "number") this.output.errorStatus = status;
		const errorId: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "errorId") : undefined;
		if (typeof errorId === "number") this.output.errorId = errorId;
		const classification: unknown =
			typeof error === "object" && error !== null ? Reflect.get(error, "errorClassificationMessage") : undefined;
		if (typeof classification === "string") this.output.errorClassificationMessage = classification;
		this.output.duration = Date.now() - this.#startedAt;
		this.#publishTerminal(() => {
			this.#stream.push({ type: "error", reason: "error", error: this.output });
			this.#stream.end(this.output);
		});
	}

	abort(message = "Request was aborted"): void {
		if (this.#ended) return;
		this.#endThinking();
		this.#endText();
		this.#ended = true;

		this.output.stopReason = "aborted";
		this.output.errorMessage = message;
		this.output.duration = Date.now() - this.#startedAt;
		this.#publishTerminal(() => {
			this.#stream.push({ type: "error", reason: "aborted", error: this.output });
			this.#stream.end(this.output);
		});
	}


	#publishTerminal(publish: () => void): void {
		if (this.#deferDepth > 0) {
			this.#pendingTerminal = publish;
			return;
		}
		publish();
	}
	#recordFirstToken(): void {
		if (this.#firstTokenAt === undefined) {
			this.#firstTokenAt = Date.now();
		}
	}

	#endText(): void {
		if (this.#textIndex === undefined) return;
		const index = this.#textIndex;
		this.#textIndex = undefined;
		const block = this.output.content[index] as TextContent;
		this.#stream.push({
			type: "text_end",
			contentIndex: index,
			content: block.text,
			partial: this.output,
		});
	}

	#endThinking(): void {
		if (this.#thinkingIndex === undefined) return;
		const index = this.#thinkingIndex;
		this.#thinkingIndex = undefined;
		const block = this.output.content[index] as ThinkingContent;
		this.#stream.push({
			type: "thinking_end",
			contentIndex: index,
			content: block.thinking,
			partial: this.output,
		});
	}
}
