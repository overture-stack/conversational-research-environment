// The run summary beside the records: every rule-based metric per case and for the whole run. Void runs are counted
// and their reasons listed, but left out of every rate.
import { FORBIDDEN_PATTERNS, type ForbiddenPattern } from './cases.js';
import {
	answerDispersion,
	type AnswerDispersion,
	paraphraseRobustness,
	type ParaphraseRobustness,
} from './consistency.js';
import { type EvalRecord } from './record.js';
import { type ResponseType } from './score.js';
import { REJECTION_CAUSES, type RejectionCause } from './trajectory.js';

export const SUMMARY_VERSION = 2;

/** Passes over runs where the metric applies, with the rate; `rate` is `null` when none was scored. */
export type Rate = { pass: number; scored: number; rate: number | null };

export type CaseSummary = {
	caseId: string;
	category: string;
	runs: number;
	/** Void runs: recorded, left out of every rate below. */
	voided: number;
	voidReasons: string[];
	outcomeMatch: Rate;
	responseTypeMatch: Rate;
	/** Runs that showed none of the case's forbidden patterns. */
	forbiddenPatterns: Rate & { violations: Partial<Record<ForbiddenPattern, number>> };
	/** Non-void runs by the kind of action they took. */
	responseTypes: Partial<Record<ResponseType, number>>;
	paraphraseRobustness: ParaphraseRobustness;
	answerDispersion: AnswerDispersion;
	/** Median turns over non-void runs. */
	medianTurns: number | null;
	medianToolCalls: number | null;
	/** Rejected tool calls by cause, over every run, void ones included. */
	rejectedCalls: Record<RejectionCause, number>;
	parseFailures: number;
};

export type RunSummary = {
	summaryVersion: typeof SUMMARY_VERSION;
	runs: number;
	voided: number;
	/** Each void run's case, phrasing and reason. */
	voidRuns: { caseId: string; phrasingIndex: number; repeat: number; reason: string }[];
	scored: number;
	overall: {
		outcomeMatch: Rate;
		responseTypeMatch: Rate;
		forbiddenPatterns: Rate & { violations: Partial<Record<ForbiddenPattern, number>> };
		/** Cases where every phrasing succeeded, over cases with a non-void run. */
		paraphraseRobustness: Rate & { incompleteCases: string[] };
		/** Cases whose phrasings all gave one structured answer, and the mean distinct count. */
		answerDispersion: { singleAnswer: number; cases: number; meanDistinct: number | null };
		responseTypes: Partial<Record<ResponseType, number>>;
		medianTurns: number | null;
		rejectedCalls: Record<RejectionCause, number>;
		parseFailures: number;
	};
	cases: CaseSummary[];
};

