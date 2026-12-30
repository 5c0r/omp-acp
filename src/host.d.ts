/**
 * Runtime types supplied by the OMP extension host, Bun, and Node builtins.
 * The ACP transport uses the published pi-utils declarations directly.
 */

declare namespace Bun {
	function deepEquals(a: unknown, b: unknown): boolean;
	function sleep(ms: number): Promise<void>;
	namespace YAML {
		function parse(input: string): unknown;
		function stringify(value: unknown, replacer?: null, space?: number): string;
	}
	function which(bin: string): string | null;
}

interface NodeTimeout {
	unref?(): void;
	ref?(): void;
}

declare function setTimeout(callback: (...args: unknown[]) => void, ms?: number): NodeTimeout;
declare function clearTimeout(timer: NodeTimeout | undefined): void;
declare function setImmediate(callback: (...args: unknown[]) => void): NodeTimeout;
declare function clearImmediate(timer: NodeTimeout | undefined): void;

declare var console: {
	log(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
	debug(...args: unknown[]): void;
};

declare class Buffer extends Uint8Array {
	static from(input: string, encoding?: "utf8" | "base64" | "hex"): Buffer;
	static from(input: Uint8Array | ArrayLike<number>): Buffer;
	static concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
	static byteLength(input: string, encoding?: "utf8" | "base64" | "hex"): number;
	toString(encoding?: "utf8" | "base64" | "hex", start?: number, end?: number): string;
}

declare interface ReadableStreamLike {
	setEncoding?(encoding: "utf8"): void;
	on(event: "data", listener: (chunk: Buffer | string) => void): this;
	on(event: "end" | "close", listener: () => void): this;
	on(event: "error", listener: (err: Error) => void): this;
	once(event: "end" | "close", listener: () => void): this;
	removeAllListeners?(event?: string): this;
	destroy?(error?: Error): void;
	pause?(): void;
	resume?(): void;
}

declare interface WritableStreamLike {
	readonly writableEnded?: boolean;
	readonly destroyed?: boolean;
	write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): boolean;
	end(cb?: () => void): this;
	on(event: "drain" | "close" | "finish", listener: () => void): this;
	on(event: "error", listener: (err: Error) => void): this;
	once(event: "drain" | "close" | "finish", listener: () => void): this;
	removeListener?(event: "drain" | "close" | "finish", listener: () => void): this;
	removeListener?(event: "error", listener: (err: Error) => void): this;
	destroy?(error?: Error): void;
}

declare var process: {
	readonly pid: number;
	readonly platform: string;
	readonly execPath: string;
	readonly argv: string[];
	readonly env: Record<string, string | undefined>;
	readonly stdin: ReadableStreamLike;
	readonly stdout: WritableStreamLike;
	readonly stderr: WritableStreamLike;
	cwd(): string;
	getuid?(): number;
	kill(pid: number, signal?: string | number): boolean;
	exit(code?: number): never;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	once(event: string, listener: (...args: unknown[]) => void): unknown;
	off?(event: string, listener: (...args: unknown[]) => void): unknown;
	removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
};

declare class TextDecoder {
	constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
	decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

declare class TextEncoder {
	encode(input?: string): Uint8Array;
}

declare interface AbortSignal {
	readonly aborted: boolean;
	readonly reason?: unknown;
	throwIfAborted(): void;
	addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: "abort", listener: () => void): void;
}

declare class AbortController {
	readonly signal: AbortSignal;
	abort(reason?: unknown): void;
}

declare class URL {
	constructor(input: string, base?: string);
	readonly href: string;
	readonly protocol: string;
	readonly hostname: string;
	readonly port: string;
	readonly pathname: string;
	toString(): string;
}

declare function structuredClone<T>(value: T): T;

declare module "node:path" {
	export const sep: string;
	export function join(...paths: string[]): string;
	export function resolve(...paths: string[]): string;
	export function dirname(p: string): string;
	export function basename(p: string, ext?: string): string;
	export function isAbsolute(p: string): boolean;
	export function relative(from: string, to: string): string;
	export function normalize(p: string): string;
}

declare module "node:os" {
	export function homedir(): string;
	export function tmpdir(): string;
}

