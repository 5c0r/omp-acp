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
	Tool,
} from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { AcpProviderManager } from "../src/manager";
import { sessionStateKey } from "../src/provider/stream";
import type { AcpSessionHost } from "../src/session/host";
import { defaultCalculateCost, type HostBindings } from "../src/types";

const MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/mock-acp-server.ts", import.meta.url));
const USAGE_MOCK_SERVER_PATH = fileURLToPath(new URL("./fixtures/usage-mock-server.mjs", import.meta.url));
class SimpleTestStream implements AssistantMessageEventStream {
	readonly #events: AssistantMessageEvent[] = [];
	readonly #result = Promise.withResolvers<AssistantMessage>();
	#done = false;
	#last: AssistantMessage | undefined;

	push(event: AssistantMessageEvent): void {
		this.#events.push(event);
		if (event.type === "done") this.#last = event.message;
		if (event.type === "error") this.#last = event.error;
	}

	end(result?: AssistantMessage): void {
		if (this.#done) return;
		this.#done = true;
		const msg = result ?? this.#last;
		if (msg) this.#result.resolve(msg);
	}

	result(): Promise<AssistantMessage> {
		return this.#result.promise;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		await this.#result.promise;
		for (const ev of this.#events) yield ev;
	}
}

let tmpRoot = "";
let agentDir = "";
let projectDir = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-mgr-test-"));
	agentDir = path.join(tmpRoot, "agent");
	projectDir = path.join(tmpRoot, "project");
	await fs.mkdir(projectDir, { recursive: true });
});

afterEach(async () => {
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

function createFakePi() {
	const providers = new Map<string, ProviderConfig>();
	const unregistered: string[] = [];
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const shutdownHandlers: Array<() => void | Promise<void>> = [];

	const pi: ExtensionAPI = {
		registerProvider(name, config) {
			providers.set(name, config);
		},
		unregisterProvider(name) {
			providers.delete(name);
			unregistered.push(name);
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		on(_event, handler) {
			shutdownHandlers.push(handler);
		},
	};

	return { pi, providers, unregistered, commands, shutdownHandlers };
}

function createFakeContext(cwd: string) {
	const notifications: Array<{ message: string; level?: string }> = [];
	let refreshCalls = 0;

	const ctx: ExtensionCommandContext = {
		cwd,
		hasUI: true,
		model: undefined,
		ui: {
			async input() { return undefined; },
			async select() { return undefined; },
			getEditorText() { return ""; },
			setEditorText() { throw new Error("Unexpected editor change"); },
			notify(message, level) {
				notifications.push({ message, level });
			},
		},
		modelRegistry: {
			hasProvider() { return false; },
			async refreshDiscoverableProviders() { throw new Error("Unexpected discovery"); },
			getProviderModels() { return []; },
			async refreshRuntimeProviders() {
				refreshCalls++;
			},
		},
	};

	return { ctx, notifications, getRefreshCalls: () => refreshCalls };
}

interface JsonLogEntry {
	event: string;
	method?: string;
	pid?: number;
	code?: number;
	t?: number;
}

async function readJsonLines(filePath: string): Promise<JsonLogEntry[]> {
	try {
		const raw = await fs.readFile(filePath, "utf8");
		return raw
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean)
			.map(line => JSON.parse(line) as JsonLogEntry);
	} catch {
		return [];
	}
}

function flushMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(() => resolve());
	return promise;
}

// Polls cross-process JSONL logs written by spawned mock ACP subprocesses.
async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(() => resolve(), 15);
		await promise;
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function usageServerConfig(
	scenario: Record<string, unknown>,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		command: process.execPath,
		args: ["run", USAGE_MOCK_SERVER_PATH],
		env: {
			BUN_BE_BUN: "1",
			MOCK_SCENARIO: JSON.stringify(scenario),
		},
		startupTimeoutMs: 5_000,
		...extra,
	};
}

async function writeAcpConfig(servers: Record<string, Record<string, unknown>>): Promise<void> {
	await fs.mkdir(agentDir, { recursive: true });
	const body = Object.entries(servers)
		.map(([id, cfg]) => `  ${id}: ${JSON.stringify(cfg)}`)
		.join("\n");
	await fs.writeFile(path.join(agentDir, "acp.yml"), `servers:\n${body}\n`, "utf8");
}

function modelOption(values: string[]) {
	return [
		{
			id: "model",
			category: "model",
			type: "select",
			currentValue: values[0],
			options: values.map(value => ({ value, name: value })),
		},
	];
}

