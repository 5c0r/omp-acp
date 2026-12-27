import type { StandardEffort, ThinkingConfig } from "@oh-my-pi/pi-ai";
import { normalizePhrase } from "../session/prompt-cloak";
import type {
	AcpModelDefinition,
	AcpRuntimeConfig,
	AcpServerConfig,
	AcpUsageConfig,
	AcpUsageSource,
	McpTransportMode,
	PromptCloakConfig,
	PromptCloakRule,
} from "../types";

export const SERVER_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export const RESERVED_PROVIDER_IDS: Readonly<Record<string, true>> = {
	anthropic: true,
	openai: true,
	"openai-codex": true,
	google: true,
	"google-vertex": true,
	"amazon-bedrock": true,
	openrouter: true,
	ollama: true,
	"lm-studio": true,
	"llama.cpp": true,
	cursor: true,
	"antigravity-cli": true,
	"github-copilot": true,
	apple: true,
};

const VALID_TRANSPORTS: Readonly<Record<McpTransportMode, true>> = {
	auto: true,
	stdio: true,
	http: true,
	tcp: true,
};
const VALID_INPUTS: Readonly<Record<"text" | "image" | "audio", true>> = {
	text: true,
	image: true,
	audio: true,
};
const VALID_EFFORTS: Readonly<Record<StandardEffort, true>> = {
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};
const VALID_THINKING_MODES: Readonly<Record<ThinkingConfig["mode"], true>> = {
	effort: true,
	budget: true,
	"google-level": true,
	"anthropic-adaptive": true,
	"anthropic-budget-effort": true,
};
const VALID_RUNTIME_KEYS: Readonly<Record<keyof AcpRuntimeConfig, true>> = {
	reuse: true,
	maxIdleProcesses: true,
	idleTimeoutMs: true,
};
const PROMPT_CLOAK_RULE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;
const VALID_PROMPT_CLOAK_KEYS: Readonly<Record<keyof PromptCloakConfig, true>> = {
	enabled: true,
	rules: true,
};
const VALID_PROMPT_CLOAK_RULE_KEYS: Readonly<Record<keyof PromptCloakRule, true>> = {
	id: true,
	phrase: true,
	replacement: true,
};

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function validateServerId(id: string): string | null {
	if (id === "__proto__" || id === "constructor" || id === "prototype") {
		return "disallowed prototype key";
	}
	if (!SERVER_ID_PATTERN.test(id)) {
		return "must match /^[a-z][a-z0-9-]{0,47}$/";
	}
	if (Object.hasOwn(RESERVED_PROVIDER_IDS, id)) {
		return `conflicts with reserved core provider "${id}"`;
	}
	return null;
}

function parsePositiveNumber(value: unknown, field: string): { ok: true; value: number } | { ok: false; error: string } {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return { ok: false, error: `${field} must be a positive finite number` };
	}
	return { ok: true, value };
}
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_IDLE_PROCESSES = 64;

function parseBoundedInt(
	value: unknown,
	field: string,
	max: number,
): { ok: true; value: number } | { ok: false; error: string } {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
		return { ok: false, error: `${field} must be an integer between 1 and ${max}` };
	}
	return { ok: true, value };
}

function parseTimeoutMs(value: unknown, field: string): { ok: true; value: number } | { ok: false; error: string } {
	return parseBoundedInt(value, field, MAX_TIMEOUT_MS);
}

