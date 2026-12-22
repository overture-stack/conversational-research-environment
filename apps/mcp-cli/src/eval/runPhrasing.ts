// One phrasing is one new McpHost, with a new mcp-client, running one run (host plan § 2.3 `eval`).
import {
	APPROVAL_DECISIONS,
	CONTEXT_POLICIES,
	EVENT_TYPES,
	type HostEvent,
	type LlmProvider,
	McpHost,
	type McpHostOptions,
	OpenAiCompatibleProvider,
	type RunInput,
} from '@overture-stack/mcp-host-core';

import { type EvalConfig } from '../config.js';

import { type EvalCase } from './cases.js';
import { policyAnswer } from './elicitation.js';
import { hashValue } from './hash.js';
import { phrasingPerformance, recordingProvider, type TokenCounter } from './performance.js';
import { type EvalRecord, RECORD_VERSION } from './record.js';
import { type CatalogueInventory, scoreRun, voiding } from './score.js';
import { readTrajectory } from './trajectory.js';

/** The server key: tools reach the model as `mcp__arranger__<tool>`. */
export const SERVER_KEY = 'arranger';

export type PhrasingRun = {
	config: EvalConfig;
	/** The CRE's instructions; `undefined` with EVAL_INSTRUCTIONS=off, so only the server's own are sent. */
	systemPrompt: string | undefined;
	/** The catalogues and their fields, for the forbidden-pattern checks. */
	inventory?: CatalogueInventory;
	clientInfo: { name: string; version: string };
	evalRunId: string;
	evalCase: EvalCase;
	phrasingIndex: number;
	repeat: number;
	/** The serving stack's tokenize endpoint; without one, each request's context split is estimated. */
	tokenCounter?: TokenCounter;
};

/** The model settings every run sends: greedy, a fixed seed, no streaming (set on the provider). */
export const modelSettings = (config: EvalConfig): McpHostOptions['model'] => {
	const extra: Record<string, unknown> = {
		...(config.LLM_TOP_K !== undefined && { top_k: config.LLM_TOP_K }),
		...(config.LLM_REASONING_EFFORT !== '' && { reasoning_effort: config.LLM_REASONING_EFFORT }),
	};
	return {
		model: config.LLM_MODEL,
		temperature: config.LLM_TEMPERATURE,
		topP: config.LLM_TOP_P,
		seed: config.LLM_SEED,
		maxOutputTokens: config.LLM_MAX_TOKENS,
		...(Object.keys(extra).length > 0 && { extra }),
	};
};

/** The model server the harness calls, through its OpenAI-compatible endpoint, without streaming. */
export const modelProvider = (config: EvalConfig): LlmProvider =>
	new OpenAiCompatibleProvider({
		baseUrl: config.LLM_BASE_URL,
		...(config.LLM_API_KEY && { apiKey: config.LLM_API_KEY }),
		stream: false,
		ollama: config.LLM_SERVING_ENGINE === 'ollama',
		requestTimeoutMs: config.LLM_REQUEST_TIMEOUT_MS,
	});

/**
 * The host options the harness pins for every run, apart from the listener. Recorded in the manifest.
 *
 * @param provider - The model server; {@link modelProvider} unless given, such as wrapped to record each request.
 */
export const hostOptions = (
	config: EvalConfig,
	evalCase: EvalCase,
	systemPrompt: string | undefined,
	clientInfo: PhrasingRun['clientInfo'],
	provider: LlmProvider = modelProvider(config),
): Omit<McpHostOptions, 'onEvent'> => ({
	servers: [
		{
			key: SERVER_KEY,
			// Trusted, so its instructions enter the system prompt and `query_arranger` can start a run.
			trusted: true,
			connection: {
				url: config.MCP_SERVER_URL,
				...(config.MCP_BEARER_TOKEN && {
					auth: { headers: { authorization: `Bearer ${config.MCP_BEARER_TOKEN}` } },
				}),
				...(config.MCP_REQUEST_TIMEOUT_MS && { requestTimeoutMs: config.MCP_REQUEST_TIMEOUT_MS }),
			},
		},
	],
	provider,
	model: modelSettings(config),
	...(systemPrompt !== undefined && { systemPrompt }),
	// Every call allowed; confirmations follow the case's policy.
	approvalPolicy: () => APPROVAL_DECISIONS.ALLOW,
	confirmations: evalCase.elicitationPolicy === 'not-advertised' ? false : {},
	limits: {
		turns: evalCase.budget.maxTurns ?? config.EVAL_MAX_TURNS,
		toolCalls: evalCase.budget.maxToolCalls ?? config.EVAL_MAX_TOOL_CALLS,
		wallClockMs: evalCase.budget.maxWallClockMs ?? config.EVAL_MAX_WALLCLOCK_MS,
	},
	// No retries: a retry would hide the failure being measured.
	retries: { emptyReply: false, outputLimit: false },
	// `fail`: no score comes from a truncated conversation.
	contextWindow: { tokens: config.LLM_CONTEXT_LENGTH, policy: CONTEXT_POLICIES.FAIL },
	// No tool-result cap, so scores reflect the server's output rather than a host's truncation.
	clientInfo,
});

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The performance record; a tokenize endpoint that fails mid-run falls back to the estimated split. */
const recordPerformance = async (input: Parameters<typeof phrasingPerformance>[0]) => {
	try {
		return await phrasingPerformance(input);
	} catch {
		return phrasingPerformance({ ...input, counter: undefined });
	}
};

