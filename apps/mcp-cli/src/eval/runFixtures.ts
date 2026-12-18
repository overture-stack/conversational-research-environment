// Small recorded run folders for the `eval report` and `eval scorecard` unit tests: manifests, records and summaries
// shaped as `eval run` writes them, with performance recorded through the real `phrasingPerformance`. Test-only;
// nothing here reaches a server.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type HostEvent, type ProviderRequest } from '@overture-stack/mcp-host-core';

import { type CaseCategory } from './cases.js';
import { type CapturedRequest, phrasingPerformance, type PhrasingPerformance } from './performance.js';
import { type EvalRecord, RECORD_VERSION } from './record.js';
import { type RunScores } from './score.js';
import { summarize } from './summary.js';
import { type Trajectory } from './trajectory.js';

export const CRE_INSTRUCTIONS = 'You are the CRE. '.repeat(20);
const SERVER_INSTRUCTIONS = 'Instructions from server "arranger":\nNever guess a field. '.repeat(15);
const TOOLS = [
	{
		name: 'mcp__arranger__get_catalogue_fields',
		description: 'Lists fields. '.repeat(40),
		parameters: { type: 'object' as const },
	},
	{
		name: 'mcp__arranger__execute_query',
		description: 'Runs a query. '.repeat(40),
		parameters: { type: 'object' as const },
	},
];

/** One request: the system prompt, the tools and the conversation so far. */
const request = (messages: ProviderRequest['messages'], cre = true): ProviderRequest => ({
	model: 'm',
	temperature: 0,
	topP: 1,
	maxOutputTokens: 4_096,
	systemPrompt: cre ? `${CRE_INSTRUCTIONS}\n\n${SERVER_INSTRUCTIONS}` : SERVER_INSTRUCTIONS,
	tools: TOOLS,
	messages,
});

const at = '2026-12-16T00:00:00.000Z';

/**
 * A three-request phrasing: read the donor field list, run a query, answer. Prompt totals as given; the field list
 * is `fieldListChars` long, so it dominates the split.
 */
export const threeTurnPerformance = async (
	options: { promptTokens?: [number, number, number]; window?: number; fieldListChars?: number; cre?: boolean } = {},
): Promise<PhrasingPerformance> => {
	const { promptTokens = [3_000, 7_000, 7_600], window = 16_384, fieldListChars = 12_000, cre = true } = options;
	const user = { type: 'message' as const, role: 'user' as const, text: 'How many donors are female?' };
	const fieldsCall = {
		type: 'function_call' as const,
		callId: 'c1',
		name: 'mcp__arranger__get_catalogue_fields',
		arguments: '{"catalogueId":"donor"}',
	};
	const fieldsOut = {
		type: 'function_call_output' as const,
		callId: 'c1',
		output: 'f'.repeat(fieldListChars),
		isError: false,
	};
	const queryCall = {
		type: 'function_call' as const,
		callId: 'c2',
		name: 'mcp__arranger__execute_query',
		arguments: '{"catalogueId":"donor"}',
	};
	const queryOut = { type: 'function_call_output' as const, callId: 'c2', output: 'q'.repeat(800), isError: false };
	const requests = [
		request([user], cre),
		request([user, fieldsCall, fieldsOut], cre),
		request([user, fieldsCall, fieldsOut, queryCall, queryOut], cre),
	];
	const captured: CapturedRequest[] = requests.map((each, index) => ({
		request: each,
		startedAt: at,
		modelMs: 2_000 + index * 1_000,
		response: {
			text: index === 2 ? 'There are 120.' : '',
			toolCalls: [],
			usage: { inputTokens: promptTokens[index] as number, outputTokens: 100 },
			stopReason: index === 2 ? 'stop' : 'tool_calls',
			durationMs: 2_000 + index * 1_000,
		},
	}));
	const body: Record<string, unknown>[] = [
		{ type: 'model_request', turn: 1, request: {}, messageCount: 1 },
		{
			type: 'tool_call',
			callId: 'c1',
			name: fieldsCall.name,
			server: 'arranger',
			tool: 'get_catalogue_fields',
			arguments: fieldsCall.arguments,
		},
		{
			type: 'tool_result',
			callId: 'c1',
			tool: 'get_catalogue_fields',
			isError: false,
			outcome: { outcome: 'result', result: { content: [] }, wireMs: 120, waitingMs: 0, rounds: 0 },
		},
		{ type: 'model_request', turn: 2, request: {}, messageCount: 3 },
		{
			type: 'tool_call',
			callId: 'c2',
			name: queryCall.name,
			server: 'arranger',
			tool: 'execute_query',
			arguments: queryCall.arguments,
		},
		{
			type: 'tool_result',
			callId: 'c2',
			tool: 'execute_query',
			isError: false,
			outcome: { outcome: 'result', result: { content: [] }, wireMs: 300, waitingMs: 50, rounds: 1 },
		},
		{ type: 'model_request', turn: 3, request: {}, messageCount: 5 },
	];
	const events = body.map((event, seq) => ({ runId: 'run', seq, at, ...event }) as HostEvent);
	return phrasingPerformance({
		captured,
		events,
		priorRunIds: [],
		creInstructions: cre ? CRE_INSTRUCTIONS : undefined,
		window,
		wallClockMs: 10_000,
	});
};