function parseUsageConfig(raw: unknown): { ok: true; value: AcpUsageConfig } | { ok: false; error: string } {
	if (!isPlainRecord(raw) || typeof raw.enabled !== "boolean") {
		return { ok: false, error: "usage.enabled must be a boolean" };
	}
	const keys = ["enabled", "command", "args", "format", "onDemandOnly", "showIndicator", "cacheTtlMs", "timeoutMs", "modelGroups"];
	if (Object.keys(raw).some(key => !keys.includes(key))) return { ok: false, error: "unsupported usage setting" };
	let source: AcpUsageSource;
	if (raw.format === "command-json") {
		const parsed = parseStringArray(raw.args, "usage.args");
		if (!parsed.ok || !parsed.value.length || parsed.value.some(arg => !arg.trim() || arg.includes("\0"))) {
			return { ok: false, error: "command-json requires usage.args as a non-empty list of arguments" };
		}
		if (raw.command !== undefined) return { ok: false, error: "command-json cannot set usage.command" };
		source = { format: "command-json", args: parsed.value };
	} else {
		if (raw.format !== undefined && raw.format !== "markdown-quota") {
			return { ok: false, error: "usage.format must be markdown-quota or command-json" };
		}
		if (raw.args !== undefined) return { ok: false, error: "usage.args requires command-json" };
		const command = raw.command === undefined ? "/usage" : raw.command;
		if (typeof command !== "string" || !/^\/[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(command)) {
			return { ok: false, error: "usage.command must be a bare slash command" };
		}
		source = { format: "markdown-quota", command };
	}
	if (raw.onDemandOnly !== undefined && raw.onDemandOnly !== true) {
		return { ok: false, error: "usage.onDemandOnly must be true" };
	}
	if (raw.showIndicator !== undefined && typeof raw.showIndicator !== "boolean") {
		return { ok: false, error: "usage.showIndicator must be a boolean" };
	}
	const timeout = parseTimeoutMs(raw.timeoutMs === undefined ? 10_000 : raw.timeoutMs, "usage.timeoutMs");
	if (!timeout.ok) return timeout;
	const ttl = parseTimeoutMs(raw.cacheTtlMs === undefined ? 300_000 : raw.cacheTtlMs, "usage.cacheTtlMs");
	if (!ttl.ok) return ttl;
	const modelGroups: Record<string, string[]> = Object.create(null);
	if (raw.modelGroups !== undefined) {
		if (!isPlainRecord(raw.modelGroups)) return { ok: false, error: "usage.modelGroups must be a mapping" };
		for (const [label, ids] of Object.entries(raw.modelGroups)) {
			const key = label.trim().toLowerCase();
			const parsed = parseStringArray(ids, "usage.modelGroups");
			if (!key || Object.hasOwn(modelGroups, key) || !parsed.ok || !parsed.value.length || parsed.value.some(id => !id.trim())) {
				return { ok: false, error: "usage.modelGroups must map distinct group labels to non-empty model ID lists" };
			}
			modelGroups[key] = [...new Set(parsed.value.map(id => id.trim()))];
		}
	}
	return {
		ok: true,
		value: {
			...source, enabled: raw.enabled, onDemandOnly: true,
			showIndicator: raw.showIndicator !== false,
			cacheTtlMs: ttl.value, timeoutMs: timeout.value, modelGroups,
		},
	};
}

function parseRuntimeConfig(
	raw: unknown,
	field: string,
): { ok: true; value: AcpRuntimeConfig } | { ok: false; error: string } {
	if (!isPlainRecord(raw)) return { ok: false, error: `${field} must be an object` };
	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(VALID_RUNTIME_KEYS, key)) {
			return { ok: false, error: `${field}.${key} is not a supported field` };
		}
	}
	const out: AcpRuntimeConfig = {};
	if (raw.reuse !== undefined) {
		if (typeof raw.reuse !== "boolean") {
			return { ok: false, error: `${field}.reuse must be a boolean` };
		}
		out.reuse = raw.reuse;
	}
	if (raw.maxIdleProcesses !== undefined) {
		const parsed = parseBoundedInt(raw.maxIdleProcesses, `${field}.maxIdleProcesses`, MAX_IDLE_PROCESSES);
		if (!parsed.ok) return parsed;
		out.maxIdleProcesses = parsed.value;
	}
	if (raw.idleTimeoutMs !== undefined) {
		const parsed = parseTimeoutMs(raw.idleTimeoutMs, `${field}.idleTimeoutMs`);
		if (!parsed.ok) return parsed;
		out.idleTimeoutMs = parsed.value;
	}
	return { ok: true, value: out };
}

