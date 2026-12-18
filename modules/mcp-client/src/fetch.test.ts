import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { suite, test } from 'node:test';

import {
	assertHttpScheme,
	CORRELATION_ID_HEADER,
	type RefusedRequest,
	ResponseTooLargeError,
	type SdkFetchOptions,
	toSdkFetch,
	UnsupportedSchemeError,
} from './fetch.js';
import { type Fetch } from './types.js';

const LIMIT = 16;
const ADDRESS = 'https://mcp.example.test/mcp';
const limited: SdkFetchOptions = { maxResponseBytes: LIMIT };

const encoder = new TextEncoder();

/** A body delivered in the given chunks, as a server writing them one at a time would. */
const streamOf = (chunks: readonly string[]): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start: (controller) => {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});

/** A `Fetch` that records each call and answers with what `respond` builds, or an empty 200. */
const recording = (respond: () => Response = () => new Response(null, { status: 200 })) => {
	const calls: { input: string; init: RequestInit | undefined }[] = [];
	const fetch: Fetch = async (input, init) => {
		calls.push({ input, init });
		return respond();
	};
	return { calls, fetch };
};

/** Reads a stream to its end, returning its text. */
const readAll = async (stream: ReadableStream<Uint8Array> | null): Promise<string> => {
	assert.ok(stream);
	const chunks: Uint8Array[] = [];
	for await (const chunk of stream) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
};

const isRefusal = (error: unknown): boolean => error instanceof ResponseTooLargeError;

/** One event of `size` bytes in all, its blank line included, with the given line ending. */
const event = (size: number, ending = '\n'): string =>
	`data: ${'x'.repeat(size - 'data: '.length - 2 * ending.length)}${ending}${ending}`;

suite('toSdkFetch', () => {
	test('passes a string address to the given fetch unchanged', async () => {
		const { calls, fetch } = recording();

		await toSdkFetch(fetch, limited)('http://127.0.0.1:3000/mcp?probe=1');

		assert.deepEqual(
			calls.map(({ input }) => input),
			['http://127.0.0.1:3000/mcp?probe=1'],
		);
	});

	test('passes a URL to the given fetch as its string form', async () => {
		const { calls, fetch } = recording();

		await toSdkFetch(
			fetch,
			limited,
		)(new URL('https://mcp.example.test/.well-known/oauth-protected-resource/mcp?a=1'));

		assert.equal(typeof calls[0]?.input, 'string');
		assert.equal(calls[0]?.input, 'https://mcp.example.test/.well-known/oauth-protected-resource/mcp?a=1');
	});

	test('passes the request’s fields through, and returns the given fetch’s own response', async () => {
		const response = new Response('ok');
		const { calls, fetch } = recording(() => response);

		const returned = await toSdkFetch(fetch, limited)(ADDRESS, {
			body: '{}',
			headers: { accept: 'application/json' },
			method: 'POST',
			redirect: 'manual',
		});

		const init = calls[0]?.init;
		assert.equal(init?.method, 'POST');
		assert.equal(init?.redirect, 'manual');
		assert.equal(init?.body, '{}');
		assert.equal(new Headers(init?.headers).get('accept'), 'application/json');
		assert.equal(returned, response);
	});

	test('passes the caller’s abort to the given fetch', async () => {
		const { calls, fetch } = recording();
		const caller = new AbortController();

		await toSdkFetch(fetch, limited)(ADDRESS, { signal: caller.signal });
		caller.abort(new Error('stopped'));

		assert.equal(calls[0]?.init?.signal?.aborted, true);
		assert.equal((calls[0]?.init?.signal?.reason as Error).message, 'stopped');
	});

	test('removes the correlation id from every form of headers, without changing the caller’s', async () => {
		const { calls, fetch } = recording();
		const sdkFetch = toSdkFetch(fetch, limited);
		const record = { accept: 'application/json', [CORRELATION_ID_HEADER]: 'request-1' };
		const pairs: [string, string][] = [
			['accept', 'application/json'],
			[CORRELATION_ID_HEADER, 'request-2'],
		];
		const headers = new Headers({ accept: 'application/json', [CORRELATION_ID_HEADER]: 'request-3' });

		for (const given of [record, pairs, headers]) {
			await sdkFetch(ADDRESS, { headers: given });
		}

		for (const { init } of calls) {
			const sent = new Headers(init?.headers);
			assert.equal(sent.get('accept'), 'application/json');
			assert.equal(sent.has(CORRELATION_ID_HEADER), false);
		}
		assert.equal(record[CORRELATION_ID_HEADER], 'request-1');
		assert.equal(pairs[1]?.[1], 'request-2');
		assert.equal(headers.get(CORRELATION_ID_HEADER), 'request-3');
	});

	test('refuses every scheme but http and https, without calling the given fetch', async () => {
		const { calls, fetch } = recording();
		const sdkFetch = toSdkFetch(fetch, limited);
		const refused: [string, string][] = [
			['file:///etc/hosts', 'file:'],
			['FILE:///etc/hosts', 'file:'],
			['data:text/plain,hello', 'data:'],
			['app://renderer/index.html', 'app:'],
			['javascript:void(0)', 'javascript:'],
		];

		for (const [address, scheme] of refused) {
			await assert.rejects(
				sdkFetch(address),
				(error: unknown) =>
					error instanceof UnsupportedSchemeError &&
					error instanceof TypeError &&
					error.scheme === scheme &&
					!error.message.includes('/etc/hosts') &&
					!error.message.includes('renderer'),
				address,
			);
		}
		assert.equal(calls.length, 0);
	});

	test('passes the given fetch’s rejections through unchanged', async () => {
		const bug = new RangeError('a bug in the given fetch');
		const failure = new TypeError('fetch failed');

		await assert.rejects(
			toSdkFetch(async () => Promise.reject(bug), limited)(ADDRESS),
			(error: unknown) => error === bug,
		);
		await assert.rejects(
			toSdkFetch(async () => Promise.reject(failure), limited)(ADDRESS),
			(error: unknown) => error === failure,
		);
	});
});

