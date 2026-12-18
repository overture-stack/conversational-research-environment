import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { DEFAULT_CASES_PATH } from '../config.js';

import { planLines, planVerifications } from './approve.js';
import { expectationStatus, parseCaseSetText } from './cases.js';
import { compareRuns, diffManifests } from './compare.js';
import { pythonJson } from './pythonJson.js';
import { type CaseSummary } from './summary.js';

const DRAFT = 'DRAFT: computed from the CSVs';

const caseLine = (id: string, result: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	pythonJson({
		id,
		category: 'answerable',
		intent: `intent ${id}`,
		phrasings: ['p'],
		expect: {
			catalogue: 'mutation',
			sqon: [{ op: 'and', content: [] }],
			result: { status: DRAFT, ...result },
			params: { aggregationsFilterThemselves: false, includeMissing: true, first: 50, offset: 0 },
			paramsStatus: 'assumed',
		},
		...extra,
	});

const IDENTITY = {
	bootstrapVersion: 1,
	derivedAt: '2026-12-16T00:00:00Z',
	derivedOn: '2026-12-15',
	server: { url: 'u', name: 'arranger-mcp-server', version: '0.0.0-dev', surfaceHash: 'f1d0' },
	testbed: { snapshotPath: 's', snapshotSha256: '1ae3' },
	caseSet: { path: '../cases.jsonl', sha256: 'other' },
};

const derivation = (caseId: string, result: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		...IDENTITY,
		caseId,
		category: 'answerable',
		heldOut: false,
		kind: 'query',
		asserts: Object.keys(result),
		catalogue: 'mutation',
		params: {
			catalogueId: 'mutation',
			queryType: 'hits',
			aggregationsFilterThemselves: false,
			first: 50,
			includeMissing: true,
			offset: 0,
		},
		result,
		perSqon: [{ sqonIndex: 0, ...result, primaryKeys: [], hitKeys: [] }],
		warnings: [],
		errors: [],
		...extra,
	});

const CASES = [
	caseLine('agrees', { total: 33 }),
	caseLine('disagrees', { total: 10 }),
	caseLine('ans-tp53-string-partners', { total: 35 }),
	caseLine('agrees-keys', { assert: ['primaryKeys'], primaryKeys: ['B', 'A'] }),
	'',
].join('\n');

const BOOTSTRAP = [
	derivation('agrees', { total: 33 }),
	derivation('disagrees', { total: 12 }),
	derivation('ans-tp53-string-partners', { total: 35 }, { needsReview: 'open decision 10 question' }),
	derivation('agrees-keys', { primaryKeys: ['B', 'A'] }),
].join('\n');

const plan = (options: Partial<Parameters<typeof planVerifications>[3]> = {}) =>
	planVerifications(CASES, '/cases/cases.jsonl', BOOTSTRAP, {
		bootstrapPath: '/cases/expectations/bootstrap-2026-12-15.jsonl',
		ids: [],
		agreeing: true,
		overrides: [],
		write: false,
		verifiedOn: '2026-12-16',
		...options,
	});

