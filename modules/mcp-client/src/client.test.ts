import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
	auth,
	type AuthProvider,
	Client,
	ClientCredentialsProvider,
	extractWWWAuthenticateParams,
	type OAuthClientInformationMixed,
	type OAuthClientProvider,
	StreamableHTTPClientTransport,
	UnauthorizedError,
} from '@modelcontextprotocol/client';

import { startTestServer, type TestServer, type TestServerOptions } from '#testing/server.js';

import {
	assertCredentialTransport,
	InsecureTransportError,
	McpClient,
	type McpClientOptions,
	PROTOCOL_REVISION,
	ReconnectRequiredError,
	type SurfaceChange,
	type SurfaceRecord,
} from './client.js';
import { MAX_RESPONSE_BYTES_CEILING, ResponseTooLargeError, UnsupportedSchemeError } from './fetch.js';
import { type Fetch, type InputQuestion, type InputResolver, type RoundInfo } from './types.js';

const accept: InputResolver = async () => ({ action: 'accept', content: { confirm: true } });

const connect = (server: TestServer, options: Partial<McpClientOptions> = {}) =>
	McpClient.connect({ url: server.url, clientInfo: { name: 'mcp-client-test', version: '0.0.0' }, ...options });

/** How many `tools/call` legs the server has received. */
const toolLegs = (server: TestServer) => server.requests.filter(({ method }) => method === 'tools/call').length;

/** Runs a test against its own server, closed however the test ends. */
const withServer = async (options: TestServerOptions, test: (server: TestServer) => Promise<void>) => {
	const server = await startTestServer(options);
	try {
		await test(server);
	} finally {
		await server.close();
	}
};

const until = async (check: () => boolean, timeoutMs = 2_000) => {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) {
			assert.fail('condition not met in time');
		}
		await sleep(20);
	}
};

