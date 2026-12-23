import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAcpModels } from "../src/provider/discovery";
import type { AcpServerConfig } from "../src/types";

let tmpRoot = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-disc-test-"));
});

afterEach(async () => {
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

async function writeMockServer(name: string, body: string): Promise<AcpServerConfig> {
	const scriptPath = path.join(tmpRoot, `${name}.mjs`);
	await fs.writeFile(scriptPath, body, "utf8");
	return {
		command: process.execPath,
		args: ["run", scriptPath],
		env: { BUN_BE_BUN: "1" },
		startupTimeoutMs: 5_000,
	};
}

describe("discoverAcpModels", () => {
	test("discovers flat configOptions models, effort ladder, image capability, static models, and overrides", async () => {
		const config = await writeMockServer(
			"flat-config",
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
								agentInfo: { name: "mock-flat", version: "1.2.3" },
								agentCapabilities: {
									loadSession: true,
									promptCapabilities: { image: true },
									mcpCapabilities: { http: true },
								},
							},
						}) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								sessionId: "s-flat",
								configOptions: [
									{
										id: "model",
										category: "model",
										type: "select",
										currentValue: "m-pro",
										options: [
											{ value: "m-flash", name: "Mock Flash" },
											{ value: "m-pro", name: "Mock Pro" },
										],
									},
									{
										id: "thought_level",
										category: "thought_level",
										type: "select",
										currentValue: "normal",
										options: [
											{ value: "off", name: "Off" },
											{ value: "lite", name: "Lite" },
											{ value: "normal", name: "Normal" },
											{ value: "deep", name: "Deep" },
											{ value: "max", name: "Max" },
										],
									},
								],
							},
						}) + "\\n");
					} else if (msg.method === "session/close") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
					}
				}
			});
			`,
		);
		config.models = [{ id: "m-static", name: "Static Extra", contextWindow: 64_000 }];
		config.modelOverrides = {
			"m-pro": { contextWindow: 1_000_000, maxTokens: 32_000 },
		};

		const result = await discoverAcpModels("flat", config, path.join(tmpRoot, "agent"), tmpRoot);
		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.metadata.supportsLoadSession).toBe(true);
		expect(result.metadata.supportsHttpMcp).toBe(true);
		expect(result.metadata.supportsImagePrompt).toBe(true);
		expect(result.metadata.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model",
			availableValues: ["m-flash", "m-pro"],
		});
		expect(result.metadata.effortMapping).toEqual({
			optionId: "thought_level",
			efforts: ["minimal", "low", "medium", "high", "xhigh"],
			wireByEffort: {
				minimal: "off",
				low: "lite",
				medium: "normal",
				high: "deep",
				xhigh: "max",
			},
			defaultEffort: "medium",
			defaultWireValue: "normal",
		});

		expect(result.models.map(m => m.id)).toEqual(["m-flash", "m-pro", "m-static"]);
		const pro = result.models.find(m => m.id === "m-pro")!;
		expect(pro.name).toBe("Mock Pro");
		expect(pro.input).toEqual(["text", "image"]);
		expect(pro.reasoning).toBe(true);
		expect(pro.thinking).toEqual({
			mode: "effort",
			efforts: ["minimal", "low", "medium", "high", "xhigh"],
			defaultLevel: "medium",
		});
		expect(pro.contextWindow).toBe(1_000_000);
		expect(pro.maxTokens).toBe(32_000);

		const extra = result.models.find(m => m.id === "m-static")!;
		expect(extra.contextWindow).toBe(64_000);
	});

	test("discovers grouped configOptions models", async () => {
		const config = await writeMockServer(
			"grouped-config",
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
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								sessionId: "s-grp",
								configOptions: [
									{
										id: "model_choice",
										category: "model",
										type: "select",
										options: [
											{ group: "Fast", options: [{ value: "g1", name: "Group 1" }] },
											{ group: "Deep", options: [{ value: "g2", name: "Group 2" }] },
										],
									},
								],
							},
						}) + "\\n");
					} else if (msg.method === "session/close") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
					}
				}
			});
			`,
		);

		const result = await discoverAcpModels("grouped", config, path.join(tmpRoot, "agent"), tmpRoot);
		expect(result.metadata.modelSelector).toEqual({
			kind: "configOption",
			optionId: "model_choice",
			availableValues: ["g1", "g2"],
		});
		expect(result.models.map(m => m.id)).toEqual(["g1", "g2"]);
	});

	test("discovers legacy session.models.availableModels", async () => {
		const config = await writeMockServer(
			"legacy-models",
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
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: {
								sessionId: "s-leg",
								models: {
									currentModelId: "legacy-a",
									availableModels: [
										{ modelId: "legacy-a", name: "Legacy A" },
										{ modelId: "legacy-b", name: "Legacy B" },
									],
								},
							},
						}) + "\\n");
					}
				}
			});
			`,
		);

		const result = await discoverAcpModels("legacy", config, path.join(tmpRoot, "agent"), tmpRoot);
		expect(result.metadata.modelSelector).toEqual({
			kind: "legacySetModel",
			availableValues: ["legacy-a", "legacy-b"],
		});
		expect(result.models.map(m => m.id)).toEqual(["legacy-a", "legacy-b"]);
	});

	test("falls back to single default model and binds ephemeral TCP port when {mcpPort} is used", async () => {
		const config = await writeMockServer(
			"single-tcp",
			`
			import * as net from "node:net";
			const portArg = process.argv[process.argv.indexOf("--port") + 1];
			const port = Number(portArg);
			// Verify TCP MCP port is listening during discovery
			const sock = net.createConnection({ host: "127.0.0.1", port });
			sock.on("connect", () => sock.destroy());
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
							result: { protocolVersion: 1, agentInfo: { title: "Solo Agent" } },
						}) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-solo" } }) + "\\n");
					}
				}
			});
			`,
		);
		config.args = [...(config.args ?? []), "--port", "{mcpPort}"];

		const result = await discoverAcpModels("solo", config, path.join(tmpRoot, "agent"), tmpRoot);
		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.metadata.modelSelector).toEqual({ kind: "none" });
		expect(result.models).toHaveLength(1);
		expect(result.models[0]!.id).toBe("default");
		expect(result.models[0]!.name).toBe("Solo Agent");
	});

	test("pre-binds ephemeral HTTP bridge when {mcpUrl} appears in args or env (including auto transport)", async () => {
		const serverBody = `
			const argIdx = process.argv.indexOf("--mcp-url");
			const mcpUrl = argIdx >= 0 ? process.argv[argIdx + 1] : process.env.OMP_MCP_URL;
			if (!mcpUrl || !mcpUrl.startsWith("http://127.0.0.1:") || !mcpUrl.endsWith("/mcp")) {
				process.stderr.write("invalid mcpUrl: " + String(mcpUrl) + "\\n");
				process.exit(1);
			}
			// Confirm HTTP listener is actively bound (unauthorized probe returns 401)
			const probe = await fetch(mcpUrl, { method: "POST", body: "{}" });
			if (probe.status !== 401) {
				process.stderr.write("unexpected probe status: " + String(probe.status) + "\\n");
				process.exit(1);
			}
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
							result: { protocolVersion: 1, agentInfo: { title: "HTTP URL Agent" } },
						}) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result: { sessionId: "s-http-url" },
						}) + "\\n");
					}
				}
			});
		`;

		const argsConfig = await writeMockServer("http-url-args", serverBody);
		argsConfig.args = [...(argsConfig.args ?? []), "--mcp-url", "{mcpUrl}"];
		const argsResult = await discoverAcpModels("http-args", argsConfig, path.join(tmpRoot, "agent"), tmpRoot);
		expect(argsResult.metadata.lastDiscoveryError).toBeUndefined();
		expect(argsResult.models[0]?.name).toBe("HTTP URL Agent");

		const envConfig = await writeMockServer("http-url-env", serverBody);
		envConfig.env = { ...(envConfig.env ?? {}), OMP_MCP_URL: "{mcpUrl}" };
		const envResult = await discoverAcpModels("http-env", envConfig, path.join(tmpRoot, "agent"), tmpRoot);
		expect(envResult.metadata.lastDiscoveryError).toBeUndefined();
		expect(envResult.models[0]?.name).toBe("HTTP URL Agent");
	});

	test("gracefully falls back to static models on missing binary and unauthenticated error", async () => {
		const missing = await discoverAcpModels(
			"ghost",
			{
				command: "definitely-not-a-real-binary-omp-acp-xyz",
				models: [{ id: "fallback-1", name: "Fallback 1" }],
			},
			path.join(tmpRoot, "agent"),
			tmpRoot,
		);
		expect(missing.metadata.lastDiscoveryError).toContain("not found");
		expect(missing.models.map(m => m.id)).toEqual(["fallback-1"]);

		const unauthConfig = await writeMockServer(
			"unauth",
			`
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", chunk => {
				for (const line of chunk.split("\\n")) {
					if (!line.trim()) continue;
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
					} else if (msg.method === "session/new") {
						process.stdout.write(JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							error: { code: -32000, message: "Authentication required" },
						}) + "\\n");
					}
				}
			});
			`,
		);
		const unauth = await discoverAcpModels("unauth", unauthConfig, path.join(tmpRoot, "agent"), tmpRoot);
		expect(unauth.metadata.lastDiscoveryError).toContain("/login unauth");
		expect(unauth.models).toEqual([]);
	});
});

interface LoggedEvent {
	event: string;
	method?: string;
	params?: Record<string, unknown>;
	size?: number;
	sessionId?: string;
	t?: number;
}

const USAGE_FIXTURE_PATH = decodeURIComponent(new URL("./fixtures/usage-mock-server.mjs", import.meta.url).pathname);

function createUsageScenarioConfig(
	scenario: Record<string, unknown>,
	extra?: Partial<AcpServerConfig>,
): { config: AcpServerConfig; eventLogPath: string } {
	const eventLogPath = path.join(tmpRoot, `events-${Math.random().toString(36).slice(2)}.jsonl`);
	const config: AcpServerConfig = {
		command: process.execPath,
		args: ["run", USAGE_FIXTURE_PATH],
		env: {
			BUN_BE_BUN: "1",
			MOCK_SCENARIO: JSON.stringify({ ...scenario, eventLogPath }),
		},
		startupTimeoutMs: 5_000,
		...extra,
	};
	return { config, eventLogPath };
}

async function readEventLog(eventLogPath: string): Promise<LoggedEvent[]> {
	try {
		const raw = await fs.readFile(eventLogPath, "utf8");
		return raw
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean)
			.map(line => JSON.parse(line) as LoggedEvent);
	} catch {
		return [];
	}
}

describe("discoverAcpModels usage_update.size context probing", () => {
	test("consumes initial and post-switch usage_update.size before prompting without touching maxTokens", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-basic",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
					],
				},
			],
			initialUsage: { size: 1_048_576, used: 1200, delayMs: 15 },
			switchBehaviors: {
				"m-b": { usage: { size: 1_000_000, delayMs: 10 } },
			},
		});

		const result = await discoverAcpModels("usage-basic", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(events.some(e => e.method === "session/prompt")).toBe(false);
		expect(events.some(e => e.event === "unexpected_prompt")).toBe(false);

		const modelA = result.models.find(m => m.id === "m-a")!;
		const modelB = result.models.find(m => m.id === "m-b")!;
		expect(modelA.contextWindow).toBe(1_048_576);
		expect(modelB.contextWindow).toBe(1_000_000);
		expect(modelA.maxTokens).toBe(64_000);
		expect(modelB.maxTokens).toBe(64_000);
	});

	test("captures usage_update.size emitted before session/new and switch responses", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-early",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
					],
				},
			],
			initialUsageBeforeResponse: true,
			initialUsage: { size: 800_000 },
			switchBehaviors: {
				"m-b": { usageBeforeResponse: true, usage: { size: 256_000 } },
			},
		});

		const result = await discoverAcpModels("usage-early", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(events.some(e => e.method === "session/prompt")).toBe(false);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(800_000);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(256_000);
		expect(result.models.find(m => m.id === "m-a")!.maxTokens).toBe(64_000);
		expect(result.models.find(m => m.id === "m-b")!.maxTokens).toBe(64_000);
	});

	test("consumes usage_update.size across legacy session.models.availableModels and session/set_model", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-legacy",
			models: {
				currentModelId: "leg-a",
				availableModels: [
					{ modelId: "leg-a", name: "Legacy A" },
					{ modelId: "leg-b", name: "Legacy B" },
				],
			},
			initialUsage: { size: 512_000, delayMs: 10 },
			switchBehaviors: {
				"leg-b": { usage: { size: 128_000, delayMs: 10 } },
			},
		});

		const result = await discoverAcpModels("usage-legacy", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.metadata.modelSelector).toEqual({
			kind: "legacySetModel",
			availableValues: ["leg-a", "leg-b"],
		});
		expect(events.some(e => e.method === "session/set_model")).toBe(true);
		expect(events.some(e => e.method === "session/prompt")).toBe(false);
		expect(result.models.find(m => m.id === "leg-a")!.contextWindow).toBe(512_000);
		expect(result.models.find(m => m.id === "leg-b")!.contextWindow).toBe(128_000);
		expect(result.models.find(m => m.id === "leg-a")!.maxTokens).toBe(64_000);
		expect(result.models.find(m => m.id === "leg-b")!.maxTokens).toBe(64_000);
	});

	test("does not copy previous model size when switch succeeds without a new usage_update, but accepts fresh same-value update", async () => {
		const { config } = createUsageScenarioConfig({
			sessionId: "s-missing",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
						{ value: "m-c", name: "Model C" },
					],
				},
			],
			initialUsage: { size: 1_048_576 },
			switchBehaviors: {
				"m-b": {},
				"m-c": { usage: { size: 1_048_576, delayMs: 10 } },
			},
		});

		const result = await discoverAcpModels("usage-missing", config, path.join(tmpRoot, "agent"), tmpRoot);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(1_048_576);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(200_000);
		expect(result.models.find(m => m.id === "m-c")!.contextWindow).toBe(1_048_576);
	});

	test("does not probe N times when initial usage_update.size is absent or lacks size", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-absent",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-1",
					options: [
						{ value: "m-1", name: "Model 1" },
						{ value: "m-2", name: "Model 2" },
						{ value: "m-3", name: "Model 3" },
						{ value: "m-4", name: "Model 4" },
						{ value: "m-5", name: "Model 5" },
					],
				},
			],
			// Only emits used without size — must not trigger N switch probes
			initialUsage: { used: 42 },
		});

		const result = await discoverAcpModels("usage-absent", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);
		const switchCalls = events.filter(
			e => e.method === "session/set_config_option" || e.method === "session/set_model",
		);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.map(m => m.id)).toEqual(["m-1", "m-2", "m-3", "m-4", "m-5"]);
		expect(result.models.every(m => m.contextWindow === 200_000)).toBe(true);
		expect(switchCalls).toHaveLength(0);
		expect(events.some(e => e.method === "session/prompt")).toBe(false);
	});

	test("does not infer contextWindow from failed switches and preserves discovery", async () => {
		const { config } = createUsageScenarioConfig({
			sessionId: "s-failed-switch",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
						{ value: "m-c", name: "Model C" },
					],
				},
			],
			initialUsage: { size: 1_048_576 },
			switchBehaviors: {
				"m-b": {
					error: { code: -32603, message: "Switch rejected" },
					usageBeforeResponse: true,
					usage: { size: 333_333 },
				},
				"m-c": {
					usage: { size: 777_777 },
				},
			},
		});

		const result = await discoverAcpModels("usage-failed", config, path.join(tmpRoot, "agent"), tmpRoot);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.map(m => m.id)).toEqual(["m-a", "m-b", "m-c"]);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(1_048_576);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(200_000);
		expect(result.models.find(m => m.id === "m-c")!.contextWindow).toBe(777_777);
	});

	test("stops probing on unsupported switch method (-32601) and preserves discovered models", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-unsupported",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
						{ value: "m-c", name: "Model C" },
					],
				},
			],
			initialUsage: { size: 1_048_576 },
			unsupportedSwitch: true,
		});

		const result = await discoverAcpModels("usage-unsupported", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);
		const switchCalls = events.filter(e => e.method === "session/set_config_option");

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.map(m => m.id)).toEqual(["m-a", "m-b", "m-c"]);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(1_048_576);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(200_000);
		expect(result.models.find(m => m.id === "m-c")!.contextWindow).toBe(200_000);
		expect(switchCalls).toHaveLength(1);
	});

	test("preserves static config.models and config.modelOverrides precedence and maxTokens", async () => {
		const { config } = createUsageScenarioConfig(
			{
				sessionId: "s-precedence",
				configOptions: [
					{
						id: "model",
						category: "model",
						type: "select",
						currentValue: "m-a",
						options: [
							{ value: "m-a", name: "Model A" },
							{ value: "m-b", name: "Model B" },
							{ value: "m-c", name: "Model C" },
						],
					},
				],
				initialUsage: { size: 1_048_576 },
				switchBehaviors: {
					"m-b": { usage: { size: 1_000_000 } },
					"m-c": { usage: { size: 500_000 } },
				},
			},
			{
				models: [
					{ id: "m-b", contextWindow: 256_000, maxTokens: 16_000 },
					{ id: "m-c", maxTokens: 8_000 },
					{ id: "m-static", contextWindow: 64_000 },
				],
				modelOverrides: {
					"m-a": { contextWindow: 300_000, maxTokens: 12_000 },
					"m-b": { contextWindow: 400_000 },
				},
			},
		);

		const result = await discoverAcpModels("usage-precedence", config, path.join(tmpRoot, "agent"), tmpRoot);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(300_000);
		expect(result.models.find(m => m.id === "m-a")!.maxTokens).toBe(12_000);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(400_000);
		expect(result.models.find(m => m.id === "m-b")!.maxTokens).toBe(16_000);
		expect(result.models.find(m => m.id === "m-c")!.contextWindow).toBe(500_000);
		expect(result.models.find(m => m.id === "m-c")!.maxTokens).toBe(8_000);
		expect(result.models.find(m => m.id === "m-static")!.contextWindow).toBe(64_000);
		expect(result.models.find(m => m.id === "m-static")!.maxTokens).toBe(64_000);
	});

	test("ignores malformed usage_update.size values and other sessionIds", async () => {
		const { config } = createUsageScenarioConfig({
			sessionId: "s-valid",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					currentValue: "m-a",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
					],
				},
			],
			initialUsage: [
				{ sessionId: "other-session", size: 999_999 },
				{ size: 0 },
				{ size: -100 },
				{ size: 12.5 },
				{ size: "1000" },
				{ rawUpdate: { sessionUpdate: "usage_update", used: 50 } },
				{ size: 900_000, delayMs: 15 },
			],
			switchBehaviors: {
				"m-b": { usage: { size: -5 } },
			},
		});

		const result = await discoverAcpModels("usage-invalid", config, path.join(tmpRoot, "agent"), tmpRoot);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(900_000);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(200_000);
	});

	test("does not attribute initial usage_update.size when active model identity is unknown", async () => {
		const { config } = createUsageScenarioConfig({
			sessionId: "s-unknown-current",
			configOptions: [
				{
					id: "model",
					category: "model",
					type: "select",
					options: [
						{ value: "m-a", name: "Model A" },
						{ value: "m-b", name: "Model B" },
					],
				},
			],
			initialUsage: { size: 1_048_576 },
			switchBehaviors: {
				"m-a": {},
				"m-b": { usage: { size: 600_000 } },
			},
		});

		const result = await discoverAcpModels("usage-unknown-id", config, path.join(tmpRoot, "agent"), tmpRoot);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(200_000);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(600_000);
	});

	test("applies initial usage_update.size to fallback single default model when selector is none", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig({
			sessionId: "s-fallback",
			initialUsage: { size: 400_000, delayMs: 10 },
		});

		const result = await discoverAcpModels("usage-fallback", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(result.metadata.modelSelector).toEqual({ kind: "none" });
		expect(result.models).toHaveLength(1);
		expect(result.models[0]!.id).toBe("default");
		expect(result.models[0]!.contextWindow).toBe(400_000);
		expect(result.models[0]!.maxTokens).toBe(64_000);
		expect(events.some(e => e.method === "session/set_config_option" || e.method === "session/set_model")).toBe(false);
		expect(events.some(e => e.method === "session/prompt")).toBe(false);
	});

	test("bounds total probing when a switch RPC hangs and preserves discovered models", async () => {
		const { config } = createUsageScenarioConfig(
			{
				sessionId: "s-hang",
				configOptions: [
					{
						id: "model",
						category: "model",
						type: "select",
						currentValue: "m-a",
						options: [
							{ value: "m-a", name: "Model A" },
							{ value: "m-b", name: "Model B" },
						],
					},
				],
				initialUsage: { size: 1_048_576 },
				switchBehaviors: {
					"m-b": { responseDelayMs: 10_000, usage: { size: 555_555 } },
				},
			},
			{ startupTimeoutMs: 5_000 },
		);

		const start = Date.now();
		const result = await discoverAcpModels("usage-hang", config, path.join(tmpRoot, "agent"), tmpRoot);
		const elapsed = Date.now() - start;

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(elapsed).toBeLessThan(3_000);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(1_048_576);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(200_000);
	});

	test("skips probing entirely when all discovered models have explicit configured contextWindow", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig(
			{
				sessionId: "s-all-explicit",
				configOptions: [
					{
						id: "model",
						category: "model",
						type: "select",
						currentValue: "m-a",
						options: [
							{ value: "m-a", name: "Model A" },
							{ value: "m-b", name: "Model B" },
						],
					},
				],
				// Deliberately emit delayed initial usage (> initial wait) to verify we close without waiting.
				initialUsage: { size: 999_999, delayMs: 200 },
			},
			{
				models: [{ id: "m-b", contextWindow: 500_000 }],
				modelOverrides: { "m-a": { contextWindow: 300_000 } },
			},
		);

		const result = await discoverAcpModels("usage-all-explicit", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);
		const switchCalls = events.filter(
			e => e.method === "session/set_config_option" || e.method === "session/set_model",
		);

		const sessionNew = events.find(e => e.method === "session/new")!;
		const sessionClose = events.find(e => e.method === "session/close")!;
		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(switchCalls).toHaveLength(0);
		expect(sessionClose.t! - sessionNew.t!).toBeLessThan(100);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(300_000);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(500_000);
	});

	test("only switches to probe models missing an explicit configured contextWindow", async () => {
		const { config, eventLogPath } = createUsageScenarioConfig(
			{
				sessionId: "s-partial-explicit",
				configOptions: [
					{
						id: "model",
						category: "model",
						type: "select",
						currentValue: "m-a",
						options: [
							{ value: "m-a", name: "Model A" },
							{ value: "m-b", name: "Model B" },
							{ value: "m-c", name: "Model C" },
						],
					},
				],
				initialUsage: { size: 1_048_576 },
				switchBehaviors: {
					"m-b": { usage: { size: 111_111 } },
					"m-c": { usage: { size: 750_000 } },
				},
			},
			{
				models: [{ id: "m-c", maxTokens: 16_000 }],
				modelOverrides: { "m-b": { contextWindow: 400_000 } },
			},
		);

		const result = await discoverAcpModels("usage-partial-explicit", config, path.join(tmpRoot, "agent"), tmpRoot);
		const events = await readEventLog(eventLogPath);
		const switchTargets = events
			.filter(e => e.method === "session/set_config_option")
			.map(e => e.params?.value);

		expect(result.metadata.lastDiscoveryError).toBeUndefined();
		expect(switchTargets).toEqual(["m-c"]);
		expect(result.models.find(m => m.id === "m-a")!.contextWindow).toBe(1_048_576);
		expect(result.models.find(m => m.id === "m-b")!.contextWindow).toBe(400_000);
		expect(result.models.find(m => m.id === "m-c")!.contextWindow).toBe(750_000);
		expect(result.models.find(m => m.id === "m-c")!.maxTokens).toBe(16_000);
	});
});
