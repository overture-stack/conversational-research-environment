import assert from 'node:assert/strict';
import { after, before, suite, test } from 'node:test';

import { type Fetch } from '@overture-stack/mcp-client';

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
});
