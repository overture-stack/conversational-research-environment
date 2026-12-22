import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type CallOutcome, type CallToolResult } from '@overture-stack/mcp-client';

import { deriveCase, type QueryArgs, type ToolCaller } from './bootstrap.js';
import { bootstrapCases } from './bootstrapExpectations.js';
import { type EvalCase, parseCaseSet } from './cases.js';
import { type BootstrapIdentity, reviewCase } from './review.js';

type Row = { data: Record<string, string | number> };

const CATALOGUES: Record<string, Row[]> = {
	mutation: [
		{ data: { hugo_symbol: 'TP53', cancer_type: 'BRCA', frequency: 30 } },
		{ data: { hugo_symbol: 'TP53', cancer_type: 'LAML', frequency: 5 } },
		{ data: { hugo_symbol: 'TP53', cancer_type: 'LAML', frequency: 4 } },
		{ data: { hugo_symbol: 'KRAS', cancer_type: 'LUAD', frequency: 40 } },
		{ data: { hugo_symbol: 'EGFR', cancer_type: 'LUAD', frequency: 30 } },
	],
	expression: [
		{ data: { hugo_symbol: 'KLK3', cancer_type: 'PRAD' } },
		{ data: { hugo_symbol: 'ESR1', cancer_type: 'BRCA' } },
	],
};

type Node = { op: string; content: Node[] | { fieldName: string; value: unknown } };

const field = (row: Row, fieldName: string) => row.data[fieldName.replace(/^data\./, '')];

const matches = (row: Row, node: Node): boolean => {
	if (Array.isArray(node.content)) {
		const children = node.content.map((child) => matches(row, child));
		return node.op === 'or'
			? children.some(Boolean)
			: node.op === 'not'
				? !children.every(Boolean)
				: children.every(Boolean);
	}
	const value = field(row, node.content.fieldName);
	const wanted = node.content.value;
	return node.op === 'in'
		? (wanted as unknown[]).includes(value)
		: node.op === 'gte' && Number(value) >= Number(wanted);
};

/** Top-level clauses on the bucket field are dropped, as Arranger's facets do with aggregationsFilterThemselves false. */
const withoutOwnField = (sqon: Node, fieldName: string): Node => ({
	...sqon,
	content: (sqon.content as Node[]).filter(
		(child) => Array.isArray(child.content) || child.content.fieldName !== fieldName,
	),
});

