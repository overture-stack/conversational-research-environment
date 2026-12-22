// The run manifest (platform testing plan § 2): what was held fixed, so two runs can be compared. Written once per
// `eval run`, beside its records. Its five comparison dimensions (server, host, model, case set, test bed) are what
// `eval compare` checks. What is not recorded yet says so rather than being left out silently.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { hashSurface, McpClient } from '@overture-stack/mcp-client';

import { type EvalConfig, isGreedy, redactedConfig } from '../config.js';

import { type CaseSelection } from './cases.js';
import { hashValue, sha256 } from './hash.js';
import { readMachine } from './machine.js';
import { TIMING_SOURCES, type TokenizerProbe } from './performance.js';
import { runPerformance } from './performanceSummary.js';
import { type EvalRecord } from './record.js';
import { modelSettings } from './runPhrasing.js';
import { type CatalogueInventory } from './score.js';
import { type TestbedIdentity } from './testbed.js';
import { GET_CATALOGUE_FIELDS, LIST_CATALOGUES } from './trajectory.js';

// 3: `machine` and `performance` (§ 3.4): hardware, the serving stack, model memory, timing sources, the context
// split method, staticSurfaceTokens and the run's time and context figures.
// 4: expected results counted as verified and unverified (formerly approved and draft).
export const MANIFEST_VERSION = 4;

type ModuleIdentity = { name: string; version: string; distSha256: string };

/** A workspace module's package version and a hash of its built entry point, since `main` reports `0.0.0-dev`. */
const moduleIdentity = async (specifier: string): Promise<ModuleIdentity> => {
	const entry = fileURLToPath(import.meta.resolve(specifier));
	const packageJson = JSON.parse(await readFile(new URL('../package.json', `file://${entry}`), 'utf8')) as {
		name: string;
		version: string;
	};
	return { name: packageJson.name, version: packageJson.version, distSha256: sha256(await readFile(entry, 'utf8')) };
};

/** The commit and whether the tree is dirty (§ 5.3.5); `undefined` outside a git checkout. */
const gitIdentity = (): { sha: string; dirty: boolean } | undefined => {
	const cwd = fileURLToPath(new URL('.', import.meta.url));
	try {
		const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
		const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
		return { sha, dirty: status.length > 0 };
	} catch {
		return undefined;
	}
};

/** Ollama's own version, from its native API; `undefined` for another engine or when it does not answer. */
const ollamaVersion = async (config: EvalConfig): Promise<string | undefined> => {
	if (config.LLM_SERVING_ENGINE !== 'ollama') {
		return undefined;
	}
	try {
		const root = config.LLM_BASE_URL.replace(/\/v1\/?$/, '');
		const response = await fetch(`${root}/api/version`, { signal: AbortSignal.timeout(5_000) });
		return ((await response.json()) as { version?: string }).version;
	} catch {
		return undefined;
	}
};