suite('McpClient against an in-process server', () => {
	let server: TestServer;
	let client: McpClient;

	before(async () => {
		server = await startTestServer();
		client = await connect(server, { inputResolver: accept });
	});

	after(async () => {
		await client.close();
		await server.close();
	});

	suite('confirmation rounds', () => {
		test('answers a question and echoes the round state, which the server verifies', async () => {
			const rounds: RoundInfo[] = [];
			const questions: InputQuestion[] = [];
			const asking = await connect(server, {
				inputResolver: async (question) => {
					questions.push(question);
					return { action: 'accept', content: { confirm: true } };
				},
			});

			const outcome = await asking.callTool('call-1', 'confirm', {}, { onRound: (round) => rounds.push(round) });
			await asking.close();

			assert.equal(outcome.outcome, 'result');
			assert.deepEqual(outcome.result.content, [{ type: 'text', text: 'ran' }]);
			assert.equal(outcome.rounds, 1);
			assert.equal(rounds.length, 1);
			assert.equal(rounds[0]?.callId, 'call-1');
			assert.deepEqual(rounds[0]?.keys, ['confirm']);
			assert.equal(typeof rounds[0]?.requestState, 'string');
			assert.equal(questions[0]?.questionId, 'call-1/1/confirm');
			assert.equal(questions[0]?.message, 'Run it?');
			assert.ok(server.executed.includes('confirm'));
		});

		test('passes a declined answer to the server', async () => {
			const declining = await connect(server, { inputResolver: async () => ({ action: 'decline' }) });
			const before = server.executed.length;

			const outcome = await declining.callTool('call-2', 'confirm');
			await declining.close();

			assert.equal(outcome.outcome, 'result');
			assert.deepEqual(outcome.result.content, [{ type: 'text', text: 'declined' }]);
			assert.equal(server.executed.length, before);
		});

		test('resends rounds with no questions, counting each one', async () => {
			const rounds: RoundInfo[] = [];
			let asked = 0;
			const counting = await connect(server, {
				inputResolver: async () => {
					asked += 1;
					return { action: 'accept' };
				},
			});

			const outcome = await counting.callTool(
				'call-3',
				'state_only',
				{},
				{ onRound: (round) => rounds.push(round) },
			);
			await counting.close();

			assert.equal(outcome.outcome, 'result');
			assert.deepEqual(outcome.result.content, [{ type: 'text', text: 'after 2 rounds' }]);
			assert.equal(outcome.rounds, 2);
			assert.deepEqual(
				rounds.map(({ round, keys }) => ({ round, keys })),
				[
					{ round: 1, keys: [] },
					{ round: 2, keys: [] },
				],
			);
			assert.equal(asked, 0);
			assert.equal(outcome.waitingMs, 0);
			assert.ok(outcome.wireMs >= 500, `two 250 ms pauses count as wire time, got ${outcome.wireMs}`);
		});

		test('drives input_required on prompts/get', async () => {
			const outcome = await client.getPrompt('call-4', 'confirm_prompt', { topic: 'cats' });

			assert.equal(outcome.outcome, 'result');
			assert.equal(outcome.rounds, 1);
			assert.deepEqual(outcome.result.messages, [
				{ role: 'user', content: { type: 'text', text: 'About cats' } },
			]);
		});

		test('drives input_required on resources/read', async () => {
			const outcome = await client.readResource('call-4b', 'test://confirm');

			assert.equal(outcome.outcome, 'result');
			assert.equal(outcome.rounds, 1);
			assert.deepEqual(outcome.result.contents, [{ uri: 'test://confirm', text: 'confirmed contents' }]);
		});

		test('reads a resource from a template', async () => {
			const outcome = await client.readResource('call-4c', 'test://items/7');

			assert.equal(outcome.outcome, 'result');
			assert.deepEqual(outcome.result.contents, [{ uri: 'test://items/7', text: 'item 7' }]);
		});
	});

	suite('rounds_exceeded', () => {
		test('stops after maxRounds retries', async () => {
			let asked = 0;
			const limited = await connect(server, {
				maxRounds: 2,
				inputResolver: async () => {
					asked += 1;
					return { action: 'accept', content: { confirm: true } };
				},
			});
			const before = toolLegs(server);

			const outcome = await limited.callTool('call-5', 'always_asks');
			await limited.close();

			assert.equal(outcome.outcome, 'rounds_exceeded');
			assert.equal(outcome.maxRounds, 2);
			assert.equal(outcome.rounds, 3);
			assert.equal(asked, 2);
			assert.equal(toolLegs(server) - before, 3, 'the original request and two retries');
		});

		test('allows ten retries by default, as the SDK does', async () => {
			const before = toolLegs(server);

			const outcome = await client.callTool('call-6', 'always_asks');

			assert.equal(outcome.outcome, 'rounds_exceeded');
			assert.equal(outcome.maxRounds, 10);
			assert.equal(toolLegs(server) - before, 11);
		});
	});

	suite('cancellation', () => {
		test('reports an abort in flight as cancelled, and the server sees it', async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 200);

			const outcome = await client.callTool('call-7', 'slow', {}, { signal: controller.signal });

			assert.equal(outcome.outcome, 'cancelled');
			await until(() => server.probes.at(-1)?.aborted === true);
		});

		test('reports an abort while waiting on the resolver as cancelled, and sends no retry', async () => {
			const controller = new AbortController();
			const waiting = await connect(server, {
				inputResolver: ({ signal }) =>
					new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
			});
			const before = toolLegs(server);
			setTimeout(() => controller.abort(), 100);

			const outcome = await waiting.callTool('call-8', 'confirm', {}, { signal: controller.signal });
			await waiting.close();

			assert.equal(outcome.outcome, 'cancelled');
			assert.equal(toolLegs(server) - before, 1);
			assert.ok(outcome.waitingMs >= 50, `waiting time recorded, got ${outcome.waitingMs}`);
		});

		test('reports a leg timeout as a transport error, not a cancellation', async () => {
			const impatient = await connect(server, { requestTimeoutMs: 200 });

			const outcome = await impatient.callTool('call-9', 'slow');
			await impatient.close();

			assert.equal(outcome.outcome, 'transport_error');
			assert.equal(outcome.kind, 'timeout');
		});
	});

	suite('output validation', () => {
		test('reports structured content that fails the declared output schema', async () => {
			const outcome = await client.callTool('call-10', 'bad_output');

			assert.equal(outcome.outcome, 'output_invalid');
			assert.match(outcome.message, /output schema/);
			assert.deepEqual(outcome.result.structuredContent, { count: 'not a number' });
		});

		test('does not check an error result', async () => {
			const outcome = await client.callTool('call-11', 'error_without_output');

			assert.equal(outcome.outcome, 'result');
			assert.equal(outcome.result.isError, true);
		});

		test('ends a check past its time limit as output_invalid, and the next call still runs', async () => {
			const limited = await connect(server, { outputValidationTimeoutMs: 200 });
			try {
				const started = performance.now();
				const outcome = await limited.callTool('call-14', 'backtracking_output');
				const ms = performance.now() - started;
				const next = await limited.callTool('call-15', 'bad_output');

				assert.equal(outcome.outcome, 'output_invalid');
				assert.match(outcome.message, /outputValidationTimeoutMs \(200 ms\)/);
				assert.ok(ms < 1_500, `${Math.round(ms)} ms`);
				assert.equal(next.outcome, 'output_invalid');
				assert.match(next.message, /output schema/);
			} finally {
				await limited.close();
			}
		});

		test('reports a caller’s abort during the check as cancelled', async () => {
			const aborting = new AbortController();
			const call = client.callTool('call-16', 'backtracking_output', {}, { signal: aborting.signal });
			setTimeout(() => aborting.abort(), 100);

			assert.equal((await call).outcome, 'cancelled');
		});
	});

	suite('validation options', () => {
		test('refuses a time limit or heap that is not a whole number in range', async () => {
			const refused: Partial<McpClientOptions>[] = [
				{ outputValidationTimeoutMs: 0 },
				{ outputValidationTimeoutMs: 1.5 },
				{ outputValidationMaxHeapMb: 0 },
				{ outputValidationMaxHeapMb: 1_025 },
			];

			for (const options of refused) {
				await assert.rejects(connect(server, options), RangeError, JSON.stringify(options));
			}
		});
	});

	suite('other outcomes', () => {
		test('reports a JSON-RPC error as rejected', async () => {
			const outcome = await client.callTool('call-12', 'no_such_tool');

			assert.equal(outcome.outcome, 'rejected');
			assert.equal(outcome.code, -32602);
		});

		test('is refused by the server when asked for a capability it never declared', async () => {
			const outcome = await client.callTool('call-13', 'asks_sampling');

			assert.equal(outcome.outcome, 'rejected');
			assert.equal(outcome.code, -32021);
		});

		test('reports a resolver that throws as input_failed, and the call does not run', async () => {
			const failing = await connect(server, {
				inputResolver: async () => {
					throw new Error('the dialog crashed');
				},
			});
			const before = server.executed.length;

			const outcome = await failing.callTool('call-14', 'confirm');
			await failing.close();

			assert.equal(outcome.outcome, 'input_failed');
			assert.equal(outcome.reason, 'resolver_error');
			assert.equal(outcome.message, 'the dialog crashed');
			assert.equal(server.executed.length, before);
		});

		test('reports an onRound that throws as input_failed', async () => {
			const outcome = await client.callTool(
				'call-15',
				'confirm',
				{},
				{
					onRound: () => {
						throw new Error('could not record the round');
					},
				},
			);

			assert.equal(outcome.outcome, 'input_failed');
			assert.equal(outcome.reason, 'resolver_error');
		});

		test('sends static headers with every request', async () => {
			const authed = await connect(server, { auth: { headers: { 'x-test-auth': 'token-1' } } });
			const before = server.requests.length;

			await authed.callTool('call-16', 'error_without_output');
			await authed.close();

			const sent = server.requests.slice(before);
			assert.ok(sent.length > 0);
			assert.ok(sent.every(({ headers }) => headers['x-test-auth'] === 'token-1'));
		});
	});
});

