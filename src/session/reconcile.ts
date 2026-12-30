import { createHash } from "node:crypto";
import type {
	Context,
	DeveloperMessage,
	Message,
	SimpleStreamOptions,
	Tool,
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import type { ContentBlock } from "../acp/protocol";
import { toMcpTool } from "../mcp/schema";
import type { McpContent, McpToolOutput } from "../types";

const MAX_HISTORY_TOOL_RESULT_CHARS = 4096;

export interface SessionLedger {
	acpSessionId: string;
	compatibilityKey: string;
	sessionKey?: string;
	hasTools?: boolean;
	stableBridgeGuidance?: boolean;
	digests: string[];
	toolIdentities?: ReturnType<typeof captureToolIdentities>;
	supportsLoadSession: boolean;
	supportsResumeSession?: boolean;
}

export type TurnPlan =
	| {
		kind: "resolve_parked";
		toolResults: ToolResultMessage[];
		steering: Array<UserMessage | DeveloperMessage>;
	}
	| {
		kind: "delta_prompt";
		deltaMessages: Array<UserMessage | DeveloperMessage>;
	}
	| {
		kind: "resume_load";
		deltaMessages: Array<UserMessage | DeveloperMessage>;
	}
	| {
		kind: "fresh_replay";
		messages: readonly Message[];
	};

// One-offs and summary forks can reuse the live session's id and map.
// Otherwise, a child with a distinct id and its own state owns its history.
export function isSideRequest(options?: SimpleStreamOptions): boolean {
	if (options?.oneOff) return true;
	if (options?.parentProviderSessionState && options.providerSessionState === options.parentProviderSessionState) {
		return true;
	}
	if (options?.parentSessionId) {
		return !options.sessionId || options.sessionId === options.parentSessionId ||
			!options.parentProviderSessionState || !options.providerSessionState;
	}
	return options?.cursorRole === "fork";
}

export function normalizeSystemPrompt(systemPrompt: Context["systemPrompt"]): string {
	if (typeof systemPrompt === "string") return systemPrompt.trim();
	if (Array.isArray(systemPrompt)) {
		return systemPrompt
			.map(part => part.trim())
			.filter(part => part.length > 0)
			.join("\n\n");
	}
	return "";
}

export function buildBridgeSystemPrompt(
	hostSystemPrompt: Context["systemPrompt"],
	tools: readonly Tool[],
	options?: { stableToolList?: boolean },
): string {
	const base = normalizeSystemPrompt(hostSystemPrompt);
	const toolNames = tools.map(t => t.name);
	const rules =
		toolNames.length > 0
			? [
				"<acp_tool_bridge_rules>",
				options?.stableToolList
					? 'All workspace, filesystem, shell, search, UI, and subagent operations MUST use the "omp" MCP server tools currently exposed by the bridge.'
					: `All workspace, filesystem, shell, search, UI, and subagent operations MUST use the "omp" MCP server tools (${toolNames.join(", ")}).`,
				'MCP tools may appear under a server prefix such as "mcp__omp__<name>", "mcp_omp_<name>", or "mcp_ide-tools_<name>", and may be deferred behind a tool search/describe helper; always resolve and invoke the "omp" MCP server tool instead of any built-in or native agent tool.',
				"</acp_tool_bridge_rules>",
			].join("\n")
			: [
				"<acp_tool_bridge_rules>",
				"No tools are available for this request. Respond directly using only the provided conversation content.",
				"</acp_tool_bridge_rules>",
			].join("\n");

	return base.length > 0 ? `${base}\n\n${rules}` : rules;
}

export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(item => stableStringify(item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	const parts: string[] = [];
	for (const key of keys) {
		const val = record[key];
		if (val === undefined) continue;
		parts.push(`${JSON.stringify(key)}:${stableStringify(val)}`);
	}
	return `{${parts.join(",")}}`;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function computeCompatibilityKey(
	cwd: string,
	systemPrompt: string,
	tools: readonly Tool[],
	toolToJsonSchema?: (tool: Tool) => Record<string, unknown>,
): string {
	const normalizedTools = tools.map(tool => toMcpTool(tool, toolToJsonSchema));
	return sha256Hex(stableStringify({ cwd, systemPrompt, tools: normalizedTools }));
}
export function computeSessionKey(cwd: string, systemPrompt: string): string {
	return sha256Hex(stableStringify({ cwd, systemPrompt }));
}

function canonicalizeUserContent(content: string | readonly UserContentBlock[]): unknown {
	if (typeof content === "string") {
		return [{ type: "text", text: content }];
	}
	return content.map(block => {
		switch (block.type) {
			case "text":
				return { type: "text", text: block.text };
			case "image":
				return { type: "image", mimeType: block.mimeType, hash: sha256Hex(block.data) };
			case "audio":
				return { type: "audio", mimeType: block.mimeType, hash: sha256Hex(block.data) };
			case "video":
				return { type: "video", videoId: block.videoId, mimeType: block.mimeType };
		}
	});
}

export function digestMessage(message: Message): string {
	switch (message.role) {
		case "user":
		case "developer":
			return sha256Hex(
				stableStringify({
					role: message.role,
					content: canonicalizeUserContent(message.content),
				}),
			);
		case "assistant":
			return sha256Hex(
				stableStringify({
					role: "assistant",
					content: message.content.map(part => {
						switch (part.type) {
							case "text":
								return { type: "text", text: part.text };
							case "thinking":
								return { type: "thinking", thinking: part.thinking };
							case "redactedThinking":
								return { type: "redactedThinking", data: part.data };
							case "image":
								return { type: "image", mimeType: part.mimeType, hash: sha256Hex(part.data) };
							case "toolCall":
								return {
									type: "toolCall",
									id: part.id,
									name: part.name,
									arguments: part.arguments,
								};
						}
					}),
				}),
			);
		case "toolResult":
			return sha256Hex(
				stableStringify({
					role: "toolResult",
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					isError: message.isError,
					content: canonicalizeUserContent(message.content),
				}),
			);
	}
}

export function captureToolIdentities(
	messages: readonly Message[],
): Map<number, { toolCallId: string; toolName: string; isError: boolean }> {
	const identities = new Map<number, { toolCallId: string; toolName: string; isError: boolean }>();
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "toolResult") {
			identities.set(i, {
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
			});
		}
	}
	return identities;
}

function isPermittedPrunedToolResult(
	message: Message,
	index: number,
	ledger: SessionLedger,
	options: { hasLiveProcess: boolean; compatibilityMatches: boolean },
): boolean {
	if (!ledger.acpSessionId || !options.hasLiveProcess || !options.compatibilityMatches) {
		return false;
	}
	if (message.role !== "toolResult") {
		return false;
	}
	if (typeof message.prunedAt !== "number" || !Number.isFinite(message.prunedAt) || message.prunedAt <= 0) {
		return false;
	}
	const expected = ledger.toolIdentities?.get(index);
	if (!expected) {
		return false;
	}
	return (
		message.toolCallId === expected.toolCallId &&
		message.toolName === expected.toolName &&
		message.isError === expected.isError
	);
}

export function planTurn(
	messages: readonly Message[],
	ledger: SessionLedger | undefined,
	options: {
		hasParkedCalls: boolean;
		hasDetachedCalls?: boolean;
		hasLiveProcess: boolean;
		compatibilityMatches: boolean;
		expectedCallIds?: ReadonlySet<string>;
	},
): TurnPlan {
	if (!ledger || !options.compatibilityMatches || messages.length <= ledger.digests.length) {
		return { kind: "fresh_replay", messages };
	}

	for (let i = 0; i < ledger.digests.length; i++) {
		const message = messages[i]!;
		if (
			digestMessage(message) !== ledger.digests[i] &&
			!isPermittedPrunedToolResult(message, i, ledger, options)
		) {
			return { kind: "fresh_replay", messages };
		}
	}

	const tail = messages.slice(ledger.digests.length);
	const expectingToolResults = options.hasParkedCalls || options.hasDetachedCalls === true;

	if (expectingToolResults) {
		const toolResults: ToolResultMessage[] = [];
		const steering: Array<UserMessage | DeveloperMessage> = [];
		let seenSteering = false;

		for (const msg of tail) {
			if (msg.role === "toolResult" && !seenSteering) {
				toolResults.push(msg);
			} else if (msg.role === "user" || msg.role === "developer") {
				seenSteering = true;
				steering.push(msg);
			} else {
				return { kind: "fresh_replay", messages };
			}
		}

		if (
			!options.expectedCallIds ||
			options.expectedCallIds.size === 0 ||
			toolResults.length !== options.expectedCallIds.size
		) {
			return { kind: "fresh_replay", messages };
		}

		const seen = new Set<string>();
		for (const tr of toolResults) {
			if (!options.expectedCallIds.has(tr.toolCallId) || seen.has(tr.toolCallId)) {
				return { kind: "fresh_replay", messages };
			}
			seen.add(tr.toolCallId);
		}

		return { kind: "resolve_parked", toolResults, steering };
	}

	const allUserOrDev = tail.every(msg => msg.role === "user" || msg.role === "developer");
	if (!allUserOrDev || tail.length === 0) {
		return { kind: "fresh_replay", messages };
	}

	const deltaMessages = tail as Array<UserMessage | DeveloperMessage>;
	if (options.hasLiveProcess) {
		return { kind: "delta_prompt", deltaMessages };
	}
	if (ledger.acpSessionId && (ledger.supportsLoadSession || ledger.supportsResumeSession === true)) {
		return { kind: "resume_load", deltaMessages };
	}
	return { kind: "fresh_replay", messages };
}

export class ReplayBudgetError extends Error {
	readonly canCompact: boolean;
	readonly size: string;

	constructor(totalBytes: number, fixedBytes: number, maxReplayBytes: number) {
		const size = `${totalBytes} UTF-8 bytes; maxReplayBytes=${maxReplayBytes}`;
		const canCompact = fixedBytes <= maxReplayBytes;
		super(
			canCompact
				? `ACP replay prompt is too long (${size}). Run /compact or start a new session.`
				: `ACP replay blocked (${size}). Even without history, ${fixedBytes} bytes are required. ` +
				"Shorten the current input, pending tool output, or inline instructions.",
		);
		this.canCompact = canCompact;
		this.size = size;
	}
}

function measureReplay(blocks: readonly ContentBlock[], historyStart: number, historyEnd: number) {
	let totalBytes = 0;
	let fixedBytes = 0;
	for (const [index, block] of blocks.entries()) {
		if (block.type === "text") {
			const bytes = Buffer.byteLength(block.text, "utf8");
			totalBytes += bytes;
			if (index < historyStart || index >= historyEnd) fixedBytes += bytes;
		}
	}
	return { totalBytes, fixedBytes };
}

export function assertReplayBudget(
	blocks: readonly ContentBlock[],
	maxReplayBytes?: number,
	historyStart = 0,
	historyEnd = blocks.length,
): void {
	if (maxReplayBytes === undefined) return;
	const { totalBytes, fixedBytes } = measureReplay(blocks, historyStart, historyEnd);
	if (totalBytes > maxReplayBytes) {
		throw new ReplayBudgetError(totalBytes, fixedBytes, maxReplayBytes);
	}
}

export function userMessageToContentBlocks(message: UserMessage | DeveloperMessage): ContentBlock[] {
	if (typeof message.content === "string") {
		return message.content.length > 0 ? [{ type: "text", text: message.content }] : [];
	}
	const blocks: ContentBlock[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
				break;
			case "image":
				blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
				break;
			case "audio":
				blocks.push({ type: "audio", data: part.data, mimeType: part.mimeType });
				break;
			case "video":
				blocks.push({ type: "text", text: `[Video attachment: ${part.videoId} (${part.mimeType})]` });
				break;
		}
	}
	return blocks;
}

