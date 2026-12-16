// Spike R3's first measurement: does one phrasing, run repeatedly under greedy sampling, give the same trajectory and
// the same answer? Computed over the repeats of each (case, phrasing) pair in one run's records.
import { canonicalJson } from './hash.js';
import { type EvalRecord } from './record.js';

export type Distribution = {
	/** How many distinct values the repeats produced. */
	distinct: number;
	/** The most frequent value's share of the repeats, 0 to 1. */
	modalShare: number;
	/** Each distinct value (shortened where long) and how many repeats produced it, most frequent first. */
	values: { value: string; count: number }[];
};

export type StabilityRow = {
	caseId: string;
	phrasingIndex: number;
	phrasing: string;
	repeats: number;
	voided: number;
	/** Tools called, in order, plus every SQON sent to `execute_query`. */
	trajectory: Distribution;
	/** The final `execute_query` total, or `none`. */
	answer: Distribution;
	/** Tools called, in order, alone. */
	toolSequence: Distribution;
	/** The SQONs sent to `execute_query`, alone. */
	sqon: Distribution;
	/** Every tool call's full arguments: stricter than `trajectory`. */
	fullArguments: Distribution;
	/** The model's final text, byte for byte. */
	finalText: Distribution;
	outcomeMatchRate: number | null;
	responseTypeMatchRate: number | null;
};

const MAX_SHOWN = 240;

const distribution = (values: string[]): Distribution => {
	const counts = new Map<string, number>();
	for (const value of values) {
		counts.set(value, (counts.get(value) ?? 0) + 1);
	}
	const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	return {
		distinct: sorted.length,
		modalShare: values.length === 0 ? 0 : (sorted[0]?.[1] ?? 0) / values.length,
		values: sorted.map(([value, count]) => ({
			value: value.length > MAX_SHOWN ? `${value.slice(0, MAX_SHOWN)}… (${value.length} chars)` : value,
			count,
		})),
	};
};

const rate = (flags: (boolean | null | undefined)[]): number | null => {
	const scored = flags.filter((flag): flag is boolean => typeof flag === 'boolean');
	return scored.length === 0 ? null : scored.filter(Boolean).length / scored.length;
};

/**
 * Greedy stability per (case, phrasing), over its non-void repeats.
 *
 * @param records - One run's records.
 * @returns A row for each pair run more than once.
 */
export const greedyStability = (records: readonly EvalRecord[]): StabilityRow[] => {
	const groups = new Map<string, EvalRecord[]>();
	for (const record of records) {
		const key = `${record.caseId}\u0000${record.phrasingIndex}`;
		groups.set(key, [...(groups.get(key) ?? []), record]);
	}

	return [...groups.values()]
		.filter((group) => group.length > 1)
		.map((group) => {
			const first = group[0] as EvalRecord;
			const scored = group.filter((record) => !record.void);
			const tools = (record: EvalRecord) => record.trajectory.calls.map(({ tool }) => tool);
			const sqons = (record: EvalRecord) => record.trajectory.executeQueries.map(({ sqon }) => sqon);
			return {
				caseId: first.caseId,
				phrasingIndex: first.phrasingIndex,
				phrasing: first.phrasing,
				repeats: group.length,
				voided: group.length - scored.length,
				trajectory: distribution(
					scored.map((record) => canonicalJson({ tools: tools(record), sqon: sqons(record) })),
				),
				answer: distribution(scored.map((record) => String(record.trajectory.finalQuery?.total ?? 'none'))),
				toolSequence: distribution(scored.map((record) => tools(record).join(' > '))),
				sqon: distribution(scored.map((record) => canonicalJson(sqons(record)))),
				fullArguments: distribution(
					scored.map((record) =>
						canonicalJson(record.trajectory.calls.map(({ tool, arguments: args }) => [tool, args])),
					),
				),
				finalText: distribution(scored.map((record) => record.trajectory.finalText ?? '')),
				outcomeMatchRate: rate(scored.map((record) => record.scores?.outcomeMatch)),
				responseTypeMatchRate: rate(scored.map((record) => record.scores?.responseTypeMatch)),
			};
		});
};
