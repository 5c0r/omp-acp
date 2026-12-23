import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model } from "@oh-my-pi/pi-ai";

export class TestEventStream implements AssistantMessageEventStream {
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

export function makeModel(provider: string, id = "mock-pro"): Model {
	return {
		id,
		name: id,
		api: "acp",
		provider,
		baseUrl: `acp://${provider}`,
		reasoning: true,
		thinking: { mode: "effort", efforts: ["minimal", "low", "medium", "high", "xhigh"] },
		input: ["text", "image"],
		cost: { input: 10, output: 20, cacheRead: 2, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}
