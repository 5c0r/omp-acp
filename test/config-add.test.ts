import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { addUserAcpServer } from "../src/config/add";
import { getUserAcpConfigPath, loadAcpConfig } from "../src/config/load";

let tmpRoot = "";

beforeEach(async () => {
	tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-add-test-"));
});

afterEach(async () => {
	if (tmpRoot) {
		await fs.rm(tmpRoot, { recursive: true, force: true });
	}
});

async function addTo(initial: string, id = "added") {
	const file = getUserAcpConfigPath(tmpRoot);
	await fs.writeFile(file, initial, "utf8");
	await addUserAcpServer(tmpRoot, id, "new-bin", ["x: y", "a # b"]);
	const loaded = await loadAcpConfig({ agentDir: tmpRoot });
	expect(loaded.servers.get(id)).toEqual({ command: "new-bin", args: ["x: y", "a # b"], enabled: true });
	return { saved: await fs.readFile(file, "utf8"), servers: loaded.servers };
}

describe("addUserAcpServer", () => {
	test("creates a private config and round-trips YAML-special characters without interpreting them", async () => {
		const agentDir = path.join(tmpRoot, "nested", "agent");
		const args = [
			"", "   ", "\t", "\n", "\r\n", "a: b # not comment", '"quoted"', "back\\slash",
			"{mcpPort}", "{stateDir}", "{a: 1}", "[1, 2]", "true", "false", "null", "~", "123", "0x10",
			"yes", "no", "---", "...", "*alias", "&anchor", "!tag", "héllo", "\u0085", "\u2028", "\u2029",
		];
		const input = [...args];
		const pending = addUserAcpServer(agentDir, "tricky", "  /opt/my:bin #1  ", input);
		input.push("mutated-after-call");
		await pending;
		expect((await fs.lstat(getUserAcpConfigPath(agentDir))).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(agentDir)).toEqual(["acp.yml"]);
		const loaded = await loadAcpConfig({ agentDir });
		expect(loaded.warnings).toEqual([]);
		expect(loaded.servers.get("tricky")).toEqual({ command: "/opt/my:bin #1", args, enabled: true });
	});

	test("adds to empty or partial documents without losing comments or unrelated mappings", async () => {
		for (const initial of ["", "   \n  \t  ", "# top\n# second", "---\n# header\n",
			"# custom\nunknown: keep-me\nnested:\n  servers:\n    notAcp: true\n  note: preserved"]) {
			const { saved } = await addTo(initial);
			expect(saved.startsWith(initial)).toBe(true);
		}
		const { saved } = await addTo("servers: # empty map\nother: kept\n");
		expect(saved).toContain("servers: # empty map\n  added:");
		expect(saved.endsWith("other: kept\n")).toBe(true);
		await addTo("{}");
	});

	test("preserves comments, indentation, nested literals, disabled and invalid entries", async () => {
		const before = [
			"# file header", "topMeta: 42", "servers: # servers header comment", "    # existing server",
			"    existing:", "        command: existing-bin", "        args:", "            - --stdio",
			"        unknownField: keep", "        stageFiles:", "            prompt.md: |",
			"                line 1", "                servers:", "                    fake: true",
			"    disabled-one:", "        enabled: false", "        command: off-bin", "    broken-one: not-a-map",
		].join("\n");
		const after = "\n\n# trailing section comment\nafterKey: untouched\n";
		const { saved, servers } = await addTo(before + after);
		expect(saved.startsWith(`${before}\n    added:\n        command:`)).toBe(true);
		expect(saved.endsWith(after)).toBe(true);
		expect(servers.get("existing")?.command).toBe("existing-bin");
		expect(servers.get("disabled-one")?.enabled).toBe(false);
	});

	test("keeps CRLF and inserts before a document end marker", async () => {
		const crlf = await addTo("servers:\r\n  one:\r\n    command: one-bin");
		expect(crlf.saved).toContain("command: one-bin\r\n  added:\r\n    command:");
		const doc = await addTo("---\nservers:\n  one:\n    command: one-bin\n...\n");
		expect(doc.saved.endsWith("...\n")).toBe(true);
		expect(doc.saved.indexOf("added:")).toBeLessThan(doc.saved.indexOf("..."));
	});

	test("preserves inline flow mappings with comments, trailing commas and quoted braces", async () => {
		for (const body of ["", ' old: { command: "old-bin", args: ["a}#b"] } ', ' old: { command: "old-bin" }, ']) {
			const { saved, servers } = await addTo(`servers: {${body}} # tail\nmeta: true\n`);
			expect(saved).toContain(`${body}} # tail\nmeta: true`);
			if (body.includes("old:")) expect(servers.get("old")?.command).toBe("old-bin");
		}
	});

	test("rejects invalid IDs, commands and arguments before creating any files", async () => {
		const dir = path.join(tmpRoot, "invalid");
		for (const id of ["", "Upper", "1bad", "bad_id", "bad.id", "a".repeat(49), "__proto__", "constructor", "prototype", "anthropic"]) {
			await expect(addUserAcpServer(dir, id, "bin", [])).rejects.toThrow();
		}
		for (const command of ["", "  \t\n"]) await expect(addUserAcpServer(dir, "ok", command, [])).rejects.toThrow();
		for (const args of ["nope", ["ok", 42]]) {
			await expect(addUserAcpServer(dir, "ok", "bin", args as string[])).rejects.toThrow();
		}
		await expect(fs.lstat(dir)).rejects.toThrow();
	});

	test("does not overwrite an existing ID even when disabled or ignored by the loader", async () => {
		for (const entry of ["active: {command: old}", "disabled: {command: off-bin, enabled: false}",
			"invalid: broken", "invalid: null", "invalid: {}", '"quoted": {command: old}']) {
			const id = entry.split(":")[0].replaceAll('"', "");
			for (const initial of [`servers:\n  ${entry}\n`, `servers: { ${entry} }\n`]) {
				await expect(addTo(initial, id)).rejects.toThrow(/already exists/i);
				expect(await fs.readFile(getUserAcpConfigPath(tmpRoot), "utf8")).toBe(initial);
			}
		}
		expect(await fs.readdir(tmpRoot)).toEqual(["acp.yml"]);
	});

	test("rejects malformed or ambiguous YAML without exposing or altering it", async () => {
		const file = getUserAcpConfigPath(tmpRoot);
		for (const contents of [
			"servers:\n  bad: [private-value\n", "private-value", "null", "~", "- private-value",
			"servers: null", "servers: ~", "servers: [private-value]", 'servers: "private-value"', "servers: 123",
			"servers:\n  one: { command: private-value }\nservers:\n  two: { command: b }",
			"{ secret: private-value }", "shared: &s\n  one: { command: private-value }\nservers: *s",
			"servers: &s\n  one: { command: private-value }\nbackup: *s", "servers: !!map\n  one: { command: private-value }",
			"servers:\n\tone: { command: private-value }",
		]) {
			await fs.writeFile(file, contents);
			const error = await addUserAcpServer(tmpRoot, "new", "bin", []).then(() => undefined, reason => reason);
			expect(error instanceof Error).toBe(true);
			expect(error.message).not.toContain("private-value");
			expect(await fs.readFile(file, "utf8")).toBe(contents);
			expect(await fs.readdir(tmpRoot)).toEqual(["acp.yml"]);
		}
	});

	test("leaves multiline flow mappings untouched when the runtime YAML reader rejects them", async () => {
		const file = getUserAcpConfigPath(tmpRoot);
		for (const body of ["\n  # none yet\n", '\n  old: { command: "old-bin" } # inline\n',
			'\n  old: { command: "old-bin" }, # trailing\n']) {
			const initial = `servers: {${body}} # tail\nmeta: true\n`;
			await fs.writeFile(file, initial);
			// Bun 1.3.14 rejects these documents; newer readers may support them.
			const loaded = await loadAcpConfig({ agentDir: tmpRoot });
			if (loaded.warnings.length) {
				await expect(addUserAcpServer(tmpRoot, "added", "bin", [])).rejects.toThrow();
				expect(await fs.readFile(file, "utf8")).toBe(initial);
			} else {
				const { saved } = await addTo(initial);
				expect(saved).toContain(`${body}} # tail\nmeta: true`);
			}
		}
	});

	test("refuses live and dangling symlinks and non-regular files", async () => {
		const file = getUserAcpConfigPath(tmpRoot);
		const target = path.join(tmpRoot, "original.yml");
		await fs.symlink(target, file);
		await expect(addUserAcpServer(tmpRoot, "new", "bin", [])).rejects.toThrow(/symlink/i);
		await fs.writeFile(target, "servers: {}\n");
		await expect(addUserAcpServer(tmpRoot, "new", "bin", [])).rejects.toThrow(/symlink/i);
		expect(await fs.readFile(target, "utf8")).toBe("servers: {}\n");
		await fs.unlink(file);
		await fs.mkdir(file);
		await expect(addUserAcpServer(tmpRoot, "new", "bin", [])).rejects.toThrow();
	});

	test("concurrent adds preserve all distinct entries and accept only one writer for a duplicate", async () => {
		const ids = Array.from({ length: 12 }, (_, i) => `srv-${i}`);
		for (const prefix of ["a", "b"]) {
			await Promise.all(ids.map(id => addUserAcpServer(tmpRoot, prefix + id, `bin-${id}`, [id])));
		}
		const results = await Promise.allSettled(ids.slice(0, 5).map(id => addUserAcpServer(tmpRoot, "same", id, [])));
		expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
		const loaded = await loadAcpConfig({ agentDir: tmpRoot });
		expect(loaded.warnings).toEqual([]);
		expect(loaded.servers.size).toBe(25);
		for (const id of ids) {
			for (const prefix of ["a", "b"]) {
				expect(loaded.servers.get(prefix + id)).toEqual({ command: `bin-${id}`, args: [id], enabled: true });
			}
		}
		expect(await fs.readdir(tmpRoot)).toEqual(["acp.yml"]);
	});
});
