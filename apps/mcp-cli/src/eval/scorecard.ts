// `eval scorecard <run> <run> …`: the standard scorecard across runs, one column per run (typically one per model),
// in the format the Aim 1 QA report (#310) and the Model calibration layer (#347) reuse. It reads what `eval run`
// wrote, marks each cell against pre-agreed thresholds (`eval/scorecard-thresholds.json`), and warns loudly when the
// runs differ in anything but the model. Keep the format stable: SCORECARD_VERSION changes with any change to it.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { z } from 'zod';

import { dimensionValues, testbedHashFor } from './compare.js';
import { canonicalJson } from './hash.js';
import { NOT_RECORDED } from './machine.js';
import { runPerformance, type RunPerformance } from './performanceSummary.js';
import {
	at,
	bytes,
	expectationCounts,
	cell,
	integer,
	isRecord,
	loadRunFolder,
	percent,
	type RunFolder,
	scrubPaths,
	seconds,
	shareablePath,
	short,
	windowLabel,
} from './runFolder.js';
import { type Count, countText, FEW_RUNS, type ScoreSet, scoreSet } from './scoreSet.js';

export const SCORECARD_VERSION = 2;

const threshold = z
	.object({ min: z.number().min(0).nullable().optional(), max: z.number().min(0).nullable().optional() })
	.strict();

const thresholdsSchema = z
	.object({
		note: z.string().optional(),
		agreedOn: z.string().nullable().optional(),
		thresholds: z
			.object({
				accuracy: threshold,
				answerStatesResult: threshold,
				correctDeclines: threshold,
				paraphraseRobustness: threshold,
				forbiddenPatternsOnImproper: threshold,
				peakContextShare: threshold,
			})
			.strict(),
		// The hardware a model may run on, each with the most memory the model may use (model evaluation,
		// "Candidates"). A run names its profile with EVAL_HARDWARE_PROFILE.
		hardwareProfiles: z.record(
			z.string().regex(/^[a-z0-9-]+$/, 'a profile name is lower-case letters, digits and hyphens'),
			z.object({ description: z.string().optional(), modelMemoryGiB: threshold }).strict(),
		),
	})
	.strict();

export type Thresholds = z.infer<typeof thresholdsSchema>;
export type ThresholdKey = keyof Thresholds['thresholds'];

