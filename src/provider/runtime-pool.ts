import { createHash } from "node:crypto";
import type { AcpSessionHost } from "../session/host";
import type { AcpServerConfig } from "../types";

const DEFAULT_MAX_IDLE_PROCESSES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;

interface IdleEntry {
	key: string;
	host: AcpSessionHost;
	expiresAt: number;
	timer: NodeTimeout;
}

export function workerKey(cwd: string, apiKey?: string): string {
	const env = Object.entries(process.env)
		.filter((entry): entry is [string, string] => typeof entry[1] === "string")
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256")
		.update(JSON.stringify({ cwd, apiKey: apiKey ?? null, env }))
		.digest("hex");
}

export class AcpRuntimePool {
	readonly #maxIdle: number;
	readonly #idleTimeoutMs: number;
	readonly #entries: IdleEntry[] = [];
	readonly #pendingDisposals = new Set<Promise<void>>();
	#closed = false;
	#closePromise: Promise<void> | undefined;

	constructor(config: AcpServerConfig) {
		const rawMax = config.runtime?.maxIdleProcesses;
		this.#maxIdle =
			typeof rawMax === "number" && Number.isFinite(rawMax)
				? Math.max(0, Math.floor(rawMax))
				: DEFAULT_MAX_IDLE_PROCESSES;
		const rawTimeout = config.runtime?.idleTimeoutMs;
		this.#idleTimeoutMs =
			typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
				? rawTimeout <= 0
					? 0
					: Math.min(Math.floor(rawTimeout), MAX_TIMER_MS)
				: DEFAULT_IDLE_TIMEOUT_MS;
	}

	get idleCount(): number {
		this.#pruneInvalid();
		return this.#entries.length;
	}

	has(host: AcpSessionHost): boolean {
		const now = Date.now();
		return this.#entries.some(
			(entry) =>
				entry.host === host &&
				!entry.host.isDisposed &&
				entry.host.hasLiveProcess &&
				entry.expiresAt > now,
		);
	}

	take(key: string): AcpSessionHost | undefined {
		if (this.#closed) return undefined;
		this.#pruneInvalid();
		for (let i = this.#entries.length - 1; i >= 0; i--) {
			if (this.#entries[i].key !== key) continue;
			const [entry] = this.#entries.splice(i, 1);
			clearTimeout(entry.timer);
			return entry.host;
		}
		return undefined;
	}

	put(key: string, host: AcpSessionHost): boolean {
		if (
			this.#closed ||
			this.#maxIdle <= 0 ||
			this.#idleTimeoutMs <= 0 ||
			host.isDisposed ||
			!host.hasLiveProcess
		) {
			return false;
		}

		const existingIndex = this.#entries.findIndex((entry) => entry.host === host);
		if (existingIndex !== -1) {
			const [existing] = this.#entries.splice(existingIndex, 1);
			clearTimeout(existing.timer);
		}

		this.#pruneInvalid();
		while (this.#entries.length >= this.#maxIdle) {
			const oldest = this.#entries.shift()!;
			this.#evictEntry(oldest);
		}

		const entry: IdleEntry = {
			key,
			host,
			expiresAt: Date.now() + this.#idleTimeoutMs,
			timer: undefined as unknown as NodeTimeout,
		};
		const timer = setTimeout(() => {
			const idx = this.#entries.indexOf(entry);
			if (idx === -1) return;
			this.#entries.splice(idx, 1);
			this.#disposeHost(entry.host);
		}, this.#idleTimeoutMs);
		timer.unref?.();
		entry.timer = timer;
		this.#entries.push(entry);
		return true;
	}

	close(): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		this.#closed = true;
		const entries = this.#entries.splice(0, this.#entries.length);
		for (const entry of entries) {
			clearTimeout(entry.timer);
			this.#disposeHost(entry.host);
		}
		this.#closePromise = Promise.all([...this.#pendingDisposals]).then(() => undefined);
		return this.#closePromise;
	}

	#pruneInvalid(): void {
		const now = Date.now();
		for (let i = this.#entries.length - 1; i >= 0; i--) {
			const entry = this.#entries[i];
			if (entry.host.isDisposed || !entry.host.hasLiveProcess || entry.expiresAt <= now) {
				this.#entries.splice(i, 1);
				this.#evictEntry(entry);
			}
		}
	}

	#evictEntry(entry: IdleEntry): void {
		clearTimeout(entry.timer);
		this.#disposeHost(entry.host);
	}

	#disposeHost(host: AcpSessionHost): void {
		let promise: Promise<void>;
		try {
			promise = Promise.resolve(host.dispose()).catch(() => undefined);
		} catch {
			return;
		}
		this.#pendingDisposals.add(promise);
		void promise.finally(() => {
			this.#pendingDisposals.delete(promise);
		});
	}
}
