// `eval bootstrap-expectations`: derives every selected case through the MCP server, then writes the results and a
// review report beside the case set. Held-out cases are derived too: they need expectations, they are only kept out
// of tuning.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

import { McpClient } from '@overture-stack/mcp-client';

import { caseSelection, type EvalConfig } from '../config.js';

import { BOOTSTRAP_VERSION, deriveCase, type ToolCaller } from './bootstrap.js';
import { type EvalCase, loadCaseSet, selectCases } from './cases.js';
import { acceptContent } from './elicitation.js';
import { describeSurface } from './manifest.js';
import { type BootstrapIdentity, renderReview, reviewCase } from './review.js';
import { readTestbedIdentity } from './testbed.js';

const CLIENT_INFO = { name: 'mcp-cli-bootstrap-expectations', version: '0.0.0-dev' };

const log = (line: string) => console.log(line);

/** The local calendar date, as the file names carry it. */
const localDate = (date: Date): string =>
	[date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

/**
 * Derives and reviews the cases with any caller, so tests can pass a stub.
 *
 * @returns One bootstrap line per case, and the review report.
 */
export const bootstrapCases = async (
	caller: ToolCaller,
	cases: readonly EvalCase[],
	identity: BootstrapIdentity,
	resultsFile: string,
	onCase: (line: string) => void = () => undefined,
): Promise<{ lines: string[]; report: string }> => {
	const lines: string[] = [];
	const reviews = [];
	for (const evalCase of cases) {
		const derivation = await deriveCase(caller, evalCase);
		const review = reviewCase(derivation, evalCase);
		reviews.push(review);
		lines.push(JSON.stringify({ bootstrapVersion: BOOTSTRAP_VERSION, ...identity, ...derivation }));
		onCase(`  ${review.verdict.padEnd(14)} ${evalCase.id}`);
	}
	return { lines, report: renderReview(reviews, identity, resultsFile) };
};

/**
 * Runs `eval bootstrap-expectations` against the configured MCP server.
 *
 * @returns The paths of the results file and the review report.
 */
export const evalBootstrapExpectations = async (config: EvalConfig): Promise<{ results: string; review: string }> => {
	const casesPath = resolve(config.EVAL_CASES_PATH);
	const caseSet = await loadCaseSet(casesPath);
	const { cases } = selectCases(caseSet.cases, caseSelection(config, true));
	const outDir = resolve(config.EVAL_EXPECTATIONS_DIR ?? `${dirname(casesPath)}/expectations`);
	const derivedAt = new Date();
	const stem = `bootstrap-${localDate(derivedAt)}`;
	const resultsPath = `${outDir}/${stem}.jsonl`;
	const reviewPath = `${outDir}/${stem}-review.md`;
	const snapshotPath = resolve(config.EVAL_TESTBED_SNAPSHOT_PATH);

	// Every confirmation is accepted in code: the derivation is the same path the model's queries take.
	const client = await McpClient.connect({
		url: config.MCP_SERVER_URL,
		clientInfo: CLIENT_INFO,
		inputResolver: async ({ requestedSchema }) => {
			const content = acceptContent(requestedSchema);
			return content ? { action: 'accept', content } : { action: 'decline' };
		},
		...(config.MCP_BEARER_TOKEN && {
			auth: { headers: { authorization: `Bearer ${config.MCP_BEARER_TOKEN}` } },
		}),
		...(config.MCP_REQUEST_TIMEOUT_MS && { requestTimeoutMs: config.MCP_REQUEST_TIMEOUT_MS }),
	});
	try {
		const surface = describeSurface(client.surface);
		const identity: BootstrapIdentity = {
			derivedAt: derivedAt.toISOString(),
			derivedOn: localDate(derivedAt),
			server: {
				url: config.MCP_SERVER_URL,
				name: surface.server?.name ?? null,
				version: surface.server?.version ?? null,
				surfaceHash: surface.hash,
			},
			testbed: await readTestbedIdentity(snapshotPath, relative(outDir, snapshotPath)),
			caseSet: { path: relative(outDir, casesPath), sha256: caseSet.hash },
		};
		log(`bootstrap-expectations: ${cases.length} case(s) through ${config.MCP_SERVER_URL}`);
		log(`surface ${surface.hash.slice(0, 12)} (${surface.server?.name ?? '?'} ${surface.server?.version ?? '?'})`);
		if (!identity.testbed.snapshotSha256) {
			log(`WARNING: no test-bed snapshot at ${snapshotPath} (set EVAL_TESTBED_SNAPSHOT_PATH)`);
		}
		const { lines, report } = await bootstrapCases(
			client,
			cases,
			identity,
			relative(dirname(reviewPath), resultsPath),
			log,
		);
		await mkdir(outDir, { recursive: true });
		await writeFile(resultsPath, `${lines.join('\n')}\n`);
		await writeFile(reviewPath, report);
		log(`\nResults: ${resultsPath}\nReview: ${reviewPath}`);
		return { results: resultsPath, review: reviewPath };
	} finally {
		await client.close();
	}
};