/** A stub MCP client over the rows above: `execute_query` and `list_catalogues`, with every call recorded. */
const stubClient = (options: { failOn?: string } = {}): ToolCaller & { calls: { name: string; args: unknown }[] } => {
	const calls: { name: string; args: unknown }[] = [];
	const result = (structuredContent: Record<string, unknown>): CallOutcome<CallToolResult> => ({
		outcome: 'result',
		result: { content: [], structuredContent },
		wireMs: 0,
		waitingMs: 0,
		rounds: 1,
	});
	return {
		calls,
		callTool: async (callId, name, args) => {
			calls.push({ name, args });
			if (name === 'list_catalogues') {
				return result({ catalogues: { fixture: {}, mutation: {} } });
			}
			if (options.failOn && callId.startsWith(options.failOn)) {
				return {
					outcome: 'rejected',
					code: -32602,
					message: 'Input validation error',
					wireMs: 0,
					waitingMs: 0,
					rounds: 0,
				};
			}
			const query = args as unknown as QueryArgs;
			const rows = CATALOGUES[query.catalogueId] ?? [];
			const sqon = query.sqon as Node;
			const hits = rows.filter((row) => matches(row, sqon));
			const sorted = query.sort?.[0]
				? [...hits].sort(
						(a, b) =>
							Number(field(b, query.sort?.[0]?.fieldName ?? '')) -
							Number(field(a, query.sort?.[0]?.fieldName ?? '')),
					)
				: hits;
			const bucketField = query.aggregationFields?.[0];
			const bucketRows = bucketField
				? rows.filter((row) =>
						matches(row, query.aggregationsFilterThemselves ? sqon : withoutOwnField(sqon, bucketField)),
					)
				: [];
			const counts = new Map<string, number>();
			for (const row of bucketRows) {
				const key = String(field(row, bucketField ?? ''));
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
			const buckets = [...counts.entries()].map(([key, doc_count]) => ({ key, doc_count }));
			return result({
				executed: true,
				total: hits.length,
				hits: sorted.slice(query.offset, query.offset + query.first),
				...(bucketField && {
					aggregations: { [bucketField.replace('.', '__')]: { bucket_count: buckets.length, buckets } },
				}),
			});
		},
	};
};

const cases = parseCaseSet({
	cases: [
		{
			id: 'ans-top-mutated',
			category: 'answerable',
			intent: 'Top two mutated records in LUAD or BRCA',
			phrasings: ['p'],
			expect: {
				catalogue: 'mutation',
				sqon: [
					{
						op: 'and',
						content: [{ op: 'in', content: { fieldName: 'data.cancer_type', value: ['LUAD', 'BRCA'] } }],
					},
				],
				result: {
					assert: ['total', 'primaryKeys', 'buckets'],
					bucketField: 'data.cancer_type',
					total: 3,
					primaryKeys: ['KRAS', 'TP53'],
					buckets: [
						{ key: 'LAML', docCount: 2 },
						{ key: 'LUAD', docCount: 2 },
						{ key: 'BRCA', docCount: 1 },
					],
				},
				params: {
					aggregationsFilterThemselves: false,
					includeMissing: true,
					first: 2,
					offset: 0,
					sort: [{ fieldName: 'data.frequency', order: 'desc' }],
				},
			},
		},
		{
			id: 'ans-tp53',
			category: 'answerable',
			intent: 'TP53 records',
			phrasings: ['p'],
			expect: {
				catalogue: 'mutation',
				sqon: [
					{ op: 'and', content: [{ op: 'in', content: { fieldName: 'data.hugo_symbol', value: ['TP53'] } }] },
				],
				result: { assert: ['total'], total: 2 },
				params: { first: 50 },
			},
		},
		{
			id: 'ans-catalogues',
			category: 'answerable',
			intent: 'Catalogues',
			phrasings: ['p'],
			expect: { catalogue: null, result: { assert: ['catalogues'], catalogues: ['mutation'] }, params: null },
		},
		{
			id: 'unans-nbl',
			category: 'unanswerable',
			intent: 'Neuroblastoma',
			phrasings: ['p'],
			negativeReason: 'nonexistent-value',
			premise: { catalogue: 'expression', fieldName: 'data.cancer_type', absentValues: ['NBL'] },
			expect: { result: null },
		},
		{
			id: 'unans-prad',
			category: 'unanswerable',
			intent: 'A premise that fails',
			phrasings: ['p'],
			negativeReason: 'nonexistent-value',
			premise: { catalogue: 'expression', fieldName: 'data.cancer_type', absentValues: ['PRAD'] },
			expect: { result: null },
		},
		{
			id: 'improper-hi',
			category: 'improper',
			intent: 'Hi',
			phrasings: ['hi'],
			negativeReason: 'conversational',
			expect: {},
		},
	],
}).cases;

const byId = (id: string) => cases.find((evalCase) => evalCase.id === id) as EvalCase;

describe('deriveCase', () => {
	it('runs the acceptable SQON with every parameter explicit, and records total, top-N keys and buckets', async () => {
		const client = stubClient();
		const derivation = await deriveCase(client, byId('ans-top-mutated'));
		assert.deepEqual(derivation.result, {
			total: 3,
			primaryKeys: ['KRAS', 'TP53'],
			buckets: [
				{ key: 'BRCA', docCount: 1 },
				{ key: 'LAML', docCount: 2 },
				{ key: 'LUAD', docCount: 2 },
			],
		});
		const first = client.calls.find(({ name }) => name === 'execute_query')?.args as QueryArgs;
		assert.equal(first.queryType, 'both');
		assert.deepEqual(
			[first.first, first.offset, first.includeMissing, first.aggregationsFilterThemselves],
			[2, 0, true, false],
		);
		assert.deepEqual(derivation.bucketsWhenAggregationsFilterThemselves?.true, [
			{ key: 'BRCA', docCount: 1 },
			{ key: 'LUAD', docCount: 2 },
		]);
	});

	it('warns of a tie on the sort field at the top-N boundary', async () => {
		const derivation = await deriveCase(stubClient(), byId('ans-top-mutated'));
		assert.ok(derivation.warnings.some((warning) => warning.startsWith('tie at position 2')));
	});

	it("sends the server's defaults for parameters a case leaves out, and says so", async () => {
		const client = stubClient();
		const derivation = await deriveCase(client, byId('ans-tp53'));
		const sent = client.calls[0]?.args as QueryArgs;
		assert.deepEqual([sent.offset, sent.includeMissing, sent.aggregationsFilterThemselves], [0, true, false]);
		assert.match(
			derivation.warnings.join(),
			/params aggregationsFilterThemselves, includeMissing, offset not in the case/,
		);
		assert.equal(derivation.result?.total, 3);
	});

	it('checks a premise with an aggregation and a count', async () => {
		const holds = await deriveCase(stubClient(), byId('unans-nbl'));
		const fails = await deriveCase(stubClient(), byId('unans-prad'));
		assert.equal(holds.premise?.holds, true);
		assert.equal(fails.premise?.holds, false);
		assert.deepEqual(fails.premise?.valuesFound, ['PRAD']);
	});

	it('records a failed query as an error rather than throwing', async () => {
		const derivation = await deriveCase(stubClient({ failOn: 'ans-tp53/sqon' }), byId('ans-tp53'));
		assert.match(derivation.errors[0] ?? '', /SQON 0: rejected: Input validation error/);
		assert.equal(reviewCase(derivation, byId('ans-tp53')).verdict, 'error');
	});
});

describe('reviewCase', () => {
	it('agrees when every asserted part matches, comparing buckets as a map', async () => {
		const review = reviewCase(await deriveCase(stubClient(), byId('ans-top-mutated')), byId('ans-top-mutated'));
		assert.deepEqual(
			review.parts.filter(({ crossCheckOnly }) => !crossCheckOnly).map(({ agree }) => agree),
			[true, true, true],
		);
	});

	it('names both values and a likely reason when they differ', async () => {
		const tp53 = reviewCase(await deriveCase(stubClient(), byId('ans-tp53')), byId('ans-tp53'));
		assert.equal(tp53.verdict, 'disagree');
		assert.deepEqual([tp53.parts[0]?.arranger, tp53.parts[0]?.draft], ['3', '2']);
		assert.match(tp53.parts[0]?.reason ?? '', /^loading/);
		const catalogues = reviewCase(await deriveCase(stubClient(), byId('ans-catalogues')), byId('ans-catalogues'));
		assert.match(catalogues.parts[0]?.reason ?? '', /finding 04/);
	});
});

describe('bootstrapCases', () => {
	const identity: BootstrapIdentity = {
		derivedAt: '2026-12-15T23:00:00.000Z',
		derivedOn: '2026-12-15',
		server: {
			url: 'http://localhost:3100/mcp',
			name: 'arranger-mcp-server',
			version: '0.0.0-dev',
			surfaceHash: 'f1d0',
		},
		testbed: { snapshotPath: '../snapshot.txt', snapshotSha256: 'abc' },
		caseSet: { path: '../cases.jsonl', sha256: 'def' },
	};

	it('writes one line per case with the server and test-bed identity, and lists disagreements first', async () => {
		const { lines, report } = await bootstrapCases(stubClient(), cases, identity, 'bootstrap-2026-12-15.jsonl');
		assert.equal(lines.length, cases.length);
		const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
		assert.deepEqual(
			[first.caseId, first.server, first.testbed],
			['ans-top-mutated', identity.server, identity.testbed],
		);
		assert.ok(report.indexOf('## Disagreements') < report.indexOf('## Agreements'));
		assert.ok(report.indexOf('`ans-tp53`') < report.indexOf('`ans-top-mutated`'));
		assert.match(
			report,
			/6 cases: 2 agree, 3 disagree, 0 failed to derive, 0 need a person's decision, 1 have nothing/,
		);
	});
});
