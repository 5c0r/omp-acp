import * as fs from "node:fs";

const baseScenario = JSON.parse(process.env.RECOVERY_SCENARIO ?? "{}");
let sessionSeq = 0;
let promptSeq = 0;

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

function getScenario() {
	if (!baseScenario.overridePath) return baseScenario;
	try {
		const raw = fs.readFileSync(baseScenario.overridePath, "utf8");
		const override = JSON.parse(raw);
		if (override && typeof override === "object" && !Array.isArray(override)) {
			return { ...baseScenario, ...override };
		}
	} catch {
		// Fall back to base scenario when override file is absent.
	}
	return baseScenario;
}

function recordRpc(msg) {
	if (!baseScenario.rpcLogPath) return;
	try {
		fs.appendFileSync(
			baseScenario.rpcLogPath,
			`${JSON.stringify({ pid: process.pid, method: msg.method, id: msg.id, params: msg.params })}\n`,
			"utf8",
		);
	} catch {
		// Ignore log errors during shutdown.
	}
}

function emitUpdateEntry(defaultSessionId, entry) {
	if (!entry || typeof entry !== "object") return;
	const targetSessionId = entry.sessionId ?? defaultSessionId;
	const update = entry.update ?? entry;
	sendUpdate(targetSessionId, update);
}

process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("end", () => {
	process.exit(0);
});
process.stdin.on("data", chunk => {
	buf += chunk;
	let nl;
	while ((nl = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		recordRpc(msg);

		const current = getScenario();
		const params = msg.params ?? {};

		if (msg.method === "initialize") {
			if (current.initializeError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.initializeError });
				continue;
			}
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentInfo: { name: "recovery-mock", version: "1.0.0" },
					agentCapabilities: current.agentCapabilities ?? { sessionCapabilities: { close: {} } },
				},
			});
		} else if (msg.method === "session/new") {
			if (current.rejectMeta && params._meta) {
				send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unsupported metadata" } });
				continue;
			}
			if (current.sessionNewError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.sessionNewError });
				continue;
			}
			const sessionId = current.nextSessionId ?? `${current.sessionIdPrefix ?? "s"}-${++sessionSeq}`;
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId,
					...(current.configOptions ? { configOptions: current.configOptions } : {}),
				},
			});
		} else if (msg.method === "session/resume") {
			if (current.resumeDrop) {
				process.exit(1);
			}
			if (current.resumeHang) {
				continue;
			}
			if (current.resumeError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.resumeError });
				continue;
			}
			send({ jsonrpc: "2.0", id: msg.id, result: current.resumeResult ?? {} });
		} else if (msg.method === "session/load") {
			if (current.loadDrop) {
				process.exit(1);
			}
			if (current.loadHang) {
				continue;
			}
			if (current.loadError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.loadError });
				continue;
			}
			send({ jsonrpc: "2.0", id: msg.id, result: current.loadResult ?? {} });
		} else if (msg.method === "session/fork") {
			if (current.forkDrop) {
				process.exit(1);
			}
			if (current.forkHang) {
				continue;
			}
			if (current.forkError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.forkError });
				continue;
			}
			const childSessionId = current.forkSessionId ?? `${params.sessionId ?? "s"}-fork`;
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: childSessionId,
					...(current.configOptions ? { configOptions: current.configOptions } : {}),
				},
			});
		} else if (msg.method === "session/close") {
			if (current.closeError) {
				send({ jsonrpc: "2.0", id: msg.id, error: current.closeError });
				continue;
			}
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		} else if (msg.method === "session/set_config_option" || msg.method === "session/set_model" || msg.method === "session/set_mode") {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		} else if (msg.method === "session/prompt") {
			const idx = promptSeq++;
			const script =
				current.promptScript ??
				(Array.isArray(current.promptScripts) ? current.promptScripts[idx] : undefined) ??
				{};
			const targetSessionId = String(params.sessionId ?? "");
			if (script.drop) {
				process.exit(1);
			}
			if (script.hang) {
				continue;
			}
			if (Array.isArray(script.updates)) {
				for (const entry of script.updates) {
					emitUpdateEntry(targetSessionId, entry);
				}
			}
			if (script.error) {
				send({ jsonrpc: "2.0", id: msg.id, error: script.error });
				continue;
			}
			if (script.text !== null) {
				sendUpdate(targetSessionId, {
					sessionUpdate: "agent_message_chunk",
					...(script.messageId ? { messageId: script.messageId } : {}),
					content: { type: "text", text: script.text ?? `reply-${idx + 1}` },
				});
			}
			if (Array.isArray(script.afterChunkUpdates)) {
				for (const entry of script.afterChunkUpdates) {
					emitUpdateEntry(targetSessionId, entry);
				}
			}
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { stopReason: script.stopReason ?? "end_turn" },
			});
			if (Array.isArray(script.postUpdates)) {
				for (const entry of script.postUpdates) {
					emitUpdateEntry(targetSessionId, entry);
				}
			}
		} else if (msg.id !== undefined) {
			send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
		}
	}
});