declare module "node:url" {
	export function fileURLToPath(url: string | URL): string;
}

declare module "node:crypto" {
	export interface Hash {
		update(data: string | Uint8Array): this;
		digest(encoding: "hex" | "base64"): string;
	}
	export function createHash(algorithm: string): Hash;
	export function randomUUID(): string;
	export function randomBytes(size: number): Buffer;
	export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

declare module "node:fs" {
	export function unlinkSync(path: string): void;
	export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
	export function existsSync(path: string): boolean;
}

declare module "node:fs/promises" {
	export interface StatsLike {
		isSymbolicLink(): boolean;
		isFile(): boolean;
		isDirectory(): boolean;
		size: number;
		mode: number;
	}
	export function open(path: string, flags: string, mode: number): Promise<{
		writeFile(data: string): Promise<void>;
		close(): Promise<void>;
	}>;
	export function readdir(path: string): Promise<string[]>;
	export function readFile(path: string, encoding: "utf8"): Promise<string>;
	export function readFile(path: string): Promise<Buffer>;
	export function writeFile(
		path: string,
		data: string | Uint8Array,
		options?: "utf8" | { encoding?: "utf8"; mode?: number; flag?: string },
	): Promise<void>;
	export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
	export function mkdtemp(prefix: string): Promise<string>;
	export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
	export function unlink(path: string): Promise<void>;
	export function rename(oldPath: string, newPath: string): Promise<void>;
	export function chmod(path: string, mode: number): Promise<void>;
	export function lstat(path: string): Promise<StatsLike>;
	export function stat(path: string): Promise<StatsLike>;
	export function access(path: string): Promise<void>;
	export function symlink(target: string, path: string): Promise<void>;
}

declare module "node:child_process" {
	export interface ChildProcess {
		readonly pid?: number;
		readonly killed: boolean;
		readonly exitCode: number | null;
		readonly signalCode: string | null;
		readonly stdin: WritableStreamLike | null;
		readonly stdout: ReadableStreamLike | null;
		readonly stderr: ReadableStreamLike | null;
		kill(signal?: string | number): boolean;
		on(event: "exit", listener: (code: number | null, signal: string | null) => void): this;
		on(event: "close", listener: (code: number | null, signal: string | null) => void): this;
		on(event: "error", listener: (err: Error) => void): this;
		once(event: "exit", listener: (code: number | null, signal: string | null) => void): this;
		once(event: "close", listener: (code: number | null, signal: string | null) => void): this;
		once(event: "error", listener: (err: Error) => void): this;
	}
	export interface SpawnOptions {
		cwd?: string;
		env?: Record<string, string | undefined>;
		detached?: boolean;
		stdio?: ("pipe" | "ignore" | "inherit")[];
	}
	export function spawn(command: string, args: readonly string[], options?: SpawnOptions): ChildProcess;
}

declare module "node:net" {
	export interface AddressInfo {
		address: string;
		family: string;
		port: number;
	}
	export interface Socket extends ReadableStreamLike, WritableStreamLike {
		setNoDelay?(noDelay?: boolean): this;
		unref?(): this;
	}
	export interface Server {
		address(): AddressInfo | string | null;
		listen(port: number, host?: string, cb?: () => void): this;
		listen(path: string, cb?: () => void): this;
		close(cb?: (err?: Error) => void): this;
		on(event: "connection", listener: (socket: Socket) => void): this;
		on(event: "error", listener: (err: Error) => void): this;
		once(event: "listening" | "close", listener: () => void): this;
		once(event: "error", listener: (err: Error) => void): this;
		unref?(): this;
	}
	export function createServer(connectionListener?: (socket: Socket) => void): Server;
	export function createConnection(options: { path: string } | { host: string; port: number }, cb?: () => void): Socket;
}

declare module "node:http" {
	import type { AddressInfo } from "node:net";
	export interface IncomingMessage extends ReadableStreamLike {
		readonly method?: string;
		readonly url?: string;
		readonly headers: Record<string, string | string[] | undefined>;
		on(event: "data", listener: (chunk: Buffer | string) => void): this;
		on(event: "end" | "close" | "aborted", listener: () => void): this;
		on(event: "error", listener: (err: Error) => void): this;
	}
	export interface ServerResponse extends WritableStreamLike {
		statusCode: number;
		readonly writableLength?: number;
		setHeader(name: string, value: string | number | readonly string[]): void;
		writeHead(statusCode: number, headers?: Record<string, string | number>): this;
		flushHeaders?(): void;
		end(chunk?: string | Uint8Array, cb?: () => void): this;
	}
	export interface Server {
		address(): AddressInfo | string | null;
		listen(port: number, host?: string, cb?: () => void): this;
		close(cb?: (err?: Error) => void): this;
		closeAllConnections?(): void;
		on(event: "error", listener: (err: Error) => void): this;
		once(event: "listening" | "close", listener: () => void): this;
		once(event: "error", listener: (err: Error) => void): this;
		unref?(): this;
	}
	export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

declare module "bun:test" {
	export function setSystemTime(time?: number | Date): void;
	export function describe(name: string, fn: () => void): void;
	export function test(name: string, fn: () => void | Promise<void>, timeout?: number): void;
	export function it(name: string, fn: () => void | Promise<void>, timeout?: number): void;
	export function beforeEach(fn: () => void | Promise<void>): void;
	export function afterEach(fn: () => void | Promise<void>): void;
	export function beforeAll(fn: () => void | Promise<void>): void;
	export function afterAll(fn: () => void | Promise<void>): void;
	export interface SyncMatchers<T> {
		toBe(expected: unknown): void;
		toEqual(expected: unknown): void;
		toStrictEqual(expected: unknown): void;
		toBeDefined(): void;
		toBeUndefined(): void;
		toBeNull(): void;
		toBeTruthy(): void;
		toBeFalsy(): void;
		toBeGreaterThan(n: number): void;
		toBeGreaterThanOrEqual(n: number): void;
		toBeLessThan(n: number): void;
		toBeLessThanOrEqual(n: number): void;
		toContain(item: unknown): void;
		toMatchObject(expected: unknown): void;
		toMatch(pattern: string | RegExp): void;
		toHaveLength(length: number): void;
		toThrow(expected?: string | RegExp): void;
		not: SyncMatchers<T>;
	}
	export interface AsyncMatchers<T> {
		toBe(expected: unknown): Promise<void>;
		toEqual(expected: unknown): Promise<void>;
		toStrictEqual(expected: unknown): Promise<void>;
		toBeDefined(): Promise<void>;
		toBeUndefined(): Promise<void>;
		toBeNull(): Promise<void>;
		toBeTruthy(): Promise<void>;
		toBeFalsy(): Promise<void>;
		toContain(item: unknown): Promise<void>;
		toMatch(pattern: string | RegExp): Promise<void>;
		toHaveLength(length: number): Promise<void>;
		toThrow(expected?: string | RegExp): Promise<void>;
		not: AsyncMatchers<T>;
	}
	export interface Matchers<T> extends SyncMatchers<T> {
		rejects: AsyncMatchers<T>;
		resolves: AsyncMatchers<T>;
	}
	export function expect<T>(actual: T): Matchers<T>;
}

declare module "@oh-my-pi/pi-ai" {
	export type Api = string;
	export type Provider = string;
	export interface UsageLimit {
		id: string;
		label: string;
		scope: { provider: Provider; tier?: string; modelId?: string; windowId?: string; sharedGroup?: string; shared?: boolean };
		window?: { id: string; label: string; durationMs?: number; resetsAt?: number };
		amount: {
			unit: "percent";
			limit: number;
			used: number;
			remaining: number;
			usedFraction: number;
			remainingFraction: number;
		};
		status?: "ok" | "warning" | "exhausted" | "unknown";
	}
	export interface UsageReport {
		provider: Provider;
		fetchedAt: number;
		limits: UsageLimit[];
	}
	export interface UsageProvider {
		id: Provider;
		cacheVersion?: number;
		onDemandOnly?: boolean;
		minRefreshIntervalMs?: number;
		retainLastGoodOnFailure?: boolean;
		validatesCredentials?: boolean;
		fetchUsage(params: { provider: Provider; signal?: AbortSignal }): Promise<UsageReport | null>;
	}
	export type StandardEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	export type Effort = StandardEffort | "persistent";
	export type ThinkingControlMode =
		| "effort"
		| "budget"
		| "google-level"
		| "anthropic-adaptive"
		| "anthropic-budget-effort";