suite('refused request state', () => {
	test('reports a state that expired while the question waited', () =>
		withServer({ ttlSeconds: 1 }, async (server) => {
			const slowToAnswer = await connect(server, {
				inputResolver: async () => {
					await sleep(2_100);
					return { action: 'accept', content: { confirm: true } };
				},
			});

			const outcome = await slowToAnswer.callTool('call-17', 'confirm');
			await slowToAnswer.close();

			assert.equal(outcome.outcome, 'input_state_rejected');
			assert.ok(outcome.waitedMs >= 2_000, `waited ${outcome.waitedMs}`);
			assert.deepEqual(server.executed, []);
		}));
});

suite('transport errors', () => {
	test('reports a server that has gone away', () =>
		withServer({}, async (server) => {
			const client = await connect(server);
			await server.close();

			const outcome = await client.callTool('call-18', 'confirm');
			await client.close();

			assert.equal(outcome.outcome, 'transport_error');
			assert.equal(outcome.kind, 'network');
		}));
});

suite('surface', () => {
	test('re-reads past the response cache', () =>
		withServer({ listTtlMs: 60_000 }, async (server) => {
			const client = await connect(server);
			const raw = new Client(
				{ name: 'raw-sdk-client', version: '0.0.0' },
				{ versionNegotiation: { mode: { pin: PROTOCOL_REVISION } } },
			);
			await raw.connect(new StreamableHTTPClientTransport(new URL(server.url)));
			await raw.listTools();
			const before = client.surface;

			server.state.extraTools.push('added_later');
			const cached = await raw.listTools();
			const refreshed = await client.refreshSurface();
			await raw.close();
			await client.close();

			assert.ok(!cached.tools.some(({ name }) => name === 'added_later'), 'the SDK serves its cached list');
			assert.ok(refreshed.snapshot.tools.some(({ name }) => name === 'added_later'));
			assert.notEqual(refreshed.hash, before.hash);
		}));

	test('has a hash unchanged by the server version, cache fields or result-level _meta', async () => {
		const surfaceOf = async (options: TestServerOptions) => {
			let surface: SurfaceRecord | undefined;
			await withServer(options, async (server) => {
				const client = await connect(server);
				surface = client.surface;
				await client.close();
			});
			return surface;
		};

		const a = await surfaceOf({ version: '1.0.0' });
		const b = await surfaceOf({ version: '2.0.0', listTtlMs: 60_000 });
		const c = await surfaceOf({ version: '1.0.0', instructions: 'Use the tools carefully.' });

		assert.equal(a?.server?.version, '1.0.0');
		assert.equal(b?.server?.version, '2.0.0');
		assert.equal(a?.hash, b?.hash);
		assert.notEqual(a?.hash, c?.hash, 'instructions are part of the surface');
		assert.equal(c?.snapshot.instructions, 'Use the tools carefully.');
	});

	test('records the server version a redeploy reports', () =>
		withServer({ version: '1.0.0' }, async (server) => {
			const client = await connect(server);
			server.state.version = '1.1.0';
			const refreshed = await client.refreshSurface();
			await client.close();

			assert.equal(refreshed.server?.version, '1.1.0');
			assert.equal(client.surface.server?.version, '1.1.0');
		}));

	test('asks for a reconnect when a redeploy advertises a new list', () =>
		withServer({}, async (server) => {
			server.state.prompts = false;
			const client = await connect(server);
			const before = client.surface;
			server.state.prompts = true;

			await assert.rejects(client.refreshSurface(), (error: unknown) => {
				assert.ok(error instanceof ReconnectRequiredError);
				assert.deepEqual(error.kinds, ['prompts']);
				return true;
			});
			await client.close();

			assert.equal(client.surface, before, 'the previous snapshot is kept');
		}));

	test('reports list changes once opted in', () =>
		withServer({}, async (server) => {
			const changes: SurfaceChange[] = [];
			const client = await connect(server, {
				changeNotifications: { onChange: (change) => changes.push(change) },
			});
			try {
				// The listen stream opens in the background. The SDK debounces changes for 300 ms, so notify once.
				await until(() => server.requests.some(({ method }) => method === 'subscriptions/listen'));
				await sleep(100);
				server.notify.toolsChanged();
				await until(() => changes.length > 0);

				assert.deepEqual(changes, [{ kind: 'tools' }]);
			} finally {
				await client.close();
			}
		}));

	test('opens no listen stream by default', () =>
		withServer({}, async (server) => {
			const client = await connect(server);
			await client.callTool('call-19', 'error_without_output');
			await client.close();

			assert.ok(server.requests.length > 0);
			assert.ok(!server.requests.some(({ method }) => method === 'subscriptions/listen'));
		}));

	test('records resources and resource templates', () =>
		withServer({}, async (server) => {
			const client = await connect(server);
			const { snapshot } = client.surface;
			await client.close();

			assert.deepEqual(
				snapshot.resources.map(({ uri }) => uri),
				['test://confirm'],
			);
			assert.deepEqual(
				snapshot.resourceTemplates.map(({ uriTemplate }) => uriTemplate),
				['test://items/{id}'],
			);
		}));
});

