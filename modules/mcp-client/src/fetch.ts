// The one path between the SDK and the `fetch` a host supplies. The CRE's desktop app supplies Electron's
// `net.fetch`, since Node's `fetch` ignores the computer's proxy settings and trusted certificates.
//
// - Every address is checked, since Electron's `fetch` also reads `file:` and custom schemes, and the SDK fetches
//   addresses named by a server, such as its OAuth metadata.
// - `URL`s become strings, since Electron's `fetch` isn't typed to take a `URL`.
// - Every response is bounded before the SDK parses it. The SDK reads `.body` only to feed its event-stream parser,
//   so a body read that way is counted per event, and a body read any other way is counted whole.
// - Past the limit the request is aborted, not only its body cancelled: under `net.fetch`, a cancelled body leaves
//   the connection open.
// - The host's own rejections pass through unchanged. A host's `fetch` reports a network failure as a `TypeError`
//   itself (see `Fetch`).
//
// Decision and evidence: `.dev/docs/mcp-host/fetch-option.md`.
import { type FetchLike } from '@modelcontextprotocol/client';

import { type Fetch } from './types.js';

const HTTP_SCHEMES: readonly string[] = ['http:', 'https:'];

/** Statuses whose response never carries a body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/** Carriage return (`\r`), the byte that ends a line on its own or as the first half of CRLF. */
const CR = 0x0d;
/** Line feed (`\n`), the byte that ends a line on its own or as the second half of CRLF. */
const LF = 0x0a;

/** The default for `maxResponseBytes`: 128 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

/**
 * The largest `maxResponseBytes` a client accepts: 128 MiB, the default. At that size, a response of the costliest
 * shape measured, objects keyed by an array index, still fits the app's memory once parsed, with little to spare.
 */
export const MAX_RESPONSE_BYTES_CEILING = 128 * 1024 * 1024;

/**
 * The request header carrying a request's correlation id, which ties it to the client operation sending it. Removed
 * before the host's `fetch` is called, so no server sees it.
 */
export const CORRELATION_ID_HEADER = 'x-mcp-client-correlation-id';

/**
 * An address with a scheme other than `http:` or `https:`, refused before anything is fetched.
 *
 * @remarks
 * A `TypeError` subclass, as a failed `fetch` is. Its message names the scheme alone, never the address, which may
 * carry a credential or a local path.
 */
export class UnsupportedSchemeError extends TypeError {
	/** The refused scheme, with its colon, such as `file:`. */
	readonly scheme: string;

	/** @param scheme - The refused scheme, with its colon. */
	constructor(scheme: string) {
		super(`Refusing to fetch a ${scheme} address: only http: and https: are allowed`);
		this.name = 'UnsupportedSchemeError';
		this.scheme = scheme;
	}
}

/**
 * A response, or one event of an event stream, longer than `maxResponseBytes`.
 *
 * @remarks
 * A `TypeError` subclass, as a failed `fetch` is, so the SDK's OAuth discovery reports it rather than reading it as
 * missing metadata. Its message names the option and the limit, never the address.
 */
export class ResponseTooLargeError extends TypeError {
	/** The limit passed, in bytes. */
	readonly limit: number;
	/** The option that sets the limit. */
	readonly option = 'maxResponseBytes';

	/** @param limit - The limit passed, in bytes. */
	constructor(limit: number) {
		super(`Response exceeded maxResponseBytes (${limit} bytes)`);
		this.name = 'ResponseTooLargeError';
		this.limit = limit;
	}
}

/**
 * Refuses an address whose scheme is not `http:` or `https:`.
 *
 * @param url - The address about to be fetched.
 * @throws {@link UnsupportedSchemeError} for any other scheme.
 */
export const assertHttpScheme = (url: URL): void => {
	if (!HTTP_SCHEMES.includes(url.protocol)) {
		throw new UnsupportedSchemeError(url.protocol);
	}
};

/** The request whose response was refused. */
export type RefusedRequest = {
	/** The request's {@link CORRELATION_ID_HEADER}, or `undefined` for a request that carried none. */
	correlationId: string | undefined;
	/**
	 * Whether the request opened or resumed the change-notification stream: a `subscriptions/listen` request, or a
	 * `GET` resuming a stream with `Last-Event-ID`.
	 */
	notificationStream: boolean;
};

/** How {@link toSdkFetch} bounds responses, and whom it tells when it refuses one. */
export type SdkFetchOptions = {
	/** The most bytes read of a whole body, or of one event of an event stream. */
	maxResponseBytes: number;
	/**
	 * Called once per refused response, synchronously, before the read that crossed the limit rejects.
	 *
	 * @param error - The refusal, also the reason the request is aborted with.
	 * @param request - The request whose response was refused.
	 */
	onRefused?: (error: ResponseTooLargeError, request: RefusedRequest) => void;
};

/** The read methods every body has, each defined on a counted response. */
const WHOLE_BODY_READS = ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'] as const;

/**
 * Counts the bytes of one event at a time, under the event-stream format's line rules.
 *
 * @remarks
 * A line ends at CRLF, LF or CR, CRLF being one ending, and an empty line ends an event. The count restarts only
 * there, since the parser keeps collecting an event until then.
 */
const eventCounter = (limit: number, refuse: () => ResponseTooLargeError): TransformStream<Uint8Array, Uint8Array> => {
	const state = { bytes: 0, afterCr: false, lineEmpty: true };
	return new TransformStream({
		transform: (chunk, controller) => {
			for (const byte of chunk) {
				if (byte === LF && state.afterCr) {
					state.afterCr = false;
					continue;
				}
				state.bytes += 1;
				if (state.bytes > limit) {
					controller.error(refuse());
					return;
				}
				const endsLine = byte === CR || byte === LF;
				if (endsLine && state.lineEmpty) {
					state.bytes = 0;
				}
				state.lineEmpty = endsLine;
				state.afterCr = byte === CR;
			}
			controller.enqueue(chunk);
		},
	});
};

