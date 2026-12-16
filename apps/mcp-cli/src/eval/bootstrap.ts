// `eval bootstrap-expectations`, the derivation: each case's expected result, computed by running its acceptable
// SQONs through the MCP server's `execute_query`, the path the model uses, with the confirmation accepted in code.
// No model is involved. The results go to a new file for a person to review; nothing writes the case set.
import { type McpClient } from '@overture-stack/mcp-client';

import {
	assertedParts,
	type Bucket,
	type EvalCase,
	type ExpectedParams,
	expectsQuery,
	type PrimaryKey,
	type SortInstruction,
} from './cases.js';
import { canonicalJson } from './hash.js';
import { PRIMARY_KEY_FIELDS, reduceQueryResult, valueAt } from './queryResult.js';
import { EXECUTE_QUERY } from './trajectory.js';

export { PRIMARY_KEY_FIELDS } from './queryResult.js';

export const BOOTSTRAP_VERSION = 1;

/** The one `McpClient` method the derivation uses, so tests can stub it. */
export type ToolCaller = Pick<McpClient, 'callTool'>;

/** `execute_query`'s documented defaults, sent explicitly where a case leaves a parameter out. */
export const SERVER_DEFAULTS = { aggregationsFilterThemselves: false, first: 20, includeMissing: true, offset: 0 };

const EMPTY_SQON = { op: 'and', content: [] };

/**
 * Extra queries for a reviewer, beside the acceptable SQONs, where the case set's open questions (decision 10) need
 * numbers to decide. They are never acceptable SQONs, and never compared with a draft.
 */
export const REVIEW_PROBES: Record<string, { label: string; sqon: unknown }[]> = {
	// Open item 4: STRING lists every pair in both directions.
	'ans-tp53-string-partners': [
		{
			label: 'hugo_symbol_b = TP53 (the reverse direction)',
			sqon: {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'data.hugo_symbol_b', value: ['TP53'] } },
					{ op: 'gte', content: { fieldName: 'data.combined_score', value: 998 } },
				],
			},
		},
		{
			label: 'hugo_symbol_a = TP53 or hugo_symbol_b = TP53 (either direction)',
			sqon: {
				op: 'and',
				content: [
					{
						op: 'or',
						content: [
							{ op: 'in', content: { fieldName: 'data.hugo_symbol_a', value: ['TP53'] } },
							{ op: 'in', content: { fieldName: 'data.hugo_symbol_b', value: ['TP53'] } },
						],
					},
					{ op: 'gte', content: { fieldName: 'data.combined_score', value: 998 } },
				],
			},
		},
	],
};

/** The arguments sent to `execute_query`. */
export type QueryArgs = {
	aggregationFields?: string[];
	aggregationsFilterThemselves: boolean;
	catalogueId: string;
	fields?: string[];
	first: number;
	includeMissing: boolean;
	offset: number;
	queryType: 'hits' | 'aggregations' | 'both';
	sort?: SortInstruction[];
	sqon: unknown;
};

/** What one query returned, reduced to what a case can assert. */
export type QueryResult = {
	/** Distinct keys, in the order their first record came back. */
	primaryKeys: PrimaryKey[];
	/** Every returned record's key, in order, repeats kept. */
	hitKeys: PrimaryKey[];
	/** Sort-field values of each returned record, in order, when the query sorted. */
	sortValues?: unknown[][];
	total: number;
	buckets?: Bucket[];
	/** Arranger's `bucket_count`, which a shorter bucket list means was truncated. */
	bucketCount?: number;
};

