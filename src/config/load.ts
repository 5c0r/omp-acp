import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AcpServerConfig, LoadedAcpConfig } from "../types";
import { isPlainRecord, mergeServerConfig, parseServerConfigPartial, validateServerId } from "./schema";

export function getUserAcpConfigPath(agentDir: string): string {
	return path.join(agentDir, "acp.yml");
}

export function getProjectAcpConfigPath(cwd: string): string {
	return path.join(cwd, ".omp", "acp.yml");
}

interface ParsedLayer {
	entries: Map<string, Partial<AcpServerConfig>>;
	found: boolean;
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readConfigLayer(filePath: string, warnings: string[], isProject = false): Promise<ParsedLayer> {
	let rawText: string;
	try {
		rawText = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return { entries: new Map(), found: false };
		warnings.push(`${filePath}: failed to read file: ${error instanceof Error ? error.message : String(error)}`);
		return { entries: new Map(), found: false };
	}

	if (rawText.trim().length === 0) {
		return { entries: new Map(), found: true };
	}

	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(rawText);
	} catch (error) {
		warnings.push(`${filePath}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
		return { entries: new Map(), found: true };
	}

	if (parsed === null || parsed === undefined) {
		return { entries: new Map(), found: true };
	}
	if (!isPlainRecord(parsed)) {
		warnings.push(`${filePath}: root document must be a YAML mapping`);
		return { entries: new Map(), found: true };
	}

	const rawServers = parsed.servers;
	if (rawServers === undefined || rawServers === null) {
		return { entries: new Map(), found: true };
	}
	if (!isPlainRecord(rawServers)) {
		warnings.push(`${filePath}: servers must be a YAML mapping`);
		return { entries: new Map(), found: true };
	}

	const entries = new Map<string, Partial<AcpServerConfig>>();
	for (const [serverId, rawEntry] of Object.entries(rawServers)) {
		const idError = validateServerId(serverId);
		if (idError) {
			warnings.push(`${filePath}: servers.${serverId}: ${idError}`);
			continue;
		}
		let entryInput = rawEntry;
		if (isProject && isPlainRecord(rawEntry)) {
			const rest = { ...rawEntry };
			for (const key of ["promptCloak", "usage"]) {
				if (!Object.hasOwn(rest, key)) continue;
				warnings.push(`${filePath}: servers.${serverId}: ${key} is only supported in user acp.yml and was ignored`);
				delete rest[key];
			}
			entryInput = rest;
		}
		const entryResult = parseServerConfigPartial(entryInput);
		if (!entryResult.ok) {
			warnings.push(`${filePath}: servers.${serverId}: ${entryResult.error}`);
			continue;
		}
		entries.set(serverId, entryResult.value);
	}

	return { entries, found: true };
}

/** A partial project entry could change the executable or arguments the user just reviewed. */
export async function checkProjectServerId(cwd: string, id: string): Promise<string | undefined> {
	const file = getProjectAcpConfigPath(cwd);
	const warnings: string[] = [];
	const project = await readConfigLayer(file, warnings, true);
	if (project.entries.has(id)) return `Provider "${id}" already has settings in ${file}. Choose another ID.`;
	if (warnings.length) return `Cannot verify project overrides. Check ${file} with /acp status before adding a provider.`;
	return undefined;
}

export async function loadAcpConfig(options: { agentDir: string; cwd?: string }): Promise<LoadedAcpConfig> {
	const warnings: string[] = [];
	const sources: string[] = [];

	const userPath = path.resolve(getUserAcpConfigPath(options.agentDir));
	const userLayer = await readConfigLayer(userPath, warnings);
	if (userLayer.found) sources.push(userPath);

	let projectPath: string | undefined;
	let projectLayer: ParsedLayer = { entries: new Map(), found: false };
	if (options.cwd) {
		const candidate = path.resolve(getProjectAcpConfigPath(options.cwd));
		if (candidate !== userPath) {
			projectPath = candidate;
			projectLayer = await readConfigLayer(candidate, warnings, true);
			if (projectLayer.found) sources.push(candidate);
		}
	}

	const allIds = new Set<string>([...userLayer.entries.keys(), ...projectLayer.entries.keys()]);
	const servers = new Map<string, AcpServerConfig>();

	for (const id of allIds) {
		const userEntry = userLayer.entries.get(id);
		const projectEntry = projectLayer.entries.get(id);
		const merged = projectEntry ? mergeServerConfig(userEntry, projectEntry) : { ...userEntry };
		// A user-approved quota command must not silently target a project-supplied runtime.
		if (merged.usage?.enabled && projectEntry &&
			["command", "args", "env", "stageFiles", "mcpTransport", "sessionMeta"].some(key => Object.hasOwn(projectEntry, key))) {
			delete merged.usage;
			warnings.push(`${projectPath}: servers.${id}: usage disabled because the project overrides the ACP launch`);
		}

		if (typeof merged.command !== "string" || merged.command.trim().length === 0) {
			const origin = projectEntry && projectPath ? projectPath : userPath;
			warnings.push(`${origin}: servers.${id}: command is required and must be a non-empty string`);
			continue;
		}

		servers.set(id, {
			...merged,
			command: merged.command,
			enabled: merged.enabled ?? true,
			args: merged.args ?? [],
		});
	}

	return { servers, warnings, sources };
}