suite('authentication', () => {
	test('an AuthProvider refreshes its token after a 401 and the request is retried', () =>
		withServer({ requireToken: 'fresh' }, async (server) => {
			let token = 'stale';
			let refreshed = 0;
			const client = await connect(server, {
				auth: {
					provider: {
						token: async () => token,
						onUnauthorized: async () => {
							refreshed += 1;
							token = 'fresh';
						},
					},
				},
			});

			const outcome = await client.callTool('call-20', 'error_without_output');
			await client.close();

			assert.equal(outcome.outcome, 'result');
			assert.equal(refreshed, 1);
			assert.ok(server.requests.some(({ headers }) => headers.authorization === 'Bearer fresh'));
		}));

	test('connecting with credentials over plain HTTP to another host is refused before any request', async () => {
		await assert.rejects(
			McpClient.connect({
				url: 'http://mcp.example.test/mcp',
				clientInfo: { name: 'mcp-client-test', version: '0.0.0' },
				auth: { headers: { Authorization: 'Bearer secret' } },
			}),
			(error: unknown) =>
				error instanceof InsecureTransportError &&
				error instanceof TypeError &&
				error.host === 'mcp.example.test' &&
				/^Refusing to send credentials over plain HTTP to mcp\.example\.test: use https/.test(error.message),
		);
	});

	test('credentials over plain HTTP are allowed to loopback, over HTTPS, or by explicit opt-in', () => {
		const allowed: [string, Parameters<typeof assertCredentialTransport>[1]][] = [
			['http://127.0.0.1:3000/mcp', { hasCredential: true }],
			['http://127.8.9.10/mcp', { hasCredential: true }],
			['http://localhost/mcp', { hasCredential: true }],
			['http://[::1]/mcp', { hasCredential: true }],
			['https://mcp.example.test/mcp', { hasCredential: true }],
			['http://mcp.example.test/mcp', { hasCredential: false }],
			['http://mcp.example.test/mcp', { hasCredential: true, allowInsecureHttp: true }],
		];

		for (const [url, options] of allowed) {
			assert.doesNotThrow(() => assertCredentialTransport(new URL(url), options), url);
		}
		assert.throws(
			() => assertCredentialTransport(new URL('http://127.example.test/mcp'), { hasCredential: true }),
			InsecureTransportError,
		);
		assert.throws(
			() =>
				assertCredentialTransport(new URL('http://model.example.test/v1'), {
					hasCredential: true,
					credentialDescription: 'the API key',
				}),
			{ message: /^Refusing to send the API key over plain HTTP to model\.example\.test: / },
		);
	});
});

suite('connecting', () => {
	test('throws when the surface cannot be read', () =>
		withServer({ failMethod: 'tools/list' }, async (server) => {
			await assert.rejects(connect(server));
		}));

	test('connects even when the host’s onError throws', () =>
		withServer({ maxSubscriptions: 0 }, async (server) => {
			let reported = 0;
			const client = await connect(server, {
				changeNotifications: { onChange: () => undefined },
				onError: () => {
					reported += 1;
					throw new Error('host onError threw');
				},
			});
			try {
				await until(() => reported > 0);
				const outcome = await client.callTool('call-21', 'error_without_output');

				assert.equal(outcome.outcome, 'result');
			} finally {
				await client.close();
			}
		}));

	test('reports a background failure, such as a refused change-notification stream', () =>
		withServer({ maxSubscriptions: 0 }, async (server) => {
			const errors: Error[] = [];
			const client = await connect(server, {
				changeNotifications: { onChange: () => undefined },
				onError: (error) => errors.push(error),
			});
			try {
				await until(() => errors.length > 0);
			} finally {
				await client.close();
			}
		}));
});

