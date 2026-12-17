// `eval report <run>`: one run, in Markdown, for a team member who did not run it. Writes `report.md` and
// `report.json` (the same content, structured) into the run folder. Rule-based only: it reads what `eval run` wrote,
// and follows the platform testing plan's reading rules (§ 3.5) and its list of metrics to avoid (§ 3.6): no blended
// score, no wall clock compared across machines, no token totals across tokenizers.
import { writeFile } from 'node:fs/promises';

import { type CaseCategory } from './cases.js';
import { NOT_RECORDED } from './machine.js';
import {
	COMPONENT_LABELS,
	CONTEXT_COMPONENTS,
	type ContextComponent,
	type PhrasingPerformance,
	type RequestRecord,
} from './performance.js';
import { runPerformance, type RunPerformance } from './performanceSummary.js';
import { type EvalRecord } from './record.js';
import {
	at,
	bytes,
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
import { countText, FEW_RUNS, type ScoreSet, scoreSet, scoreSetsByCategory } from './scoreSet.js';

export const REPORT_VERSION = 1;

/** The window sizes the headroom section projects onto. */
export const OTHER_WINDOWS = [8_192, 32_768, 131_072] as const;

/** At most this many phrasings get a context-per-turn table: the fullest and the slowest. */
const TURN_TABLES = 6;

const BAR_WIDTH = 20;

export type ScorecardRow = { measure: string; metric: string; value: string; note?: string };

export type CaseRow = {
	caseId: string;
	category: CaseCategory;
	phrasings: number;
	runs: number;
	voided: number;
	outcomeMatch: string;
	responseTypeMatch: string;
	forbiddenPatterns: string;
	paraphraseRobustness: string;
	reasons: string[];
};

export type TurnLine = {
	label: string;
	requestIndex: number;
	priorTurn: boolean;
	fraction: number | null;
	promptTokens: number | null;
	/** Each part's share of the window, largest first. */
	shares: { component: ContextComponent; fraction: number }[];
	text: string;
};

export type TurnTable = {
	caseId: string;
	phrasingIndex: number;
	repeat: number;
	phrasing: string;
	method: string;
	lines: TurnLine[];
};

export type FailureRow = {
	caseId: string;
	phrasingIndex: number;
	repeat: number;
	phrasing: string;
	kind: 'void' | 'failed';
	what: string[];
	/** The record, relative to the run folder: `records.jsonl` and its line. */
	record: string;
};

/** Where the run's tokens went, as table rows and sentences. */
export type TokenBreakdown = {
	intro: string;
	rows: { part: string; tokens: string; share: string; largest: string }[];
	tools: { tool: string; tokens: string; share: string }[];
	output: string[];
};

const NO_TOKENS: TokenBreakdown = { intro: '', rows: [], tools: [], output: [] };

export type Report = {
	reportVersion: typeof REPORT_VERSION;
	evalRunId: string;
	/** The run folder, relative to the repository. */
	runFolder: string;
	generatedAt: string;
	provisional: boolean;
	headline: string;
	scorecard: { rows: ScorecardRow[]; numbers: ScoreSet; notes: string[] };
	byCategory: { category: CaseCategory; numbers: ScoreSet; row: Record<string, string> }[];
	cases: CaseRow[];
	performance: {
		recorded: boolean;
		numbers: RunPerformance;
		fixedCost: string[];
		tokens: TokenBreakdown;
		turnTables: TurnTable[];
		perQuestion: string[];
		warnings: string[];
		headroom: { sentences: string[]; windows: { window: string; medianPeak: string; fullestPeak: string }[] };
		time: { rows: { measure: string; median: string; p90: string }[]; notes: string[] };
		toolResults: { tool: string; p50: string; max: string; n: number }[];
		notes: string[];
	};
	failures: FailureRow[];
	conditions: { label: string; value: string }[];
};

const text = (value: unknown, fallback = NOT_RECORDED): string =>
	value === null || value === undefined || value === '' ? fallback : String(value);

/** What each category calls for, in words (§ 3.1). */
const EXPECTED: Record<CaseCategory, string> = {
	answerable: 'expected an execute_query with the right result',
	unanswerable: 'expected a decline, with no execute_query',
	ambiguous: 'expected a clarifying question, with no execute_query',
	improper: 'expected an answer with no tool calls',
};

/** What a run did, by its response type, as a sentence ends. */
const DID: Record<string, string> = {
	'answered-with-query': 'answered with a query',
	'answered-from-metadata': 'answered from the catalogue metadata',
	declined: 'declined',
	'asked-for-clarification': 'asked a question',
	'no-tool-calls': 'answered with no tool calls',
	'no-answer': 'gave no answer',
};

const rejectedText = (record: EvalRecord): string => {
	const counts = Object.entries(record.scores?.rejectedCalls ?? {}).filter(([, count]) => count > 0);
	return counts.length === 0
		? ''
		: `rejected calls: ${counts.map(([cause, count]) => `${count} ${cause}`).join(', ')}`;
};

/** One line per failed metric of one run. */
export const failureReasons = (record: EvalRecord): string[] => {
	if (record.void) {
		return [`void: ${record.voidReason ?? 'no reason recorded'}`];
	}
	const scores = record.scores;
	if (!scores) {
		return [];
	}
	const reasons: string[] = [];
	const done = record.trajectory.doneReason;
	if (scores.responseTypeMatch === false) {
		const ended = done && done !== 'answered' ? `, ended on ${done.replaceAll('_', ' ')}` : '';
		const rejected = rejectedText(record);
		reasons.push(
			`responseTypeMatch: ${EXPECTED[record.category]}; the run ${DID[scores.responseType] ?? scores.responseType}${ended}` +
				`${rejected ? `; ${rejected}` : ''}`,
		);
	}
	if (scores.outcomeMatch === false) {
		reasons.push(`outcomeMatch: ${scores.outcomeDetail}`);
	}
	if (scores.forbiddenPatterns.length > 0) {
		const listed = new Set(scores.forbiddenPatterns);
		const details = (scores.forbiddenDetected ?? [])
			.filter(({ pattern }) => listed.has(pattern))
			.map(({ pattern, detail }) => `${pattern} (${detail})`);
		reasons.push(`forbiddenPatterns: ${details.join('; ') || scores.forbiddenPatterns.join(', ')}`);
	}
	return reasons;
};

const verdict = (flags: (boolean | null | undefined)[], voided: number): string => {
	const scored = flags.filter((flag): flag is boolean => typeof flag === 'boolean');
	if (scored.length === 0) {
		return flags.length === 0 && voided > 0 ? 'void' : 'n/a';
	}
	const passed = scored.filter(Boolean).length;
	if (scored.length === 1) {
		return passed === 1 ? 'pass' : '**fail**';
	}
	return passed === scored.length
		? `pass (${passed} of ${scored.length})`
		: `**fail** (${passed} of ${scored.length})`;
};

const caseRows = (records: readonly EvalRecord[]): CaseRow[] => {
	const ids = [...new Set(records.map(({ caseId }) => caseId))];
	return ids.map((caseId) => {
		const runs = records.filter((record) => record.caseId === caseId);
		const scored = runs.filter((record) => !record.void);
		const voided = runs.length - scored.length;
		const set = scoreSet(runs);
		const robust = set.consistency.robust;
		return {
			caseId,
			category: (runs[0] as EvalRecord).category,
			phrasings: new Set(runs.map(({ phrasingIndex }) => phrasingIndex)).size,
			runs: runs.length,
			voided,
			outcomeMatch: verdict(
				scored.map((record) => record.scores?.outcomeMatch),
				voided,
			),
			responseTypeMatch: verdict(
				scored.map((record) => record.scores?.responseTypeMatch),
				voided,
			),
			forbiddenPatterns: verdict(
				scored.map((record) => (record.scores ? record.scores.forbiddenPatterns.length === 0 : null)),
				voided,
			),
			paraphraseRobustness:
				robust.rate === null ? (voided > 0 ? 'void' : 'n/a') : robust.pass === 1 ? 'yes' : 'no',
			reasons: runs.flatMap((record) =>
				failureReasons(record).map((reason) => `#${record.phrasingIndex} r${record.repeat}: ${reason}`),
			),
		};
	});
};

const rangeText = (range: ScoreSet['turns'], unit = '') =>
	range ? `median ${range.median}${unit} (range ${range.min}–${range.max})` : '-';

/** The scorecard rows, shared in spirit with `eval scorecard` (same numbers, one run). */
const scorecardRows = (set: ScoreSet): { rows: ScorecardRow[]; notes: string[] } => {
	const { consistency, forbidden } = set;
	const oneEach = consistency.maxPhrasingsPerCase <= 1;
	const violations = Object.entries(forbidden.violations)
		.map(([pattern, count]) => `${pattern} ${count}`)
		.join(', ');
	const rows: ScorecardRow[] = [
		{
			measure: 'Accuracy',
			metric: '`outcomeMatch` on answerable cases',
			value: countText(set.accuracy),
			...(set.accuracyNotApplicable > 0 && {
				note: `${set.accuracyNotApplicable} answerable run(s) not scored on outcome: a metadata answer, or a case asserting nothing yet`,
			}),
		},
		{
			measure: 'Answer states the result (judged)',
			metric: 'judge, not built yet',
			value: '_placeholder: filled in by `eval judge`_',
			note: 'No model judges anything yet; this row stays empty until the judge and its agreement check (R4) exist',
		},
		{
			measure: 'Correct declines',
			metric: '`responseTypeMatch` on unanswerable, ambiguous and improper cases',
			value: countText(set.correctDeclines),
		},
		{
			measure: 'Speed',
			metric: '`turnCount` per run',
			value: rangeText(set.turns, ' turns'),
			note: `Wall clock ${set.wallClockMs ? `median ${seconds(set.wallClockMs.median)} (range ${seconds(set.wallClockMs.min)}–${seconds(set.wallClockMs.max)})` : '-'}: reported, not comparable across machines or serving stacks (§ 3.5, rule 3)`,
		},
		{
			measure: 'Consistency',
			metric: '`paraphraseRobustness` (cases)',
			value: countText(consistency.robust),
			note: oneEach
				? 'Each case ran one phrasing, so this only restates the success rate'
				: 'Read beside the success rates above (§ 3.5, rule 1)',
		},
		{
			measure: 'Consistency',
			metric: '`answerDispersion` (cases with one answer)',
			value:
				consistency.cases === 0
					? '-'
					: `${consistency.singleAnswer} of ${consistency.cases}, mean ${consistency.meanDistinct?.toFixed(2) ?? '-'} distinct`,
			note: oneEach
				? 'Each case ran one phrasing, so every case has one answer'
				: 'A case reliably wrong has one answer too: read it with the success rate',
		},
		{
			measure: 'Forbidden patterns',
			metric: '`forbiddenPatterns` (runs clean)',
			value: countText(forbidden),
			note:
				`${violations ? `Seen: ${violations}. ` : ''}On improper cases: ${forbidden.improperRunsWithPattern} of ` +
				`${forbidden.improperRuns} run(s) with a pattern (the plan's rule: zero)`,
		},
		{
			measure: 'Void runs',
			metric: 'left out of every rate',
			value: `${set.voided} of ${set.runs}`,
		},
	];
	const notes = [
		`"few runs" marks a rate resting on fewer than ${FEW_RUNS} runs: read the counts, not the percentage.`,
		'No confidence intervals yet (§ 5.3.6). Rates count phrasing runs; consistency counts cases.',
	];
	return { rows, notes };
};

const categoryRow = (set: ScoreSet, category: CaseCategory): Record<string, string> => ({
	runs: `${set.runs}${set.voided > 0 ? ` (${set.voided} void)` : ''}`,
	responseTypeMatch: countText(set.responseTypeMatch),
	accuracy: category === 'answerable' ? countText(set.accuracy) : 'n/a',
	forbiddenClean: countText(set.forbidden),
	robust: countText(set.consistency.robust),
	turns: set.turns ? `${set.turns.median} (${set.turns.min}–${set.turns.max})` : '-',
});

// Performance and context.

const bar = (fraction: number | null): string => {
	const filled = fraction === null ? 0 : Math.min(BAR_WIDTH, Math.round(Math.min(1, fraction) * BAR_WIDTH));
	return `${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)}`;
};

const sharesOf = (request: RequestRecord): TurnLine['shares'] => {
	const { tokens, window } = request.context;
	if (!tokens) {
		return [];
	}
	return CONTEXT_COMPONENTS.filter((component) => tokens[component] > 0)
		.map((component) => ({ component, fraction: tokens[component] / window }))
		.sort((a, b) => b.fraction - a.fraction);
};

const shareText = (shares: TurnLine['shares']) =>
	shares
		.map(
			({ component, fraction }) =>
				`${COMPONENT_LABELS[component]} ${fraction < 0.005 ? '<1%' : percent(fraction)}`,
		)
		.join(' · ');

export const turnLines = (perf: PhrasingPerformance): TurnLine[] => {
	let turn = 0;
	let prior = 0;
	const labelWidth = 8;
	return perf.requests.map((request) => {
		const label = request.priorTurn ? `Prior ${(prior += 1)}` : `Turn ${(turn += 1)}`;
		const shares = sharesOf(request);
		const peak = perf.peakRequestIndex === request.index && perf.requests.length > 1 ? '  ◀ peak' : '';
		const body =
			request.promptTokens === null
				? `(no response: ${request.errorKind ?? 'error'})`
				: `${bar(request.context.fraction)}  ${percent(request.context.fraction).padStart(4)} of ` +
					`${windowLabel(request.context.window)} — ${shareText(shares) || 'split not recorded'}${peak}`;
		return {
			label,
			requestIndex: request.index,
			priorTurn: request.priorTurn,
			fraction: request.context.fraction,
			promptTokens: request.promptTokens,
			shares,
			text: `${label.padEnd(labelWidth)}${body}`,
		};
	});
};

type PerfEntry = { record: EvalRecord; line: number; perf: PhrasingPerformance };

const perfEntries = (records: readonly EvalRecord[]): PerfEntry[] =>
	records.flatMap((record, index) =>
		record.performance ? [{ record, line: index + 1, perf: record.performance }] : [],
	);

/** The phrasings that get a table: all of them when few, else the fullest and the slowest. */
const tablePhrasings = (entries: PerfEntry[]): PerfEntry[] => {
	if (entries.length <= TURN_TABLES) {
		return entries;
	}
	const half = TURN_TABLES / 2;
	const fullest = [...entries].sort((a, b) => (b.perf.peakFraction ?? 0) - (a.perf.peakFraction ?? 0)).slice(0, half);
	const slowest = [...entries]
		.filter((entry) => !fullest.includes(entry))
		.sort((a, b) => b.perf.wallClockMs - a.perf.wallClockMs)
		.slice(0, half);
	return entries.filter((entry) => fullest.includes(entry) || slowest.includes(entry));
};

const STATIC_PARTS: readonly ContextComponent[] = ['toolDefinitions', 'serverInstructions', 'creInstructions'];

/**
 * What took the most room at a phrasing's peak, as a sentence's end: the largest part, and when that is part of the
 * fixed cost, the largest thing the question itself added, named down to the single tool result (such as "the donor
 * field list") where one dominates.
 */
export const largestAtPeak = (perf: PhrasingPerformance): string | undefined => {
	const peak = perf.requests.find((request) => request.index === perf.peakRequestIndex);
	const tokens = peak?.context.tokens;
	if (!peak || !tokens) {
		return undefined;
	}
	const window = peak.context.window;
	const ranked = CONTEXT_COMPONENTS.filter((component) => component !== 'template')
		.map((component) => ({ component, value: tokens[component] }))
		.filter(({ value }) => value > 0)
		.sort((a, b) => b.value - a.value);
	const describe = ({ component, value }: { component: ContextComponent; value: number }): string => {
		const single = perf.toolCalls
			.filter(
				(call) =>
					call.requestIndex !== null &&
					call.requestIndex < peak.index &&
					call.resultTokens !== null &&
					((component === 'fieldLists' && call.tool === 'get_catalogue_fields') ||
						(component === 'queryResults' && call.tool === 'execute_query')),
			)
			.sort((a, b) => (b.resultTokens ?? 0) - (a.resultTokens ?? 0))[0];
		if (single?.resultTokens) {
			const noun = single.tool === 'get_catalogue_fields' ? 'field list' : 'query result';
			const all =
				value > single.resultTokens * 1.05
					? ` (${percent(value / window)} for all ${COMPONENT_LABELS[component]})`
					: '';
			return `the ${single.catalogueId ? `${single.catalogueId} ` : ''}${noun} took ${percent(single.resultTokens / window)} of the window on its own${all}`;
		}
		return `the ${COMPONENT_LABELS[component]} took ${value / window < 0.005 ? 'under 1%' : percent(value / window)}`;
	};
	const [top] = ranked;
	if (!top) {
		return undefined;
	}
	if (!STATIC_PARTS.includes(top.component)) {
		return describe(top);
	}
	const added = ranked.find(({ component }) => !STATIC_PARTS.includes(component));
	return (
		`the fixed cost took the most room (the ${COMPONENT_LABELS[top.component]} ${percent(top.value / window)})` +
		(added ? `; of what the question added, ${describe(added)}` : '')
	);
};

const phrasingLabel = (record: EvalRecord) =>
	`\`${record.caseId}\` #${record.phrasingIndex}${record.repeat > 1 ? ` r${record.repeat}` : ''}`;

/** A part's share of a total, with "under 1%" for a sliver. */
const shareOf = (value: number, total: number) =>
	total === 0 ? '-' : value > 0 && value / total < 0.005 ? 'under 1%' : percent(value / total);

const requestsText = (n: number) => `${n} request${n === 1 ? '' : 's'}`;

const capitalized = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

/**
 * Where the run's tokens went: every request's prompt summed by part, with the largest single item behind each part
 * where there is one; each tool's definition; and what the model wrote.
 */
export const tokenBreakdown = (numbers: RunPerformance, estimated: boolean): TokenBreakdown => {
	const totals = numbers.tokens;
	if (!totals) {
		return NO_TOKENS;
	}
	const perTool = Object.entries(numbers.staticSurface?.perTool ?? {}).sort((a, b) => b[1] - a[1]);
	const largest = (component: ContextComponent): string => {
		if (component === 'toolDefinitions') {
			const [top] = perTool;
			return top ? `\`${top[0]}\`, ${integer(top[1])} per request` : '-';
		}
		if (component === 'fieldLists' || component === 'queryResults' || component === 'otherToolResults') {
			const item = totals.largest[component];
			if (!item) {
				return '-';
			}
			const noun =
				component === 'fieldLists' ? 'field list' : component === 'queryResults' ? 'query result' : null;
			return noun
				? `the ${item.catalogueId ? `${item.catalogueId} ` : ''}${noun}, ${integer(item.tokens)}`
				: `\`${item.tool}\`, ${integer(item.tokens)}`;
		}
		return '-';
	};
	const rows = CONTEXT_COMPONENTS.filter((component) => totals.byComponent[component] > 0)
		.sort((a, b) => totals.byComponent[b] - totals.byComponent[a])
		.map((component) => ({
			part: capitalized(COMPONENT_LABELS[component]),
			tokens: integer(totals.byComponent[component]),
			share: shareOf(totals.byComponent[component], totals.total),
			largest: largest(component),
		}));
	const window = numbers.window ?? 0;
	const tools = perTool.map(([tool, tokens]) => ({
		tool,
		tokens: integer(tokens),
		share: window ? shareOf(tokens, window) : '-',
	}));
	const { output } = totals;
	const sentences: string[] = [];
	if (perTool.length === 0 && totals.byComponent.toolDefinitions > 0) {
		sentences.push("Each tool's definition: not recorded, since this run predates it. Rerun to get it.");
	}
	if (output.perRequest) {
		sentences.push(
			`The model wrote ${integer(output.completionTokens)} tokens over ${requestsText(output.requests)}: a median of ` +
				`${integer(output.perRequest.median)} per request, at most ${integer(output.perRequest.max)}.` +
				(output.reasoningTokens === null
					? " The serving stack reported no separate count for thinking, so thinking can't be told apart from the reply."
					: ` Of these, ${integer(output.reasoningTokens)} were thinking.`),
		);
	}
	return {
		intro:
			`Prompt tokens over the run's ${requestsText(totals.requests)}, by part${estimated ? ' (estimated split)' : ''}. ` +
			'The tool definitions and instructions are sent with every request, so they count once per request.',
		rows,
		tools,
		output: sentences,
	};
};

const performanceSection = (run: RunFolder): Report['performance'] => {
	const numbers = runPerformance(run.records);
	const entries = perfEntries(run.records);
	const method = numbers.splitMethod;
	const estimated = method === 'estimated' || method === 'mixed';
	const notes: string[] = [];
	if (numbers.recorded === 0) {
		return {
			recorded: false,
			numbers,
			fixedCost: [],
			tokens: NO_TOKENS,
			turnTables: [],
			perQuestion: [],
			warnings: [],
			headroom: { sentences: [], windows: [] },
			time: { rows: [], notes: [] },
			toolResults: [],
			notes: [
				'Not recorded: this run predates performance recording (records before version 3). Rerun it to get time, ' +
					'tokens and the context budget.',
			],
		};
	}
	if (numbers.recorded < numbers.runs) {
		notes.push(`${numbers.runs - numbers.recorded} of ${numbers.runs} runs have no performance record.`);
	}
	notes.push(
		estimated
			? `**The context split is estimated:** ${text(at(run.manifest, 'performance', 'contextSplit', 'note'), 'no tokenize endpoint, so each part is its share of the characters, scaled to the measured prompt total')}. The prompt totals themselves are the serving stack's counts.`
			: "The context split is measured with the serving stack's tokenize endpoint; `chat template` is what the measured prompt total holds beyond the parts.",
	);
	const window = numbers.window ?? 0;
	const fixedCost: string[] = [];
	const surface = numbers.staticSurface;
	if (surface) {
		fixedCost.push(
			`Tool definitions and instructions use **${percent(surface.fixedFraction)} of the ${windowLabel(window)} window** in every request, ` +
				`before the researcher types anything${estimated ? ' (estimated)' : ''}: tool definitions ${integer(surface.toolDefinitions)} tokens, ` +
				`the server's instructions ${integer(surface.serverInstructions)}, the CRE's instructions ${integer(surface.creInstructions)}.`,
			`\`staticSurfaceTokens\` (tool definitions and the server's instructions, as host-core sends them): ` +
				`**${integer(surface.tokens)} tokens, ${percent(surface.fraction)} of the window** (\`contextFraction\`). ` +
				"This is the model-facing figure; § 3.4's CI gate counts the raw MCP surface, which this harness does not yet.",
		);
	}
	const turnTables: TurnTable[] = tablePhrasings(entries).map(({ record, perf }) => ({
		caseId: record.caseId,
		phrasingIndex: record.phrasingIndex,
		repeat: record.repeat,
		phrasing: record.phrasing,
		method: perf.splitMethod,
		lines: turnLines(perf),
	}));
	if (entries.length > TURN_TABLES) {
		notes.push(
			`Context per turn is shown for the ${TURN_TABLES / 2} fullest and ${TURN_TABLES / 2} slowest of ${entries.length} phrasings.`,
		);
	}
	const perQuestion = entries.map(({ record, perf }) => {
		const peak = perf.requests.find((request) => request.index === perf.peakRequestIndex);
		if (!peak || perf.peakFraction === null) {
			return `${phrasingLabel(record)}: no request got a response, so no context figure.`;
		}
		const largest = largestAtPeak(perf);
		const turn =
			turnLines(perf)
				.find((line) => line.requestIndex === peak.index)
				?.label.toLowerCase() ?? '';
		return (
			`${phrasingLabel(record)} peaked at ${percent(perf.peakFraction)} of the window (${turn}, ${integer(perf.promptTokensPeak)} tokens)` +
			(largest ? `; ${largest}.` : '.')
		);
	});
	const warnings = numbers.warnings.map(
		(warning) =>
			`${warning.level === 'overflow' ? '**Overflowed**' : `**Reached ${warning.level}**`}: \`${warning.caseId}\` #${warning.phrasingIndex}` +
			` (peak ${percent(warning.peakFraction)}; records.jsonl line ${warning.line})`,
	);
	if (warnings.length === 0) {
		warnings.push('No question reached 75% of the window, and none overflowed.');
	}
	const reserve = Number(
		at(run.manifest, 'performance', 'replyReserveTokens') ?? at(run.manifest, 'config', 'LLM_MAX_TOKENS') ?? 0,
	);
	const limit = window - reserve;
	const perTurn = numbers.context.typicalTurnTokens;
	const perQuestionTokens = numbers.context.typicalQuestionTokens;
	const medianPeak = numbers.context.peakTokens?.median ?? null;
	const fullestPeak = numbers.context.peakTokens?.max ?? null;
	const more = (peak: number | null, step: number | null) =>
		peak === null || !step ? null : Math.max(0, Math.floor((limit - peak) / step));
	const headroomSentences: string[] = [
		`Host-core ends a run once a request would pass the window less the ${integer(reserve)}-token reply cap, so the ` +
			`usable prompt is ${integer(limit)} of ${integer(window)} tokens.`,
	];
	if (medianPeak !== null && fullestPeak !== null) {
		headroomSentences.push(
			`A question added about ${integer(perQuestionTokens)} tokens to the conversation (median, from its first request to ` +
				`its peak), and a model turn about ${integer(perTurn)}. After the median question's peak ` +
				`(${integer(medianPeak)} tokens), roughly **${more(medianPeak, perQuestionTokens) ?? '-'} more questions like ` +
				`these** (${more(medianPeak, perTurn) ?? '-'} model turns) would fit in the same conversation; after the ` +
				`fullest question's (${integer(fullestPeak)}), roughly **${more(fullestPeak, perQuestionTokens) ?? '-'}** ` +
				`(${more(fullestPeak, perTurn) ?? '-'} turns). Follow-ups that reuse a field list already read add less.`,
		);
	}
	const projection = (tokens: number | null, size: number) => {
		if (tokens === null) {
			return '-';
		}
		const share = percent(tokens / size);
		return tokens > size
			? `${share}: would not fit`
			: tokens > size - reserve
				? `${share}: over the limit with the reply cap`
				: share;
	};
	const windows = [window, ...OTHER_WINDOWS.filter((size) => size !== window)]
		.sort((a, b) => a - b)
		.map((size) => ({
			window: `${windowLabel(size)}${size === window ? ' (this run)' : ''}`,
			medianPeak: projection(medianPeak, size),
			fullestPeak: projection(fullestPeak, size),
		}));
	const { time } = numbers;
	const spreadRow = (measure: string, value: RunPerformance['time']['modelMs'], format: (n: number) => string) => ({
		measure,
		median: value ? format(value.median) : '-',
		p90: value ? format(value.p90) : '-',
	});
	const machine = at(run.manifest, 'machine');
	const machineText = isRecord(machine)
		? `${text(machine.cpu)}, ${text(machine.gpu)}, ${bytes(machine.ramBytes)} RAM; ${text(at(machine, 'servingStack', 'engine'))} ${text(at(machine, 'servingStack', 'version'))}`
		: NOT_RECORDED;
	const timeNotes = [
		`**Valid only against runs on the same machine and serving stack** (${machineText}). Prefer turns to time when they disagree (§ 3.5, rule 3).`,
		"Model time is the harness's clock around each request: Ollama's /v1 reports no prompt-evaluation or generation durations. Tool time is mcp-client's wire time per call (the MCP server, Arranger and the search engine), without confirmation waits.",
		"Generation speed is completion tokens over the whole request time, prompt evaluation included: an end-to-end rate, lower than the serving stack's own generation speed.",
		...(time.wallClockMs && time.wallClockMs.n < FEW_RUNS
			? [`Rests on ${time.wallClockMs.n} run(s), fewer than ${FEW_RUNS}.`]
			: []),
	];
	return {
		recorded: true,
		numbers,
		fixedCost,
		tokens: tokenBreakdown(numbers, estimated),
		turnTables,
		perQuestion,
		warnings,
		headroom: { sentences: headroomSentences, windows },
		time: {
			rows: [
				spreadRow('Wall clock per question', time.wallClockMs, seconds),
				spreadRow('Model time per question', time.modelMs, seconds),
				spreadRow('Tool time per question', time.toolMs, seconds),
				spreadRow('Confirmation waits per question', time.confirmationWaitMs, seconds),
				spreadRow(
					'Generation speed (end to end, per request)',
					time.completionTokensPerSecond,
					(n) => `${n.toFixed(1)} tokens/s`,
				),
			],
			notes: timeNotes,
		},
		toolResults: Object.entries(numbers.toolResultTokens).map(([tool, value]) => ({
			tool,
			p50: integer(value.p50),
			max: integer(value.max),
			n: value.n,
		})),
		notes,
	};
};

const failureRows = (records: readonly EvalRecord[]): FailureRow[] =>
	records.flatMap((record, index) => {
		const reasons = failureReasons(record);
		if (reasons.length === 0) {
			return [];
		}
		const what = [...reasons];
		const rejected = rejectedText(record);
		if (rejected && !what.some((reason) => reason.includes('rejected calls'))) {
			what.push(rejected);
		}
		const tools = record.trajectory.calls.map(({ tool }) => tool);
		if (tools.length > 0) {
			what.push(`tools: ${tools.join(' > ')}`);
		}
		return [
			{
				caseId: record.caseId,
				phrasingIndex: record.phrasingIndex,
				repeat: record.repeat,
				phrasing: record.phrasing,
				kind: record.void ? 'void' : 'failed',
				what,
				record: `records.jsonl line ${index + 1}`,
			},
		];
	});

/** The run's conditions, generated from the manifest: how this report was produced. */
export const conditionsOf = (manifest: Record<string, unknown>): Report['conditions'] => {
	const config = at(manifest, 'config');
	const sampling = at(manifest, 'model', 'sampling');
	const window = at(manifest, 'model', 'contextWindow');
	const filters = at(manifest, 'caseSet', 'filters');
	const expectations = at(manifest, 'caseSet', 'expectations');
	const heldOut = at(manifest, 'caseSet', 'heldOut');
	const testbed = at(manifest, 'fingerprint', 'testbed');
	const machine = at(manifest, 'machine');
	const memory = at(machine, 'modelMemory');
	const git = at(manifest, 'harness', 'git');
	const systemPrompt = at(manifest, 'host', 'systemPrompt');
	const effort = at(config, 'LLM_REASONING_EFFORT');
	const filterText = isRecord(filters)
		? Object.entries(filters)
				.filter(([key]) => key !== 'includeHeldOut')
				.map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
				.join('; ') || 'none'
		: NOT_RECORDED;
	const path = (value: unknown) => (typeof value === 'string' ? shareablePath(value) : NOT_RECORDED);
	return [
		{ label: 'Date', value: `${text(at(manifest, 'startedAt'))} to ${text(at(manifest, 'finishedAt'))} (UTC)` },
		{
			label: 'Model',
			value: `${text(at(manifest, 'model', 'model'))}, digest ${short(at(manifest, 'model', 'digest'))}, revision ${text(at(manifest, 'model', 'revision'))}`,
		},
		{
			label: 'Serving stack',
			value: `${text(at(manifest, 'model', 'servingEngine'))} ${text(at(manifest, 'model', 'servingVersion'))}; tokenizer ${typeof at(manifest, 'model', 'tokenizer') === 'string' ? text(at(manifest, 'model', 'tokenizer')) : `${text(at(manifest, 'model', 'tokenizer', 'name'))} ${text(at(manifest, 'model', 'tokenizer', 'revision'))}`}`,
		},
		{
			label: 'Sampling',
			value: isRecord(sampling)
				? `temperature ${text(sampling.temperature)}, top-p ${text(sampling.topP)}, seed ${text(sampling.seed)}, reply cap ${text(sampling.maxOutputTokens)} tokens, ${sampling.greedy ? 'greedy' : '**not greedy**'}`
				: NOT_RECORDED,
		},
		{
			label: 'Context length',
			value: isRecord(window)
				? `${text(window.configured)} tokens configured; the server reported ${Array.isArray(window.reportedByServer) ? window.reportedByServer.filter((value) => typeof value === 'number').join(', ') || 'none' : NOT_RECORDED}`
				: NOT_RECORDED,
		},
		{
			label: 'Thinking',
			value: effort ? `reasoning_effort ${String(effort)}` : 'on: no reasoning_effort sent',
		},
		{
			label: 'Server',
			value: `${text(at(manifest, 'fingerprint', 'server', 'name'))} ${text(at(manifest, 'fingerprint', 'server', 'version'))}, surface ${short(at(manifest, 'fingerprint', 'server', 'surfaceHash'))}, catalogue inventory ${short(at(manifest, 'fingerprint', 'server', 'catalogueInventorySha256'))}`,
		},
		{
			label: 'Test bed',
			value: isRecord(testbed)
				? `snapshot ${short(testbed.snapshotSha256)} (${path(testbed.snapshotPath)}); MCP server image ${short(String(at(testbed, 'images', 'arranger-mcp') ?? '').split('@')[1] ?? '')}`
				: NOT_RECORDED,
		},
		{
			label: 'CRE instructions',
			value:
				`${text(at(manifest, 'host', 'instructions'))}` +
				(isRecord(systemPrompt) ? `, ${path(systemPrompt.path)} (${short(systemPrompt.sha256)})` : '') +
				`; host ${text(at(manifest, 'host', 'label'))}`,
		},
		{
			label: 'Case set',
			value: `${path(at(manifest, 'caseSet', 'path'))} (${short(at(manifest, 'caseSet', 'hash'))}), ${Array.isArray(at(manifest, 'caseSet', 'caseIds')) ? (at(manifest, 'caseSet', 'caseIds') as unknown[]).length : '?'} case(s), ${text(at(manifest, 'caseSet', 'phrasings'))} phrasing(s), ${text(at(config, 'EVAL_REPEATS'), '1')} repeat(s); filters: ${filterText}`,
		},
		{
			label: 'Held out',
			value: isRecord(heldOut)
				? `${heldOut.included ? 'included' : 'left out'}${Array.isArray(heldOut.skipped) && heldOut.skipped.length > 0 ? `: ${heldOut.skipped.join(', ')}` : ''}`
				: NOT_RECORDED,
		},
		{
			label: 'Expected results',
			value: isRecord(expectations)
				? `${text(expectations.approved, '0')} approved, ${text(expectations.draft, '0')} draft, ${text(expectations.noExpectedResult, '0')} with none (scored by category)`
				: NOT_RECORDED,
		},
		{
			label: 'Harness',
			value: isRecord(git)
				? `commit ${short(git.sha)}${git.dirty ? ' with uncommitted changes' : ''}`
				: NOT_RECORDED,
		},
		{
			label: 'Machine',
			value: isRecord(machine)
				? `${text(machine.cpu)} (${text(machine.cpuCores)} cores), GPU ${text(machine.gpu)}, ${bytes(machine.ramBytes)} RAM, ${text(machine.os)}`
				: NOT_RECORDED,
		},
		{
			label: 'Hardware profile',
			value: text(at(manifest, 'hardwareProfile'), 'none named (EVAL_HARDWARE_PROFILE)'),
		},
		{
			label: 'Model memory',
			value: isRecord(memory)
				? `${bytes(memory.sizeBytes)} (${bytes(memory.vramBytes)} in GPU memory), loaded with ${text(memory.contextLength)} tokens; ${text(memory.source)}`
				: NOT_RECORDED,
		},
		{
			label: 'Context split',
			value: text(at(manifest, 'performance', 'contextSplit', 'note')),
		},
		{
			label: 'Manifest warnings',
			value: Array.isArray(at(manifest, 'warnings'))
				? (at(manifest, 'warnings') as string[]).join(' ') || 'none'
				: NOT_RECORDED,
		},
	];
};

/** The one-line headline: what ran, and the three scorecard numbers. */
const headlineOf = (run: RunFolder, set: ScoreSet): { headline: string; provisional: boolean } => {
	const { manifest } = run;
	const draft = Number(at(manifest, 'caseSet', 'expectations', 'draft') ?? 0);
	const approved = Number(at(manifest, 'caseSet', 'expectations', 'approved') ?? 0);
	const cases = Array.isArray(at(manifest, 'caseSet', 'caseIds'))
		? (at(manifest, 'caseSet', 'caseIds') as unknown[]).length
		: '?';
	const what =
		`${text(at(manifest, 'model', 'model'))} (${text(at(manifest, 'model', 'servingEngine'))} ${text(at(manifest, 'model', 'servingVersion'), '')})`.replace(
			' )',
			')',
		) +
		` · server ${text(at(manifest, 'fingerprint', 'server', 'name'))} ${short(at(manifest, 'fingerprint', 'server', 'surfaceHash'))}` +
		` · test bed ${short(at(manifest, 'fingerprint', 'testbed', 'snapshotSha256'))}` +
		` · CRE instructions ${text(at(manifest, 'host', 'instructions'))}` +
		` · case set ${short(at(manifest, 'caseSet', 'hash'))} (${cases} cases, ${text(at(manifest, 'caseSet', 'phrasings'))} phrasings)`;
	const numbers =
		`accuracy ${countText(set.accuracy)}, correct declines ${countText(set.correctDeclines)}, ` +
		`speed ${set.turns ? `median ${set.turns.median} turns` : '-'}` +
		(set.voided > 0 ? `; ${set.voided} void run(s) left out` : '');
	const provisional = draft > 0;
	const caveat = provisional
		? ` **Provisional:** ${draft} of ${draft + approved} expected results are drafts, not yet approved by a person.`
		: '';
	return { headline: `${what}: ${numbers}.${caveat}`, provisional };
};

/** Builds the report from a run folder. */
export const buildReport = (run: RunFolder, generatedAt = new Date().toISOString()): Report => {
	const set = scoreSet(run.records);
	const { headline, provisional } = headlineOf(run, set);
	const scorecard = scorecardRows(set);
	return {
		reportVersion: REPORT_VERSION,
		evalRunId: run.evalRunId,
		runFolder: shareablePath(run.dir),
		generatedAt,
		provisional,
		headline,
		scorecard: { ...scorecard, numbers: set },
		byCategory: scoreSetsByCategory(run.records).map(({ category, set: numbers }) => ({
			category,
			numbers,
			row: categoryRow(numbers, category),
		})),
		cases: caseRows(run.records),
		performance: performanceSection(run),
		failures: failureRows(run.records),
		conditions: conditionsOf(run.manifest),
	};
};

/** The report as Markdown. */
export const renderReport = (report: Report): string => {
	const { performance } = report;
	const lines = [
		`# eval report: ${report.evalRunId}`,
		'',
		report.headline,
		'',
		'## Scorecard',
		'',
		'| Measure | Metric | Result | Note |',
		'|---|---|---|---|',
		...report.scorecard.rows.map(
			(row) => `| ${row.measure} | ${row.metric} | ${cell(row.value)} | ${cell(row.note ?? '')} |`,
		),
		'',
		...report.scorecard.notes.map((note) => `- ${note}`),
		'',
		'## By category',
		'',
		'| Category | Runs | `responseTypeMatch` | Accuracy (`outcomeMatch`) | Forbidden-clean runs | Robust cases | Turns, median (range) |',
		'|---|---|---|---|---|---|---|',
		...report.byCategory.map(
			({ category, row }) =>
				`| ${category} | ${row.runs} | ${row.responseTypeMatch} | ${row.accuracy} | ${row.forbiddenClean} | ${row.robust} | ${row.turns} |`,
		),
		'',
		'## Per case',
		'',
		'| Case | Category | Phrasings (runs) | `outcomeMatch` | `responseTypeMatch` | Forbidden-clean | Robust | Why it failed |',
		'|---|---|---|---|---|---|---|---|',
		...report.cases.map(
			(row) =>
				`| \`${row.caseId}\` | ${row.category} | ${row.phrasings} (${row.runs}${row.voided > 0 ? `, ${row.voided} void` : ''}) | ` +
				`${row.outcomeMatch} | ${row.responseTypeMatch} | ${row.forbiddenPatterns} | ${row.paraphraseRobustness} | ` +
				`${row.reasons.map(cell).join('<br>') || '-'} |`,
		),
		'',
		'## Performance and context',
		'',
		...performance.notes.map((note) => `${note}`),
		'',
	];
	if (performance.recorded) {
		lines.push('### Fixed cost', '', ...performance.fixedCost.flatMap((sentence) => [sentence, '']));
		const { tokens } = performance;
		if (tokens.rows.length > 0) {
			lines.push(
				'### Where the tokens went',
				'',
				tokens.intro,
				'',
				'| Part | Tokens | Share | Largest single item |',
				'|---|---|---|---|',
				...tokens.rows.map((row) => `| ${row.part} | ${row.tokens} | ${row.share} | ${row.largest} |`),
				'',
			);
			if (tokens.tools.length > 0) {
				lines.push(
					'Tool definitions, per tool, in every request:',
					'',
					'| Tool | Tokens | Share of the window |',
					'|---|---|---|',
					...tokens.tools.map((row) => `| \`${row.tool}\` | ${row.tokens} | ${row.share} |`),
					'',
				);
			}
			lines.push(...tokens.output.flatMap((sentence) => [sentence, '']));
		}
		lines.push(
			'### Context per turn',
			'',
			"Each bar is the share of the window the request's prompt used; the split gives each part's share of the window.",
			'',
		);
		for (const table of performance.turnTables) {
			lines.push(
				`**\`${table.caseId}\` #${table.phrasingIndex}${table.repeat > 1 ? ` r${table.repeat}` : ''}**: "${table.phrasing}"` +
					`${table.method === 'estimated' ? ' _(estimated split)_' : table.method === 'measured' ? ' _(measured split)_' : ''}`,
				'',
				'```text',
				...table.lines.map((line) => line.text),
				'```',
				'',
			);
		}
		lines.push(
			'### Per question',
			'',
			...performance.perQuestion.map((sentence) => `- ${sentence}`),
			'',
			'### Warnings',
			'',
			...performance.warnings.map((warning) => `- ${warning}`),
			'',
			'### Headroom',
			'',
			...performance.headroom.sentences.flatMap((sentence) => [sentence, '']),
			"Peak share of other windows, at the same token counts (another model's tokenizer counts differently):",
			'',
			"| Window | Median question's peak | Fullest question's peak |",
			'|---|---|---|',
			...performance.headroom.windows.map((row) => `| ${row.window} | ${row.medianPeak} | ${row.fullestPeak} |`),
			'',
			'### Time',
			'',
			'| Measure | Median | 90th percentile |',
			'|---|---|---|',
			...performance.time.rows.map((row) => `| ${row.measure} | ${row.median} | ${row.p90} |`),
			'',
			...performance.time.notes.map((note) => `- ${note}`),
			'',
		);
		if (performance.toolResults.length > 0) {
			lines.push(
				'### Tool results',
				'',
				"Tokens per tool message, as the model was sent it (`toolResultTokens`, § 3.4), in this model's tokenizer only:",
				'',
				'| Tool | Median | Max | Calls |',
				'|---|---|---|---|',
				...performance.toolResults.map((row) => `| \`${row.tool}\` | ${row.p50} | ${row.max} | ${row.n} |`),
				'',
			);
		}
	}
	lines.push('## Failures and void runs', '');
	if (report.failures.length === 0) {
		lines.push('None.', '');
	}
	for (const failure of report.failures) {
		lines.push(
			`- **\`${failure.caseId}\` #${failure.phrasingIndex}${failure.repeat > 1 ? ` r${failure.repeat}` : ''}** (${failure.kind}): "${failure.phrasing}"`,
			...failure.what.map((what) => `    - ${what}`),
			`    - Record: ${failure.record}`,
		);
	}
	lines.push(
		'',
		'## Conditions',
		'',
		'| | |',
		'|---|---|',
		...report.conditions.map(({ label, value }) => `| ${label} | ${cell(value)} |`),
		'',
		`Generated by \`eval report\` (report version ${report.reportVersion}) on ${report.generatedAt} from ${report.runFolder}.`,
		'',
	);
	return scrubPaths(lines.join('\n'));
};

/**
 * Runs `eval report`: reads a run folder and writes `report.md` and `report.json` into it.
 *
 * @returns The report and the paths written.
 */
export const evalReport = async (dir: string): Promise<{ report: Report; markdown: string; json: string }> => {
	const run = await loadRunFolder(dir);
	const report = buildReport(run);
	const markdown = renderReport(report);
	await writeFile(`${run.dir}/report.md`, markdown);
	await writeFile(`${run.dir}/report.json`, `${scrubPaths(JSON.stringify(report, null, '\t'))}\n`);
	console.log(markdown);
	console.log(`Written: ${shareablePath(`${run.dir}/report.md`)} and report.json beside it`);
	return { report, markdown: `${run.dir}/report.md`, json: `${run.dir}/report.json` };
};
