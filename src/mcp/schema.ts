import type { Context, Tool } from "@oh-my-pi/pi-ai";
import { isPlainRecord } from "../config/schema";
import type { McpToolDefinition } from "../types";

interface ParsedToolDescriptions {
	description?: string;
	params: Map<string, string>;
}

const NAMESPACE_HEADER_RE = /\bnamespace\s+functions\s*\{/g;
const TYPE_DECL_START_RE =
	/^type\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][A-Za-z0-9_$-]*))\s*=\s*(?:(\(\s*_\s*:\s*\{)|(\(\s*\)\s*(?:=>\s*any\b[ \t]*;?|;)[ \t]*$))/;
const PROP_START_RE = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][A-Za-z0-9_$-]*))\s*\??\s*:/;

function findMatchingBrace(text: string, openIndex: number): number {
	let depth = 0;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	let inLineComment = false;
	let inBlockComment = false;

	for (let i = openIndex; i < text.length; i++) {
		const ch = text[i]!;
		const next = text[i + 1];

		if (inLineComment) {
			if (ch === "\n") inLineComment = false;
			continue;
		}
		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i++;
			}
			continue;
		}
		if (inSingle) {
			if (ch === "\\") i++;
			else if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inTemplate) {
			if (ch === "\\") i++;
			else if (ch === "`") inTemplate = false;
			continue;
		}

		if (ch === "/" && next === "/") {
			inLineComment = true;
			i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i++;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "`") {
			inTemplate = true;
			continue;
		}

		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}

	return -1;
}

function parseParamBlock(body: string): Map<string, string> {
	const params = new Map<string, string>();
	const lines = body.split(/\r?\n/);
	let commentLines: string[] = [];
	let depth = 0;

	for (const rawLine of lines) {
		const line = rawLine.trim();

		if (depth === 0) {
			if (line.length === 0) {
				commentLines = [];
				continue;
			}
			if (line.startsWith("//")) {
				const comment = line.slice(2).trim();
				if (comment.length > 0) commentLines.push(comment);
				continue;
			}

			const propMatch = PROP_START_RE.exec(line);
			if (propMatch) {
				const propName = propMatch[1] ?? propMatch[2] ?? propMatch[3];
				if (propName && commentLines.length > 0 && !params.has(propName)) {
					params.set(propName, commentLines.join("\n"));
				}
				commentLines = [];
			} else {
				commentLines = [];
			}
		}

		depth = updateBraceDepth(line, depth);
	}

	return params;
}

function updateBraceDepth(line: string, startDepth: number): number {
	let depth = startDepth;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		const next = line[i + 1];

		if (!inSingle && !inDouble && !inTemplate && ch === "/" && next === "/") {
			break;
		}
		if (inSingle) {
			if (ch === "\\") i++;
			else if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inTemplate) {
			if (ch === "\\") i++;
			else if (ch === "`") inTemplate = false;
			continue;
		}
		if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === "`") inTemplate = true;
		else if (ch === "{") depth++;
		else if (ch === "}" && depth > 0) depth--;
	}

	return depth;
}

function parseNamespaceBody(body: string, out: Map<string, ParsedToolDescriptions>): void {
	let cursor = 0;
	let commentLines: string[] = [];

	while (cursor < body.length) {
		const nextNewline = body.indexOf("\n", cursor);
		const lineEnd = nextNewline === -1 ? body.length : nextNewline;
		const line = body.slice(cursor, lineEnd).trim();
		const lineStart = cursor;
		cursor = nextNewline === -1 ? body.length : nextNewline + 1;

		if (line.length === 0) {
			commentLines = [];
			continue;
		}
		if (line.startsWith("//")) {
			const comment = line.slice(2).trim();
			if (comment.length > 0) commentLines.push(comment);
			continue;
		}

		const declMatch = TYPE_DECL_START_RE.exec(line);
		if (!declMatch) {
			commentLines = [];
			continue;
		}

		const toolName = declMatch[1] ?? declMatch[2] ?? declMatch[3];
		const description = commentLines.length > 0 ? commentLines.join("\n") : undefined;
		commentLines = [];

		if (!toolName) continue;

		const isNoParam = Boolean(declMatch[5]);
		if (isNoParam) {
			const existing = out.get(toolName);
			if (!existing) {
				out.set(toolName, { description, params: new Map() });
			} else if (!existing.description && description) {
				existing.description = description;
			}
			continue;
		}

		const openBraceOffset = body.indexOf("{", lineStart);
		if (openBraceOffset === -1) continue;
		const closeBraceOffset = findMatchingBrace(body, openBraceOffset);
		if (closeBraceOffset === -1) continue;

		const afterClose = body.slice(closeBraceOffset + 1);
		const tailMatch = /^\s*\)(?:\s*=>\s*any\b[ \t]*;?|[ \t]*;)[ \t]*(?:\r?\n|$)/.exec(afterClose);
		if (!tailMatch) continue;

		const paramBody = body.slice(openBraceOffset + 1, closeBraceOffset);
		const params = parseParamBlock(paramBody);
		const existing = out.get(toolName);
		if (!existing) {
			out.set(toolName, { description, params });
		} else {
			if (!existing.description && description) {
				existing.description = description;
			}
			for (const [k, v] of params) {
				if (!existing.params.has(k)) existing.params.set(k, v);
			}
		}

		cursor = closeBraceOffset + 1 + tailMatch[0].length;
	}
}