/** One derived line of the bootstrap file. Server and test-bed identity are added by the command. */
export type Derivation = {
	caseId: string;
	category: EvalCase['category'];
	heldOut: boolean;
	/**
	 * `query`: the acceptable SQONs ran; `metadata`: `list_catalogues` answered; `premise`: a negative case's premise
	 * was checked; `not-applicable`: nothing to derive.
	 */
	kind: 'query' | 'metadata' | 'premise' | 'not-applicable';
	asserts: string[];
	catalogue?: string;
	/** The parameters sent with every acceptable SQON, apart from `sqon` itself. */
	params?: Omit<QueryArgs, 'sqon'>;
	/** The derived values of the parts the case asserts, from the first acceptable SQON. */
	result?: { total?: number; primaryKeys?: PrimaryKey[]; buckets?: Bucket[]; catalogues?: string[] };
	perSqon?: ({ sqonIndex: number } & (QueryResult | { error: string }))[];
	/** Buckets under the other `aggregationsFilterThemselves` setting, for decision 8; never asserted. */
	bucketsWhenAggregationsFilterThemselves?: { false?: Bucket[]; true?: Bucket[] };
	premise?: {
		catalogue: string;
		fieldName: string;
		absentValues: string[];
		holds: boolean;
		/** Records holding any of the absent values: 0 when the premise holds. */
		totalWithAbsentValues: number;
		/** Absent values that turned up as buckets of the field. */
		valuesFound: string[];
		bucketCount?: number;
		bucketsListed: number;
	};
	reviewProbes?: { label: string; sqon: unknown; total?: number; primaryKeys?: PrimaryKey[]; error?: string }[];
	/** Why a person must look at this case beyond a comparison, such as an open decision 10 question. */
	needsReview?: string;
	warnings: string[];
	errors: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const resultText = (result: unknown): string => {
	const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
	return content
		.map((item: unknown) => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
		.join(' ')
		.slice(0, 500);
};

/**
 * Runs one `execute_query` and reduces its structured result.
 *
 * @param keyFields - The primary-key fields to read from each hit; empty reads none.
 * @returns The result, or an error naming how the call failed.
 */
export const runQuery = async (
	caller: ToolCaller,
	callId: string,
	args: QueryArgs,
	keyFields: string[],
): Promise<QueryResult | { error: string }> => {
	const outcome = await caller.callTool(callId, EXECUTE_QUERY, args);
	if (outcome.outcome !== 'result') {
		return { error: `${outcome.outcome}: ${'message' in outcome ? outcome.message : ''}`.trim() };
	}
	const structured = outcome.result.structuredContent;
	if (outcome.result.isError || !isRecord(structured) || structured.executed !== true) {
		const message = isRecord(structured) && typeof structured.message === 'string' ? structured.message : '';
		return { error: `not executed: ${message || resultText(outcome.result)}` };
	}
	if (typeof structured.total !== 'number') {
		return { error: 'executed, but no total in structuredContent' };
	}
	const sortFields = (args.sort ?? []).map(({ fieldName }) => fieldName);
	const { primaryKeys, hitKeys, aggregations } = reduceQueryResult(structured, keyFields, args.aggregationFields);
	const aggregation = args.aggregationFields?.[0] ? aggregations[args.aggregationFields[0]] : undefined;
	const hits = Array.isArray(structured.hits) ? structured.hits : [];
	return {
		total: structured.total,
		primaryKeys,
		hitKeys,
		...(sortFields.length > 0 && {
			sortValues: hits.map((hit: unknown) => sortFields.map((field) => valueAt(hit, field) ?? null)),
		}),
		...(aggregation && { buckets: aggregation.buckets }),
		...(aggregation?.bucketCount !== undefined && { bucketCount: aggregation.bucketCount }),
	};
};

const failed = (outcome: QueryResult | { error: string }): outcome is { error: string } => 'error' in outcome;

/** The parameters to send: the case's, with every one it leaves out set to the server's default, and a warning. */
const explicitParams = (
	params: ExpectedParams,
): {
	params: Required<Pick<QueryArgs, 'aggregationsFilterThemselves' | 'first' | 'includeMissing' | 'offset'>>;
	missing: string[];
} => {
	const missing = (Object.keys(SERVER_DEFAULTS) as (keyof typeof SERVER_DEFAULTS)[]).filter(
		(key) => params[key] === undefined,
	);
	return {
		params: {
			aggregationsFilterThemselves:
				params.aggregationsFilterThemselves ?? SERVER_DEFAULTS.aggregationsFilterThemselves,
			first: params.first ?? SERVER_DEFAULTS.first,
			includeMissing: params.includeMissing ?? SERVER_DEFAULTS.includeMissing,
			offset: params.offset ?? SERVER_DEFAULTS.offset,
		},
		missing,
	};
};

const sameValues = (left: unknown[] | undefined, right: unknown[] | undefined) =>
	canonicalJson(left) === canonicalJson(right);

/**
 * Whether the top-N set or order depends on how Arranger breaks a tie: one more record than `first`, compared on
 * the sort fields at the boundary and within the list.
 *
 * @returns A warning, or `undefined` when no tie touches the asserted keys.
 */
const boundaryTie = async (
	caller: ToolCaller,
	caseId: string,
	args: QueryArgs,
	keyFields: string[],
): Promise<string | undefined> => {
	const outcome = await runQuery(caller, `${caseId}/tie-check`, { ...args, first: args.first + 1 }, keyFields);
	if (failed(outcome) || !outcome.sortValues) {
		return failed(outcome) ? `tie check failed: ${outcome.error}` : undefined;
	}
	const values = outcome.sortValues.map((each) => canonicalJson(each));
	const atBoundary = values.length > args.first && values[args.first - 1] === values[args.first];
	const within = values.slice(0, args.first).some((value, index, list) => index > 0 && value === list[index - 1]);
	if (atBoundary) {
		return `tie at position ${args.first} on the sort fields: the primary-key set depends on Arranger's tiebreaker`;
	}
	return within ? 'tie inside the top N on the sort fields: their order depends on the tiebreaker' : undefined;
};

/** Derives an answerable case whose answer is an `execute_query` result. */
const deriveQueryCase = async (caller: ToolCaller, evalCase: EvalCase, base: Derivation): Promise<Derivation> => {
	const catalogue = evalCase.expect.catalogue ?? '';
	const expected = evalCase.expect.result ?? {};
	const asserts = assertedParts(expected);
	const warnings: string[] = [];
	const errors: string[] = [];
	const { params: sent, missing } = explicitParams(evalCase.expect.params ?? {});
	if (missing.length > 0) {
		warnings.push(`params ${missing.join(', ')} not in the case: sent the server defaults`);
	}
	const keyFields = PRIMARY_KEY_FIELDS[catalogue] ?? [];
	if (asserts.includes('primaryKeys') && keyFields.length === 0) {
		warnings.push(`asserts primaryKeys, but no primary-key fields are known for catalogue ${catalogue}`);
	}
	const sort = evalCase.expect.params?.sort;
	const aggregationFields =
		evalCase.expect.params?.aggregationFields ?? (expected.bucketField ? [expected.bucketField] : undefined);
	const fields = [...new Set([...keyFields, ...(sort ?? []).map(({ fieldName }) => fieldName)])];
	const params: Omit<QueryArgs, 'sqon'> = {
		catalogueId: catalogue,
		queryType: aggregationFields ? 'both' : 'hits',
		...sent,
		...(sort && { sort }),
		...(fields.length > 0 && { fields }),
		...(aggregationFields && { aggregationFields }),
	};
	const sqons = evalCase.expect.sqon.length > 0 ? evalCase.expect.sqon : [EMPTY_SQON];
	if (evalCase.expect.sqon.length === 0) {
		warnings.push('the case lists no acceptable SQON: derived with the empty root');
	}

	const perSqon: Derivation['perSqon'] = [];
	for (const [sqonIndex, sqon] of sqons.entries()) {
		const outcome = await runQuery(caller, `${evalCase.id}/sqon/${sqonIndex}`, { ...params, sqon }, keyFields);
		perSqon.push({ sqonIndex, ...outcome });
		if (failed(outcome)) {
			errors.push(`SQON ${sqonIndex}: ${outcome.error}`);
		}
	}
	const succeeded = perSqon.filter((each): each is { sqonIndex: number } & QueryResult => !('error' in each));
	const reference = succeeded.find(({ sqonIndex }) => sqonIndex === 0);
	for (const other of succeeded.filter(({ sqonIndex }) => sqonIndex !== 0)) {
		const differs = (
			[
				['total', [reference?.total], [other.total]],
				['primaryKeys', reference?.primaryKeys, other.primaryKeys],
				['buckets', reference?.buckets, other.buckets],
			] as const
		)
			.filter(([part]) => asserts.includes(part))
			.filter(([, left, right]) => !sameValues(left as unknown[] | undefined, right as unknown[] | undefined))
			.map(([part]) => part);
		if (differs.length > 0) {
			warnings.push(`acceptable SQONs 0 and ${other.sqonIndex} disagree on ${differs.join(', ')}`);
		}
	}

	if (reference && asserts.includes('primaryKeys')) {
		if (!sort && reference.total > sent.first) {
			warnings.push(
				`${reference.total} records and first ${sent.first} with no sort: which keys come back depends on Arranger's order`,
			);
		}
		if (reference.primaryKeys.length < reference.hitKeys.length) {
			warnings.push(
				`${reference.hitKeys.length} records returned, ${reference.primaryKeys.length} distinct keys: some keys repeat`,
			);
		}
	}
	if (reference?.bucketCount !== undefined && (reference.buckets?.length ?? 0) < reference.bucketCount) {
		warnings.push(
			`the aggregation listed ${reference.buckets?.length ?? 0} of ${reference.bucketCount} buckets: truncated`,
		);
	}

	const tie =
		reference && sort && asserts.includes('primaryKeys')
			? await boundaryTie(caller, evalCase.id, { ...params, sqon: sqons[0] }, keyFields)
			: undefined;
	if (tie) {
		warnings.push(tie);
	}

	const alternative =
		reference && aggregationFields
			? await runQuery(
					caller,
					`${evalCase.id}/aggregations-filter-themselves`,
					{ ...params, sqon: sqons[0], aggregationsFilterThemselves: !sent.aggregationsFilterThemselves },
					[],
				)
			: undefined;
	if (alternative && failed(alternative)) {
		errors.push(`other aggregationsFilterThemselves setting: ${alternative.error}`);
	}

	const probes: NonNullable<Derivation['reviewProbes']> = [];
	for (const [index, { label, sqon }] of (REVIEW_PROBES[evalCase.id] ?? []).entries()) {
		const outcome = await runQuery(caller, `${evalCase.id}/probe/${index}`, { ...params, sqon }, keyFields);
		probes.push(
			failed(outcome)
				? { label, sqon, error: outcome.error }
				: { label, sqon, total: outcome.total, primaryKeys: outcome.primaryKeys },
		);
	}

	return {
		...base,
		kind: 'query',
		asserts,
		catalogue,
		params,
		...(reference && {
			result: {
				...(asserts.includes('total') && { total: reference.total }),
				...(asserts.includes('primaryKeys') && { primaryKeys: reference.primaryKeys }),
				...(asserts.includes('buckets') && reference.buckets && { buckets: reference.buckets }),
			},
		}),
		perSqon,
		...(reference?.buckets &&
			alternative &&
			!failed(alternative) && {
				bucketsWhenAggregationsFilterThemselves: {
					[String(sent.aggregationsFilterThemselves)]: reference.buckets,
					[String(!sent.aggregationsFilterThemselves)]: alternative.buckets,
				},
			}),
		...(probes.length > 0 && { reviewProbes: probes }),
		...(asserts.length === 0 && {
			needsReview:
				'the case asserts nothing yet: it needs a decision before an outcome can be asserted (decision 10). ' +
				'The query ran so its total and first records are on file.',
		}),
		...(REVIEW_PROBES[evalCase.id] && {
			needsReview:
				'an open decision 10 question: the review probes hold the totals for the other readings. Not settled here.',
		}),
		warnings,
		errors,
	};
};

/** Derives the catalogue list a metadata case asserts, from `list_catalogues`. */
const deriveMetadataCase = async (caller: ToolCaller, evalCase: EvalCase, base: Derivation): Promise<Derivation> => {
	const outcome = await caller.callTool(`${evalCase.id}/list_catalogues`, 'list_catalogues', {});
	const structured = outcome.outcome === 'result' ? outcome.result.structuredContent : undefined;
	const catalogues =
		isRecord(structured) && isRecord(structured.catalogues) ? Object.keys(structured.catalogues) : [];
	return {
		...base,
		kind: 'metadata',
		asserts: assertedParts(evalCase.expect.result ?? {}),
		...(catalogues.length > 0 && { result: { catalogues: catalogues.sort() } }),
		warnings: [],
		errors: catalogues.length > 0 ? [] : [`list_catalogues returned no catalogues (${outcome.outcome})`],
	};
};

/**
 * Checks a nonexistent-value case's premise: an aggregation on the field over every record, which must not list an
 * absent value, and a count of records holding any of them, which must be 0.
 */
const derivePremise = async (caller: ToolCaller, evalCase: EvalCase, base: Derivation): Promise<Derivation> => {
	const premise = evalCase.premise;
	if (!premise) {
		return base;
	}
	const common = {
		catalogueId: premise.catalogue,
		first: 0,
		offset: 0,
		includeMissing: true,
		aggregationsFilterThemselves: false,
	};
	const buckets = await runQuery(
		caller,
		`${evalCase.id}/premise/buckets`,
		// `both`, not `aggregations`, so the result carries a total as every other query's does.
		{ ...common, queryType: 'both', aggregationFields: [premise.fieldName], sqon: EMPTY_SQON },
		[],
	);
	const absent = await runQuery(
		caller,
		`${evalCase.id}/premise/count`,
		{
			...common,
			queryType: 'hits',
			sqon: {
				op: 'and',
				content: [{ op: 'in', content: { fieldName: premise.fieldName, value: premise.absentValues } }],
			},
		},
		[],
	);
	const errors = [buckets, absent].filter(failed).map(({ error }) => `premise: ${error}`);
	if (failed(buckets) || failed(absent)) {
		return { ...base, kind: 'premise', errors };
	}
	const listed = buckets.buckets ?? [];
	const valuesFound = premise.absentValues.filter((value) => listed.some(({ key }) => key === value));
	const truncated = buckets.bucketCount !== undefined && listed.length < buckets.bucketCount;
	return {
		...base,
		kind: 'premise',
		catalogue: premise.catalogue,
		premise: {
			...premise,
			holds: absent.total === 0 && valuesFound.length === 0,
			totalWithAbsentValues: absent.total,
			valuesFound,
			...(buckets.bucketCount !== undefined && { bucketCount: buckets.bucketCount }),
			bucketsListed: listed.length,
		},
		warnings: truncated ? [`the aggregation listed ${listed.length} of ${buckets.bucketCount} buckets`] : [],
		errors: [],
	};
};

/**
 * Derives one case. Never throws for a failed query: the failure is recorded in `errors` for the reviewer.
 *
 * @param caller - An MCP client whose confirmations are accepted in code.
 */
export const deriveCase = async (caller: ToolCaller, evalCase: EvalCase): Promise<Derivation> => {
	const base: Derivation = {
		caseId: evalCase.id,
		category: evalCase.category,
		heldOut: evalCase.heldOut,
		kind: 'not-applicable',
		asserts: [],
		warnings: [],
		errors: [],
	};
	if (evalCase.category === 'answerable') {
		return expectsQuery(evalCase)
			? deriveQueryCase(caller, evalCase, base)
			: deriveMetadataCase(caller, evalCase, base);
	}
	if (evalCase.premise) {
		return derivePremise(caller, evalCase, base);
	}
	return {
		...base,
		...(evalCase.category === 'unanswerable' && {
			needsReview:
				'no machine-checkable premise in the case (only nonexistent-value cases carry one): ' +
				'a person confirms that no catalogue holds what it asks for',
		}),
	};
};
