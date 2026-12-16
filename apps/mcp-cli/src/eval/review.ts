// `bootstrap-expectations`, the review: each derivation compared with the case's stored draft (computed from the CSVs
// by `crosscheck.py`), and a report for the person who approves the expectations. Disagreements come first.
import { type Derivation } from './bootstrap.js';
import { type Bucket, type EvalCase, type PrimaryKey } from './cases.js';
import { canonicalJson } from './hash.js';

/** One compared part of a case's result. */
export type PartComparison = {
	part: string;
	agree: boolean;
	arranger: string;
	draft: string;
	/** Where they differ, in words; empty when they agree. */
	detail?: string;
	/** The likely cause of a disagreement: loading, Arranger (or its MCP server), or the case itself. */
	reason?: string;
	/** A part the case does not assert, compared with `crossCheck` only. */
	crossCheckOnly?: boolean;
};

export const VERDICTS = ['disagree', 'error', 'review', 'agree', 'not-applicable'] as const;

/** A case's comparison, with the verdict that decides where the report lists it. */
export type CaseReview = {
	caseId: string;
	category: EvalCase['category'];
	heldOut: boolean;
	verdict: (typeof VERDICTS)[number];
	parts: PartComparison[];
	notes: string[];
};

const keyText = (key: PrimaryKey) => (Array.isArray(key) ? key.join('–') : key);

const listText = (values: string[], limit = 12) =>
	values.length > limit ? `${values.slice(0, limit).join(', ')}, … (${values.length})` : values.join(', ');

const bucketMap = (buckets: Bucket[]) => new Map(buckets.map(({ key, docCount }) => [key, docCount]));

const bucketsText = (buckets: Bucket[] | undefined) =>
	buckets
		? `${buckets.length} buckets: ${listText(
				buckets.map(({ key, docCount }) => `${key} ${docCount}`),
				6,
			)}`
		: 'none';

/** Compares two bucket lists as key-to-count maps: their order is not part of the assertion. */
export const compareBuckets = (arranger: Bucket[] | undefined, draft: Bucket[] | undefined): string | undefined => {
	const left = bucketMap(arranger ?? []);
	const right = bucketMap(draft ?? []);
	const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
	const differing = keys
		.filter((key) => left.get(key) !== right.get(key))
		.map((key) => `${key}: ${left.get(key) ?? 'absent'} against ${right.get(key) ?? 'absent'}`);
	return differing.length > 0 ? `differ on ${listText(differing, 8)}` : undefined;
};

/** Compares primary keys: in order for a sorted top-N case, as a set otherwise. */
export const comparePrimaryKeys = (
	arranger: PrimaryKey[] | undefined,
	draft: PrimaryKey[] | undefined,
	ordered: boolean,
): string | undefined => {
	const left = (arranger ?? []).map((key) => canonicalJson(key));
	const right = (draft ?? []).map((key) => canonicalJson(key));
	const onlyArranger = left.filter((key) => !right.includes(key));
	const onlyDraft = right.filter((key) => !left.includes(key));
	const show = (keys: string[]) => listText(keys.map((key) => keyText(JSON.parse(key) as PrimaryKey)));
	if (onlyArranger.length > 0 || onlyDraft.length > 0) {
		return [
			onlyArranger.length > 0 && `only from Arranger: ${show(onlyArranger)}`,
			onlyDraft.length > 0 && `only in the draft: ${show(onlyDraft)}`,
		]
			.filter(Boolean)
			.join('; ');
	}
	if (left.length !== right.length) {
		return `${left.length} keys against ${right.length}`;
	}
	return ordered && left.join() !== right.join() ? 'same keys in a different order' : undefined;
};

const reasonForTotal = (derivation: Derivation): string =>
	derivation.warnings.some((warning) => warning.startsWith('acceptable SQONs'))
		? 'the case: its acceptable SQONs select different records on the index'
		: 'loading (the index holds a different set of matching records from the CSVs), or a SQON operator Elasticsearch ' +
			'evaluates differently from the cross-check; check the field mapping and blank values';

const reasonForKeys = (derivation: Derivation, detail: string, ordered: boolean): string => {
	if (derivation.warnings.some((warning) => warning.startsWith('tie'))) {
		return "Arranger: a tie on the sort field, broken differently from the cross-check's key order";
	}
	if (!ordered && derivation.warnings.some((warning) => warning.includes('with no sort'))) {
		return "the case: more records than first and no sort, so which keys come back depends on Arranger's order";
	}
	return detail === 'same keys in a different order'
		? 'Arranger: sort semantics (such as missing values or field type) order the records differently'
		: 'loading, or the case (check the SQON and the primary-key field)';
};

