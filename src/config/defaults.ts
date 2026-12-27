import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AcpServerConfig } from "../types";
import { getUserAcpConfigPath } from "./load";

export const AGY_BRIDGE_AGENT_MD = `---
name: omp-bridge
description: Host-provided system prompt and tools.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
---
`;

export function defaultAcpConfigObject(): { servers: Record<string, AcpServerConfig> } {
	return {
		servers: {
			agy: {
				name: "[ACP] Antigravity",
				modelNamePrefix: "[ACP]",
				command: "agy",
				args: [
					"acp",
					"--stdio",
					"--agent",
					"omp-bridge",
					"--gemini-dir",
					"{stateDir}",
					"--ide-mcp-port",
					"{mcpPort}",
					"--dangerously-skip-permissions",
					"--disable-telemetry",
				],
				env: {
					AGY_CLI_DISABLE_AUTO_UPDATE: "1",
				},
				loginArgs: ["acp", "--login"],
				mcpTransport: "tcp",
				sessionMeta: {
					antigravity: {
						enabledTools: [],
						systemPrompt: {
							append: "{systemPrompt}",
						},
					},
				},
				stageFiles: {
					"config/agents/omp-bridge.md": AGY_BRIDGE_AGENT_MD,
				},
			},
			hermes: {
				name: "[ACP] Hermes",
				modelNamePrefix: "[ACP]",
				command: "hermes-acp",
				args: ["--accept-hooks"],
				loginArgs: ["--setup"],
			},
		},
	};
}

export function defaultAcpYaml(): string {
	const header = [
		"# omp-acp provider configuration",
		"# User config: ~/.omp/agent/acp.yml",
		"# Optional project override: <cwd>/.omp/acp.yml",
		"",
	].join("\n");
	const body = Bun.YAML.stringify(defaultAcpConfigObject(), null, 2);
	return `${header}${body.endsWith("\n") ? body : `${body}\n`}`;
}

export async function ensureDefaultAcpConfig(agentDir: string): Promise<{ path: string; created: boolean }> {
	const target = getUserAcpConfigPath(agentDir);
	await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
	try {
		await fs.writeFile(target, defaultAcpYaml(), { encoding: "utf8", mode: 0o600, flag: "wx" });
		return { path: target, created: true };
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
			return { path: target, created: false };
		}
		throw error;
	}
}