	export interface ThinkingConfig {
		mode: ThinkingControlMode;
		efforts: readonly Effort[];
		defaultLevel?: Effort;
		effortMap?: Partial<Record<Effort, string>>;
		suppressWhenOff?: boolean;
		requiresEffort?: boolean;
	}

	export interface Usage {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		contextTokens?: number;
		reasoningTokens?: number;
		tokensMissing?: boolean;
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
	}

	export interface Model<TApi extends Api = Api> {
		id: string;
		name: string;
		api: TApi;
		provider: Provider;
		baseUrl: string;
		reasoning: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image" | "audio")[];
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		};
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
	}

	export interface TextContent {
		type: "text";
		text: string;
		textSignature?: string;
	}

	export interface ThinkingContent {
		type: "thinking";
		thinking: string;
		thinkingSignature?: string;
		summary?: boolean;
		duration?: number;
	}

	export interface RedactedThinkingContent {
		type: "redactedThinking";
		data: string;
	}

	export interface ImageContent {
		type: "image";
		data: string;
		mimeType: string;
	}

	export interface AudioContent {
		type: "audio";
		data: string;
		mimeType: string;
	}

	export interface VideoReferenceContent {
		type: "video";
		videoId: string;
		sourcePath: string;
		mimeType: string;
	}