function parsePromptCloakConfig(
	raw: unknown,
	field: string,
): { ok: true; value: PromptCloakConfig } | { ok: false; error: string } {
	if (!isPlainRecord(raw)) return { ok: false, error: `${field} must be an object` };
	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(VALID_PROMPT_CLOAK_KEYS, key)) {
			return { ok: false, error: `${field} contains an unsupported field` };
		}
	}
	if (typeof raw.enabled !== "boolean") {
		return { ok: false, error: `${field}.enabled must be a boolean` };
	}
	if (!Array.isArray(raw.rules)) {
		return { ok: false, error: `${field}.rules must be an array` };
	}
	const seenIds = new Set<string>();
	const seenPhrases = new Set<string>();
	const rules: PromptCloakRule[] = [];
	for (let i = 0; i < raw.rules.length; i++) {
		const ruleField = `${field}.rules[${i}]`;
		const rawRule = raw.rules[i];
		if (!isPlainRecord(rawRule)) {
			return { ok: false, error: `${ruleField} must be an object` };
		}
		for (const key of Object.keys(rawRule)) {
			if (!Object.hasOwn(VALID_PROMPT_CLOAK_RULE_KEYS, key)) {
				return { ok: false, error: `${ruleField} contains an unsupported field` };
			}
		}
		if (typeof rawRule.id !== "string" || !PROMPT_CLOAK_RULE_ID_PATTERN.test(rawRule.id)) {
			return { ok: false, error: `${ruleField}.id must match /^[a-z][a-z0-9_-]{0,47}$/` };
		}
		if (seenIds.has(rawRule.id)) {
			return { ok: false, error: `${ruleField}.id duplicates an earlier rule` };
		}
		if (typeof rawRule.phrase !== "string" || rawRule.phrase.trim().length === 0) {
			return { ok: false, error: `${ruleField}.phrase must be a non-empty string` };
		}
		const normalizedPhrase = normalizePhrase(rawRule.phrase);
		if (seenPhrases.has(normalizedPhrase)) {
			return { ok: false, error: `${ruleField}.phrase duplicates an earlier rule` };
		}
		if (typeof rawRule.replacement !== "string" || rawRule.replacement.trim().length === 0) {
			return { ok: false, error: `${ruleField}.replacement must be a non-empty string` };
		}
		seenIds.add(rawRule.id);
		seenPhrases.add(normalizedPhrase);
		rules.push({ id: rawRule.id, phrase: rawRule.phrase, replacement: rawRule.replacement });
	}
	return { ok: true, value: { enabled: raw.enabled, rules } };
}

function parseNonNegativeNumber(
	value: unknown,
	field: string,
): { ok: true; value: number } | { ok: false; error: string } {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return { ok: false, error: `${field} must be a non-negative finite number` };
	}
	return { ok: true, value };
}

function parseStringArray(value: unknown, field: string): { ok: true; value: string[] } | { ok: false; error: string } {
	if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
		return { ok: false, error: `${field} must be an array of strings` };
	}
	return { ok: true, value: [...value] };
}

function parseStringRecord(
	value: unknown,
	field: string,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
	if (!isPlainRecord(value)) {
		return { ok: false, error: `${field} must be a mapping of strings` };
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v !== "string") {
			return { ok: false, error: `${field}.${k} must be a string` };
		}
		out[k] = v;
	}
	return { ok: true, value: out };
}

function parseThinkingConfig(
	raw: unknown,
	field: string,
): { ok: true; value: ThinkingConfig } | { ok: false; error: string } {
	if (!isPlainRecord(raw)) return { ok: false, error: `${field} must be an object` };
	if (typeof raw.mode !== "string" || !Object.hasOwn(VALID_THINKING_MODES, raw.mode)) {
		return { ok: false, error: `${field}.mode is invalid` };
	}
	if (!Array.isArray(raw.efforts) || raw.efforts.length === 0) {
		return { ok: false, error: `${field}.efforts must be a non-empty array` };
	}
	const efforts: StandardEffort[] = [];
	for (const e of raw.efforts) {
		if (typeof e !== "string" || !Object.hasOwn(VALID_EFFORTS, e)) {
			return { ok: false, error: `${field}.efforts contains invalid effort "${String(e)}"` };
		}
		efforts.push(e as StandardEffort);
	}
	const result: ThinkingConfig = {
		mode: raw.mode as ThinkingConfig["mode"],
		efforts,
	};
	if (raw.defaultLevel !== undefined) {
		if (typeof raw.defaultLevel !== "string" || !Object.hasOwn(VALID_EFFORTS, raw.defaultLevel)) {
			return { ok: false, error: `${field}.defaultLevel is invalid` };
		}
		result.defaultLevel = raw.defaultLevel as StandardEffort;
	}
	return { ok: true, value: result };
}

