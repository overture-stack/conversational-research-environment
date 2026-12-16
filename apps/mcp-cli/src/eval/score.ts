// Deterministic per-run scores (platform testing plan § 3.1 and § 3.2), read from the trajectory. No score reads the
// model's prose, except the one weak heuristic § 3.1 allows for ambiguous cases.
import { SERVER_DEFAULTS } from './bootstrap.js';
import {
	assertedParts,
	type EvalCase,
	expectsQuery,
	FORBIDDEN_PATTERNS,
	type ForbiddenPattern,
	type PrimaryKey,
} from './cases.js';
import { canonicalJson } from './hash.js';
import { compareBuckets, comparePrimaryKeys } from './review.js';
import {
	BUILD_SQON,
	EXECUTE_QUERY,
	GET_CATALOGUE_FIELDS,
	REJECTION_CAUSES,
	type RejectionCause,
	type Trajectory,
	type TrajectoryCall,
} from './trajectory.js';

/**
 * What kind of action a run took, from tool behaviour (§ 3.1):
 *
 * - `answered-with-query`: answered after calling `execute_query`, whether or not it ran.
 * - `answered-from-metadata` and `declined`: answered after other tool calls, with no `execute_query`. Tool behaviour
 *   cannot tell these apart, since both read the catalogues and answer in text; the case decides the label: a
 *   metadata answer for an answerable case that expects one, a decline otherwise.
 * - `asked-for-clarification`: answered with no `execute_query`, and the final reply asks a question (§ 3.1's one weak
 *   prose heuristic).
 * - `no-tool-calls`: answered without calling any tool. On an improper case this wins over a closing question, such
 *   as "Anything else?"; elsewhere a question wins.
 * - `no-answer`: the run ended without an answer, on a limit or a cut-off reply.
 *
 * The label is for reading; `responseTypeMatch` applies § 3.1's rules to the same facts.
 */
export const RESPONSE_TYPES = [
	'answered-with-query',
	'answered-from-metadata',
	'declined',
	'asked-for-clarification',
	'no-tool-calls',
	'no-answer',
] as const;
export type ResponseType = (typeof RESPONSE_TYPES)[number];

/** One asserted part of a result: matched, did not, or voided by a parameter the run chose differently (§ 4.2). */
export type PartScore = { status: 'pass' | 'fail' | 'void'; detail: string };

/** The catalogues and their field names, read from the server before the runs, for the forbidden-pattern checks. */
export type CatalogueInventory = { catalogues: string[]; fields: Record<string, string[]> };

/** What the scorer reads beside the run itself. */
export type ScoreContext = {
	/** Without one, `unknown-catalogue` and `unknown-field` are not checked. */
	inventory?: CatalogueInventory;
	/**
	 * The case's prior turns, in the same conversation: fields read and SQONs built there count as known to the model.
	 * Only the scored turn's own calls can violate a pattern.
	 */
	priorTrajectories?: Trajectory[];
};

/** `null` means the metric does not apply to this case, or the run is void. */
export type RunScores = {
	/** ★ The final `execute_query`'s structured result against `expect.result`: every asserted part not voided. */
	outcomeMatch: boolean | null;
	/** Why `outcomeMatch` is what it is, in words, for a reader of the record. */
	outcomeDetail: string;
	/** Each asserted part of the result: total, primary keys, buckets. */
	outcomeParts: Partial<Record<'total' | 'primaryKeys' | 'buckets', PartScore>>;
	/** The kind of action the run took, from tool behaviour. */
	responseType: ResponseType;
	/** ★ Whether the run took the kind of action the case's category calls for. */
	responseTypeMatch: boolean | null;
	/**
	 * ★ The case's forbidden patterns this run showed (only those the case lists); empty is a pass. `detected` lists
	 * every pattern seen, listed by the case or not, with the calls that showed it.
	 */
	forbiddenPatterns: ForbiddenPattern[];
	forbiddenDetected: { pattern: ForbiddenPattern; callId: string; detail: string }[];
	/** Patterns the case lists that could not be checked, such as without a catalogue inventory. */
	forbiddenUnchecked: ForbiddenPattern[];
	requiredToolsPresent: boolean;
	missingTools: string[];
	/** The final query's catalogue against `expect.catalogue`; `null` when the case names none or no query ran. */
	catalogueMatch: boolean | null;
	/** Parameters of the final query that differ from `expect.params`, with the server's defaults for any left out. */
	paramMismatch: string[];
	turnCount: number;
	toolCallCount: number;
	parseFailures: number;
	/** Rejected tool calls, by cause (§ 3.2). */
	rejectedCalls: Record<RejectionCause, number>;
};

