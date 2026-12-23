import type { PromptCloakConfig, PromptCloakRule } from "../types";

export interface PromptCloakResult {
	text: string;
	matched: string[];
}

export type PromptCloakMatcher = (text: string) => PromptCloakResult;

export function normalizePhrase(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function compilePromptCloak(config: PromptCloakConfig | undefined): PromptCloakMatcher | undefined {
	if (!config?.enabled || config.rules.length === 0) {
		return undefined;
	}

	const byNormalized = new Map<string, { rule: PromptCloakRule; normalized: string; index: number }>();
	for (let i = 0; i < config.rules.length; i++) {
		const rule = config.rules[i]!;
		const normalized = normalizePhrase(rule.phrase);
		if (!normalized || byNormalized.has(normalized)) {
			continue;
		}
		byNormalized.set(normalized, { rule, normalized, index: i });
	}

	if (byNormalized.size === 0) {
		return undefined;
	}

	const entries = [...byNormalized.values()].sort(
		(a, b) => b.normalized.length - a.normalized.length || a.index - b.index,
	);
	const rules = entries.map((entry) => entry.rule);
	const pattern = entries
		.map((entry) =>
			`(${entry.rule.phrase.trim().split(/\s+/).map((part: string) => RegExp.escape(part)).join("\\s+")})`
		)
		.join("|");
	const regex = new RegExp(pattern, "gi");

	return (text: string): PromptCloakResult => {
		const matched: string[] = [];
		const seen = new Set<string>();
		const next = text.replace(regex, (match, ...args) => {
			for (let i = 0; i < rules.length; i++) {
				if (args[i] !== undefined) {
					const rule = rules[i]!;
					if (!seen.has(rule.id)) {
						seen.add(rule.id);
						matched.push(rule.id);
					}
					return rule.replacement;
				}
			}
			return match;
		});
		return { text: next, matched };
	};
}
