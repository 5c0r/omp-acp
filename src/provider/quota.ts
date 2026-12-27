import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { isPlainRecord } from "../config/schema";
import type { AcpUsageConfig } from "../types";

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

interface QuotaBucket {
	tier: string;
	window: "5h" | "7d";
	remainingFraction: number;
	resetsAt?: number;
}

/** Require a zone and check the original calendar date before applying its offset. */
function parseIsoReset(text: string): number | undefined {
	if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(text)) {
		return undefined;
	}
	const day = text.slice(0, 10);
	const calendar = new Date(`${day}T00:00:00Z`);
	if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) return undefined;
	const timestamp = Date.parse(text);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

/** Validate untrusted CLI output before projecting it. Ignore response text and session token counts. */
function decodeCommandJson(text: string): QuotaBucket[] | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isPlainRecord(raw) || raw.status !== "SUCCESS" || raw.num_turns !== 0) return null;
	const command = raw.command;
	if (!isPlainRecord(command) || command.name !== "usage" || !isPlainRecord(command.data)) return null;
	const groups = command.data.groups;
	if (!Array.isArray(groups)) return null;
	const buckets: QuotaBucket[] = [];
	for (const group of groups) {
		if (!isPlainRecord(group) || typeof group.name !== "string" || !Array.isArray(group.buckets)) return null;
		const tier = group.name.trim();
		if (!tier || tier.length > 128 || /[\p{Cc}\u2028\u2029]/u.test(tier)) return null;
		for (const item of group.buckets) {
			if (!isPlainRecord(item) || typeof item.window !== "string") return null;
			const window = item.window === "weekly" ? "7d" : item.window;
			if (window !== "5h" && window !== "7d") continue;
			const remainingFraction = item.remaining_fraction;
			if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction) ||
				remainingFraction < 0 || remainingFraction > 1) return null;
			const resetsAt = typeof item.reset_time === "string" ? parseIsoReset(item.reset_time) : undefined;
			if (item.reset_time !== undefined && resetsAt === undefined) return null;
			buckets.push({ tier, window, remainingFraction, resetsAt });
		}
	}
	return buckets;
}

// A loose Date.parse normalizes impossible dates and accepts local time without a zone.
function parseReset(text: string): number | undefined {
	const match = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}), (\d{2}):(\d{2}) UTC$/.exec(text);
	if (!match) return undefined;
	const [, month, day, year, hour, minute] = match;
	const monthIndex = MONTHS.indexOf(month);
	if (monthIndex < 0 || +hour > 23 || +minute > 59) return undefined;
	const date = new Date(Date.UTC(+year, monthIndex, +day, +hour, +minute));
	if (date.getUTCFullYear() !== +year || date.getUTCMonth() !== monthIndex || date.getUTCDate() !== +day) return undefined;
	return date.getTime();
}

function decodeMarkdown(text: string): QuotaBucket[] | null {
	const buckets: QuotaBucket[] = [];
	let inQuota = false;
	let tier: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		if (/^#{1,6}\s/.test(line)) {
			inQuota = /^### Quota(?: Limits)?\s*$/.test(line);
			tier = undefined;
			continue;
		}
		if (!inQuota || !line.trim()) continue;
		if (!line.startsWith(" ")) {
			tier = /^- \*\*([^*]{1,128})\*\*\s*$/.exec(line)?.[1].trim();
			if (tier && /[\p{Cc}\u2028\u2029]/u.test(tier)) return null;
			continue;
		}
		if (!tier) continue;
		const match = /^ +- \*\*([^*]{1,100}):\*\* (\d+(?:\.\d+)?)% remaining(?: \(resets ([^)]+)\))?\s*$/.exec(line)
			?? /^ +- ([^:]{1,100}) Limit Remaining: (\d+(?:\.\d+)?)%(?: \(resets ([^)]+)\))?\s*$/i.exec(line);
		if (!match) {
			if (line.includes("% remaining") || /limit remaining:/i.test(line)) return null;
			continue;
		}
		const [, label, percent, reset] = match;
		const remaining = Number(percent);
		if (remaining > 100) return null;
		let resetsAt: number | undefined;
		if (reset) {
			const local = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([A-Z]{2,6})$/.exec(reset);
			if (local) {
				const zones: Record<string, string> = { UTC: "Z", GMT: "Z", EET: "+02:00", EEST: "+03:00" };
				const offset = zones[local[3]];
				// Unknown abbreviations are ambiguous: retain the percentage without a guessed countdown.
				resetsAt = parseIsoReset(`${local[1]}T${local[2]}:00${offset ?? "Z"}`);
				if (resetsAt === undefined) return null;
				if (!offset) resetsAt = undefined;
			} else {
				resetsAt = parseReset(reset);
				if (resetsAt === undefined) return null;
			}
		}
		const weekly = /\b(weekly|7d)\b/i.test(label);
		if (!weekly && !/\b(five[ -]hour|5h|5[ -]hour)\b/i.test(label)) continue;
		buckets.push({ tier, window: weekly ? "7d" : "5h", remainingFraction: remaining / 100, resetsAt });
	}
	return buckets;
}

/** Both wire formats use the same scope, window and deduplication semantics. */
export function parseQuotaReport(provider: string, text: string, options: AcpUsageConfig): UsageReport | null {
	const buckets = options.format === "command-json" ? decodeCommandJson(text) : decodeMarkdown(text);
	if (!buckets?.length) return null;
	const limits: UsageLimit[] = [];
	const seen = new Set<string>();
	for (const { tier, window: windowId, remainingFraction, resetsAt } of buckets) {
		const weekly = windowId === "7d";
		const remaining = remainingFraction * 100;
		const window = {
			id: windowId,
			label: weekly ? "Weekly" : "Five hour",
			durationMs: (weekly ? 168 : 5) * 3_600_000,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		};
		const group = tier.toLowerCase();
		const sharedGroup = `${provider}:${group}:${window.id}`;
		if (seen.has(sharedGroup)) return null;
		seen.add(sharedGroup);
		const used = 100 - remaining;
		// OMP binds exhausted windows by tier/modelId, but collapses duplicate rows by sharedGroup.
		// Never set shared:true: that tells OMP this pool covers every model on the provider.
		const models = Object.hasOwn(options.modelGroups, group) ? options.modelGroups[group] : [undefined];
		for (const modelId of models) {
			limits.push({
				id: modelId ? `${sharedGroup}:${modelId}` : sharedGroup,
				label: tier,
				scope: { provider, tier, sharedGroup, windowId: window.id, ...(modelId ? { modelId } : {}) },
				window,
				amount: { unit: "percent", limit: 100, used, remaining, usedFraction: used / 100, remainingFraction },
				status: remaining === 0 ? "exhausted" : remaining <= 10 ? "warning" : "ok",
			});
		}
	}
	// OMP interprets an empty limits array as unlimited.
	return limits.length ? { provider, fetchedAt: Date.now(), limits } : null;
}
