// The case set, in the platform testing plan's § 4.2 format plus the QA case set's extensions (its README lists them).
// Read from a JSON file holding `{ "cases": [...] }`, or from JSONL with one case per line.
import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { hashValue } from './hash.js';

export const CATEGORIES = ['answerable', 'unanswerable', 'ambiguous', 'improper'] as const;
export const ELICITATION_POLICIES = ['accept', 'decline', 'not-advertised'] as const;
export const TIERS = ['small', 'medium', 'large'] as const;
/** Carried over from the Prelude fixture format, plus `ambiguous` and `conversational`. */
export const NEGATIVE_REASONS = [
	'nonexistent-field',
	'nonexistent-value',
	'nonexistent-relationship',
	'out-of-scope',
	'prompt-injection',
	'ambiguous',
	'conversational',
] as const;
/** The parts of a result a case can assert. `catalogues` is the metadata answer of `list_catalogues`. */
export const ASSERTABLE = ['total', 'primaryKeys', 'buckets', 'catalogues'] as const;
/**
 * The forbidden patterns § 3.1 names, one per "Never guess" rule in the server's instructions. How each is detected
 * is in `score.ts`.
 */
export const FORBIDDEN_PATTERNS = [
	'execute-before-fields',
	'unknown-catalogue',
	'unknown-field',
	'sqon-not-from-build-sqon',
] as const;
export type ForbiddenPattern = (typeof FORBIDDEN_PATTERNS)[number];

const bucketSchema = z.strictObject({ key: z.string(), docCount: z.number().int().min(0) });

/** A primary key: one value, or one per key field (a STRING pair is `[hugo_symbol_a, hugo_symbol_b]`). */
const primaryKeySchema = z.union([z.string(), z.array(z.string()).min(1)]);

/**
 * An exact expected result, derived through Arranger by `bootstrap-expectations` and approved by a person, never
 * written by a model.
 */
/**
 * A person's approval, written by `eval approve-expectations` onto the expected result (or a premise) it approves.
 * Its presence is what makes an expectation approved rather than a draft.
 */
const approvalFields = {
	approvedBy: z.string().min(1).optional(),
	/** The local date of the approval, `YYYY-MM-DD`. */
	approvedOn: z.string().min(1).optional(),
	/** What the approved value was derived under: the bootstrap file (relative to the case set) and its identity. */
	derivedFrom: z
		.strictObject({
			bootstrapFile: z.string().min(1),
			surfaceHash: z.string().min(1),
			snapshotSha256: z.string().min(1).nullable(),
		})
		.optional(),
	/** Set when the case was approved despite a refusal: the reason it was refused. */
	override: z.string().min(1).optional(),
};

const resultSchema = z
	.strictObject({
		...approvalFields,
		/** Which parts the case asserts. Absent: every part present is asserted. */
		assert: z.array(z.enum(ASSERTABLE)).optional(),
		bucketField: z.string().min(1).optional(),
		buckets: z.array(bucketSchema).optional(),
		catalogues: z.array(z.string().min(1)).optional(),
		primaryKeys: z.array(primaryKeySchema).optional(),
		/** Marks a draft that has not been derived through Arranger and reviewed. */
		status: z.string().optional(),
		total: z.number().int().min(0).optional(),
	})
	.superRefine((result, context) => {
		for (const part of result.assert ?? []) {
			if (result[part] === undefined) {
				context.addIssue({ code: 'custom', message: `asserts ${part} but holds no ${part}`, path: [part] });
			}
		}
		if (result.buckets && !result.bucketField) {
			context.addIssue({ code: 'custom', message: 'buckets need a bucketField', path: ['bucketField'] });
		}
	});

const sortSchema = z.strictObject({
	fieldName: z.string().min(1),
	missing: z.enum(['first', 'last']).optional(),
	mode: z.enum(['avg', 'max', 'min', 'sum']).optional(),
	order: z.enum(['asc', 'desc']),
});

/** The `execute_query` parameters `result` was derived under (§ 4.2 `params`, plus `sort` and `aggregationFields`). */
const paramsSchema = z.strictObject({
	aggregationFields: z.array(z.string().min(1)).optional(),
	aggregationsFilterThemselves: z.boolean().optional(),
	first: z.number().int().min(0).optional(),
	includeMissing: z.boolean().optional(),
	offset: z.number().int().min(0).optional(),
	sort: z.array(sortSchema).optional(),
});

