// `eval run`: loads the case set, runs each phrasing of each case (one loop per intent), and writes the records, the
// manifest and a summary under EVAL_OUT_DIR/<eval run id>/.
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { caseSelection, type EvalConfig, isGreedy } from '../config.js';

import { expectationStatus, loadCaseSet, selectCases } from './cases.js';
import { probeTokenizer } from './machine.js';
import { buildManifest, probeSurface } from './manifest.js';
import { type EvalRecord } from './record.js';
import { runPhrasing } from './runPhrasing.js';
import { greedyStability } from './stability.js';
import { summarize, summaryLines } from './summary.js';
import { readTestbedIdentity } from './testbed.js';

export const CLIENT_INFO = { name: 'mcp-cli-eval', version: '0.0.0-dev' };

const log = (line: string) => console.log(line);

/**
 * Runs the configured case set.
 *
 * @returns The output directory.
 */
export const evalRun = async (config: EvalConfig): Promise<string> => {
	const startedAt = new Date().toISOString();
	const evalRunId = startedAt.replaceAll(':', '-').replace(/\.\d+Z$/, 'Z');
	const casesPath = resolve(config.EVAL_CASES_PATH);
	const promptPath = resolve(config.EVAL_SYSTEM_PROMPT_PATH);
	const caseSet = await loadCaseSet(casesPath);
	// EVAL_INSTRUCTIONS=off sends no system prompt of the harness's own: only what the server provides.
	const systemPrompt = config.EVAL_INSTRUCTIONS === 'on' ? await readFile(promptPath, 'utf8') : undefined;
	const { cases, phrasings, heldOutSkipped } = selectCases(caseSet.cases, caseSelection(config));
	const idsWith = (status: ReturnType<typeof expectationStatus>) =>
		cases.filter((evalCase) => expectationStatus(evalCase) === status).map(({ id }) => id);
	const expectations = { verified: idsWith('verified'), unverified: idsWith('unverified'), none: idsWith('none') };
	const testbed = await readTestbedIdentity(resolve(config.EVAL_TESTBED_SNAPSHOT_PATH));
	if (!isGreedy(config)) {
		log('WARNING: sampling is not greedy; the manifest records this.');
	}

	const outDir = resolve(config.EVAL_OUT_DIR, evalRunId);
	await mkdir(outDir, { recursive: true });
	const recordsPath = `${outDir}/records.jsonl`;

	const surface = await probeSurface(config, CLIENT_INFO);
	const tokenizer = await probeTokenizer(config);
	log(`eval run ${evalRunId}: ${config.LLM_MODEL} at ${config.LLM_BASE_URL}, MCP ${config.MCP_SERVER_URL}`);
	log(`surface ${surface.hash.slice(0, 12)} (${surface.server?.name ?? '?'} ${surface.server?.version ?? '?'})`);
	log(
		`instructions ${config.EVAL_INSTRUCTIONS}${systemPrompt === undefined ? ' (the server provides its own only)' : ` (${promptPath})`}; ` +
			`test bed ${testbed.snapshotSha256?.slice(0, 12) ?? 'not identified'}; expectations: ` +
			`${expectations.verified.length} verified, ${expectations.unverified.length} unverified, ` +
			`${expectations.none.length} none (scored by category)`,
	);
	log(
		`${cases.length} case(s), ${phrasings.length} phrasing(s), ${config.EVAL_REPEATS} repeat(s) each; ` +
			`case set ${caseSet.hash.slice(0, 12)}; records: ${recordsPath}`,
	);
	if (heldOutSkipped.length > 0) {
		log(`Held out, not run (EVAL_INCLUDE_HELD_OUT=on runs them): ${heldOutSkipped.join(', ')}`);
	}
	log(`context split: ${tokenizer.note}`);

	const records: EvalRecord[] = [];
	// Phrasings arrive grouped by case, so an intent's phrasings still run in one loop.
	for (const { evalCase, phrasingIndex } of phrasings) {
		for (let repeat = 1; repeat <= config.EVAL_REPEATS; repeat += 1) {
			const record = await runPhrasing({
				config,
				systemPrompt,
				...(surface.inventory && { inventory: surface.inventory }),
				clientInfo: CLIENT_INFO,
				evalRunId,
				evalCase,
				phrasingIndex,
				repeat,
				...(tokenizer.counter && { tokenCounter: tokenizer.counter }),
			});
			records.push(record);
			await appendFile(recordsPath, `${JSON.stringify(record)}\n`);
			const { scores, trajectory } = record;
			const peak = record.performance?.peakFraction;
			log(
				`  ${evalCase.id} #${phrasingIndex} r${repeat}: ` +
					(record.void
						? `VOID (${record.voidReason})`
						: `${trajectory.doneReason} (${scores?.responseType}); outcomeMatch ${scores?.outcomeMatch}, ` +
							`responseTypeMatch ${scores?.responseTypeMatch}; ` +
							`forbidden ${scores?.forbiddenPatterns.join(', ') || 'none'}; ` +
							`tools ${trajectory.calls.map(({ tool }) => tool).join(' > ') || '(none)'}; ` +
							`total ${trajectory.finalQuery?.total ?? '-'}; ${scores?.turnCount} turns, ` +
							`${Math.round(record.wallClockMs / 1000)} s` +
							(peak === null || peak === undefined
								? ''
								: `, peak ${Math.round(peak * 100)}% of the window`)),
			);
		}
	}

	const manifest = await buildManifest({
		config,
		evalRunId,
		startedAt,
		finishedAt: new Date().toISOString(),
		clientInfo: CLIENT_INFO,
		surface,
		systemPrompt: systemPrompt === undefined ? null : { path: promptPath, text: systemPrompt },
		testbed,
		caseSet: {
			path: casesPath,
			hash: caseSet.hash,
			caseIds: cases.map(({ id }) => id),
			phrasings: phrasings.length,
			selection: caseSelection(config),
			heldOutSkipped,
			expectations,
		},
		records,
		tokenizer,
	});
	await writeFile(`${outDir}/manifest.json`, `${JSON.stringify(manifest, null, '\t')}\n`);

	const runSummary = summarize(records);
	const summary = {
		evalRunId,
		caseSetSha256: caseSet.hash,
		heldOutSkipped,
		expectations: manifest.caseSet.expectations,
		...runSummary,
		greedyStability: greedyStability(records),
	};
	await writeFile(`${outDir}/summary.json`, `${JSON.stringify(summary, null, '\t')}\n`);

	for (const warning of manifest.warnings) {
		log(`WARNING: ${warning}`);
	}
	log(`\n${summaryLines(runSummary).join('\n')}`);
	for (const row of summary.greedyStability) {
		log(
			`\nGreedy stability, ${row.caseId} #${row.phrasingIndex} over ${row.repeats} repeats (${row.voided} void):\n` +
				`  trajectory (tools + SQON): ${row.trajectory.distinct} distinct, modal share ${row.trajectory.modalShare}\n` +
				`  answer (execute_query total): ${row.answer.distinct} distinct, modal share ${row.answer.modalShare}\n` +
				`  full arguments: ${row.fullArguments.distinct} distinct; final text: ${row.finalText.distinct} distinct`,
		);
	}
	log(`\nOutput: ${outDir}\nReport: npm run eval -w apps/mcp-cli -- report ${outDir}`);
	return outDir;
};
