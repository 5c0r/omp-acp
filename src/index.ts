import { createAssistantMessageEventStream, normalizeSchemaForMCP, toolWireSchema } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { isPlainRecord } from "./config/schema";
import { AcpProviderManager } from "./manager";
import { defaultCalculateCost, type HostBindings } from "./types";

function createHostBindings(): HostBindings {
	return {
		getAgentDir,
		createStream: createAssistantMessageEventStream,
		calculateCost: defaultCalculateCost,
		toolToJsonSchema: tool => {
			const normalized = normalizeSchemaForMCP(toolWireSchema(tool));
			return isPlainRecord(normalized) ? normalized : { type: "object", properties: {} };
		},
		retriesExhaustedErrorId: AIError.create(AIError.Flag.RetriesExhausted),
	};
}

export default async function acpExtension(pi: ExtensionAPI): Promise<void> {
	const manager = new AcpProviderManager(createHostBindings());
	await manager.initialize(pi);
}
