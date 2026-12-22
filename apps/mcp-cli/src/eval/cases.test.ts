import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SMOKE_CASES_PATH } from '../config.js';

import { expectsQuery, loadCaseSet, parseCaseSet, parseCaseSetText, selectCases } from './cases.js';

/** A valid answerable case in the QA case set's shape, with every extension. */
const answerable = (overrides: Record<string, unknown> = {}) => ({
	id: 'ans-tp53',
	category: 'answerable',
	intent: 'TP53 mutation records',
	phrasings: ['How many TP53 records?', 'TP53: how many?'],
	heldOut: false,
	expect: {
		catalogue: 'mutation',
		sqon: [{ op: 'and', content: [] }],
		result: { assert: ['total', 'primaryKeys'], total: 33, primaryKeys: ['TP53'] },
		params: {
			aggregationsFilterThemselves: false,
			includeMissing: true,
			first: 5,
			offset: 0,
			sort: [{ fieldName: 'data.overall_mutation_frequency', order: 'desc' }],
		},
	},
	...overrides,
});

const negative = (id: string, category: string, overrides: Record<string, unknown> = {}) => ({
	id,
	category,
	intent: id,
	phrasings: ['p'],
	heldOut: false,
	negativeReason: 'ambiguous',
	expect: { catalogue: null, result: null, params: null },
	...overrides,
});

const errorOf = (raw: unknown): string => {
	try {
		parseCaseSet(raw);
	} catch (error) {
		return (error as Error).message;
	}
	return '';
};

describe('parseCaseSet', () => {
	it('accepts the case set extensions', () => {
		const { cases } = parseCaseSet({ cases: [answerable(), negative('ambig-a', 'ambiguous')] });
		assert.equal(cases.length, 2);
		assert.deepEqual(cases[0]?.expect.params?.sort, [
			{ fieldName: 'data.overall_mutation_frequency', order: 'desc' },
		]);
	});

	it('scores every forbidden pattern unless the case lists fewer', () => {
		const { cases } = parseCaseSet({
			cases: [
				answerable(),
				answerable({ id: 'ans-b', expect: { ...answerable().expect, forbidden: ['unknown-field'] } }),
			],
		});
		assert.deepEqual(cases[0]?.expect.forbidden, [
			'execute-before-fields',
			'unknown-catalogue',
			'unknown-field',
			'sqon-not-from-build-sqon',
		]);
		assert.deepEqual(cases[1]?.expect.forbidden, ['unknown-field']);
	});

	it('rejects a malformed case with a message naming its id and field', () => {
		const message = errorOf({
			cases: [
				answerable({
					expect: { ...answerable().expect, params: { sort: [{ fieldName: 'x', order: 'down' }] } },
				}),
			],
		});
		assert.match(message, /case ans-tp53 \(entry 1\): expect\.params\.sort\.0\.order/);
	});

	it('names an unknown field rather than dropping it', () => {
		assert.match(errorOf({ cases: [answerable({ heldout: true })] }), /case ans-tp53 .*heldout/);
	});

	it('checks negativeReason against the category', () => {
		assert.match(
			errorOf({ cases: [answerable({ negativeReason: 'ambiguous' })] }),
			/ans-tp53.*negativeReason: is left out of an answerable case/,
		);
		assert.match(
			errorOf({ cases: [negative('unans-a', 'unanswerable', { negativeReason: undefined })] }),
			/unans-a.*negativeReason: is required/,
		);
		assert.match(
			errorOf({ cases: [negative('unans-a', 'unanswerable', { negativeReason: null })] }),
			/unans-a.*negativeReason: is required/,
		);
		assert.match(
			errorOf({ cases: [negative('unans-a', 'unanswerable', { negativeReason: 'made-up' })] }),
			/unans-a.*negativeReason/,
		);
	});

	it('requires every asserted part to be present', () => {
		const result = { assert: ['total', 'buckets'], total: 1 };
		assert.match(
			errorOf({ cases: [answerable({ expect: { ...answerable().expect, result } })] }),
			/expect\.result\.buckets: asserts buckets but holds no buckets/,
		);
	});

	it('refuses a repeated id', () => {
		assert.match(errorOf({ cases: [answerable(), answerable()] }), /repeated: ans-tp53/);
	});
});