function extractDescriptionsFromPrompt(systemPrompt: Context["systemPrompt"]): Map<string, ParsedToolDescriptions> {
	const result = new Map<string, ParsedToolDescriptions>();
	const parts: string[] = [];

	if (typeof systemPrompt === "string") {
		parts.push(systemPrompt);
	} else if (Array.isArray(systemPrompt)) {
		for (const part of systemPrompt) {
			if (typeof part === "string" && part.length > 0) parts.push(part);
		}
	}

	for (const part of parts) {
		NAMESPACE_HEADER_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = NAMESPACE_HEADER_RE.exec(part)) !== null) {
			const openBrace = part.indexOf("{", match.index);
			if (openBrace === -1) continue;
			const closeBrace = findMatchingBrace(part, openBrace);
			if (closeBrace === -1) continue;
			parseNamespaceBody(part.slice(openBrace + 1, closeBrace), result);
			NAMESPACE_HEADER_RE.lastIndex = closeBrace + 1;
		}
	}

	return result;
}

function hasToJsonSchema(params: unknown): params is { toJsonSchema: () => unknown } {
	return (
		typeof params === "object" &&
		params !== null &&
		"toJsonSchema" in params &&
		typeof params.toJsonSchema === "function"
	);
}

function extractParameterSchemaObject(
	tool: Tool,
): { schema: Record<string, unknown>; fromConverter: boolean } | undefined {
	const params = tool.parameters;
	if (hasToJsonSchema(params)) {
		try {
			const generated = params.toJsonSchema();
			if (isPlainRecord(generated)) {
				return { schema: generated, fromConverter: true };
			}
		} catch {
			// Fall through to plain-record parameter inspection.
		}
	}
	if (isPlainRecord(params)) {
		return { schema: params, fromConverter: false };
	}
	return undefined;
}

export function restoreToolDescriptions(
	tools: readonly Tool[],
	systemPrompt: Context["systemPrompt"],
): readonly Tool[] {
	if (tools.length === 0) return tools;
	const parsed = extractDescriptionsFromPrompt(systemPrompt);
	if (parsed.size === 0) return tools;

	let changed = false;
	const restored: Tool[] = tools.map(tool => {
		const entry = parsed.get(tool.name);
		if (!entry) return tool;

		const nextDescription =
			(typeof tool.description !== "string" || tool.description.trim().length === 0) && entry.description
				? entry.description
				: tool.description;
		const descChanged = nextDescription !== tool.description;

		let nextParams = tool.parameters;
		let paramsChanged = false;

		if (entry.params.size > 0) {
			const extracted = extractParameterSchemaObject(tool);
			if (extracted && isPlainRecord(extracted.schema.properties)) {
				const schema = extracted.schema;
				const sourceProps = extracted.schema.properties;
				let nextProps: Record<string, unknown> | undefined;

				for (const [propName, propDesc] of entry.params) {
					const rawProp = sourceProps[propName];
					if (!isPlainRecord(rawProp)) continue;
					if (typeof rawProp.description === "string" && rawProp.description.trim().length > 0) continue;

					if (!nextProps) {
						nextProps = { ...sourceProps };
					}
					nextProps[propName] = { ...rawProp, description: propDesc };
				}

				if (nextProps) {
					const projectedProps = nextProps;
					const projected: Record<string, unknown> = { ...schema, properties: projectedProps };
					if (extracted.fromConverter) {
						Object.defineProperty(projected, "toJsonSchema", {
							value: () => ({ ...projected, properties: { ...projectedProps } }),
							enumerable: false,
						});
					}
					nextParams = projected;
					paramsChanged = true;
				}
			}
		}

		if (!descChanged && !paramsChanged) return tool;
		changed = true;
		return {
			...tool,
			description: nextDescription,
			parameters: nextParams,
		};
	});

	return changed ? restored : tools;
}

