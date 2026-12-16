// A run's performance across its phrasings, from the records' `performance` (record version 3): time per question,
// the share of the window used, the fixed cost of every request (`staticSurfaceTokens`, § 3.4), and the questions
// that came close to the window. Written into the manifest, and read by `eval report` and `eval scorecard`.
import { type PhrasingPerformance, type SplitMethod } from './performance.js';
import { type EvalRecord } from './record.js';

/** Median, 90th percentile (nearest rank) and range of a list; `null` when it is empty. */
export type Spread = { median: number; p90: number; min: number; max: number; n: number } | null;

export const median = (values: readonly number[]): number | null => {
	if (values.length === 0) {
		return null;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[middle] as number)
		: ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

export const spread = (values: readonly number[]): Spread => {
	if (values.length === 0) {
		return null;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.max(0, Math.ceil(0.9 * sorted.length) - 1);
	return {
		median: median(sorted) as number,
		p90: sorted[rank] as number,
		min: sorted[0] as number,
		max: sorted.at(-1) as number,
		n: sorted.length,
	};
};

/** Context thresholds a report warns at, and the overflow the `fail` policy ends a run on. */
export const CONTEXT_WARNINGS = [0.9, 0.75] as const;

export type ContextWarning = {
	caseId: string;
	phrasingIndex: number;
	repeat: number;
	/** The record's line in `records.jsonl`, from 1. */
	line: number;
	peakFraction: number | null;
	level: 'overflow' | '90%' | '75%';
};

export type StaticSurface = {
	/** `staticSurfaceTokens`: tool definitions plus the server's instructions, as sent (host-core's model-facing form). */
	tokens: number;
	toolDefinitions: number;
	serverInstructions: number;
	/** The CRE's instructions, also in every request when EVAL_INSTRUCTIONS=on, but not the server's surface. */
	creInstructions: number;
	/** Tool definitions and both instructions over the window: the fixed cost before the researcher types. */
	fixedFraction: number;
	/** `staticSurfaceTokens` over the window: § 3.4's `contextFraction`. */
	fraction: number;
	method: SplitMethod;
};

export type RunPerformance = {
	/** Phrasing runs with a performance record, and runs in all. */
	recorded: number;
	runs: number;
	splitMethod: SplitMethod | 'mixed';
	window: number | null;
	/** Over non-void runs, per phrasing run. */
	time: {
		wallClockMs: Spread;
		modelMs: Spread;
		toolMs: Spread;
		confirmationWaitMs: Spread;
		/** Per request, end to end (see the manifest's timing sources). */
		completionTokensPerSecond: Spread;
	};
	/** Each run's fullest request, as a share of the window, and every request's share. */
	context: {
		peakFraction: Spread;
		peakTokens: Spread;
		requestFraction: Spread;
		/** The median growth of the prompt from one request to the next within a phrasing. */
		typicalTurnTokens: number | null;
		/** The median growth of the prompt over a phrasing: its peak less its first request. */
		typicalQuestionTokens: number | null;
	};
	staticSurface: StaticSurface | null;
	/** Tool messages' tokens, per tool (§ 3.4's `toolResultTokens`). */
	toolResultTokens: Record<string, { p50: number; max: number; n: number }>;
	warnings: ContextWarning[];
};

const isOverflow = (record: EvalRecord) =>
	record.trajectory.doneReason === 'context_window' || (record.voidReason ?? '').startsWith('context window');

/** Summarizes the performance records of a run's phrasings. */
export const runPerformance = (records: readonly EvalRecord[]): RunPerformance => {
	const withPerf = records
		.map((record, index) => ({ record, line: index + 1, perf: record.performance }))
		.filter((entry): entry is { record: EvalRecord; line: number; perf: PhrasingPerformance } =>
			Boolean(entry.perf),
		);
	const scored = withPerf.filter(({ record }) => !record.void);
	const methods = new Set(withPerf.map(({ perf }) => perf.splitMethod).filter((method) => method !== 'not recorded'));
	const requests = withPerf.flatMap(({ perf }) => perf.requests);
	const growth = withPerf.flatMap(({ perf }) =>
		perf.requests.slice(1).flatMap((request, index) => {
			const before = perf.requests[index]?.promptTokens;
			return request.promptTokens !== null && typeof before === 'number' && request.promptTokens > before
				? [request.promptTokens - before]
				: [];
		}),
	);
	const firsts = withPerf.flatMap(({ perf }) => {
		const first = perf.requests[0];
		return first?.context.tokens ? [{ tokens: first.context.tokens, method: first.context.method }] : [];
	});
	const window = withPerf[0]?.perf.window ?? null;
	const tool = median(firsts.map(({ tokens }) => tokens.toolDefinitions));
	const server = median(firsts.map(({ tokens }) => tokens.serverInstructions));
	const cre = median(firsts.map(({ tokens }) => tokens.creInstructions));
	const staticSurface: StaticSurface | null =
		window && tool !== null && server !== null && cre !== null
			? {
					tokens: Math.round(tool + server),
					toolDefinitions: Math.round(tool),
					serverInstructions: Math.round(server),
					creInstructions: Math.round(cre),
					fixedFraction: (tool + server + cre) / window,
					fraction: (tool + server) / window,
					method: firsts.some(({ method }) => method === 'measured') ? 'measured' : 'estimated',
				}
			: null;
	const perTool = new Map<string, number[]>();
	for (const { perf } of withPerf) {
		for (const call of perf.toolCalls) {
			if (call.resultTokens !== null) {
				perTool.set(call.tool, [...(perTool.get(call.tool) ?? []), call.resultTokens]);
			}
		}
	}
	const warnings: ContextWarning[] = withPerf.flatMap(({ record, line, perf }) => {
		const level = isOverflow(record)
			? 'overflow'
			: perf.peakFraction !== null && perf.peakFraction >= 0.9
				? '90%'
				: perf.peakFraction !== null && perf.peakFraction >= 0.75
					? '75%'
					: undefined;
		return level
			? [
					{
						caseId: record.caseId,
						phrasingIndex: record.phrasingIndex,
						repeat: record.repeat,
						line,
						peakFraction: perf.peakFraction,
						level,
					},
				]
			: [];
	});
	const numbers = (values: (number | null)[]) => values.filter((value): value is number => value !== null);
	return {
		recorded: withPerf.length,
		runs: records.length,
		splitMethod: methods.size > 1 ? 'mixed' : ([...methods][0] ?? 'not recorded'),
		window,
		time: {
			wallClockMs: spread(scored.map(({ perf }) => perf.wallClockMs)),
			modelMs: spread(scored.map(({ perf }) => perf.modelMs)),
			toolMs: spread(scored.map(({ perf }) => perf.toolMs)),
			confirmationWaitMs: spread(scored.map(({ perf }) => perf.confirmationWaitMs)),
			completionTokensPerSecond: spread(
				numbers(
					scored.flatMap(({ perf }) => perf.requests.map((request) => request.completionTokensPerSecond)),
				),
			),
		},
		context: {
			peakFraction: spread(numbers(withPerf.map(({ perf }) => perf.peakFraction))),
			peakTokens: spread(numbers(withPerf.map(({ perf }) => perf.promptTokensPeak))),
			requestFraction: spread(numbers(requests.map((request) => request.context.fraction))),
			typicalTurnTokens: median(growth),
			typicalQuestionTokens: median(
				numbers(
					withPerf.map(({ perf }) => {
						const first = perf.requests[0]?.promptTokens;
						return perf.promptTokensPeak === null || typeof first !== 'number'
							? null
							: perf.promptTokensPeak - first;
					}),
				),
			),
		},
		staticSurface,
		toolResultTokens: Object.fromEntries(
			[...perTool.entries()].map(([name, values]) => [
				name,
				{ p50: median(values) as number, max: Math.max(...values), n: values.length },
			]),
		),
		warnings,
	};
};
