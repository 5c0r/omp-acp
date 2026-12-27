export const PROTOCOL_VERSION = 1;

export class AcpRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
	}
}

export interface ClientInfo {
	name: string;
	version: string;
	title?: string;
}

export interface ClientCapabilities {
	fs?: {
		readTextFile?: boolean;
		writeTextFile?: boolean;
	};
	terminal?: boolean;
	session?: {
		compaction?: Record<string, unknown>;
	};
}

export interface InitializeRequest {
	protocolVersion: number;
	clientInfo: ClientInfo;
	clientCapabilities: ClientCapabilities;
}

export interface AuthMethod {
	id: string;
	name: string;
	description?: string;
}

export interface PromptCapabilities {
	image?: boolean;
	audio?: boolean;
	embeddedContext?: boolean;
}

export interface McpCapabilities {
	http?: boolean;
	sse?: boolean;
}

export interface SessionCapabilities {
	close?: Record<string, unknown>;
	resume?: Record<string, unknown>;
	fork?: Record<string, unknown>;
}

export interface AgentCapabilities {
	loadSession?: boolean;
	promptCapabilities?: PromptCapabilities;
	mcpCapabilities?: McpCapabilities;
	sessionCapabilities?: SessionCapabilities;
}

export interface InitializeResponse {
	protocolVersion: number;
	agentInfo?: {
		name?: string;
		title?: string;
		version?: string;
	};
	agentCapabilities?: AgentCapabilities;
	authMethods?: AuthMethod[];
}

export interface McpEnvVar {
	name: string;
	value: string;
}

export interface McpHttpHeader {
	name: string;
	value: string;
}

export type McpServerSpec =
	| {
		name: string;
		command: string;
		args?: string[];
		env?: McpEnvVar[];
	}
	| {
		type: "http";
		name: string;
		url: string;
		headers?: McpHttpHeader[];
	};

export interface SessionConfigSelectOption {
	value: string;
	name?: string;
	description?: string;
}

export interface SessionConfigSelectGroup {
	group?: string;
	name?: string;
	options: SessionConfigSelectOption[];
}

export type SessionConfigOption =
	| {
		id: string;
		name?: string;
		description?: string;
		category?: string;
		type: "select";
		currentValue?: string;
		options: Array<SessionConfigSelectOption | SessionConfigSelectGroup>;
	}
	| {
		id: string;
		name?: string;
		description?: string;
		category?: string;
		type: "boolean";
		currentValue?: boolean;
	}
	| {
		id: string;
		name?: string;
		description?: string;
		category?: string;
		type: string;
		currentValue?: unknown;
		options?: unknown;
	};

export interface SessionModelInfo {
	modelId: string;
	name?: string;
	description?: string;
}

export interface SessionModelState {
	currentModelId?: string;
	availableModels?: SessionModelInfo[];
}

export interface SessionModeInfo {
	id: string;
	name?: string;
	description?: string;
}

export interface SessionModeState {
	currentModeId?: string;
	availableModes?: SessionModeInfo[];
}

export interface NewSessionRequest {
	cwd: string;
	mcpServers: McpServerSpec[];
	_meta?: Record<string, unknown>;
}

export interface NewSessionResponse {
	sessionId: string;
	modes?: SessionModeState;
	models?: SessionModelState;
	configOptions?: SessionConfigOption[];
	/** Some servers send the initial slash-command list here rather than in a notification. */
	availableCommands?: { name: string }[] | null;
}

export interface LoadSessionRequest {
	sessionId: string;
	cwd: string;
	mcpServers: McpServerSpec[];
	_meta?: Record<string, unknown>;
}

export interface LoadSessionResponse {
	modes?: SessionModeState;
	models?: SessionModelState;
	configOptions?: SessionConfigOption[];
}

export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource_link"; uri: string; name?: string; mimeType?: string };

export interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
	input_tokens?: number;
	output_tokens?: number;
	cached_read_tokens?: number;
	cached_write_tokens?: number;
	thought_tokens?: number;
	total_tokens?: number;
	size?: number;
	used?: number;
}

export interface PromptResponse {
	stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
	usage?: AcpUsage;
	_meta?: Record<string, unknown>;
}

export interface SessionUpdateChunk {
	sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
	messageId?: string;
	content?: ContentBlock | { type?: string; text?: string; data?: string; mimeType?: string };
}

export interface SessionUpdateToolCall {
	sessionUpdate: "tool_call" | "tool_call_update";
	toolCallId?: string;
	title?: string;
	name?: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
	rawOutput?: unknown;
	_meta?: Record<string, unknown>;
}

export interface SessionUpdateUsage {
	sessionUpdate: "usage_update";
	size?: number;
	used?: number;
	usage?: AcpUsage;
	cost?: { amount?: number; currency?: string };
}

export interface SessionUpdateConfigOptions {
	sessionUpdate: "config_option_update";
	configOptions?: SessionConfigOption[];
}

export interface SessionUpdateMode {
	sessionUpdate: "current_mode_update";
	currentModeId?: string;
}

export type SessionUpdate =
	| SessionUpdateChunk
	| SessionUpdateToolCall
	| SessionUpdateUsage
	| SessionUpdateConfigOptions
	| SessionUpdateMode
	| { sessionUpdate: string;[key: string]: unknown };

export interface SessionNotification {
	sessionId: string;
	update: SessionUpdate;
}

export interface PermissionOption {
	optionId: string;
	name: string;
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface PermissionToolCall {
	toolCallId?: string;
	title?: string;
	name?: string;
	kind?: string;
	rawInput?: unknown;
	_meta?: Record<string, unknown>;
}

export interface RequestPermissionRequest {
	sessionId: string;
	toolCall?: PermissionToolCall;
	options: PermissionOption[];
}

export interface RequestPermissionResponse {
	outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}
