import { describe, expect, test } from "bun:test";
import { AcpDiagnostics, DEFAULT_LATENCY_WINDOW_SIZE, DIAGNOSTIC_REASONS, DIAGNOSTIC_STAGES } from "../src/diagnostics";

describe("AcpDiagnostics", () => {
	test("empty instance returns compact summary without throwing", () => {
		const diagnostics = new AcpDiagnostics();
		const text = diagnostics.summary();
		expect(typeof text).toBe("string");
		expect(text.length).toBeGreaterThan(0);
		expect(text).toContain("events: none");
		expect(text).toContain("latency: none");
		expect(text).toContain("reasons: none");
	});

	test("records allowlisted stages, separate latency stats, and separate reason counts", () => {
		const diagnostics = new AcpDiagnostics();
		diagnostics.record("host.start", 120);
		diagnostics.record("host.start", 80);
		diagnostics.record("host.prompt");
		diagnostics.record("discovery.join", 30);
		diagnostics.record("reason.idle_timeout", 75);
		diagnostics.record("reason.idle_timeout");
		diagnostics.record("reason.dispose_ephemeral");

		const text = diagnostics.summary();
		expect(text).toContain("host.start=2");
		expect(text).toContain("host.prompt=1");
		expect(text).toContain("discovery.join=1");
		expect(text).toContain("discovery.join(n=1,avg=30ms,max=30ms)");
		expect(text).toContain("host.start(n=2,avg=100ms,max=120ms)");
		expect(text).not.toContain("host.prompt(");
		expect(text).toContain("reason.idle_timeout=2");
		expect(text).toContain("reason.dispose_ephemeral=1");
		expect(text).not.toContain("reason.idle_timeout(");
		expect(text).not.toContain("events: reason.");
	});

	test("never emits dynamic, user, private, or prototype-key stage names", () => {
		const diagnostics = new AcpDiagnostics();
		const secrets = [
			"user-secret-prompt-alpha",
			"/Users/alice/private/api-key.txt",
			"bearer-token-987654",
			"__proto__",
			"constructor",
			"toString",
		];
		for (const secret of secrets) {
			diagnostics.record(secret, 42);
		}

		const text = diagnostics.summary();
		for (const secret of secrets) {
			expect(text).not.toContain(secret);
		}
		expect(text).toContain(`other=${secrets.length}`);
		expect(text).toContain(`other(n=${secrets.length},avg=42ms,max=42ms)`);
	});

	test("ignores invalid durations for latency window while counting events", () => {
		const diagnostics = new AcpDiagnostics();
		diagnostics.record("discovery.run", Number.NaN);
		diagnostics.record("discovery.run", Number.POSITIVE_INFINITY);
		diagnostics.record("discovery.run", Number.NEGATIVE_INFINITY);
		diagnostics.record("discovery.run", -25);
		diagnostics.record("discovery.run", 50);

		const text = diagnostics.summary();
		expect(text).toContain("discovery.run=5");
		expect(text).toContain("discovery.run(n=1,avg=50ms,max=50ms)");
	});

	test("keeps latency window bounded and evicts old spikes", () => {
		const diagnostics = new AcpDiagnostics({ maxLatencySamples: 4 });
		diagnostics.record("stream.request", 9999);
		diagnostics.record("stream.request", 10);
		diagnostics.record("stream.request", 20);
		diagnostics.record("stream.request", 30);
		diagnostics.record("stream.request", 40);

		const text = diagnostics.summary();
		expect(text).toContain("stream.request=5");
		expect(text).toContain("stream.request(n=4,avg=25ms,max=40ms)");
		expect(text).not.toContain("9999");
	});

	test("stays bounded under many unique dynamic inputs", () => {
		const diagnostics = new AcpDiagnostics();
		for (let i = 0; i < 2000; i++) {
			diagnostics.record(`dynamic-user-input-${i}-secret`, i);
		}

		const text = diagnostics.summary();
		expect(text).toContain("other=2000");
		expect(text).toContain(`n=${DEFAULT_LATENCY_WINDOW_SIZE}`);
		expect(text).not.toContain("dynamic-user-input-");
		expect(text.length).toBeLessThan(2048);
	});

	test("exports fixed allowlists containing expected stage and reason categories", () => {
		expect(DIAGNOSTIC_STAGES).toContain("host.start");
		expect(DIAGNOSTIC_STAGES).toContain("host.dispose");
		expect(DIAGNOSTIC_STAGES).toContain("discovery.run");
		expect(DIAGNOSTIC_STAGES).toContain("discovery.join");
		expect(DIAGNOSTIC_STAGES).toContain("other");
		expect(DIAGNOSTIC_REASONS).toContain("reason.idle_timeout");
		expect(DIAGNOSTIC_REASONS).toContain("reason.stale_metadata");
		expect(DIAGNOSTIC_REASONS).toContain("reason.error");
	});
});