suite('a response size limit, read as a whole body', () => {
	test('reads a body of exactly the limit', async () => {
		const body = 'x'.repeat(LIMIT);
		const { fetch } = recording(() => new Response(streamOf([body.slice(0, 5), body.slice(5)])));

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(await response.text(), body);
	});

	for (const read of ['text', 'json', 'arrayBuffer', 'blob', 'bytes', 'clone().json'] as const) {
		test(`refuses a body one byte past the limit through ${read}(), and aborts the request`, async () => {
			const body = `"${'x'.repeat(LIMIT - 1)}"`;
			const { calls, fetch } = recording(() => new Response(streamOf([body.slice(0, 8), body.slice(8)])));
			const response = await toSdkFetch(fetch, limited)(ADDRESS);

			const reading =
				read === 'clone().json'
					? response.clone().json()
					: (response[read] as () => Promise<unknown>).call(response);

			await assert.rejects(reading, isRefusal);
			const signal = calls[0]?.init?.signal;
			assert.equal(signal?.aborted, true);
			assert.ok(signal?.reason instanceof ResponseTooLargeError);
		});
	}

	test('counts a body labelled as an event stream as a whole when it is read whole', async () => {
		const events = Array.from({ length: 4 }, () => event(8));
		const { fetch } = recording(
			() =>
				new Response(streamOf(events), {
					status: 500,
					headers: { 'content-type': 'text/event-stream' },
				}),
		);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		await assert.rejects(response.text(), isRefusal);
	});

	test('tells onRefused, with the request’s correlation id, before the read rejects', async () => {
		const order: string[] = [];
		const { fetch } = recording(() => new Response('x'.repeat(LIMIT + 1)));
		const sdkFetch = toSdkFetch(fetch, {
			maxResponseBytes: LIMIT,
			onRefused: (error, { correlationId }) =>
				order.push(`refused ${correlationId} ${error instanceof ResponseTooLargeError}`),
		});

		const response = await sdkFetch(ADDRESS, { headers: { [CORRELATION_ID_HEADER]: 'request-7' } });
		await response.text().catch(() => order.push('rejected'));

		assert.deepEqual(order, ['refused request-7 true', 'rejected']);
	});

	test('tells onRefused which requests carried no correlation id, and which belong to the change-notification stream', async () => {
		const refused: RefusedRequest[] = [];
		const { fetch } = recording(() => new Response('x'.repeat(LIMIT + 1)));
		const sdkFetch = toSdkFetch(fetch, {
			maxResponseBytes: LIMIT,
			onRefused: (_error, request) => refused.push(request),
		});
		const requests: RequestInit[] = [
			{ method: 'GET' },
			{ method: 'POST', headers: { 'mcp-method': 'server/discover' } },
			{ method: 'POST', headers: { 'mcp-method': 'subscriptions/listen' } },
			{ method: 'GET', headers: { 'last-event-id': 'event-3' } },
		];

		for (const init of requests) {
			await (await sdkFetch(ADDRESS, init)).text().catch(() => undefined);
		}

		assert.deepEqual(refused, [
			{ correlationId: undefined, notificationStream: false },
			{ correlationId: undefined, notificationStream: false },
			{ correlationId: undefined, notificationStream: true },
			{ correlationId: undefined, notificationStream: true },
		]);
	});
});