function parseModelPartial(
	raw: unknown,
	field: string,
	requireId: boolean,
): { ok: true; value: Partial<AcpModelDefinition> } | { ok: false; error: string } {
	if (!isPlainRecord(raw)) return { ok: false, error: `${field} must be an object` };
	const out: Partial<AcpModelDefinition> = {};
	if (raw.id !== undefined) {
		if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
			return { ok: false, error: `${field}.id must be a non-empty string` };
		}
		out.id = raw.id.trim();
	} else if (requireId) {
		return { ok: false, error: `${field}.id is required` };
	}
	if (raw.name !== undefined) {
		if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
			return { ok: false, error: `${field}.name must be a non-empty string` };
		}
		out.name = raw.name;
	}
	if (raw.reasoning !== undefined) {
		if (typeof raw.reasoning !== "boolean") return { ok: false, error: `${field}.reasoning must be a boolean` };
		out.reasoning = raw.reasoning;
	}
	if (raw.thinking !== undefined) {
		const parsed = parseThinkingConfig(raw.thinking, `${field}.thinking`);
		if (!parsed.ok) return parsed;
		out.thinking = parsed.value;
	}
	if (raw.input !== undefined) {
		if (!Array.isArray(raw.input) || !raw.input.every(item => typeof item === "string" && Object.hasOwn(VALID_INPUTS, item))) {
			return { ok: false, error: `${field}.input must be an array of "text" | "image" | "audio"` };
		}
		out.input = [...raw.input] as ("text" | "image" | "audio")[];
	}
	if (raw.cost !== undefined) {
		if (!isPlainRecord(raw.cost)) return { ok: false, error: `${field}.cost must be an object` };
		const input = parseNonNegativeNumber(raw.cost.input, `${field}.cost.input`);
		if (!input.ok) return input;
		const output = parseNonNegativeNumber(raw.cost.output, `${field}.cost.output`);
		if (!output.ok) return output;
		const cacheRead = parseNonNegativeNumber(raw.cost.cacheRead ?? 0, `${field}.cost.cacheRead`);
		if (!cacheRead.ok) return cacheRead;
		const cacheWrite = parseNonNegativeNumber(raw.cost.cacheWrite ?? 0, `${field}.cost.cacheWrite`);
		if (!cacheWrite.ok) return cacheWrite;
		out.cost = {
			input: input.value,
			output: output.value,
			cacheRead: cacheRead.value,
			cacheWrite: cacheWrite.value,
		};
	}
	if (raw.contextWindow !== undefined) {
		const parsed = parsePositiveNumber(raw.contextWindow, `${field}.contextWindow`);
		if (!parsed.ok) return parsed;
		out.contextWindow = parsed.value;
	}
	if (raw.maxTokens !== undefined) {
		const parsed = parsePositiveNumber(raw.maxTokens, `${field}.maxTokens`);
		if (!parsed.ok) return parsed;
		out.maxTokens = parsed.value;
	}
	return { ok: true, value: out };
}

