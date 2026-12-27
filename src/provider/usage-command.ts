import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { globalProcessReaper, killProcessTree } from "../acp/client";
import { resolveLaunchSpec } from "../config/interpolate";
import type { AcpServerConfig, AcpUsageConfig } from "../types";
import { parseQuotaReport } from "./quota";

/** A dedicated usage command replaces the ACP arguments. It never falls back to a prompt. */
export async function probeCommandQuota(
	id: string, config: AcpServerConfig, agentDir: string,
	usage: Extract<AcpUsageConfig, { format: "command-json" }>, signal: AbortSignal,
): Promise<UsageReport | string> {
	const launch = resolveLaunchSpec(id, { ...config, args: usage.args }, { agentDir });
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-quota-"));
	try {
		signal.throwIfAborted();
		const child = spawn(launch.command, launch.args, {
			cwd, env: launch.env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"],
		});
		const pid = child.pid;
		if (pid !== undefined) globalProcessReaper.track(pid);
		const done = Promise.withResolvers<number | null>();
		const chunks: Buffer[] = [];
		let size = 0;
		const stop = () => {
			if (pid !== undefined) killProcessTree(pid, "SIGKILL");
			child.stdout?.destroy?.();
		};
		try {
			child.once("error", () => done.resolve(null));
			child.once("close", code => done.resolve(code));
			child.stdout?.on("error", stop);
			child.stdout?.on("data", data => {
				const chunk = typeof data === "string" ? Buffer.from(data) : data;
				size += chunk.length;
				if (size > 64 * 1024) stop();
				else chunks.push(chunk);
			});
			signal.addEventListener("abort", stop, { once: true });
			const code = await done.promise;
			if (signal.aborted) return "timed out";
			if (size > 64 * 1024) return "oversized quota reply";
			if (code !== 0) return "quota command failed";
			const text = Buffer.concat(chunks).toString("utf8");
			return parseQuotaReport(id, text, usage) ?? "invalid or unavailable quota JSON";
		} finally {
			signal.removeEventListener("abort", stop);
			if (pid !== undefined) globalProcessReaper.untrack(pid);
		}
	} finally {
		await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
	}
}