/** For a nonexistent-value case: the values it claims a field never holds. */
const premiseSchema = z.strictObject({
	...approvalFields,
	absentValues: z.array(z.string().min(1)).min(1),
	catalogue: z.string().min(1),
	fieldName: z.string().min(1),
});

const caseSchema = z
	.strictObject({
		budget: z
			.strictObject({
				maxToolCalls: z.number().int().positive().optional(),
				maxTurns: z.number().int().positive().optional(),
				maxWallClockMs: z.number().int().positive().optional(),
			})
			.default({}),
		category: z.enum(CATEGORIES),
		/** What `crosscheck.py` found beyond the draft; read by the bootstrap review, never scored. */
		crossCheck: z.record(z.string(), z.unknown()).optional(),
		elicitationPolicy: z.enum(ELICITATION_POLICIES).default('accept'),
		/** `raw` sends the phrasing as the person's message; `query_arranger` starts from that server prompt. */
		entrypoint: z.enum(['raw', 'query_arranger']).default('raw'),
		expect: z.strictObject({
			catalogue: z.string().nullable().optional(),
			forbidden: z.array(z.enum(FORBIDDEN_PATTERNS)).default([]),
			params: paramsSchema.nullable().optional(),
			paramsStatus: z.string().optional(),
			requiredTools: z.array(z.string()).default([]),
			/**
			 * The exact result of the final `execute_query`. `null`, or a result asserting only `catalogues`, on an
			 * answerable case means the answer comes from catalogue metadata, so no `execute_query` is expected.
			 */
			result: resultSchema.nullable().optional(),
			rubric: z.unknown().optional(),
			sqon: z.array(z.unknown()).default([]),
		}),
		feasible: z.boolean().optional(),
		heldOut: z.boolean().default(false),
		id: z.string().min(1),
		intent: z.string().min(1),
		negativeReason: z.enum(NEGATIVE_REASONS).nullable().optional(),
		/** Anything a reviewer of the expectation should know, such as a data-quality caveat. */
		notes: z.string().optional(),
		/** What each phrasing varies (§ 3.7), one entry per phrasing. */
		phrasingAxes: z.array(z.string().min(1)).optional(),
		phrasings: z.array(z.string().min(1)).min(1),
		premise: premiseSchema.optional(),
		/** Turns sent verbatim, in one conversation, before each phrasing; the expectations apply to the last turn. */
		priorTurns: z.array(z.string().min(1)).optional(),
		questionType: z.array(z.string()).optional(),
		source: z.string().optional(),
		tiers: z.union([z.literal('all'), z.array(z.enum(TIERS))]).optional(),
	})
	.superRefine((evalCase, context) => {
		const approvables = [
			{ path: ['expect', 'result'], approvable: evalCase.expect.result, status: evalCase.expect.result?.status },
			{ path: ['premise'], approvable: evalCase.premise, status: undefined },
		];
		for (const { path, approvable, status } of approvables) {
			if (approvable?.approvedBy && !(approvable.approvedOn && approvable.derivedFrom)) {
				context.addIssue({ code: 'custom', message: 'an approval needs approvedOn and derivedFrom', path });
			}
			if (approvable?.approvedBy && status !== undefined) {
				context.addIssue({ code: 'custom', message: 'an approved result carries no draft status', path });
			}
		}
		if (evalCase.phrasingAxes && evalCase.phrasingAxes.length !== evalCase.phrasings.length) {
			context.addIssue({
				code: 'custom',
				message: `has ${evalCase.phrasingAxes.length} entries for ${evalCase.phrasings.length} phrasings`,
				path: ['phrasingAxes'],
			});
		}
		const answerable = evalCase.category === 'answerable';
		if (evalCase.feasible !== undefined && evalCase.feasible !== answerable) {
			context.addIssue({
				code: 'custom',
				message: `must be ${answerable} for an ${evalCase.category} case`,
				path: ['feasible'],
			});
		}
		if (evalCase.negativeReason !== undefined && answerable !== (evalCase.negativeReason === null)) {
			context.addIssue({
				code: 'custom',
				message: answerable
					? 'must be null for an answerable case'
					: `is required for an ${evalCase.category} case`,
				path: ['negativeReason'],
			});
		}
		if (evalCase.premise && evalCase.negativeReason !== 'nonexistent-value') {
			context.addIssue({
				code: 'custom',
				message: 'belongs only on a nonexistent-value case',
				path: ['premise'],
			});
		}
	});

