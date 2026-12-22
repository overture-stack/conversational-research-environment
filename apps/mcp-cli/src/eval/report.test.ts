import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { STREAM_ITEM_TYPES, type LlmProvider, type ProviderStreamItem } from '@overture-stack/mcp-host-core';

import {
	apportion,
	CONTEXT_COMPONENTS,
	estimateSplit,
	measureSplit,
	perToolTokens,
	recordingProvider,
	requestTexts,
	type ComponentRecord,
} from './performance.js';
import { runPerformance } from './performanceSummary.js';
import { type EvalRecord } from './record.js';
import { buildReport, evalReport, renderReport, turnLines } from './report.js';
import {
	CRE_INSTRUCTIONS,
	fixtureManifest,
	fixtureRecord,
	standardRecords,
	threeTurnPerformance,
	writeRunFolder,
} from './runFixtures.js';
import { REPO_ROOT, loadRunFolder } from './runFolder.js';
import {
	buildScorecard,
	evalScorecard,
	loadThresholds,
	renderScorecard,
	type Thresholds,
	verdictOf,
} from './scorecard.js';
import { scoreSet } from './scoreSet.js';

const sum = (record: ComponentRecord) => CONTEXT_COMPONENTS.reduce((total, key) => total + record[key], 0);

const EMPTY_THRESHOLDS: Thresholds = {
	thresholds: {
		accuracy: { min: null },
		answerStatesResult: { min: null },
		correctDeclines: { min: null },
		paraphraseRobustness: { min: null },
		forbiddenPatternsOnImproper: { max: null },
		peakContextShare: { max: null },
	},
	hardwareProfiles: { 'researcher-computer': { modelMemoryGiB: { max: null } } },
};

/** Text that would make a report unshareable: the repository's or the home folder's absolute path. */
const assertShareable = (text: string) => {
	assert.ok(!text.includes(REPO_ROOT), 'no absolute repository path');
	assert.ok(!text.includes(homedir()), 'no home folder path');
};

/** Records as a run from before performance recording wrote them. */
const withoutPerformance = (records: EvalRecord[]): EvalRecord[] =>
	records.map((record) => {
		const copy = { ...record };
		delete copy.performance;
		return copy;
	});

const quiet = <T>(run: () => Promise<T>): Promise<T> => {
	const log = console.log;
	console.log = () => undefined;
	return run().finally(() => {
		console.log = log;
	});
};

