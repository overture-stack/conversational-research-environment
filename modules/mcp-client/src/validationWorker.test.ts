import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, suite, test } from 'node:test';

import { MAX_RESPONSE_BYTES_CEILING } from './fetch.js';
import { OUTPUT_VALIDATION_WORKER_SDK_VERSION } from './generated/outputValidationWorkerSource.js';
import { type OutputCheck } from './outputValidation.js';
import {
	DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS,
	fitsHeap,
	MAX_OUTPUT_VALIDATION_HEAP_MB,
	outputValidationHeapMbFor,
	ValidationWorker,
	validationWorkerOptions,
} from './validationWorker.js';

const COUNT_SCHEMA = { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] };
const BACKTRACKING_SCHEMA = { type: 'object', properties: { s: { type: 'string', pattern: '^(a+)+$' } } };
const BACKTRACKING_INPUT = { s: `${'a'.repeat(30)}!` };

/** A recursive `anyOf` whose validation doubles its work and memory with each level of the input. */
const RECURSIVE_SCHEMA = (() => {
	const branch = { type: 'object', properties: { child: { $ref: '#/$defs/node' } }, required: ['child'] };
	return {
		type: 'object',
		properties: { tree: { $ref: '#/$defs/node' } },
		$defs: { node: { anyOf: [branch, branch] } },
	};
})();
const recursiveInput = (depth: number) => ({
	tree: Array.from({ length: depth }).reduce<unknown>((child) => ({ child }), { child: 1 }),
});

const HEAP_MB = 64;
const TIMEOUT_MS = 2_000;

/** Workers made by a test, stopped once the suite ends. */
const made: ValidationWorker[] = [];
const workerFor = (schemas: Record<string, Record<string, unknown>>, clientKey = 'client-a', heapMb = HEAP_MB) => {
	const worker = new ValidationWorker();
	made.push(worker);
	worker.register(clientKey, Object.entries(schemas), heapMb);
	return worker;
};
after(() => {
	for (const worker of made) {
		worker.stop();
	}
});

const messageOf = (check: OutputCheck): string => ('message' in check ? check.message : '');

/** Runs `work`, returning what it resolved with and how long it took. */
const timed = async <T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> => {
	const started = performance.now();
	const value = await work();
	return { value, ms: performance.now() - started };
};