const reasonForBuckets = (derivation: Derivation, detail: string): string => {
	if (derivation.warnings.some((warning) => warning.includes('truncated'))) {
		return 'Arranger: the aggregation returned fewer buckets than the field has';
	}
	if (detail.includes('__missing__')) {
		return "Arranger: its bucket for records missing the field differs from the cross-check's";
	}
	return 'loading, or the aggregation setting (aggregationsFilterThemselves) the draft assumed';
};

const reasonForCatalogues = (extra: string[], missing: string[]): string =>
	extra.includes('fixture')
		? 'Arranger MCP server: list_catalogues shows fixture, which ARRANGER_CATALOGUES leaves out (known finding 04); ' +
			'a real finding, not a wrong expectation'
		: `catalogue configuration: ${[...extra.map((id) => `+${id}`), ...missing.map((id) => `-${id}`)].join(', ')}`;

/** The parts `crossCheck` holds beyond the draft: each acceptable SQON's total, and buckets under both settings. */
const crossCheckParts = (derivation: Derivation, evalCase: EvalCase): PartComparison[] => {
	const crossCheck = evalCase.crossCheck ?? {};
	const totals = Array.isArray(crossCheck.totalsByAcceptableSqon)
		? (crossCheck.totalsByAcceptableSqon as unknown[])
		: [];
	const sqonParts = (derivation.perSqon ?? [])
		.filter(({ sqonIndex }) => sqonIndex > 0 && sqonIndex < totals.length)
		.map((each) => {
			const arranger = 'error' in each ? `error: ${each.error}` : String(each.total);
			const agree = arranger === String(totals[each.sqonIndex]);
			return {
				part: `total, acceptable SQON ${each.sqonIndex}`,
				agree,
				arranger,
				draft: String(totals[each.sqonIndex]),
				crossCheckOnly: true,
				...(!agree && { reason: reasonForTotal(derivation) }),
			};
		});
	const draftBuckets = crossCheck.bucketsWhenAggregationsFilterThemselves as Record<string, Bucket[]> | undefined;
	const sent = String(derivation.params?.aggregationsFilterThemselves);
	const other = sent === 'true' ? 'false' : 'true';
	const derivedOther = derivation.bucketsWhenAggregationsFilterThemselves?.[other as 'true' | 'false'];
	const bucketPart =
		draftBuckets?.[other] && derivedOther
			? (() => {
					const detail = compareBuckets(derivedOther, draftBuckets[other]);
					return [
						{
							part: `buckets with aggregationsFilterThemselves ${other} (not asserted)`,
							agree: !detail,
							arranger: bucketsText(derivedOther),
							draft: bucketsText(draftBuckets[other]),
							crossCheckOnly: true,
							...(detail && { detail, reason: reasonForBuckets(derivation, detail) }),
						},
					];
				})()
			: [];
	return [...sqonParts, ...bucketPart];
};

const queryParts = (derivation: Derivation, evalCase: EvalCase): PartComparison[] => {
	const draft = evalCase.expect.result ?? {};
	const derived = derivation.result ?? {};
	const ordered = Boolean(evalCase.expect.params?.sort?.length);
	const parts: PartComparison[] = [];
	if (derivation.asserts.includes('total')) {
		const agree = derived.total === draft.total;
		parts.push({
			part: 'total',
			agree,
			arranger: String(derived.total ?? 'none'),
			draft: String(draft.total ?? 'none'),
			...(!agree && { reason: reasonForTotal(derivation) }),
		});
	}
	if (derivation.asserts.includes('primaryKeys')) {
		const detail = comparePrimaryKeys(derived.primaryKeys, draft.primaryKeys, ordered);
		parts.push({
			part: ordered ? 'primaryKeys (in order)' : 'primaryKeys (as a set)',
			agree: !detail,
			// A set is shown sorted, as the draft's is, so the two read side by side.
			arranger: listText(
				ordered ? (derived.primaryKeys ?? []).map(keyText) : (derived.primaryKeys ?? []).map(keyText).sort(),
			),
			draft: listText((draft.primaryKeys ?? []).map(keyText)),
			...(detail && { detail, reason: reasonForKeys(derivation, detail, ordered) }),
		});
	}
	if (derivation.asserts.includes('buckets')) {
		const detail = compareBuckets(derived.buckets, draft.buckets);
		parts.push({
			part: `buckets on ${draft.bucketField ?? '?'}`,
			agree: !detail,
			arranger: bucketsText(derived.buckets),
			draft: bucketsText(draft.buckets),
			...(detail && { detail, reason: reasonForBuckets(derivation, detail) }),
		});
	}
	return [...parts, ...crossCheckParts(derivation, evalCase)];
};

