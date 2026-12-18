import assert from 'node:assert/strict';
import { after, before, mock, suite, test } from 'node:test';

import { type Fetch, McpClient } from '@overture-stack/mcp-client';

import { createHarness } from '#testing/harness.js';
import { startTestServer, type TestServer } from '#testing/server.js';

import { Connections } from './connections.js';

suite('Connections', () => {
	let first: TestServer;
	let second: TestServer;

	before(async () => {
		[first, second] = await Promise.all([startTestServer(), startTestServer()]);
	});

	after(async () => {
		await Promise.all([first.close(), second.close()]);
	});

	test('lists servers in configuration order, whichever connects first', async () => {
		// Holds the first server's requests until the second has connected, so the second finishes first.
		const held = Promise.withResolvers<undefined>();
		const fetch: Fetch = async (input, init) => {
			if (new URL(input).origin === new URL(first.url).origin) {
				await held.promise;
			}
			return globalThis.fetch(input, init);
		};
		const { options } = createHarness(first, [], {
			fetch,
			servers: [
				{ key: 'first', containsOnlyOpenData: true, connection: { url: first.url } },
				{ key: 'second', containsOnlyOpenData: true, connection: { url: second.url } },
			],
		});
		const connections = new Connections(options, async () => ({ action: 'cancel' }));
		const [firstConfig, secondConfig] = options.servers;
		assert.ok(firstConfig && secondConfig);

		try {
			const connectingFirst = connections.connect(firstConfig);
			await connections.connect(secondConfig);
			held.resolve(undefined);
			await connectingFirst;

			assert.deepEqual(connections.keys(), ['first', 'second']);
			assert.deepEqual(
				connections.all().map(({ config }) => config.key),
				['first', 'second'],
			);
			assert.deepEqual(
				connections.surfaceServers().map(({ key }) => key),
				['first', 'second'],
			);
		} finally {
			held.resolve(undefined);
			await connections.close();
		}
	});

	test('closes a client that finishes reconnecting after the connections closed, and keeps it out', async () => {
		const growing = await startTestServer();
		growing.state.prompts = false;
		// Once armed, lets the old client's re-read through, then holds the reconnect's requests.
		const gate = { armed: false, passed: 0 };
		const reached = Promise.withResolvers<undefined>();
		const held = Promise.withResolvers<undefined>();
		const fetch: Fetch = async (input, init) => {
			if (gate.armed && gate.passed++ > 0) {
				reached.resolve(undefined);
				await held.promise;
			}
			return globalThis.fetch(input, init);
		};
		const { options } = createHarness(growing, [], {
			fetch,
			servers: [{ key: 'growing', connection: { url: growing.url } }],
		});
		const connections = new Connections(options, async () => ({ action: 'cancel' }));
		const [config] = options.servers;
		assert.ok(config);
		const closes = mock.method(McpClient.prototype, 'close');

		try {
			await connections.connect(config);
			growing.state.prompts = true;
			gate.armed = true;
			const refreshing = connections.refreshAll(new AbortController().signal);
			await reached.promise;
			await connections.close();
			held.resolve(undefined);
			const failures = await refreshing;

			assert.match(failures[0] ?? '', /^growing: reconnecting failed: /);
			assert.equal(
				new Set(closes.mock.calls.map((call) => call.this)).size,
				2,
				'the old client and the one the reconnect opened',
			);
		} finally {
			held.resolve(undefined);
			closes.mock.restore();
			await connections.close();
			await growing.close();
		}
	});
});