/** An authorization server that exists only inside a test's `fetch`, which answers for it. Never contacted. */
const AUTH_ORIGIN = 'http://127.0.0.1:9';

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A `Fetch` that records every address it is given, answers OAuth discovery, registration and token requests for
 * {@link AUTH_ORIGIN} and the server's protected-resource metadata, and sends everything else to the server.
 */
const signInFetch = (server: TestServer) => {
	const addresses: string[] = [];
	const fetch: Fetch = async (input, init) => {
		addresses.push(input);
		const { origin, pathname } = new URL(input);
		if (origin === AUTH_ORIGIN) {
			switch (pathname) {
				case '/.well-known/oauth-authorization-server':
					return json({
						issuer: AUTH_ORIGIN,
						authorization_endpoint: `${AUTH_ORIGIN}/authorize`,
						token_endpoint: `${AUTH_ORIGIN}/token`,
						registration_endpoint: `${AUTH_ORIGIN}/register`,
						response_types_supported: ['code'],
						grant_types_supported: ['authorization_code', 'client_credentials'],
						token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'],
						code_challenge_methods_supported: ['S256'],
					});
				case '/token':
					return json({ access_token: 'fresh', token_type: 'Bearer', expires_in: 3600 });
				case '/register':
					return json({ client_id: 'registered', redirect_uris: ['http://127.0.0.1/callback'] }, 201);
				default:
					return json({ error: 'not_found' }, 404);
			}
		}
		if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
			return json({ resource: server.url, authorization_servers: [AUTH_ORIGIN] });
		}
		return globalThis.fetch(input, init);
	};
	return { addresses, fetch };
};

/** An `AuthProvider` that signs in through `oauth` on a 401, as the SDK's own adapter for an OAuth provider does. */
const signingIn = (oauth: OAuthClientProvider, token: () => Promise<string | undefined>): AuthProvider => ({
	token,
	onUnauthorized: async ({ response, serverUrl, fetchFn }) => {
		const { resourceMetadataUrl } = extractWWWAuthenticateParams(response);
		if ((await auth(oauth, { serverUrl, resourceMetadataUrl, fetchFn })) !== 'AUTHORIZED') {
			throw new UnauthorizedError();
		}
	},
});