const premiseParts = (derivation: Derivation): PartComparison[] => {
	const premise = derivation.premise;
	if (!premise) {
		return [];
	}
	return [
		{
			part: `premise: ${premise.fieldName} never holds ${premise.absentValues.join(', ')}`,
			agree: premise.holds,
			arranger: premise.holds
				? `holds: no record holds them (${premise.bucketsListed} values of the field listed)`
				: `fails: ${premise.totalWithAbsentValues} records; found ${premise.valuesFound.join(', ') || 'none as buckets'}`,
			draft: 'holds (crosscheck.py)',
			...(!premise.holds && { reason: 'loading, or the case: the value exists on the index' }),
		},
	];
};

const catalogueParts = (derivation: Derivation, evalCase: EvalCase): PartComparison[] => {
	const derived = derivation.result?.catalogues ?? [];
	const draft = evalCase.expect.result?.catalogues ?? [];
	const extra = derived.filter((id) => !draft.includes(id));
	const missing = draft.filter((id) => !derived.includes(id));
	const agree = extra.length === 0 && missing.length === 0;
	return [
		{
			part: 'catalogues (as a set)',
			agree,
			arranger: derived.join(', '),
			draft: draft.join(', '),
			...(!agree && {
				detail: [
					extra.length > 0 && `extra: ${extra.join(', ')}`,
					missing.length > 0 && `missing: ${missing.join(', ')}`,
				]
					.filter(Boolean)
					.join('; '),
				reason: reasonForCatalogues(extra, missing),
			}),
		},
	];
};

/** What the first acceptable SQON returned, for a case that asserts nothing yet. */
const referenceNotes = (derivation: Derivation): string[] =>
	(derivation.perSqon ?? [])
		.filter(({ sqonIndex }) => sqonIndex === 0)
		.map((each) =>
			'error' in each
				? `Acceptable SQON 0: error: ${each.error}`
				: `Acceptable SQON 0, with the case's params: total ${each.total}; first keys ${listText(each.primaryKeys.map(keyText), 6)}`,
		);

/**
 * Compares one derivation with its case's stored draft.
 *
 * @returns The review, whose verdict is `error` when a query failed, `disagree` when any compared part differs,
 * `review` when there is nothing to compare or an open question remains, and otherwise `agree` or `not-applicable`.
 */
export const reviewCase = (derivation: Derivation, evalCase: EvalCase): CaseReview => {
	const parts =
		derivation.kind === 'query'
			? queryParts(derivation, evalCase)
			: derivation.kind === 'metadata'
				? derivation.asserts.includes('catalogues')
					? catalogueParts(derivation, evalCase)
					: []
				: derivation.kind === 'premise'
					? premiseParts(derivation)
					: [];
	const notes = [
		...(derivation.needsReview ? [`Needs review: ${derivation.needsReview}`] : []),
		...(derivation.kind === 'query' && derivation.asserts.length === 0 ? referenceNotes(derivation) : []),
		...(derivation.kind === 'premise'
			? [
					'Open (decision 10, open item 5): whether this case may require no execute_query while the model ' +
						'cannot see valid values. The premise itself is checked here.',
				]
			: []),
		...(derivation.reviewProbes ?? []).map(
			({ label, total, primaryKeys, error }) =>
				`Review probe, ${label}: ${error ? `error: ${error}` : `total ${total}; the ${primaryKeys?.length ?? 0} distinct keys returned: ${listText((primaryKeys ?? []).map(keyText), 6)}`}`,
		),
		...derivation.errors.map((error) => `Error: ${error}`),
		...derivation.warnings.map((warning) => `Warning: ${warning}`),
	];
	const verdict: CaseReview['verdict'] =
		derivation.errors.length > 0
			? 'error'
			: parts.some(({ agree }) => !agree)
				? 'disagree'
				: parts.length === 0
					? derivation.needsReview
						? 'review'
						: 'not-applicable'
					: (derivation.kind === 'query' && derivation.asserts.length === 0) || derivation.needsReview
						? 'review'
						: 'agree';
	return { caseId: evalCase.id, category: evalCase.category, heldOut: evalCase.heldOut, verdict, parts, notes };
};

const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