suite('a response size limit, read as an event stream', () => {
	const eventStream = (chunks: readonly string[]) =>
		recording(() => new Response(streamOf(chunks), { headers: { 'content-type': 'text/event-stream' } }));

	test('reads many events whose total is past the limit, each within it', async () => {
		const events = Array.from({ length: 6 }, () => event(LIMIT));
		const { fetch } = eventStream(events);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(await readAll(response.body), events.join(''));
	});

	test('refuses one event past the limit, and aborts the request', async () => {
		const { calls, fetch } = eventStream([event(8), event(LIMIT + 1)]);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		await assert.rejects(readAll(response.body), isRefusal);
		assert.ok(calls[0]?.init?.signal?.reason instanceof ResponseTooLargeError);
	});

	// Every way two line endings in a row can end an event, under the event-stream format's line rules.
	const endings: [string, string][] = [
		['LF LF', '\n\n'],
		['CR CR', '\r\r'],
		['CRLF CRLF', '\r\n\r\n'],
		['LF CRLF', '\n\r\n'],
		['CRLF LF', '\r\n\n'],
		['LF CR', '\n\r'],
	];
	for (const [name, ending] of endings) {
		test(`ends an event at ${name}, even split across chunks`, async () => {
			const one = `data: ${'x'.repeat(LIMIT - 'data: '.length - ending.length)}${ending}`;
			const chunks = [...one.repeat(4)];
			const { fetch } = eventStream(chunks);

			const response = await toSdkFetch(fetch, limited)(ADDRESS);

			assert.equal(await readAll(response.body), one.repeat(4));
		});
	}

	test('ends an event at a CR closing one chunk and an LF opening the next', async () => {
		const one = `data: ${'x'.repeat(6)}\r\n\r`;
		const { fetch } = eventStream([one, `\ndata: ${'x'.repeat(6)}\r\n\r`, '\n']);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(await readAll(response.body), `${one}\ndata: ${'x'.repeat(6)}\r\n\r\n`);
	});

	test('counts an event of many CRLF lines, with no blank line, as one event', async () => {
		const lines = Array.from({ length: 6 }, () => 'data: x\r\n');
		const { fetch } = eventStream(lines);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		await assert.rejects(readAll(response.body), isRefusal);
	});

	test('returns the same stream each time the body is read', async () => {
		const { fetch } = eventStream([event(8)]);

		const response = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(response.body, response.body);
	});
});

suite('a response with no body to count', () => {
	test('returns a response whose status carries no body unchanged', async () => {
		const response = new Response(null, { status: 204 });
		const { fetch } = recording(() => response);

		const returned = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(returned, response);
		assert.equal(await returned.text(), '');
	});

	test('reads a body sent with a status that carries none as empty, and aborts the request', async () => {
		const response = new Response(null, { status: 204 });
		Object.defineProperty(response, 'body', { configurable: true, value: streamOf(['x'.repeat(LIMIT * 4)]) });
		const { calls, fetch } = recording(() => response);

		const returned = await toSdkFetch(fetch, limited)(ADDRESS);

		assert.equal(await returned.text(), '');
		assert.equal(calls[0]?.init?.signal?.aborted, true);
	});
});

suite('a counted response', () => {
	/** Serves `body` on loopback, so the response carries a real `url` and `redirected`. */
	const served = async (body: string, run: (address: string) => Promise<void>) => {
		const server = createServer((request, response) => {
			if (request.url === '/moved') {
				response.writeHead(307, { location: '/mcp' }).end();
				return;
			}
			response.end(body);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	};

	test('keeps the platform’s url and redirected, and its own type', () =>
		served('{}', async (origin) => {
			const response = await toSdkFetch(globalThis.fetch, limited)(`${origin}/moved`);

			assert.ok(response instanceof Response);
			assert.equal(response.url, `${origin}/mcp`);
			assert.equal(response.redirected, true);
		}));

	test('keeps the limit and the url on a clone', () =>
		served('x'.repeat(LIMIT + 1), async (origin) => {
			const response = await toSdkFetch(globalThis.fetch, limited)(`${origin}/mcp`);

			const clone = response.clone();

			assert.equal(clone.url, `${origin}/mcp`);
			await assert.rejects(clone.text(), isRefusal);
		}));
});

suite('ResponseTooLargeError', () => {
	test('is a TypeError naming the option and the limit, never the address', () => {
		const error = new ResponseTooLargeError(134_217_728);

		assert.ok(error instanceof TypeError);
		assert.equal(error.limit, 134_217_728);
		assert.equal(error.option, 'maxResponseBytes');
		assert.equal(error.message, 'Response exceeded maxResponseBytes (134217728 bytes)');
	});
});

suite('assertHttpScheme', () => {
	test('allows http and https', () => {
		assert.doesNotThrow(() => assertHttpScheme(new URL('http://127.0.0.1/mcp')));
		assert.doesNotThrow(() => assertHttpScheme(new URL('HTTPS://mcp.example.test/mcp')));
	});

	test('refuses any other scheme, naming only the scheme', () => {
		assert.throws(
			() => assertHttpScheme(new URL('file:///home/someone/secret.txt')),
			(error: unknown) =>
				error instanceof UnsupportedSchemeError &&
				error.scheme === 'file:' &&
				/^Refusing to fetch a file: address: only http: and https: are allowed$/.test(error.message),
		);
	});
});