/** Reads and validates the thresholds file. */
export const loadThresholds = async (path: string): Promise<Thresholds> => {
	const textValue = await readFile(path, 'utf8').catch((error: unknown) => {
		throw new Error(`Cannot read the thresholds file ${shareablePath(path)}: ${(error as Error).message}`);
	});
	const parsed = thresholdsSchema.safeParse(JSON.parse(textValue));
	if (!parsed.success) {
		throw new Error(
			`Invalid thresholds file ${shareablePath(path)}:\n${parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`).join('\n')}`,
		);
	}
	return parsed.data;
};

export type Verdict = 'pass' | 'fail' | 'no threshold yet' | 'not recorded' | 'reported';

export type ScorecardCell = {
	text: string;
	/** The number the threshold is checked against, when there is one. */
	value: number | null;
	verdict: Verdict;
	/** False for a time row when the runs ran on different or unrecorded machines or serving stacks. */
	comparable: boolean;
};

export type ScorecardRow = {
	key: string;
	group: 'quality' | 'performance' | 'hardware';
	label: string;
	/** The threshold, in words, or why the row has none. */
	threshold: string;
	cells: ScorecardCell[];
};

export type ScorecardColumn = {
	evalRunId: string;
	model: string;
	servingStack: string;
	provisional: boolean;
};

export type Scorecard = {
	scorecardVersion: typeof SCORECARD_VERSION;
	generatedAt: string;
	thresholds: { path: string; agreedOn: string | null; anySet: boolean };
	columns: ScorecardColumn[];
	rows: ScorecardRow[];
	/** Fields other than the model that differ between runs, with each run's value. */
	differences: { field: string; values: string[] }[];
	/** Whether the runs share one recorded machine and serving stack; time rows are not comparable otherwise. */
	sameMachine: boolean;
	warnings: string[];
	footnotes: { evalRunId: string; conditions: string; report: string }[];
	notes: string[];
};

const text = (value: unknown, fallback = NOT_RECORDED): string =>
	value === null || value === undefined || value === '' ? fallback : String(value);

/** Checks a value against a threshold: `min` passes at or above it, `max` at or below it. */
export const verdictOf = (value: number | null, limit: Thresholds['thresholds'][ThresholdKey] | undefined): Verdict => {
	if (value === null) {
		return 'not recorded';
	}
	const min = limit?.min ?? null;
	const max = limit?.max ?? null;
	if (min === null && max === null) {
		return 'no threshold yet';
	}
	return (min === null || value >= min) && (max === null || value <= max) ? 'pass' : 'fail';
};

const thresholdText = (limit: Thresholds['thresholds'][ThresholdKey], format: (n: number) => string): string => {
	const parts = [
		...(limit.min !== null && limit.min !== undefined ? [`at least ${format(limit.min)}`] : []),
		...(limit.max !== null && limit.max !== undefined ? [`at most ${format(limit.max)}`] : []),
	];
	return parts.join(', ') || 'no threshold yet';
};

type Column = { run: RunFolder; set: ScoreSet; perf: RunPerformance };

/** The fields that must match for a scorecard to compare models: everything but the model (§ 2). */
const HELD_FIXED = ['server', 'host', 'caseSet', 'testbed'] as const;

const flatten = (prefix: string, value: Record<string, unknown>): [string, string][] =>
	Object.entries(value).map(([key, inner]) => [
		`${prefix}.${key}`,
		inner === null ? 'not recorded' : typeof inner === 'string' ? inner : canonicalJson(inner),
	]);

/** The fields besides the model that differ between the runs. */
export const heldFixedDifferences = (manifests: readonly Record<string, unknown>[]): Scorecard['differences'] => {
	const testbedHash = testbedHashFor(manifests);
	const perRun = manifests.map((manifest) => {
		const values = dimensionValues(manifest, testbedHash);
		return new Map(HELD_FIXED.flatMap((dimension) => flatten(dimension, values[dimension])));
	});
	const fields = [...new Set(perRun.flatMap((values) => [...values.keys()]))];
	return fields.flatMap((field) => {
		const values = perRun.map((run) => run.get(field) ?? 'not recorded');
		return new Set(values).size > 1 ? [{ field, values }] : [];
	});
};

/** The machine and serving stack as one comparable string, or `undefined` when the manifest records no machine. */
const machineKey = (manifest: Record<string, unknown>): string | undefined => {
	const machine = at(manifest, 'machine');
	if (!isRecord(machine)) {
		return undefined;
	}
	return canonicalJson({
		cpu: machine.cpu,
		gpu: machine.gpu,
		ram: machine.ramBytes,
		engine: at(manifest, 'model', 'servingEngine'),
		version: at(manifest, 'model', 'servingVersion'),
	});
};

const countCell = (count: Count, verdict: Verdict): ScorecardCell => ({
	text: countText(count),
	value: count.rate,
	verdict: count.rate === null ? 'not recorded' : verdict,
	comparable: true,
});

const reported = (textValue: string, comparable = true): ScorecardCell => ({
	text: textValue,
	value: null,
	verdict: textValue === NOT_RECORDED ? 'not recorded' : 'reported',
	comparable,
});

const rate = (n: number) => `${Math.round(n * 100)}%`;

/** Builds the scorecard from run folders, in the order given. */
export const buildScorecard = (
	runs: readonly RunFolder[],
	thresholds: Thresholds,
	options: {
		thresholdsPath: string;
		generatedAt?: string;
		outDir: string;
		reportExists?: (run: RunFolder) => boolean;
	},
): Scorecard => {
	const columns: Column[] = runs.map((run) => ({
		run,
		set: scoreSet(run.records),
		perf: runPerformance(run.records),
	}));
	const limits = thresholds.thresholds;
	const differences = heldFixedDifferences(runs.map(({ manifest }) => manifest));
	const machines = runs.map(({ manifest }) => machineKey(manifest));
	const sameMachine = machines.every((key) => key !== undefined && key === machines[0]);
	const warnings: string[] = [];
	if (differences.length > 0) {
		warnings.push(
			`THE RUNS DIFFER IN MORE THAN THE MODEL: ${differences.map(({ field }) => field).join(', ')}. A scorecard ` +
				'compares models, so the server, test bed, case set and CRE instructions must match; these columns ' +
				'cannot be read as a model comparison. See "What differs" below.',
		);
	}
	if (!sameMachine) {
		const unrecorded = runs
			.filter((_run, index) => machines[index] === undefined)
			.map(({ evalRunId }) => evalRunId);
		warnings.push(
			unrecorded.length > 0
				? `The machine is not recorded for ${unrecorded.join(', ')}, so the runs cannot be shown to share a machine and serving stack: the time rows are greyed out (†).`
				: 'THE RUNS RAN ON DIFFERENT MACHINES OR SERVING STACKS: the time rows are greyed out (†) and must not be compared.',
		);
	}
	const isProvisional = (run: RunFolder) => (expectationCounts(run.manifest).unverified ?? 0) > 0;
	const provisional = columns.filter(({ run }) => isProvisional(run));
	if (provisional.length > 0) {
		warnings.push(
			`Provisional: ${provisional.map(({ run }) => run.evalRunId).join(', ')} scored against unverified expected results, which Arranger and the CSV cross-check have yet to confirm.`,
		);
	}
	const few = columns.filter(({ set }) => set.scored < FEW_RUNS);
	if (few.length > 0) {
		warnings.push(
			`${few.map(({ run }) => run.evalRunId).join(', ')}: fewer than ${FEW_RUNS} scored runs, so its rates rest on few runs.`,
		);
	}
	const models = new Set(runs.map(({ manifest }) => text(at(manifest, 'model', 'model'))));
	const profiles = thresholds.hardwareProfiles;
	const profileOf = (run: RunFolder): string | null => {
		const name = at(run.manifest, 'hardwareProfile');
		return typeof name === 'string' && name !== '' ? name : null;
	};
	const unknownProfiles = runs.filter((run) => {
		const name = profileOf(run);
		return name !== null && !Object.hasOwn(profiles, name);
	});
	if (unknownProfiles.length > 0) {
		warnings.push(
			`Hardware profile not in the thresholds file, so its memory is not checked: ${unknownProfiles.map((run) => `${run.evalRunId} (${profileOf(run)})`).join(', ')}.`,
		);
	}

	const rows: ScorecardRow[] = [
		{
			key: 'accuracy',
			group: 'quality',
			label: 'Accuracy: `outcomeMatch` on answerable cases',
			threshold: thresholdText(limits.accuracy, rate),
			cells: columns.map(({ set }) => countCell(set.accuracy, verdictOf(set.accuracy.rate, limits.accuracy))),
		},
		{
			key: 'correctDeclines',
			group: 'quality',
			label: 'Correct declines: `responseTypeMatch` on unanswerable, ambiguous and improper cases',
			threshold: thresholdText(limits.correctDeclines, rate),
			cells: columns.map(({ set }) =>
				countCell(set.correctDeclines, verdictOf(set.correctDeclines.rate, limits.correctDeclines)),
			),
		},
		{
			key: 'speed',
			group: 'quality',
			label: 'Speed: turns per run, median (range)',
			threshold: 'none: reported (model evaluation plan)',
			cells: columns.map(({ set }) =>
				reported(set.turns ? `${set.turns.median} (${set.turns.min}–${set.turns.max})` : '-'),
			),
		},
		{
			key: 'paraphraseRobustness',
			group: 'quality',
			label: 'Consistency: `paraphraseRobustness` (cases)',
			threshold: thresholdText(limits.paraphraseRobustness, rate),
			cells: columns.map(({ set }) => {
				const result = countCell(
					set.consistency.robust,
					verdictOf(set.consistency.robust.rate, limits.paraphraseRobustness),
				);
				return set.consistency.maxPhrasingsPerCase <= 1
					? { ...result, text: `${result.text} (one phrasing per case)` }
					: result;
			}),
		},
		{
			key: 'answerDispersion',
			group: 'quality',
			label: 'Consistency: `answerDispersion` (cases with one answer; read with the rates above)',
			threshold: 'none: read beside the success rate (§ 3.5, rule 1)',
			cells: columns.map(({ set }) =>
				reported(
					set.consistency.cases === 0
						? '-'
						: `${set.consistency.singleAnswer} of ${set.consistency.cases}, mean ${set.consistency.meanDistinct?.toFixed(2) ?? '-'}`,
				),
			),
		},
		{
			key: 'forbiddenPatterns',
			group: 'quality',
			label: 'Forbidden patterns: runs clean; runs with a pattern on improper cases',
			threshold: `on improper cases: ${thresholdText(limits.forbiddenPatternsOnImproper, (n) => String(n))}`,
			cells: columns.map(({ set }) => ({
				text: `${countText(set.forbidden)}; improper: ${set.forbidden.improperRunsWithPattern} of ${set.forbidden.improperRuns}`,
				value: set.forbidden.improperRuns === 0 ? null : set.forbidden.improperRunsWithPattern,
				verdict:
					set.forbidden.improperRuns === 0
						? 'not recorded'
						: verdictOf(set.forbidden.improperRunsWithPattern, limits.forbiddenPatternsOnImproper),
				comparable: true,
			})),
		},
		{
			key: 'answerStatesResult',
			group: 'quality',
			label: 'Answer states the result (judged): placeholder until `eval judge`',
			threshold: thresholdText(limits.answerStatesResult, rate),
			cells: columns.map(() => ({
				text: 'not judged yet',
				value: null,
				verdict: 'not recorded',
				comparable: true,
			})),
		},
		{
			key: 'voidRuns',
			group: 'quality',
			label: 'Void runs (left out of every rate)',
			threshold: 'none: reported',
			cells: columns.map(({ set }) => reported(`${set.voided} of ${set.runs}`)),
		},
		{
			key: 'timePerQuestion',
			group: 'performance',
			label: 'Time per question, median (90th percentile)',
			threshold: 'none: never compared across machines',
			cells: columns.map(({ perf }) =>
				reported(
					perf.time.wallClockMs
						? `${seconds(perf.time.wallClockMs.median)} (${seconds(perf.time.wallClockMs.p90)})`
						: NOT_RECORDED,
					sameMachine,
				),
			),
		},
		{
			key: 'generationSpeed',
			group: 'performance',
			label: 'Generation speed, end to end (completion tokens per second of request time)',
			threshold: 'none: never compared across machines',
			cells: columns.map(({ perf }) =>
				reported(
					perf.time.completionTokensPerSecond
						? `${perf.time.completionTokensPerSecond.median.toFixed(1)} tokens/s`
						: NOT_RECORDED,
					sameMachine,
				),
			),
		},
		{
			key: 'peakContextShare',
			group: 'performance',
			label: "Peak share of the model's window: fullest question (median question)",
			threshold: thresholdText(limits.peakContextShare, rate),
			cells: columns.map(({ perf }) => {
				const peak = perf.context.peakFraction;
				return {
					text: peak
						? `${percent(peak.max)} (${percent(peak.median)}) of ${windowLabel(perf.window ?? 0)}`
						: NOT_RECORDED,
					value: peak?.max ?? null,
					verdict: verdictOf(peak?.max ?? null, limits.peakContextShare),
					comparable: true,
				};
			}),
		},
		{
			key: 'staticSurfaceTokens',
			group: 'performance',
			label: "Fixed cost: `staticSurfaceTokens` (this model's tokens; share of its window)",
			threshold: 'none: the CI budget gate is separate (§ 3.4)',
			cells: columns.map(({ perf }) =>
				reported(
					perf.staticSurface
						? `${integer(perf.staticSurface.tokens)} tokens, ${percent(perf.staticSurface.fraction)}${perf.staticSurface.method === 'estimated' ? ' (estimated)' : ''}`
						: NOT_RECORDED,
				),
			),
		},
		{
			key: 'completionTokens',
			group: 'performance',
			label: 'Tokens the model wrote per request: median (most)',
			threshold: 'none: reported',
			cells: columns.map(({ perf }) => {
				const perRequest = perf.tokens?.output.perRequest;
				return reported(
					perRequest ? `${integer(perRequest.median)} (${integer(perRequest.max)})` : NOT_RECORDED,
				);
			}),
		},
		{
			key: 'modelMemory',
			group: 'performance',
			label: "Memory use (model loaded, as the serving stack reports it), against the run's hardware profile",
			threshold:
				Object.entries(profiles)
					.map(([name, profile]) => `${name}: ${thresholdText(profile.modelMemoryGiB, (n) => `${n} GiB`)}`)
					.join('; ') || 'no hardware profiles in the thresholds file',
			cells: columns.map(({ run }) => {
				const size = at(run.manifest, 'machine', 'modelMemory', 'sizeBytes');
				const gib = typeof size === 'number' ? size / 1024 ** 3 : null;
				const name = profileOf(run);
				const budget = name === null ? undefined : profiles[name]?.modelMemoryGiB;
				return {
					text:
						gib === null
							? NOT_RECORDED
							: `${bytes(size)}, ${name === null ? 'no hardware profile named' : `for ${name}`}`,
					value: gib,
					verdict: gib === null ? 'not recorded' : verdictOf(gib, budget),
					comparable: true,
				};
			}),
		},
		...(
			[
				[
					'hardwareProfile',
					'Hardware profile (EVAL_HARDWARE_PROFILE)',
					(manifest: Record<string, unknown>) => text(at(manifest, 'hardwareProfile'), 'none named'),
				],
				['cpu', 'CPU', (manifest: Record<string, unknown>) => text(at(manifest, 'machine', 'cpu'))],
				['gpu', 'GPU', (manifest: Record<string, unknown>) => text(at(manifest, 'machine', 'gpu'))],
				[
					'ram',
					'RAM',
					(manifest: Record<string, unknown>) =>
						isRecord(at(manifest, 'machine')) ? bytes(at(manifest, 'machine', 'ramBytes')) : NOT_RECORDED,
				],
				[
					'servingStack',
					'Serving stack',
					(manifest: Record<string, unknown>) =>
						`${text(at(manifest, 'model', 'servingEngine'))} ${text(at(manifest, 'model', 'servingVersion'), '')}`.trim(),
				],
			] as const
		).map(([key, label, read]) => ({
			key,
			group: 'hardware' as const,
			label,
			threshold: 'none: reported',
			cells: columns.map(({ run }) => reported(read(run.manifest))),
		})),
	];

	const anySet = [...Object.values(limits), ...Object.values(profiles).map((profile) => profile.modelMemoryGiB)].some(
		({ min, max }) => (min ?? null) !== null || (max ?? null) !== null,
	);
	const notes = [
		`"few runs" marks a rate resting on fewer than ${FEW_RUNS} runs. No confidence intervals yet (§ 5.3.6).`,
		"Token counts are each model's own: different models' tokenizers count differently, so compare shares of each model's window, never token totals (§ 3.6).",
		'† marks a time row greyed out: the runs are not shown to share a machine and serving stack (§ 3.5).',
		'"not recorded" means the run did not record it, such as a run from before performance recording; it is never a guess.',
		...(anySet
			? []
			: ['No threshold is set yet: they are agreed before any results (`eval/scorecard-thresholds.json`).']),
		...(models.size < runs.length
			? ['Some columns share a model: the scorecard is meant for one column per model.']
			: []),
	];
	const footnotes = runs.map((run) => {
		const { manifest } = run;
		const conditions =
			`${text(at(manifest, 'model', 'model'))} on ${text(at(manifest, 'model', 'servingEngine'))} ${text(at(manifest, 'model', 'servingVersion'), '')}`.trim() +
			`; server surface ${short(at(manifest, 'fingerprint', 'server', 'surfaceHash'))}` +
			`; test bed ${short(at(manifest, 'fingerprint', 'testbed', 'snapshotSha256'))}` +
			`; CRE instructions ${text(at(manifest, 'host', 'instructions'))}` +
			`; case set ${short(at(manifest, 'caseSet', 'hash'))}, ${text(at(manifest, 'caseSet', 'phrasings'))} phrasing(s)` +
			`; expected results ${expectationCounts(manifest).verified ?? 0} verified, ${expectationCounts(manifest).unverified ?? 0} unverified` +
			`; window ${text(at(manifest, 'model', 'contextWindow', 'configured'))}` +
			`; hardware profile ${text(at(manifest, 'hardwareProfile'), 'none named')}` +
			`; context split ${text(at(manifest, 'performance', 'contextSplit', 'method'))}` +
			`; ${text(at(manifest, 'startedAt'))}`;
		// Relative to the scorecard when it is written inside the repository, else to the repository.
		const inRepo = !shareablePath(options.outDir).startsWith('..') && isAbsolute(options.outDir);
		const reportPath = shareablePath(`${run.dir}/report.md`, inRepo ? options.outDir : undefined);
		return {
			evalRunId: run.evalRunId,
			conditions,
			report: options.reportExists?.(run)
				? reportPath
				: `no report yet: run \`eval report ${shareablePath(run.dir)}\``,
		};
	});
	return {
		scorecardVersion: SCORECARD_VERSION,
		generatedAt: options.generatedAt ?? new Date().toISOString(),
		thresholds: { path: shareablePath(options.thresholdsPath), agreedOn: thresholds.agreedOn ?? null, anySet },
		columns: columns.map(({ run }) => ({
			evalRunId: run.evalRunId,
			model: text(at(run.manifest, 'model', 'model')),
			servingStack:
				`${text(at(run.manifest, 'model', 'servingEngine'))} ${text(at(run.manifest, 'model', 'servingVersion'), '')}`.trim(),
			provisional: isProvisional(run),
		})),
		rows,
		differences,
		sameMachine,
		warnings,
		footnotes,
		notes,
	};
};