function formatUserContentAsHistoryText(content: string | readonly UserContentBlock[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		switch (block.type) {
			case "text":
				parts.push(block.text);
				break;
			case "image":
				parts.push("[Image attachment]");
				break;
			case "audio":
				parts.push("[Audio attachment]");
				break;
			case "video":
				parts.push(`[Video attachment: ${block.videoId}]`);
				break;
		}
	}
	return parts.join("\n");
}

const OMISSION = "[... omitted]";
const OMISSION_BYTES = Buffer.byteLength(OMISSION, "utf8");
type ReplayOverflow = { excessBytes: number };

// The first pass preserves the existing preview. On overflow, spend the
// required savings on the oldest tool payloads first, including marker bytes.
function toolPreview(text: string, maxChars: number, budget?: ReplayOverflow): string {
	const preview = text.length <= maxChars
		? text
		: `${text.slice(0, maxChars)}… [truncated ${text.length - maxChars} chars]`;
	if (!budget || budget.excessBytes === 0) return preview;
	const savings = Buffer.byteLength(preview, "utf8") - OMISSION_BYTES;
	if (savings <= 0) return preview;

	const keepBytes = savings - budget.excessBytes;
	budget.excessBytes = Math.max(0, budget.excessBytes - savings);
	if (keepBytes <= 0) return OMISSION;

	// Only one payload can need a partial cut. Neither the byte budget nor
	// the original UTF-16 preview boundary may split a code point.
	const { read } = new TextEncoder().encodeInto(text, new Uint8Array(keepBytes));
	let end = Math.min(read, maxChars);
	if (end < read && (text.codePointAt(end - 1) ?? 0) > 0xffff) end--;
	return text.slice(0, end) + OMISSION;
}