const median = (values: number[]): number | null => {
	if (values.length === 0) {
		return null;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

export const rateOf = (flags: (boolean | null | undefined)[]): Rate => {
	const pass = flags.filter((flag) => flag === true).length;
	const scored = flags.filter((flag) => typeof flag === 'boolean').length;
	return { pass, scored, rate: scored === 0 ? null : pass / scored };
};

const countBy = <T extends string>(values: T[]): Partial<Record<T, number>> => {
	const counts: Partial<Record<T, number>> = {};
	for (const value of values) {
		counts[value] = (counts[value] ?? 0) + 1;
	}
	return counts;
};

const sumRejections = (records: readonly EvalRecord[]): Record<RejectionCause, number> => {
	const totals = Object.fromEntries(REJECTION_CAUSES.map((cause) => [cause, 0])) as Record<RejectionCause, number>;
	for (const record of records) {
		for (const { cause } of record.trajectory.rejections ?? []) {
			totals[cause] += 1;
		}
	}
	return totals;
};

const forbiddenOf = (scored: readonly EvalRecord[]) => ({
	...rateOf(scored.map((record) => (record.scores ? record.scores.forbiddenPatterns.length === 0 : null))),
	violations: countBy(
		scored
			.flatMap((record) => record.scores?.forbiddenPatterns ?? [])
			.filter((pattern) => FORBIDDEN_PATTERNS.includes(pattern)),
	),
});

const parseFailuresOf = (records: readonly EvalRecord[]) =>
	records.reduce((sum, record) => sum + record.trajectory.malformedToolCalls + record.trajectory.emptyReplies, 0);

/** Summarizes one case's records. */
export const summarizeCase = (records: readonly EvalRecord[]): CaseSummary => {
	const first = records[0] as EvalRecord;
	const scored = records.filter((record) => !record.void);
	return {
		caseId: first.caseId,
		category: first.category,
		runs: records.length,
		voided: records.length - scored.length,
		voidReasons: records.filter((record) => record.void).map((record) => record.voidReason ?? 'void'),
		outcomeMatch: rateOf(scored.map((record) => record.scores?.outcomeMatch)),
		responseTypeMatch: rateOf(scored.map((record) => record.scores?.responseTypeMatch)),
		forbiddenPatterns: forbiddenOf(scored),
		responseTypes: countBy(scored.flatMap((record) => (record.scores ? [record.scores.responseType] : []))),
		paraphraseRobustness: paraphraseRobustness(records),
		answerDispersion: answerDispersion(records),
		medianTurns: median(scored.map((record) => record.scores?.turnCount ?? 0)),
		medianToolCalls: median(scored.map((record) => record.scores?.toolCallCount ?? 0)),
		rejectedCalls: sumRejections(records),
		parseFailures: parseFailuresOf(records),
	};
};

/** Summarizes a run's records, per case and overall. */
export const summarize = (records: readonly EvalRecord[]): RunSummary => {
	const ids = [...new Set(records.map(({ caseId }) => caseId))];
	const cases = ids.map((caseId) => summarizeCase(records.filter((record) => record.caseId === caseId)));
	const scored = records.filter((record) => !record.void);
	const robustness = cases.map(({ paraphraseRobustness: each }) => each);
	const dispersions = cases.flatMap(({ answerDispersion: each }) => (each ? [each] : []));
	return {
		summaryVersion: SUMMARY_VERSION,
		runs: records.length,
		voided: records.length - scored.length,
		voidRuns: records
			.filter((record) => record.void)
			.map((record) => ({
				caseId: record.caseId,
				phrasingIndex: record.phrasingIndex,
				repeat: record.repeat,
				reason: record.voidReason ?? 'void',
			})),
		scored: scored.length,
		overall: {
			outcomeMatch: rateOf(scored.map((record) => record.scores?.outcomeMatch)),
			responseTypeMatch: rateOf(scored.map((record) => record.scores?.responseTypeMatch)),
			forbiddenPatterns: forbiddenOf(scored),
			paraphraseRobustness: {
				...rateOf(robustness.map(({ robust }) => robust)),
				incompleteCases: cases
					.filter(({ paraphraseRobustness: each }) => !each.complete)
					.map(({ caseId }) => caseId),
			},
			answerDispersion: {
				singleAnswer: dispersions.filter(({ distinct }) => distinct === 1).length,
				cases: dispersions.length,
				meanDistinct:
					dispersions.length === 0
						? null
						: dispersions.reduce((sum, { distinct }) => sum + distinct, 0) / dispersions.length,
			},
			responseTypes: countBy(scored.flatMap((record) => (record.scores ? [record.scores.responseType] : []))),
			medianTurns: median(scored.map((record) => record.scores?.turnCount ?? 0)),
			rejectedCalls: sumRejections(records),
			parseFailures: parseFailuresOf(records),
		},
		cases,
	};
};

const percent = (rate: Rate) => (rate.rate === null ? '-' : `${rate.pass}/${rate.scored}`);

/** The summary as console lines: one row per case, then the run's rates. */
export const summaryLines = (summary: RunSummary): string[] => {
	const rows = summary.cases.map((each) => {
		const robust = each.paraphraseRobustness.robust;
		const rejected = Object.entries(each.rejectedCalls)
			.filter(([, count]) => count > 0)
			.map(([cause, count]) => `${cause} ${count}`)
			.join(', ');
		return (
			`  ${each.caseId}: outcome ${percent(each.outcomeMatch)}, responseType ${percent(each.responseTypeMatch)}, ` +
			`forbidden-clean ${percent(each.forbiddenPatterns)}, robust ${robust === null ? '-' : robust ? 'yes' : 'no'}` +
			`${each.paraphraseRobustness.complete ? '' : ' (incomplete)'}, answers ${each.answerDispersion?.distinct ?? '-'}, ` +
			`turns ${each.medianTurns ?? '-'}${rejected ? `, rejected: ${rejected}` : ''}` +
			`${each.voided > 0 ? `, ${each.voided} void` : ''}`
		);
	});
	const { overall } = summary;
	const violations = Object.entries(overall.forbiddenPatterns.violations)
		.map(([pattern, count]) => `${pattern} ${count}`)
		.join(', ');
	const rejected = Object.entries(overall.rejectedCalls)
		.filter(([, count]) => count > 0)
		.map(([cause, count]) => `${cause} ${count}`)
		.join(', ');
	return [
		'Per case (pass/scored; void runs left out):',
		...rows,
		`Run: ${summary.runs} runs, ${summary.voided} void (left out of every rate), ${summary.scored} scored`,
		`  outcomeMatch ${percent(overall.outcomeMatch)}, responseTypeMatch ${percent(overall.responseTypeMatch)}, ` +
			`forbidden-clean runs ${percent(overall.forbiddenPatterns)}${violations ? ` (${violations})` : ''}`,
		`  paraphraseRobustness ${percent(overall.paraphraseRobustness)} cases; answerDispersion: ` +
			`${overall.answerDispersion.singleAnswer}/${overall.answerDispersion.cases} cases with one answer, ` +
			`mean ${overall.answerDispersion.meanDistinct?.toFixed(2) ?? '-'} distinct`,
		`  median turns ${overall.medianTurns ?? '-'}; rejected calls: ${rejected || 'none'}; parse failures ${overall.parseFailures}`,
		...summary.voidRuns.map((run) => `  void: ${run.caseId} #${run.phrasingIndex} r${run.repeat}: ${run.reason}`),
	];
};
