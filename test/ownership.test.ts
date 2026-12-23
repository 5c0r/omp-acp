import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai";
import { AcpDiagnostics, DIAGNOSTIC_REASONS, DIAGNOSTIC_ROUTES, DIAGNOSTIC_STAGES } from "../src/diagnostics";
import { createAcpStreamSimple, sessionStateKey } from "../src/provider/stream";
import type { AcpSessionHost } from "../src/session/host";
import { type AcpServerConfig, defaultCalculateCost, type HostBindings } from "../src/types";

const MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/mock-acp-server.ts", import.meta.url));
const ALLOWED_DIAGNOSTIC_KEYS = new Set<string>([
	...DIAGNOSTIC_STAGES.filter(stage => stage !== "other"),
	...DIAGNOSTIC_REASONS,
	...DIAGNOSTIC_ROUTES,
]);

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

class RecordingDiagnostics extends AcpDiagnostics {
	readonly calls: Array<{ stage: string; durationMs?: number }> = [];

	override record(stage: string, durationMs?: number): void {
		this.calls.push(durationMs !== undefined ? { stage, durationMs } : { stage });
		super.record(stage, durationMs);
	}
}

function makeModel(provider: string, id = "mock-pro"): Model {
	return {
		id,
		name: id,
		api: "acp",
		provider,
		baseUrl: `acp://${provider}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 10, output: 20, cacheRead: 2, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

function makeMockConfig(): AcpServerConfig {
	return {
		name: "Mock ACP",
		command: process.execPath,
		args: ["run", MOCK_SERVER_PATH],
		env: { BUN_BE_BUN: "1" },
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await sleep(10);
	}
	throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

let tmpRoot = "";
const hostsToDispose: AcpSessionHost[] = [];

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-ownership-test-"));
});

afterEach(async () => {
	for (const host of hostsToDispose.splice(0, hostsToDispose.length)) {
		await host.dispose();
	}
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

function makeBindings(): HostBindings {
	return {
		getAgentDir: () => path.join(tmpRoot, "agent"),
		createStream: () => new TestEventStream(),
		calculateCost: defaultCalculateCost,
	};
}

async function collectMessage(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
	for await (const _ of stream) {
		// drain stream to completion
	}
	return stream.result();
}

describe("ACP host ownership, releaseSession, and diagnostics", () => {
	test("registers and deregisters retained and ephemeral hosts exactly once", async () => {
		const created: AcpSessionHost[] = [];
		const disposed: AcpSessionHost[] = [];
		const streamSimple = createAcpStreamSimple({
			serverId: "mock",
			config: makeMockConfig(),
			hostBindings: makeBindings(),
			onHostCreated: host => {
				created.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: host => {
				disposed.push(host);
			},
		});

		// Ephemeral success path (no providerSessionState)
		const ephMsg = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "ephemeral hello", timestamp: 1 }] },
				{ cwd: tmpRoot },
			),
		);
		expect(ephMsg.stopReason).toBe("stop");
		await waitFor(() => disposed.length === 1, 2_000, "ephemeral host disposal");
		expect(created).toHaveLength(1);
		expect(disposed).toEqual([created[0]]);
		expect(created[0]!.isDisposed).toBe(true);
		expect(created[0]!.hasLiveProcess).toBe(false);

		// Ephemeral failure path (non-existent command)
		const failCreated: AcpSessionHost[] = [];
		const failDisposed: AcpSessionHost[] = [];
		const failingStream = createAcpStreamSimple({
			serverId: "bad",
			config: { command: path.join(tmpRoot, "does-not-exist-acp-bin") },
			hostBindings: makeBindings(),
			onHostCreated: host => {
				failCreated.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: host => {
				failDisposed.push(host);
			},
		});
		const failMsg = await collectMessage(
			failingStream(
				makeModel("bad"),
				{ messages: [{ role: "user", content: "fail", timestamp: 1 }] },
				{ cwd: tmpRoot, cacheRetention: "none", sessionId: "eph-fail", providerSessionState: new Map() },
			),
		);
		expect(failMsg.stopReason).toBe("error");
		await waitFor(() => failDisposed.length === 1, 2_000, "failing ephemeral disposal");
		expect(failCreated).toHaveLength(1);
		expect(failDisposed).toEqual([failCreated[0]]);
		expect(failCreated[0]!.isDisposed).toBe(true);

		// Retained host: single create across turns, single dispose across repeated close/dispose calls
		const stateMap = new Map<string, ProviderSessionState>();
		const key = sessionStateKey("mock", "ret-1");
		const m1 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "turn 1", timestamp: 1 }] },
				{ sessionId: "ret-1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m1.stopReason).toBe("stop");
		expect(created).toHaveLength(2);
		expect(disposed).toHaveLength(1);
		const retained = created[1]!;
		expect(stateMap.get(key)).toBe(retained);

		const m2 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{
					messages: [
						{ role: "user", content: "turn 1", timestamp: 1 },
						m1,
						{ role: "user", content: "turn 2", timestamp: 2 },
					],
				},
				{ sessionId: "ret-1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m2.stopReason).toBe("stop");
		expect(created).toHaveLength(2);
		expect(disposed).toHaveLength(1);

		retained.close();
		retained.close();
		await Promise.all([retained.dispose(), retained.dispose()]);
		expect(retained.isDisposed).toBe(true);
		expect(retained.hasLiveProcess).toBe(false);
		expect(stateMap.has(key)).toBe(false);
		expect(disposed).toEqual([created[0], retained]);
	});

	test("child shutdown via releaseSession leaves parent warm and only closes matching sessionId", async () => {
		const created: AcpSessionHost[] = [];
		const disposed: AcpSessionHost[] = [];
		const streamSimple = createAcpStreamSimple({
			serverId: "mock",
			config: makeMockConfig(),
			hostBindings: makeBindings(),
			onHostCreated: host => {
				created.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: host => {
				disposed.push(host);
			},
		});

		const parentState = new Map<string, ProviderSessionState>();
		const childState = new Map<string, ProviderSessionState>();
		const parentKey = sessionStateKey("mock", "parent-1");
		const childKey = sessionStateKey("mock", "child-1");

		const p1 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "parent turn 1", timestamp: 1 }] },
				{ sessionId: "parent-1", cwd: tmpRoot, providerSessionState: parentState },
			),
		);
		expect(p1.stopReason).toBe("stop");
		const parentHost = parentState.get(parentKey) as AcpSessionHost;
		expect(parentHost).toBeDefined();
		const parentRemoteSessionId = parentHost.activeSessionId;
		expect(parentRemoteSessionId).toBeDefined();

		const c1 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "child turn 1", timestamp: 2 }] },
				{
					sessionId: "child-1",
					parentSessionId: "parent-1",
					cwd: tmpRoot,
					providerSessionState: childState,
					parentProviderSessionState: parentState,
				},
			),
		);
		expect(c1.stopReason).toBe("stop");
		const childHost = childState.get(childKey) as AcpSessionHost;
		expect(childHost).toBeDefined();
		expect(childHost).not.toBe(parentHost);
		expect(parentState.size).toBe(1);
		expect(parentState.get(parentKey)).toBe(parentHost);

		// Mismatching releaseSession calls must be no-ops.
		parentHost.releaseSession?.("child-1");
		childHost.releaseSession?.("parent-1");
		expect(parentHost.isDisposed).toBe(false);
		expect(parentHost.hasLiveProcess).toBe(true);
		expect(childHost.isDisposed).toBe(false);
		expect(disposed).toHaveLength(0);

		// Matching child shutdown closes only child and removes it from childState.
		childHost.releaseSession?.("child-1");
		expect(childHost.isDisposed).toBe(true);
		expect(childHost.hasLiveProcess).toBe(false);
		expect(childState.has(childKey)).toBe(false);
		expect(disposed).toEqual([childHost]);
		await childHost.dispose();

		// Parent stays warm and reuses the same remote session.
		expect(parentHost.isDisposed).toBe(false);
		expect(parentHost.hasLiveProcess).toBe(true);
		expect(parentState.get(parentKey)).toBe(parentHost);
		const p2 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{
					messages: [
						{ role: "user", content: "parent turn 1", timestamp: 1 },
						p1,
						{ role: "user", content: "parent turn 2", timestamp: 3 },
					],
				},
				{ sessionId: "parent-1", cwd: tmpRoot, providerSessionState: parentState },
			),
		);
		expect(p2.stopReason).toBe("stop");
		expect(parentState.get(parentKey)).toBe(parentHost);
		expect(parentHost.activeSessionId).toBe(parentRemoteSessionId);
		expect(created).toHaveLength(2);

		// Matching parent shutdown closes parent exactly once.
		parentHost.releaseSession?.("parent-1");
		parentHost.releaseSession?.("parent-1");
		expect(parentHost.isDisposed).toBe(true);
		expect(parentState.has(parentKey)).toBe(false);
		expect(disposed).toEqual([childHost, parentHost]);
		await parentHost.dispose();
	});

	test("side requests never mutate parentProviderSessionState", async () => {
		const created: AcpSessionHost[] = [];
		const disposed: AcpSessionHost[] = [];
		const streamSimple = createAcpStreamSimple({
			serverId: "mock",
			config: makeMockConfig(),
			hostBindings: makeBindings(),
			onHostCreated: host => {
				created.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: host => {
				disposed.push(host);
			},
		});

		const parentState = new Map<string, ProviderSessionState>();
		const parentKey = sessionStateKey("mock", "parent-1");
		const p1 = await collectMessage(
			streamSimple(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "parent hello", timestamp: 1 }] },
				{ sessionId: "parent-1", cwd: tmpRoot, providerSessionState: parentState },
			),
		);
		expect(p1.stopReason).toBe("stop");
		const parentHost = parentState.get(parentKey) as AcpSessionHost;
		const parentRemoteSessionId = parentHost.activeSessionId;

		const sideVariants = [
			{
				sessionId: "side-1",
				parentSessionId: "parent-1",
				providerSessionState: parentState,
				parentProviderSessionState: parentState,
			},
			{
				sessionId: "parent-1",
				parentSessionId: "parent-1",
				providerSessionState: parentState,
				parentProviderSessionState: parentState,
			},
			{
				sessionId: "side-2",
				parentSessionId: "parent-1",
				providerSessionState: parentState,
			},
			{
				sessionId: "side-3",
				parentProviderSessionState: parentState,
			},
			{
				sessionId: "side-4",
				providerSessionState: parentState,
				parentProviderSessionState: parentState,
			},
		];

		for (let i = 0; i < sideVariants.length; i++) {
			const msg = await collectMessage(
				streamSimple(
					makeModel("mock"),
					{ messages: [{ role: "user", content: `side request ${i}`, timestamp: 10 + i }] },
					{ cwd: tmpRoot, ...sideVariants[i] },
				),
			);
			expect(msg.stopReason).toBe("stop");
			await waitFor(() => disposed.length === i + 1, 2_000, `side request ${i} disposal`);
			expect(parentState.size).toBe(1);
			expect(parentState.get(parentKey)).toBe(parentHost);
			expect(parentHost.isDisposed).toBe(false);
			expect(parentHost.hasLiveProcess).toBe(true);
			expect(parentHost.activeSessionId).toBe(parentRemoteSessionId);
		}

		expect(created).toHaveLength(1 + sideVariants.length);
		expect(disposed).toEqual(created.slice(1));
	});

	test("replaces stale config and disposed hosts without reusing or lingering", async () => {
		const created: AcpSessionHost[] = [];
		const disposed: AcpSessionHost[] = [];
		const cfg1 = makeMockConfig();
		const cfg2: AcpServerConfig = { ...cfg1 };
		const bindings = makeBindings();
		const callbacks = {
			onHostCreated: (host: AcpSessionHost) => {
				created.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: (host: AcpSessionHost) => {
				disposed.push(host);
			},
		};

		const stateMap = new Map<string, ProviderSessionState>();
		const key = sessionStateKey("mock", "cfg-s1");

		const streamV1a = createAcpStreamSimple({ serverId: "mock", config: cfg1, hostBindings: bindings, ...callbacks });
		const m1 = await collectMessage(
			streamV1a(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "v1a", timestamp: 1 }] },
				{ sessionId: "cfg-s1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m1.stopReason).toBe("stop");
		const host1 = created[0]!;
		expect(host1.config).toBe(cfg1);

		// Unchanged config object identity reuses host warm.
		const streamV1b = createAcpStreamSimple({ serverId: "mock", config: cfg1, hostBindings: bindings, ...callbacks });
		const m2 = await collectMessage(
			streamV1b(
				makeModel("mock"),
				{
					messages: [
						{ role: "user", content: "v1a", timestamp: 1 },
						m1,
						{ role: "user", content: "v1b", timestamp: 2 },
					],
				},
				{ sessionId: "cfg-s1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m2.stopReason).toBe("stop");
		expect(created).toHaveLength(1);
		expect(stateMap.get(key)).toBe(host1);

		// New config object identity forces replacement and disposes old host.
		const streamV2 = createAcpStreamSimple({ serverId: "mock", config: cfg2, hostBindings: bindings, ...callbacks });
		const m3 = await collectMessage(
			streamV2(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "v2", timestamp: 3 }] },
				{ sessionId: "cfg-s1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m3.stopReason).toBe("stop");
		expect(created).toHaveLength(2);
		const host2 = created[1]!;
		expect(host2).not.toBe(host1);
		expect(host2.config).toBe(cfg2);
		expect(host1.isDisposed).toBe(true);
		expect(disposed).toEqual([host1]);
		expect(stateMap.get(key)).toBe(host2);

		// Even if a disposed host is re-inserted into stateMap, it is replaced without double-deregistering.
		await host2.dispose();
		expect(stateMap.has(key)).toBe(false);
		expect(disposed).toEqual([host1, host2]);
		stateMap.set(key, host2);

		const m4 = await collectMessage(
			streamV2(
				makeModel("mock"),
				{ messages: [{ role: "user", content: "after disposed", timestamp: 4 }] },
				{ sessionId: "cfg-s1", cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(m4.stopReason).toBe("stop");
		expect(created).toHaveLength(3);
		const host3 = created[2]!;
		expect(host3).not.toBe(host2);
		expect(host3.isDisposed).toBe(false);
		expect(stateMap.get(key)).toBe(host3);
		expect(disposed).toEqual([host1, host2]);

		// Sync close() removes closed host immediately so it does not linger.
		host3.close();
		expect(host3.isDisposed).toBe(true);
		expect(stateMap.has(key)).toBe(false);
		expect(disposed).toEqual([host1, host2, host3]);
		await host3.dispose();
		expect(disposed).toEqual([host1, host2, host3]);
	});

	test("dispose while launching prevents publishing stale process and terminates subprocess", async () => {
		const pidFile = path.join(tmpRoot, "slow-init.pid");
		const slowScript = path.join(tmpRoot, "slow-init-server.ts");
		await fs.writeFile(
			slowScript,
			[
				'import { writeFileSync } from "node:fs";',
				"const pidFile = process.argv[2];",
				"if (pidFile) writeFileSync(pidFile, String(process.pid));",
				"process.stdin.resume();",
				"setInterval(() => {}, 1000);",
			].join("\n"),
			"utf8",
		);

		const created: AcpSessionHost[] = [];
		const disposed: AcpSessionHost[] = [];
		const stateMap = new Map<string, ProviderSessionState>();
		const key = sessionStateKey("slow", "launch-s1");

		const streamSimple = createAcpStreamSimple({
			serverId: "slow",
			config: {
				command: process.execPath,
				args: ["run", slowScript, pidFile],
				env: { BUN_BE_BUN: "1" },
				startupTimeoutMs: 15_000,
			},
			hostBindings: makeBindings(),
			onHostCreated: host => {
				created.push(host);
				hostsToDispose.push(host);
			},
			onHostDisposed: host => {
				disposed.push(host);
			},
		});

		const stream = streamSimple(
			makeModel("slow"),
			{ messages: [{ role: "user", content: "wait for init", timestamp: 1 }] },
			{ sessionId: "launch-s1", cwd: tmpRoot, providerSessionState: stateMap },
		);

		let spawnedPid = 0;
		await waitFor(async () => {
			if (created.length === 0) return false;
			try {
				const raw = (await fs.readFile(pidFile, "utf8")).trim();
				const parsed = Number(raw);
				if (Number.isInteger(parsed) && parsed > 0) {
					spawnedPid = parsed;
					return true;
				}
			} catch {
				return false;
			}
			return false;
		}, 5_000, "slow subprocess spawn");

		const host = created[0]!;
		const disposeStart = Date.now();
		await host.dispose();
		const disposeElapsed = Date.now() - disposeStart;
		expect(disposeElapsed).toBeLessThan(5_000);

		const msg = await collectMessage(stream);
		expect(msg.stopReason).toBe("error");
		expect(host.isDisposed).toBe(true);
		expect(host.hasLiveProcess).toBe(false);
		expect(host.activeSessionId).toBeUndefined();
		expect(stateMap.has(key)).toBe(false);
		expect(disposed).toEqual([host]);
		await waitFor(() => !isPidAlive(spawnedPid), 2_000, "interrupted subprocess exit");
	});

	test("records allowlisted diagnostics categories with durations and no sensitive labels", async () => {
		const diagnostics = new RecordingDiagnostics();
		const secretServerId = "secret-provider-xyz";
		const secretSessionId = "secret-session-token-999";
		const secretPrompt = "TOP_SECRET_PROMPT_VALUE_123";
		const stateMap = new Map<string, ProviderSessionState>();
		const created: AcpSessionHost[] = [];

		const streamSimple = createAcpStreamSimple({
			serverId: secretServerId,
			config: makeMockConfig(),
			hostBindings: makeBindings(),
			diagnostics,
			onHostCreated: host => {
				created.push(host);
				hostsToDispose.push(host);
			},
		});

		// Retained turn 1
		const r1 = await collectMessage(
			streamSimple(
				makeModel(secretServerId),
				{
					systemPrompt: ["Sys A"],
					messages: [{ role: "user", content: secretPrompt, timestamp: 1 }],
				},
				{ sessionId: secretSessionId, cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(r1.stopReason).toBe("stop");

		// Retained turn 2 with changed system prompt triggers fresh_replay fallback
		const r2 = await collectMessage(
			streamSimple(
				makeModel(secretServerId),
				{
					systemPrompt: ["Sys B"],
					messages: [
						{ role: "user", content: secretPrompt, timestamp: 1 },
						r1,
						{ role: "user", content: "follow up", timestamp: 2 },
					],
				},
				{ sessionId: secretSessionId, cwd: tmpRoot, providerSessionState: stateMap },
			),
		);
		expect(r2.stopReason).toBe("stop");

		await created[0]!.dispose();

		// Ephemeral turn
		const eph = await collectMessage(
			streamSimple(
				makeModel(secretServerId),
				{ messages: [{ role: "user", content: "ephemeral diag", timestamp: 3 }] },
				{ cwd: tmpRoot },
			),
		);
		expect(eph.stopReason).toBe("stop");
		await waitFor(
			() => diagnostics.calls.some(call => call.stage === "reason.dispose_ephemeral"),
			2_000,
			"ephemeral diagnostic record",
		);

		const byStage = new Map<string, Array<number | undefined>>();
		for (const call of diagnostics.calls) {
			expect(ALLOWED_DIAGNOSTIC_KEYS.has(call.stage)).toBe(true);
			const list = byStage.get(call.stage) ?? [];
			list.push(call.durationMs);
			byStage.set(call.stage, list);
		}

		expect(byStage.get("stream.request")?.length).toBeGreaterThanOrEqual(3);
		expect(byStage.get("stream.complete")?.every(d => typeof d === "number" && d >= 0)).toBe(true);
		expect(byStage.get("host.start")?.every(d => typeof d === "number" && d >= 0)).toBe(true);
		expect(byStage.get("host.new_session")?.every(d => typeof d === "number" && d >= 0)).toBe(true);
		expect(byStage.get("host.prompt")?.every(d => typeof d === "number" && d >= 0)).toBe(true);
		expect(byStage.get("host.dispose")?.every(d => typeof d === "number" && d >= 0)).toBe(true);
		expect(byStage.get("reason.dispose_retained")).toHaveLength(1);
		expect(byStage.get("reason.dispose_ephemeral")).toHaveLength(1);
		expect(byStage.get("reason.fallback")?.length).toBeGreaterThanOrEqual(1);
		expect(byStage.has("route.fresh_replay")).toBe(true);

		const summary = diagnostics.summary();
		expect(summary).not.toContain("other=");
		expect(summary).not.toContain(secretServerId);
		expect(summary).not.toContain(secretSessionId);
		expect(summary).not.toContain(secretPrompt);
		expect(summary).not.toContain(tmpRoot);
		expect(summary).not.toContain(MOCK_SERVER_PATH);
	});
});
