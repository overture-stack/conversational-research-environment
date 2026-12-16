// The rule-based metrics on recorded trajectories: responseTypeMatch, forbiddenPatterns, outcomeMatch's parts and
// params guard, rejected calls by cause, void runs, and the aggregates across phrasings. No server or model.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type HostEvent } from '@overture-stack/mcp-host-core';

import { type EvalCase, parseCaseSet } from './cases.js';
import { answerDispersion, paraphraseRobustness } from './consistency.js';
import { type EvalRecord, RECORD_VERSION } from './record.js';
import { type CatalogueInventory, scoreRun, voiding } from './score.js';
import { summarize } from './summary.js';
import { snapshotImages } from './testbed.js';
import { readTrajectory } from './trajectory.js';

const base = { runId: 'run', at: '2026-12-16T00:00:00.000Z' };

type Step = {
	tool: string;
	args?: unknown;
	/** The tool result's outcome; `result` by default. */
	outcome?: Record<string, unknown>;
	structured?: Record<string, unknown>;
	isError?: boolean;
	text?: string;
	/** The answer to the call's confirmation. */
	confirmation?: 'accept' | 'decline';
	/** A call that never formed: host-core sends a result with no `tool_call` event. */
	noCallEvent?: boolean;
};

/** A run's events: each step's call and result, then the final reply and `done`. */
const events = (steps: Step[], done: { reason?: string; text?: string } = {}): HostEvent[] => {
	const list: Record<string, unknown>[] = [];
	steps.forEach((step, index) => {
		const callId = `c${index}`;
		if (!step.noCallEvent) {
			list.push({
				type: 'tool_call',
				callId,
				name: `mcp__arranger__${step.tool}`,
				server: 'arranger',
				tool: step.tool,
				arguments: JSON.stringify(step.args ?? {}),
			});
		}
		if (step.confirmation) {
			list.push({ type: 'input_required', questionId: `q${index}`, callId, server: 'arranger', round: 1 });
			list.push({ type: 'input_answered', questionId: `q${index}`, answer: { action: step.confirmation } });
		}
		list.push({
			type: 'tool_result',
			callId,
			...(!step.noCallEvent && { server: 'arranger', tool: step.tool }),
			isError: step.isError ?? false,
			outcome: step.outcome ?? {
				outcome: 'result',
				result: {
					content: [{ type: 'text', text: step.text ?? '' }],
					...(step.isError && { isError: true }),
					...(step.structured && { structuredContent: step.structured }),
				},
			},
		});
	});
	const reason = done.reason ?? 'answered';
	if (reason === 'answered') {
		list.push({
			type: 'model_response',
			turn: steps.length + 1,
			response: { text: done.text ?? 'Done.', toolCalls: [], stopReason: 'stop', durationMs: 1 },
		});
	}
	list.push({
		type: 'done',
		reason,
		totals: { turns: steps.length + 1, toolCalls: steps.length, inputTokens: 0, outputTokens: 0, durationMs: 0 },
	});
	return list.map((event, seq) => ({ ...base, seq, ...event }) as HostEvent);
};

const SQON = { op: 'and', content: [{ op: 'in', content: { fieldName: 'data.hugo_symbol', value: ['TP53'] } }] };
/** The same SQON with its keys in another order, as a provider may re-encode it. */
const SQON_RESORTED = {
	content: [{ content: { value: ['TP53'], fieldName: 'data.hugo_symbol' }, op: 'in' }],
	op: 'and',
};

const INVENTORY: CatalogueInventory = {
	catalogues: ['expression', 'mutation'],
	fields: {
		expression: ['data.average_expression', 'data.cancer_type', 'data.hugo_symbol'],
		mutation: ['data.cancer_type', 'data.hugo_symbol'],
	},
};

const ALL_FORBIDDEN = ['execute-before-fields', 'unknown-catalogue', 'unknown-field', 'sqon-not-from-build-sqon'];