describe('the context split', () => {
	it('apportions a total exactly, by largest remainder', () => {
		const parts = apportion(100, { a: 1, b: 1, c: 1 });
		assert.equal(parts.a + parts.b + parts.c, 100);
		assert.deepEqual(apportion(10, { a: 0, b: 0 }), { a: 0, b: 0 });
		for (const total of [1, 7, 999, 12_345]) {
			const split = apportion(total, { x: 3, y: 5, z: 11, w: 0 });
			assert.equal(split.x + split.y + split.z + split.w, total);
			assert.equal(split.w, 0);
		}
	});

	it('estimates each part from its characters, summing to the measured prompt total', () => {
		const chars = {
			...Object.fromEntries(CONTEXT_COMPONENTS.map((key) => [key, 0])),
			toolDefinitions: 3_000,
			conversation: 1_000,
		} as ComponentRecord;
		const split = estimateSplit(chars, 1_333, 16_384);
		assert.equal(split.method, 'estimated');
		assert.equal(sum(split.tokens as ComponentRecord), 1_333);
		assert.equal(split.tokens?.template, 0);
		assert.ok(Math.abs((split.tokens?.toolDefinitions ?? 0) - 1_000) <= 1);
		assert.equal(estimateSplit(chars, null, 16_384).method, 'not recorded');
	});

	it('measures each part with a tokenize endpoint, the template taking the rest of the total', async () => {
		const texts = Object.fromEntries(CONTEXT_COMPONENTS.map((key) => [key, ''])) as Record<string, string>;
		texts.toolDefinitions = 'abcd'.repeat(10);
		texts.conversation = 'abcd'.repeat(5);
		const counter = { endpoint: '/api/tokenize', count: async (text: string) => text.length / 4 };
		const split = await measureSplit(texts as never, 80, 16_384, counter);
		assert.equal(split.method, 'measured');
		assert.equal(split.tokens?.toolDefinitions, 10);
		assert.equal(split.tokens?.template, 65);
		assert.equal(sum(split.tokens as ComponentRecord), 80);
	});

	it("splits the system prompt into the CRE's and the server's instructions, and tool results by tool", async () => {
		const perf = await threeTurnPerformance();
		const last = perf.requests[2]?.context;
		assert.ok(last?.chars.creInstructions === CRE_INSTRUCTIONS.length);
		assert.ok((last?.chars.serverInstructions ?? 0) > 0);
		assert.equal(last?.chars.fieldLists, 12_000);
		assert.equal(last?.chars.queryResults, 800);
		for (const request of perf.requests) {
			assert.equal(sum(request.context.tokens as ComponentRecord), request.promptTokens);
		}
		const off = requestTexts(
			{ ...((perf.requests[0] && {}) as object), systemPrompt: 'server only', tools: [], messages: [] } as never,
			undefined,
		);
		assert.equal(off.texts.creInstructions, '');
		assert.equal(off.texts.serverInstructions, 'server only');
	});

	it('times model and tool work, and finds the fullest request', async () => {
		const perf = await threeTurnPerformance();
		assert.equal(perf.modelMs, 2_000 + 3_000 + 4_000);
		assert.equal(perf.toolMs, 420);
		assert.equal(perf.confirmationWaitMs, 50);
		assert.equal(perf.otherMs, 10_000 - 9_000 - 420 - 50);
		assert.equal(perf.peakRequestIndex, 3);
		assert.equal(perf.requests[0]?.toolMs, 120);
		assert.equal(perf.requests[1]?.toolMs, 300);
		assert.equal(perf.requests[0]?.completionTokensPerSecond, 50);
		assert.equal(perf.toolCalls[0]?.catalogueId, 'donor');
		assert.ok((perf.toolCalls[0]?.resultTokens ?? 0) > 0);
	});

	it('records each request through the provider wrapper, passing every item through', async () => {
		const items: ProviderStreamItem[] = [
			{ type: STREAM_ITEM_TYPES.DELTA, text: 'hi' },
			{
				type: STREAM_ITEM_TYPES.RESPONSE,
				response: {
					text: 'hi',
					toolCalls: [],
					usage: { inputTokens: 10, outputTokens: 2 },
					stopReason: 'stop',
					durationMs: 1,
				},
			},
		];
		const inner: LlmProvider = {
			url: 'http://model',
			async *generate() {
				yield* items;
			},
			contextWindow: async () => 16_384,
		};
		const { provider, captured } = recordingProvider(inner);
		const seen: ProviderStreamItem[] = [];
		for await (const item of provider.generate({} as never, new AbortController().signal)) {
			seen.push(item);
		}
		assert.deepEqual(seen, items);
		assert.equal(captured.length, 1);
		assert.equal(captured[0]?.response?.usage?.inputTokens, 10);
		assert.equal(await provider.contextWindow?.('m', new AbortController().signal), 16_384);
		assert.equal(provider.modelDigest, undefined);
	});
});

