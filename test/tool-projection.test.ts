import { describe, expect, test } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai";
import { isPlainRecord } from "../src/config/schema";
import { restoreToolDescriptions, toMcpTool } from "../src/mcp/schema";

function getProps(params: unknown): Record<string, Record<string, unknown>> {
	if (!isPlainRecord(params) || !isPlainRecord(params.properties)) return {};
	const out: Record<string, Record<string, unknown>> = {};
	for (const [k, v] of Object.entries(params.properties)) {
		if (isPlainRecord(v)) out[k] = v;
	}
	return out;
}

const SAMPLE_FUNCTIONS_BLOCK = [
	"You are a helpful assistant.",
	"",
	"Unrelated prose mentioning read and bash should never become a description.",
	"// Stray comment right before namespace must not leak.",
	"namespace functions {",
	"// Read the contents of a file.",
	"// Supports optional line ranges.",
	"type read = (_: {",
	"// Absolute or relative path to the file.",
	"path: string,",
	"// Starting line number (1-indexed).",
	"offset?: number,",
	"// Optional nested metadata.",
	"meta?: {",
	"// Nested comment must not leak to top-level.",
	"tag: string,",
	"},",
	"}) => any;",
	"",
	"// Execute a shell command.",
	"type custom_exec = (_: {",
	"// Command line to run.",
	"command: string,",
	"// Timeout in milliseconds.",
	"timeout?: number,",
	"}) => any;",
	"",
	"// Tool absent from the active tool list.",
	"type phantom = (_: {",
	"// Should never add this tool.",
	"value: string,",
	"}) => any;",
	"}",
	"",
	"More trailing prose that must not be copied.",
].join("\n");

