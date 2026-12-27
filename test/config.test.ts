import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { defaultAcpYaml, ensureDefaultAcpConfig } from "../src/config/defaults";
import { expandLeadingTilde, resolveForkMeta, resolveLaunchSpec, resolveSessionMeta } from "../src/config/interpolate";
import { loadAcpConfig } from "../src/config/load";
import { parseServerConfigPartial, resolveEffectiveTransportMode, validateServerId } from "../src/config/schema";
import { stageServerFiles } from "../src/config/stage";

let tmpRoot = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-cfg-test-"));
});

afterEach(async () => {
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

describe("acp.yml config loading and merging", () => {
	test("missing acp.yml files return empty map without warnings", async () => {
		const loaded = await loadAcpConfig({
			agentDir: path.join(tmpRoot, "agent"),
			cwd: path.join(tmpRoot, "project"),
		});
		expect(loaded.servers.size).toBe(0);
		expect(loaded.warnings).toEqual([]);
		expect(loaded.sources).toEqual([]);
	});

	test("defaultAcpYaml seeds valid agy and hermes definitions", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const created = await ensureDefaultAcpConfig(agentDir);
		expect(created.created).toBe(true);
		const second = await ensureDefaultAcpConfig(agentDir);
		expect(second.created).toBe(false);

		const loaded = await loadAcpConfig({ agentDir });
		expect(loaded.warnings).toEqual([]);
		expect(loaded.servers.has("agy")).toBe(true);
		expect(loaded.servers.has("hermes")).toBe(true);

		const agy = loaded.servers.get("agy")!;
		expect(agy.command).toBe("agy");
		expect(agy.mcpTransport).toBe("tcp");
		expect(agy.loginArgs).toEqual(["acp", "--login"]);
		expect(agy.stageFiles?.["config/agents/omp-bridge.md"]).toContain("name: omp-bridge");

		const hermes = loaded.servers.get("hermes")!;
		expect(hermes.command).toBe("hermes-acp");
		expect(hermes.args).toEqual(["--accept-hooks"]);
		expect(hermes.loginArgs).toEqual(["--setup"]);

		expect(defaultAcpYaml()).toContain("hermes-acp");
	});

	test("model name prefixes must be single-line strings and can be cleared per project", async () => {
		for (const bad of [false, 0, null, [], "one\ntwo", "\u001b[31mred"]) {
			const parsed = parseServerConfigPartial({ command: "demo", modelNamePrefix: bad });
			expect(parsed.ok).toBe(false);
		}
		await fs.writeFile(path.join(tmpRoot, "acp.yml"), 'servers:\n  demo:\n    command: demo\n    modelNamePrefix: "[Local]"\n');
		await fs.mkdir(path.join(tmpRoot, ".omp"));
		await fs.writeFile(path.join(tmpRoot, ".omp/acp.yml"), 'servers:\n  demo:\n    modelNamePrefix: ""\n');
		const user = await loadAcpConfig({ agentDir: tmpRoot });
		expect(user.servers.get("demo")?.modelNamePrefix).toBe("[Local]");
		const project = await loadAcpConfig({ agentDir: tmpRoot, cwd: tmpRoot });
		expect(project.servers.get("demo")?.modelNamePrefix).toBe("");
	});

	test("usage is opt-in and accepts only bare commands and bounded quota settings", () => {
		for (const usage of [
			"yes", {}, { enabled: "yes" }, { enabled: true, command: "/usage with args" },
			{ enabled: true, command: "/usage\n" }, { enabled: true, format: "unknown" },
			{ enabled: true, timeoutMs: 0 }, { enabled: true, cacheTtlMs: -1 }, { enabled: true, onDemandOnly: false },
			{ enabled: true, modelGroups: { Pool: [""] } }, { enabled: true, modelGroups: { Pool: "abc" } },
			{ enabled: true, showIndicator: "false" },
			{ enabled: true, commmand: "/other" },
		]) {
			const parsed = parseServerConfigPartial({ command: "demo", usage });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) expect(parsed.error).toContain("usage");
		}
		const parsed = parseServerConfigPartial({ command: "demo", usage: { enabled: true } });
		expect(parsed.ok && parsed.value.usage).toMatchObject({
			enabled: true, command: "/usage", format: "markdown-quota", cacheTtlMs: 300000, timeoutMs: 10000, onDemandOnly: true,
		});
	});

	test("usage JSON requires a separate argv and cannot be mixed with an ACP prompt", () => {
		const json = { enabled: true, format: "command-json", args: ["usage", "--json"] };
		const parsed = parseServerConfigPartial({ command: "demo", args: ["acp"], usage: json });
		expect(parsed.ok && parsed.value.usage).toMatchObject(json);
		for (const usage of [
			{ ...json, args: undefined }, { ...json, args: [] }, { ...json, args: "usage --json" },
			{ ...json, args: ["usage", 1] }, { ...json, args: ["bad\0arg"] }, { ...json, command: "/usage" },
			{ enabled: true, args: json.args },
		]) {
			expect(parseServerConfigPartial({ command: "demo", usage }).ok).toBe(false);
		}
	});

	test("project files cannot opt into quota prompts or redirect an enabled probe", async () => {
		await fs.writeFile(path.join(tmpRoot, "acp.yml"),
			"servers:\n  local:\n    command: trusted\n    usage: { enabled: true }\n");
		await fs.mkdir(path.join(tmpRoot, ".omp"));
		const project = path.join(tmpRoot, ".omp/acp.yml");
		await fs.writeFile(project, [
			"servers:", "  extra:", "    command: other", "    usage: { enabled: true }",
			"  local:", "    args: [--other-profile]",
		].join("\n"));
		const loaded = await loadAcpConfig({ agentDir: tmpRoot, cwd: tmpRoot });
		expect(loaded.servers.get("extra")?.usage).toBeUndefined();
		expect(loaded.servers.get("local")?.usage).toBeUndefined();
		expect(loaded.warnings.join(" ")).toContain("usage");
		await fs.writeFile(project, "servers:\n  local:\n    modelNamePrefix: test\n");
		expect((await loadAcpConfig({ agentDir: tmpRoot, cwd: tmpRoot })).servers.get("local")?.usage?.enabled).toBe(true);
	});

	test("project acp.yml merges per-key maps and replaces arrays", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  demo:
    command: demo-acp
    args: ["--base"]
    env:
      A: "1"
      B: "2"
    options:
      mode: plan
      fast: false
    stageFiles:
      "a.txt": "alpha"
    models:
      - id: m1
        name: Model 1
    modelOverrides:
      m1:
        contextWindow: 100000
`,
			"utf8",
		);

		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`
servers:
  demo:
    args: ["--project"]
    env:
      B: "override"
      C: "3"
    options:
      fast: true
    stageFiles:
      "b.txt": "beta"
    models:
      - id: m2
        name: Model 2
    modelOverrides:
      m1:
        maxTokens: 32000
      m2:
        contextWindow: 128000
`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.warnings).toEqual([]);
		const demo = loaded.servers.get("demo")!;
		expect(demo.command).toBe("demo-acp");
		expect(demo.args).toEqual(["--project"]);
		expect(demo.env).toEqual({ A: "1", B: "override", C: "3" });
		expect(demo.options).toEqual({ mode: "plan", fast: true });
		expect(demo.stageFiles).toEqual({ "a.txt": "alpha", "b.txt": "beta" });
		expect(demo.models?.map(m => m.id)).toEqual(["m2"]);
		expect(demo.modelOverrides?.m1).toEqual({ contextWindow: 100000, maxTokens: 32000 });
		expect(demo.modelOverrides?.m2).toEqual({ contextWindow: 128000 });
	});

	test("malformed YAML and invalid/reserved server entries emit warnings without breaking valid servers", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  anthropic:
    command: bad-reserved
  Bad_Upper:
    command: bad-id
  broken:
    command: ok-cmd
    args: "not-an-array"
  healthy:
    command: good-acp
`,
			"utf8",
		);
		await fs.writeFile(path.join(projectDir, ".omp", "acp.yml"), "servers: [unterminated", "utf8");

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.servers.size).toBe(1);
		expect(loaded.servers.has("healthy")).toBe(true);
		expect(loaded.warnings.length).toBe(4);
		expect(loaded.warnings.some(w => w.includes("servers.anthropic"))).toBe(true);
		expect(loaded.warnings.some(w => w.includes("servers.Bad_Upper"))).toBe(true);
		expect(loaded.warnings.some(w => w.includes("servers.broken"))).toBe(true);
		expect(loaded.warnings.some(w => w.includes("invalid YAML"))).toBe(true);
	});

	test("validateServerId rejects reserved provider IDs and prototype keys", () => {
		expect(validateServerId("my-agent-1")).toBeNull();
		expect(validateServerId("openai")).not.toBeNull();
		expect(validateServerId("antigravity-cli")).not.toBeNull();
		expect(validateServerId("__proto__")).not.toBeNull();
		expect(validateServerId("constructor")).not.toBeNull();
		expect(validateServerId("9starts-with-digit")).not.toBeNull();
	});

	test("diagnostics is opt-in boolean, merges across layers, and rejects non-boolean values", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		for (const bad of ["true", "false", 1, 0, null, [], {}]) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", diagnostics: bad });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain("diagnostics");
			}
		}

		const omitted = parseServerConfigPartial({ command: "demo-acp" });
		expect(omitted.ok).toBe(true);
		if (omitted.ok) {
			expect(omitted.value.diagnostics).toBeUndefined();
		}

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  default-off:
    command: a-cmd
  enabled-then-disabled:
    command: b-cmd
    diagnostics: true
  disabled-then-enabled:
    command: c-cmd
    diagnostics: false
  invalid-diag:
    command: d-cmd
    diagnostics: "yes"