function flushReplayText(blocks: ContentBlock[], text: string[]): void {
	if (text.length === 0) return;
	blocks.push({ type: "text", text: text.join("\n") });
	text.length = 0;
}

function appendReplayContent(
	blocks: ContentBlock[],
	text: string[],
	content: Message["content"],
	remainingText = Infinity,
	budget?: ReplayOverflow,
): void {
	if (typeof content === "string") {
		text.push(content);
		return;
	}
	for (const part of content) {
		switch (part.type) {
			case "text":
				if (part.text.length === 0 || remainingText < 0) break;
				text.push(remainingText === Infinity ? part.text : toolPreview(part.text, remainingText, budget));
				remainingText = part.text.length > remainingText ? -1 : remainingText - part.text.length;
				break;
			case "image":
				flushReplayText(blocks, text);
				blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
				break;
			case "audio":
				text.push("[Audio attachment]");
				break;
			case "video":
				text.push(`[Video attachment: ${part.videoId}]`);
				break;
			case "toolCall":
				text.push(`[Tool Call ${part.name}(${toolPreview(JSON.stringify(part.arguments), Infinity, budget)})]`);
				break;
			// Don't replay raw or redacted reasoning.
		}
	}
}

export function buildReplayBlocks(
	messages: readonly Message[],
	systemInstructionsToPrepend?: string,
	maxReplayBytes?: number,
): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	if (systemInstructionsToPrepend && systemInstructionsToPrepend.trim().length > 0) {
		blocks.push({
			type: "text",
			text: `<system_instructions>\n${systemInstructionsToPrepend.trim()}\n</system_instructions>`,
		});
	}

	let splitIndex = messages.length;
	while (splitIndex > 0) {
		const role = messages[splitIndex - 1]!.role;
		if (role === "user" || role === "developer") {
			splitIndex--;
		} else {
			break;
		}
	}

	// Results immediately before the input belong to the turn being resumed, not
	// the historical summary. Send their full content, as on a detached tool call.
	let historyEnd = splitIndex;
	while (historyEnd > 0 && messages[historyEnd - 1]!.role === "toolResult") historyEnd--;

	function appendHistory(target: ContentBlock[], budget?: ReplayOverflow): void {
		const text = ["<conversation_history>"];
		for (let i = 0; i < historyEnd; i++) {
			const message = messages[i]!;
			if (message.role === "toolResult") {
				text.push(`[Tool Result ${message.toolName}${message.isError ? " (error)" : ""}:`);
				appendReplayContent(target, text, message.content, MAX_HISTORY_TOOL_RESULT_CHARS, budget);
				text.push("]");
			} else {
				const role = message.role === "user" ? "User" : message.role === "developer" ? "Developer" : "Assistant";
				text.push(`[${role}]`);
				appendReplayContent(target, text, message.content, Infinity, budget);
			}
			text.push("");
		}
		text.push("</conversation_history>");
		flushReplayText(target, text);
	}

	// Only the rendered history is reclaimable. Count actual blocks, including
	// separators around images, without interpreting tags in user-supplied text.
	const historyStartBlock = blocks.length;
	if (historyEnd > 0) appendHistory(blocks);
	const historyEndBlock = blocks.length;

	if (historyEnd < splitIndex) {
		blocks.push(...buildLateToolResultBlocks(messages.slice(historyEnd, splitIndex) as ToolResultMessage[], []));
	}

	let addedActiveContent = false;
	for (const msg of messages.slice(splitIndex) as Array<UserMessage | DeveloperMessage>) {
		const msgBlocks = userMessageToContentBlocks(msg);
		if (msgBlocks.length > 0) {
			blocks.push(...msgBlocks);
			addedActiveContent = true;
		}
	}

	if (!addedActiveContent) {
		blocks.push({ type: "text", text: "Continue from the conversation state above." });
	}

	if (maxReplayBytes === undefined) return blocks;
	const { totalBytes, fixedBytes } = measureReplay(blocks, historyStartBlock, historyEndBlock);
	const excessBytes = totalBytes - maxReplayBytes;
	if (excessBytes <= 0) return blocks;

	if (historyEnd > 0 && fixedBytes <= maxReplayBytes) {
		const shortened: ContentBlock[] = [];
		const budget = { excessBytes };
		appendHistory(shortened, budget);
		// Trimming changes only text, never the number or order of image/text
		// blocks. Keep the original error size if even the minimal replay fails.
		if (budget.excessBytes === 0) {
			for (let i = 0; i < shortened.length; i++) blocks[historyStartBlock + i] = shortened[i]!;
		}
	}
	assertReplayBudget(blocks, maxReplayBytes, historyStartBlock, historyEndBlock);
	return blocks;
}