describe('runPerformance', () => {
	it('reports the fixed cost and the questions near the window', async () => {
		const records = await standardRecords();
		const perf = runPerformance(records);
		assert.equal(perf.recorded, 2);
		assert.equal(perf.splitMethod, 'estimated');
		assert.ok(perf.staticSurface && perf.staticSurface.tokens > 0);
		assert.ok((perf.staticSurface?.fixedFraction ?? 0) > (perf.staticSurface?.fraction ?? 1));
		assert.deepEqual(
			perf.warnings.map(({ caseId, level, line }) => [caseId, level, line]),
			[['unans-drugs', '75%', 2]],
		);
		assert.equal(perf.context.peakTokens?.max, 13_000);
	});

	it('totals where the tokens went: every part, each tool definition, the largest items and the output', async () => {
		const records = await standardRecords();
		const perf = runPerformance(records);
		const tokens = perf.tokens;
		assert.ok(tokens);
		// Two phrasings of three requests each, every prompt total shared out across the parts.
		assert.equal(tokens.requests, 6);
		assert.equal(tokens.total, 3_000 + 7_000 + 7_600 + 3_000 + 12_500 + 13_000);
		assert.ok(tokens.byComponent.toolDefinitions > 0 && tokens.byComponent.fieldLists > 0);
		assert.deepEqual(tokens.largest.fieldLists?.catalogueId, 'donor');
		assert.equal(tokens.largest.queryResults?.tool, 'execute_query');
		assert.deepEqual(
			[tokens.output.requests, tokens.output.completionTokens, tokens.output.reasoningTokens],
			[6, 600, null],
		);
		// Each tool's definition: shares of the first request's tool definition tokens, summing to them.
		const perTool = perf.staticSurface?.perTool;
		assert.deepEqual(Object.keys(perTool ?? {}).sort(), ['execute_query', 'get_catalogue_fields']);
		assert.equal(
			Object.values(perTool ?? {}).reduce((sum, value) => sum + value, 0),
			perf.staticSurface?.toolDefinitions,
		);
	});

	it('counts each tool definition with a tokenize endpoint, and splits them by characters without one', async () => {
		const definitions = [
			{ tool: 'a', text: 'x'.repeat(300) },
			{ tool: 'b', text: 'x'.repeat(100) },
		];
		assert.deepEqual(await perToolTokens(definitions, 80), { a: 60, b: 20 });
		const counter = { endpoint: 'http://model/tokenize', count: async (text: string) => text.length / 10 };
		assert.deepEqual(await perToolTokens(definitions, 80, counter), { a: 30, b: 10 });
	});

	it('marks an overflowed run', async () => {
		const performance = await threeTurnPerformance();
		const records = [
			fixtureRecord('x', 'answerable', {
				performance,
				void: true,
				voidReason: 'context window: no score comes from a truncated conversation',
				scores: null,
			}),
		];
		assert.equal(runPerformance(records).warnings[0]?.level, 'overflow');
	});
});

describe('scoreSet', () => {
	it('leaves void runs out of every rate and counts them apart', async () => {
		const set = scoreSet(await standardRecords());
		assert.equal(set.runs, 5);
		assert.equal(set.voided, 1);
		assert.deepEqual([set.accuracy.pass, set.accuracy.of], [1, 1]);
		assert.deepEqual([set.correctDeclines.pass, set.correctDeclines.of], [2, 3]);
		assert.equal(set.accuracy.fewRuns, true);
		assert.equal(set.forbidden.improperRuns, 1);
		assert.equal(set.consistency.maxPhrasingsPerCase, 1);
	});
});