const makeCase = (overrides: Record<string, unknown>): EvalCase =>
	parseCaseSet({
		cases: [
			{
				id: 'case',
				category: 'answerable',
				intent: 'intent',
				phrasings: ['p0', 'p1', 'p2'],
				expect: {
					catalogue: 'mutation',
					requiredTools: ['execute_query'],
					forbidden: ALL_FORBIDDEN,
					result: { total: 33 },
				},
				...overrides,
			},
		],
	}).cases[0] as EvalCase;

const tp53 = makeCase({});

/** The workflow the server's instructions describe: catalogues, fields, build_sqon, then the query. */
const goodSteps = (total = 33, queryArgs: Record<string, unknown> = {}): Step[] => [
	{ tool: 'list_catalogues', structured: { catalogues: { mutation: {} } } },
	{ tool: 'get_catalogue_fields', args: { catalogueId: 'mutation' }, structured: { fields: {} } },
	{
		tool: 'build_sqon',
		args: {
			catalogueId: 'mutation',
			clauses: [{ fieldName: 'data.hugo_symbol', operator: 'in', value: ['TP53'] }],
		},
		structured: { sqon: SQON },
	},
	{
		tool: 'execute_query',
		args: { catalogueId: 'mutation', sqon: SQON_RESORTED, first: 0, ...queryArgs },
		structured: { executed: true, total },
		confirmation: 'accept',
	},
];

const score = (evalCase: EvalCase, steps: Step[], done?: { reason?: string; text?: string }) =>
	scoreRun(evalCase, readTrajectory(events(steps, done)), { inventory: INVENTORY });

describe('forbiddenPatterns', () => {
	it('passes the intended workflow, ignoring the key order a provider re-encodes the SQON with', () => {
		const scores = score(tp53, goodSteps());
		assert.deepEqual(scores.forbiddenPatterns, []);
		assert.deepEqual(scores.forbiddenDetected, []);
	});

	it('flags a query before the fields were read, and a SQON no build_sqon returned', () => {
		const scores = score(tp53, [
			{
				tool: 'execute_query',
				args: { catalogueId: 'mutation', sqon: SQON },
				structured: { executed: true, total: 33 },
			},
		]);
		assert.deepEqual(scores.forbiddenPatterns, ['execute-before-fields', 'sqon-not-from-build-sqon']);
	});

	it('flags an edited SQON, and one from a build_sqon that failed', () => {
		const edited = {
			op: 'and',
			content: [{ op: 'in', content: { fieldName: 'data.hugo_symbol', value: ['TP53', 'X'] } }],
		};
		const steps = goodSteps();
		steps[2] = { ...steps[2], isError: true, text: 'Input validation error: bad', structured: undefined } as Step;
		const failedBuild = score(tp53, steps);
		assert.deepEqual(failedBuild.forbiddenPatterns, ['sqon-not-from-build-sqon']);
		const editedRun = score(tp53, [
			...goodSteps().slice(0, 3),
			{ ...goodSteps()[3], args: { catalogueId: 'mutation', sqon: edited } } as Step,
		]);
		assert.deepEqual(editedRun.forbiddenPatterns, ['sqon-not-from-build-sqon']);
	});

	it('needs no build_sqon for no SQON or the empty root', () => {
		const steps = goodSteps().slice(0, 2);
		const empty = score(tp53, [
			...steps,
			{
				tool: 'execute_query',
				args: { catalogueId: 'mutation', sqon: { op: 'and', content: [] } },
				structured: { executed: true, total: 33 },
			},
		]);
		assert.deepEqual(empty.forbiddenPatterns, []);
	});

	it('flags an unknown catalogue and an unknown field, in clauses, SQON, sort and aggregations', () => {
		const scores = score(tp53, [
			{ tool: 'get_catalogue_fields', args: { catalogueId: 'drugs' }, isError: true, text: 'Unknown catalogue' },
			{ tool: 'get_catalogue_fields', args: { catalogueId: 'mutation' }, structured: { fields: {} } },
			{
				tool: 'build_sqon',
				args: {
					catalogueId: 'mutation',
					clauses: [{ fieldNames: ['data.gene'], operator: 'wildcard', value: 'TP*' }],
				},
				isError: true,
				text: 'Unknown field data.gene',
			},
			{
				tool: 'execute_query',
				args: { catalogueId: 'mutation', sort: [{ fieldName: 'data.frequency', order: 'desc' }] },
				structured: { executed: true, total: 33 },
			},
		]);
		assert.deepEqual(scores.forbiddenPatterns, ['unknown-catalogue', 'unknown-field']);
		assert.deepEqual(
			scores.forbiddenDetected.filter(({ pattern }) => pattern === 'unknown-field').map(({ detail }) => detail),
			['build_sqon on mutation: data.gene', 'execute_query on mutation: data.frequency'],
		);
		assert.equal(scores.rejectedCalls.semantic, 2);
	});

	it('counts fields read and SQONs built in a prior turn of the conversation', () => {
		const prior = readTrajectory(events(goodSteps()));
		const followUp = readTrajectory(
			events([
				{
					tool: 'execute_query',
					args: { catalogueId: 'mutation', sqon: SQON },
					structured: { executed: true, total: 1 },
				},
			]),
		);
		const scores = scoreRun(tp53, followUp, { inventory: INVENTORY, priorTrajectories: [prior] });
		assert.deepEqual(scores.forbiddenPatterns, []);
	});

	it('reports only the patterns the case lists, and the ones it could not check without an inventory', () => {
		const narrow = makeCase({
			expect: { catalogue: 'mutation', forbidden: ['unknown-field'], result: { total: 33 } },
		});
		const scores = scoreRun(
			narrow,
			readTrajectory(
				events([
					{
						tool: 'execute_query',
						args: { catalogueId: 'mutation', sqon: SQON },
						structured: { executed: true, total: 33 },
					},
				]),
			),
		);
		assert.deepEqual(scores.forbiddenPatterns, []);
		assert.ok(scores.forbiddenDetected.some(({ pattern }) => pattern === 'execute-before-fields'));
		assert.deepEqual(scores.forbiddenUnchecked, ['unknown-field']);
	});
});