function extractRawSchema(tool: Tool, toolToJsonSchema?: (tool: Tool) => Record<string, unknown>): Record<string, unknown> {
	if (toolToJsonSchema) {
		try {
			const converted = toolToJsonSchema(tool);
			if (isPlainRecord(converted)) {
				return JSON.parse(JSON.stringify(converted)) as Record<string, unknown>;
			}
		} catch {
			// Fall through to parameter schema extraction.
		}
	}

	const params = tool.parameters;
	if (hasToJsonSchema(params)) {
		try {
			const generated = params.toJsonSchema();
			if (isPlainRecord(generated)) {
				return JSON.parse(JSON.stringify(generated)) as Record<string, unknown>;
			}
		} catch {
			// Fall through to empty schema.
		}
	}

	if (isPlainRecord(params)) {
		return JSON.parse(JSON.stringify(params)) as Record<string, unknown>;
	}

	return {};
}

const HASHLINE_DESC_RE = /\bHashline\b[\s\S]*\[PATH#TAG\][\s\S]*PUT\s+N\.=M:/;
const HASHLINE_TOOL_DESCRIPTION =
	"Hashline edits to existing files. Copy the exact [PATH#TAG] header from the latest read or grep. Use original line numbers: PUT N.=M: replaces an inclusive range, PUT <N: inserts before, PUT >N: after, CUT N.=M deletes. Refresh the tag after each edit.";
const HASHLINE_INPUT_EXAMPLE = [
	"One multiline input string. For literal text, end the PUT line with : and prefix each body line with +. No bare context or END. Example (use your file's actual header):",
	"[demo.ts#A1B2]",
	"PUT 3.=3:",
	"+const total = count + 1;",
	"PUT >5:",
	"+return total;",
	"CUT 8.=8",
].join("\n");

function isHashlineGrammar(tool: Tool): boolean {
	const { customFormat } = tool;
	if (!customFormat) return HASHLINE_DESC_RE.test(tool.description);
	return (
		customFormat.syntax === "lark" &&
		customFormat.definition.includes("file_hash:") &&
		customFormat.definition.includes('put_hunk: "PUT "')
	);
}

export function toMcpTool(
	tool: Tool,
	toolToJsonSchema?: (tool: Tool) => Record<string, unknown>,
): McpToolDefinition {
	const raw = extractRawSchema(tool, toolToJsonSchema);
	delete raw.$schema;

	const properties = isPlainRecord(raw.properties) ? raw.properties : {};
	let description = tool.description;
	if (
		tool.name === "edit" &&
		isPlainRecord(properties.input) &&
		properties.input.type === "string" &&
		isHashlineGrammar(tool)
	) {
		if (!description?.trim()) {
			description = HASHLINE_TOOL_DESCRIPTION;
		}
		const existingDesc = typeof properties.input.description === "string" ? properties.input.description : "";
		if (!existingDesc.includes(HASHLINE_INPUT_EXAMPLE)) {
			properties.input = {
				...properties.input,
				description: existingDesc ? `${existingDesc}\n\n${HASHLINE_INPUT_EXAMPLE}` : HASHLINE_INPUT_EXAMPLE,
			};
		}
	}

	const inputSchema: Record<string, unknown> = {
		...raw,
		type: "object",
		properties,
	};

	if (Array.isArray(raw.required)) {
		inputSchema.required = raw.required.filter((item): item is string => typeof item === "string");
	} else {
		delete inputSchema.required;
	}

	if (raw.additionalProperties !== undefined) {
		inputSchema.additionalProperties = raw.additionalProperties;
	}

	return {
		name: tool.name,
		description,
		inputSchema,
	};
}
