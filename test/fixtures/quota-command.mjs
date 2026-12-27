import { appendFileSync, watch } from "node:fs";

const scenario = JSON.parse(process.env.MOCK_SCENARIO);
if (process.argv.slice(2).join(" ") !== "usage --json") process.exit(2);
appendFileSync(scenario.eventLogPath, JSON.stringify({
	event: "usage-json", pid: process.pid, params: { cwd: process.cwd() },
}) + "\n");

if (scenario.mode === "hang") {
	// Keep the fixture alive until the owner's cancellation terminates it.
	watch(process.cwd(), () => { });
} else if (scenario.mode === "oversized") {
	process.stdout.write(" ".repeat(128 * 1024));
} else if (scenario.mode === "malformed") {
	process.stdout.write("private-account-data");
} else {
	if (scenario.mode === "failed") {
		process.stderr.write("private-account-data");
		process.exitCode = 1;
	}
	process.stdout.write(JSON.stringify(scenario.quotaJson ?? {
		status: "SUCCESS", num_turns: 0,
		command: { name: "usage", data: { groups: [{ name: "Pool", buckets: [{ window: "5h", remaining_fraction: 1 }] }] } },
	}));
}