describe('parseCaseSetText', () => {
	it('reads JSONL, ignoring blank lines, and hashes it as the same cases in JSON', () => {
		const lines = [answerable(), negative('ambig-a', 'ambiguous')].map((entry) => JSON.stringify(entry));
		const jsonl = parseCaseSetText(`${lines.join('\n')}\n\n`, 'cases.jsonl');
		const json = parseCaseSetText(
			JSON.stringify({ cases: [answerable(), negative('ambig-a', 'ambiguous')] }),
			'c.json',
		);
		assert.equal(jsonl.cases.length, 2);
		assert.equal(jsonl.hash, json.hash);
	});

	it('names a line that is not JSON', () => {
		assert.throws(() => parseCaseSetText('{"id":\n', 'cases.jsonl'), /cases\.jsonl, line 1: not JSON/);
	});

	it('still loads the spike case sets', async () => {
		const smoke = await loadCaseSet(SMOKE_CASES_PATH);
		const r3 = await loadCaseSet(SMOKE_CASES_PATH.replace('smoke.json', 'r3.json'));
		assert.deepEqual(
			smoke.cases.map(({ id }) => id),
			['smoke-list-datasets', 'smoke-tp53-mutation-count'],
		);
		assert.equal(r3.cases[0]?.expect.result?.total, 33);
	});
});

describe('selectCases', () => {
	const { cases } = parseCaseSet({
		cases: [
			answerable(),
			answerable({ id: 'ans-held', heldOut: true }),
			negative('unans-nbl', 'unanswerable', {
				negativeReason: 'nonexistent-value',
				premise: { catalogue: 'expression', fieldName: 'data.cancer_type', absentValues: ['NBL'] },
			}),
			negative('ambig-a', 'ambiguous', { phrasings: ['a', 'b', 'c'] }),
			answerable({ id: 'ans-followup', priorTurns: ['How many TP53 records?'] }),
		],
	});

	it('expands each case into one plan per phrasing and leaves out held-out cases', () => {
		const selection = selectCases(cases, { includeHeldOut: false });
		assert.deepEqual(selection.heldOutSkipped, ['ans-held']);
		assert.equal(selection.phrasings.length, 2 + 1 + 3 + 2);
		assert.deepEqual(
			selection.phrasings
				.filter(({ evalCase }) => evalCase.id === 'ambig-a')
				.map(({ phrasingIndex }) => phrasingIndex),
			[0, 1, 2],
		);
	});

	it('runs held-out cases when asked', () => {
		const selection = selectCases(cases, { includeHeldOut: true });
		assert.deepEqual(selection.heldOutSkipped, []);
		assert.ok(selection.cases.some(({ id }) => id === 'ans-held'));
	});

	it('keeps the prior turns of a two-turn case with each of its phrasings', () => {
		const { phrasings } = selectCases(cases, { ids: ['ans-followup'], includeHeldOut: false });
		assert.equal(phrasings.length, 2);
		assert.ok(phrasings.every(({ evalCase }) => evalCase.priorTurns?.[0] === 'How many TP53 records?'));
	});

	it('filters by id, phrasing, category and catalogue', () => {
		assert.deepEqual(
			selectCases(cases, { ids: ['ambig-a#1', 'ans-tp53'], includeHeldOut: false }).phrasings.map(
				({ evalCase, phrasingIndex }) => `${evalCase.id}#${phrasingIndex}`,
			),
			['ans-tp53#0', 'ans-tp53#1', 'ambig-a#1'],
		);
		assert.deepEqual(
			selectCases(cases, { categories: ['unanswerable'], includeHeldOut: false }).cases.map(({ id }) => id),
			['unans-nbl'],
		);
		assert.deepEqual(
			selectCases(cases, { catalogues: ['expression'], includeHeldOut: false }).cases.map(({ id }) => id),
			['unans-nbl'],
		);
	});

	it('refuses an unknown id or phrasing, and a filter that leaves nothing', () => {
		assert.throws(() => selectCases(cases, { ids: ['nope'], includeHeldOut: false }), /names no case "nope"/);
		assert.throws(() => selectCases(cases, { ids: ['ambig-a#3'], includeHeldOut: false }), /phrasings 0 to 2/);
		assert.throws(
			() => selectCases(cases, { ids: ['ans-held'], includeHeldOut: false }),
			/matched no case \(1 held out/,
		);
	});
});

describe('expectsQuery', () => {
	it('is false for a metadata answer, and true for a case asserting nothing yet', () => {
		const metadata = answerable({
			expect: { catalogue: null, result: { assert: ['catalogues'], catalogues: ['mutation'] }, params: null },
		});
		const undecided = answerable({ expect: { ...answerable().expect, result: { assert: [] } } });
		const [metadataCase, undecidedCase] = parseCaseSet({
			cases: [metadata, { ...undecided, id: 'ans-undecided' }],
		}).cases;
		assert.equal(metadataCase && expectsQuery(metadataCase), false);
		assert.equal(undecidedCase && expectsQuery(undecidedCase), true);
	});
});