function makeModel(provider: string, id: string): Model {
	return {
		id,
		name: id,
		api: "acp",
		provider,
		baseUrl: `acp://${provider}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

function extractText(msg: AssistantMessage): string {
	return msg.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("");
}

function createManager(): AcpProviderManager {
	return new AcpProviderManager(
		{
			getAgentDir: () => agentDir,
			createStream: () => new SimpleTestStream(),
			calculateCost: defaultCalculateCost,
		},
		projectDir,
	);
}

describe("/acp argument completions", () => {
	test("offers the four actions, filters prefixes and leaves new IDs to the user", async () => {
		const fake = createFakePi();
		await createManager().initialize(fake.pi, projectDir);
		const complete = fake.commands.get("acp")!.getArgumentCompletions;
		const options = complete?.("");
		expect(options?.map(item => item.label)).toEqual(["status", "add", "reload", "doctor"]);
		expect(options?.every(item => item.description && item.value === `${item.label} `)).toBe(true);
		expect(complete?.("Do")?.map(item => item.value)).toEqual(["doctor "]);
		expect(complete?.("ad")?.[0].hint).toBe("d [id]");
		for (const text of ["unknown", "status ", "reload x", "add ", "add local", "doctor local extra"]) {
			expect(complete?.(text)).toBeNull();
		}
	});

	test("completes doctor with live enabled IDs and replaces the whole argument prefix", async () => {
		await writeAcpConfig({
			alpha: { command: "unused", name: "Alpha server" },
			beta: { command: "unused" },
			archived: { command: "unused", enabled: false },
		});
		const fake = createFakePi();
		const manager = createManager();
		await manager.initialize(fake.pi, projectDir);
		const complete = fake.commands.get("acp")!.getArgumentCompletions;
		expect(complete?.("doctor ")?.map(item => item.label)).toEqual(["alpha", "beta"]);
		expect(complete?.("doctor   AL")?.[0]).toMatchObject({
			label: "alpha", value: "doctor alpha ", description: "Alpha server",
		});
		expect(complete?.("doctor unknown")).toBeNull();
		expect(complete?.("doctor alpha ")).toBeNull();

		await writeAcpConfig({ gamma: { command: "unused" } });
		await manager.reload(projectDir);
		expect(complete?.("doctor ")?.map(item => item.value)).toEqual(["doctor gamma "]);
	});
});

describe("/acp add", () => {
	async function setup(inputs: string[], choice?: string) {
		const manager = createManager();
		const fake = createFakePi();
		await manager.initialize(fake.pi, projectDir);
		const { ctx, notifications } = createFakeContext(projectDir);
		const refreshed: string[] = [];
		let editor = "";
		ctx.ui.input = async () => inputs.shift();
		ctx.ui.select = async (_title, options) => options.find(option => option === choice);
		ctx.ui.getEditorText = () => editor;
		ctx.ui.setEditorText = value => { editor = value; };
		const catalog = new Map<string, Model[]>();
		ctx.modelRegistry.refreshDiscoverableProviders = async ids => {
			for (const id of ids) {
				refreshed.push(id);
				const models = await fake.providers.get(id)!.fetchDynamicModels!(undefined);
				catalog.set(id, models.map(m => makeModel(id, m.id)));
			}
		};
		ctx.modelRegistry.getProviderModels = id => catalog.get(id) ?? [];
		const config = path.join(agentDir, "acp.yml");
		return {
			ctx, manager, refreshed, notifications, providers: fake.providers, config,
			read: () => fs.readFile(config, "utf8"),
			run: (args = "add") => fake.commands.get("acp")!.handler(args, ctx),
		};
	}

	test("loads just the new provider and exposes its discovered models without restarting", async () => {
		const s = await setup(["demo", process.execPath, JSON.stringify(["run", MOCK_SERVER_PATH])], "Save and load now");
		try {
			await s.run();
			expect(s.providers.has("demo")).toBe(true);
			expect(s.refreshed).toEqual(["demo"]);
			expect(s.ctx.modelRegistry.getProviderModels("demo").map(m => m.id)).toContain("mock-fast");
			expect(s.notifications.at(-1)?.message).toContain("/model");
			expect(s.ctx.ui.getEditorText()).toBe("");
		} finally {
			await s.manager.closeAll();
		}
	});

	test("prepares /restart for the user without invoking the new executable or submitting the command", async () => {
		const s = await setup(["custom-acp", "acp --stdio"], "Save and prepare /restart");
		await s.run("add custom");
		expect(s.ctx.ui.getEditorText()).toBe("/restart");
		expect(s.refreshed).toEqual([]);
		expect(s.providers.has("custom")).toBe(false);
		const next = createFakePi();
		await createManager().initialize(next.pi, projectDir);
		expect(next.providers.has("custom")).toBe(true);
	});

	test("save only defers activation until reload, preserving arguments with spaces", async () => {
		const s = await setup(["/opt/My Agent/cli", '["--label","a b"]'], "Save only");
		await s.run("add sample");
		expect(s.providers.has("sample")).toBe(false);
		expect(s.ctx.ui.getEditorText()).toBe("");
		expect(s.notifications.at(-1)?.message).toContain("/restart");
		const loaded = await s.manager.reload(projectDir);
		expect(loaded.servers.get("sample")?.command).toBe("/opt/My Agent/cli");
		expect(loaded.servers.get("sample")?.args).toEqual(["--label", "a b"]);
	});

	test("keeps the saved config and gives a recovery command if online discovery fails", async () => {
		const s = await setup(["sample", "custom-acp", ""], "Save and load now");
		s.ctx.modelRegistry.refreshDiscoverableProviders = async () => { throw new Error("offline"); };
		await s.run();
		expect((await s.manager.reload(projectDir)).servers.has("sample")).toBe(true);
		expect(s.notifications.at(-1)?.level).toBe("warning");
		expect(s.notifications.at(-1)?.message).toContain("/restart");
	});

	test("refuses a project override even if it is only a patch without a command", async () => {
		const s = await setup(["sample", "custom-acp", ""], "Save and load now");
		const original = await s.read();
		await fs.mkdir(path.join(projectDir, ".omp"));
		await fs.writeFile(path.join(projectDir, ".omp", "acp.yml"), "servers:\\n  sample:\\n    args: [--other]\\n");
		await s.run();
		expect(await s.read()).toBe(original);
		expect(s.notifications.at(-1)?.message).toContain(".omp/acp.yml");
		expect(s.refreshed).toEqual([]);
	});

	test("rejects reserved, registered and duplicate IDs, malformed arguments and non-interactive use", async () => {
		const s = await setup(["custom-acp", "[123]"], "Save only");
		const original = await s.read();
		s.ctx.modelRegistry.hasProvider = id => id === "taken";
		for (const id of ["openai", "taken", "agy", "sample"]) {
			await s.run(`add ${id}`);
			expect(s.notifications.at(-1)?.level).toBe("error");
		}
		s.ctx.hasUI = false;
		await s.run();
		expect(s.notifications.at(-1)?.message).toContain(s.config);
		expect(await s.read()).toBe(original);
	});

	test("preparing a restart never overwrites an existing draft", async () => {
		const s = await setup(["custom-acp", ""], "Save and prepare /restart");
		s.ctx.ui.setEditorText("unfinished prompt");
		await s.run("add sample");
		expect(s.ctx.ui.getEditorText()).toBe("unfinished prompt");
		expect(s.notifications.at(-1)?.message).toContain("/restart");
	});

	test("reports a missing binary instead of announcing that a fallback catalog loaded", async () => {
		const s = await setup([path.join(tmpRoot, "no-executable"), ""], "Save and load now");
		await s.run("add sample");
		expect(s.notifications.at(-1)?.level).toBe("warning");
		expect(s.notifications.at(-1)?.message).toContain("/acp doctor sample");
		await s.manager.closeAll();
	});

	test("cancelling the review leaves config and registration unchanged", async () => {
		const s = await setup(["sample", "custom-acp", "acp --stdio"]);
		const original = await s.read();
		await s.run();
		expect(await s.read()).toBe(original);
		expect(s.providers.has("sample")).toBe(false);
		expect(s.refreshed).toEqual([]);
	});
});

describe("AcpProviderManager lifecycle, /acp commands, and /login", () => {
	test("seeds default acp.yml, routes streamSimple by model.provider, handles /acp status, doctor, reload, and shutdown", async () => {
		const bindings: HostBindings = {
			getAgentDir: () => agentDir,
			createStream: () => new SimpleTestStream(),
			calculateCost: defaultCalculateCost,
		};
		const manager = new AcpProviderManager(bindings, projectDir);
		const fakePi = createFakePi();

		await manager.initialize(fakePi.pi, projectDir);
		// Default acp.yml seeded with agy and hermes
		expect(fakePi.providers.has("agy")).toBe(true);
		expect(fakePi.providers.has("hermes")).toBe(true);
		expect(fakePi.commands.has("acp")).toBe(true);

		// Replace user acp.yml with two mock ACP servers and run /acp reload
		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  alpha:
    name: Alpha ACP
    command: ${JSON.stringify(process.execPath)}
    args: ["run", ${JSON.stringify(MOCK_SERVER_PATH)}]
    env:
      BUN_BE_BUN: "1"
  beta:
    name: Beta ACP
    command: ${JSON.stringify(process.execPath)}
    args: ["run", ${JSON.stringify(MOCK_SERVER_PATH)}]
    env:
      BUN_BE_BUN: "1"
      MOCK_TRANSPORT: "http"
    mcpTransport: "http"
`,
			"utf8",
		);

		const cmd = fakePi.commands.get("acp")!.handler;
		const fakeCtx = createFakeContext(projectDir);
		await cmd("reload", fakeCtx.ctx);

		expect(fakePi.unregistered).toContain("agy");
		expect(fakePi.unregistered).toContain("hermes");
		expect(fakePi.providers.has("alpha")).toBe(true);
		expect(fakePi.providers.has("beta")).toBe(true);
		expect(fakeCtx.getRefreshCalls()).toBe(1);

		// /acp doctor alpha discovers mock models and checks MCP bridge
		await cmd("doctor alpha", fakeCtx.ctx);
		const doctorMsg = fakeCtx.notifications.at(-1)?.message ?? "";
		expect(doctorMsg).toContain("- alpha [OK]");
		expect(doctorMsg).toContain("mock-fast");
		expect(doctorMsg).toContain("mock-pro");

		// /acp status shows configured servers
		await cmd("status", fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message ?? "").toContain("- alpha:");

		// Shared api="acp" streamSimple dispatches cleanly to both alpha and beta by model.provider
		const stateMap = new Map<string, ProviderSessionState>();
		const alphaStreamFn = fakePi.providers.get("alpha")!.streamSimple!;
		const betaModel: Model = {
			id: "mock-pro",
			name: "Mock Pro",
			api: "acp",
			provider: "beta",
			baseUrl: "acp://beta",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		};
		const res = await alphaStreamFn(
			betaModel,
			{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 1 }], tools: [] },
			{ sessionId: "mgr-s1", cwd: projectDir, providerSessionState: stateMap },
		).result();
		expect(res.stopReason).toBe("stop");
		expect(res.provider).toBe("beta");

		// Shutdown closes every tracked host cleanly
		for (const fn of fakePi.shutdownHandlers) await fn();
	});

	test("handles CLI loginArgs URL extraction + non-zero failure, and ACP authenticate RPC", async () => {
		const cliOkScript = path.join(tmpRoot, "login-ok.mjs");
		await fs.writeFile(
			cliOkScript,
			`
			console.log("Open https://auth.example.test/device?code=1234 to sign in");
			process.exit(0);
			`,
			"utf8",
		);
		const cliFailScript = path.join(tmpRoot, "login-fail.mjs");
		await fs.writeFile(
			cliFailScript,
			`
			console.error("Interactive TTY required");
			process.exit(1);
			`,
			"utf8",
		);
		const rpcAuthScript = path.join(tmpRoot, "rpc-auth.mjs");
		await fs.writeFile(
			rpcAuthScript,
			`
			process.stdin.setEncoding("utf8");
			let buf = "";
			process.stdin.on("data", chunk => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								protocolVersion: 1,
								authMethods: [{ id: "oauth_browser", name: "Browser OAuth" }],
							},
						}) + "\\n");
					} else if (msg.method === "authenticate") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
					}
				}
			});
			`,
			"utf8",
		);

		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  cli-ok:
    command: ${JSON.stringify(process.execPath)}
    loginArgs: ["run", ${JSON.stringify(cliOkScript)}]
    env: { BUN_BE_BUN: "1" }
  cli-fail:
    command: ${JSON.stringify(process.execPath)}
    loginArgs: ["run", ${JSON.stringify(cliFailScript)}]
    env: { BUN_BE_BUN: "1" }
  rpc-auth:
    command: ${JSON.stringify(process.execPath)}
    args: ["run", ${JSON.stringify(rpcAuthScript)}]
    env: { BUN_BE_BUN: "1" }
`,
			"utf8",
		);

		const manager = new AcpProviderManager(
			{
				getAgentDir: () => agentDir,
				createStream: () => new SimpleTestStream(),
				calculateCost: defaultCalculateCost,
			},
			projectDir,
		);
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		const authUrls: string[] = [];
		const okCreds = await manager.login("cli-ok", {
			onAuth: info => authUrls.push(info.url),
			onPrompt: async () => "",
		});
		expect(okCreds.access).toBe("omp-acp:enabled");
		expect(authUrls).toEqual(["https://auth.example.test/device?code=1234"]);

		await expect(
			manager.login("cli-fail", {
				onAuth: () => { },
				onPrompt: async () => "",
			}),
		).rejects.toThrow(/in a terminal, then run \/acp reload/);

		const rpcCreds = await manager.login("rpc-auth", {
			onAuth: () => { },
			onPrompt: async () => "",
		});
		expect(rpcCreds.access).toBe("omp-acp:enabled");

		await manager.closeAll();
	});

	test("10 concurrent fetchModels calls start 1 process and record discovery duration + joins when diagnostics enabled", async () => {
		const eventLogPath = path.join(tmpRoot, "coalesce-events.jsonl");
		const lifecycleLogPath = path.join(tmpRoot, "coalesce-lifecycle.jsonl");
		await writeAcpConfig({
			coalesce: usageServerConfig(
				{
					eventLogPath,
					lifecycleLogPath,
					exitOnStdinEnd: true,
					initializeDelayMs: 200,
					configOptions: modelOption(["m-coalesced"]),
				},
				{ diagnostics: true },
			),
			quiet: usageServerConfig({
				exitOnStdinEnd: true,
				configOptions: modelOption(["m-quiet"]),
			}),
		});

		const manager = createManager();
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		const results = await Promise.all(Array.from({ length: 10 }, () => manager.fetchModels("coalesce")));
		for (const models of results) {
			expect(models.map(m => m.id)).toEqual(["m-coalesced"]);
		}

		const events = await readJsonLines(eventLogPath);
		expect(events.filter(e => e.event === "rpc" && e.method === "initialize").length).toBe(1);
		const lifecycle = await readJsonLines(lifecycleLogPath);
		expect(lifecycle.filter(e => e.event === "spawn").length).toBe(1);

		const cmd = fakePi.commands.get("acp")!.handler;
		const fakeCtx = createFakeContext(projectDir);
		await cmd("status", fakeCtx.ctx);
		const statusText = fakeCtx.notifications.at(-1)?.message ?? "";
		expect(statusText).toContain("diagnostics:");
		expect(statusText).toContain("discovery.run");
		expect(statusText).toContain("discovery.join");
		expect(statusText).toContain("9");

		await cmd("doctor coalesce", fakeCtx.ctx);
		const doctorDiagText = fakeCtx.notifications.at(-1)?.message ?? "";
		expect(doctorDiagText).toContain("- coalesce [OK]");
		expect(doctorDiagText).toContain("diagnostics:");
		expect(doctorDiagText).toContain("discovery.run");
		expect(doctorDiagText).toContain("discovery.join");

		await cmd("doctor quiet", fakeCtx.ctx);
		const doctorQuietText = fakeCtx.notifications.at(-1)?.message ?? "";
		expect(doctorQuietText).toContain("- quiet [OK]");
		expect(doctorQuietText).not.toContain("diagnostics:");

		await manager.closeAll();
	});

	test("aborts stale discovery probes and drops stale metadata/models across reload, login, and stream updates", async () => {
		const oldEventLog = path.join(tmpRoot, "racy-old-events.jsonl");
		const oldLifecycleLog = path.join(tmpRoot, "racy-old-lifecycle.jsonl");
		await writeAcpConfig({
			racy: usageServerConfig(
				{
					eventLogPath: oldEventLog,
					lifecycleLogPath: oldLifecycleLog,
					exitOnStdinEnd: true,
					initializeDelayMs: 500,
					configOptions: modelOption(["old-model"]),
				},
				{ diagnostics: true },
			),
		});

		const manager = createManager();
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		const staleFetch = manager.fetchModels("racy");
		await waitFor(async () => {
			const events = await readJsonLines(oldEventLog);
			return events.some(e => e.event === "rpc" && e.method === "initialize");
		});

		await writeAcpConfig({
			racy: usageServerConfig(
				{
					exitOnStdinEnd: true,
					initializeDelayMs: 0,
					configOptions: modelOption(["new-model"]),
				},
				{ diagnostics: true },
			),
		});
		await manager.reload(projectDir);

		const freshModels = await manager.fetchModels("racy");
		expect(freshModels.map(m => m.id)).toEqual(["new-model"]);
		expect(await staleFetch).toEqual([]);
		await flushMicrotasks();
		expect(manager.getMetadata("racy")?.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model",
			availableValues: ["new-model"],
		});
		const oldLifecycle = await readJsonLines(oldLifecycleLog);
		expect(oldLifecycle.some(e => e.event === "stdin_end" || e.event === "sigterm" || e.event === "exit")).toBe(true);

		// Login invalidation race
		const authEventLog = path.join(tmpRoot, "auth-race-events.jsonl");
		const authOverridePath = path.join(tmpRoot, "auth-override.json");
		const loginScript = path.join(tmpRoot, "auth-login.mjs");
		await fs.writeFile(
			loginScript,
			`
			import * as fs from "node:fs";
			fs.writeFileSync(${JSON.stringify(authOverridePath)}, JSON.stringify({
				initializeDelayMs: 0,
				configOptions: ${JSON.stringify(modelOption(["post-login"]))},
			}), "utf8");
			process.exit(0);
			`,
			"utf8",
		);
		await writeAcpConfig({
			"auth-race": usageServerConfig(
				{
					eventLogPath: authEventLog,
					overridePath: authOverridePath,
					exitOnStdinEnd: true,
					initializeDelayMs: 500,
					configOptions: modelOption(["pre-login"]),
				},
				{ loginArgs: ["run", loginScript] },
			),
		});
		await manager.reload(projectDir);

		const preLoginFetch = manager.fetchModels("auth-race");
		await waitFor(async () => {
			const events = await readJsonLines(authEventLog);
			return events.some(e => e.event === "rpc" && e.method === "initialize");
		});
		await manager.login("auth-race", { onAuth: () => { }, onPrompt: async () => "" });
		expect(await preLoginFetch).toEqual([]);
		expect(manager.getMetadata("auth-race")).toBeUndefined();
		expect((await manager.fetchModels("auth-race")).map(m => m.id)).toEqual(["post-login"]);

		// Stale stream onMetadataUpdate guard
		const streamEventLog = path.join(tmpRoot, "stream-race-events.jsonl");
		await writeAcpConfig({
			"stream-race": usageServerConfig({
				eventLogPath: streamEventLog,
				exitOnStdinEnd: true,
				sessionNewDelayMs: 400,
				configOptions: modelOption(["old-stream-model"]),
				promptReplyText: "FROM_OLD",
			}),
		});
		await manager.reload(projectDir);

		const oldStream = manager
			.streamSimple(
				makeModel("stream-race", "old-stream-model"),
				{ messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
				{ sessionId: "old-s1", cwd: projectDir, providerSessionState: new Map() },
			)
			.result();
		await waitFor(async () => {
			const events = await readJsonLines(streamEventLog);
			return events.some(e => e.event === "rpc" && e.method === "session/new");
		});

		await writeAcpConfig({
			"stream-race": usageServerConfig({
				exitOnStdinEnd: true,
				sessionNewDelayMs: 0,
				configOptions: modelOption(["new-stream-model"]),
				promptReplyText: "FROM_NEW",
			}),
		});
		await manager.reload(projectDir);
		expect((await manager.fetchModels("stream-race")).map(m => m.id)).toEqual(["new-stream-model"]);
		await oldStream.catch(() => undefined);
		await flushMicrotasks();
		expect(manager.getMetadata("stream-race")?.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model",
			availableValues: ["new-stream-model"],
		});

		await manager.closeAll();
	});

	test("shutdown aborts in-flight discovery and prevents stale metadata publication", async () => {
		const eventLogPath = path.join(tmpRoot, "shutdown-events.jsonl");
		const lifecycleLogPath = path.join(tmpRoot, "shutdown-lifecycle.jsonl");
		await writeAcpConfig({
			shut: usageServerConfig({
				eventLogPath,
				lifecycleLogPath,
				exitOnStdinEnd: true,
				initializeDelayMs: 5_000,
				configOptions: modelOption(["late-model"]),
			}),
		});

		const manager = createManager();
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		const pending = manager.fetchModels("shut");
		await waitFor(async () => {
			const events = await readJsonLines(eventLogPath);
			return events.some(e => e.event === "rpc" && e.method === "initialize");
		});

		await manager.closeAll();
		expect(await pending).toEqual([]);
		expect(manager.getMetadata("shut")).toBeUndefined();
		expect(await manager.fetchModels("shut")).toEqual([]);

		const events = await readJsonLines(eventLogPath);
		expect(events.filter(e => e.event === "rpc" && e.method === "initialize").length).toBe(1);
		const lifecycle = await readJsonLines(lifecycleLogPath);
		expect(lifecycle.some(e => e.event === "stdin_end" || e.event === "sigterm" || e.event === "exit")).toBe(true);
	});

	test("doctor stays fresh and cannot poison good metadata or models", async () => {
		const eventLogPath = path.join(tmpRoot, "doctor-events.jsonl");
		const overridePath = path.join(tmpRoot, "doctor-override.json");
		await writeAcpConfig({
			doc: usageServerConfig(
				{
					eventLogPath,
					overridePath,
					exitOnStdinEnd: true,
					configOptions: modelOption(["good-model"]),
				},
				{ diagnostics: true },
			),
		});

		const manager = createManager();
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		expect((await manager.fetchModels("doc")).map(m => m.id)).toEqual(["good-model"]);
		expect(manager.getMetadata("doc")?.lastDiscoveryError).toBeUndefined();

		await fs.writeFile(
			overridePath,
			JSON.stringify({ initializeError: { code: -32603, message: "doctor boom" } }),
			"utf8",
		);
		const badReport = await manager.runDoctor("doc", projectDir);
		expect(badReport.ok).toBe(false);
		expect(badReport.text).toContain("[ERROR]");
		expect(badReport.text).toContain("doctor boom");
		expect(badReport.text).toContain("diagnostics:");
		expect(manager.getMetadata("doc")?.lastDiscoveryError).toBeUndefined();
		expect(manager.getMetadata("doc")?.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model",
			availableValues: ["good-model"],
		});
		const statusAfterFail = manager.formatStatus(projectDir);
		expect(statusAfterFail).toContain("models=1");
		expect(statusAfterFail).not.toContain("error:");

		const initCountBefore = (await readJsonLines(eventLogPath)).filter(
			e => e.event === "rpc" && e.method === "initialize",
		).length;
		await fs.writeFile(
			overridePath,
			JSON.stringify({
				initializeDelayMs: 250,
				configOptions: modelOption(["fresh-model"]),
			}),
			"utf8",
		);
		const slowFetch = manager.fetchModels("doc");
		await waitFor(async () => {
			const events = await readJsonLines(eventLogPath);
			return events.filter(e => e.event === "rpc" && e.method === "initialize").length >= initCountBefore + 1;
		});
		const freshReport = await manager.runDoctor("doc", projectDir);
		await slowFetch;
		expect(freshReport.ok).toBe(true);
		expect(freshReport.text).toContain("fresh-model");
		expect(manager.getMetadata("doc")?.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model",
			availableValues: ["fresh-model"],
		});
		const initCountAfter = (await readJsonLines(eventLogPath)).filter(
			e => e.event === "rpc" && e.method === "initialize",
		).length;
		expect(initCountAfter).toBe(initCountBefore + 2);

		await manager.closeAll();
	});

	test("unchanged reload keeps config object and retained host; changed server with same Map/sessionId works; disposed hosts are untracked", async () => {
		const baseSwap = usageServerConfig({
			exitOnStdinEnd: true,
			configOptions: modelOption(["m1"]),
			promptReplyText: "REPLY_A",
		});
		await writeAcpConfig({ swap: baseSwap });

		const manager = createManager();
		const fakePi = createFakePi();
		await manager.initialize(fakePi.pi, projectDir);

		const stateMap = new Map<string, ProviderSessionState>();
		const sessionId = "shared-retained-sid";
		const key = sessionStateKey("swap", sessionId);
		const model = makeModel("swap", "m1");

		const res1 = await manager
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: "turn1", timestamp: 1 }], tools: [] },
				{ sessionId, cwd: projectDir, providerSessionState: stateMap },
			)
			.result();
		expect(extractText(res1)).toBe("REPLY_A");
		const hostA = stateMap.get(key) as AcpSessionHost;
		const configA = hostA.config;
		expect(hostA.isDisposed).toBe(false);
		expect(manager.formatStatus(projectDir)).toContain("active=1");

		// Unchanged reload (only adds an unrelated server)
		await writeAcpConfig({
			swap: baseSwap,
			extra: usageServerConfig({ exitOnStdinEnd: true, configOptions: modelOption(["e1"]) }),
		});
		await manager.reload(projectDir);
		expect(hostA.isDisposed).toBe(false);

		const res2 = await manager
			.streamSimple(
				model,
				{
					messages: [
						{ role: "user", content: "turn1", timestamp: 1 },
						res1,
						{ role: "user", content: "turn2", timestamp: 2 },
					],
					tools: [],
				},
				{ sessionId, cwd: projectDir, providerSessionState: stateMap },
			)
			.result();
		expect(extractText(res2)).toBe("REPLY_A");
		expect(stateMap.get(key)).toBe(hostA);
		expect(hostA.config).toBe(configA);

		// Changed server with same retained Map and sessionId
		await writeAcpConfig({
			swap: usageServerConfig({
				exitOnStdinEnd: true,
				configOptions: modelOption(["m1"]),
				promptReplyText: "REPLY_B",
			}),
		});
		await manager.reload(projectDir);
		expect(hostA.isDisposed).toBe(true);

		const res3 = await manager
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: "turn3", timestamp: 3 }], tools: [] },
				{ sessionId, cwd: projectDir, providerSessionState: stateMap },
			)
			.result();
		expect(extractText(res3)).toBe("REPLY_B");
		const hostB = stateMap.get(key) as AcpSessionHost;
		expect(hostB).not.toBe(hostA);
		expect(hostB.isDisposed).toBe(false);
		expect(hostB.config).not.toBe(configA);

		// Disposing tracked host removes it cleanly; ephemeral stream leaves active=0
		await hostB.dispose();
		expect(hostB.isDisposed).toBe(true);
		expect(manager.formatStatus(projectDir)).toContain("active=0");

		const resEphemeral = await manager
			.streamSimple(
				model,
				{ messages: [{ role: "user", content: "ephemeral", timestamp: 4 }], tools: [] },
				{ sessionId, cwd: projectDir, providerSessionState: stateMap, cacheRetention: "none" },
			)
			.result();
		expect(extractText(resEphemeral)).toBe("REPLY_B");
		expect(manager.formatStatus(projectDir)).toContain("active=0");

		await manager.closeAll();
	});

	test("disposes only the matching retained host on OMP terminal-tool-result abort signal", async () => {
		const yieldTool: Tool = {
			name: "yield",
			description: "Yield control back to the orchestrator.",
			parameters: { type: "object", properties: { data: { type: "object" } } },
		};
		await writeAcpConfig({
			"yield-trial": {
				command: process.execPath,
				args: ["run", MOCK_SERVER_PATH],
				env: { BUN_BE_BUN: "1", MOCK_TRANSPORT: "http" },
				mcpTransport: "http",
				startupTimeoutMs: 5_000,
			},
		});
		const manager = createManager();
		await manager.initialize(createFakePi().pi, projectDir);
		const stateMap = new Map<string, ProviderSessionState>();
		const model = makeModel("yield-trial", "mock-pro");
		const siblingKey = sessionStateKey("yield-trial", "yield-sibling-sid");
		const targetKey = sessionStateKey("yield-trial", "yield-target-sid");
		const siblingController = new AbortController();
		const targetController = new AbortController();
		const terminalReason = Symbol.for("pi-agent-core.terminal-tool-result");
		try {
			const siblingMsg = await manager
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: "SINGLE_TURN", timestamp: 1 }], tools: [yieldTool] },
					{ sessionId: "yield-sibling-sid", cwd: projectDir, providerSessionState: stateMap, signal: siblingController.signal },
				)
				.result();
			expect(siblingMsg.stopReason).toBe("stop");
			const siblingHost = stateMap.get(siblingKey) as AcpSessionHost;
			expect(siblingHost.isDisposed).toBe(false);
			expect(siblingHost.hasLiveProcess).toBe(true);

			const yieldMsg = await manager
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: "YIELD_PROBE", timestamp: 2 }], tools: [yieldTool] },
					{ sessionId: "yield-target-sid", cwd: projectDir, providerSessionState: stateMap, signal: targetController.signal },
				)
				.result();
			expect(yieldMsg.stopReason).toBe("toolUse");
			expect(yieldMsg.content.some(block => block.type === "toolCall" && block.name === "yield")).toBe(true);
			const targetHost = stateMap.get(targetKey) as AcpSessionHost;
			expect(targetHost.isDisposed).toBe(false);
			expect(targetHost.hasLiveProcess).toBe(true);
			expect(manager.formatStatus(projectDir)).toContain("active=2");

			targetController.abort(terminalReason);
			expect(targetHost.isDisposed).toBe(true);
			expect(targetHost.hasLiveProcess).toBe(false);
			expect(stateMap.has(targetKey)).toBe(false);
			expect(manager.formatStatus(projectDir)).toContain("active=1");
			expect(siblingHost.isDisposed).toBe(false);
			expect(siblingHost.hasLiveProcess).toBe(true);
			expect(stateMap.get(siblingKey)).toBe(siblingHost);
		} finally {
			await manager.closeAll();
		}
	});
});