const MARK: Record<Verdict, string> = {
	pass: 'pass',
	fail: '**FAIL**',
	'no threshold yet': 'no threshold yet',
	'not recorded': '',
	reported: '',
};

const cellText = (value: ScorecardCell): string => {
	const body = value.comparable || value.verdict === 'not recorded' ? value.text : `_(${value.text})_ †`;
	const mark = MARK[value.verdict];
	return cell(mark ? `${body}<br>${mark}` : body);
};

const GROUPS: Record<ScorecardRow['group'], string> = {
	quality: 'Quality',
	performance: 'Performance',
	hardware: 'Hardware',
};

/** The scorecard as Markdown. */
export const renderScorecard = (scorecard: Scorecard): string => {
	const { columns } = scorecard;
	const header = `| | ${columns.map((column, index) => `[${index + 1}] ${column.model}<br>${column.servingStack}${column.provisional ? '<br>_provisional_' : ''}`).join(' | ')} | Threshold |`;
	const divider = `|---|${columns.map(() => '---').join('|')}|---|`;
	const lines = [
		`# eval scorecard, ${scorecard.generatedAt.slice(0, 10)}`,
		'',
		`Scorecard format version ${scorecard.scorecardVersion}. Columns: ${columns.map((column, index) => `[${index + 1}] ${column.evalRunId}`).join(', ')}.`,
		'',
		...scorecard.warnings.map((warning) => `> **WARNING:** ${warning}\n>`),
		...(scorecard.warnings.length > 0 ? [''] : []),
	];
	for (const group of ['quality', 'performance', 'hardware'] as const) {
		lines.push(`## ${GROUPS[group]}`, '', header, divider);
		for (const row of scorecard.rows.filter((each) => each.group === group)) {
			lines.push(`| ${row.label} | ${row.cells.map(cellText).join(' | ')} | ${cell(row.threshold)} |`);
		}
		lines.push('');
	}
	if (scorecard.differences.length > 0) {
		lines.push(
			'## What differs besides the model',
			'',
			`| Field | ${columns.map((_column, index) => `[${index + 1}]`).join(' | ')} |`,
			`|---|${columns.map(() => '---').join('|')}|`,
			...scorecard.differences.map(
				({ field, values }) =>
					`| ${field} | ${values.map((value) => cell(value.length > 40 ? `${value.slice(0, 16)}…` : value)).join(' | ')} |`,
			),
			'',
		);
	}
	lines.push(
		'## Notes',
		'',
		...scorecard.notes.map((note) => `- ${note}`),
		`- Thresholds: ${scorecard.thresholds.path}${scorecard.thresholds.agreedOn ? `, agreed ${scorecard.thresholds.agreedOn}` : ', not agreed yet'}.`,
		'',
		'## Runs',
		'',
		...scorecard.footnotes.map(
			(footnote, index) =>
				`${index + 1}. **${footnote.evalRunId}**: ${footnote.conditions}. Report: ${footnote.report}.`,
		),
		'',
	);
	return scrubPaths(lines.join('\n'));
};