/** Reads a whole stream, refusing it once it passes `limit` bytes. */
const readCounted = async (
	stream: ReadableStream<Uint8Array>,
	limit: number,
	refuse: () => ResponseTooLargeError,
): Promise<Uint8Array> => {
	const chunks: Uint8Array[] = [];
	let received = 0;
	for await (const chunk of stream) {
		received += chunk.byteLength;
		if (received > limit) {
			throw refuse();
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
};

/** The platform's own `body` getter and `clone`, found before the instance's are defined over them. */
const platformMembers = (response: Response) => {
	const prototype: object | null = Object.getPrototypeOf(response);
	const findBody = (from: object | null): (() => ReadableStream<Uint8Array> | null) | undefined =>
		from === null
			? undefined
			: (Object.getOwnPropertyDescriptor(from, 'body')?.get ?? findBody(Object.getPrototypeOf(from)));
	const getBody = findBody(prototype);
	const clone = response.clone;
	return {
		body: (): ReadableStream<Uint8Array> | null => (getBody ? getBody.call(response) : null),
		clone: (): Response => clone.call(response),
	};
};

/**
 * Defines, on the response itself, a `body` counted per event, read methods counted whole, and a `clone` counted the
 * same way. The response stays the platform's own, so its `url`, `redirected`, `type` and `bodyUsed` stay native.
 */
const countBody = (response: Response, limit: number, refuse: () => ResponseTooLargeError): Response => {
	const platform = platformMembers(response);
	const decoded = async (): Promise<Response> => {
		const source = platform.body();
		const bytes = source ? await readCounted(source, limit, refuse) : new Uint8Array();
		return new Response(bytes, { headers: response.headers });
	};
	const events: { stream?: ReadableStream<Uint8Array> | null } = {};

	Object.defineProperty(response, 'body', {
		configurable: true,
		get: () => {
			events.stream ??= platform.body()?.pipeThrough(eventCounter(limit, refuse)) ?? null;
			return events.stream;
		},
	});
	for (const read of WHOLE_BODY_READS) {
		Object.defineProperty(response, read, {
			configurable: true,
			value: async () => {
				const whole = await decoded();
				return (whole[read] as () => Promise<unknown>).call(whole);
			},
		});
	}
	Object.defineProperty(response, 'clone', {
		configurable: true,
		value: () => countBody(platform.clone(), limit, refuse),
	});
	return response;
};

/** Defines, on the response itself, a body that reads as empty, for a status that carries none. */
const emptyBody = (response: Response): Response => {
	const platform = platformMembers(response);
	Object.defineProperty(response, 'body', { configurable: true, value: null });
	for (const read of WHOLE_BODY_READS) {
		Object.defineProperty(response, read, {
			configurable: true,
			value: async () => {
				const empty = new Response(null, { headers: response.headers });
				return (empty[read] as () => Promise<unknown>).call(empty);
			},
		});
	}
	Object.defineProperty(response, 'clone', { configurable: true, value: () => emptyBody(platform.clone()) });
	return response;
};

/** The request's headers without the correlation id, copied so the caller's are untouched, and what they say of it. */
const describeRequest = (init: RequestInit | undefined): { headers: Headers; request: RefusedRequest } => {
	const headers = new Headers(init?.headers);
	const correlationId = headers.get(CORRELATION_ID_HEADER) ?? undefined;
	headers.delete(CORRELATION_ID_HEADER);
	const resumesStream = (init?.method ?? 'GET').toUpperCase() === 'GET' && headers.has('last-event-id');
	return {
		headers,
		request: {
			correlationId,
			notificationStream: headers.get('mcp-method') === 'subscriptions/listen' || resumesStream,
		},
	};
};

/**
 * Wraps a {@link Fetch} for the SDK, which passes `URL`s as well as strings, and fetches addresses named by a server,
 * such as its OAuth metadata.
 *
 * @remarks
 * {@link assertHttpScheme} checks every address before `fetch` is called. Every response is bounded by
 * `maxResponseBytes`: a body read through `.body` per event, and one read any other way as a whole. Past the limit
 * the read rejects with {@link ResponseTooLargeError}, and the request is aborted with it. The host's own rejections
 * pass through unchanged.
 *
 * @param fetch - The function every request goes through.
 * @param options - The limit, and whom to tell of a refusal.
 * @returns A `fetch` in the SDK's own type.
 */
export const toSdkFetch =
	(fetch: Fetch, { maxResponseBytes, onRefused }: SdkFetchOptions): FetchLike =>
	async (input, init) => {
		const address = typeof input === 'string' ? input : input.href;
		assertHttpScheme(new URL(address));

		const { headers, request } = describeRequest(init);
		const own = new AbortController();
		const signal = init?.signal ? AbortSignal.any([init.signal, own.signal]) : own.signal;
		const refusal: { error?: ResponseTooLargeError } = {};
		const refuse = (): ResponseTooLargeError => {
			if (refusal.error) {
				return refusal.error;
			}
			refusal.error = new ResponseTooLargeError(maxResponseBytes);
			onRefused?.(refusal.error, request);
			own.abort(refusal.error);
			return refusal.error;
		};

		const response = await fetch(address, { ...init, headers, signal });
		if (response.body === null) {
			return response;
		}
		if (NULL_BODY_STATUSES.has(response.status)) {
			own.abort();
			return emptyBody(response);
		}
		return countBody(response, maxResponseBytes, refuse);
	};