/**
 * Runs one phrasing of one case, once, and scores it.
 *
 * @returns The record, whatever happened: a host that fails to connect gives a void record naming the error.
 */
export const runPhrasing = async (input: PhrasingRun): Promise<EvalRecord> => {
	const { config, evalCase, phrasingIndex } = input;
	const phrasing = evalCase.phrasings[phrasingIndex] as string;
	const events: HostEvent[] = [];
	const startedAt = new Date();
	const policy = evalCase.elicitationPolicy;
	let host: McpHost | undefined;
	let error: string | undefined;
	let modelSurfaceHash = '';
	const priorTurns = evalCase.priorTurns ?? [];
	const priorRunIds: string[] = [];
	// Every request and response, as host-core sends and receives them, for the performance record.
	const recorder = recordingProvider(modelProvider(config));

	const onEvent = (event: HostEvent) => {
		events.push(event);
		if (event.type === EVENT_TYPES.INPUT_REQUIRED && policy !== 'not-advertised') {
			const answer = policyAnswer(policy, event.requestedSchema);
			// Answered after the listener returns, so host-core has finished announcing the question.
			queueMicrotask(() => host?.respond(event.questionId, answer));
		}
	};

	try {
		host = await McpHost.create({
			...hostOptions(config, evalCase, input.systemPrompt, input.clientInfo, recorder.provider),
			onEvent,
		});
		modelSurfaceHash = hashValue(host.surface());
		for (const turn of priorTurns) {
			const summary = await host.run({ message: turn });
			priorRunIds.push(summary.runId);
		}
		const runInput: RunInput =
			evalCase.entrypoint === 'query_arranger'
				? { prompt: { server: SERVER_KEY, name: 'query_arranger', arguments: { goal: phrasing } } }
				: { message: phrasing };
		await host.run(runInput);
	} catch (thrown) {
		error = errorMessage(thrown);
	} finally {
		await host?.close().catch(() => undefined);
	}

	const wallClockMs = Date.now() - startedAt.getTime();
	// Scores read the last turn only; a prior turn that failed in the serving stack voids the run as its own would.
	const priorTrajectories = priorRunIds.map((runId) =>
		readTrajectory(events.filter((event) => event.runId === runId)),
	);
	const trajectory = readTrajectory(events.filter((event) => !priorRunIds.includes(event.runId)));
	const priorVoid = priorTrajectories.map(voiding).find((each) => each.void);
	const voided = error
		? { void: true, voidReason: `run failed: ${error}` }
		: priorVoid
			? { void: true, voidReason: `prior turn: ${priorVoid.voidReason}` }
			: voiding(trajectory);
	return {
		recordVersion: RECORD_VERSION,
		evalRunId: input.evalRunId,
		caseId: evalCase.id,
		category: evalCase.category,
		phrasingIndex,
		phrasing,
		repeat: input.repeat,
		elicitationPolicy: policy,
		startedAt: startedAt.toISOString(),
		wallClockMs,
		hostRunId: events.find((event) => !priorRunIds.includes(event.runId))?.runId,
		modelSurfaceHash,
		...(priorTurns.length > 0 && {
			priorTurns: priorTrajectories.map((prior, index) => ({
				doneReason: prior.doneReason,
				message: priorTurns[index] ?? '',
				tools: prior.calls.map(({ tool }) => tool),
				total: prior.finalQuery?.total,
			})),
		}),
		...(error && { error }),
		trajectory,
		scores: voided.void
			? null
			: scoreRun(evalCase, trajectory, {
					...(input.inventory && { inventory: input.inventory }),
					priorTrajectories,
				}),
		...voided,
		performance: await recordPerformance({
			captured: recorder.captured,
			events,
			priorRunIds,
			creInstructions: input.systemPrompt,
			window: config.LLM_CONTEXT_LENGTH,
			wallClockMs,
			...(input.tokenCounter && { counter: input.tokenCounter }),
		}),
		...(config.EVAL_TRANSCRIPTS === 'on' && { events }),
	};
};