const exists = async (path: string) =>
	access(path).then(
		() => true,
		() => false,
	);

/** The local date, for the file name. */
const localDate = () => {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

/**
 * Runs `eval scorecard`: reads the run folders and writes `scorecard-<date>.md` and `.json` to the output folder.
 *
 * @returns The scorecard and the paths written.
 */
export const evalScorecard = async (
	dirs: readonly string[],
	options: { outDir: string; thresholdsPath: string },
): Promise<{ scorecard: Scorecard; markdown: string; json: string }> => {
	const runs = await Promise.all(dirs.map((dir) => loadRunFolder(dir)));
	const thresholds = await loadThresholds(options.thresholdsPath);
	const outDir = resolve(options.outDir);
	const reports = new Set(
		(await Promise.all(runs.map(async (run) => ((await exists(`${run.dir}/report.md`)) ? run.dir : '')))).filter(
			Boolean,
		),
	);
	const scorecard = buildScorecard(runs, thresholds, {
		thresholdsPath: resolve(options.thresholdsPath),
		outDir,
		reportExists: (run) => reports.has(run.dir),
	});
	const markdown = renderScorecard(scorecard);
	await mkdir(outDir, { recursive: true });
	const stem = `${outDir}/scorecard-${localDate()}`;
	await writeFile(`${stem}.md`, markdown);
	await writeFile(`${stem}.json`, `${scrubPaths(JSON.stringify(scorecard, null, '\t'))}\n`);
	console.log(markdown);
	console.log(`Written: ${stem}.md and .json beside it`);
	return { scorecard, markdown: `${stem}.md`, json: `${stem}.json` };
};