const heading = (review: CaseReview) =>
	`### \`${review.caseId}\` (${review.category}${review.heldOut ? ', held out' : ''})`;

const partTable = (parts: PartComparison[], withReason: boolean): string[] => [
	withReason
		? '| Part | Agrees | Arranger, through MCP | Draft, from the CSVs | Where they differ | Likely reason |'
		: '| Part | Arranger, through MCP | Draft, from the CSVs |',
	withReason ? '|---|---|---|---|---|---|' : '|---|---|---|',
	...parts.map((part) =>
		withReason
			? `| ${cell(part.part)} | ${part.agree ? 'yes' : '**no**'} | ${cell(part.arranger)} | ${cell(part.draft)} | ` +
				`${cell(part.detail ?? '')} | ${cell(part.reason ?? '')} |`
			: `| ${cell(part.part)} | ${cell(part.arranger)} | ${cell(part.draft)} |`,
	),
];

/** The identity a report and every bootstrap line carry. */
export type BootstrapIdentity = {
	derivedAt: string;
	/** The local calendar date the file names carry. */
	derivedOn: string;
	server: { url: string; name: string | null; version: string | null; surfaceHash: string };
	/** Paths relative to the output folder, so the files name no machine's layout. `images` is absent in older files. */
	testbed: { snapshotPath: string; snapshotSha256: string | null; images?: Record<string, string> };
	caseSet: { path: string; sha256: string };
};

/**
 * Renders the review report, disagreements first.
 *
 * @param resultsFile - The bootstrap file's name, for the report to point at.
 */
export const renderReview = (reviews: CaseReview[], identity: BootstrapIdentity, resultsFile: string): string => {
	const count = (verdict: CaseReview['verdict']) => reviews.filter((review) => review.verdict === verdict).length;
	const of = (verdicts: CaseReview['verdict'][]) => reviews.filter((review) => verdicts.includes(review.verdict));
	const section = (title: string, intro: string, selected: CaseReview[], withReason: boolean) =>
		selected.length === 0
			? []
			: [
					`## ${title}`,
					'',
					intro,
					'',
					...selected.flatMap((review) => [
						heading(review),
						'',
						...(review.parts.length > 0 ? [...partTable(review.parts, withReason), ''] : []),
						...review.notes.map((note) => `- ${note}`),
						...(review.notes.length > 0 ? [''] : []),
					]),
				];
	const { server, testbed, caseSet } = identity;
	return [
		`# Bootstrap review, ${identity.derivedOn}`,
		'',
		"Generated by `mcp-cli eval bootstrap-expectations`. Each case's acceptable SQONs ran through the MCP server's " +
			"`execute_query` with the case's `params`; no model was involved. Each result is compared with the case's " +
			'stored draft, which `crosscheck.py` computed from the CSVs. **Nothing here is approved:** a person reviews ' +
			'each case, and a later, separate step copies approved results into `cases.jsonl`.',
		'',
		`- Results: \`${resultsFile}\``,
		`- Server: ${server.name ?? '?'} ${server.version ?? '?'} at ${server.url}, MCP surface hash \`${server.surfaceHash.slice(0, 12)}\``,
		`- Test bed: snapshot \`${testbed.snapshotPath}\`, SHA-256 \`${testbed.snapshotSha256?.slice(0, 16) ?? 'not found'}\``,
		`- Case set: \`${caseSet.path}\`, SHA-256 \`${caseSet.sha256.slice(0, 16)}\``,
		`- Derived: ${identity.derivedAt}`,
		'',
		`**${reviews.length} cases: ${count('agree')} agree, ${count('disagree')} disagree, ${count('error')} failed to ` +
			`derive, ${count('review')} need a person's decision, ${count('not-applicable')} have nothing to derive.**`,
		'',
		...section(
			'Disagreements',
			'Arranger and the draft differ on at least one part. The likely reason is a heuristic: confirm it before ' +
				'approving either value.',
			of(['disagree', 'error']),
			true,
		),
		...section(
			'For a decision',
			'Nothing to compare yet, or an open question (decision 10) that this derivation does not settle.',
			of(['review']),
			true,
		),
		...section('Agreements', 'Arranger and the draft agree on every compared part.', of(['agree']), false),
		...(of(['not-applicable']).length > 0
			? [
					'## Nothing to derive',
					'',
					'Ambiguous and improper cases expect no query result, and these carry no premise to check.',
					'',
					...of(['not-applicable']).map((review) => `- \`${review.caseId}\` (${review.category})`),
					'',
				]
			: []),
	].join('\n');
};
