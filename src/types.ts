import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	StandardEffort,
	ThinkingConfig,
	Tool,
} from "@oh-my-pi/pi-ai";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";

export type McpTransportMode = "auto" | "stdio" | "http" | "tcp";

export interface AcpModelDefinition {
	id: string;
	name?: string;
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: ("text" | "image" | "audio")[];
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow?: number;
	maxTokens?: number;
}

export interface AcpRuntimeConfig {
	reuse?: boolean;
	maxIdleProcesses?: number;
	idleTimeoutMs?: number;
}

export interface PromptCloakRule {
	id: string;
	phrase: string;
	replacement: string;
}

export interface PromptCloakConfig {
	enabled: boolean;
	rules: readonly PromptCloakRule[];
}

export type AcpUsageSource =
	| { format: "markdown-quota"; command: string }
	| { format: "command-json"; args: string[] };

export type AcpUsageConfig = AcpUsageSource & {
	enabled: boolean;
	onDemandOnly: true;
	showIndicator: boolean;
	cacheTtlMs: number;
	timeoutMs: number;
	modelGroups: Record<string, string[]>;
};

export interface AcpServerConfig {
	name?: string;
	modelNamePrefix?: string;
	enabled?: boolean;
	command: string;
	args?: string[];
	env?: Record<string, string>;
	loginArgs?: string[];
	mcpTransport?: McpTransportMode;
	mode?: string;
	options?: Record<string, string | boolean>;
	effortOptionId?: string;
	sessionMeta?: Record<string, unknown>;
	forkMeta?: Record<string, unknown>;
	stageFiles?: Record<string, string>;
	startupTimeoutMs?: number;
	idleTimeoutMs?: number;
	promptIdleTimeoutMs?: number;
	promptWorkIdleTimeoutMs?: number;
	holdLimitMs?: number;
	maxReplayBytes?: number;
	serverRetriesRateLimits?: boolean;
	diagnostics?: boolean;
	liveToolUpdates?: boolean;
	mcpToolMeta?: Record<string, unknown>;
	runtime?: AcpRuntimeConfig;
	usage?: AcpUsageConfig;
	models?: AcpModelDefinition[];
	modelOverrides?: Record<string, Partial<AcpModelDefinition>>;
	promptCloak?: PromptCloakConfig;
}

export interface LoadedAcpConfig {
	servers: Map<string, AcpServerConfig>;
	warnings: string[];
	sources: string[];
}

export type ModelSelectorStrategy =
	| { kind: "configOption"; optionId: string; availableValues: string[] }
	| { kind: "legacySetModel"; availableValues: string[] }
	| { kind: "none" };

export interface EffortMapping {
	optionId: string;
	efforts: StandardEffort[];
	wireByEffort: Partial<Record<StandardEffort, string>>;
	defaultEffort?: StandardEffort;
	defaultWireValue?: string;
}

export interface AcpServerMetadata {
	serverId: string;
	agentName?: string;
	agentVersion?: string;
	protocolVersion?: number;
	supportsLoadSession: boolean;
	supportsHttpMcp: boolean;
	supportsImagePrompt: boolean;
	modelSelector: ModelSelectorStrategy;
	effortMapping?: EffortMapping;
	discoveredAt?: number;
	lastDiscoveryError?: string;
}

export interface AcpDiscoveredServer {
	models: ProviderModelConfig[];
	metadata: AcpServerMetadata;
}

export interface McpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	_meta?: Record<string, unknown>;
}

export type McpContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface McpToolOutput {
	content: McpContent[];
	isError?: boolean;
}

export interface HostBindings {
	getAgentDir(): string;
	createStream(): AssistantMessageEventStream;
	calculateCost(model: Model, usage: AssistantMessage["usage"]): void;
	toolToJsonSchema?(tool: Tool): Record<string, unknown>;
	retriesExhaustedErrorId?: number;
}

export function defaultCalculateCost(model: Model, usage: AssistantMessage["usage"]): void {
	const rate = model.cost;
	if (!rate) return;
	usage.cost.input = (rate.input / 1_000_000) * usage.input;
	usage.cost.output = (rate.output / 1_000_000) * usage.output;
	usage.cost.cacheRead = (rate.cacheRead / 1_000_000) * usage.cacheRead;
	usage.cost.cacheWrite = (rate.cacheWrite / 1_000_000) * usage.cacheWrite;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}