function appendSteeringBlocks(
	content: McpContent[],
	trailingSteering: readonly (UserMessage | DeveloperMessage)[],
	supportsImages: boolean,
): void {
	if (trailingSteering.length === 0) return;

	const hasImage = supportsImages && trailingSteering.some(
		msg => Array.isArray(msg.content) && msg.content.some(block => block.type === "image"),
	);
	if (!hasImage) {
		const steeringText = trailingSteering
			.map(msg => formatUserContentAsHistoryText(msg.content))
			.filter(text => text.trim().length > 0)
			.join("\n\n");
		if (steeringText.length > 0) {
			content.push({
				type: "text",
				text: `<host_context_update>\n${steeringText}\n</host_context_update>`,
			});
		}
		return;
	}

	const blocks: McpContent[] = [];
	let pendingText: string[] = [];
	const flushText = () => {
		if (pendingText.length === 0) return;
		blocks.push({ type: "text", text: pendingText.join("\n") });
		pendingText = [];
	};

	pendingText.push("<host_context_update>");
	let hasEmittedMsg = false;
	for (const msg of trailingSteering) {
		const msgParts: McpContent[] = [];
		let msgHasContent = false;
		if (typeof msg.content === "string") {
			if (msg.content.trim().length > 0) {
				msgParts.push({ type: "text", text: msg.content });
				msgHasContent = true;
			}
		} else {
			for (const block of msg.content) {
				switch (block.type) {
					case "text":
						if (block.text.length > 0) {
							msgParts.push({ type: "text", text: block.text });
							if (block.text.trim().length > 0) msgHasContent = true;
						}
						break;
					case "image":
						msgParts.push({ type: "image", data: block.data, mimeType: block.mimeType });
						msgHasContent = true;
						break;
					case "audio":
						msgParts.push({ type: "text", text: "[Audio attachment]" });
						msgHasContent = true;
						break;
					case "video":
						msgParts.push({ type: "text", text: `[Video attachment: ${block.videoId}]` });
						msgHasContent = true;
						break;
				}
			}
		}
		if (!msgHasContent) continue;
		if (hasEmittedMsg && msgParts[0]?.type === "text" && pendingText.length > 0) {
			pendingText.push("");
		}
		for (const part of msgParts) {
			if (part.type === "image") {
				flushText();
				blocks.push(part);
			} else {
				pendingText.push(part.text);
			}
		}
		hasEmittedMsg = true;
	}
	if (!hasEmittedMsg) return;
	pendingText.push("</host_context_update>");
	flushText();
	content.push(...blocks);
}

