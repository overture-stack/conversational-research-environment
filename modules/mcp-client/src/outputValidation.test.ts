import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { type Tool } from '@modelcontextprotocol/client';

import {
	checkToolOutput,
	MAX_OUTPUT_SCHEMA_BYTES,
	MAX_OUTPUT_SCHEMA_DEPTH,
	type OutputCheck,
	screenOutputSchemas,
} from './outputValidation.js';

const COUNT_SCHEMA = { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] };

const tool = (name: string, outputSchema?: Record<string, unknown>) =>
	({ name, inputSchema: { type: 'object' }, ...(outputSchema && { outputSchema }) }) as Tool;

const result = (structuredContent?: unknown, isError?: boolean) => ({
	content: [],
	...(structuredContent !== undefined && { structuredContent: structuredContent as Record<string, unknown> }),
	...(isError !== undefined && { isError }),
});

/** A schema nested `levels` objects deep. */
const nested = (levels: number): Record<string, unknown> =>
	Array.from({ length: levels }).reduce<Record<string, unknown>>(
		(schema) => ({ type: 'object', properties: { next: schema } }),
		{ type: 'string' },
	);

/** A check that records what it was asked, and answers `answer`. */
const recordingCheck = (answer: OutputCheck = { verdict: 'valid' }) => {
	const asked: { tool: string; structuredContent: unknown }[] = [];
	return {
		asked,
		check: async (toolName: string, structuredContent: unknown): Promise<OutputCheck> => {
			asked.push({ tool: toolName, structuredContent });
			return answer;
		},
	};
};

suite('screenOutputSchemas', () => {
	test('keeps a schema within the limits for the worker', () => {
		const schemas = screenOutputSchemas([tool('count', COUNT_SCHEMA), tool('plain')]);

		assert.deepEqual([...schemas], [['count', { schema: COUNT_SCHEMA }]]);
	});

	test('refuses a schema nested past the depth limit', () => {
		const screened = screenOutputSchemas([tool('deep', nested(MAX_OUTPUT_SCHEMA_DEPTH))]).get('deep');

		assert.match(screened && 'refused' in screened ? screened.refused : '', /nests deeper than 32 levels/);
	});

	test('refuses a schema past the size limit', () => {
		const large = { type: 'object', description: 'x'.repeat(MAX_OUTPUT_SCHEMA_BYTES) };

		const screened = screenOutputSchemas([tool('large', large)]).get('large');

		assert.match(screened && 'refused' in screened ? screened.refused : '', /larger than 65536 bytes/);
	});

	test('refuses an asynchronous schema, at the root or nested', () => {
		const root = { $async: true, type: 'object' };
		const inside = { type: 'object', properties: { count: { $async: true, type: 'number' } } };

		const schemas = screenOutputSchemas([tool('root', root), tool('inside', inside)]);

		for (const name of ['root', 'inside']) {
			const screened = schemas.get(name);
			assert.match(screened && 'refused' in screened ? screened.refused : '', /\$async/, name);
		}
	});
});

suite('checkToolOutput', () => {
	test('asks the check about the structured content of a tool with a schema', async () => {
		const schemas = screenOutputSchemas([tool('count', COUNT_SCHEMA)]);
		const { asked, check } = recordingCheck({ verdict: 'invalid', message: 'count must be number' });

		const verdict = await checkToolOutput({ check, name: 'count', result: result({ count: 'one' }), schemas });

		assert.deepEqual(verdict, { verdict: 'invalid', message: 'count must be number' });
		assert.deepEqual(asked, [{ tool: 'count', structuredContent: { count: 'one' } }]);
	});

	test('requires structured content from a tool that declares an output schema, unless it reports an error', async () => {
		const schemas = screenOutputSchemas([tool('count', COUNT_SCHEMA)]);
		const { asked, check } = recordingCheck();

		const missing = await checkToolOutput({ check, name: 'count', result: result(), schemas });
		const failed = await checkToolOutput({ check, name: 'count', result: result(undefined, true), schemas });

		assert.equal(missing.verdict, 'invalid');
		assert.match('message' in missing ? missing.message : '', /did not return structured content/);
		assert.deepEqual(failed, { verdict: 'valid' });
		assert.equal(asked.length, 0);
	});

	test('passes a tool without an output schema, or one missing from the snapshot, without asking', async () => {
		const schemas = screenOutputSchemas([tool('plain')]);
		const { asked, check } = recordingCheck({ verdict: 'invalid', message: 'never asked' });

		for (const name of ['plain', 'unknown']) {
			assert.deepEqual(await checkToolOutput({ check, name, result: result({ anything: true }), schemas }), {
				verdict: 'valid',
			});
		}
		assert.equal(asked.length, 0);
	});

	test('fails every result of a tool whose schema was refused, without asking', async () => {
		const schemas = screenOutputSchemas([tool('root', { $async: true, type: 'object' })]);
		const { asked, check } = recordingCheck();

		const verdict = await checkToolOutput({ check, name: 'root', result: result({}), schemas });

		assert.equal(verdict.verdict, 'invalid');
		assert.equal(asked.length, 0);
	});
});
