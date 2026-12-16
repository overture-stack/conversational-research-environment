// The aggregate metrics of § 3.3, computed across one case's phrasings rather than per run: `paraphraseRobustness`
// and `answerDispersion`. Void runs are left out; a case with any is marked incomplete.
import { canonicalJson } from './hash.js';
import { type EvalRecord } from './record.js';
import { sqonFields } from './score.js';

export type ParaphraseRobustness = {
	/** Whether every non-void phrasing run succeeded (`responseTypeMatch`); `null` when every run was void. */
	robust: boolean | null;
	/** Distinct phrasings with at least one non-void run. */
	phrasings: number;
	/** False when some run of the case was void, so the verdict rests on fewer phrasings than ran. */
	complete: boolean;
	/** The phrasings that failed, which is the actionable part (§ 3.3). */
	failing: { phrasingIndex: number; phrasing: string; responseType?: string; detail: string }[];
};

export type AnswerDispersion = {
	/** Distinct structured answers across the non-void runs. */
	distinct: number;
	/** The most frequent answer's share of the non-void runs, 0 to 1. */
	modalShare: number;
	/** Each distinct answer and the phrasings that gave it, most frequent first. */
	answers: { answer: string; count: number; phrasingIndices: number[] }[];
} | null;

/**
 * A run's structured answer (§ 3.3), never its prose: the final `execute_query`'s catalogue, the set of fields its
 * SQON filters on, its total, primary keys and the buckets of each aggregation; or `no query` when none ran.
 */
export const structuredAnswer = (record: EvalRecord): string => {
	const query = record.trajectory.finalQuery;
	if (!query) {
		return 'no query';
	}
	return canonicalJson({
		catalogue: query.catalogueId ?? null,
		filteredFields: [...new Set(sqonFields(query.sqon))].sort(),
		total: query.total ?? null,
		...(query.primaryKeys && { primaryKeys: query.primaryKeys }),
		...(query.buckets && { buckets: query.buckets }),
	});
};

/**
 * `paraphraseRobustness` for one case: did every phrasing succeed?
 *
 * @param records - One case's records, void ones included.
 */
export const paraphraseRobustness = (records: readonly EvalRecord[]): ParaphraseRobustness => {
	const scored = records.filter((record) => !record.void);
	const failing = scored
		.filter((record) => record.scores?.responseTypeMatch !== true)
		.map((record) => ({
			phrasingIndex: record.phrasingIndex,
			phrasing: record.phrasing,
			responseType: record.scores?.responseType,
			detail: record.scores?.outcomeDetail ?? '',
		}));
	return {
		robust: scored.length === 0 ? null : failing.length === 0,
		phrasings: new Set(scored.map(({ phrasingIndex }) => phrasingIndex)).size,
		complete: scored.length === records.length,
		failing,
	};
};

/**
 * `answerDispersion` for one case: how many different structured answers its phrasings gave. Read it only beside the
 * case's success rate (§ 3.5, rule 1): a case reliably wrong has a dispersion of 1 too.
 *
 * @param records - One case's records, void ones included.
 */
export const answerDispersion = (records: readonly EvalRecord[]): AnswerDispersion => {
	const scored = records.filter((record) => !record.void);
	if (scored.length === 0) {
		return null;
	}
	const groups = new Map<string, number[]>();
	for (const record of scored) {
		const answer = structuredAnswer(record);
		groups.set(answer, [...(groups.get(answer) ?? []), record.phrasingIndex]);
	}
	const answers = [...groups.entries()]
		.map(([answer, phrasingIndices]) => ({
			answer: answer.length > 240 ? `${answer.slice(0, 240)}… (${answer.length} chars)` : answer,
			count: phrasingIndices.length,
			phrasingIndices,
		}))
		.sort((a, b) => b.count - a.count);
	return { distinct: answers.length, modalShare: (answers[0]?.count ?? 0) / scored.length, answers };
};
