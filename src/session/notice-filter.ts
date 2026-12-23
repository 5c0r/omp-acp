/**
 * Some ACP agents (agy among them) retry upstream quota failures themselves and
 * report the outcome as ordinary message text — a "⚠ API error (attempt N): …"
 * retry line, or one final "⚠ <error>" line before ending the turn normally.
 * Streamed as-is, omp sees a successful reply and never retries or walks its
 * fallback chain. This filter withholds lines that are, or may still become,
 * such notices so a quota failure can surface as a 429 before any text commits.
 */

/** A single trailing "⚠ <detail>" line that ends a turn. */
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
/** An agent's own retry attempt, anchored so prose mentioning an API error stays text. */
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
/** A trailing warning line, withheld until the turn either continues past it or ends on it. */
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;
const QUOTA_EXHAUSTED =
	/\b(?:RESOURCE_EXHAUSTED|ResourceExhausted)\b|\b(?:code|HTTP)\s+429\b|\bquota (?:reached|exceeded|exhausted)\b|\busage limit (?:reached|exceeded)\b|\brate.?limit(?:ed)?\b|\bResource has been exhausted\b|\btoo many requests\b/i;
const HARD_QUOTA_LIMIT =
	/\busage limit (?:reached|exceeded)\b|\bquota (?:reached|exceeded|exhausted)\b|\b\d+[- ]?(?:hour|hr|day|week|month)\b[^\n]{0,40}\blimit\b/i;
const GENERIC_RESOURCE_EXHAUSTED = /\bResource has been exhausted\s*\(e\.g\.\s*check quota\)\.?/i;

export function isQuotaExhaustedDetail(detail: string): boolean {
	return QUOTA_EXHAUSTED.test(detail);
}

export function isHardQuotaDetail(detail: string): boolean {
	return HARD_QUOTA_LIMIT.test(detail);
}

export function isGenericResourceExhaustedDetail(detail: string): boolean {
	return (
		GENERIC_RESOURCE_EXHAUSTED.test(detail) &&
		!isHardQuotaDetail(detail) &&
		!/\b(?:resets?\s+in|upgrade your subscription)\b/i.test(detail)
	);
}

export type NoticeStreamKind = "text" | "thinking";

export interface NoticeChunk {
	kind: NoticeStreamKind;
	text: string;
}

export interface NoticeResult {
	/** Output safe to stream now, in order. */
	visible: NoticeChunk[];
	/** Set when the agent reported quota exhaustion; the turn should fail with a 429. */
	quotaDetail?: string;
}

function quotaDetail(notice: RegExp, text: string): string | undefined {
	const detail = notice.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

/** True while an unterminated line is a prefix of, or an unfinished, retry notice. */
function mayBecomeRetryNotice(line: string): boolean {
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

export class AgentNoticeFilter {
	#held: NoticeChunk | undefined;

	push(kind: NoticeStreamKind, chunk: string): NoticeResult {
		const visible: NoticeChunk[] = [];
		if (this.#held && this.#held.kind !== kind) {
			visible.push(this.#held);
			this.#held = undefined;
		}
		const text = (this.#held?.text ?? "") + chunk;
		this.#held = undefined;

		const retryDetail = quotaDetail(RETRY_NOTICE, text);
		if (retryDetail) return { visible, quotaDetail: retryDetail };

		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		const cut = Math.min(retryStart, TRAILING_WARNING.exec(text)?.index ?? text.length);
		if (cut < text.length) this.#held = { kind, text: text.slice(cut) };
		if (cut > 0) visible.push({ kind, text: text.slice(0, cut) });
		return { visible };
	}

	/** The turn continued past the held text (e.g. a tool batch): it is ordinary output. */
	release(): NoticeChunk[] {
		const held = this.#held;
		this.#held = undefined;
		return held ? [held] : [];
	}

	/** The turn ended: a held final notice reporting quota exhaustion becomes the turn's error. */
	end(): NoticeResult {
		const held = this.#held;
		this.#held = undefined;
		if (!held) return { visible: [] };
		const detail = quotaDetail(FINAL_NOTICE, held.text);
		return detail ? { visible: [], quotaDetail: detail } : { visible: [held] };
	}
}
