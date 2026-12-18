import { randomUUID } from 'node:crypto';

import {
	type AuthProvider,
	type CallToolResult,
	Client,
	type ClientOptions,
	type GetPromptResult,
	type ListChangedHandlers,
	type ReadResourceResult,
	type RequestOptions,
	SERVER_INFO_META_KEY,
	StreamableHTTPClientTransport,
	type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/client';

import { DEFAULT_MAX_ROUNDS, runConfirmationLoop } from './confirmationLoop.js';
import {
	assertHttpScheme,
	DEFAULT_MAX_RESPONSE_BYTES,
	MAX_RESPONSE_BYTES_CEILING,
	ResponseTooLargeError,
	toSdkFetch,
} from './fetch.js';
import { type Operation, Operations } from './operations.js';
import { type CallOutcome } from './outcomes.js';
import { checkToolOutput, type OutputSchemas, screenOutputSchemas } from './outputValidation.js';
import { hashSurface, type SurfaceSnapshot, toSurfaceSnapshot } from './surface.js';
import { type CallOptions, type Fetch, type InputResolver } from './types.js';
import { type NamedSchema } from './validationProtocol.js';
import {
	DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS,
	MAX_OUTPUT_VALIDATION_HEAP_MB,
	outputValidationHeapMbFor,
	sharedValidationWorker,
} from './validationWorker.js';

/** The only protocol revision this client speaks. */
export const PROTOCOL_REVISION = '2026-07-28';

/** A list that can report changes. */
export type SurfaceChangeKind = 'tools' | 'prompts' | 'resources';

/** A change notification from the server. */
export type SurfaceChange = {
	kind: SurfaceChangeKind;
	/** Set when the SDK failed to process the notification. */
	error?: string;
};

/** Configuration for {@link McpClient.connect}. */
export type McpClientOptions = {
	/** The server's Streamable HTTP endpoint. */
	url: string | URL;
	/** This host's name and version, sent to the server. */
	clientInfo: { name: string; version: string };
	/**
	 * Static headers, or an SDK `AuthProvider`, which supplies a token per request and retries once on a 401.
	 *
	 * @remarks
	 * Refused over plain HTTP to anything but a loopback address, unless `allowInsecureHttp` is set.
	 */
	auth?: { headers: Record<string, string> } | { provider: AuthProvider };
	/** Allows `auth` over plain HTTP to a non-loopback address, which exposes the credential on the network. */
	allowInsecureHttp?: boolean;
	/**
	 * The `fetch` every request goes through, OAuth discovery, registration and token requests for `auth` included.
	 *
	 * @remarks
	 * An address that isn't `http:` or `https:` is refused with `UnsupportedSchemeError` before `fetch` is called. A
	 * call ended by a refused response reports `kind: 'response_too_large'`, and one ended by any other `TypeError`,
	 * `UnsupportedSchemeError` included, reports `kind: 'network'`. Through the SDK's `withOAuth` middleware, which
	 * this client doesn't use, it would report `unauthorized`.
	 *
	 * @defaultValue The global `fetch`
	 */
	fetch?: Fetch;
	/**
	 * The most bytes read of one response, or of one event of an event stream, from the server or from any address
	 * it names, such as its OAuth metadata.
	 *
	 * @remarks
	 * Past it, the read is refused with `ResponseTooLargeError`, the request is aborted, and the operation it belongs
	 * to ends at once: a call reports `kind: 'response_too_large'`, and `connect` or
	 * {@link McpClient.refreshSurface} throws the error. A whole number of bytes from 1 to
	 * `MAX_RESPONSE_BYTES_CEILING` (128 MiB, the default), or `connect` throws a `RangeError`. A larger response can't
	 * be received at all: it needs a narrower request.
	 *
	 * @defaultValue `DEFAULT_MAX_RESPONSE_BYTES` (128 MiB)
	 */
	maxResponseBytes?: number;
	/** Answers the server's questions. Without one, the client does not declare `elicitation`, so servers ask nothing. */
	inputResolver?: InputResolver;
	/**
	 * Reports list changes, over a `subscriptions/listen` stream held open for the client's life.
	 *
	 * @remarks
	 * Off unless set. The change is not read: call {@link McpClient.refreshSurface} for that.
	 */
	changeNotifications?: { onChange: (change: SurfaceChange) => void };
	/**
	 * Receives errors the SDK raises outside any call, such as a change-notification stream that failed to open.
	 *
	 * @remarks
	 * Without it, those errors are dropped. Anything it throws is ignored.
	 */
	onError?: (error: Error) => void;
	/**
	 * Timeout per request leg. Waiting on the resolver, between legs, is not timed.
	 *
	 * @defaultValue The SDK's, 60 000 ms
	 */
	requestTimeoutMs?: number;
	/**
	 * Retries allowed after the original request.
	 *
	 * @defaultValue {@link DEFAULT_MAX_ROUNDS}
	 */
	maxRounds?: number;
	/**
	 * How long checking one result against its tool's `outputSchema` may take, in ms. Past it the result is
	 * `output_invalid`. A whole number from 1, or `connect` throws a `RangeError`.
	 *
	 * @remarks
	 * Checks run one at a time in a worker shared by every client in the process, and each is timed from when the
	 * worker takes it, so a slow check from one server never uses up another's time.
	 *
	 * @defaultValue `DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS`
	 */
	outputValidationTimeoutMs?: number;
	/**
	 * The heap, in MB, the validation worker needs to check this client's results. A result that runs it out of memory
	 * is `output_invalid`. A whole number from 1 to `MAX_OUTPUT_VALIDATION_HEAP_MB` (736), or `connect` throws a
	 * `RangeError`.
	 *
	 * @remarks
	 * One worker serves every client in the process, and runs with the largest heap any of them needs.
	 *
	 * @defaultValue Sized for the densest Arranger-shaped result `maxResponseBytes` allows, up to
	 * `MAX_OUTPUT_VALIDATION_HEAP_MB`
	 */
	outputValidationMaxHeapMb?: number;
};

/** A surface snapshot and its hash, with the server's identity kept beside them, out of the hash. */
export type SurfaceRecord = {
	snapshot: SurfaceSnapshot;
	hash: string;
	server?: { name: string; version: string };
	/** When the snapshot was taken, as ISO 8601. */
	takenAt: string;
};

/**
 * The server began advertising a list after this client connected.
 *
 * @remarks
 * The SDK checks a list's capability as it stood at connect, so it would read the new list as empty. Connect a new
 * client to read it.
 */
export class ReconnectRequiredError extends Error {
	/** The lists the server now advertises and did not at connect. */
	readonly kinds: SurfaceChangeKind[];

	constructor(kinds: SurfaceChangeKind[]) {
		super(`The server now advertises ${kinds.join(', ')}, which it did not at connect; reconnect to read them`);
		this.name = 'ReconnectRequiredError';
		this.kinds = kinds;
	}
}

/** The server's name and version, from this `server/discover` result's `_meta`, where servers SHOULD put them. */
const serverInfoOf = (discover: Awaited<ReturnType<Client['discover']>>): SurfaceRecord['server'] => {
	const info: unknown = discover._meta?.[SERVER_INFO_META_KEY];
	if (typeof info !== 'object' || info === null) {
		return undefined;
	}
	const { name, version } = info as Record<string, unknown>;
	return typeof name === 'string' && typeof version === 'string' ? { name, version } : undefined;
};

/**
 * Whether a URL points at this machine.
 *
 * @param url - The URL to check.
 * @returns `true` for `localhost`, `[::1]`, and any `127.x.x.x` address.
 */
const isLoopback = (url: URL): boolean =>
	url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(url.hostname);

/**
 * A credential would go over plain HTTP to a host other than this machine, without `allowInsecureHttp`.
 *
 * @remarks
 * A `TypeError` subclass, so a caller can tell it from a network failure, which `fetch` also reports as a `TypeError`.
 */
export class InsecureTransportError extends TypeError {
	/** The host the credential would have gone to. */
	readonly host: string;

	/**
	 * @param host - The host the credential would have gone to.
	 * @param credentialDescription - How the message names what would have been sent, such as "the API key". Never
	 * the credential itself.
	 */
	constructor(host: string, credentialDescription: string) {
		super(
			`Refusing to send ${credentialDescription} over plain HTTP to ${host}: use https, a loopback address, or set allowInsecureHttp`,
		);
		this.name = 'InsecureTransportError';
		this.host = host;
	}
}

/**
 * Refuses to send a credential over plain HTTP to a host other than this machine.
 *
 * @param url - Where the credential would go.
 * @param options - Whether there is a credential, whether plain HTTP is allowed anyway, and how the message names
 * it, such as "the API key". Never the credential itself.
 * @throws {@link InsecureTransportError} when there is a credential, `url` is plain HTTP to a non-loopback host, and
 * `allowInsecureHttp` is not set.
 */
export const assertCredentialTransport = (
	url: URL,
	{
		hasCredential,
		allowInsecureHttp,
		credentialDescription = 'credentials',
	}: { hasCredential: boolean; allowInsecureHttp?: boolean; credentialDescription?: string },
): void => {
	if (hasCredential && url.protocol === 'http:' && !isLoopback(url) && !allowInsecureHttp) {
		throw new InsecureTransportError(url.host, credentialDescription);
	}
};

const authOptions = (auth: McpClientOptions['auth']): StreamableHTTPClientTransportOptions => {
	if (!auth) {
		return {};
	}
	return 'provider' in auth ? { authProvider: auth.provider } : { requestInit: { headers: auth.headers } };
};

/**
 * The response limit a client is given, or the default.
 *
 * @throws `RangeError` for anything but a whole number of bytes from 1 to {@link MAX_RESPONSE_BYTES_CEILING}.
 */
const responseLimitOf = ({ maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES }: McpClientOptions): number => {
	if (
		Number.isSafeInteger(maxResponseBytes) &&
		maxResponseBytes >= 1 &&
		maxResponseBytes <= MAX_RESPONSE_BYTES_CEILING
	) {
		return maxResponseBytes;
	}
	throw new RangeError(`maxResponseBytes must be a whole number of bytes from 1 to ${MAX_RESPONSE_BYTES_CEILING}`);
};

/** How a client's results are checked against their output schemas. */
type ValidationSettings = { heapMb: number; timeoutMs: number };

const isWholeNumberWithin = (value: number, max: number): boolean =>
	Number.isSafeInteger(value) && value >= 1 && value <= max;

/**
 * The validation limits a client is given, or the defaults.
 *
 * @throws `RangeError` for a time limit or heap that is not a whole number in range.
 */
const validationSettingsOf = (
	{
		outputValidationMaxHeapMb: heapMb,
		outputValidationTimeoutMs: timeoutMs = DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS,
	}: McpClientOptions,
	maxResponseBytes: number,
): ValidationSettings => {
	if (!isWholeNumberWithin(timeoutMs, Number.MAX_SAFE_INTEGER)) {
		throw new RangeError('outputValidationTimeoutMs must be a whole number of milliseconds from 1');
	}
	const heap = heapMb ?? outputValidationHeapMbFor(maxResponseBytes);
	if (!isWholeNumberWithin(heap, MAX_OUTPUT_VALIDATION_HEAP_MB)) {
		throw new RangeError(
			`outputValidationMaxHeapMb must be a whole number of MB from 1 to ${MAX_OUTPUT_VALIDATION_HEAP_MB}`,
		);
	}
	return { heapMb: heap, timeoutMs };
};

/** The schemas the validation worker compiles: those that passed screening. */
const workerSchemas = (schemas: OutputSchemas): NamedSchema[] =>
	[...schemas].flatMap(([tool, screened]) => ('schema' in screened ? [[tool, screened.schema] as NamedSchema] : []));

const transportOptions = (
	{ auth, fetch }: McpClientOptions,
	maxResponseBytes: number,
	operations: Operations,
): StreamableHTTPClientTransportOptions => ({
	...authOptions(auth),
	fetch: toSdkFetch(fetch ?? globalThis.fetch, { maxResponseBytes, onRefused: operations.refused }),
});

const listChangedHandlers = (onChange: (change: SurfaceChange) => void): ListChangedHandlers => {
	const handler = (kind: SurfaceChangeKind) => ({
		autoRefresh: false,
		onChanged: (error: Error | null) => onChange({ kind, ...(error && { error: error.message }) }),
	});
	return { tools: handler('tools'), prompts: handler('prompts'), resources: handler('resources') };
};

/**
 * One connection to one MCP server, for one user.
 *
 * @remarks
 * Tool calls, prompts and resource reads never throw: each resolves with a {@link CallOutcome}. Run one call at a
 * time.
 */
export class McpClient {
	readonly #client: Client;
	readonly #operations: Operations;
	readonly #options: McpClientOptions;
	readonly #validation: ValidationSettings & { clientKey: string };
	#schemas: OutputSchemas = new Map();
	#surface: SurfaceRecord;

	private constructor(
		client: Client,
		options: McpClientOptions,
		operations: Operations,
		validation: ValidationSettings,
		surface: SurfaceRecord,
	) {
		this.#client = client;
		this.#operations = operations;
		this.#options = options;
		this.#validation = { ...validation, clientKey: randomUUID() };
		this.#surface = surface;
		this.#useSchemasOf(surface);
	}

	/** Screens a snapshot's output schemas, and gives those that passed to the validation worker. */
	#useSchemasOf(surface: SurfaceRecord): void {
		this.#schemas = screenOutputSchemas(surface.snapshot.tools);
		sharedValidationWorker().register(
			this.#validation.clientKey,
			workerSchemas(this.#schemas),
			this.#validation.heapMb,
		);
	}

	/**
	 * Connects, and takes a surface snapshot.
	 *
	 * @param options - The server, credentials and resolver.
	 * @param signal - Aborts connecting.
	 * @returns A connected client.
	 * @throws `UnsupportedSchemeError` when `url`'s scheme is not `http:` or `https:`, {@link InsecureTransportError}
	 * when `auth` would be sent over plain HTTP (see {@link McpClientOptions.auth}), `RangeError` for a
	 * `maxResponseBytes`, `outputValidationTimeoutMs` or `outputValidationMaxHeapMb` out of range,
	 * `ResponseTooLargeError` when a response passes `maxResponseBytes`, and whatever the SDK throws when connecting or
	 * reading the surface fails.
	 */
	static async connect(options: McpClientOptions, signal?: AbortSignal): Promise<McpClient> {
		const url = new URL(options.url);
		// The wrapper checks this too, but the SDK would report its refusal while connecting as an `SdkError`.
		assertHttpScheme(url);
		assertCredentialTransport(url, {
			hasCredential: Boolean(options.auth),
			allowInsecureHttp: options.allowInsecureHttp,
		});
		const maxResponseBytes = responseLimitOf(options);
		const validation = validationSettingsOf(options, maxResponseBytes);

		const clientOptions: ClientOptions = {
			versionNegotiation: { mode: { pin: PROTOCOL_REVISION } },
			inputRequired: { autoFulfill: false },
			capabilities: options.inputResolver ? { elicitation: { form: {} } } : {},
			...(options.changeNotifications && {
				listChanged: listChangedHandlers(options.changeNotifications.onChange),
			}),
		};
		const client = new Client(options.clientInfo, clientOptions);
		const { onError } = options;
		if (onError) {
			client.onerror = (error) => {
				// The SDK calls this from inside its own promise handlers, so a throw would become an unhandled rejection.
				try {
					onError(error);
				} catch {
					// The host's handler failing must not break the connection.
				}
			};
		}
		const operations = new Operations();
		const transport = new StreamableHTTPClientTransport(
			url,
			transportOptions(options, maxResponseBytes, operations),
		);

		const requestOptions = McpClient.#requestOptions(options, signal);
		try {
			await operations.whileConnecting(() => client.connect(transport, requestOptions));
		} catch (error) {
			if (error instanceof ResponseTooLargeError) {
				await client.close();
			}
			throw error;
		}
		try {
			return new McpClient(
				client,
				options,
				operations,
				validation,
				await McpClient.#readSurface(client, operations, requestOptions),
			);
		} catch (error) {
			await client.close();
			throw error;
		}
	}

	static #requestOptions(options: McpClientOptions, signal?: AbortSignal): RequestOptions {
		return {
			...(signal && { signal }),
			...(options.requestTimeoutMs !== undefined && { timeout: options.requestTimeoutMs }),
		};
	}

	/**
	 * Reads the surface. `server/discover` is never cached, and the lists are read with `'refresh'`, so a redeploy
	 * is always seen. The server's identity comes from this `discover`, since the SDK records it only at connect.
	 *
	 * @throws {@link ReconnectRequiredError} when the server advertises a list it did not at connect, and
	 * `ResponseTooLargeError` when a response passes the limit, which ends every read at once.
	 */
	static async #readSurface(
		client: Client,
		operations: Operations,
		requestOptions: RequestOptions,
	): Promise<SurfaceRecord> {
		const reading = operations.start(requestOptions);
		try {
			return await McpClient.#readSurfaceWith(client, reading);
		} catch (error) {
			const stopReason = reading.stopReason();
			throw stopReason instanceof ResponseTooLargeError ? stopReason : error;
		}
	}

	static async #readSurfaceWith(client: Client, reading: Operation): Promise<SurfaceRecord> {
		const discover = await reading.send((options) => client.discover(options));
		const { capabilities } = discover;
		const atConnect = client.getServerCapabilities();
		const added = (['tools', 'prompts', 'resources'] as const).filter(
			(kind) => capabilities[kind] && !atConnect?.[kind],
		);
		if (added.length > 0) {
			throw new ReconnectRequiredError(added);
		}
		const list = <T>(read: (options: RequestOptions & { cacheMode: 'refresh' }) => Promise<T>) =>
			reading.send((options) => read({ ...options, cacheMode: 'refresh' }));
		const [tools, resources, resourceTemplates, prompts] = await Promise.all([
			capabilities.tools ? list((options) => client.listTools(undefined, options)) : undefined,
			capabilities.resources ? list((options) => client.listResources(undefined, options)) : undefined,
			capabilities.resources ? list((options) => client.listResourceTemplates(undefined, options)) : undefined,
			capabilities.prompts ? list((options) => client.listPrompts(undefined, options)) : undefined,
		]);
		const snapshot = toSurfaceSnapshot({ discover, tools, resources, resourceTemplates, prompts });
		const server = serverInfoOf(discover);

		return {
			snapshot,
			hash: hashSurface(snapshot),
			...(server && { server }),
			takenAt: new Date().toISOString(),
		};
	}

	/** The latest snapshot, from connecting or from {@link McpClient.refreshSurface}. */
	get surface(): SurfaceRecord {
		return this.#surface;
	}

	/**
	 * Re-reads the surface, as at the start of each run, bypassing the SDK's response cache.
	 *
	 * @param signal - Aborts the re-read.
	 * @returns The new snapshot, which also becomes {@link McpClient.surface}.
	 * @throws {@link ReconnectRequiredError} when the server advertises a list it did not at connect,
	 * `ResponseTooLargeError` when a response passes `maxResponseBytes`, and whatever the SDK throws when a read fails.
	 * Either way, {@link McpClient.surface} keeps the previous snapshot.
	 */
	async refreshSurface(signal?: AbortSignal): Promise<SurfaceRecord> {
		const surface = await McpClient.#readSurface(
			this.#client,
			this.#operations,
			McpClient.#requestOptions(this.#options, signal),
		);
		this.#useSchemasOf(surface);
		this.#surface = surface;
		return surface;
	}

	/**
	 * Calls a tool, answering any server questions through the resolver.
	 *
	 * @param callId - The host's id for the call, used in each question's id.
	 * @param name - The tool's name.
	 * @param args - The tool's arguments.
	 * @param options - Cancellation, and an observer for each round.
	 * @returns How the call ended. A result is checked against the tool's `outputSchema` in the latest snapshot, in
	 * the shared validation worker.
	 */
	async callTool(
		callId: string,
		name: string,
		args: Record<string, unknown> = {},
		options: CallOptions = {},
	): Promise<CallOutcome<CallToolResult>> {
		const outcome = await this.#call<CallToolResult>(callId, 'tools/call', { name, arguments: args }, options);
		if (outcome.outcome !== 'result') {
			return outcome;
		}
		const { clientKey, timeoutMs } = this.#validation;
		const checked = await checkToolOutput({
			check: (tool, structuredContent) =>
				sharedValidationWorker().check({
					clientKey,
					structuredContent,
					timeoutMs,
					tool,
					...(options.signal && { signal: options.signal }),
				}),
			name,
			result: outcome.result,
			schemas: this.#schemas,
		});
		const timing = { rounds: outcome.rounds, waitingMs: outcome.waitingMs, wireMs: outcome.wireMs };
		switch (checked.verdict) {
			case 'valid':
				return outcome;
			case 'invalid':
				return { ...outcome, outcome: 'output_invalid', message: checked.message };
			case 'cancelled':
				return { outcome: 'cancelled', ...timing };
			case 'closed':
				return {
					outcome: 'transport_error',
					kind: 'closed',
					message: 'The client closed while the result was being checked',
					...timing,
				};
		}
	}

	/**
	 * Gets a prompt, answering any server questions through the resolver.
	 *
	 * @param callId - The host's id for the request, used in each question's id.
	 * @param name - The prompt's name.
	 * @param args - The prompt's arguments.
	 * @param options - Cancellation, and an observer for each round.
	 * @returns How the request ended.
	 */
	getPrompt(
		callId: string,
		name: string,
		args: Record<string, string> = {},
		options: CallOptions = {},
	): Promise<CallOutcome<GetPromptResult>> {
		return this.#call<GetPromptResult>(callId, 'prompts/get', { name, arguments: args }, options);
	}

	/**
	 * Reads a resource, answering any server questions through the resolver.
	 *
	 * @param callId - The host's id for the request, used in each question's id.
	 * @param uri - The resource's URI.
	 * @param options - Cancellation, and an observer for each round.
	 * @returns How the request ended.
	 */
	readResource(callId: string, uri: string, options: CallOptions = {}): Promise<CallOutcome<ReadResourceResult>> {
		return this.#call<ReadResourceResult>(callId, 'resources/read', { uri }, options);
	}

	/**
	 * Closes the connection, including any change-notification stream, and ends any check of this client's results.
	 */
	close(): Promise<void> {
		sharedValidationWorker().drop(this.#validation.clientKey);
		return this.#client.close();
	}

	#call<T>(
		callId: string,
		method: 'tools/call' | 'prompts/get' | 'resources/read',
		params: Record<string, unknown>,
		{ signal, onRound }: CallOptions,
	): Promise<CallOutcome<T>> {
		const call = this.#operations.start({
			...McpClient.#requestOptions(this.#options, signal),
			allowInputRequired: true,
		});
		return runConfirmationLoop<T>({
			callId,
			params,
			send: (legParams) => call.send((options) => this.#client.request({ method, params: legParams }, options)),
			maxRounds: this.#options.maxRounds ?? DEFAULT_MAX_ROUNDS,
			...(this.#options.inputResolver && { resolver: this.#options.inputResolver }),
			...(onRound && { onRound }),
			...(signal && { signal }),
			stopReason: call.stopReason,
		});
	}
}
