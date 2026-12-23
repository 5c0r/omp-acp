export const DEFAULT_LATENCY_WINDOW_SIZE = 64;
const MAX_LATENCY_WINDOW_SIZE = 1024;

export const DIAGNOSTIC_STAGES = [
	"host.start",
	"host.dispose",
	"host.prompt",
	"host.prompt_cloak_match",
	"host.new_session",
	"host.load_session",
	"host.resume_session",
	"host.fork_session",
	"host.cancel",
	"host.mcp_start",
	"host.mcp_stop",
	"discovery.run",
	"discovery.probe",
	"discovery.join",
	"stream.request",
	"stream.complete",
	"config.reload",
	"other",
] as const;

export const DIAGNOSTIC_REASONS = [
	"reason.idle_timeout",
	"reason.prompt_timeout",
	"reason.startup_timeout",
	"reason.dispose_ephemeral",
	"reason.dispose_retained",
	"reason.dispose_reload",
	"reason.dispose_shutdown",
	"reason.dispose_error",
	"reason.stale_metadata",
	"reason.cancel",
	"reason.error",
	"reason.fallback",
] as const;

export const DIAGNOSTIC_ROUTES = [
	"route.delta",
	"route.resume",
	"route.load",
	"route.fork",
	"route.fresh_replay",
	"route.resolve_parked",
	"route.compaction_reconstruct",
	"route.resume_fallback",
	"route.fork_fallback",
	"route.compaction_completed",
	"route.checkpoint_capture",
] as const;

export type DiagnosticStage = (typeof DIAGNOSTIC_STAGES)[number];
export type DiagnosticReason = (typeof DIAGNOSTIC_REASONS)[number];
export type DiagnosticRoute = (typeof DIAGNOSTIC_ROUTES)[number];

export interface AcpDiagnosticsOptions {
	maxLatencySamples?: number;
}

interface LatencyWindow {
	samples: number[];
	head: number;
	count: number;
}

const STAGE_SET: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_STAGES);
const REASON_SET: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_REASONS);
const ROUTE_SET: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_ROUTES);

function normalizeWindowSize(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LATENCY_WINDOW_SIZE;
	const floored = Math.floor(value);
	if (floored <= 0) return DEFAULT_LATENCY_WINDOW_SIZE;
	return Math.min(floored, MAX_LATENCY_WINDOW_SIZE);
}

function pushSample(window: LatencyWindow, value: number, maxSamples: number): void {
	if (window.count < maxSamples) {
		window.samples.push(value);
		window.count += 1;
		return;
	}
	window.samples[window.head] = value;
	window.head = (window.head + 1) % maxSamples;
}

export class AcpDiagnostics {
	readonly #maxLatencySamples: number;
	readonly #eventCounts = new Map<DiagnosticStage, number>();
	readonly #latencyWindows = new Map<DiagnosticStage, LatencyWindow>();
	readonly #reasonCounts = new Map<DiagnosticReason, number>();
	readonly #routeCounts = new Map<DiagnosticRoute, number>();

	constructor(options: AcpDiagnosticsOptions = {}) {
		this.#maxLatencySamples = normalizeWindowSize(options.maxLatencySamples);
	}

	record(stage: string, durationMs?: number): void {
		if (typeof stage === "string" && REASON_SET.has(stage)) {
			const reason = stage as DiagnosticReason;
			this.#reasonCounts.set(reason, (this.#reasonCounts.get(reason) ?? 0) + 1);
			return;
		}
		if (typeof stage === "string" && ROUTE_SET.has(stage)) {
			const route = stage as DiagnosticRoute;
			this.#routeCounts.set(route, (this.#routeCounts.get(route) ?? 0) + 1);
			return;
		}

		const bucket: DiagnosticStage = typeof stage === "string" && STAGE_SET.has(stage) ? (stage as DiagnosticStage) : "other";
		this.#eventCounts.set(bucket, (this.#eventCounts.get(bucket) ?? 0) + 1);

		if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
			let window = this.#latencyWindows.get(bucket);
			if (!window) {
				window = { samples: [], head: 0, count: 0 };
				this.#latencyWindows.set(bucket, window);
			}
			pushSample(window, durationMs === 0 ? 0 : durationMs, this.#maxLatencySamples);
		}
	}

	summary(): string {
		const events: string[] = [];
		const latency: string[] = [];
		for (const stage of DIAGNOSTIC_STAGES) {
			const count = this.#eventCounts.get(stage);
			if (count !== undefined && count > 0) {
				events.push(`${stage}=${count}`);
			}
			const window = this.#latencyWindows.get(stage);
			if (window !== undefined && window.count > 0) {
				let sum = 0;
				let max = 0;
				for (let i = 0; i < window.count; i++) {
					const sample = window.samples[i]!;
					sum += sample;
					if (sample > max) max = sample;
				}
				const avg = Math.round(sum / window.count);
				latency.push(`${stage}(n=${window.count},avg=${avg}ms,max=${Math.round(max)}ms)`);
			}
		}

		const reasons: string[] = [];
		for (const reason of DIAGNOSTIC_REASONS) {
			const count = this.#reasonCounts.get(reason);
			if (count !== undefined && count > 0) {
				reasons.push(`${reason}=${count}`);
			}
		}

		const routes: string[] = [];
		for (const route of DIAGNOSTIC_ROUTES) {
			const count = this.#routeCounts.get(route);
			if (count !== undefined && count > 0) {
				routes.push(`${route}=${count}`);
			}
		}

		const eventsPart = events.length > 0 ? events.join(", ") : "none";
		const latencyPart = latency.length > 0 ? latency.join(", ") : "none";
		const reasonsPart = reasons.length > 0 ? reasons.join(", ") : "none";
		const routesPart = routes.length > 0 ? routes.join(", ") : "none";
		return `events: ${eventsPart}; latency: ${latencyPart}; reasons: ${reasonsPart}; routes: ${routesPart}`;
	}
}