describe("restoreToolDescriptions", () => {
	test("fills only absent tool and parameter descriptions from OMP namespace functions block", () => {
		const originalRead: Tool = {
			name: "read",
			description: "",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					offset: { type: "number", description: "Existing offset guidance." },
					extra: { type: "boolean" },
				},
				required: ["path"],
			},
		};
		const originalCustom: Tool = {
			name: "custom_exec",
			description: "Explicit tool guidance.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "" },
					timeout: { type: "number" },
				},
				required: ["command"],
			},
		};
		const tools: readonly Tool[] = [originalRead, originalCustom];

		const restored = restoreToolDescriptions(tools, SAMPLE_FUNCTIONS_BLOCK);

		expect(restored).toHaveLength(2);
		expect(restored.map(t => t.name)).toEqual(["read", "custom_exec"]);

		// Absent tool description filled; explicit preserved.
		expect(restored[0]!.description).toBe("Read the contents of a file.\nSupports optional line ranges.");
		expect(restored[1]!.description).toBe("Explicit tool guidance.");

		// Absent parameter descriptions filled; explicit preserved; unrelated untouched.
		const readProps = getProps(restored[0]!.parameters);
		expect(readProps.path?.description).toBe("Absolute or relative path to the file.");
		expect(readProps.offset?.description).toBe("Existing offset guidance.");
		expect(readProps.extra?.description).toBeUndefined();
		const readParams = restored[0]!.parameters;
		expect(isPlainRecord(readParams) ? readParams.required : undefined).toEqual(["path"]);

		const execProps = getProps(restored[1]!.parameters);
		expect(execProps.command?.description).toBe("Command line to run.");
		expect(execProps.timeout?.description).toBe("Timeout in milliseconds.");

		// Caller inputs are not mutated.
		expect(originalRead.description).toBe("");
		expect(getProps(originalRead.parameters).path?.description).toBeUndefined();
		expect(getProps(originalCustom.parameters).command?.description).toBe("");
	});

	test("does not inject descriptions from unrelated prose or nested properties", () => {
		const tool: Tool = {
			name: "read",
			description: "",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					tag: { type: "string" },
				},
			},
		};

		const proseOnly = [
			"// read: fake description from prose",
			"type read = not real syntax",
			"Here is a comment about path: string.",
		].join("\n");

		const fromProse = restoreToolDescriptions([tool], proseOnly);
		expect(fromProse[0]!.description).toBe("");
		expect(getProps(fromProse[0]!.parameters).path?.description).toBeUndefined();

		const fromNamespace = restoreToolDescriptions([tool], SAMPLE_FUNCTIONS_BLOCK);
		const props = getProps(fromNamespace[0]!.parameters);
		expect(props.tag?.description).toBeUndefined();
		expect(fromNamespace[0]!.description).not.toContain("Stray comment");
		expect(fromNamespace[0]!.description).not.toContain("Unrelated prose");
	});

	test("supports array systemPrompt and ignores malformed namespace blocks", () => {
		const tool: Tool = {
			name: "read",
			description: "",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
				},
			},
		};

		const restored = restoreToolDescriptions([tool], [
			"Intro text",
			"namespace functions {\n// Unclosed malformed\ntype read = (_: { path: string",
			SAMPLE_FUNCTIONS_BLOCK,
		]);
		expect(restored[0]!.description).toBe("Read the contents of a file.\nSupports optional line ranges.");

		const undefinedPrompt = restoreToolDescriptions([tool], undefined);
		expect(undefinedPrompt[0]!.description).toBe("");
	});

	test("preserves existing schema descriptions and handles toJsonSchema conversion", () => {
		const toolWithConverter: Tool = {
			name: "read",
			description: "",
			parameters: {
				toJsonSchema: () => ({
					type: "object",
					properties: {
						path: { type: "string" },
						offset: { type: "number", description: "Converter offset desc." },
					},
					required: ["path"],
				}),
			},
		};

		const restored = restoreToolDescriptions([toolWithConverter], SAMPLE_FUNCTIONS_BLOCK);
		const mcp = toMcpTool(restored[0]!);
		expect(mcp.description).toBe("Read the contents of a file.\nSupports optional line ranges.");
		const props = getProps(mcp.inputSchema);
		expect(props.path?.description).toBe("Absolute or relative path to the file.");
		expect(props.offset?.description).toBe("Converter offset desc.");
		expect(mcp.inputSchema.required).toEqual(["path"]);
	});

	test("handles throwing toolToJsonSchema gracefully in toMcpTool", () => {
		const tool: Tool = {
			name: "read",
			description: "Read file",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "File path" },
				},
			},
		};

		const mcp = toMcpTool(tool, () => {
			throw new Error("conversion failed");
		});
		expect(mcp.name).toBe("read");
		expect(mcp.description).toBe("Read file");
		expect(getProps(mcp.inputSchema).path?.description).toBe("File path");
	});

	test("restores description for no-param and custom hyphenated wire-name tools", () => {
		const tools: readonly Tool[] = [
			{ name: "my-ping", description: "", parameters: { type: "object", properties: {} } },
		];
		const prompt = "namespace functions {\n// Health check ping.\ntype my-ping = () => any;\n}";
		const restored = restoreToolDescriptions(tools, prompt);
		expect(restored[0]!.description).toBe("Health check ping.");
		expect(tools[0]!.description).toBe("");
	});
	test("restores v19.8.10 inline signatures mixed with old format and rejects malformed ones", () => {
		const prompt = [
			"namespace functions {",
			"// Inline edit tool.",
			"type edit = (_: {",
			"// File input.",
			"input: string,",
			"raw?: string,",
			"// Nested options.",
			"opts?: {",
			"// Must not leak.",
			"tag: string,",
			"},",
			"});",
			"// No-param status check.",
			"type status = ();",
			"// Legacy format tool.",
			"type legacy = (_: {",
			"// Legacy arg.",
			"arg: string,",
			"}) => any;",
			"// Phantom tool not in input list.",
			"type phantom = ();",
			"// Bad return type.",
			"type bad_ret = (_: { x: string }) => string;",
			"// Trailing garbage.",
			"type bad_tail = (_: { x: string }) garbage;",
			"}",
		].join("\n");
		const tools: readonly Tool[] = [
			{
				name: "edit",
				description: "",
				parameters: { type: "object", properties: { input: { type: "string" }, raw: { type: "string" }, opts: { type: "object", properties: { tag: { type: "string" } } } } },
			},
			{ name: "status", description: "", parameters: { type: "object", properties: {} } },
			{ name: "legacy", description: "", parameters: { type: "object", properties: { arg: { type: "string" } } } },
			{ name: "bad_ret", description: "", parameters: { type: "object", properties: { x: { type: "string" } } } },
			{ name: "bad_tail", description: "", parameters: { type: "object", properties: { x: { type: "string" } } } },
		];
		const restored = restoreToolDescriptions(tools, prompt);
		expect(restored.map((t) => t.name)).toEqual(["edit", "status", "legacy", "bad_ret", "bad_tail"]);
		const editProps = getProps(restored[0]!.parameters);
		expect([restored[0]!.description, editProps.input?.description, editProps.raw?.description, editProps.opts?.description]).toEqual(["Inline edit tool.", "File input.", undefined, "Nested options."]);
		expect(restored[1]!.description).toBe("No-param status check.");
		expect([restored[2]!.description, getProps(restored[2]!.parameters).arg?.description]).toEqual(["Legacy format tool.", "Legacy arg."]);
		expect([restored[3]!.description, restored[4]!.description]).toEqual(["", ""]);
	});
});

test("projects hashline guidance for an OMP subagent without an inline catalog", () => {
	const definition = [
		'file_header: "[" filename "#" file_hash "]" LF',
		'file_hash: /[0-9A-F]{4}/',
		'put_hunk: "PUT " put_locator ":" LF body+',
		'cut_hunk: "CUT " cut_locator register? LF',
		'range: LID ".=" LID',
	].join("\n");
	const edit = {
		name: "edit",
		description: "",
		parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
		customFormat: { syntax: "lark" as const, definition },
	};
	const [tool] = restoreToolDescriptions([edit], ["Edit only the assigned file."]);
	const projected = toMcpTool(tool!);
	expect(projected.description).toMatch(/hashline/i);
	expect(projected.description).toContain("[PATH#TAG]");
	expect(getProps(projected.inputSchema).input?.description).toMatch(/PUT 3\.=3:\n\+/);
	expect(edit.description).toBe("");
	expect(getProps(edit.parameters).input?.description).toBeUndefined();
	const unrelated = { ...edit, customFormat: { syntax: "lark" as const, definition: 'start: "*** Begin Patch" LF' } };
	expect(toMcpTool(unrelated).description).toBe("");
	expect(getProps(toMcpTool(unrelated).inputSchema).input?.description).toBeUndefined();
});