suite('a given fetch', () => {
	test('serves every request to the server, including the change-notification stream, with string addresses only', () =>
		withServer({}, async (server) => {
			const inputs: unknown[] = [];
			const fetch: Fetch = async (input, init) => {
				inputs.push(input);
				return globalThis.fetch(input, init);
			};
			const client = await connect(server, { fetch, changeNotifications: { onChange: () => undefined } });
			try {
				await until(() => server.requests.some(({ method }) => method === 'subscriptions/listen'));
				const outcome = await client.callTool('call-30', 'error_without_output');

				assert.equal(outcome.outcome, 'result');
				assert.ok(server.requests.some(({ method }) => method === 'tools/list'));
				assert.ok(server.requests.some(({ method }) => method === 'tools/call'));
				assert.equal(inputs.length, server.requests.length);
				assert.ok(inputs.every((input) => typeof input === 'string'));
			} finally {
				await client.close();
			}
		}));

	test('refuses a server address with a scheme other than http or https, before calling fetch', async () => {
		let calls = 0;
		const fetch: Fetch = async () => {
			calls += 1;
			return new Response(null, { status: 500 });
		};

		for (const url of ['file:///tmp/mcp', 'app://renderer/mcp']) {
			await assert.rejects(
				McpClient.connect({ url, clientInfo: { name: 'mcp-client-test', version: '0.0.0' }, fetch }),
				(error: unknown) => error instanceof UnsupportedSchemeError,
				url,
			);
		}
		assert.equal(calls, 0);
	});

	test('serves sign-in discovery and token requests', () =>
		withServer({ requireToken: 'fresh' }, async (server) => {
			const { addresses, fetch } = signInFetch(server);
			const oauth = new ClientCredentialsProvider({ clientId: 'cre', clientSecret: 'not-a-secret' });
			const client = await connect(server, {
				fetch,
				auth: { provider: signingIn(oauth, async () => (await oauth.tokens())?.access_token) },
			});
			const outcome = await client.callTool('call-31', 'error_without_output');
			await client.close();

			assert.equal(outcome.outcome, 'result');
			assert.ok(addresses.some((address) => address.includes('/.well-known/oauth-protected-resource')));
			assert.ok(addresses.includes(`${AUTH_ORIGIN}/.well-known/oauth-authorization-server`));
			assert.ok(addresses.includes(`${AUTH_ORIGIN}/token`));
		}));

	test('serves sign-in registration requests', () =>
		withServer({ requireToken: 'fresh' }, async (server) => {
			const { addresses, fetch } = signInFetch(server);
			let registered: OAuthClientInformationMixed | undefined;
			const oauth: OAuthClientProvider = {
				redirectUrl: 'http://127.0.0.1/callback',
				clientMetadata: {
					client_name: 'mcp-client-test',
					redirect_uris: ['http://127.0.0.1/callback'],
					grant_types: ['authorization_code'],
					token_endpoint_auth_method: 'none',
				},
				clientInformation: () => registered,
				saveClientInformation: (information) => {
					registered = information;
				},
				tokens: () => undefined,
				saveTokens: () => undefined,
				redirectToAuthorization: () => undefined,
				saveCodeVerifier: () => undefined,
				codeVerifier: () => 'verifier',
			};

			await assert.rejects(
				connect(server, { fetch, auth: { provider: signingIn(oauth, async () => undefined) } }),
			);

			assert.ok(addresses.includes(`${AUTH_ORIGIN}/register`));
			assert.equal(registered?.client_id, 'registered');
		}));

	test('refuses an address from the server with another scheme, and reports the call as a network failure', () =>
		withServer(
			{ requireToken: 'good', wwwAuthenticate: 'Bearer resource_metadata="file:///etc/hosts"' },
			async (server) => {
				const { addresses, fetch } = signInFetch(server);
				let token = 'good';
				const oauth = new ClientCredentialsProvider({ clientId: 'cre', clientSecret: 'not-a-secret' });
				const client = await connect(server, {
					fetch,
					auth: { provider: signingIn(oauth, async () => token) },
				});
				token = 'expired';

				const outcome = await client.callTool('call-32', 'error_without_output');
				await client.close();

				assert.equal(outcome.outcome, 'transport_error');
				assert.equal(outcome.kind, 'network');
				assert.match(outcome.message, /file:/);
				assert.ok(!addresses.some((address) => address.startsWith('file:')));
			},
		));

	test('reports a TypeError during sign-in discovery as a network failure, rather than asking the server instead', () =>
		withServer({ requireToken: 'good' }, async (server) => {
			const signIn = signInFetch(server);
			const fetch: Fetch = async (input, init) => {
				if (new URL(input).pathname.startsWith('/.well-known/oauth-protected-resource')) {
					signIn.addresses.push(input);
					throw new TypeError('fetch failed');
				}
				return signIn.fetch(input, init);
			};
			let token = 'good';
			const oauth = new ClientCredentialsProvider({ clientId: 'cre', clientSecret: 'not-a-secret' });
			const client = await connect(server, { fetch, auth: { provider: signingIn(oauth, async () => token) } });
			token = 'expired';

			const outcome = await client.callTool('call-33', 'error_without_output');
			await client.close();

			assert.equal(outcome.outcome, 'transport_error');
			assert.equal(outcome.kind, 'network');
			assert.ok(!signIn.addresses.some((address) => address.includes('/.well-known/oauth-authorization-server')));
		}));

	test('reports a rejection of another type as itself, unconverted', () =>
		withServer({}, async (server) => {
			let failing = false;
			const fetch: Fetch = async (input, init) => {
				if (failing) {
					throw new RangeError('a bug in the given fetch');
				}
				return globalThis.fetch(input, init);
			};
			const client = await connect(server, { fetch });
			failing = true;

			const outcome = await client.callTool('call-34', 'error_without_output');
			await client.close();

			assert.equal(outcome.outcome, 'transport_error');
			assert.equal(outcome.kind, 'unknown');
			assert.equal(outcome.message, 'a bug in the given fetch');
		}));
});

