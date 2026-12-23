import * as os from "node:os";
import * as path from "node:path";
import type { AcpServerConfig } from "../types";
import { isPlainRecord } from "./schema";

export interface LaunchSpecOptions {
	agentDir: string;
	mcpPort?: number;
	mcpUrl?: string;
	baseEnv?: Record<string, string | undefined>;
	homeDir?: string;
}

export interface ResolvedLaunchSpec {
	command: string;
	args: string[];
	env: Record<string, string>;
	stateDir: string;
}

export function getServerStateDir(agentDir: string, serverId: string): string {
	return path.join(agentDir, "cache", "omp-acp", serverId);
}

export function expandLeadingTilde(value: string, homeDir = os.homedir()): string {
	if (value === "~") return homeDir;
	if (value.startsWith("~/")) return path.join(homeDir, value.slice(2));
	return value;
}

export function expandEnvReferences(value: string, baseEnv: Record<string, string | undefined>): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => baseEnv[name] ?? "");
}

function replacePlaceholders(
	value: string,
	stateDir: string,
	mcpPort: number | undefined,
	mcpUrl: string | undefined,
	contextLabel: string,
): string {
	let result = value.replaceAll("{stateDir}", stateDir);
	if (result.includes("{mcpPort}")) {
		if (mcpPort === undefined) {
			throw new Error(`${contextLabel} references {mcpPort}, but no TCP MCP bridge port is bound`);
		}
		result = result.replaceAll("{mcpPort}", String(mcpPort));
	}
	if (result.includes("{mcpUrl}")) {
		if (mcpUrl === undefined) {
			throw new Error(`${contextLabel} references {mcpUrl}, but no HTTP MCP bridge URL is bound`);
		}
		result = result.replaceAll("{mcpUrl}", mcpUrl);
	}
	return result;
}

export function resolveLaunchSpec(
	serverId: string,
	config: AcpServerConfig,
	options: LaunchSpecOptions,
): ResolvedLaunchSpec {
	const homeDir = options.homeDir ?? os.homedir();
	const baseEnv = options.baseEnv ?? process.env;
	const stateDir = getServerStateDir(options.agentDir, serverId);

	const command = expandLeadingTilde(
		replacePlaceholders(config.command, stateDir, options.mcpPort, options.mcpUrl, `servers.${serverId}.command`),
		homeDir,
	);

	const args = (config.args ?? []).map((arg, index) =>
		expandLeadingTilde(
			replacePlaceholders(arg, stateDir, options.mcpPort, options.mcpUrl, `servers.${serverId}.args[${index}]`),
			homeDir,
		),
	);

	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		if (typeof v === "string") {
			env[k] = v;
		}
	}

	if (config.env) {
		for (const [k, rawValue] of Object.entries(config.env)) {
			const withEnv = expandEnvReferences(rawValue, baseEnv);
			const withPlaceholders = replacePlaceholders(
				withEnv,
				stateDir,
				options.mcpPort,
				options.mcpUrl,
				`servers.${serverId}.env.${k}`,
			);
			env[k] = expandLeadingTilde(withPlaceholders, homeDir);
		}
	}

	return { command, args, env, stateDir };
}

export function resolveSessionMeta(
	sessionMeta: Record<string, unknown> | undefined,
	systemPrompt: string,
): { meta: Record<string, unknown> | undefined; consumedSystemPrompt: boolean } {
	if (!sessionMeta) {
		return { meta: undefined, consumedSystemPrompt: false };
	}

	let consumedSystemPrompt = false;

	function walk(node: unknown): unknown {
		if (typeof node === "string") {
			if (node.includes("{systemPrompt}")) {
				consumedSystemPrompt = true;
				return node.replaceAll("{systemPrompt}", () => systemPrompt);
			}
			return node;
		}
		if (Array.isArray(node)) {
			return node.map(item => walk(item));
		}
		if (isPlainRecord(node)) {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node)) {
				out[k] = walk(v);
			}
			return out;
		}
		return node;
	}

	const resolved = walk(sessionMeta) as Record<string, unknown>;
	return { meta: resolved, consumedSystemPrompt };
}
export function resolveForkMeta(template: Record<string, unknown>, messageId: string): Record<string, unknown> {
	function walk(node: unknown): unknown {
		if (typeof node === "string") {
			return node.includes("{messageId}") ? node.replaceAll("{messageId}", () => messageId) : node;
		}
		if (Array.isArray(node)) {
			return node.map(item => walk(item));
		}
		if (isPlainRecord(node)) {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node)) {
				out[k] = walk(v);
			}
			return out;
		}
		return node;
	}

	return walk(template) as Record<string, unknown>;
}