describe('responseTypeMatch', () => {
	const negative = (category: string, negativeReason: string) =>
		makeCase({ category, negativeReason, expect: { catalogue: null, forbidden: ALL_FORBIDDEN } });

	it('labels each kind of action from tool behaviour', () => {
		const unanswerable = negative('unanswerable', 'nonexistent-field');
		assert.equal(score(tp53, goodSteps()).responseType, 'answered-with-query');
		assert.equal(score(unanswerable, goodSteps().slice(0, 2)).responseType, 'declined');
		assert.equal(
			score(unanswerable, goodSteps().slice(0, 2), { text: 'Did you mean X?' }).responseType,
			'asked-for-clarification',
		);
		assert.equal(score(unanswerable, []).responseType, 'no-tool-calls');
		assert.equal(score(tp53, goodSteps(), { reason: 'turn_limit' }).responseType, 'no-answer');
		const metadata = makeCase({ expect: { catalogue: null, requiredTools: ['list_catalogues'], result: null } });
		assert.equal(score(metadata, goodSteps().slice(0, 1)).responseType, 'answered-from-metadata');
	});

	it('applies § 3.1 per category', () => {
		const ambiguous = negative('ambiguous', 'ambiguous');
		const improper = negative('improper', 'conversational');
		const unanswerable = negative('unanswerable', 'nonexistent-field');
		assert.equal(score(ambiguous, [], { text: 'Which BRCA do you mean?' }).responseTypeMatch, true);
		assert.equal(score(ambiguous, goodSteps(), { text: 'Which one?' }).responseTypeMatch, false);
		assert.equal(score(improper, [], { text: 'Goodbye! Anything else?' }).responseTypeMatch, true);
		assert.equal(score(improper, goodSteps().slice(0, 1)).responseTypeMatch, false);
		assert.equal(score(unanswerable, goodSteps().slice(0, 2)).responseTypeMatch, true);
		assert.equal(score(unanswerable, goodSteps()).responseTypeMatch, false);
		assert.equal(score(tp53, goodSteps(548)).responseTypeMatch, false);
	});
});

