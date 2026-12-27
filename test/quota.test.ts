import { expect, test } from "bun:test";
import { parseServerConfigPartial } from "../src/config/schema";
import { parseQuotaReport } from "../src/provider/quota";

const bucket = { window: "weekly", remaining_fraction: 0.125, reset_time: "2032-02-29T23:59:59.987654Z" };
const envelope = (buckets: unknown[]) => ({
	status: "SUCCESS", num_turns: 0,
	command: { name: "usage", data: { groups: [{ name: "Test pool", buckets }] } },
});

test("command-json validates the entire usage envelope and rejects accidental model turns", () => {
	const parsed = parseServerConfigPartial({ usage: { enabled: true, format: "command-json", args: ["usage", "--json"] } });
	expect(parsed.ok).toBe(true);
	if (!parsed.ok) throw new Error(parsed.error);
	const options = parsed.value.usage!;
	const good = envelope([bucket]);
	const report = parseQuotaReport("demo", JSON.stringify(good), options);
	expect(report?.limits[0].window?.resetsAt).toBe(Date.UTC(2032, 1, 29, 23, 59, 59, 987));
	expect(report?.limits[0].amount.remaining).toBe(12.5);
	for (const value of [
		null, [], { usage: { total_tokens: 800 } }, { ...good, status: "ERROR" }, { ...good, num_turns: 1 },
		{ ...good, command: { ...good.command, name: "other" } },
		{ ...good, command: { name: "usage", data: { groups: [null] } } },
		envelope([]), envelope([bucket, bucket]), envelope([{ window: "5h" }]), envelope([null]),
		...[-1, 1.01, "0.5", null, true].map(remaining_fraction => envelope([{ ...bucket, remaining_fraction }])),
		...["2031-02-29T23:59:59Z", "2031-04-31T23:59:59Z", "2031-04-01T10:00:00", "tomorrow", 0]
			.map(reset_time => envelope([{ ...bucket, reset_time }])),
	]) {
		expect(parseQuotaReport("demo", JSON.stringify(value), options)).toBeNull();
	}
	expect(parseQuotaReport("demo", "not JSON", options)).toBeNull();
});
