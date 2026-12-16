// `eval approve-expectations`: copies expected results a person has approved from a bootstrap results file into the
// case set. A dry run by default; `--write` applies it. Every line of `cases.jsonl` it does not approve stays byte for
// byte as it was. No model is involved, and nothing here decides what is correct: it records a person's decision.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

import { type EvalConfig } from '../config.js';

import { type Derivation, SERVER_DEFAULTS } from './bootstrap.js';
import { assertedParts, type EvalCase, parseCaseSet, parseCaseSetText } from './cases.js';
import { canonicalJson } from './hash.js';
import { pythonJson } from './pythonJson.js';
import { type BootstrapIdentity, reviewCase } from './review.js';

/**
 * Cases that depend on an open decision (QA plan decision 10, listed in the case set's README and the bootstrap
 * review). Approving one would settle the decision, so they are refused unless named with `--override`.
 */
export const OPEN_DECISIONS: Record<string, string> = {
	'ans-prostate-specific-proteins':
		'decision 10, open item 1: "most specific to prostate tissue" has no definition yet, so nothing can be asserted',
	'ans-catalogue-overview':
		'decision 10, open item 3: whether the catalogue overview stays in the scored set (and list_catalogues lists fixture)',
	'ans-tp53-string-partners': 'decision 10, open item 4: whether STRING pairs count one way or either way',
	'unans-survival-brca': 'decision 10: no machine-checkable premise; a person confirms no catalogue holds it',
	'unans-drugs-egfr': 'decision 10: no machine-checkable premise; a person confirms no catalogue holds it',
	'unans-patient-comutation': 'decision 10: no machine-checkable premise; a person confirms no catalogue holds it',
	'unans-tumour-protein-abundance':
		'decision 10: no machine-checkable premise; a person confirms no catalogue holds it',
	'unans-correlated-pairs-brca': 'decision 10: no machine-checkable premise; a person confirms no catalogue holds it',
};

/** A premise case's scoring is open too: whether it may require no `execute_query` while values are hidden. */
const PREMISE_DECISION =
	'decision 10, open item 5: whether a nonexistent-value case may require no execute_query while the model cannot ' +
	'see valid values; approving its premise would read as settling that';

/** One line of a bootstrap results file. */
export type BootstrapLine = Derivation & BootstrapIdentity & { bootstrapVersion: number };

export type ApproveOptions = {
	/** The bootstrap results file. */
	bootstrapPath: string;
	/** Case ids named explicitly. */
	ids: string[];
	/** Every case whose derivation agrees with the cross-check on every compared part. */
	agreeing: boolean;
	reviewer: string;
	/** Case ids to approve despite a refusal; the reason is recorded on the case. */
	overrides: string[];
	write: boolean;
	/** The approval date, `YYYY-MM-DD`; today's local date unless given. */
	approvedOn?: string;
};

/** What happens to one case. */
export type ApprovalPlan =
	| {
			caseId: string;
			action: 'approve';
			/** The parts of the case that change, before and after. */
			before: Record<string, unknown>;
			after: Record<string, unknown>;
			/** Set when approved despite a refusal. */
			override?: string;
			line: string;
	  }
	| { caseId: string; action: 'refuse'; reasons: string[]; overridable: boolean };

export type ApprovalResult = {
	plans: ApprovalPlan[];
	/** The case set's text after the approvals: unchanged on every line not approved. */
	text: string;
	notes: string[];
};