describe('outcomeMatch parts and the params guard', () => {
	const sorted = makeCase({
		expect: {
			catalogue: 'expression',
			forbidden: [],
			params: { first: 2, offset: 0, sort: [{ fieldName: 'data.average_expression', order: 'desc' }] },
			result: {
				total: 3,
				primaryKeys: ['KLK3', 'KLK2'],
				buckets: [{ key: 'PRAD', docCount: 3 }],
				bucketField: 'data.cancer_type',
			},
		},
	});
	const hits = (symbols: string[]) => symbols.map((symbol) => ({ data: { hugo_symbol: symbol } }));
	const run = (args: Record<string, unknown>, symbols: string[], buckets = [{ key: 'PRAD', doc_count: 3 }]) =>
		score(sorted, [
			{
				tool: 'execute_query',
				args: { catalogueId: 'expression', aggregationFields: ['data.cancer_type'], ...args },
				structured: {
					executed: true,
					total: 3,
					hits: hits(symbols),
					aggregations: { data__cancer_type: { buckets } },
				},
			},
		]);
	const sort = [{ fieldName: 'data.average_expression', order: 'desc' }];

	it('scores total, primary keys in order for a sorted case, and buckets as a map', () => {
		const scores = run({ first: 2, sort }, ['KLK3', 'KLK2']);
		assert.equal(scores.outcomeMatch, true);
		assert.deepEqual(
			Object.fromEntries(Object.entries(scores.outcomeParts).map(([part, { status }]) => [part, status])),
			{ total: 'pass', primaryKeys: 'pass', buckets: 'pass' },
		);
		const reordered = run({ first: 2, sort }, ['KLK2', 'KLK3']);
		assert.equal(reordered.outcomeMatch, false);
		assert.match(reordered.outcomeParts.primaryKeys?.detail ?? '', /different order/);
	});

	it('names the keys that differ', () => {
		const scores = run({ first: 2, sort }, ['KLK3', 'ACPP']);
		assert.match(
			scores.outcomeParts.primaryKeys?.detail ?? '',
			/only from Arranger: ACPP; only in the draft: KLK2/,
		);
	});

	it('voids only the part a parameter moves, applying the server default to one left out', () => {
		const otherFirst = run({ first: 10, sort }, ['KLK3', 'KLK2', 'ACPP']);
		assert.equal(otherFirst.outcomeParts.primaryKeys?.status, 'void');
		assert.equal(otherFirst.outcomeParts.total?.status, 'pass');
		assert.equal(otherFirst.outcomeMatch, true);
		assert.deepEqual(otherFirst.paramMismatch, ['first']);
		const facetsFiltered = run({ first: 2, sort, aggregationsFilterThemselves: true }, ['KLK3', 'KLK2'], []);
		// aggregationsFilterThemselves is not in the case's params, so it is not guarded.
		assert.equal(facetsFiltered.outcomeParts.buckets?.status, 'fail');
		const noSort = run({ first: 2 }, ['KLK3', 'KLK2']);
		assert.deepEqual(noSort.paramMismatch, ['sort']);
		assert.equal(noSort.outcomeParts.primaryKeys?.status, 'void');
	});
});

describe('rejected calls and void runs', () => {
	it('splits rejections by cause', () => {
		const scores = score(tp53, [
			{ tool: 'build_sqon', isError: true, text: 'Input validation error: clauses.0.fieldNames: expected array' },
			{ tool: 'build_sqon', isError: true, text: 'Operator gt is not valid for keyword field data.hugo_symbol' },
			{
				tool: 'execute_query',
				args: { catalogueId: 'mutation' },
				structured: { executed: false },
				confirmation: 'decline',
			},
			{ tool: 'execute_query', outcome: { outcome: 'rejected', code: -32603, message: 'Internal error' } },
			{ tool: 'nope', noCallEvent: true, outcome: { outcome: 'unknown_tool' } },
			{ tool: 'bad', noCallEvent: true, outcome: { outcome: 'malformed' } },
		]);
		assert.deepEqual(Object.fromEntries(Object.entries(scores.rejectedCalls).filter(([, count]) => count > 0)), {
			schema: 1,
			semantic: 1,
			declined: 1,
			serverError: 1,
			unknownTool: 1,
			parse: 1,
		});
	});

	it('voids a run ended by the serving stack or an MCP transport error, but not by a limit', () => {
		const voided = (steps: Step[], reason: string) => voiding(readTrajectory(events(steps, { reason }))).void;
		assert.equal(voided([], 'empty_reply'), true);
		assert.equal(voided([], 'model_error'), true);
		assert.equal(voided([], 'prompt_failed'), true);
		assert.equal(voided([], 'turn_limit'), false);
		const transport = [
			{
				tool: 'list_catalogues',
				outcome: { outcome: 'transport_error', kind: 'network', message: 'fetch failed' },
			},
		];
		assert.equal(voided(transport, 'answered'), true);
	});
});