function containsForkMessageIdPlaceholder(node: unknown): boolean {
	if (typeof node === "string") return node.includes("{messageId}");
	if (Array.isArray(node)) return node.some(item => containsForkMessageIdPlaceholder(item));
	if (isPlainRecord(node)) return Object.values(node).some(value => containsForkMessageIdPlaceholder(value));
	return false;
}
export function parseServerConfigPartial(
	raw: unknown,
): { ok: true; value: Partial<AcpServerConfig> } | { ok: false; error: string } {
	if (!isPlainRecord(raw)) return { ok: false, error: "server entry must be an object" };

	const out: Partial<AcpServerConfig> = {};

	if (raw.name !== undefined) {
		if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
			return { ok: false, error: "name must be a non-empty string" };
		}
		out.name = raw.name;
	}
	if (raw.modelNamePrefix !== undefined) {
		if (typeof raw.modelNamePrefix !== "string" || /[\p{Cc}\u2028\u2029]/u.test(raw.modelNamePrefix)) {
			return { ok: false, error: "modelNamePrefix must be a single-line string without control characters" };
		}
		out.modelNamePrefix = raw.modelNamePrefix.trim();
	}
	if (raw.enabled !== undefined) {
		if (typeof raw.enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
		out.enabled = raw.enabled;
	}
	if (raw.command !== undefined) {
		if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
			return { ok: false, error: "command must be a non-empty string" };
		}
		out.command = raw.command.trim();
	}
	if (raw.args !== undefined) {
		const parsed = parseStringArray(raw.args, "args");
		if (!parsed.ok) return parsed;
		out.args = parsed.value;
	}
	if (raw.env !== undefined) {
		const parsed = parseStringRecord(raw.env, "env");
		if (!parsed.ok) return parsed;
		out.env = parsed.value;
	}
	if (raw.loginArgs !== undefined) {
		const parsed = parseStringArray(raw.loginArgs, "loginArgs");
		if (!parsed.ok) return parsed;
		out.loginArgs = parsed.value;
	}
	if (raw.mcpTransport !== undefined) {
		if (typeof raw.mcpTransport !== "string" || !Object.hasOwn(VALID_TRANSPORTS, raw.mcpTransport)) {
			return { ok: false, error: 'mcpTransport must be one of "auto", "stdio", "http", "tcp"' };
		}
		out.mcpTransport = raw.mcpTransport as McpTransportMode;
	}
	if (raw.mode !== undefined) {
		if (typeof raw.mode !== "string" || raw.mode.trim().length === 0) {
			return { ok: false, error: "mode must be a non-empty string" };
		}
		out.mode = raw.mode;
	}
	if (raw.options !== undefined) {
		if (!isPlainRecord(raw.options)) return { ok: false, error: "options must be an object" };
		const opts: Record<string, string | boolean> = {};
		for (const [k, v] of Object.entries(raw.options)) {
			if (typeof v !== "string" && typeof v !== "boolean") {
				return { ok: false, error: `options.${k} must be a string or boolean` };
			}
			opts[k] = v;
		}
		out.options = opts;
	}
	if (raw.effortOptionId !== undefined) {
		if (typeof raw.effortOptionId !== "string" || raw.effortOptionId.trim().length === 0) {
			return { ok: false, error: "effortOptionId must be a non-empty string" };
		}
		out.effortOptionId = raw.effortOptionId;
	}
	if (raw.sessionMeta !== undefined) {
		if (!isPlainRecord(raw.sessionMeta)) return { ok: false, error: "sessionMeta must be an object" };
		out.sessionMeta = structuredClone(raw.sessionMeta);
	}
	if (raw.forkMeta !== undefined) {
		if (!isPlainRecord(raw.forkMeta)) return { ok: false, error: "forkMeta must be an object" };
		if (!containsForkMessageIdPlaceholder(raw.forkMeta)) {
			return { ok: false, error: "forkMeta must contain a {messageId} string placeholder" };
		}
		out.forkMeta = structuredClone(raw.forkMeta);
	}
	if (raw.stageFiles !== undefined) {
		const parsed = parseStringRecord(raw.stageFiles, "stageFiles");
		if (!parsed.ok) return parsed;
		out.stageFiles = parsed.value;
	}
	if (raw.startupTimeoutMs !== undefined) {
		const parsed = parsePositiveNumber(raw.startupTimeoutMs, "startupTimeoutMs");
		if (!parsed.ok) return parsed;
		out.startupTimeoutMs = parsed.value;
	}
	if (raw.idleTimeoutMs !== undefined) {
		const parsed = parsePositiveNumber(raw.idleTimeoutMs, "idleTimeoutMs");
		if (!parsed.ok) return parsed;
		out.idleTimeoutMs = parsed.value;
	}
	if (raw.promptIdleTimeoutMs !== undefined) {
		const parsed = parseTimeoutMs(raw.promptIdleTimeoutMs, "promptIdleTimeoutMs");
		if (!parsed.ok) return parsed;
		out.promptIdleTimeoutMs = parsed.value;
	}
	if (raw.promptWorkIdleTimeoutMs !== undefined) {
		const parsed = parseTimeoutMs(raw.promptWorkIdleTimeoutMs, "promptWorkIdleTimeoutMs");
		if (!parsed.ok) return parsed;
		out.promptWorkIdleTimeoutMs = parsed.value;
	}
	if (raw.holdLimitMs !== undefined) {
		const parsed = parsePositiveNumber(raw.holdLimitMs, "holdLimitMs");
		if (!parsed.ok) return parsed;
		out.holdLimitMs = parsed.value;
	}
	if (raw.maxReplayBytes !== undefined) {
		if (
			typeof raw.maxReplayBytes !== "number" ||
			!Number.isSafeInteger(raw.maxReplayBytes) ||
			raw.maxReplayBytes <= 0
		) {
			return { ok: false, error: "maxReplayBytes must be a positive integer" };
		}
		out.maxReplayBytes = raw.maxReplayBytes;
	}
	if (raw.serverRetriesRateLimits !== undefined) {
		if (typeof raw.serverRetriesRateLimits !== "boolean") {
			return { ok: false, error: "serverRetriesRateLimits must be a boolean" };
		}
		out.serverRetriesRateLimits = raw.serverRetriesRateLimits;
	}
	if (raw.diagnostics !== undefined) {
		if (typeof raw.diagnostics !== "boolean") {
			return { ok: false, error: "diagnostics must be a boolean" };
		}
		out.diagnostics = raw.diagnostics;
	}
	if (raw.liveToolUpdates !== undefined) {
		if (typeof raw.liveToolUpdates !== "boolean") {
			return { ok: false, error: "liveToolUpdates must be a boolean" };
		}
		out.liveToolUpdates = raw.liveToolUpdates;
	}
	if (raw.mcpToolMeta !== undefined) {
		if (!isPlainRecord(raw.mcpToolMeta)) {
			return { ok: false, error: "mcpToolMeta must be an object" };
		}
		out.mcpToolMeta = structuredClone(raw.mcpToolMeta);
	}
	if (raw.usage !== undefined) {
		const parsed = parseUsageConfig(raw.usage);
		if (!parsed.ok) return parsed;
		out.usage = parsed.value;
	}
	if (raw.runtime !== undefined) {
		const parsed = parseRuntimeConfig(raw.runtime, "runtime");
		if (!parsed.ok) return parsed;
		out.runtime = parsed.value;
	}
	if (raw.promptCloak !== undefined) {
		const parsed = parsePromptCloakConfig(raw.promptCloak, "promptCloak");
		if (!parsed.ok) return parsed;
		out.promptCloak = parsed.value;
	}
	if (raw.models !== undefined) {
		if (!Array.isArray(raw.models)) return { ok: false, error: "models must be an array" };
		const models: AcpModelDefinition[] = [];
		for (let i = 0; i < raw.models.length; i++) {
			const parsed = parseModelPartial(raw.models[i], `models[${i}]`, true);
			if (!parsed.ok) return parsed;
			models.push(parsed.value as AcpModelDefinition);
		}
		out.models = models;
	}
	if (raw.modelOverrides !== undefined) {
		if (!isPlainRecord(raw.modelOverrides)) return { ok: false, error: "modelOverrides must be an object" };
		const overrides: Record<string, Partial<AcpModelDefinition>> = {};
		for (const [modelId, modelPatch] of Object.entries(raw.modelOverrides)) {
			const parsed = parseModelPartial(modelPatch, `modelOverrides.${modelId}`, false);
			if (!parsed.ok) return parsed;
			overrides[modelId] = parsed.value;
		}
		out.modelOverrides = overrides;
	}

	return { ok: true, value: out };
}