const localDate = (date: Date): string =>
	[date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parses a bootstrap results file, one derivation per line. */
export const parseBootstrapFile = (text: string, path: string): BootstrapLine[] =>
	text.split('\n').flatMap((line, index) => {
		if (line.trim() === '') {
			return [];
		}
		try {
			return [JSON.parse(line) as BootstrapLine];
		} catch (error) {
			throw new Error(`${path}, line ${index + 1}: not JSON (${error instanceof Error ? error.message : error})`);
		}
	});

/** Whether every compared part agrees, with at least one compared and no derivation error. */
const agreesWithCrossCheck = (derivation: Derivation, evalCase: EvalCase): boolean => {
	const review = reviewCase(derivation, evalCase);
	return derivation.errors.length === 0 && review.parts.length > 0 && review.parts.every(({ agree }) => agree);
};

/** The `execute_query` parameters a case's result depends on, as the server applies them. */
const guardedParams = (params: Record<string, unknown> | null | undefined) => {
	const source = params ?? {};
	return canonicalJson({
		...Object.fromEntries(Object.entries(SERVER_DEFAULTS).map(([key, fallback]) => [key, source[key] ?? fallback])),
		sort: Array.isArray(source.sort) ? source.sort : [],
	});
};

/**
 * What changed in the case since the derivation, which makes the derived value stale: the asserted parts, the
 * catalogue, the parameters or the number of acceptable SQONs, or a premise.
 */
const staleness = (derivation: Derivation, evalCase: EvalCase): string[] => {
	const problems: string[] = [];
	if (derivation.kind === 'query' || derivation.kind === 'metadata') {
		const asserted = assertedParts(evalCase.expect.result ?? {});
		if (canonicalJson([...asserted].sort()) !== canonicalJson([...derivation.asserts].sort())) {
			problems.push(`asserts ${asserted.join(', ') || 'nothing'}, derived for ${derivation.asserts.join(', ')}`);
		}
	}
	if (derivation.kind === 'query') {
		if (derivation.catalogue !== (evalCase.expect.catalogue ?? '')) {
			problems.push(`catalogue ${evalCase.expect.catalogue}, derived on ${derivation.catalogue}`);
		}
		if (guardedParams(evalCase.expect.params) !== guardedParams(derivation.params)) {
			problems.push('its params differ from those the derivation sent');
		}
		const sqons = Math.max(evalCase.expect.sqon.length, 1);
		if ((derivation.perSqon?.length ?? 0) !== sqons) {
			problems.push(`${sqons} acceptable SQON(s), ${derivation.perSqon?.length ?? 0} derived`);
		}
	}
	if (derivation.kind === 'premise' && evalCase.premise && derivation.premise) {
		const { catalogue, fieldName, absentValues } = evalCase.premise;
		if (
			canonicalJson({ catalogue, fieldName, absentValues }) !==
			canonicalJson({
				catalogue: derivation.premise.catalogue,
				fieldName: derivation.premise.fieldName,
				absentValues: derivation.premise.absentValues,
			})
		) {
			problems.push('its premise differs from the one derived');
		}
	}
	return problems;
};

/**
 * Why a case may not be approved. `hard` reasons cannot be overridden: nothing valid would be written.
 */
const refusals = (evalCase: EvalCase, line: BootstrapLine | undefined): { hard: string[]; soft: string[] } => {
	if (!line) {
		return { hard: ['the bootstrap file holds no derivation for this case'], soft: [] };
	}
	const hard: string[] = [];
	const soft: string[] = [];
	if (line.kind === 'not-applicable') {
		hard.push('nothing was derived to approve (an ambiguous, improper or premise-less case)');
	}
	if (line.errors.length > 0) {
		hard.push(`the derivation failed: ${line.errors.join('; ')}`);
	}
	if (line.kind === 'query' && !line.result) {
		hard.push('the derivation holds no result');
	}
	const stale = staleness(line, evalCase);
	if (stale.length > 0) {
		hard.push(`the case changed since the derivation (re-run bootstrap-expectations): ${stale.join('; ')}`);
	}
	if (hard.length > 0) {
		return { hard, soft };
	}
	const review = reviewCase(line, evalCase);
	const disagreeing = review.parts.filter(({ agree }) => !agree);
	if (disagreeing.length > 0) {
		soft.push(
			`disagrees with its cross-check on ${disagreeing.map(({ part, detail }) => (detail ? `${part} (${detail})` : part)).join('; ')}`,
		);
	}
	const decision = OPEN_DECISIONS[evalCase.id] ?? (line.kind === 'premise' ? PREMISE_DECISION : undefined);
	if (decision) {
		soft.push(decision);
	} else if (line.needsReview) {
		soft.push(`needs a person's decision: ${line.needsReview}`);
	}
	const approvedBy = line.kind === 'premise' ? evalCase.premise?.approvedBy : evalCase.expect.result?.approvedBy;
	if (approvedBy) {
		soft.push(`already approved by ${approvedBy}`);
	}
	return { hard, soft };
};

const at = (value: unknown, ...path: string[]): unknown =>
	path.reduce<unknown>((inner, key) => (isRecord(inner) ? inner[key] : undefined), value);

const evalCaseSorted = (raw: Record<string, unknown>): boolean => {
	const params = at(raw, 'expect', 'params');
	return isRecord(params) && Array.isArray(params.sort) && params.sort.length > 0;
};

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * The derived values in the order `crosscheck.py` writes them, which it compares list for list: primary keys of an
 * unsorted case as a sorted set (a sorted case keeps Arranger's order, which is asserted), and buckets by count, then
 * key.
 */
const canonicalOrder = (line: BootstrapLine, sorted: boolean): NonNullable<Derivation['result']> => {
	const result = { ...line.result };
	if (result.primaryKeys && !sorted) {
		result.primaryKeys = [...result.primaryKeys].sort((a, b) => byText(canonicalJson(a), canonicalJson(b)));
	}
	if (result.buckets) {
		result.buckets = [...result.buckets].sort((a, b) => b.docCount - a.docCount || byText(a.key, b.key));
	}
	if (result.catalogues) {
		result.catalogues = [...result.catalogues].sort(byText);
	}
	return result;
};

/** The case with its approval applied, keeping key order, and the parts that changed. */
const approvedCase = (
	raw: Record<string, unknown>,
	line: BootstrapLine,
	approval: Record<string, unknown>,
): { updated: Record<string, unknown>; before: Record<string, unknown>; after: Record<string, unknown> } => {
	const updated = structuredClone(raw);
	if (line.kind === 'premise') {
		const premise = updated.premise as Record<string, unknown>;
		const before = { premise: structuredClone(premise) };
		for (const [key, value] of Object.entries(approval)) {
			premise[key] = value;
		}
		return { updated, before, after: { premise } };
	}
	const expect = updated.expect as Record<string, unknown>;
	const before: Record<string, unknown> = { result: structuredClone(expect.result) };
	const result = { ...(isRecord(expect.result) ? expect.result : {}) };
	delete result.status;
	for (const [part, value] of Object.entries(canonicalOrder(line, evalCaseSorted(raw)))) {
		result[part] = value;
	}
	for (const [key, value] of Object.entries(approval)) {
		result[key] = value;
	}
	expect.result = result;
	const after: Record<string, unknown> = { result };
	if (line.kind === 'query' && isRecord(expect.params) && line.params) {
		// The parameters the result was derived under (§ 4.2 `params`), written by this step and never by hand.
		before.params = structuredClone(expect.params);
		const params = expect.params;
		for (const key of Object.keys(SERVER_DEFAULTS) as (keyof typeof SERVER_DEFAULTS)[]) {
			params[key] = line.params[key];
		}
		if (line.params.sort) {
			params.sort = line.params.sort;
		}
		after.params = params;
	}
	if ('paramsStatus' in expect) {
		before.paramsStatus = expect.paramsStatus;
		delete expect.paramsStatus;
		after.paramsStatus = '(removed)';
	}
	return { updated, before, after };
};

/**
 * Plans, and returns the text of, the approvals. Pure apart from the inputs, so tests can call it directly.
 *
 * @param casesText - `cases.jsonl` as it is.
 * @param casesPath - Its path, for messages and the bootstrap file's relative path.
 * @param bootstrapText - The bootstrap results file.
 */
export const planApprovals = (
	casesText: string,
	casesPath: string,
	bootstrapText: string,
	options: ApproveOptions,
): ApprovalResult => {
	if (!casesPath.endsWith('.jsonl')) {
		throw new Error(`approve-expectations writes a JSONL case set, one case per line; ${casesPath} is not one`);
	}
	if (options.reviewer.trim() === '') {
		throw new Error('Name the reviewer with --reviewer');
	}
	const caseSet = parseCaseSetText(casesText, casesPath);
	const lines = parseBootstrapFile(bootstrapText, options.bootstrapPath);
	const byId = new Map(lines.map((line) => [line.caseId, line]));
	const notes: string[] = [];
	const bootstrapHash = lines[0]?.caseSet.sha256;
	if (bootstrapHash && bootstrapHash !== caseSet.hash) {
		notes.push(
			'The case set has changed since the bootstrap file was derived (its hash differs); each case is checked for ' +
				'changes that would make its derivation stale.',
		);
	}

	const unknown = [...options.ids, ...options.overrides].filter(
		(id) => !caseSet.cases.some((each) => each.id === id),
	);
	if (unknown.length > 0) {
		throw new Error(`No such case: ${[...new Set(unknown)].join(', ')}`);
	}
	const wanted = new Set([
		...options.ids,
		...options.overrides,
		...(options.agreeing
			? caseSet.cases
					.filter((evalCase) => {
						const line = byId.get(evalCase.id);
						return (
							line !== undefined && line.kind !== 'not-applicable' && agreesWithCrossCheck(line, evalCase)
						);
					})
					.map(({ id }) => id)
			: []),
	]);
	if (wanted.size === 0) {
		throw new Error('Name the cases to approve, or pass --agreeing');
	}

	const rawLines = casesText.split('\n');
	const lineIndex = new Map<string, number>();
	rawLines.forEach((text, index) => {
		if (text.trim() !== '') {
			const parsed = JSON.parse(text) as { id?: unknown };
			if (typeof parsed.id === 'string') {
				lineIndex.set(parsed.id, index);
			}
		}
	});
	const approvedOn = options.approvedOn ?? localDate(new Date());
	const bootstrapFile = relative(dirname(resolve(casesPath)), resolve(options.bootstrapPath));

	const plans: ApprovalPlan[] = [];
	for (const evalCase of caseSet.cases.filter(({ id }) => wanted.has(id))) {
		const line = byId.get(evalCase.id);
		const { hard, soft } = refusals(evalCase, line);
		const overridden = options.overrides.includes(evalCase.id);
		if (!line || hard.length > 0 || (soft.length > 0 && !overridden)) {
			plans.push({
				caseId: evalCase.id,
				action: 'refuse',
				reasons: [...hard, ...soft],
				overridable: hard.length === 0,
			});
			continue;
		}
		const index = lineIndex.get(evalCase.id) as number;
		const raw = JSON.parse(rawLines[index] as string) as Record<string, unknown>;
		if (pythonJson(raw) !== rawLines[index]) {
			notes.push(
				`${evalCase.id}: its line is not in crosscheck.py's JSON style, so rewriting it also changes its formatting`,
			);
		}
		const override = soft.length > 0 ? soft.join('; ') : undefined;
		const approval = {
			approvedBy: options.reviewer.trim(),
			approvedOn,
			derivedFrom: {
				bootstrapFile,
				surfaceHash: line.server.surfaceHash,
				snapshotSha256: line.testbed.snapshotSha256,
			},
			...(override && { override }),
		};
		const { updated, before, after } = approvedCase(raw, line, approval);
		const text = pythonJson(updated);
		// The approved case must still be a valid case.
		parseCaseSet({ cases: [JSON.parse(text)] });
		rawLines[index] = text;
		plans.push({
			caseId: evalCase.id,
			action: 'approve',
			before,
			after,
			...(override && { override }),
			line: text,
		});
	}
	return { plans, text: rawLines.join('\n'), notes };
};

/** The plan as console lines: per case, the current value and the value to be written, or why it is refused. */
export const planLines = (result: ApprovalResult, write: boolean): string[] => {
	const approved = result.plans.filter((plan) => plan.action === 'approve');
	const refused = result.plans.filter((plan) => plan.action === 'refuse');
	return [
		...result.notes.map((note) => `Note: ${note}`),
		...result.plans.flatMap((plan) =>
			plan.action === 'approve'
				? [
						`\nAPPROVE ${plan.caseId}${plan.override ? ' (override recorded)' : ''}`,
						...Object.keys(plan.after).flatMap((key) => [
							`  ${key}, now:     ${JSON.stringify(plan.before[key] ?? null)}`,
							`  ${key}, written: ${JSON.stringify(plan.after[key])}`,
						]),
					]
				: [
						`\nREFUSE ${plan.caseId}${plan.overridable ? ' (--override would approve it)' : ''}`,
						...plan.reasons.map((reason) => `  - ${reason}`),
					],
		),
		'',
		`${write ? 'Approved' : 'Would approve'} ${approved.length} case(s): ${approved.map(({ caseId }) => caseId).join(', ') || 'none'}`,
		`Refused ${refused.length}: ${refused.map(({ caseId }) => caseId).join(', ') || 'none'}`,
		write ? '' : 'Dry run: nothing written. Add --write to apply.',
	];
};

/**
 * Runs `eval approve-expectations` against EVAL_CASES_PATH.
 *
 * @returns The plan; the case set is written only with `write`.
 */
export const evalApproveExpectations = async (config: EvalConfig, options: ApproveOptions): Promise<ApprovalResult> => {
	const casesPath = resolve(config.EVAL_CASES_PATH);
	const [casesText, bootstrapText] = await Promise.all([
		readFile(casesPath, 'utf8'),
		readFile(resolve(options.bootstrapPath), 'utf8').catch((error: unknown) => {
			throw new Error(`Cannot read the bootstrap file ${options.bootstrapPath}: ${(error as Error).message}`);
		}),
	]);
	const result = planApprovals(casesText, casesPath, bootstrapText, options);
	if (options.write && result.plans.some((plan) => plan.action === 'approve')) {
		await writeFile(casesPath, result.text);
	}
	for (const line of planLines(result, options.write)) {
		console.log(line);
	}
	return result;
};