export function formatToolResultForMcp(
	result: ToolResultMessage,
	trailingSteering: readonly (UserMessage | DeveloperMessage)[],
	options?: { supportsImages?: boolean },
): McpToolOutput {
	const content: McpContent[] = [];
	for (const item of result.content) {
		if (item.type === "text") {
			content.push({ type: "text", text: item.text });
		} else if (item.type === "image") {
			content.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.type === "audio") {
			content.push({ type: "text", text: `[Audio attachment (${item.mimeType})]` });
		} else if (item.type === "video") {
			content.push({ type: "text", text: `[Video attachment: ${item.videoId}]` });
		}
	}

	if (content.length === 0) {
		content.push({ type: "text", text: result.isError ? "Tool execution failed." : "OK" });
	}

	appendSteeringBlocks(content, trailingSteering, options?.supportsImages !== false);

	return {
		content,
		...(result.isError ? { isError: true } : {}),
	};
}

export function buildLateToolResultBlocks(
	results: readonly ToolResultMessage[],
	trailingSteering: readonly (UserMessage | DeveloperMessage)[],
): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	for (const res of results) {
		const attrs = `name="${res.toolName}" callId="${res.toolCallId}"${res.isError ? ' error="true"' : ""}`;
		const text = [`<late_tool_result ${attrs}>`];
		appendReplayContent(blocks, text, res.content);
		text.push("</late_tool_result>");
		flushReplayText(blocks, text);
	}

	for (const msg of trailingSteering) {
		blocks.push(...userMessageToContentBlocks(msg));
	}

	return blocks;
}