suite('ValidationWorker', () => {
	test('passes conforming structured content, and reports content that does not conform', async () => {
		const worker = workerFor({ count: COUNT_SCHEMA });

		const valid = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});
		const invalid = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 'one' },
			timeoutMs: TIMEOUT_MS,
		});

		assert.deepEqual(valid, { verdict: 'valid' });
		assert.equal(invalid.verdict, 'invalid');
		assert.match(messageOf(invalid), /does not match/);
	});

	test('reports a schema that does not compile on every check of its tool', async () => {
		const worker = workerFor({ broken: { type: 'object', properties: { a: { type: 'nonsense' } } } });

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'broken',
			structuredContent: { a: 1 },
			timeoutMs: TIMEOUT_MS,
		});

		assert.match(messageOf(verdict), /invalid outputSchema/);
	});

	test('validates the result as JSON, as the server sent it', async () => {
		const worker = workerFor({ dated: { type: 'object', properties: { when: { type: 'string' } } } });

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'dated',
			structuredContent: { when: new Date(0) },
			timeoutMs: TIMEOUT_MS,
		});

		assert.deepEqual(verdict, { verdict: 'valid' });
	});

	test('fails a result nested too deeply to write out as JSON, without throwing', async () => {
		const worker = workerFor({ count: COUNT_SCHEMA });
		const deep = Array.from({ length: 10_000 }).reduce<unknown>((inner) => ({ inner }), {});

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: deep,
			timeoutMs: TIMEOUT_MS,
		});

		assert.equal(verdict.verdict, 'invalid');
		assert.match(messageOf(verdict), /nests too deeply to check/);
	});

	test('refuses a result too large to check within the heap, without sending it to the worker', async () => {
		const worker = workerFor({ count: COUNT_SCHEMA }, 'client-a', 16);
		const large = { count: 1, padding: 'x'.repeat(8 * 1024 * 1024) };

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: large,
			timeoutMs: TIMEOUT_MS,
		});

		assert.equal(verdict.verdict, 'invalid');
		assert.match(messageOf(verdict), /too large to check within outputValidationMaxHeapMb \(16 MB\)/);
		assert.equal(worker.running, false);
	});

	test('sends a result that fits the heap with room to spare', async () => {
		const worker = workerFor({ count: COUNT_SCHEMA }, 'client-a', outputValidationHeapMbFor(8 * 1024 * 1024));
		const fitting = { count: 1, padding: 'x'.repeat(1024 * 1024) };

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: fitting,
			timeoutMs: TIMEOUT_MS,
		});

		assert.deepEqual(verdict, { verdict: 'valid' });
	});

	test('gives a client’s largest response room to be checked', () => {
		const responseBytes = 128 * 1024 * 1024;
		const content = 'x'.repeat(responseBytes / 2);

		assert.ok(fitsHeap(content, outputValidationHeapMbFor(responseBytes)));
		assert.equal(fitsHeap(content, 64), false);
	});

	test('charges a result for its objects as well as its characters', () => {
		const characters = 3_000_000;
		const longValue = JSON.stringify({ padding: 'x'.repeat(characters) });
		const emptyObjects = JSON.stringify({ items: Array.from({ length: characters / 3 }, () => ({})) });

		assert.ok(Math.abs(emptyObjects.length - longValue.length) < 16, 'the two are the same length');
		assert.ok(fitsHeap(longValue, 64));
		assert.equal(fitsHeap(emptyObjects, 64), false);
	});

	test('charges a result for keys that read as array indices', () => {
		const objects = 300_000;
		const plainKeys = JSON.stringify({ items: Array.from({ length: objects }, () => ({ ab: 0 })) });
		const indexKeys = JSON.stringify({ items: Array.from({ length: objects }, () => ({ 33: 0 })) });

		assert.equal(indexKeys.length, plainKeys.length);
		assert.ok(fitsHeap(plainKeys, 64));
		assert.equal(fitsHeap(indexKeys, 64), false);
	});

	test('counts an index key whose digits are escaped', () => {
		const objects = 300_000;
		const items = (key: string): string =>
			`{"items":[${Array.from({ length: objects }, () => `{"${key}":0}`).join(',')}]}`;
		const plainKey = items('abcdefghijkl');
		const escapedDigits = items('\\u0033\\u0033');

		assert.equal(escapedDigits.length, plainKey.length);
		assert.ok(fitsHeap(plainKey, 100));
		assert.equal(fitsHeap(escapedDigits, 100), false);
	});

	test('does not count brackets inside a string as objects', () => {
		const characters = 3_000_000;
		const bracketsInText = JSON.stringify({ text: '{'.repeat(characters) });
		const emptyObjects = JSON.stringify({ items: Array.from({ length: characters / 3 }, () => ({})) });

		assert.ok(Math.abs(emptyObjects.length - bracketsInText.length) < 16, 'the two are the same length');
		assert.ok(fitsHeap(bracketsInText, 64));
		assert.equal(fitsHeap(emptyObjects, 64), false);
	});

	test('ends a check past its time limit, naming the limit', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA });

		const { value: verdict, ms } = await timed(() =>
			worker.check({
				clientKey: 'client-a',
				tool: 'slow',
				structuredContent: BACKTRACKING_INPUT,
				timeoutMs: 200,
			}),
		);

		assert.equal(verdict.verdict, 'invalid');
		assert.match(messageOf(verdict), /outputValidationTimeoutMs \(200 ms\)/);
		assert.ok(ms < 1_500, `${Math.round(ms)} ms`);
	});

	test('ends a check that runs out of memory, naming the limit, long before its time limit', async () => {
		const worker = workerFor({ recursive: RECURSIVE_SCHEMA }, 'client-a', 32);

		const { value: verdict, ms } = await timed(() =>
			worker.check({
				clientKey: 'client-a',
				tool: 'recursive',
				structuredContent: recursiveInput(30),
				timeoutMs: 30_000,
			}),
		);

		assert.equal(verdict.verdict, 'invalid');
		assert.match(messageOf(verdict), /outputValidationMaxHeapMb \(32 MB\)/);
		assert.ok(ms < 15_000, `${Math.round(ms)} ms`);
	});

	test('ends a check over many objects that must each be unique', async () => {
		const worker = workerFor({
			rows: { type: 'object', properties: { rows: { type: 'array', uniqueItems: true } } },
		});
		const rows = Array.from({ length: 20_000 }, (_, index) => ({ id: index, name: `row ${index}` }));

		const { value: verdict, ms } = await timed(() =>
			worker.check({ clientKey: 'client-a', tool: 'rows', structuredContent: { rows }, timeoutMs: 200 }),
		);

		assert.equal(verdict.verdict, 'invalid');
		assert.ok(ms < 1_500, `${Math.round(ms)} ms`);
	});

	test('starts a new worker after a check is ended, and runs the checks waiting behind it', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA, count: COUNT_SCHEMA });

		const [slow, next] = await Promise.all([
			worker.check({
				clientKey: 'client-a',
				tool: 'slow',
				structuredContent: BACKTRACKING_INPUT,
				timeoutMs: 200,
			}),
			worker.check({ clientKey: 'client-a', tool: 'count', structuredContent: { count: 1 }, timeoutMs: 200 }),
		]);

		assert.equal(slow.verdict, 'invalid');
		assert.deepEqual(next, { verdict: 'valid' });
	});

	test('times a waiting check only from when it is sent, so another server’s slow check fails alone', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA });
		worker.register('client-b', [['count', COUNT_SCHEMA]], HEAP_MB);

		const [slow, other] = await Promise.all([
			worker.check({
				clientKey: 'client-a',
				tool: 'slow',
				structuredContent: BACKTRACKING_INPUT,
				timeoutMs: 500,
			}),
			worker.check({ clientKey: 'client-b', tool: 'count', structuredContent: { count: 1 }, timeoutMs: 300 }),
		]);

		assert.equal(slow.verdict, 'invalid');
		assert.deepEqual(other, { verdict: 'valid' });
	});

	test('keeps each client’s schemas apart, even when two share an $id', async () => {
		const id = 'https://example.test/count';
		const worker = workerFor({ count: { ...COUNT_SCHEMA, $id: id } });
		worker.register(
			'client-b',
			[['count', { $id: id, type: 'object', properties: { count: { type: 'string' } }, required: ['count'] }]],
			HEAP_MB,
		);

		const first = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});
		const second = await worker.check({
			clientKey: 'client-b',
			tool: 'count',
			structuredContent: { count: 'one' },
			timeoutMs: TIMEOUT_MS,
		});
		const wrong = await worker.check({
			clientKey: 'client-b',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});

		assert.deepEqual(first, { verdict: 'valid' });
		assert.deepEqual(second, { verdict: 'valid' });
		assert.equal(wrong.verdict, 'invalid');
	});

	test('replaces a client’s schemas when it registers a new snapshot, even under the same $id', async () => {
		const id = 'https://example.test/count';
		const worker = workerFor({ count: { ...COUNT_SCHEMA, $id: id } });
		await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});

		worker.register(
			'client-a',
			[['count', { $id: id, type: 'object', properties: { count: { type: 'string' } }, required: ['count'] }]],
			HEAP_MB,
		);
		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 'one' },
			timeoutMs: TIMEOUT_MS,
		});

		assert.deepEqual(verdict, { verdict: 'valid' });
		assert.equal(worker.clients, 1);
	});

	test('keeps a client’s schemas for a new worker after the old one is ended', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA, count: COUNT_SCHEMA });
		await worker.check({
			clientKey: 'client-a',
			tool: 'slow',
			structuredContent: BACKTRACKING_INPUT,
			timeoutMs: 200,
		});

		const verdict = await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 'one' },
			timeoutMs: TIMEOUT_MS,
		});

		assert.equal(verdict.verdict, 'invalid');
		assert.match(messageOf(verdict), /does not match/);
	});

	test('cancels a check whose caller aborts while it waits, or while it runs', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA, count: COUNT_SCHEMA });
		const running = new AbortController();
		const waiting = new AbortController();

		const checks = Promise.all([
			worker.check({
				clientKey: 'client-a',
				tool: 'slow',
				structuredContent: BACKTRACKING_INPUT,
				timeoutMs: 30_000,
				signal: running.signal,
			}),
			worker.check({
				clientKey: 'client-a',
				tool: 'count',
				structuredContent: { count: 1 },
				timeoutMs: TIMEOUT_MS,
				signal: waiting.signal,
			}),
		]);
		waiting.abort();
		running.abort();
		const { value: verdicts, ms } = await timed(() => checks);

		assert.deepEqual(verdicts, [{ verdict: 'cancelled' }, { verdict: 'cancelled' }]);
		assert.ok(ms < 1_500, `${Math.round(ms)} ms`);
		assert.deepEqual(
			await worker.check({
				clientKey: 'client-a',
				tool: 'count',
				structuredContent: { count: 1 },
				timeoutMs: TIMEOUT_MS,
			}),
			{ verdict: 'valid' },
		);
	});

	test('ends a closing client’s checks, and stops the worker once the last client has closed', async () => {
		const worker = workerFor({ slow: BACKTRACKING_SCHEMA });

		const check = worker.check({
			clientKey: 'client-a',
			tool: 'slow',
			structuredContent: BACKTRACKING_INPUT,
			timeoutMs: 30_000,
		});
		worker.drop('client-a');

		assert.deepEqual(await check, { verdict: 'closed' });
		assert.equal(worker.clients, 0);
		assert.equal(worker.running, false);
	});

	test('starts no worker until a check needs one', () => {
		const worker = workerFor({ count: COUNT_SCHEMA });

		assert.equal(worker.running, false);
	});

	test('grows the worker’s heap when a client asks for more', async () => {
		const worker = workerFor({ count: COUNT_SCHEMA }, 'client-a', 48);
		await worker.check({
			clientKey: 'client-a',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});
		assert.equal(worker.heapMb, 48);

		worker.register('client-b', [['count', COUNT_SCHEMA]], 96);
		await worker.check({
			clientKey: 'client-b',
			tool: 'count',
			structuredContent: { count: 1 },
			timeoutMs: TIMEOUT_MS,
		});

		assert.equal(worker.heapMb, 96);
	});
});

suite('validation worker options', () => {
	test('starts the worker from a string, with no flags from this process, and within its heap limit', () => {
		const options = validationWorkerOptions(48);

		assert.equal(options.eval, true);
		assert.deepEqual(options.execArgv, []);
		assert.equal(options.resourceLimits?.maxOldGenerationSizeMb, 48);
	});

	test('gives the largest response allowed a heap within the ceiling', () => {
		assert.ok(outputValidationHeapMbFor(MAX_RESPONSE_BYTES_CEILING) <= MAX_OUTPUT_VALIDATION_HEAP_MB);
		assert.ok(outputValidationHeapMbFor(1024) > 0);
		assert.ok(DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS > 0);
	});

	test('carries the version of the SDK installed beside it', () => {
		const require = createRequire(import.meta.url);
		const installed = path.join(
			path.dirname(require.resolve('@modelcontextprotocol/client')),
			'..',
			'package.json',
		);

		assert.equal(OUTPUT_VALIDATION_WORKER_SDK_VERSION, JSON.parse(readFileSync(installed, 'utf8')).version);
	});
});
