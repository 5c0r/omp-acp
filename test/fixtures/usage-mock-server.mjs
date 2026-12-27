import * as fs from "node:fs";

const scenario = JSON.parse(process.env.MOCK_SCENARIO ?? "{}");

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendUpdate(sessionId, update) {
	send({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update },
	});
}

function recordEvent(event) {
	if (!scenario.eventLogPath) return;
	try {
		fs.appendFileSync(scenario.eventLogPath, `${JSON.stringify({ ...event, t: Date.now() })}\n`, "utf8");
	} catch {
		// ignore log errors during shutdown/cleanup
	}
}

function recordLifecycle(event) {
	if (!scenario.lifecycleLogPath) return;
	try {
		fs.appendFileSync(
			scenario.lifecycleLogPath,
			`${JSON.stringify({ ...event, pid: process.pid, t: Date.now() })}\n`,
			"utf8",
		);
	} catch {
		// ignore log errors during shutdown/cleanup
	}
}

function getScenario() {
	if (!scenario.overridePath) return scenario;
	try {
		const raw = fs.readFileSync(scenario.overridePath, "utf8");
		const override = JSON.parse(raw);
		if (override && typeof override === "object" && !Array.isArray(override)) {
			return { ...scenario, ...override };
		}
	} catch {
		// fall back to base scenario when override file is absent or unreadable
	}
	return scenario;
}

function scheduleReply(fn, delayMs) {
	if (delayMs > 0) {
		const timer = setTimeout(fn, delayMs);
		timer.unref?.();
	} else {
		fn();
	}
}

function scheduleUsage(sessionId, spec) {
	if (!spec) return;
	const list = Array.isArray(spec) ? spec : [spec];
	for (const item of list) {
		const emit = () => {
			if (item.rawUpdate) {
				sendUpdate(item.sessionId ?? sessionId, item.rawUpdate);
			} else {
				sendUpdate(item.sessionId ?? sessionId, {
					sessionUpdate: "usage_update",
					...(item.size !== undefined ? { size: item.size } : {}),
					...(item.used !== undefined ? { used: item.used } : {}),
				});
			}
			recordEvent({ event: "usage_sent", size: item.size, sessionId: item.sessionId ?? sessionId });
		};
		const delayMs = item.delayMs ?? 0;
		if (delayMs > 0) {
			setTimeout(emit, delayMs);
		} else {
			emit();
		}
	}
}

const sessionId = scenario.sessionId ?? "s-usage";

if (scenario.lifecycleLogPath || scenario.exitOnStdinEnd) {
	recordLifecycle({ event: "spawn" });
	process.stdin.on("end", () => {
		recordLifecycle({ event: "stdin_end" });
		if (scenario.exitOnStdinEnd) {
			process.exit(0);
		}
	});
	process.on("SIGTERM", () => {
		recordLifecycle({ event: "sigterm" });
		process.exit(0);
	});
	process.on("exit", code => {
		recordLifecycle({ event: "exit", code });
	});
}

process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", chunk => {
	buf += chunk;
	let nl;
	while ((nl = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		recordEvent({ event: "rpc", method: msg.method, params: msg.params });

		const current = getScenario();
		const activeSessionId = current.sessionId ?? sessionId;

		if (msg.method === "initialize") {
			scheduleReply(() => {
				if (current.initializeError) {
					send({ jsonrpc: "2.0", id: msg.id, error: current.initializeError });
					return;
				}
				send({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: 1,
						agentInfo: current.agentInfo ?? { name: "mock-usage", version: "1.0.0" },
						agentCapabilities: current.agentCapabilities ?? { sessionCapabilities: { close: {} } },
					},
				});
			}, current.initializeDelayMs ?? 0);
		} else if (msg.method === "session/new") {
			scheduleReply(() => {
				if (current.sessionNewError) {
					send({ jsonrpc: "2.0", id: msg.id, error: current.sessionNewError });
					return;
				}
				if (current.initialUsageBeforeResponse) {
					scheduleUsage(activeSessionId, current.initialUsage);
				}
				send({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						sessionId: activeSessionId,
						...(current.availableCommands ? { availableCommands: current.availableCommands } : {}),
						...(current.configOptions ? { configOptions: current.configOptions } : {}),
						...(current.models ? { models: current.models } : {}),
					},
				});
				if (!current.initialUsageBeforeResponse) {
					scheduleUsage(activeSessionId, current.initialUsage);
				}
			}, current.sessionNewDelayMs ?? 0);
		} else if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
			if (current.unsupportedSwitch) {
				send({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32601, message: "Method not found" },
				});
				continue;
			}
			const targetModel =
				msg.method === "session/set_config_option" ? msg.params?.value : msg.params?.modelId;
			const behavior = current.switchBehaviors?.[targetModel] ?? {};
			if (behavior.usageBeforeResponse && behavior.usage) {
				scheduleUsage(activeSessionId, behavior.usage);
			}
			if (behavior.error) {
				send({
					jsonrpc: "2.0",
					id: msg.id,
					error: behavior.error,
				});
				if (!behavior.usageBeforeResponse && behavior.usage) {
					scheduleUsage(activeSessionId, behavior.usage);
				}
				continue;
			}
			const reply = () => {
				send({ jsonrpc: "2.0", id: msg.id, result: behavior.result ?? {} });
				if (!behavior.usageBeforeResponse && behavior.usage) {
					scheduleUsage(activeSessionId, behavior.usage);
				}
			};
			if (behavior.responseDelayMs > 0) {
				setTimeout(reply, behavior.responseDelayMs);
			} else {
				reply();
			}
		} else if (msg.method === "session/prompt") {
			if (current.promptReplyText !== undefined) {
				const id = msg.params?.sessionId ?? activeSessionId;
				if (current.promptUpdates) scheduleUsage(id, current.promptUpdates);
				scheduleReply(() => {
					sendUpdate(id, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: String(current.promptReplyText) },
					});
					send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: current.promptStopReason ?? "end_turn" } });
				}, current.promptDelayMs ?? 0);
				continue;
			}
			recordEvent({ event: "unexpected_prompt", params: msg.params });
			send({
				jsonrpc: "2.0",
				id: msg.id,
				error: { code: -32603, message: "session/prompt must not be called during discovery" },
			});
		} else if (msg.method === "session/close") {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	}
});
