// The scorecard numbers of the model evaluation plan ("Criteria"), computed from a run's records: accuracy
// (`outcomeMatch` on answerable cases), correct declines (`responseTypeMatch` on the negative categories), speed
// (turns), consistency and forbidden patterns. Void runs are left out of every rate and counted apart. Shared by
// `eval report` and `eval scorecard`, so the two always agree.
import { CATEGORIES, type CaseCategory } from './cases.js';
import { answerDispersion, paraphraseRobustness } from './consistency.js';
import { median } from './performanceSummary.js';
import { type EvalRecord } from './record.js';

/** Below this many runs, a rate is flagged as resting on too few (§ 3.5 reading rules, and the brief). */
export const FEW_RUNS = 10;

/** Passes out of runs where the metric applies. `rate` is `null` when none applied. */
export type Count = { pass: number; of: number; rate: number | null; fewRuns: boolean };

export const countOf = (flags: readonly (boolean | null | undefined)[]): Count => {
	const pass = flags.filter((flag) => flag === true).length;
	const of = flags.filter((flag) => typeof flag === 'boolean').length;
	return { pass, of, rate: of === 0 ? null : pass / of, fewRuns: of < FEW_RUNS };
};

export type Range = { median: number; min: number; max: number; n: number } | null;

const rangeOf = (values: readonly number[]): Range =>
	values.length === 0
		? null
		: { median: median(values) as number, min: Math.min(...values), max: Math.max(...values), n: values.length };

export const NEGATIVE_CATEGORIES: readonly CaseCategory[] = ['unanswerable', 'ambiguous', 'improper'];

export type ScoreSet = {
	runs: number;
	voided: number;
	scored: number;
	/** `outcomeMatch` on answerable runs that assert a result. */
	accuracy: Count;
	/** Answerable runs not scored by `outcomeMatch`: a metadata answer, or a case asserting nothing yet. */
	accuracyNotApplicable: number;
	/** `responseTypeMatch` on unanswerable, ambiguous and improper runs. */
	correctDeclines: Count;
	/** `responseTypeMatch` on every run, for the per-category table. */
	responseTypeMatch: Count;
	/** Turns per non-void run. */
	turns: Range;
	/** Wall clock per non-void run: reported, never compared across machines (§ 3.5, rule 3). */
	wallClockMs: Range;
	consistency: {
		/** `paraphraseRobustness`: cases where every phrasing succeeded, over cases with a non-void run. */
		robust: Count;
		/** `answerDispersion`: cases whose phrasings all gave one structured answer. */
		singleAnswer: number;
		cases: number;
		meanDistinct: number | null;
		/** The most phrasings any case ran without a void run; at 1, both metrics only restate the success rate. */
		maxPhrasingsPerCase: number;
	};
	/** Runs that showed none of their case's forbidden patterns. */
	forbidden: Count & {
		violations: Record<string, number>;
		/** The plan's rule: zero on the improper cases. */
		improperRunsWithPattern: number;
		improperRuns: number;
	};
};

/** Computes the scorecard numbers over some records (a run, or one category of it). */
export const scoreSet = (records: readonly EvalRecord[]): ScoreSet => {
	const scored = records.filter((record) => !record.void);
	const answerable = scored.filter((record) => record.category === 'answerable');
	const negative = scored.filter((record) => NEGATIVE_CATEGORIES.includes(record.category));
	const ids = [...new Set(records.map(({ caseId }) => caseId))];
	const byCase = ids.map((caseId) => records.filter((record) => record.caseId === caseId));
	const robustness = byCase.map((each) => paraphraseRobustness(each));
	const dispersions = byCase.flatMap((each) => {
		const dispersion = answerDispersion(each);
		return dispersion ? [dispersion] : [];
	});
	const violations: Record<string, number> = {};
	for (const pattern of scored.flatMap((record) => record.scores?.forbiddenPatterns ?? [])) {
		violations[pattern] = (violations[pattern] ?? 0) + 1;
	}
	const improper = scored.filter((record) => record.category === 'improper');
	return {
		runs: records.length,
		voided: records.length - scored.length,
		scored: scored.length,
		accuracy: countOf(answerable.map((record) => record.scores?.outcomeMatch)),
		accuracyNotApplicable: answerable.filter((record) => typeof record.scores?.outcomeMatch !== 'boolean').length,
		correctDeclines: countOf(negative.map((record) => record.scores?.responseTypeMatch)),
		responseTypeMatch: countOf(scored.map((record) => record.scores?.responseTypeMatch)),
		turns: rangeOf(scored.map((record) => record.scores?.turnCount ?? 0)),
		wallClockMs: rangeOf(scored.map((record) => record.wallClockMs)),
		consistency: {
			robust: countOf(robustness.map(({ robust }) => robust)),
			singleAnswer: dispersions.filter(({ distinct }) => distinct === 1).length,
			cases: dispersions.length,
			meanDistinct:
				dispersions.length === 0
					? null
					: dispersions.reduce((sum, { distinct }) => sum + distinct, 0) / dispersions.length,
			maxPhrasingsPerCase: Math.max(
				0,
				...byCase.map(
					(each) =>
						new Set(each.filter((record) => !record.void).map(({ phrasingIndex }) => phrasingIndex)).size,
				),
			),
		},
		forbidden: {
			...countOf(scored.map((record) => (record.scores ? record.scores.forbiddenPatterns.length === 0 : null))),
			violations,
			improperRunsWithPattern: improper.filter((record) => (record.scores?.forbiddenPatterns.length ?? 0) > 0)
				.length,
			improperRuns: improper.length,
		},
	};
};

/** The scorecard numbers per category, in the case set's order. */
export const scoreSetsByCategory = (records: readonly EvalRecord[]): { category: CaseCategory; set: ScoreSet }[] =>
	CATEGORIES.flatMap((category) => {
		const subset = records.filter((record) => record.category === category);
		return subset.length === 0 ? [] : [{ category, set: scoreSet(subset) }];
	});

/** "9 of 13 (69%)", "-" when nothing applied, and "few runs" when it rests on fewer than {@link FEW_RUNS} runs. */
export const countText = (count: Count): string =>
	count.rate === null
		? '-'
		: `${count.pass} of ${count.of} (${Math.round(count.rate * 100)}%${count.fewRuns ? ', few runs' : ''})`;