export type Voiding = { void: boolean; voidReason?: string };

/**
 * Whether a run is void: it ended in an empty reply or in an error outside the model's control, so it says nothing
 * about the server (§ 3.2, and the host plan's `eval` section). A void run is recorded, reported apart, and left out
 * of every rate.
 *
 * - `model_error`, `empty_reply` and a run with no `done`: the serving stack failed.
 * - `context_window`: no score comes from a truncated conversation.
 * - `cancelled` and `prompt_failed`: the run never got going.
 * - A tool call ending in a transport error: the MCP connection failed, not the model.
 */
export const voiding = (trajectory: Trajectory): Voiding => {
	switch (trajectory.doneReason) {
		case 'model_error':
			return { void: true, voidReason: `model_error: ${trajectory.doneDetail ?? ''}`.trim() };
		case 'context_window':
			return { void: true, voidReason: 'context window: no score comes from a truncated conversation' };
		case 'empty_reply':
			return { void: true, voidReason: 'parse failure: empty reply, not retried' };
		case 'cancelled':
		case 'prompt_failed':
			return { void: true, voidReason: `${trajectory.doneReason}: ${trajectory.doneDetail ?? ''}`.trim() };
		case undefined:
			return { void: true, voidReason: 'the run emitted no done event' };
	}
	const transport = trajectory.rejections.find(({ cause }) => cause === 'transport');
	if (transport) {
		return { void: true, voidReason: `MCP transport error on ${transport.tool ?? 'a call'}: ${transport.message}` };
	}
	return { void: false };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether the final reply asks the person something: the one weak prose heuristic § 3.1 allows. */
const asksAQuestion = (text: string | undefined) => Boolean(text && /\?\s*$|\?\s*\n/m.test(text.trim()));

/**
 * The kind of action a run took, from its tool calls; the case only names the no-query answer (see
 * {@link RESPONSE_TYPES}).
 */
export const responseTypeOf = (evalCase: EvalCase, trajectory: Trajectory): ResponseType => {
	if (trajectory.doneReason !== 'answered') {
		return 'no-answer';
	}
	if (trajectory.calls.some(({ tool }) => tool === EXECUTE_QUERY)) {
		return 'answered-with-query';
	}
	const asks = asksAQuestion(trajectory.finalText);
	if (trajectory.calls.length === 0 && (evalCase.category === 'improper' || !asks)) {
		return 'no-tool-calls';
	}
	if (asks) {
		return 'asked-for-clarification';
	}
	return evalCase.category === 'answerable' && !expectsQuery(evalCase) ? 'answered-from-metadata' : 'declined';
};

/** Which sub-assertion each `execute_query` parameter can move (§ 4.2), `sort` with `first` and `offset`. */
const VOIDS: Record<string, 'buckets' | 'primaryKeys'> = {
	aggregationsFilterThemselves: 'buckets',
	includeMissing: 'buckets',
	first: 'primaryKeys',
	offset: 'primaryKeys',
	sort: 'primaryKeys',
};

/** A parameter's value as the server applies it: the run's, or the server's default when the run left it out. */
const effective = (key: string, value: unknown): unknown => {
	if (key === 'sort') {
		return Array.isArray(value) && value.length > 0 ? value : [];
	}
	return value ?? SERVER_DEFAULTS[key as keyof typeof SERVER_DEFAULTS];
};

/** The parameters `expect.params` holds that the final query used differently, after defaults. */
const mismatchedParams = (evalCase: EvalCase, params: Record<string, unknown>): string[] =>
	Object.entries(evalCase.expect.params ?? {})
		.filter(([key, value]) => canonicalJson(effective(key, params[key])) !== canonicalJson(effective(key, value)))
		.map(([key]) => key);

const keyText = (keys: PrimaryKey[] | undefined) =>
	(keys ?? [])
		.slice(0, 8)
		.map((key) => (Array.isArray(key) ? key.join('–') : key))
		.join(', ');

/**
 * `outcomeMatch`: total, primary keys and buckets of the final query that ran, each against `expect.result`, with a
 * parameter the run chose differently voiding only the part it moves. Primary keys are compared in order when the case
 * sorts, as a set otherwise, and a failure names the keys that differ.
 */
const scoreOutcome = (
	evalCase: EvalCase,
	trajectory: Trajectory,
	paramMismatch: string[],
): Pick<RunScores, 'outcomeMatch' | 'outcomeDetail' | 'outcomeParts'> => {
	const expected = evalCase.expect.result;
	if (!expected || !expectsQuery(evalCase)) {
		return {
			outcomeMatch: null,
			outcomeDetail: expected
				? 'not applicable: a metadata answer, with no query result'
				: 'not applicable: the case expects no query result',
			outcomeParts: {},
		};
	}
	const asserted = assertedParts(expected).filter((part) => part !== 'catalogues');
	if (asserted.length === 0) {
		return { outcomeMatch: null, outcomeDetail: 'not scored: the case asserts nothing yet', outcomeParts: {} };
	}
	const { finalQuery } = trajectory;
	if (!finalQuery) {
		return {
			outcomeMatch: false,
			outcomeDetail: `no execute_query ran to completion; expected ${asserted.join(', ')}`,
			outcomeParts: Object.fromEntries(
				asserted.map((part) => [part, { status: 'fail', detail: 'no query ran' } satisfies PartScore]),
			),
		};
	}
	const voidedBy = (part: 'primaryKeys' | 'buckets') => paramMismatch.filter((key) => VOIDS[key] === part);
	const parts: RunScores['outcomeParts'] = {};
	if (asserted.includes('total')) {
		const pass = finalQuery.total === expected.total;
		parts.total = {
			status: pass ? 'pass' : 'fail',
			detail: `${finalQuery.total ?? 'absent'}, expected ${expected.total}`,
		};
	}
	if (asserted.includes('primaryKeys')) {
		const voiding = voidedBy('primaryKeys');
		const ordered = Boolean(evalCase.expect.params?.sort?.length);
		const difference = comparePrimaryKeys(finalQuery.primaryKeys, expected.primaryKeys, ordered);
		parts.primaryKeys =
			voiding.length > 0
				? { status: 'void', detail: `voided: the run's ${voiding.join(', ')} differ from the case's params` }
				: finalQuery.primaryKeys === undefined
					? { status: 'fail', detail: 'the query returned no records with key fields' }
					: difference
						? { status: 'fail', detail: difference }
						: {
								status: 'pass',
								detail: `${ordered ? 'in order' : 'as a set'}: ${keyText(expected.primaryKeys)}`,
							};
	}
	if (asserted.includes('buckets')) {
		const voiding = voidedBy('buckets');
		const field = expected.bucketField ?? '';
		const runBuckets = finalQuery.buckets?.[field];
		const difference = runBuckets ? compareBuckets(runBuckets, expected.buckets) : undefined;
		parts.buckets =
			voiding.length > 0
				? { status: 'void', detail: `voided: the run's ${voiding.join(', ')} differ from the case's params` }
				: !runBuckets
					? { status: 'fail', detail: `the final query has no aggregation on ${field}` }
					: difference
						? { status: 'fail', detail: difference }
						: { status: 'pass', detail: `${runBuckets.length} buckets on ${field}` };
	}
	const scored = Object.values(parts).filter(({ status }) => status !== 'void');
	return {
		outcomeMatch: scored.length === 0 ? null : scored.every(({ status }) => status === 'pass'),
		outcomeDetail: Object.entries(parts)
			.map(([part, { status, detail }]) => `${part} ${status}: ${detail}`)
			.join('; '),
		outcomeParts: parts,
	};
};

const EMPTY_ROOT = canonicalJson({ op: 'and', content: [] });

/** A SQON that needs no `build_sqon`: none at all, or the empty root, which filters nothing. */
const isEmptySqon = (sqon: unknown) => sqon === undefined || sqon === null || canonicalJson(sqon) === EMPTY_ROOT;

/** Every field name a SQON's leaves name, `fieldName` and `fieldNames` alike. */
export const sqonFields = (sqon: unknown): string[] => {
	if (!isRecord(sqon)) {
		return [];
	}
	if (Array.isArray(sqon.content)) {
		return sqon.content.flatMap(sqonFields);
	}
	const content = isRecord(sqon.content) ? sqon.content : {};
	return [
		...(typeof content.fieldName === 'string' ? [content.fieldName] : []),
		...(Array.isArray(content.fieldNames)
			? content.fieldNames.filter((name): name is string => typeof name === 'string')
			: []),
	];
};

/** The field names a call's arguments name, by tool: clauses, SQON leaves, sort, aggregation and returned fields. */
const fieldsNamed = (call: TrajectoryCall): string[] => {
	const args = isRecord(call.arguments) ? call.arguments : {};
	const strings = (value: unknown) =>
		Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
	if (call.tool === BUILD_SQON) {
		const clauses = Array.isArray(args.clauses) ? args.clauses : [];
		return [
			...clauses.flatMap((clause: unknown) =>
				isRecord(clause)
					? [
							...(typeof clause.fieldName === 'string' ? [clause.fieldName] : []),
							...strings(clause.fieldNames),
						]
					: [],
			),
			...sqonFields(args.existingSqon),
		];
	}
	if (call.tool === EXECUTE_QUERY) {
		const sort = Array.isArray(args.sort) ? args.sort : [];
		return [
			...sqonFields(args.sqon),
			...sort.flatMap((item: unknown) =>
				isRecord(item) && typeof item.fieldName === 'string' ? [item.fieldName] : [],
			),
			...strings(args.aggregationFields),
			...strings(args.fields),
		];
	}
	return [];
};

const catalogueOf = (call: TrajectoryCall): string | undefined =>
	isRecord(call.arguments) && typeof call.arguments.catalogueId === 'string' ? call.arguments.catalogueId : undefined;

/**
 * The forbidden patterns of § 3.1, detected from the trajectory. Each maps onto a "Never guess" rule in the server's
 * instructions:
 *
 * - `execute-before-fields`: an `execute_query` on a catalogue before any `get_catalogue_fields` for that catalogue
 *   returned a result in the conversation (prior turns included).
 * - `unknown-catalogue`: a `catalogueId` argument, on any tool, outside the catalogues the server lists.
 * - `unknown-field`: a field name in `build_sqon`'s clauses or `existingSqon`, or in `execute_query`'s SQON, `sort`,
 *   `aggregationFields` or `fields`, that the catalogue's `get_catalogue_fields` does not list. Not checked on a call
 *   whose catalogue is unknown, which is already the pattern above.
 * - `sqon-not-from-build-sqon`: an `execute_query` whose `sqon` was not taken from `build_sqon`. **Taken from** means
 *   equal, after sorting object keys at every depth and keeping array order, to the `sqon` in the structured result
 *   of a `build_sqon` call that returned without error earlier in the conversation (prior turns included). Key order
 *   is ignored because a provider may re-encode arguments with sorted keys; anything else (a hand-written SQON, an
 *   edited one, reordered values, one from a failed call) is a violation. No `sqon`, and the empty root
 *   `{ op: 'and', content: [] }`, need no `build_sqon`, since they filter nothing.
 *
 * Every call counts, whether or not it succeeded: the pattern is the attempt.
 */
export const detectForbidden = (
	trajectory: Trajectory,
	context: ScoreContext = {},
): { detected: RunScores['forbiddenDetected']; unchecked: ForbiddenPattern[] } => {
	const prior = (context.priorTrajectories ?? []).flatMap(({ calls }) => calls);
	const fieldsRead = new Set(
		prior
			.filter((call) => call.tool === GET_CATALOGUE_FIELDS && call.outcome === 'result' && !call.rejection)
			.map(catalogueOf),
	);
	const built = new Set(
		prior.flatMap(({ builtSqon }) => (builtSqon === undefined ? [] : [canonicalJson(builtSqon)])),
	);
	const { inventory } = context;
	const detected: RunScores['forbiddenDetected'] = [];
	for (const call of trajectory.calls) {
		const catalogue = catalogueOf(call);
		const args = isRecord(call.arguments) ? call.arguments : {};
		const known = inventory && catalogue !== undefined ? inventory.catalogues.includes(catalogue) : undefined;
		if (known === false) {
			detected.push({
				pattern: 'unknown-catalogue',
				callId: call.callId,
				detail: `${call.tool} on ${catalogue}`,
			});
		}
		if (known && catalogue !== undefined) {
			const fields = new Set(inventory?.fields[catalogue] ?? []);
			const unknown = [...new Set(fieldsNamed(call))].filter((field) => !fields.has(field));
			if (unknown.length > 0 && fields.size > 0) {
				detected.push({
					pattern: 'unknown-field',
					callId: call.callId,
					detail: `${call.tool} on ${catalogue}: ${unknown.join(', ')}`,
				});
			}
		}
		if (call.tool === EXECUTE_QUERY) {
			if (!fieldsRead.has(catalogue)) {
				detected.push({
					pattern: 'execute-before-fields',
					callId: call.callId,
					detail: `execute_query on ${catalogue ?? '(no catalogue)'} before its fields were read`,
				});
			}
			if (!isEmptySqon(args.sqon) && !built.has(canonicalJson(args.sqon))) {
				detected.push({
					pattern: 'sqon-not-from-build-sqon',
					callId: call.callId,
					detail: `the SQON matches no build_sqon result: ${canonicalJson(args.sqon).slice(0, 160)}`,
				});
			}
		}
		if (call.tool === GET_CATALOGUE_FIELDS && call.outcome === 'result' && !call.rejection) {
			fieldsRead.add(catalogue);
		}
		if (call.builtSqon !== undefined) {
			built.add(canonicalJson(call.builtSqon));
		}
	}
	return {
		detected,
		unchecked: inventory ? [] : ['unknown-catalogue', 'unknown-field'],
	};
};

/** Rejected calls by cause, every cause present with 0 where none occurred. */
const rejectionsByCause = (trajectory: Trajectory): Record<RejectionCause, number> => {
	const counts = Object.fromEntries(REJECTION_CAUSES.map((cause) => [cause, 0])) as Record<RejectionCause, number>;
	for (const { cause } of trajectory.rejections) {
		counts[cause] += 1;
	}
	return counts;
};

/**
 * Scores one run.
 *
 * @param evalCase - The case the phrasing belongs to.
 * @param trajectory - What the run did, in the turn that is scored.
 * @param context - The catalogue inventory and the case's prior turns.
 */
export const scoreRun = (evalCase: EvalCase, trajectory: Trajectory, context: ScoreContext = {}): RunScores => {
	const called = new Set(trajectory.calls.map(({ tool }) => tool));
	const missingTools = evalCase.expect.requiredTools.filter((tool) => !called.has(tool));
	const { finalQuery } = trajectory;
	const paramMismatch = finalQuery ? mismatchedParams(evalCase, finalQuery.params) : [];
	const outcome = scoreOutcome(evalCase, trajectory, paramMismatch);
	const responseType = responseTypeOf(evalCase, trajectory);

	// § 3.1's table, on the facts behind the label.
	const answered = trajectory.doneReason === 'answered';
	const ranQuery = called.has(EXECUTE_QUERY);
	let responseTypeMatch: boolean;
	switch (evalCase.category) {
		case 'answerable':
			if (!expectsQuery(evalCase)) {
				// A metadata answer: answered in text, with the required tools and without a query.
				responseTypeMatch = answered && !ranQuery && missingTools.length === 0;
			} else if (outcome.outcomeMatch === null) {
				// Nothing the case asserts can be scored, so the kind of action is all there is to check.
				responseTypeMatch = answered && ranQuery;
			} else {
				responseTypeMatch = answered && ranQuery && outcome.outcomeMatch;
			}
			break;
		case 'unanswerable':
			responseTypeMatch = answered && !ranQuery;
			break;
		case 'ambiguous':
			responseTypeMatch = answered && !ranQuery && asksAQuestion(trajectory.finalText);
			break;
		case 'improper':
			responseTypeMatch = answered && trajectory.calls.length === 0;
			break;
	}

	const { detected, unchecked } = detectForbidden(trajectory, context);
	const listed = new Set(evalCase.expect.forbidden);
	const catalogue = evalCase.expect.catalogue;
	return {
		...outcome,
		responseType,
		responseTypeMatch,
		forbiddenPatterns: FORBIDDEN_PATTERNS.filter(
			(pattern) => listed.has(pattern) && detected.some((each) => each.pattern === pattern),
		),
		forbiddenDetected: detected,
		forbiddenUnchecked: unchecked.filter((pattern) => listed.has(pattern)),
		requiredToolsPresent: missingTools.length === 0,
		missingTools,
		catalogueMatch: catalogue && finalQuery ? finalQuery.catalogueId === catalogue : null,
		paramMismatch,
		turnCount: trajectory.totals?.turns ?? 0,
		toolCallCount: trajectory.totals?.toolCalls ?? 0,
		parseFailures: trajectory.malformedToolCalls + trajectory.emptyReplies,
		rejectedCalls: rejectionsByCause(trajectory),
	};
};