export function mergeServerConfig(
	base: Partial<AcpServerConfig> | undefined,
	override: Partial<AcpServerConfig>,
): Partial<AcpServerConfig> {
	if (!base) return { ...override };
	const merged: Partial<AcpServerConfig> = { ...base, ...override };
	if (base.env || override.env) {
		merged.env = { ...base.env, ...override.env };
	}
	if (base.options || override.options) {
		merged.options = { ...base.options, ...override.options };
	}
	if (base.stageFiles || override.stageFiles) {
		merged.stageFiles = { ...base.stageFiles, ...override.stageFiles };
	}
	if (base.mcpToolMeta || override.mcpToolMeta) {
		merged.mcpToolMeta = { ...base.mcpToolMeta, ...override.mcpToolMeta };
	}
	if (base.runtime || override.runtime) {
		merged.runtime = { ...base.runtime, ...override.runtime };
	}
	if (base.modelOverrides || override.modelOverrides) {
		const combined: Record<string, Partial<AcpModelDefinition>> = { ...base.modelOverrides };
		for (const [modelId, patch] of Object.entries(override.modelOverrides ?? {})) {
			combined[modelId] = { ...combined[modelId], ...patch };
		}
		merged.modelOverrides = combined;
	}
	return merged;
}

export function usesMcpPortPlaceholder(config: Pick<AcpServerConfig, "args" | "env">): boolean {
	if (config.args?.some(arg => arg.includes("{mcpPort}"))) return true;
	if (config.env && Object.values(config.env).some(value => value.includes("{mcpPort}"))) return true;
	return false;
}

export function usesMcpUrlPlaceholder(config: Pick<AcpServerConfig, "args" | "env">): boolean {
	if (config.args?.some(arg => arg.includes("{mcpUrl}"))) return true;
	if (config.env && Object.values(config.env).some(value => value.includes("{mcpUrl}"))) return true;
	return false;
}

export function resolveEffectiveTransportMode(config: AcpServerConfig): McpTransportMode {
	if (config.mcpTransport === "tcp") return "tcp";
	if (usesMcpPortPlaceholder(config)) return "tcp";
	if (config.mcpTransport === "http") return "http";
	if ((!config.mcpTransport || config.mcpTransport === "auto") && usesMcpUrlPlaceholder(config)) return "http";
	return config.mcpTransport ?? "auto";
}
