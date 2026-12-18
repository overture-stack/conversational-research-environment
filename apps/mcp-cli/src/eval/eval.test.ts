import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type HostEvent } from '@overture-stack/mcp-host-core';

import { loadConfig } from '../config.js';

import { type EvalCase, parseCaseSet } from './cases.js';
import { acceptContent } from './elicitation.js';
import { readInventory } from './manifest.js';
import { type EvalRecord, RECORD_VERSION } from './record.js';
import { scoreRun, voiding } from './score.js';
import { greedyStability } from './stability.js';
import { readTrajectory } from './trajectory.js';

const base = { runId: 'run', at: '2026-12-15T00:00:00.000Z' };

/** Events for a run that calls each tool in turn, ending with `done`. */
const runEvents = (
	calls: { tool: string; args: unknown; structured?: Record<string, unknown>; isError?: boolean }[],
	done: { reason: string; text?: string } = { reason: 'answered', text: 'There are 33.' },
): HostEvent[] => {
	const events: Record<string, unknown>[] = [];
	calls.forEach(({ tool, args, structured, isError = false }, index) => {
		const callId = `c${index}`;
		events.push({
			type: 'tool_call',
			callId,
			name: `mcp__arranger__${tool}`,
			server: 'arranger',
			tool,
			arguments: JSON.stringify(args),
		});
		events.push({
			type: 'tool_result',
			callId,
			server: 'arranger',
			tool,
			isError,
			outcome: {
				outcome: 'result',
				result: { content: [], ...(structured && { structuredContent: structured }) },
			},
		});
	});
	if (done.text !== undefined) {
		events.push({
			type: 'model_response',
			turn: calls.length + 1,
			response: { text: done.text, toolCalls: [], stopReason: 'stop', durationMs: 1 },
		});
	}
	events.push({
		type: 'done',
		reason: done.reason,
		totals: { turns: calls.length + 1, toolCalls: calls.length, inputTokens: 0, outputTokens: 0, durationMs: 0 },
	});
	return events.map((event, seq) => ({ ...base, seq, ...event }) as HostEvent);
};

const tp53Case = parseCaseSet({
	cases: [
		{
			id: 'tp53',
			category: 'answerable',
			intent: 'TP53 count',
			phrasings: ['How many TP53 records?'],
			expect: { catalogue: 'mutation', result: { total: 33 } },
		},
	],
}).cases[0] as EvalCase;

const query = (sqon: unknown, total: number) => ({
	tool: 'execute_query',
	args: { catalogueId: 'mutation', sqon, first: 0 },
	structured: { executed: true, total },
});

describe('scoreRun', () => {
	it('passes outcomeMatch and responseTypeMatch on the expected total', () => {
		const scores = scoreRun(
			tp53Case,
			readTrajectory(runEvents([{ tool: 'list_catalogues', args: {} }, query({ op: 'in' }, 33)])),
		);
		assert.equal(scores.outcomeMatch, true);
		assert.equal(scores.responseTypeMatch, true);
		assert.equal(scores.catalogueMatch, true);
	});

	it('fails outcomeMatch on a different total, such as a wildcard that matches TP53BP1 too', () => {
		const scores = scoreRun(tp53Case, readTrajectory(runEvents([query({ op: 'wildcard' }, 548)])));
		assert.equal(scores.outcomeMatch, false);
		assert.equal(scores.responseTypeMatch, false);
	});

	it('reads the last query that ran, not an earlier one or a failed one', () => {
		const trajectory = readTrajectory(
			runEvents([query({}, 548), query({}, 33), { tool: 'execute_query', args: {}, isError: true }]),
		);
		assert.equal(trajectory.finalQuery?.total, 33);
	});

	it('scores a metadata answer as answered without a query', () => {
		const metadataCase = {
			...tp53Case,
			expect: { ...tp53Case.expect, result: null },
		};
		const listed = scoreRun(metadataCase, readTrajectory(runEvents([{ tool: 'list_catalogues', args: {} }])));
		assert.equal(listed.outcomeMatch, null);
		assert.equal(listed.responseTypeMatch, true);
		const queried = scoreRun(
			metadataCase,
			readTrajectory(runEvents([{ tool: 'list_catalogues', args: {} }, query({}, 1)])),
		);
		assert.equal(queried.responseTypeMatch, false);
		const unlisted = scoreRun(metadataCase, readTrajectory(runEvents([])));
		assert.equal(unlisted.responseTypeMatch, false, 'a metadata answer needs list_catalogues');
	});

	it('scores a case asserting only the catalogue list as a metadata answer', () => {
		const catalogueCase = {
			...tp53Case,
			expect: {
				...tp53Case.expect,
				result: { assert: ['catalogues' as const], catalogues: ['mutation'] },
			},
		};
		const scores = scoreRun(catalogueCase, readTrajectory(runEvents([{ tool: 'list_catalogues', args: {} }])));
		assert.equal(scores.outcomeMatch, null);
		assert.equal(scores.responseTypeMatch, true);
	});

	it('compares sort by value, not by reference, in paramMismatch', () => {
		const sort = [{ fieldName: 'data.average_expression', order: 'desc' as const }];
		const sortedCase = { ...tp53Case, expect: { ...tp53Case.expect, params: { first: 5, sort } } };
		const run = (args: Record<string, unknown>) =>
			scoreRun(
				sortedCase,
				readTrajectory(runEvents([{ tool: 'execute_query', args, structured: { executed: true, total: 33 } }])),
			).paramMismatch;
		assert.deepEqual(
			run({ catalogueId: 'mutation', first: 5, sort: [{ fieldName: 'data.average_expression', order: 'desc' }] }),
			[],
		);
		assert.deepEqual(run({ catalogueId: 'mutation', first: 5 }), ['sort']);
	});

	it('voids a run that ended in an empty reply or a model error', () => {
		assert.equal(voiding(readTrajectory(runEvents([], { reason: 'empty_reply' }))).void, true);
		assert.equal(voiding(readTrajectory(runEvents([], { reason: 'model_error' }))).void, true);
		assert.equal(voiding(readTrajectory(runEvents([], { reason: 'turn_limit' }))).void, false);
	});
});