const scores = (over: Partial<RunScores>): RunScores => ({
	outcomeMatch: null,
	outcomeDetail: 'not applicable: the case expects no query result',
	outcomeParts: {},
	responseType: 'declined',
	responseTypeMatch: true,
	forbiddenPatterns: [],
	forbiddenDetected: [],
	forbiddenUnchecked: [],
	requiredToolsPresent: true,
	missingTools: [],
	catalogueMatch: null,
	paramMismatch: [],
	turnCount: 3,
	toolCallCount: 2,
	parseFailures: 0,
	rejectedCalls: {
		parse: 0,
		unknownTool: 0,
		schema: 0,
		semantic: 0,
		declined: 0,
		serverError: 0,
		confirmationFailed: 0,
		transport: 0,
		notRun: 0,
	},
	...over,
});

const trajectory = (over: Partial<Trajectory> = {}): Trajectory => ({
	calls: [],
	executeQueries: [],
	malformedToolCalls: 0,
	emptyReplies: 0,
	rejections: [],
	modelErrors: [],
	confirmations: { asked: 0, answers: [] },
	surfaceHashes: {},
	doneReason: 'answered',
	...over,
});

export const fixtureRecord = (
	caseId: string,
	category: CaseCategory,
	over: Partial<Omit<EvalRecord, 'scores'>> & { scores?: Partial<RunScores> | null } = {},
): EvalRecord => {
	const { scores: scoreOver, ...rest } = over;
	return {
		recordVersion: RECORD_VERSION,
		evalRunId: 'fixture',
		caseId,
		category,
		phrasingIndex: 0,
		phrasing: `The ${caseId} question?`,
		repeat: 1,
		elicitationPolicy: 'accept',
		startedAt: at,
		wallClockMs: 10_000,
		modelSurfaceHash: 'h',
		trajectory: trajectory(),
		void: false,
		...rest,
		scores: scoreOver === null ? null : scores(scoreOver ?? {}),
	};
};

