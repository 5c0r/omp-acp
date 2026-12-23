import * as net from "node:net";

const socketPath = process.env.OMP_ACP_SOCK;
const token = process.env.OMP_ACP_TOKEN;

if (!socketPath || !token) {
	process.stderr.write("omp-acp stdio-relay requires OMP_ACP_SOCK and OMP_ACP_TOKEN\n");
	process.exit(1);
}

const socket = net.createConnection({ path: socketPath });
const stdinDecoder = new TextDecoder();
const sockDecoder = new TextDecoder();

let connected = false;
let stdinEnded = false;
let stdinBuffer = "";
let sockBuffer = "";
const preConnectQueue: string[] = [];

function shutdown(code: number): void {
	try {
		socket.destroy?.();
	} catch {
		// Ignore teardown errors.
	}
	process.exit(code);
}

function forwardLine(line: string): void {
	if (!connected) {
		preConnectQueue.push(line);
		return;
	}
	socket.write(`${line}\n`);
}

socket.on("close", () => shutdown(0));
socket.on("error", () => shutdown(0));

socket.on("data", chunk => {
	sockBuffer += typeof chunk === "string" ? chunk : sockDecoder.decode(chunk, { stream: true });
	let nl = sockBuffer.indexOf("\n");
	while (nl >= 0) {
		let line = sockBuffer.slice(0, nl);
		sockBuffer = sockBuffer.slice(nl + 1);
		if (line.endsWith("\r")) line = line.slice(0, -1);
		if (line.length > 0) {
			process.stdout.write(`${line}\n`);
		}
		nl = sockBuffer.indexOf("\n");
	}
});

// Connect handshake: authenticate before flushing buffered MCP frames.
const onConnect = () => {
	connected = true;
	socket.write(`${JSON.stringify({ type: "hello", token })}\n`);
	for (const queued of preConnectQueue) {
		socket.write(`${queued}\n`);
	}
	preConnectQueue.length = 0;
	if (stdinEnded) {
		socket.end();
	}
};

// net.createConnection emits "connect" via EventEmitter; register via typed listener hook.
(socket as net.Socket & { once(event: "connect", cb: () => void): void }).once("connect", onConnect);

process.stdin.on("data", chunk => {
	stdinBuffer += typeof chunk === "string" ? chunk : stdinDecoder.decode(chunk, { stream: true });
	let nl = stdinBuffer.indexOf("\n");
	while (nl >= 0) {
		let line = stdinBuffer.slice(0, nl);
		stdinBuffer = stdinBuffer.slice(nl + 1);
		if (line.endsWith("\r")) line = line.slice(0, -1);
		const trimmed = line.trim();
		if (trimmed.length > 0) {
			forwardLine(trimmed);
		}
		nl = stdinBuffer.indexOf("\n");
	}
});

process.stdin.on("end", () => {
	stdinEnded = true;
	if (stdinBuffer.trim().length > 0) {
		forwardLine(stdinBuffer.trim());
		stdinBuffer = "";
	}
	if (connected) {
		socket.end();
	}
});

process.stdin.on("close", () => {
	shutdown(0);
});
