import * as fs from "node:fs/promises";
import { getUserAcpConfigPath } from "./load";
import { isPlainRecord, parseServerConfigPartial, validateServerId } from "./schema";

function parseYaml(text: string): unknown {
	try {
		return Bun.YAML.parse(text);
	} catch {
		// Parser errors can include credentials from the offending line.
		throw new Error("Cannot safely edit acp.yml. Check its YAML syntax.");
	}
}

function quote(value: unknown): string {
	return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, ch =>
		`\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/** Insert only the new entry. Re-serializing the whole file would lose user comments and quoting. */
function insertServer(text: string, id: string, entry: { command: string; args: string[] }): string {
	const root = parseYaml(text) ?? {};
	const unsupported = "Cannot safely edit this YAML layout. Add the entry to the servers mapping manually.";
	if (!isPlainRecord(root) || (root.servers != null && !isPlainRecord(root.servers))) {
		throw new Error("Expected a YAML document with a servers mapping.");
	}
	const servers = root.servers ?? {};
	if (Object.hasOwn(servers, id)) throw new Error(`Server "${id}" already exists in acp.yml.`);

	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const headers = [...text.matchAll(/^\uFEFF?(?:servers|"servers"|'servers')[ \t]*:[ \t]*(.*)$/gm)];
	if (headers.length > 1) throw new Error(unsupported);
	const header = headers[0];
	let candidate: string;
	if (header?.[1].startsWith("{")) {
		// Prepending avoids scanning nested flow mappings, quoted braces and inline comments.
		const start = header.index + header[0].indexOf("{") + 1;
		const comma = Object.keys(servers).length ? ", " : "";
		candidate = text.slice(0, start) + `${id}: ${quote(entry)}${comma}` + text.slice(start);
	} else {
		if (!header && Object.hasOwn(root, "servers")) throw new Error(unsupported);
		if (header && header[1] && !header[1].startsWith("#")) throw new Error(unsupported);
		const lines = text.split(eol);
		let after: number;
		let indent: string | undefined;
		if (header) {
			after = lines.indexOf(header[0]) + 1;
			for (let i = after; i < lines.length; i++) {
				const line = lines[i];
				if (/^\s*(?:#|$)/.test(line)) continue;
				if (!line.startsWith(" ")) break;
				indent ??= line.slice(0, line.length - line.trimStart().length);
				after = i + 1;
			}
		} else {
			if (text.trim() === "{}") lines.length = 0;
			if (lines.at(-1) === "") lines.pop();
			lines.push("servers:");
			after = lines.length;
		}
		indent ??= "  ";
		lines.splice(after, 0,
			`${indent}${id}:`,
			`${indent}${indent}command: ${quote(entry.command)}`,
			`${indent}${indent}args: ${quote(entry.args)}`,
		);
		candidate = lines.join(eol);
		if (!candidate.endsWith("\n")) candidate += eol;
	}
	// Bun's parser is authoritative, including for aliases and multiline scalar boundaries.
	const expected = { ...root, servers: { ...servers, [id]: entry } };
	if (!Bun.deepEquals(parseYaml(candidate), expected)) throw new Error(unsupported);
	return candidate;
}

async function snapshot(file: string): Promise<string | undefined> {
	try {
		const stat = await fs.lstat(file);
		if (stat.isSymbolicLink()) throw new Error("Refusing to replace a symlinked acp.yml.");
		if (!stat.isFile()) throw new Error("acp.yml is not a regular file.");
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

async function lock(file: string) {
	const deadline = Date.now() + 2_500;
	while (true) {
		try {
			return await fs.open(file, "wx", 0o600);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			if (Date.now() >= deadline) throw new Error(`Config is busy. Check ${file} and retry.`);
			await Bun.sleep(20);
		}
	}
}

export async function addUserAcpServer(agentDir: string, id: string, command: string, args: string[]): Promise<void> {
	const invalid = validateServerId(id);
	if (invalid) throw new Error(`Invalid provider ID: ${invalid}`);
	const parsed = parseServerConfigPartial({ command, args });
	if (!parsed.ok) throw new Error(parsed.error);
	const entry = { command: parsed.value.command!, args: parsed.value.args! };
	const file = getUserAcpConfigPath(agentDir);
	const pending = `${file}.lock`;
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	// The exclusive lock doubles as the replacement file. Renaming publishes and unlocks atomically.
	const handle = await lock(pending);
	try {
		const before = await snapshot(file);
		await handle.writeFile(insertServer(before ?? "", id, entry));
		if (await snapshot(file) !== before) throw new Error("acp.yml changed while saving. Retry /acp add.");
		await fs.rename(pending, file);
	} catch (error) {
		await fs.unlink(pending);
		throw error;
	} finally {
		await handle.close();
	}
}