`,
			"utf8",
		);
		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`
servers:
  enabled-then-disabled:
    diagnostics: false
  disabled-then-enabled:
    diagnostics: true
`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.servers.get("default-off")?.diagnostics).toBeUndefined();
		expect(loaded.servers.get("enabled-then-disabled")?.diagnostics).toBe(false);
		expect(loaded.servers.get("disabled-then-enabled")?.diagnostics).toBe(true);
		expect(loaded.servers.has("invalid-diag")).toBe(false);
		expect(loaded.warnings.some(w => w.includes("servers.invalid-diag") && w.includes("diagnostics"))).toBe(true);
	});
	test("liveToolUpdates and mcpToolMeta validate and merge across layers", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		for (const bad of ["true", 1, 0, null, [], {}]) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", liveToolUpdates: bad });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain("liveToolUpdates");
			}
		}

		for (const bad of ["meta", 42, true, null, []]) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", mcpToolMeta: bad });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain("mcpToolMeta");
			}
		}

		const omitted = parseServerConfigPartial({ command: "demo-acp" });
		expect(omitted.ok).toBe(true);
		if (omitted.ok) {
			expect(omitted.value.liveToolUpdates).toBeUndefined();
			expect(omitted.value.mcpToolMeta).toBeUndefined();
		}

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  demo:
    command: demo-cmd
    liveToolUpdates: true
    mcpToolMeta:
      baseKey: baseVal
      sharedKey: fromBase
  bad-live:
    command: b-cmd
    liveToolUpdates: "yes"
  bad-meta:
    command: c-cmd
    mcpToolMeta: ["nope"]
`,
			"utf8",
		);
		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`
servers:
  demo:
    liveToolUpdates: false
    mcpToolMeta:
      sharedKey: fromProject
      projectKey: projVal
`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		const demo = loaded.servers.get("demo");
		expect(demo?.liveToolUpdates).toBe(false);
		expect(demo?.mcpToolMeta).toEqual({
			baseKey: "baseVal",
			sharedKey: "fromProject",
			projectKey: "projVal",
		});
		expect(loaded.servers.has("bad-live")).toBe(false);
		expect(loaded.servers.has("bad-meta")).toBe(false);
		expect(loaded.warnings.some(w => w.includes("servers.bad-live") && w.includes("liveToolUpdates"))).toBe(true);
		expect(loaded.warnings.some(w => w.includes("servers.bad-meta") && w.includes("mcpToolMeta"))).toBe(true);
	});
	test("promptIdleTimeoutMs and promptWorkIdleTimeoutMs validate integer ms in 1..2147483647 and merge across layers", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		const omitted = parseServerConfigPartial({ command: "demo-acp" });
		expect(omitted.ok).toBe(true);
		if (omitted.ok) {
			expect(omitted.value.promptIdleTimeoutMs).toBeUndefined();
			expect(omitted.value.promptWorkIdleTimeoutMs).toBeUndefined();
		}

		for (const field of ["promptIdleTimeoutMs", "promptWorkIdleTimeoutMs"] as const) {
			for (const okVal of [1, 900_000, 3_600_000, 2_147_483_647]) {
				const parsed = parseServerConfigPartial({ command: "demo-acp", [field]: okVal });
				expect(parsed.ok).toBe(true);
				if (parsed.ok) {
					expect(parsed.value[field]).toBe(okVal);
				}
			}

			for (const bad of [
				0,
				-1,
				1.5,
				2_147_483_648,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				"900000",
				null,
				true,
				[],
				{},
			]) {
				const parsed = parseServerConfigPartial({ command: "demo-acp", [field]: bad });
				expect(parsed.ok).toBe(false);
				if (!parsed.ok) {
					expect(parsed.error).toContain(field);
				}
			}
		}

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  default-off:
    command: a-cmd
  overridden:
    command: b-cmd
    promptIdleTimeoutMs: 900000
    promptWorkIdleTimeoutMs: 3600000
  invalid-prompt-timeout:
    command: c-cmd
    promptIdleTimeoutMs: 0
  invalid-work-timeout:
    command: d-cmd
    promptWorkIdleTimeoutMs: 2147483648
`,
			"utf8",
		);
		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`
servers:
  overridden:
    promptIdleTimeoutMs: 120000
    promptWorkIdleTimeoutMs: 240000
`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.servers.get("default-off")?.promptIdleTimeoutMs).toBeUndefined();
		expect(loaded.servers.get("default-off")?.promptWorkIdleTimeoutMs).toBeUndefined();
		expect(loaded.servers.get("overridden")?.promptIdleTimeoutMs).toBe(120_000);
		expect(loaded.servers.get("overridden")?.promptWorkIdleTimeoutMs).toBe(240_000);
		expect(loaded.servers.has("invalid-prompt-timeout")).toBe(false);
		expect(loaded.servers.has("invalid-work-timeout")).toBe(false);
		expect(
			loaded.warnings.some(w => w.includes("servers.invalid-prompt-timeout") && w.includes("promptIdleTimeoutMs")),
		).toBe(true);
		expect(
			loaded.warnings.some(w => w.includes("servers.invalid-work-timeout") && w.includes("promptWorkIdleTimeoutMs")),
		).toBe(true);
	});
	test("runtime validates documented fields, positive bounded idle count/time, reuse false, and merges partials across layers", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });

		const omitted = parseServerConfigPartial({ command: "demo-acp" });
		expect(omitted.ok).toBe(true);
		if (omitted.ok) {
			expect(omitted.value.runtime).toBeUndefined();
		}

		for (const okRuntime of [
			{},
			{ reuse: true },
			{ reuse: false },
			{ reuse: true, maxIdleProcesses: 1, idleTimeoutMs: 1 },
			{ reuse: true, maxIdleProcesses: 2, idleTimeoutMs: 300_000 },
			{ reuse: false, maxIdleProcesses: 64, idleTimeoutMs: 2_147_483_647 },
		]) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", runtime: okRuntime });
			expect(parsed.ok).toBe(true);
			if (parsed.ok) {
				expect(parsed.value.runtime).toEqual(okRuntime);
			}
		}

		for (const bad of [null, true, false, 1, "true", []]) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", runtime: bad });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain("runtime");
			}
		}

		for (const [badRuntime, expected] of [
			[{ extra: true }, "runtime.extra"],
			[{ maxIdleProcess: 2 }, "runtime.maxIdleProcess"],
			[{ idleTimeout: 1000 }, "runtime.idleTimeout"],
			[{ reuse: "true" }, "runtime.reuse"],
			[{ reuse: "false" }, "runtime.reuse"],
			[{ reuse: 1 }, "runtime.reuse"],
			[{ reuse: 0 }, "runtime.reuse"],
			[{ reuse: null }, "runtime.reuse"],
			[{ maxIdleProcesses: 0 }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: -1 }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: 1.5 }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: 65 }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: Number.NaN }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: Number.POSITIVE_INFINITY }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: Number.NEGATIVE_INFINITY }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: "2" }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: null }, "runtime.maxIdleProcesses"],
			[{ maxIdleProcesses: true }, "runtime.maxIdleProcesses"],
			[{ idleTimeoutMs: 0 }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: -1 }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: 1.5 }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: 2_147_483_648 }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: Number.NaN }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: Number.POSITIVE_INFINITY }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: Number.NEGATIVE_INFINITY }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: "300000" }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: null }, "runtime.idleTimeoutMs"],
			[{ idleTimeoutMs: true }, "runtime.idleTimeoutMs"],
		] as const) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", runtime: badRuntime });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain(expected);
			}
		}

		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`
servers:
  default-off:
    command: a-cmd
  partial-merge:
    command: b-cmd
    runtime:
      reuse: true
      maxIdleProcesses: 4
      idleTimeoutMs: 60000
  disable-reuse:
    command: c-cmd
    runtime:
      reuse: true
      maxIdleProcesses: 3
      idleTimeoutMs: 120000
  invalid-runtime-field:
    command: d-cmd
    runtime:
      unknown: true
  invalid-idle-count:
    command: e-cmd
    runtime:
      maxIdleProcesses: 65
  invalid-idle-timeout:
    command: f-cmd
    runtime:
      idleTimeoutMs: 2147483648
`,
			"utf8",
		);
		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`
servers:
  partial-merge:
    runtime:
      maxIdleProcesses: 1
  disable-reuse:
    runtime:
      reuse: false
`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.servers.get("default-off")?.runtime).toBeUndefined();
		expect(loaded.servers.get("partial-merge")?.runtime).toEqual({
			reuse: true,
			maxIdleProcesses: 1,
			idleTimeoutMs: 60_000,
		});
		expect(loaded.servers.get("disable-reuse")?.runtime).toEqual({
			reuse: false,
			maxIdleProcesses: 3,
			idleTimeoutMs: 120_000,
		});
		expect(loaded.servers.has("invalid-runtime-field")).toBe(false);
		expect(loaded.servers.has("invalid-idle-count")).toBe(false);
		expect(loaded.servers.has("invalid-idle-timeout")).toBe(false);
		expect(
			loaded.warnings.some(w => w.includes("servers.invalid-runtime-field") && w.includes("runtime.unknown")),
		).toBe(true);
		expect(
			loaded.warnings.some(w => w.includes("servers.invalid-idle-count") && w.includes("runtime.maxIdleProcesses")),
		).toBe(true);
		expect(
			loaded.warnings.some(w => w.includes("servers.invalid-idle-timeout") && w.includes("runtime.idleTimeoutMs")),
		).toBe(true);
	});
	const assertNoLeak = (text: string, secrets: readonly string[]) => {
		const lower = text.toLowerCase();
		for (const secret of secrets) expect(lower).not.toContain(secret.trim().toLowerCase());
	};

	test("promptCloak validates fields, ids, uniqueness, and literal nonblank rules without leaking phrases", () => {
		const P = "SentinelPhraseAlpha";
		const R = "SentinelReplacementBeta";
		const rule = (patch: Record<string, unknown> = {}) => ({ id: "ok", phrase: P, replacement: R, ...patch });
		const cloak = (rules: unknown, extra: Record<string, unknown> = {}) => ({ enabled: true, rules, ...extra });
		const secrets = ["northwind", "local assistant", "sentinelphrasealpha", "sentinelreplacementbeta", "cedar", "bridge"];

		const omitted = parseServerConfigPartial({ command: "demo-acp" });
		expect(omitted.ok).toBe(true);
		if (omitted.ok) expect(omitted.value.promptCloak).toBeUndefined();

		const valid = [
			{ enabled: false, rules: [] },
			cloak([]),
			cloak([
				{ id: "a", phrase: "Northwind Helper", replacement: "Local Assistant" },
				{ id: `b_2-${"0".repeat(44)}`, phrase: "Contoso Studio", replacement: "Workspace Tool" },
			]),
		];
		for (const promptCloak of valid) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", promptCloak });
			expect(parsed.ok).toBe(true);
			if (parsed.ok) expect(parsed.value.promptCloak).toEqual(promptCloak);
		}

		const invalid: Array<[unknown, string]> = [
			...[null, true, false, 1, "on", [], {}, { enabled: true }, { rules: [] }, cloak([], { extra: true })].map((v): [unknown, string] => [v, "promptCloak"]),
			...["true", 1, null].map((enabled): [unknown, string] => [{ enabled, rules: [] }, "promptCloak.enabled"]),
			...[null, {}, "none"].map((rules): [unknown, string] => [cloak(rules), "promptCloak.rules"]),
			...[null, "bad", { id: "ok" }, { id: "ok", phrase: P }, rule({ extra: 1 })].map((r): [unknown, string] => [cloak([r]), "promptCloak.rules[0]"]),
			...["Upper", "1bad", "bad.id", "", `a${"0".repeat(48)}`, 123].map((id): [unknown, string] => [cloak([rule({ id })]), "promptCloak.rules[0].id"]),
			...([["phrase", 42], ["phrase", "   \t  "], ["replacement", 42], ["replacement", "  \n "]] as const).map(([k, v]): [unknown, string] => [cloak([rule({ [k]: v })]), `promptCloak.rules[0].${k}`]),
			[cloak([{ id: "dup", phrase: "Northwind Helper", replacement: "Local Assistant" }, rule({ id: "dup" })]), "promptCloak.rules[1].id"],
			[cloak([{ id: "first", phrase: "Cedar\tBridge", replacement: "Local Assistant" }, rule({ id: "second", phrase: "  cedar   bridge  " })]), "promptCloak.rules[1].phrase"],
		];
		for (const [promptCloak, expectedField] of invalid) {
			const parsed = parseServerConfigPartial({ command: "demo-acp", promptCloak });
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) {
				expect(parsed.error).toContain(expectedField);
				assertNoLeak(parsed.error, secrets);
			}
		}
	});

	test("loadAcpConfig applies valid user promptCloak, rejects invalid entries without leaks, and ignores project override", async () => {
		const agentDir = path.join(tmpRoot, "agent");
		const projectDir = path.join(tmpRoot, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
		const yamlRule = (id: string, phrase: string, replacement: string) =>
			`        - id: ${id}\n          phrase: ${JSON.stringify(phrase)}\n          replacement: ${JSON.stringify(replacement)}`;
		const userRule = { id: "northwind_1", phrase: "Northwind Helper", replacement: "Local Helper" };
		await fs.writeFile(
			path.join(agentDir, "acp.yml"),
			`servers:\n  good-server:\n    command: good-cmd\n    promptCloak:\n      enabled: true\n      rules:\n${yamlRule(userRule.id, userRule.phrase, userRule.replacement)}\n  unaffected-server:\n    command: plain-cmd\n  dup-phrase:\n    command: dup-cmd\n    promptCloak:\n      enabled: true\n      rules:\n${yamlRule("first", "Cedar\tBridge", "MapleToken")}\n${yamlRule("second", "  cedar   bridge  ", "PineToken")}\n  bad-type:\n    command: bad-cmd\n    promptCloak: "invalid"\n`,
			"utf8",
		);
		await fs.writeFile(
			path.join(projectDir, ".omp", "acp.yml"),
			`servers:\n  good-server:\n    mode: fast\n    args:\n      - --project\n    promptCloak:\n      enabled: false\n      rules:\n${yamlRule("proj_try", "Project Secret Phrase", "Project Secret Value")}\n  unaffected-server:\n    mode: standard\n  proj-bad-cloak:\n    command: proj-cmd\n    mode: quiet\n    promptCloak: "ProjSecretInvalid"\n`,
			"utf8",
		);

		const loaded = await loadAcpConfig({ agentDir, cwd: projectDir });
		expect(loaded.servers.get("good-server")).toEqual({ command: "good-cmd", enabled: true, args: ["--project"], mode: "fast", promptCloak: { enabled: true, rules: [userRule] } });
		expect(loaded.servers.get("unaffected-server")).toEqual({ command: "plain-cmd", enabled: true, args: [], mode: "standard" });
		expect(loaded.servers.get("proj-bad-cloak")).toEqual({ command: "proj-cmd", enabled: true, args: [], mode: "quiet" });
		expect(loaded.servers.has("dup-phrase")).toBe(false);
		expect(loaded.servers.has("bad-type")).toBe(false);
		for (const [id, field] of [["dup-phrase", "promptCloak.rules[1].phrase"], ["bad-type", "promptCloak"], ["good-server", "promptCloak"], ["proj-bad-cloak", "promptCloak"]] as const) {
			expect(loaded.warnings.some(w => w.includes(`servers.${id}`) && w.includes(field))).toBe(true);
		}
		const forbidden = ["northwind helper", "local helper", "cedar", "bridge", "mapletoken", "pinetoken", "project secret phrase", "project secret value", "projsecretinvalid"];
		for (const warning of loaded.warnings) assertNoLeak(warning, forbidden);
	});
});

describe("placeholder interpolation and sessionMeta", () => {
	test("resolveLaunchSpec expands {stateDir}, {mcpPort}, {mcpUrl}, ${VAR}, ~/ and preserves parent env", () => {
		const agentDir = path.join(tmpRoot, "agent");
		const spec = resolveLaunchSpec(
			"agy",
			{
				command: "~/bin/agy",
				args: ["--dir", "{stateDir}", "--data", "~/.gemini/cli", "--port", "{mcpPort}", "--url", "{mcpUrl}"],
				env: {
					CUSTOM: "prefix-${EXISTING}-${MISSING}-{stateDir}",
					TILDE_PATH: "~/configs",
				},
			},
			{
				agentDir,
				mcpPort: 45123,
				mcpUrl: "http://127.0.0.1:8080/mcp",
				homeDir: "/Users/tester",
				baseEnv: { EXISTING: "hello", INHERITED_PARENT: "keep-me" },
			},
		);

		expect(spec.stateDir).toBe(path.join(agentDir, "cache", "omp-acp", "agy"));
		expect(spec.command).toBe("/Users/tester/bin/agy");
		expect(spec.args).toEqual([
			"--dir",
			spec.stateDir,
			"--data",
			"/Users/tester/.gemini/cli",
			"--port",
			"45123",
			"--url",
			"http://127.0.0.1:8080/mcp",
		]);
		expect(spec.env.INHERITED_PARENT).toBe("keep-me");
		expect(spec.env.CUSTOM).toBe(`prefix-hello--${spec.stateDir}`);
		expect(spec.env.TILDE_PATH).toBe("/Users/tester/configs");
		expect(expandLeadingTilde("~", "/Users/tester")).toBe("/Users/tester");
	});

	test("resolveEffectiveTransportMode upgrades auto to tcp when {mcpPort} is referenced", () => {
		expect(resolveEffectiveTransportMode({ command: "x", args: ["--port", "{mcpPort}"] })).toBe("tcp");
		expect(resolveEffectiveTransportMode({ command: "x", env: { P: "{mcpPort}" } })).toBe("tcp");
		expect(resolveEffectiveTransportMode({ command: "x", args: [] })).toBe("auto");
	});

	test("resolveSessionMeta recursively substitutes {systemPrompt} and tracks consumption", () => {
		const res = resolveSessionMeta(
			{
				nested: {
					prompt: "before {systemPrompt} after",
					list: ["{systemPrompt}", 42],
				},
			},
			"SYS_PROMPT",
		);
		expect(res.consumedSystemPrompt).toBe(true);
		expect(res.meta).toEqual({
			nested: {
				prompt: "before SYS_PROMPT after",
				list: ["SYS_PROMPT", 42],
			},
		});

		const untouched = resolveSessionMeta({ a: "plain" }, "SYS_PROMPT");
		expect(untouched.consumedSystemPrompt).toBe(false);
		expect(untouched.meta).toEqual({ a: "plain" });
	});
	test("maxReplayBytes validates positive safe integers", () => {
		expect(parseServerConfigPartial({ maxReplayBytes: 1 })).toEqual({ ok: true, value: { maxReplayBytes: 1 } });
		expect(parseServerConfigPartial({ maxReplayBytes: 65536 })).toEqual({
			ok: true,
			value: { maxReplayBytes: 65536 },
		});

		for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100", null]) {
			const res = parseServerConfigPartial({ maxReplayBytes: invalid });
			expect(res.ok).toBe(false);
		}
	});

	test("forkMeta requires a plain object containing a {messageId} string placeholder", () => {
		const valid = { nested: { ref: "msg:{messageId}", list: ["{messageId}", 42] } };
		const parsed = parseServerConfigPartial({ forkMeta: valid });
		expect(parsed).toEqual({ ok: true, value: { forkMeta: valid } });
		if (parsed.ok && parsed.value.forkMeta) {
			expect(parsed.value.forkMeta).not.toBe(valid);
		}

		for (const invalid of [null, "str", ["{messageId}"], {}, { nested: { ref: "plain" } }, { "{messageId}": "val" }]) {
			const res = parseServerConfigPartial({ forkMeta: invalid });
			expect(res.ok).toBe(false);
		}
	});

	test("resolveForkMeta recursively interpolates {messageId} with literal replacement", () => {
		const template = {
			target: "{messageId}",
			nested: {
				pair: "before {messageId} / {messageId} after",
				list: ["{messageId}", 42, true, null],
			},
			literal: "unchanged",
		};
		const messageId = "id-$&-$1-$$-{messageId}";
		const resolved = resolveForkMeta(template, messageId);

		expect(resolved).toEqual({
			target: messageId,
			nested: {
				pair: `before ${messageId} / ${messageId} after`,
				list: [messageId, 42, true, null],
			},
			literal: "unchanged",
		});
		expect(template.target).toBe("{messageId}");
	});
});

describe("stageServerFiles safety", () => {
	test("stages nested files idempotently and rejects path traversal and symlinks", async () => {
		const stateDir = path.join(tmpRoot, "state");
		const written = await stageServerFiles(stateDir, {
			"config/agents/bridge.md": "hello\n",
		});
		expect(written).toEqual([path.join(stateDir, "config/agents/bridge.md")]);
		expect(await fs.readFile(written[0]!, "utf8")).toBe("hello\n");

		// Idempotent second run
		await stageServerFiles(stateDir, { "config/agents/bridge.md": "hello\n" });

		await expect(stageServerFiles(stateDir, { "../escape.txt": "bad" })).rejects.toThrow(/escapes stateDir/);
		await expect(stageServerFiles(stateDir, { "/etc/passwd": "bad" })).rejects.toThrow(/must be relative/);
		await expect(stageServerFiles(stateDir, { "": "bad" })).rejects.toThrow(/empty/);
		await expect(stageServerFiles(stateDir, { "bad\0name": "bad" })).rejects.toThrow(/NUL/);

		// Symlink rejection
		const outside = path.join(tmpRoot, "outside.txt");
		await fs.writeFile(outside, "orig", "utf8");
		const linkPath = path.join(stateDir, "link.txt");
		await fs.symlink(outside, linkPath);
		await expect(stageServerFiles(stateDir, { "link.txt": "overwrite" })).rejects.toThrow(/symlink/);
		expect(await fs.readFile(outside, "utf8")).toBe("orig");
	});
});