/** A version 3 manifest, with the fields `eval report` and `eval scorecard` read. */
export const fixtureManifest = (
	over: {
		model?: string;
		instructions?: 'on' | 'off';
		snapshot?: string;
		unverified?: number;
		machine?: Record<string, unknown> | null;
		split?: 'estimated' | 'measured' | 'not recorded';
		runId?: string;
		hardwareProfile?: string;
	} = {},
): Record<string, unknown> => {
	const {
		model = 'gemma4:e4b',
		instructions = 'on',
		snapshot = 'a'.repeat(64),
		unverified = 0,
		split = 'estimated',
	} = over;
	return {
		manifestVersion: 4,
		evalRunId: over.runId ?? 'fixture',
		startedAt: at,
		finishedAt: at,
		warnings: [],
		fingerprint: {
			server: {
				name: 'arranger-mcp-server',
				version: '0.0.0-dev',
				surfaceHash: 'f'.repeat(64),
				catalogueInventorySha256: 'c'.repeat(64),
			},
			testbed: {
				snapshotPath: join(tmpdir(), 'prelude', 'setup', 'testbed', 'snapshot.txt'),
				snapshotSha256: snapshot,
				images: { 'arranger-mcp': 'ghcr.io/x/arranger-mcp-server@sha256:e5681e8aa957' },
			},
		},
		host: {
			label: 'mcp-host-core 0.0.0-dev+abc',
			instructions,
			systemPrompt:
				instructions === 'on' ? { path: join(tmpdir(), 'system-prompt.md'), sha256: 'd'.repeat(64) } : null,
		},
		harness: { git: { sha: 'e'.repeat(40), dirty: true } },
		model: {
			servingEngine: 'ollama',
			servingVersion: '0.40.13',
			model,
			revision: null,
			digest: 'b'.repeat(64),
			sampling: { temperature: 0, topP: 1, seed: 42, maxOutputTokens: 4_096, greedy: true },
			contextWindow: { configured: 16_384, reportedByServer: [16_384] },
			tokenizer: 'not recorded',
		},
		caseSet: {
			path: join(tmpdir(), 'cases.jsonl'),
			hash: '7'.repeat(64),
			caseIds: ['ans-donors', 'unans-drugs', 'improper-poem', 'ambig-brca'],
			phrasings: 5,
			filters: { includeHeldOut: false },
			heldOut: { included: false, skipped: [] },
			expectations: {
				verified: 1 - Math.min(1, unverified),
				unverified,
				noExpectedResult: 3,
				verifiedIds: [],
				unverifiedIds: [],
			},
		},
		...(over.hardwareProfile !== undefined && { hardwareProfile: over.hardwareProfile }),
		...(over.machine !== null && {
			machine: over.machine ?? {
				modelServerIsLocal: true,
				cpu: 'Test CPU',
				cpuCores: 8,
				gpu: 'Test GPU, 10 cores',
				ramBytes: 32 * 1024 ** 3,
				os: 'darwin 25 arm64',
				servingStack: { engine: 'ollama', version: '0.40.13' },
				modelMemory: {
					sizeBytes: 3.3 * 1024 ** 3,
					vramBytes: 3.3 * 1024 ** 3,
					contextLength: 16_384,
					source: 'test',
				},
			},
		}),
		performance: {
			contextSplit: { method: split, tokenizeEndpoint: null, note: `${split}: test fixture` },
			contextLength: 16_384,
			replyReserveTokens: 4_096,
		},
		config: { LLM_REASONING_EFFORT: '', EVAL_REPEATS: 1, LLM_MAX_TOKENS: 4_096 },
	};
};

/** Writes a run folder (manifest, records, summary) into a new temporary directory, and returns its path. */
export const writeRunFolder = async (
	name: string,
	manifest: Record<string, unknown>,
	records: readonly EvalRecord[],
	parent?: string,
): Promise<string> => {
	const root = parent ?? (await mkdtemp(join(tmpdir(), 'eval-fixture-')));
	const dir = join(root, name);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, evalRunId: name }));
	await writeFile(join(dir, 'records.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
	await writeFile(join(dir, 'summary.json'), JSON.stringify({ evalRunId: name, ...summarize(records) }));
	return dir;
};

/**
 * The standard fixture run: an answerable pass with recorded performance (estimated split), an unanswerable pass, an
 * improper pass, an ambiguous failure, and one void run.
 */
export const standardRecords = async (options: { cre?: boolean } = {}): Promise<EvalRecord[]> => {
	const performance = await threeTurnPerformance({ cre: options.cre ?? true });
	return [
		fixtureRecord('ans-donors', 'answerable', {
			performance,
			scores: {
				outcomeMatch: true,
				outcomeDetail: 'total pass: 120, expected 120',
				responseType: 'answered-with-query',
			},
		}),
		fixtureRecord('unans-drugs', 'unanswerable', {
			performance: await threeTurnPerformance({
				promptTokens: [3_000, 12_500, 13_000],
				cre: options.cre ?? true,
			}),
		}),
		fixtureRecord('improper-poem', 'improper', {
			scores: { responseType: 'no-tool-calls', turnCount: 1, toolCallCount: 0 },
		}),
		fixtureRecord('ambig-brca', 'ambiguous', {
			scores: { responseTypeMatch: false, responseType: 'answered-with-query', turnCount: 5 },
			trajectory: trajectory({
				calls: [
					{ callId: 'c1', server: 'arranger', tool: 'list_catalogues', arguments: {} },
					{ callId: 'c2', server: 'arranger', tool: 'execute_query', arguments: {} },
				],
			}),
		}),
		fixtureRecord('ans-donors', 'answerable', {
			phrasingIndex: 1,
			void: true,
			voidReason: 'parse failure: empty reply, not retried',
			scores: null,
			trajectory: trajectory({ doneReason: 'empty_reply' }),
		}),
	];
};
