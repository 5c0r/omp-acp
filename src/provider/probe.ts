import { resolveLaunchSpec, type ResolvedLaunchSpec } from "../config/interpolate";
import { resolveEffectiveTransportMode, usesMcpUrlPlaceholder } from "../config/schema";
import { stageServerFiles } from "../config/stage";
import type { McpToolBridge } from "../mcp/bridge";
import type { AcpServerConfig } from "../types";

/** Resolve launch-bound transports against an empty bridge, never the active chat's tools. */
export async function prepareProbeLaunch(
	serverId: string,
	config: AcpServerConfig,
	agentDir: string,
	bridge: McpToolBridge,
	signal: AbortSignal,
): Promise<ResolvedLaunchSpec> {
	signal.throwIfAborted();
	if (resolveEffectiveTransportMode(config) === "tcp") {
		await bridge.startTcp();
		signal.throwIfAborted();
	}
	if (usesMcpUrlPlaceholder(config)) {
		await bridge.startHttp();
		signal.throwIfAborted();
	}
	const launch = resolveLaunchSpec(serverId, config, { agentDir, mcpPort: bridge.tcpPort, mcpUrl: bridge.httpUrl });
	await stageServerFiles(launch.stateDir, config.stageFiles);
	signal.throwIfAborted();
	return launch;
}