describe('planVerifications', () => {
	it('verifies the agreeing cases and leaves every other line byte for byte', () => {
		const result = plan();
		assert.deepEqual(
			result.plans.map(({ caseId, action }) => [caseId, action]),
			[
				['agrees', 'verify'],
				['ans-tp53-string-partners', 'refuse'],
				['agrees-keys', 'verify'],
			],
		);
		const before = CASES.split('\n');
		const after = result.text.split('\n');
		assert.equal(after.length, before.length);
		assert.deepEqual(
			after.map((line, index) => line === before[index]),
			[false, true, true, false, true],
		);
		const verified = parseCaseSetText(result.text, 'cases.jsonl').cases[0];
		assert.ok(verified);
		assert.equal(expectationStatus(verified), 'verified');
		assert.deepEqual(verified.expect.result, {
			total: 33,
			verifiedOn: '2026-12-16',
			derivedFrom: {
				bootstrapFile: 'expectations/bootstrap-2026-12-15.jsonl',
				surfaceHash: 'f1d0',
				snapshotSha256: '1ae3',
			},
		});
		assert.equal('paramsStatus' in verified.expect, false);
	});

	it('verifies a verified case again on a new derivation, recording the new date and bootstrap file', () => {
		const first = plan({ agreeing: false, ids: ['agrees'] }).text;
		const again = planVerifications(first, '/cases/cases.jsonl', derivation('agrees', { total: 33 }), {
			bootstrapPath: '/cases/expectations/bootstrap-2026-12-18.jsonl',
			ids: ['agrees'],
			agreeing: false,
			overrides: [],
			write: false,
			verifiedOn: '2026-12-18',
		});
		const [only] = again.plans;
		assert.equal(only?.action, 'verify');
		const result = parseCaseSetText(again.text, 'cases.jsonl').cases[0]?.expect.result;
		assert.equal(result?.verifiedOn, '2026-12-18');
		assert.equal(result?.derivedFrom?.bootstrapFile, 'expectations/bootstrap-2026-12-18.jsonl');
	});

	it('writes the primary keys of an unsorted case as a sorted set, as crosscheck.py does', () => {
		const keys = parseCaseSetText(plan().text, 'cases.jsonl').cases[3]?.expect.result?.primaryKeys;
		assert.deepEqual(keys, ['A', 'B']);
	});

	it('refuses a case that disagrees, or is listed for decision 10, unless overridden, and records the override', () => {
		const refused = plan({ agreeing: false, ids: ['disagrees', 'ans-tp53-string-partners'] });
		assert.deepEqual(
			refused.plans.map(({ action }) => action),
			['refuse', 'refuse'],
		);
		assert.equal(refused.text, CASES);
		const overridden = plan({ agreeing: false, overrides: ['disagrees'] });
		const [only] = overridden.plans;
		assert.equal(only?.action, 'verify');
		const result = parseCaseSetText(overridden.text, 'cases.jsonl').cases[1]?.expect.result;
		assert.equal(result?.total, 12);
		assert.match(result?.override ?? '', /disagrees with its cross-check on total/);
	});

	it('refuses a case whose derivation is stale', () => {
		const stale = planVerifications(
			CASES,
			'/cases/cases.jsonl',
			derivation('agrees', { total: 33 }, { catalogue: 'expression' }),
			{
				bootstrapPath: '/cases/expectations/b.jsonl',
				ids: ['agrees'],
				agreeing: false,
				overrides: ['agrees'],
				write: false,
			},
		);
		const [only] = stale.plans;
		assert.equal(only?.action, 'refuse');
		assert.equal(only?.action === 'refuse' && only.overridable, false);
	});

	it('prints the current value and the value to be written', () => {
		const lines = planLines(plan(), false).join('\n');
		assert.match(lines, /VERIFY agrees\n {2}result, now: {5}\{"status":"DRAFT/);
		assert.match(lines, /Would verify 2 case\(s\): agrees, agrees-keys/);
		assert.match(lines, /Dry run: nothing written/);
	});
});

describe('pythonJson', () => {
	it("writes every line of the QA case set exactly as crosscheck.py's json.dumps did", async () => {
		const lines = (await readFile(DEFAULT_CASES_PATH, 'utf8')).split('\n').filter((line) => line.trim() !== '');
		for (const line of lines) {
			assert.equal(pythonJson(JSON.parse(line)), line);
		}
	});

	it("uses Python's float notation", () => {
		assert.equal(
			pythonJson([0.00001, 1.5, 406121.82183921273, 1e21, 'é']),
			'[1e-05, 1.5, 406121.82183921273, 1e+21, "é"]',
		);
	});
});

describe('compareRuns', () => {
	const manifest = (overrides: { instructions?: string; surfaceHash?: string } = {}) => ({
		manifestVersion: 2,
		evalRunId: 'run',
		fingerprint: {
			server: { surfaceHash: overrides.surfaceHash ?? 'f1d0', version: '0.0.0-dev' },
			testbed: { snapshotSha256: '1ae3' },
		},
		host: {
			instructions: overrides.instructions ?? 'on',
			systemPrompt: overrides.instructions === 'off' ? null : { sha256: 'p' },
		},
		model: { model: 'gemma4:e4b', sampling: { temperature: 0 } },
		caseSet: { hash: 'c' },
	});
	const caseSummary = (pass: number, robust: boolean, distinct: number): CaseSummary =>
		({
			caseId: 'case',
			category: 'answerable',
			runs: 2,
			voided: 0,
			voidReasons: [],
			outcomeMatch: { pass, scored: 2, rate: pass / 2 },
			responseTypeMatch: { pass, scored: 2, rate: pass / 2 },
			forbiddenPatterns: { pass: 2, scored: 2, rate: 1, violations: {} },
			responseTypes: {},
			paraphraseRobustness: { robust, phrasings: 2, complete: true, failing: [] },
			answerDispersion: { distinct, modalShare: 1, answers: [] },
			medianTurns: 5,
			medianToolCalls: 4,
			rejectedCalls: {
				parse: 0,
				unknownTool: 0,
				schema: 0,
				semantic: 0,
				declined: 0,
				serverError: 0,
				confirmationFailed: 0,
				transport: 0,
				notRun: 0,
			},
			parseFailures: 0,
		}) as CaseSummary;
	const folder = (id: string, manifestValue: Record<string, unknown>, summary: CaseSummary) => ({
		dir: `/r/${id}`,
		id,
		manifest: manifestValue,
		summary: { summaryVersion: 2 as const, cases: [summary] },
	});

	it('finds the one dimension that differs, without a warning', () => {
		const comparison = compareRuns(
			folder('A', manifest({ instructions: 'off' }), caseSummary(1, false, 2)),
			folder('B', manifest(), caseSummary(2, true, 1)),
		);
		assert.deepEqual(
			comparison.dimensions.filter(({ differs }) => differs).map(({ dimension }) => dimension),
			['host'],
		);
		assert.equal(comparison.warnings.length, 0);
		const row = comparison.rows[0];
		assert.equal(row?.metrics.outcomeMatch.change, 'improved');
		assert.equal(row?.metrics.answerDispersion.change, 'improved');
		assert.equal(comparison.counts.paraphraseRobustness.improved, 1);
	});

	it('warns loudly when more than one dimension differs', () => {
		const dimensions = diffManifests(manifest({ instructions: 'off' }), manifest({ surfaceHash: 'beef' }));
		assert.equal(dimensions.filter(({ differs }) => differs).length, 2);
		const comparison = compareRuns(
			folder('A', manifest({ instructions: 'off' }), caseSummary(1, false, 1)),
			folder('B', manifest({ surfaceHash: 'beef' }), caseSummary(1, false, 1)),
		);
		assert.match(comparison.warnings[0] ?? '', /DIFFER IN 2 DIMENSIONS \(server, host\)/);
	});

	it('marks dispersion that fell while the success rate fell too as mixed', () => {
		const comparison = compareRuns(
			folder('A', manifest(), caseSummary(2, true, 2)),
			folder('B', manifest(), caseSummary(0, false, 1)),
		);
		assert.equal(comparison.rows[0]?.metrics.answerDispersion.change, 'mixed');
	});
});