suite('a response size limit', () => {
	const LIMIT = 64 * 1024;
	const TIMEOUT_MS = 3_000;
	/** Well inside the timeout, so an answer this fast came from the refusal, not from waiting it out. */
	const PROMPTLY_MS = 1_500;
	const limited: Partial<McpClientOptions> = { maxResponseBytes: LIMIT, requestTimeoutMs: TIMEOUT_MS };
	/** For a test that runs the 3 s `slow` tool, which `TIMEOUT_MS` would end. */
	const limitedSlow: Partial<McpClientOptions> = { ...limited, requestTimeoutMs: 10_000 };

	const encoder = new TextEncoder();
	const sseHeaders = { 'content-type': 'text/event-stream' };
	const notice = '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":1}}';

	/** Runs `work`, returning what it resolved with and how long it took. */
	const timed = async <T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> => {
		const started = performance.now();
		const value = await work();
		return { value, ms: performance.now() - started };
	};

	/** The `Mcp-Method` header of a request, as the SDK sets it. */
	const mcpMethodOf = (init: RequestInit | undefined) => new Headers(init?.headers).get('mcp-method');

	/**
	 * The server's own `subscriptions/listen` stream, cut after its acknowledgement of the subscription, which
	 * connecting waits for, and continued by `then`. The server itself never sends an event an id.
	 */
	const listenStream = async (
		input: string,
		init: RequestInit | undefined,
		then: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
	): Promise<Response> => {
		const reader = (await globalThis.fetch(input, init)).body?.getReader();
		return new Response(
			new ReadableStream<Uint8Array>({
				start: async (controller) => {
					const acknowledgement = await reader?.read();
					if (acknowledgement?.value) {
						controller.enqueue(acknowledgement.value);
					}
					then(controller);
				},
				cancel: (reason) => reader?.cancel(reason),
			}),
			{ headers: sseHeaders },
		);
	};

	for (const as of ['json', 'event-stream'] as const) {
		test(`refuses an oversized answer to the first request while connecting, sent as ${as}, and closes the connection`, () =>
			withServer({ endless: { method: 'server/discover', as } }, async (server) => {
				const { value: error, ms } = await timed(() =>
					connect(server, limited).catch((caught: unknown) => caught),
				);

				assert.ok(error instanceof ResponseTooLargeError, String(error));
				assert.ok(ms < PROMPTLY_MS, `${Math.round(ms)} ms`);
				await until(() => server.endless.length > 0 && server.endless.every(({ closed }) => closed));
			}));

		test(`refuses an oversized tools/list while connecting, sent as ${as}, and closes the connection`, () =>
			withServer({ endless: { method: 'tools/list', as } }, async (server) => {
				const { value: error, ms } = await timed(() =>
					connect(server, limited).catch((caught: unknown) => caught),
				);

				assert.ok(error instanceof ResponseTooLargeError, String(error));
				assert.ok(ms < PROMPTLY_MS, `${Math.round(ms)} ms`);
				await until(() => server.endless.length > 0 && server.endless.every(({ closed }) => closed));
			}));

		test(`refuses an oversized tools/list on a refresh, sent as ${as}, keeping the previous surface`, async () => {
			const options: TestServerOptions = {};
			await withServer(options, async (server) => {
				const client = await connect(server, limited);
				const before = client.surface;
				try {
					options.endless = { method: 'tools/list', as };
					const { value: error, ms } = await timed(() =>
						client.refreshSurface().catch((caught: unknown) => caught),
					);

					assert.ok(error instanceof ResponseTooLargeError, String(error));
					assert.ok(ms < PROMPTLY_MS, `${Math.round(ms)} ms`);
					assert.equal(client.surface, before);
					await until(() => server.endless.length > 0 && server.endless.every(({ closed }) => closed));
				} finally {
					await client.close();
				}
			});
		});

		test(`ends a call whose result is oversized, sent as ${as}, as too large`, async () => {
			const options: TestServerOptions = {};
			await withServer(options, async (server) => {
				const client = await connect(server, limited);
				try {
					options.endless = { method: 'tools/call', as };
					const { value: outcome, ms } = await timed(() =>
						client.callTool('call-40', 'error_without_output'),
					);

					assert.equal(outcome.outcome, 'transport_error');
					assert.equal(outcome.kind, 'response_too_large');
					assert.ok(ms < PROMPTLY_MS, `${Math.round(ms)} ms`);
					await until(() => server.endless.length === 1 && server.endless[0]?.closed === true);
				} finally {
					await client.close();
				}
			});
		});
	}

	test('ends a call whose oversized answer is an HTTP error as too large, not as an HTTP failure', async () => {
		const options: TestServerOptions = {};
		await withServer(options, async (server) => {
			const client = await connect(server, limited);
			try {
				options.endless = { method: 'tools/call', as: 'json', status: 500 };
				const outcome = await client.callTool('call-41', 'error_without_output');

				assert.equal(outcome.outcome, 'transport_error');
				assert.equal(outcome.kind, 'response_too_large');
			} finally {
				await client.close();
			}
		});
	});

	test('lets a late oversized event, on the stream of a call that has returned, leave the next call alone', () =>
		withServer({}, async (server) => {
			const late: { stream?: ReadableStreamDefaultController<Uint8Array>; signal?: AbortSignal } = {};
			const fetch: Fetch = async (input, init) => {
				const answer = await globalThis.fetch(input, init);
				if (mcpMethodOf(init) !== 'tools/call' || late.stream) {
					return answer;
				}
				const frame = `event: message\ndata: ${await answer.text()}\n\n`;
				late.signal = init?.signal ?? undefined;
				return new Response(
					new ReadableStream<Uint8Array>({
						start: (controller) => {
							controller.enqueue(encoder.encode(frame));
							late.stream = controller;
						},
					}),
					{ headers: sseHeaders },
				);
			};
			const client = await connect(server, { ...limitedSlow, fetch });
			try {
				const first = await client.callTool('call-42', 'error_without_output');
				const next = client.callTool('call-43', 'slow');
				await until(() => server.probes.length === 1);
				late.stream?.enqueue(encoder.encode(`data: ${'x'.repeat(LIMIT)}\n\n`));
				await until(() => late.signal?.aborted === true);

				assert.equal(first.outcome, 'result');
				assert.ok(late.signal?.reason instanceof ResponseTooLargeError);
				const outcome = await next;
				assert.equal(outcome.outcome, 'result');
				assert.deepEqual(outcome.result.content, [{ type: 'text', text: 'finished' }]);
			} finally {
				await client.close();
			}
		}));

	test('reports a refused change-notification event, resumed or not, without ending a call in flight', () =>
		withServer({}, async (server) => {
			const opened: { lastEventId: string | null; signal: AbortSignal | undefined }[] = [];
			const errors: Error[] = [];
			const oversized = encoder.encode(`data: ${'x'.repeat(LIMIT)}\n\n`);
			const resumable = (id: string) => encoder.encode(`retry: 50\nid: ${id}\ndata: ${notice}\n\n`);
			/** Sends `chunk` once the slow call is running, so its refusal lands while a call is in flight. */
			const duringCall = (controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) =>
				void until(() => server.probes.length > 0, TIMEOUT_MS).then(() => controller.enqueue(chunk));
			const fetch: Fetch = async (input, init) => {
				const lastEventId = new Headers(init?.headers).get('last-event-id');
				const resumes = (init?.method ?? 'GET') === 'GET' && lastEventId !== null;
				if (mcpMethodOf(init) !== 'subscriptions/listen' && !resumes) {
					return globalThis.fetch(input, init);
				}
				opened.push({ lastEventId, signal: init?.signal ?? undefined });
				if (resumes) {
					// The first resumption sends an oversized event too; later ones stay quiet.
					const first = opened.length === 2;
					return new Response(
						new ReadableStream<Uint8Array>({
							start: (controller) => {
								controller.enqueue(resumable(`event-${opened.length}`));
								if (first) {
									duringCall(controller, oversized);
								}
							},
						}),
						{ headers: sseHeaders },
					);
				}
				return listenStream(input, init, (controller) => {
					controller.enqueue(resumable('event-1'));
					duringCall(controller, oversized);
				});
			};
			const client = await connect(server, {
				...limitedSlow,
				fetch,
				changeNotifications: { onChange: () => undefined },
				onError: (error) => errors.push(error),
			});
			try {
				const call = client.callTool('call-44', 'slow');
				await until(() => opened[1]?.signal?.aborted === true, TIMEOUT_MS);

				assert.equal(opened[0]?.lastEventId, null);
				assert.equal(opened[1]?.lastEventId, 'event-1');
				assert.ok(opened[0]?.signal?.reason instanceof ResponseTooLargeError);
				assert.ok(opened[1]?.signal?.reason instanceof ResponseTooLargeError);
				assert.equal(server.probes[0]?.finished, false);
				const outcome = await call;
				assert.equal(outcome.outcome, 'result');
				assert.deepEqual(outcome.result.content, [{ type: 'text', text: 'finished' }]);
				assert.ok(errors.some(({ message }) => message.includes('maxResponseBytes')));
			} finally {
				await client.close();
			}
		}));

	test('connects although an event on the change-notification stream is refused while connecting', () =>
		withServer({}, async (server) => {
			const listens: (AbortSignal | undefined)[] = [];
			const errors: Error[] = [];
			const fetch: Fetch = async (input, init) => {
				if (mcpMethodOf(init) !== 'subscriptions/listen') {
					return globalThis.fetch(input, init);
				}
				listens.push(init?.signal ?? undefined);
				return listenStream(input, init, (controller) =>
					controller.enqueue(encoder.encode(`data: ${'x'.repeat(LIMIT)}\n\n`)),
				);
			};

			const client = await connect(server, {
				...limited,
				fetch,
				changeNotifications: { onChange: () => undefined },
				onError: (error) => errors.push(error),
			});
			try {
				await until(() => listens[0]?.aborted === true);

				assert.ok(listens[0]?.reason instanceof ResponseTooLargeError);
				assert.equal((await client.callTool('call-45', 'error_without_output')).outcome, 'result');
			} finally {
				await client.close();
			}
		}));

	test('refuses an oversized sign-in response from another origin while connecting', () =>
		withServer({ requireToken: 'fresh' }, async (server) => {
			const signIn = signInFetch(server);
			const fetch: Fetch = async (input, init) =>
				new URL(input).pathname === '/.well-known/oauth-authorization-server'
					? json({ issuer: AUTH_ORIGIN, padding: 'x'.repeat(LIMIT) })
					: signIn.fetch(input, init);
			const oauth = new ClientCredentialsProvider({ clientId: 'cre', clientSecret: 'not-a-secret' });

			const error = await connect(server, {
				...limited,
				fetch,
				auth: { provider: signingIn(oauth, async () => (await oauth.tokens())?.access_token) },
			}).catch((caught: unknown) => caught);

			assert.ok(error instanceof ResponseTooLargeError, String(error));
		}));

	test('applies the limit the client is given', () =>
		withServer({}, async (server) => {
			const error = await connect(server, { maxResponseBytes: 64 }).catch((caught: unknown) => caught);

			assert.ok(error instanceof ResponseTooLargeError, String(error));
			assert.equal(error.limit, 64);
		}));

	test('refuses a limit that is not a whole number of bytes from 1 to the ceiling', async () => {
		let calls = 0;
		const fetch: Fetch = async () => {
			calls += 1;
			return new Response(null, { status: 500 });
		};

		for (const maxResponseBytes of [0, -1, 1.5, Number.NaN, MAX_RESPONSE_BYTES_CEILING + 1]) {
			await assert.rejects(
				McpClient.connect({
					url: 'http://127.0.0.1:9/mcp',
					clientInfo: { name: 'mcp-client-test', version: '0.0.0' },
					fetch,
					maxResponseBytes,
				}),
				RangeError,
				String(maxResponseBytes),
			);
		}
		assert.equal(calls, 0);
	});
});