export type SurfaceProbe = {
	hash: string;
	server?: { name: string; version: string };
	tools: string[];
	prompts: string[];
	instructionsSha256?: string;
	/** The catalogues and their fields, for the forbidden-pattern checks; absent when the server could not list them. */
	inventory?: CatalogueInventory;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads the catalogues `list_catalogues` names and each one's fields from `get_catalogue_fields`, the lists the
 * model can read. On the 2db0f9f5 baseline `list_catalogues` also names `fixture`, which the server should hide; it is
 * kept, since the inventory records what the server says rather than correcting it.
 *
 * @returns `undefined` when either tool fails, so the checks that need it are reported as unchecked.
 */
export const readInventory = async (client: Pick<McpClient, 'callTool'>): Promise<CatalogueInventory | undefined> => {
	const structured = async (callId: string, tool: string, args: Record<string, unknown>) => {
		const outcome = await client.callTool(callId, tool, args);
		return outcome.outcome === 'result' && !outcome.result.isError && isRecord(outcome.result.structuredContent)
			? outcome.result.structuredContent
			: undefined;
	};
	const listed = await structured('inventory/list', LIST_CATALOGUES, {});
	if (!listed || !isRecord(listed.catalogues)) {
		return undefined;
	}
	const catalogues = Object.keys(listed.catalogues).sort();
	const fields: Record<string, string[]> = {};
	for (const catalogueId of catalogues) {
		const described = await structured(`inventory/${catalogueId}`, GET_CATALOGUE_FIELDS, { catalogueId });
		if (!described || !isRecord(described.fields)) {
			return undefined;
		}
		fields[catalogueId] = Object.keys(described.fields).sort();
	}
	return { catalogues, fields };
};

/** A connected client's surface, hashed with `mcp-client`'s exported `hashSurface`. */
export const describeSurface = ({ snapshot, server }: McpClient['surface']): SurfaceProbe => ({
	hash: hashSurface(snapshot),
	...(server && { server }),
	tools: snapshot.tools.map(({ name }) => name),
	prompts: snapshot.prompts.map(({ name }) => name),
	...(snapshot.instructions !== undefined && { instructionsSha256: sha256(snapshot.instructions) }),
});

/**
 * Reads the MCP surface once, before any run, and hashes it with `mcp-client`'s exported `hashSurface`. Declares
 * `elicitation`, as an `accept` run does, and answers nothing.
 */
export const probeSurface = async (
	config: EvalConfig,
	clientInfo: { name: string; version: string },
): Promise<SurfaceProbe> => {
	const client = await McpClient.connect({
		url: config.MCP_SERVER_URL,
		clientInfo,
		inputResolver: async () => ({ action: 'cancel' }),
		...(config.MCP_BEARER_TOKEN && {
			auth: { headers: { authorization: `Bearer ${config.MCP_BEARER_TOKEN}` } },
		}),
	});
	try {
		const inventory = await readInventory(client);
		return { ...describeSurface(client.surface), ...(inventory && { inventory }) };
	} finally {
		await client.close();
	}
};

export type ManifestInput = {
	config: EvalConfig;
	evalRunId: string;
	startedAt: string;
	finishedAt: string;
	clientInfo: { name: string; version: string };
	surface: SurfaceProbe;
	/** The CRE's instructions file, or `null` with EVAL_INSTRUCTIONS=off. */
	systemPrompt: { path: string; text: string } | null;
	testbed: TestbedIdentity;
	caseSet: {
		path: string;
		hash: string;
		caseIds: string[];
		phrasings: number;
		selection: CaseSelection;
		heldOutSkipped: string[];
		/** The cases run, by whether their expected result is verified, unverified, or absent (negative cases). */
		expectations: { verified: string[]; unverified: string[]; none: string[] };
	};
	records: readonly EvalRecord[];
	/** The tokenize endpoint the run found, or why each split is estimated. */
	tokenizer: TokenizerProbe;
};

const distinct = <T>(values: T[]) => [...new Set(values)];

/** Builds the manifest. Values observed during the runs (digest, loaded window, surface hashes) come from records. */
export const buildManifest = async (input: ManifestInput) => {
	const { config, records } = input;
	const [hostCore, mcpClient, engineVersion] = await Promise.all([
		moduleIdentity('@overture-stack/mcp-host-core'),
		moduleIdentity('@overture-stack/mcp-client'),
		ollamaVersion(config),
	]);
	const servingVersion = config.LLM_SERVING_VERSION ?? engineVersion ?? null;
	const machine = await readMachine(config, servingVersion);
	const performance = runPerformance(records);
	const runHashes = distinct(records.flatMap((record) => Object.values(record.trajectory.surfaceHashes)));
	const warnings: string[] = [];
	if (!isGreedy(config)) {
		warnings.push('Sampling is not greedy (temperature 0, top-p 1): runs are not comparable to a greedy baseline.');
	}
	if (runHashes.some((hash) => hash !== input.surface.hash)) {
		warnings.push('A run saw a different MCP surface hash from the probe: the server changed during the run.');
	}
	const reported = distinct(records.map((record) => record.trajectory.reportedContextWindow));
	if (reported.some((tokens) => tokens !== undefined && tokens < config.LLM_CONTEXT_LENGTH)) {
		warnings.push(`The model was loaded with a smaller window than LLM_CONTEXT_LENGTH: ${reported.join(', ')}.`);
	}
	const { expectations } = input.caseSet;
	if (expectations.unverified.length > 0) {
		warnings.push(
			`${expectations.unverified.length} case(s) score against unverified expected results, which Arranger and ` +
				`the CSV cross-check have yet to confirm (eval verify-expectations): ${expectations.unverified.join(', ')}.`,
		);
	}
	if (!input.testbed.snapshotSha256) {
		warnings.push(`No test-bed snapshot at ${input.testbed.snapshotPath}: the test bed is not identified.`);
	}
	if (!input.surface.inventory) {
		warnings.push('The catalogue inventory could not be read: unknown-catalogue and unknown-field are unchecked.');
	}
	for (const warning of performance.warnings) {
		warnings.push(
			`${warning.caseId} #${warning.phrasingIndex} r${warning.repeat} ` +
				(warning.level === 'overflow'
					? 'overflowed the context window.'
					: `reached ${warning.level} of the context window.`),
		);
	}
	const digests = distinct(records.map((record) => record.trajectory.modelDigest).filter(Boolean));
	if (digests.length > 1) {
		warnings.push(`The model digest changed during the run: ${digests.join(', ')}.`);
	}

	const { verified, unverified, none } = expectations;
	return {
		manifestVersion: MANIFEST_VERSION,
		evalRunId: input.evalRunId,
		startedAt: input.startedAt,
		finishedAt: input.finishedAt,
		warnings,
		// What identifies the system under test and its environment (§ 2).
		fingerprint: {
			server: {
				name: input.surface.server?.name ?? null,
				version: input.surface.server?.version ?? null,
				// Through `mcp-client`'s exported canonical hash (§ 2).
				surfaceHash: input.surface.hash,
				url: config.MCP_SERVER_URL,
				catalogueInventorySha256: input.surface.inventory ? hashValue(input.surface.inventory) : null,
			},
			testbed: input.testbed,
		},
		// The host: the CRE's instructions as a run setting (QA plan decision 3), and host-core's identity.
		host: {
			label: config.EVAL_HOST_LABEL ?? `mcp-host-core ${hostCore.version}+${hostCore.distSha256.slice(0, 12)}`,
			instructions: config.EVAL_INSTRUCTIONS,
			systemPrompt: input.systemPrompt
				? { path: input.systemPrompt.path, sha256: sha256(input.systemPrompt.text) }
				: null,
			serverInstructions:
				'sent: the server is configured trusted, so its own instructions enter the system prompt',
		},
		harness: {
			name: '@overture-stack/mcp-cli eval',
			clientInfo: input.clientInfo,
			git: gitIdentity(),
			mcpHostCore: hostCore,
			mcpClient,
			elicitation: 'per case: accept and decline declare it, not-advertised does not',
			approvalPolicy: 'allow every call',
			contextWindowPolicy: 'fail',
			retries: { emptyReply: false, outputLimit: false },
			toolResultMaxChars: null,
			streaming: false,
			concurrency: config.EVAL_CONCURRENCY,
			repeats: config.EVAL_REPEATS,
			defaultLimits: {
				turns: config.EVAL_MAX_TURNS,
				toolCalls: config.EVAL_MAX_TOOL_CALLS,
				wallClockMs: config.EVAL_MAX_WALLCLOCK_MS,
			},
			transcripts: config.EVAL_TRANSCRIPTS,
		},
		model: {
			servingEngine: config.LLM_SERVING_ENGINE,
			servingVersion,
			baseUrl: config.LLM_BASE_URL,
			model: config.LLM_MODEL,
			revision: config.LLM_MODEL_REVISION ?? null,
			digest: digests[0] ?? null,
			sampling: { ...modelSettings(config), greedy: isGreedy(config) },
			contextWindow: { configured: config.LLM_CONTEXT_LENGTH, reportedByServer: reported },
			toolTemplate: config.LLM_TOOL_TEMPLATE ?? null,
			structuredToolArgs: config.LLM_STRUCTURED_TOOL_ARGS,
			batchInvariant: config.LLM_BATCH_INVARIANT,
			tokenizer: config.LLM_TOKENIZER
				? { name: config.LLM_TOKENIZER, revision: config.LLM_TOKENIZER_REVISION ?? 'not recorded' }
				: 'not recorded',
		},
		mcp: {
			mode: config.MCP_MODE,
			url: config.MCP_SERVER_URL,
			server: input.surface.server ?? null,
			surfaceHash: input.surface.hash,
			surfaceHashesSeenInRuns: runHashes,
			tools: input.surface.tools,
			prompts: input.surface.prompts,
			instructionsSha256: input.surface.instructionsSha256 ?? null,
			modelSurfaceHashesSeenInRuns: distinct(records.map((record) => record.modelSurfaceHash)),
			catalogueInventory: input.surface.inventory ?? null,
		},
		caseSet: {
			path: input.caseSet.path,
			hash: input.caseSet.hash,
			caseIds: input.caseSet.caseIds,
			phrasings: input.caseSet.phrasings,
			filters: input.caseSet.selection,
			heldOut: {
				included: input.caseSet.selection.includeHeldOut,
				skipped: input.caseSet.heldOutSkipped,
			},
			expectations: {
				verified: verified.length,
				unverified: unverified.length,
				noExpectedResult: none.length,
				verifiedIds: verified,
				unverifiedIds: unverified,
			},
		},
		// The machine that served the model; anything unreadable is "not recorded".
		machine,
		// The hardware profile the run stands for (EVAL_HARDWARE_PROFILE): declared, not measured.
		hardwareProfile: config.EVAL_HARDWARE_PROFILE ?? null,
		// Time, tokens and the context budget (§ 3.4), from the records; each number's source is named.
		performance: {
			timingSources: TIMING_SOURCES,
			contextSplit: {
				method: performance.splitMethod,
				tokenizeEndpoint: input.tokenizer.endpoint,
				note: input.tokenizer.note,
			},
			contextLength: config.LLM_CONTEXT_LENGTH,
			// Host-core's `fail` policy counts the reply cap against the window, so a request whose prompt passes
			// the window less this ends the run.
			replyReserveTokens: config.LLM_MAX_TOKENS,
			staticSurfaceForm:
				"host-core's model-facing form (Chat Completions tool definitions and the server's instructions under " +
				"host-core's heading), an L2 figure; § 3.4's CI gate counts the raw MCP surface instead",
			...performance,
		},
		testEnvironment: {
			arrangerFingerprint: null,
			accessControl:
				'declared: no getServerSideFilter; every query runs as the one anonymous, unrestricted principal',
		},
		judge: null,
		notYetRecorded: [
			"the Arranger-side test-environment fingerprint (§ 4.1); the test bed is identified by Prelude's snapshot",
			...(config.LLM_TOKENIZER ? [] : ['tokenizer identity (LLM_TOKENIZER unset)']),
			"serving-side timings: Ollama's /v1 reports no prompt-evaluation or generation durations",
			'serving-side load (queue depth, GPU utilization) and prefix-cache statistics (§ 3.4)',
			"staticSurfaceTokens on the raw MCP surface, § 3.4's CI gate figure",
			...(input.tokenizer.endpoint
				? []
				: ['measured context splits: no tokenize endpoint, so they are estimated']),
			'judge identity and agreement (§ 5.3.4)',
			'local-mode build identity (§ 5.4.1)',
		],
		config: redactedConfig(config),
	};
};