	export type UserContentBlock = TextContent | ImageContent | AudioContent | VideoReferenceContent;

	export interface ToolCall {
		type: "toolCall";
		id: string;
		name: string;
		arguments: Record<string, unknown>;
	}

	export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

	export interface UserMessage {
		role: "user";
		content: string | UserContentBlock[];
		synthetic?: boolean;
		steering?: boolean;
		timestamp: number;
	}

	export interface DeveloperMessage {
		role: "developer";
		content: string | UserContentBlock[];
		synthetic?: boolean;
		timestamp: number;
	}

	export interface AssistantMessage {
		role: "assistant";
		content: (TextContent | ThinkingContent | RedactedThinkingContent | ImageContent | ToolCall)[];
		api: Api;
		provider: Provider;
		model: string;
		usage: Usage;
		stopReason: StopReason;
		errorMessage?: string;
		errorClassificationMessage?: string;
		errorRequiresCompaction?: boolean;
		errorStatus?: number;
		errorId?: number;
		timestamp: number;
		duration?: number;
		ttft?: number;
	}

	export interface ToolResultMessage<TDetails = unknown> {
		role: "toolResult";
		toolCallId: string;
		toolName: string;
		content: UserContentBlock[];
		details?: TDetails;
		isError: boolean;
		timestamp: number;
		prunedAt?: number;
	}

	export type Message = UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage;

	export interface Tool {
		name: string;
		description: string;
		parameters: unknown;
		strict?: boolean;
		customFormat?: { syntax: "lark" | "regex"; definition: string };
	}

	export interface Context {
		systemPrompt?: string[] | string;
		messages: Message[];
		tools?: Tool[];
	}

	export interface ProviderSessionState {
		close(): void;
		releaseSession?(sessionId: string): void;
	}

	export type CacheRetention = "none" | "short" | "long";

	export interface StreamOptions {
		temperature?: number;
		maxTokens?: number;
		signal?: AbortSignal;
		apiKey?: string;
		cacheRetention?: CacheRetention;
		headers?: Record<string, string>;
		metadata?: Record<string, unknown>;
		sessionId?: string;
		parentSessionId?: string;
		cursorRole?: "main" | "fork";
		oneOff?: boolean;
		cwd?: string;
		providerSessionState?: Map<string, ProviderSessionState>;
		parentProviderSessionState?: Map<string, ProviderSessionState>;
	}

	export interface SimpleStreamOptions extends StreamOptions {
		reasoning?: Effort;
		disableReasoning?: boolean;
		hideThinkingSummary?: boolean;
	}

