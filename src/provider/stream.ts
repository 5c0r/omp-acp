import type {
	AssistantMessageEventStream,
	Context,
	Model,
	ProviderSessionState,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import type { AcpDiagnostics } from "../diagnostics";
import { AcpSessionHost } from "../session/host";
import { StepWriter } from "../session/step-writer";
import type { AcpServerConfig, AcpServerMetadata, HostBindings } from "../types";
import { type AcpRuntimePool, workerKey } from "./runtime-pool";

export interface AcpStreamFactoryOptions {
	serverId: string;
	config: AcpServerConfig;
	hostBindings: HostBindings;
	runtimePool?: AcpRuntimePool;
	getMetadata?: () => AcpServerMetadata | undefined;
	onMetadataUpdate?: (metadata: AcpServerMetadata) => void;
	onHostCreated?: (host: AcpSessionHost) => void;
	onHostDisposed?: (host: AcpSessionHost) => void;
	diagnostics?: AcpDiagnostics;
}

export function sessionStateKey(provider: string, sessionId: string): string {
	return `omp-acp:${provider}:${sessionId}`;
}

function isReusableHost(
	existing: ProviderSessionState | undefined,
	factoryOptions: AcpStreamFactoryOptions,
	sessionId: string,
): existing is AcpSessionHost {
	return (
		existing instanceof AcpSessionHost &&
		existing.serverId === factoryOptions.serverId &&
		!existing.isDisposed &&
		existing.config === factoryOptions.config &&
		existing.sessionId === sessionId
	);
}

function createRegisteredHost(
	factoryOptions: AcpStreamFactoryOptions,
	params: {
		isRetained: boolean;
		sessionId?: string;
		stateMap?: Map<string, ProviderSessionState>;
		stateKey?: string;
	},
): AcpSessionHost {
	let registered = false;
	let unregistered = false;
	const deregister = (host: AcpSessionHost): void => {
		if (params.stateMap && params.stateKey && params.stateMap.get(params.stateKey) === host) {
			params.stateMap.delete(params.stateKey);
		}
		if (!registered || unregistered) return;
		unregistered = true;
		factoryOptions.diagnostics?.record(params.isRetained ? "reason.dispose_retained" : "reason.dispose_ephemeral");
		factoryOptions.onHostDisposed?.(host);
	};

	const host = new AcpSessionHost({
		serverId: factoryOptions.serverId,
		config: factoryOptions.config,
		agentDir: factoryOptions.hostBindings.getAgentDir(),
		metadata: factoryOptions.getMetadata?.(),
		toolToJsonSchema: factoryOptions.hostBindings.toolToJsonSchema,
		retriesExhaustedErrorId: factoryOptions.hostBindings.retriesExhaustedErrorId,
		onMetadataUpdate: factoryOptions.onMetadataUpdate,
		diagnostics: factoryOptions.diagnostics,
		sessionId: params.sessionId,
		onDisposed: deregister,
	});

	if (params.stateMap && params.stateKey) {
		params.stateMap.set(params.stateKey, host);
	}
	registered = true;
	try {
		factoryOptions.onHostCreated?.(host);
	} catch (error) {
		void host.dispose();
		throw error;
	}
	return host;
}

export function createAcpStreamSimple(
	factoryOptions: AcpStreamFactoryOptions,
): (model: Model, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	return (model: Model, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const stream = factoryOptions.hostBindings.createStream();
		const writer = new StepWriter(model, stream, factoryOptions.hostBindings.calculateCost);

		void runStreamStep(factoryOptions, model, context, options, writer).catch(error => {
			if (options?.signal?.aborted) {
				writer.abort();
			} else {
				writer.fail(error);
			}
		});

		return stream;
	};
}

async function runStreamStep(
	factoryOptions: AcpStreamFactoryOptions,
	model: Model,
	context: Context,
	options: SimpleStreamOptions | undefined,
	writer: StepWriter,
): Promise<void> {
	const stepStartedAt = Date.now();
	factoryOptions.diagnostics?.record("stream.request");
	try {
		if (options?.signal?.aborted) {
			writer.abort();
			return;
		}

		const hasSessionId = typeof options?.sessionId === "string" && options.sessionId.length > 0;
		const hasParentSessionId = typeof options?.parentSessionId === "string" && options.parentSessionId.length > 0;
		const sharesParentState =
			options?.parentProviderSessionState !== undefined &&
			options.providerSessionState === options.parentProviderSessionState;
		const sharesParentSessionId = hasParentSessionId && options?.sessionId === options?.parentSessionId;
		const unverifiedParentState = hasParentSessionId && options?.parentProviderSessionState === undefined;
		const isSideRequest = sharesParentState || sharesParentSessionId || unverifiedParentState;

		const retainSession =
			Boolean(options?.providerSessionState) &&
			hasSessionId &&
			options?.cacheRetention !== "none" &&
			!isSideRequest;

		if (retainSession) {
			const stateMap = options!.providerSessionState!;
			const sessionId = options!.sessionId!;
			const key = sessionStateKey(model.provider, sessionId);
			const existing = stateMap.get(key);
			let host: AcpSessionHost;
			if (isReusableHost(existing, factoryOptions, sessionId)) {
				host = existing;
			} else {
				if (existing) {
					if (stateMap.get(key) === existing) {
						stateMap.delete(key);
					}
					if (existing instanceof AcpSessionHost) {
						await existing.dispose();
					} else {
						existing.close();
					}
				}
				if (options?.signal?.aborted) {
					writer.abort();
					return;
				}
				const current = stateMap.get(key);
				if (isReusableHost(current, factoryOptions, sessionId)) {
					host = current;
				} else {
					host = createRegisteredHost(factoryOptions, {
						isRetained: true,
						sessionId,
						stateMap,
						stateKey: key,
					});
				}
			}
			await host.runStep(model, context, options, writer);
			return;
		}

		// No reusable session: the next step replays tool results from the host transcript.
		const flushTerminal = writer.deferTerminal();
		try {
			const pool =
				factoryOptions.runtimePool !== undefined && (context.tools?.length ?? 0) === 0
					? factoryOptions.runtimePool
					: undefined;
			const poolKey = pool ? workerKey(options?.cwd ?? process.cwd(), options?.apiKey) : undefined;

			let ephemeral: AcpSessionHost | undefined;
			if (pool && poolKey !== undefined) {
				const candidate = pool.take(poolKey);
				if (candidate) {
					if (
						candidate.serverId === factoryOptions.serverId &&
						candidate.config === factoryOptions.config &&
						!candidate.isDisposed &&
						candidate.hasLiveProcess
					) {
						ephemeral = candidate;
					} else {
						await candidate.dispose().catch(() => undefined);
					}
				}
			}
			if (!ephemeral && options?.signal?.aborted) {
				writer.abort();
				return;
			}
			ephemeral ??= createRegisteredHost(factoryOptions, { isRetained: false });

			let returnedToPool = false;
			let stepResolved = false;
			try {
				await ephemeral.runStep(model, context, options, writer);
				stepResolved = true;
			} finally {
				if (stepResolved && pool && poolKey !== undefined && writer.output.stopReason === "stop") {
					try {
						const safeToReuse = await ephemeral.releaseForReuse();
						if (safeToReuse) {
							returnedToPool = pool.put(poolKey, ephemeral);
						}
					} catch {
						returnedToPool = false;
					}
				}
				if (!returnedToPool) {
					await ephemeral.dispose().catch(() => undefined);
				}
			}
		} finally {
			flushTerminal();
		}
	} finally {
		factoryOptions.diagnostics?.record("stream.complete", Math.max(0, Date.now() - stepStartedAt));
	}
}
