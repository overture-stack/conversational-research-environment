// `eval compare <run A> <run B>`: a per-case table of every rule-based metric in two runs, what changed, and the
// overall rates side by side. It warns loudly when the two manifests differ in more than one dimension, since a
// difference between runs that changed two things cannot be attributed to either. No confidence intervals yet
// (platform testing plan § 5.3.6 comes later).
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { canonicalJson } from './hash.js';
import { type CaseSummary, type Rate, type RunSummary } from './summary.js';
import { SERVER_IMAGE } from './testbed.js';

export const COMPARE_VERSION = 1;

/** The five things a run holds fixed; a comparison is attributable only when exactly one differs (§ 2). */
export const DIMENSIONS = ['server', 'host', 'model', 'caseSet', 'testbed'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export type Change =
	| 'improved'
	| 'regressed'
	| 'unchanged'
	/** Answer dispersion moved one way and the success rate the other, so neither reading stands alone (§ 3.5). */
	| 'mixed'
	| 'void in A'
	| 'void in B'
	| 'only in A'
	| 'only in B'
	| 'not scored';

/** The metrics compared per case, with the direction that counts as better. */
export const METRICS = [
	{ key: 'outcomeMatch', label: 'outcomeMatch', better: 'higher' },
	{ key: 'responseTypeMatch', label: 'responseTypeMatch', better: 'higher' },
	{ key: 'forbiddenPatterns', label: 'forbidden-clean', better: 'higher' },
	{ key: 'paraphraseRobustness', label: 'paraphraseRobustness', better: 'higher' },
	{ key: 'answerDispersion', label: 'answerDispersion (distinct)', better: 'lower' },
	{ key: 'medianTurns', label: 'turns (median)', better: 'lower' },
	{ key: 'surfaceRejections', label: 'schema + semantic rejections', better: 'lower' },
] as const;
export type MetricKey = (typeof METRICS)[number]['key'];

type Manifest = Record<string, unknown>;
type RunFolder = {
	dir: string;
	id: string;
	manifest: Manifest;
	summary: Partial<RunSummary> & Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const at = (value: unknown, ...path: string[]): unknown =>
	path.reduce<unknown>((inner, key) => (isRecord(inner) ? inner[key] : undefined), value);

/**
 * Which hash identifies the test bed across a set of runs. The MCP server's image belongs to the server, so the test
 * bed is identified without it; runs recorded before that hash existed only have the whole snapshot's, which then
 * stands for all of them, server image included.
 */
export type TestbedHash = 'withoutServerImageSha256' | 'snapshotSha256';

/** The test-bed hash every one of the manifests records. */
export const testbedHashFor = (manifests: readonly Manifest[]): TestbedHash =>
	manifests.every(
		(manifest) => typeof at(manifest, 'fingerprint', 'testbed', 'withoutServerImageSha256') === 'string',
	)
		? 'withoutServerImageSha256'
		: 'snapshotSha256';

/**
 * Each dimension's identifying values, from a manifest of either version. Version 1 manifests predate the host and
 * test-bed fields: their system prompt was always sent, and their test bed is not recorded.
 *
 * @param testbedHash - The test-bed hash to read; from `testbedHashFor` when comparing runs.
 */
export const dimensionValues = (
	manifest: Manifest,
	testbedHash: TestbedHash = testbedHashFor([manifest]),
): Record<Dimension, Record<string, unknown>> => {
	const version = (at(manifest, 'manifestVersion') as number | undefined) ?? 1;
	const systemPrompt = at(manifest, 'host', 'systemPrompt') ?? at(manifest, 'systemPrompt');
	return {
		server: {
			surfaceHash:
				at(manifest, 'fingerprint', 'server', 'surfaceHash') ?? at(manifest, 'mcp', 'surfaceHash') ?? null,
			version:
				at(manifest, 'fingerprint', 'server', 'version') ?? at(manifest, 'mcp', 'server', 'version') ?? null,
			// The build: the server reports only 0.0.0-dev, so its image, from the test bed's record, tells builds apart.
			image: at(manifest, 'fingerprint', 'testbed', 'images', SERVER_IMAGE) ?? null,
		},
		host: {
			instructions: at(manifest, 'host', 'instructions') ?? (version === 1 ? 'on' : null),
			systemPromptSha256: at(systemPrompt, 'sha256') ?? null,
			// The host engine the runs used (host-core is built into one file, so its hash covers all of it). Not
			// the CRE commit: the case set lives in the same repository, so approving answers makes a new commit
			// without changing the host.
			hostCoreVersion: at(manifest, 'harness', 'mcpHostCore', 'version') ?? null,
			hostCoreSha256: at(manifest, 'harness', 'mcpHostCore', 'distSha256') ?? null,
		},
		model: {
			model: at(manifest, 'model', 'model') ?? null,
			revision: at(manifest, 'model', 'revision') ?? null,
			digest: at(manifest, 'model', 'digest') ?? null,
			servingEngine: at(manifest, 'model', 'servingEngine') ?? null,
			servingVersion: at(manifest, 'model', 'servingVersion') ?? null,
			sampling: at(manifest, 'model', 'sampling') ?? null,
		},
		caseSet: { hash: at(manifest, 'caseSet', 'hash') ?? null },
		testbed: { [testbedHash]: at(manifest, 'fingerprint', 'testbed', testbedHash) ?? null },
	};
};

export type DimensionDiff = {
	dimension: Dimension;
	differs: boolean;
	a: Record<string, unknown>;
	b: Record<string, unknown>;
	/** Identifying values neither manifest records, so the comparison cannot check them. */
	unrecorded: string[];
};

/** The values that identify a dimension; unrecorded in both runs, the dimension cannot be checked. */
const IDENTIFYING: Partial<Record<Dimension, string[]>> = {
	server: ['surfaceHash'],
	caseSet: ['hash'],
	testbed: ['withoutServerImageSha256', 'snapshotSha256'],
};

/**
 * Compares the manifests dimension by dimension. A value one run records and the other does not counts as a
 * difference; an identifying value neither records is listed as unrecorded.
 */
export const diffManifests = (a: Manifest, b: Manifest): DimensionDiff[] => {
	const testbedHash = testbedHashFor([a, b]);
	const left = dimensionValues(a, testbedHash);
	const right = dimensionValues(b, testbedHash);
	return DIMENSIONS.map((dimension) => ({
		dimension,
		differs: canonicalJson(left[dimension]) !== canonicalJson(right[dimension]),
		a: left[dimension],
		b: right[dimension],
		unrecorded: (IDENTIFYING[dimension] ?? []).filter(
			(key) => key in left[dimension] && left[dimension][key] === null && right[dimension][key] === null,
		),
	}));
};

/** A case's value for one metric, or `null` when it was not scored (every run void, or the metric not applying). */
export const metricValue = (summary: CaseSummary | undefined, key: MetricKey): number | null => {
	if (!summary) {
		return null;
	}
	switch (key) {
		case 'outcomeMatch':
		case 'responseTypeMatch':
		case 'forbiddenPatterns':
			return (summary[key] as Rate | undefined)?.rate ?? null;
		case 'paraphraseRobustness': {
			const robust = summary.paraphraseRobustness?.robust;
			return robust === null || robust === undefined ? null : robust ? 1 : 0;
		}
		case 'answerDispersion':
			return summary.answerDispersion?.distinct ?? null;
		case 'medianTurns':
			return summary.medianTurns ?? null;
		case 'surfaceRejections':
			return summary.rejectedCalls ? summary.rejectedCalls.schema + summary.rejectedCalls.semantic : null;
	}
};

const allVoid = (summary: CaseSummary | undefined) => summary !== undefined && summary.runs === summary.voided;

/** What changed for one case on one metric. */
export const changeOf = (key: MetricKey, a: CaseSummary | undefined, b: CaseSummary | undefined): Change => {
	if (!a) {
		return 'only in B';
	}
	if (!b) {
		return 'only in A';
	}
	if (allVoid(a) && !allVoid(b)) {
		return 'void in A';
	}
	if (allVoid(b) && !allVoid(a)) {
		return 'void in B';
	}
	const left = metricValue(a, key);
	const right = metricValue(b, key);
	if (left === null || right === null) {
		return left === right ? 'not scored' : left === null ? 'void in A' : 'void in B';
	}
	if (left === right) {
		return 'unchanged';
	}
	const better = METRICS.find((metric) => metric.key === key)?.better === 'higher' ? right > left : right < left;
	if (key === 'answerDispersion') {
		// Spread has no direction on its own (§ 3.5, rule 1): read it with the paired success rate.
		const success = (metricValue(b, 'responseTypeMatch') ?? 0) - (metricValue(a, 'responseTypeMatch') ?? 0);
		if ((better && success < 0) || (!better && success > 0)) {
			return 'mixed';
		}
	}
	return better ? 'improved' : 'regressed';
};

export type CompareRow = {
	caseId: string;
	metrics: Record<MetricKey, { a: number | null; b: number | null; change: Change }>;
	voidedA: number;
	voidedB: number;
};

export type Comparison = {
	compareVersion: typeof COMPARE_VERSION;
	a: { dir: string; evalRunId: string };
	b: { dir: string; evalRunId: string };
	dimensions: DimensionDiff[];
	warnings: string[];
	rows: CompareRow[];
	/** Per metric, how many cases each change applies to. */
	counts: Record<MetricKey, Partial<Record<Change, number>>>;
	overall: { metric: string; a: string; b: string }[];
	notes: string[];
};

const rateText = (rate: unknown) => {
	if (!isRecord(rate) || typeof rate.scored !== 'number') {
		return 'n/a';
	}
	return rate.scored === 0
		? '-'
		: `${rate.pass}/${rate.scored} (${Math.round(((rate.pass as number) / rate.scored) * 100)}%)`;
};

/** The two runs' overall rates, side by side. */
const overallRows = (a: RunFolder['summary'], b: RunFolder['summary']): Comparison['overall'] => {
	const row = (metric: string, read: (summary: RunFolder['summary']) => string) => ({
		metric,
		a: read(a),
		b: read(b),
	});
	const dispersion = (summary: RunFolder['summary']) => {
		const value = at(summary, 'overall', 'answerDispersion');
		return isRecord(value)
			? `${value.singleAnswer}/${value.cases} single answer, mean ${typeof value.meanDistinct === 'number' ? value.meanDistinct.toFixed(2) : '-'}`
			: 'n/a';
	};
	const rejected = (summary: RunFolder['summary']) => {
		const value = at(summary, 'overall', 'rejectedCalls');
		return isRecord(value)
			? Object.entries(value)
					.filter(([, count]) => (count as number) > 0)
					.map(([cause, count]) => `${cause} ${count}`)
					.join(', ') || 'none'
			: 'n/a';
	};
	return [
		row('runs (void, left out of rates)', (summary) => `${summary.runs ?? '?'} (${summary.voided ?? '?'} void)`),
		row('outcomeMatch', (summary) => rateText(at(summary, 'overall', 'outcomeMatch'))),
		row('responseTypeMatch', (summary) => rateText(at(summary, 'overall', 'responseTypeMatch'))),
		row('forbidden-clean runs', (summary) => rateText(at(summary, 'overall', 'forbiddenPatterns'))),
		row('paraphraseRobustness (cases)', (summary) => rateText(at(summary, 'overall', 'paraphraseRobustness'))),
		row('answerDispersion', dispersion),
		row('median turns', (summary) => String(at(summary, 'overall', 'medianTurns') ?? 'n/a')),
		row('rejected calls', rejected),
	];
};

/**
 * Compares two runs' summaries and manifests.
 *
 * @param a - The baseline.
 * @param b - The candidate.
 */
export const compareRuns = (a: RunFolder, b: RunFolder): Comparison => {
	const dimensions = diffManifests(a.manifest, b.manifest);
	const differing = dimensions.filter(({ differs }) => differs);
	const warnings: string[] = [];
	if (differing.length > 1) {
		warnings.push(
			`THE RUNS DIFFER IN ${differing.length} DIMENSIONS (${differing.map(({ dimension }) => dimension).join(', ')}). ` +
				'A difference between them cannot be attributed to any one change.',
		);
	}
	const server = dimensions.find(({ dimension }) => dimension === 'server');
	if (
		server &&
		canonicalJson(server.a.image) !== canonicalJson(server.b.image) &&
		testbedHashFor([a.manifest, b.manifest]) === 'snapshotSha256'
	) {
		const older = [a, b].filter((run) => testbedHashFor([run.manifest]) === 'snapshotSha256');
		warnings.push(
			`Run ${older.map(({ id }) => id).join(' and ')} predates the test-bed hash without the MCP server image, so ` +
				'the server build also shows as a test-bed difference. Rerun the baseline to tell them apart.',
		);
	}
	for (const { dimension, unrecorded } of dimensions) {
		if (unrecorded.length > 0) {
			warnings.push(`${dimension}: neither manifest records ${unrecorded.join(', ')}, so it cannot be checked.`);
		}
	}
	for (const run of [a, b]) {
		if (run.summary.summaryVersion !== 2) {
			warnings.push(`Run ${run.id} predates the current summary: metrics it lacks show as not scored.`);
		}
	}
	const casesA = new Map((a.summary.cases ?? []).map((each) => [each.caseId, each]));
	const casesB = new Map((b.summary.cases ?? []).map((each) => [each.caseId, each]));
	const ids = [...new Set([...casesA.keys(), ...casesB.keys()])];
	const onlyOne = ids.filter((id) => !casesA.has(id) || !casesB.has(id));
	if (onlyOne.length > 0) {
		warnings.push(`Cases run in only one of the two: ${onlyOne.join(', ')}.`);
	}
	const rows = ids.map((caseId) => {
		const left = casesA.get(caseId);
		const right = casesB.get(caseId);
		return {
			caseId,
			metrics: Object.fromEntries(
				METRICS.map(({ key }) => [
					key,
					{ a: metricValue(left, key), b: metricValue(right, key), change: changeOf(key, left, right) },
				]),
			) as CompareRow['metrics'],
			voidedA: left?.voided ?? 0,
			voidedB: right?.voided ?? 0,
		};
	});
	const counts = Object.fromEntries(
		METRICS.map(({ key }) => {
			const tally: Partial<Record<Change, number>> = {};
			for (const row of rows) {
				const change = row.metrics[key].change;
				tally[change] = (tally[change] ?? 0) + 1;
			}
			return [key, tally];
		}),
	) as Comparison['counts'];
	return {
		compareVersion: COMPARE_VERSION,
		a: { dir: a.dir, evalRunId: a.id },
		b: { dir: b.dir, evalRunId: b.id },
		dimensions,
		warnings,
		rows,
		counts,
		overall: overallRows(a.summary, b.summary),
		notes: [
			'No confidence intervals: the paired bootstrap of the platform testing plan § 5.3.6 is not built yet, so a ' +
				'small difference may be noise. Read counts, not percentages, on a few dozen cases.',
			'Rates leave void runs out; a case whose runs were all void in one run shows "void in A" or "void in B".',
			'answerDispersion is read with responseTypeMatch (§ 3.5, rule 1): "mixed" means they moved in opposite directions.',
		],
	};
};

const valueText = (key: MetricKey, value: number | null) => {
	if (value === null) {
		return '-';
	}
	if (key === 'paraphraseRobustness') {
		return value === 1 ? 'yes' : 'no';
	}
	return ['outcomeMatch', 'responseTypeMatch', 'forbiddenPatterns'].includes(key)
		? `${Math.round(value * 100)}%`
		: String(value);
};

const cell = (text: string) => text.replaceAll('|', '\\|');

/** The comparison as Markdown, for a PR or the QA report. */
export const renderComparison = (comparison: Comparison): string => {
	const { dimensions } = comparison;
	return [
		`# eval compare: ${comparison.a.evalRunId} (A) against ${comparison.b.evalRunId} (B)`,
		'',
		...(comparison.warnings.length > 0
			? [...comparison.warnings.map((warning) => `> **WARNING:** ${warning}`), '']
			: []),
		'## What differs between the runs',
		'',
		'| Dimension | Differs | A | B |',
		'|---|---|---|---|',
		...dimensions.map(
			({ dimension, differs, a, b }) =>
				`| ${dimension} | ${differs ? '**yes**' : 'no'} | ${cell(canonicalJson(a))} | ${cell(canonicalJson(b))} |`,
		),
		'',
		'## Summary',
		'',
		'| Metric | Improved | Regressed | Unchanged | Other |',
		'|---|---|---|---|---|',
		...METRICS.map(({ key, label }) => {
			const tally = comparison.counts[key];
			const other = Object.entries(tally)
				.filter(([change]) => !['improved', 'regressed', 'unchanged'].includes(change))
				.map(([change, count]) => `${change} ${count}`)
				.join(', ');
			return `| ${label} | ${tally.improved ?? 0} | ${tally.regressed ?? 0} | ${tally.unchanged ?? 0} | ${other || '-'} |`;
		}),
		'',
		'| Overall | A | B |',
		'|---|---|---|',
		...comparison.overall.map(({ metric, a, b }) => `| ${metric} | ${cell(a)} | ${cell(b)} |`),
		'',
		'## Per case',
		'',
		`| Case | ${METRICS.map(({ label }) => label).join(' | ')} | Void A / B |`,
		`|---|${METRICS.map(() => '---').join('|')}|---|`,
		...comparison.rows.map(
			(row) =>
				`| \`${row.caseId}\` | ${METRICS.map(({ key }) => {
					const { a, b, change } = row.metrics[key];
					return `${valueText(key, a)} → ${valueText(key, b)} (${change})`;
				}).join(' | ')} | ${row.voidedA} / ${row.voidedB} |`,
		),
		'',
		...comparison.notes.map((note) => `- ${note}`),
		'',
	].join('\n');
};

const readJson = async (path: string): Promise<Record<string, unknown>> => {
	const text = await readFile(path, 'utf8').catch((error: unknown) => {
		throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
	});
	return JSON.parse(text) as Record<string, unknown>;
};

const loadRun = async (dir: string): Promise<RunFolder> => {
	const resolved = resolve(dir);
	const [manifest, summary] = await Promise.all([
		readJson(`${resolved}/manifest.json`),
		readJson(`${resolved}/summary.json`),
	]);
	return {
		dir: resolved,
		id: typeof manifest.evalRunId === 'string' ? manifest.evalRunId : basename(resolved),
		manifest,
		summary: summary as RunFolder['summary'],
	};
};

/**
 * Runs `eval compare`: reads two result folders and writes `compare-<run A>.md` and `.json` into run B's folder.
 *
 * @returns The comparison and the paths written.
 */
export const evalCompare = async (
	dirA: string,
	dirB: string,
): Promise<{ comparison: Comparison; markdown: string; json: string }> => {
	const [a, b] = await Promise.all([loadRun(dirA), loadRun(dirB)]);
	const comparison = compareRuns(a, b);
	const markdown = renderComparison(comparison);
	const stem = `${b.dir}/compare-${a.id}`;
	await writeFile(`${stem}.md`, markdown);
	await writeFile(`${stem}.json`, `${JSON.stringify(comparison, null, '\t')}\n`);
	console.log(markdown);
	console.log(`Written: ${stem}.md and ${stem}.json`);
	return { comparison, markdown: `${stem}.md`, json: `${stem}.json` };
};