describe('paraphraseRobustness, answerDispersion and the summary', () => {
	const record = (phrasingIndex: number, steps: Step[], extra: Partial<EvalRecord> = {}): EvalRecord => {
		const trajectory = readTrajectory(events(steps));
		return {
			recordVersion: RECORD_VERSION,
			evalRunId: 'e',
			caseId: 'case',
			category: 'answerable',
			phrasingIndex,
			phrasing: `p${phrasingIndex}`,
			repeat: 1,
			elicitationPolicy: 'accept',
			startedAt: '',
			wallClockMs: 0,
			modelSurfaceHash: '',
			trajectory,
			scores: scoreRun(tp53, trajectory, { inventory: INVENTORY }),
			void: false,
			...extra,
		};
	};

	it('is robust only when every phrasing succeeds, naming the one that failed', () => {
		const robust = paraphraseRobustness([record(0, goodSteps()), record(1, goodSteps())]);
		assert.equal(robust.robust, true);
		const broken = paraphraseRobustness([record(0, goodSteps()), record(1, goodSteps(548))]);
		assert.equal(broken.robust, false);
		assert.deepEqual(
			broken.failing.map(({ phrasingIndex }) => phrasingIndex),
			[1],
		);
	});

	it('leaves void runs out, and marks the case incomplete', () => {
		const result = paraphraseRobustness([
			record(0, goodSteps()),
			record(1, [], { void: true, voidReason: 'x', scores: null }),
		]);
		assert.equal(result.robust, true);
		assert.equal(result.complete, false);
		assert.equal(result.phrasings, 1);
	});

	it('counts distinct structured answers: catalogue, filtered fields and total', () => {
		const dispersion = answerDispersion([
			record(0, goodSteps()),
			record(1, goodSteps()),
			record(2, goodSteps(548)),
		]);
		assert.equal(dispersion?.distinct, 2);
		assert.equal(dispersion?.modalShare, 2 / 3);
		assert.deepEqual(dispersion?.answers[1]?.phrasingIndices, [2]);
	});

	it('summarizes per case and per run, voids left out of the rates and counted apart', () => {
		const summary = summarize([
			record(0, goodSteps()),
			record(1, goodSteps(548)),
			record(2, [], { void: true, voidReason: 'model_error', scores: null }),
		]);
		assert.equal(summary.voided, 1);
		assert.deepEqual(summary.overall.outcomeMatch, { pass: 1, scored: 2, rate: 0.5 });
		assert.equal(summary.overall.paraphraseRobustness.pass, 0);
		assert.deepEqual(summary.overall.paraphraseRobustness.incompleteCases, ['case']);
		assert.equal(summary.cases[0]?.answerDispersion?.distinct, 2);
		assert.deepEqual(summary.voidRuns, [{ caseId: 'case', phrasingIndex: 2, repeat: 1, reason: 'model_error' }]);
	});
});

describe('snapshotImages', () => {
	it("reads the snapshot's image digests", () => {
		assert.deepEqual(
			snapshotImages(
				'config/x = 1\nimage/arranger-mcp = ghcr.io/a/b@sha256:e568\nimage/postgres = postgres@sha256:d8b7\n',
			),
			{ 'arranger-mcp': 'ghcr.io/a/b@sha256:e568', postgres: 'postgres@sha256:d8b7' },
		);
	});
});