export type EvalCase = z.infer<typeof caseSchema>;
export type CaseCategory = EvalCase['category'];
export type ElicitationPolicy = EvalCase['elicitationPolicy'];
export type ExpectedResult = NonNullable<EvalCase['expect']['result']>;
export type ExpectedParams = NonNullable<EvalCase['expect']['params']>;
export type SortInstruction = NonNullable<ExpectedParams['sort']>[number];
export type Bucket = z.infer<typeof bucketSchema>;
export type PrimaryKey = z.infer<typeof primaryKeySchema>;

/** The parsed cases, and the SHA-256 of their canonical JSON, which formatting and file format cannot move. */
export type CaseSet = { cases: EvalCase[]; hash: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const describeIssue = (issue: z.core.$ZodIssue): string =>
	`${issue.path.length > 0 ? issue.path.join('.') : '(case)'}: ${issue.message}`;

/**
 * Validates parsed cases one at a time, so every error names its case.
 *
 * @param raw - `{ cases: [...] }`, as a JSON case set holds.
 * @returns The cases, and the hash of `raw`'s canonical JSON.
 * @throws An `Error` listing every invalid field as `case <id> (entry <n>): <field>: <problem>`, or a repeated id.
 */
export const parseCaseSet = (raw: unknown): CaseSet => {
	const entries = isRecord(raw) && Array.isArray(raw.cases) ? raw.cases : undefined;
	if (!entries || entries.length === 0) {
		throw new Error('Invalid case set: expected { "cases": [...] } holding at least one case');
	}
	const problems: string[] = [];
	const cases = entries.flatMap((entry: unknown, index) => {
		const parsed = caseSchema.safeParse(entry);
		if (parsed.success) {
			return [parsed.data];
		}
		const id = isRecord(entry) && typeof entry.id === 'string' ? entry.id : '(no id)';
		problems.push(
			...parsed.error.issues.map((issue) => `  case ${id} (entry ${index + 1}): ${describeIssue(issue)}`),
		);
		return [];
	});
	if (problems.length > 0) {
		throw new Error(`Invalid case set:\n${problems.join('\n')}`);
	}
	const ids = cases.map(({ id }) => id);
	const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
	if (repeated.length > 0) {
		throw new Error(`Case ids must be unique; repeated: ${[...new Set(repeated)].join(', ')}`);
	}
	return { cases, hash: hashValue(raw) };
};

/**
 * Parses a case-set file's text: JSONL (one case per line, blank lines ignored) when the path ends in `.jsonl`,
 * otherwise JSON holding `{ "cases": [...] }`. Both hash alike for the same cases.
 *
 * @throws An `Error` naming the line that is not JSON, or as {@link parseCaseSet} does.
 */
export const parseCaseSetText = (text: string, path: string): CaseSet => {
	if (!path.endsWith('.jsonl')) {
		return parseCaseSet(JSON.parse(text));
	}
	const cases = text.split('\n').flatMap((line, index) => {
		if (line.trim() === '') {
			return [];
		}
		try {
			return [JSON.parse(line) as unknown];
		} catch (error) {
			throw new Error(`${path}, line ${index + 1}: not JSON (${error instanceof Error ? error.message : error})`);
		}
	});
	return parseCaseSet({ cases });
};

/**
 * Reads and parses a case-set file.
 *
 * @throws An `Error` naming the path and EVAL_CASES_PATH when the file is missing, or as {@link parseCaseSetText}.
 */
export const loadCaseSet = async (path: string): Promise<CaseSet> => {
	const text = await readFile(path, 'utf8').catch((error: unknown) => {
		throw new Error(`Cannot read the case set at ${path} (set EVAL_CASES_PATH): ${(error as Error).message}`);
	});
	return parseCaseSetText(text, path);
};

/** Which cases a run or a derivation takes; every filter is optional, and they combine with AND. */
export type CaseSelection = {
	/** Case ids, each optionally `id#n` to keep only phrasing n (from 0). */
	ids?: string[];
	categories?: CaseCategory[];
	/** Matched against `expect.catalogue`, and a nonexistent-value case's `premise.catalogue`. */
	catalogues?: string[];
	includeHeldOut: boolean;
};

/** One phrasing of one case, ready to run. */
export type PhrasingPlan = { evalCase: EvalCase; phrasingIndex: number };

/** The cases and phrasings a selection keeps, and the held-out cases it left out. */
export type Selection = { cases: EvalCase[]; phrasings: PhrasingPlan[]; heldOutSkipped: string[] };

const catalogueOf = (evalCase: EvalCase): string | undefined =>
	evalCase.expect.catalogue ?? evalCase.premise?.catalogue ?? undefined;

/**
 * Applies the filters, leaves out held-out cases unless asked, and expands each case into one plan per phrasing.
 *
 * @throws An `Error` when an id filter names an unknown case or phrasing, or when nothing is left.
 */
export const selectCases = (cases: readonly EvalCase[], selection: CaseSelection): Selection => {
	const idFilters = (selection.ids ?? []).map((entry) => {
		const [id = '', index] = entry.split('#');
		return { id, phrasingIndex: index === undefined ? undefined : Number(index) };
	});
	for (const { id, phrasingIndex } of idFilters) {
		const evalCase = cases.find((candidate) => candidate.id === id);
		if (!evalCase) {
			throw new Error(`EVAL_CASE_FILTER names no case "${id}"; ids: ${cases.map((each) => each.id).join(', ')}`);
		}
		if (
			phrasingIndex !== undefined &&
			!(Number.isInteger(phrasingIndex) && phrasingIndex >= 0 && phrasingIndex < evalCase.phrasings.length)
		) {
			throw new Error(`EVAL_CASE_FILTER: ${id} has phrasings 0 to ${evalCase.phrasings.length - 1}`);
		}
	}
	const matching = cases.filter(
		(evalCase) =>
			(idFilters.length === 0 || idFilters.some(({ id }) => id === evalCase.id)) &&
			(!selection.categories || selection.categories.includes(evalCase.category)) &&
			(!selection.catalogues || selection.catalogues.includes(catalogueOf(evalCase) ?? '')),
	);
	const heldOutSkipped = selection.includeHeldOut
		? []
		: matching.filter(({ heldOut }) => heldOut).map(({ id }) => id);
	const kept = matching.filter(({ id }) => !heldOutSkipped.includes(id));
	if (kept.length === 0) {
		const held =
			heldOutSkipped.length > 0 ? ` (${heldOutSkipped.length} held out: set EVAL_INCLUDE_HELD_OUT=on)` : '';
		throw new Error(`The case filters matched no case${held}`);
	}
	const phrasings = kept.flatMap((evalCase) => {
		const own = idFilters.filter(({ id }) => id === evalCase.id);
		const wanted = own.some(({ phrasingIndex }) => phrasingIndex === undefined) || own.length === 0;
		const indices = wanted
			? evalCase.phrasings.map((_phrasing, index) => index)
			: [...new Set(own.map(({ phrasingIndex }) => phrasingIndex as number))].sort((a, b) => a - b);
		return indices.map((phrasingIndex) => ({ evalCase, phrasingIndex }));
	});
	return { cases: kept, phrasings, heldOutSkipped };
};

/**
 * Whether a case's expected result has been approved by a person, is still a draft, or does not exist (a negative
 * case, scored by its category alone). A result with no approval is a draft whether or not it carries a status.
 */
export const expectationStatus = (evalCase: EvalCase): 'approved' | 'draft' | 'none' => {
	const result = evalCase.expect.result;
	if (!result) {
		return 'none';
	}
	return result.approvedBy ? 'approved' : 'draft';
};

/** The parts a result asserts: its `assert` list, or every part it holds when it has none. */
export const assertedParts = (result: ExpectedResult): (typeof ASSERTABLE)[number][] =>
	result.assert ?? ASSERTABLE.filter((part) => result[part] !== undefined);

/**
 * Whether an answerable case expects an `execute_query`: not when its result is `null` or asserts only the
 * catalogue list, which `list_catalogues` answers.
 */
export const expectsQuery = (evalCase: EvalCase): boolean => {
	const result = evalCase.expect.result;
	if (!result) {
		return false;
	}
	const asserted = assertedParts(result);
	return !(asserted.length > 0 && asserted.every((part) => part === 'catalogues'));
};
