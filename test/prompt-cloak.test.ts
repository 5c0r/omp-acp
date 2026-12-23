import { describe, expect, test } from "bun:test";
import { compilePromptCloak, normalizePhrase } from "../src/session/prompt-cloak";
import type { PromptCloakConfig } from "../src/types";

describe("normalizePhrase", () => {
	test("trims, collapses whitespace including tabs/newlines, and lowercases", () => {
		expect(normalizePhrase("  Alpha\t\tBeta\r\n  Gamma  ")).toBe("alpha beta gamma");
	});

	test("preserves punctuation and Unicode characters", () => {
		expect(normalizePhrase("  Café (v2.0) — $100  ")).toBe("café (v2.0) — $100");
	});
});

describe("compilePromptCloak", () => {
	test("returns undefined when config is undefined, disabled, or has no usable rules", () => {
		expect(compilePromptCloak(undefined)).toBeUndefined();
		expect(
			compilePromptCloak({
				enabled: false,
				rules: [{ id: "r1", phrase: "hello", replacement: "world" }],
			}),
		).toBeUndefined();
		expect(compilePromptCloak({ enabled: true, rules: [] })).toBeUndefined();
		expect(
			compilePromptCloak({
				enabled: true,
				rules: [{ id: "blank", phrase: " \t\n ", replacement: "x" }],
			}),
		).toBeUndefined();
	});

	test("prefers longest normalized phrase over shorter overlap regardless of config order", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [
				{ id: "short", phrase: "alpha beta", replacement: "S" },
				{ id: "long", phrase: "alpha beta gamma", replacement: "L" },
				{ id: "mid", phrase: "beta gamma", replacement: "M" },
			],
		});
		expect(cloak).toBeDefined();
		expect(cloak!("alpha beta gamma and alpha beta and beta gamma")).toEqual({
			text: "L and S and M",
			matched: ["long", "short", "mid"],
		});
	});

	test("breaks equal normalized phrase ties by config order", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [
				{ id: "first", phrase: "Hello   World", replacement: "ONE" },
				{ id: "second", phrase: "hello\tworld", replacement: "TWO" },
			],
		});
		expect(cloak!("hello world")).toEqual({
			text: "ONE",
			matched: ["first"],
		});
	});

	test("handles repetitions with single-pass non-recursive replacement and distinct IDs in encounter order", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [
				{ id: "a", phrase: "foo", replacement: "bar" },
				{ id: "b", phrase: "bar", replacement: "foo baz" },
			],
		});
		expect(cloak!("bar foo bar foo")).toEqual({
			text: "foo baz bar foo baz bar",
			matched: ["b", "a"],
		});
	});

	test("matches flexible whitespace (tabs/newlines) and mixed case", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [{ id: "ws", phrase: "keep this phrase", replacement: "REPLACED" }],
		});
		expect(cloak!("Keep\tTHIS\r\n  phrase.")).toEqual({
			text: "REPLACED.",
			matched: ["ws"],
		});
	});

	test("escapes punctuation and regex metacharacters literally", () => {
		const phrase = "a.b*c+d?e^f$g(h)[i]{j}|k\\l";
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [{ id: "meta", phrase, replacement: "OK" }],
		});
		expect(cloak!("prefix aXb*c+d?e^f$g(h)[i]{j}|k\\l suffix")).toEqual({
			text: "prefix aXb*c+d?e^f$g(h)[i]{j}|k\\l suffix",
			matched: [],
		});
		expect(cloak!(`prefix ${phrase} suffix`)).toEqual({
			text: "prefix OK suffix",
			matched: ["meta"],
		});
	});

	test("inserts dollar sequences in replacements literally", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [{ id: "dollar", phrase: "price token", replacement: "$& $$ $1 $` $'" }],
		});
		expect(cloak!("before price token after")).toEqual({
			text: "before $& $$ $1 $` $' after",
			matched: ["dollar"],
		});
	});

	test("handles Unicode phrases and casefold mismatches without throwing or altering unrelated text", () => {
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [
				{ id: "cafe", phrase: "café crème", replacement: "espresso" },
				{ id: "sharp", phrase: "straße", replacement: "street" },
				{ id: "kelvin", phrase: "kelvin", replacement: "K" },
				{ id: "dotted-i", phrase: "istanbul", replacement: "IST" },
			],
		});
		// Kelvin sign (U+212A) and dotted capital I (U+0130) can cause casefold mismatches under /i
		expect(() => cloak!("CAFÉ\nCRÈME Kelvin İstanbul straße — 日本語 🚀")).not.toThrow();
		const res = cloak!("CAFÉ\nCRÈME straße — 日本語 🚀");
		expect(res).toEqual({
			text: "espresso street — 日本語 🚀",
			matched: ["cafe", "sharp"],
		});
	});

	test("returns input unchanged with empty matched array when nothing matches", () => {
		const input = "Unrelated text with punctuation! And Unicode: résumé — 42.";
		const cloak = compilePromptCloak({
			enabled: true,
			rules: [{ id: "miss", phrase: "absent phrase", replacement: "NO" }],
		});
		expect(cloak!(input)).toEqual({
			text: input,
			matched: [],
		});
	});

	test("is unaffected by later mutations to the config object or rules array", () => {
		const config: PromptCloakConfig = {
			enabled: true,
			rules: [{ id: "orig", phrase: "secret phrase", replacement: "CLEAN" }],
		};
		const cloak = compilePromptCloak(config)!;
		config.enabled = false;
		(config.rules as unknown as Array<{ id: string; phrase: string; replacement: string }>).length = 0;
		expect(cloak("secret phrase")).toEqual({
			text: "CLEAN",
			matched: ["orig"],
		});
	});
});