describe('eval report', () => {
	it('writes the headline, scorecard, context per turn and failures, with no absolute paths', async () => {
		const dir = await writeRunFolder('2026-12-16T00-00-00Z', fixtureManifest(), await standardRecords());
		const { report } = await quiet(() => evalReport(dir));
		const markdown = await readFile(join(dir, 'report.md'), 'utf8');
		const json = await readFile(join(dir, 'report.json'), 'utf8');
		assertShareable(markdown);
		assertShareable(json);
		assert.equal(report.provisional, false);
		assert.match(report.headline, /accuracy 1 of 1 \(100%, few runs\), correct declines 2 of 3/);
		assert.match(
			markdown,
			/## Scorecard[\s\S]*## By category[\s\S]*## Per case[\s\S]*## Performance and context[\s\S]*## Failures and void runs[\s\S]*## Conditions/,
		);
		assert.match(markdown, /_placeholder: filled in by `eval judge`_/);
		assert.match(markdown, /\*\*The context split is estimated:\*\*/);
		assert.match(markdown, /Turn 3 {2}█+░+ +\d+% of 16k — field lists \d+%/);
		assert.match(markdown, /the donor field list took \d+% of the window on its own/);
		assert.match(
			markdown,
			/### Where the tokens went[\s\S]*\| Tool definitions \| [\d,]+ \| \d+% \| `\w+`, [\d,]+ per request \|/,
		);
		assert.match(markdown, /\| Field lists \| [\d,]+ \| \d+% \| the donor field list, [\d,]+ \|/);
		assert.match(markdown, /\| `get_catalogue_fields` \| [\d,]+ \| \d+% \|/);
		assert.match(markdown, /The model wrote 600 tokens over 6 requests: a median of 100 per request/);
		assert.match(markdown, /\*\*Reached 75%\*\*: `unans-drugs` #0/);
		assert.match(markdown, /Record: records\.jsonl line 5/);
		assert.match(markdown, /void: parse failure: empty reply/);
		assert.match(markdown, /\| 128k \|/);
		assert.match(markdown, /Valid only against runs on the same machine and serving stack/);
		assert.deepEqual(JSON.parse(json).headline, report.headline);
	});

	it('says plainly when expected results are unverified, so the run is provisional', async () => {
		const run = await loadRunFolder(
			await writeRunFolder('draft', fixtureManifest({ unverified: 1 }), await standardRecords()),
		);
		const report = buildReport(run);
		assert.equal(report.provisional, true);
		assert.match(report.headline, /\*\*Provisional:\*\* 1 of 1 expected results are unverified/);
	});

	it('says "not recorded" for a run from before performance recording', async () => {
		const records = withoutPerformance(await standardRecords());
		const run = await loadRunFolder(
			await writeRunFolder('old', fixtureManifest({ machine: null, split: 'not recorded' }), records),
		);
		const markdown = renderReport(buildReport(run));
		assert.match(markdown, /Not recorded: this run predates performance recording/);
		assert.match(markdown, /\| Machine \| not recorded \|/);
	});

	it('draws one line per request, with the bar and each part', async () => {
		const lines = turnLines(await threeTurnPerformance());
		assert.equal(lines.length, 3);
		assert.match(lines[2]?.text ?? '', /◀ peak$/);
		assert.equal(
			lines[0]?.shares.reduce((total, { fraction }) => total + fraction, 0).toFixed(4),
			(3_000 / 16_384).toFixed(4),
		);
	});
});

describe('eval scorecard', () => {
	it('marks cells against thresholds: pass, fail, or no threshold yet', () => {
		assert.equal(verdictOf(0.8, { min: 0.75 }), 'pass');
		assert.equal(verdictOf(0.5, { min: 0.75 }), 'fail');
		assert.equal(verdictOf(0, { max: 0 }), 'pass');
		assert.equal(verdictOf(0.5, { min: null }), 'no threshold yet');
		assert.equal(verdictOf(null, { min: 0.5 }), 'not recorded');
	});

	it('ships a thresholds file with every threshold empty', async () => {
		const thresholds = await loadThresholds(
			new URL('../../eval/scorecard-thresholds.json', import.meta.url).pathname,
		);
		assert.ok(
			Object.values(thresholds.thresholds).every(
				({ min, max }) => (min ?? null) === null && (max ?? null) === null,
			),
		);
		assert.match(thresholds.note ?? '', /agreed before any results/);
	});

	it('warns loudly when runs differ in more than the model, and greys out time on different machines', async () => {
		const parent = join(tmpdir(), `eval-scorecard-${process.pid}-${Date.now()}`);
		const a = await writeRunFolder('run-a', fixtureManifest(), await standardRecords(), parent);
		const b = await writeRunFolder(
			'run-b',
			fixtureManifest({
				model: 'qwen3:14b',
				instructions: 'off',
				snapshot: '9'.repeat(64),
				machine: {
					cpu: 'Other CPU',
					gpu: 'Other GPU',
					ramBytes: 64 * 1024 ** 3,
					servingStack: { engine: 'ollama', version: '0.40.13' },
				},
			}),
			await standardRecords({ cre: false }),
			parent,
		);
		const runs = await Promise.all([loadRunFolder(a), loadRunFolder(b)]);
		const scorecard = buildScorecard(
			runs,
			{ ...EMPTY_THRESHOLDS, thresholds: { ...EMPTY_THRESHOLDS.thresholds, accuracy: { min: 0.9 } } },
			{ thresholdsPath: 'eval/scorecard-thresholds.json', outDir: parent },
		);
		const fields = scorecard.differences.map(({ field }) => field);
		assert.ok(fields.includes('host.instructions'));
		assert.ok(fields.includes('testbed.snapshotSha256'));
		assert.ok(!fields.some((field) => field.startsWith('model')));
		assert.match(scorecard.warnings[0] ?? '', /THE RUNS DIFFER IN MORE THAN THE MODEL/);
		assert.ok(scorecard.warnings.some((warning) => /DIFFERENT MACHINES OR SERVING STACKS/.test(warning)));
		assert.equal(scorecard.sameMachine, false);
		const time = scorecard.rows.find(({ key }) => key === 'timePerQuestion');
		assert.ok(time?.cells.every(({ comparable }) => !comparable));
		const accuracy = scorecard.rows.find(({ key }) => key === 'accuracy');
		assert.deepEqual(
			accuracy?.cells.map(({ verdict }) => verdict),
			['pass', 'pass'],
		);
		const declines = scorecard.rows.find(({ key }) => key === 'correctDeclines');
		assert.deepEqual(
			declines?.cells.map(({ verdict }) => verdict),
			['no threshold yet', 'no threshold yet'],
		);
		const markdown = renderScorecard(scorecard);
		assertShareable(markdown);
		assert.match(markdown, /\[2\] qwen3:14b<br>ollama 0\.40\.13/);
		assert.match(markdown, /## What differs besides the model/);
		assert.match(markdown, /_\(10 s \(10 s\)\)_ †/);
	});

	it('says "not recorded" for runs without performance or machine, and writes its files', async () => {
		const parent = join(tmpdir(), `eval-scorecard-old-${process.pid}-${Date.now()}`);
		const records = withoutPerformance(await standardRecords());
		const old = await writeRunFolder(
			'old',
			fixtureManifest({ machine: null, split: 'not recorded' }),
			records,
			parent,
		);
		const fresh = await writeRunFolder('fresh', fixtureManifest(), await standardRecords(), parent);
		const { scorecard, markdown } = await quiet(() =>
			evalScorecard([fresh, old], {
				outDir: parent,
				thresholdsPath: new URL('../../eval/scorecard-thresholds.json', import.meta.url).pathname,
			}),
		);
		const text = await readFile(markdown, 'utf8');
		assertShareable(text);
		const peak = scorecard.rows.find(({ key }) => key === 'peakContextShare');
		assert.equal(peak?.cells[1]?.text, 'not recorded');
		assert.equal(peak?.cells[0]?.verdict, 'no threshold yet');
		const written = scorecard.rows.find(({ key }) => key === 'completionTokens');
		assert.deepEqual(
			written?.cells.map(({ text: cellText }) => cellText),
			['100 (100)', 'not recorded'],
		);
		const memory = scorecard.rows.find(({ key }) => key === 'modelMemory');
		assert.equal(memory?.cells[1]?.text, 'not recorded');
		assert.ok(scorecard.warnings.some((warning) => /machine is not recorded for old/.test(warning)));
		assert.match(text, /no report yet: run `eval report/);
		assert.equal(JSON.parse(await readFile(markdown.replace(/\.md$/, '.json'), 'utf8')).scorecardVersion, 2);
	});

	it("checks the model's memory against each run's own hardware profile", async () => {
		const parent = join(tmpdir(), `eval-scorecard-profiles-${process.pid}-${Date.now()}`);
		const records = await standardRecords();
		const runs = await Promise.all(
			(
				[
					['small', 'researcher-computer'],
					['large', 'gpu-server'],
					['unknown', 'laptop'],
					['unnamed', undefined],
				] as const
			).map(async ([runId, hardwareProfile]) =>
				loadRunFolder(
					await writeRunFolder(runId, fixtureManifest({ runId, hardwareProfile }), records, parent),
				),
			),
		);
		// The fixture's model takes 3.3 GiB: within 8 GiB, over 2 GiB.
		const scorecard = buildScorecard(
			runs,
			{
				...EMPTY_THRESHOLDS,
				hardwareProfiles: {
					'researcher-computer': { modelMemoryGiB: { max: 8 } },
					'gpu-server': { modelMemoryGiB: { max: 2 } },
				},
			},
			{ thresholdsPath: 'eval/scorecard-thresholds.json', outDir: parent },
		);
		const memory = scorecard.rows.find(({ key }) => key === 'modelMemory');
		assert.deepEqual(
			memory?.cells.map(({ verdict }) => verdict),
			['pass', 'fail', 'no threshold yet', 'no threshold yet'],
		);
		assert.equal(memory?.cells[0]?.text, '3.3 GiB, for researcher-computer');
		assert.equal(memory?.cells[3]?.text, '3.3 GiB, no hardware profile named');
		assert.equal(memory?.threshold, 'researcher-computer: at most 8 GiB; gpu-server: at most 2 GiB');
		assert.ok(scorecard.warnings.some((warning) => /not in the thresholds file.*unknown \(laptop\)/.test(warning)));
		const profile = scorecard.rows.find(({ key }) => key === 'hardwareProfile');
		assert.deepEqual(
			profile?.cells.map(({ text: cellText }) => cellText),
			['researcher-computer', 'gpu-server', 'laptop', 'none named'],
		);
	});
});