	export type AssistantMessageEvent =
		| { type: "start"; contentIndex?: undefined; partial: AssistantMessage }
		| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
		| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
		| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
		| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
		| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
		| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
		| { type: "image_end"; contentIndex: number; content: ImageContent; partial: AssistantMessage }
		| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
		| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
		| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
		| {
			type: "done";
			contentIndex?: undefined;
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			message: AssistantMessage;
		}
		| {
			type: "error";
			contentIndex?: undefined;
			reason: Extract<StopReason, "aborted" | "error">;
			error: AssistantMessage;
		};

	export interface AssistantMessageEventStream extends AsyncIterable<AssistantMessageEvent> {
		readonly done?: boolean;
		push(event: AssistantMessageEvent): void;
		end(result?: AssistantMessage): void;
		result(): Promise<AssistantMessage>;
	}

	export type OAuthCredentials = {
		refresh: string;
		access: string;
		expires: number;
		[key: string]: unknown;
	};

	export type OAuthAuthInfo = {
		url: string;
		launchUrl?: string;
		instructions?: string;
	};

	export type OAuthPrompt = {
		message: string;
		placeholder?: string;
		allowEmpty?: boolean;
		secret?: boolean;
	};

	export interface OAuthLoginCallbacks {
		onAuth(info: OAuthAuthInfo): void;
		onProgress?(message: string): void;
		onPrompt(prompt: OAuthPrompt): Promise<string>;
		signal?: AbortSignal;
	}

	export function createAssistantMessageEventStream(): AssistantMessageEventStream;
	export function toolWireSchema(tool: Tool): Record<string, unknown>;
	export function normalizeSchemaForMCP(value: unknown): unknown;
}

declare module "@oh-my-pi/pi-ai/error" {
	export const Flag: {
		readonly RetriesExhausted: number;
	};
	export function create(...flags: number[]): number;
}

declare module "@oh-my-pi/pi-utils" {
	export function getAgentDir(): string;
}

declare module "@oh-my-pi/pi-coding-agent" {
	import type {
		Api,
		AssistantMessageEventStream,
		Context,
		Model,
		OAuthCredentials,
		OAuthLoginCallbacks,
		SimpleStreamOptions,
		ThinkingConfig,
		UsageProvider,
	} from "@oh-my-pi/pi-ai";

	export interface ProviderModelConfig {
		id: string;
		name: string;
		api?: Api;
		reasoning?: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image" | "audio")[];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
	}

	export interface ProviderConfig {
		baseUrl?: string;
		apiKey?: string;
		api?: Api;
		streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
		headers?: Record<string, string>;
		authHeader?: boolean;
		models?: ProviderModelConfig[];
		usage?: UsageProvider;
		oauth?: {
			name: string;
			login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
			refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
			getApiKey?(credentials: OAuthCredentials): string;
		};
		fetchDynamicModels?: (apiKey: string | undefined) => Promise<readonly ProviderModelConfig[]>;
	}

	export interface ExtensionUIContext {
		input(title: string, placeholder?: string): Promise<string | undefined>;
		select(title: string, options: string[]): Promise<string | undefined>;
		getEditorText(): string;
		setEditorText(text: string): void;
		setStatus(key: string, text: string | undefined): void;
		notify(message: string, level?: "info" | "warning" | "error"): void;
	}

	export interface ModelRegistry {
		hasProvider(providerId: string): boolean;
		getProviderModels(provider: string): Model[];
		refreshDiscoverableProviders(providerIds: Iterable<string>, strategy?: "online" | "offline" | "online-if-uncached"): Promise<void>;
		refreshRuntimeProviders(strategy?: "online" | "offline" | "online-if-uncached"): Promise<void>;
	}

	export interface ExtensionContext {
		ui: ExtensionUIContext;
		hasUI: boolean;
		cwd: string;
		modelRegistry: ModelRegistry;
		model: Model | undefined;
	}

	export interface ExtensionCommandContext extends ExtensionContext { }

	export interface ExtensionAPI {
		on(
			event: "session_start" | "session_switch" | "session_shutdown",
			handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>,
		): void;
		registerCommand(
			name: string,
			options: {
				description?: string;
				getArgumentCompletions?: (argumentPrefix: string) => {
					value: string;
					label: string;
					description?: string;
					hint?: string;
				}[] | null;
				handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
			},
		): void;
		registerProvider(name: string, config: ProviderConfig): void;
		unregisterProvider(name: string): void;
	}

	export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;
}