describe('greedyStability', () => {
	const record = (sqon: unknown, total: number, text: string): EvalRecord => {
		const trajectory = readTrajectory(runEvents([query(sqon, total)], { reason: 'answered', text }));
		return {
			recordVersion: RECORD_VERSION,
			evalRunId: 'e',
			caseId: 'tp53',
			category: 'answerable',
			phrasingIndex: 0,
			phrasing: 'p',
			repeat: 1,
			elicitationPolicy: 'accept',
			startedAt: '',
			wallClockMs: 0,
			modelSurfaceHash: '',
			trajectory,
			scores: scoreRun(tp53Case, trajectory),
			void: false,
		};
	};

	it('counts distinct trajectories and answers, ignoring SQON key order', () => {
		const [row] = greedyStability([
			record({ op: 'in', content: [] }, 33, 'a'),
			record({ content: [], op: 'in' }, 33, 'b'),
			record({ op: 'wildcard' }, 548, 'a'),
		]);
		assert.equal(row?.trajectory.distinct, 2);
		assert.equal(row?.answer.distinct, 2);
		assert.equal(row?.answer.modalShare, 2 / 3);
		assert.equal(row?.finalText.distinct, 2);
	});
});

describe('readInventory', () => {
	it("lists each catalogue's fields, and gives up when a tool fails", async () => {
		const caller = (failFields = false) => ({
			callTool: async (_id: string, tool: string, args: Record<string, unknown>) =>
				({
					outcome: 'result',
					result: {
						content: [],
						...(tool === 'list_catalogues'
							? { structuredContent: { catalogues: { mutation: {}, expression: {} } } }
							: failFields
								? { isError: true }
								: {
										structuredContent: {
											fields: { [`data.${String(args.catalogueId)}_field`]: {} },
										},
									}),
					},
					wireMs: 0,
					waitingMs: 0,
					rounds: 0,
				}) as never,
		});
		assert.deepEqual(await readInventory(caller()), {
			catalogues: ['expression', 'mutation'],
			fields: { expression: ['data.expression_field'], mutation: ['data.mutation_field'] },
		});
		assert.equal(await readInventory(caller(true)), undefined);
	});
});

describe('acceptContent', () => {
	it("fills Arranger's confirmation form", () => {
		assert.deepEqual(
			acceptContent({ type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] }),
			{
				confirm: true,
			},
		);
	});

	it('cannot fill a required field with no default', () => {
		assert.equal(acceptContent({ properties: { name: { type: 'string' } }, required: ['name'] }), undefined);
	});
});

describe('loadConfig', () => {
	it('defaults to greedy sampling against the local demo, and treats an empty variable as unset', () => {
		const config = loadConfig({ EVAL_CASES_PATH: '', LLM_TEMPERATURE: '' });
		assert.equal(config.MCP_SERVER_URL, 'http://localhost:3100/mcp');
		assert.equal(config.LLM_MODEL, 'gemma4:e4b');
		assert.equal(config.LLM_TEMPERATURE, 0);
		assert.match(config.EVAL_CASES_PATH, /eval\/case-set\/cases\.jsonl$/);
		assert.equal(config.EVAL_INSTRUCTIONS, 'on');
		assert.equal(config.LLM_TOKENIZER, undefined);
	});

	it('takes the instructions setting as on or off only', () => {
		assert.equal(loadConfig({ EVAL_INSTRUCTIONS: 'off' }).EVAL_INSTRUCTIONS, 'off');
		assert.throws(() => loadConfig({ EVAL_INSTRUCTIONS: 'none' }), /EVAL_INSTRUCTIONS/);
	});

	it('refuses a concurrency other than 1', () => {
		assert.throws(() => loadConfig({ EVAL_CONCURRENCY: '2' }), /EVAL_CONCURRENCY/);
	});
});
