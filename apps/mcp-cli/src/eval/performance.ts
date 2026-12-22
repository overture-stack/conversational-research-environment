// Performance and context recording for `eval run` (platform testing plan § 3.4): per model request, the time it took,
// the tokens the serving stack counted, and the prompt split by what filled it; per phrasing, model time against
// tool time. A provider wrapper sees each request exactly as host-core sends it, so nothing in the modules changes.
import {
	EVENT_TYPES,
	type ConversationItem,
	type HostEvent,
	type LlmProvider,
	type ProviderRequest,
	type ProviderStreamItem,
	STREAM_ITEM_TYPES,
} from '@overture-stack/mcp-host-core';

import { EXECUTE_QUERY, GET_CATALOGUE_FIELDS } from './trajectory.js';

export const PERFORMANCE_VERSION = 1;

/**
 * What fills a request's prompt. `template` is the serving stack's chat template and formatting: counted only when a
 * tokenize endpoint measured the other parts, as what the measured prompt total holds beyond them.
 */
export const CONTEXT_COMPONENTS = [
	'creInstructions',
	'serverInstructions',
	'toolDefinitions',
	'conversation',
	'fieldLists',
	'queryResults',
	'otherToolResults',
	'template',
] as const;
export type ContextComponent = (typeof CONTEXT_COMPONENTS)[number];

export const COMPONENT_LABELS: Record<ContextComponent, string> = {
	creInstructions: 'CRE instructions',
	serverInstructions: 'server instructions',
	toolDefinitions: 'tool definitions',
	conversation: 'conversation',
	fieldLists: 'field lists',
	queryResults: 'query results',
	otherToolResults: 'other tool results',
	template: 'chat template',
};

/** Where each recorded number comes from, written into the manifest so a report can say. */
export const TIMING_SOURCES = {
	modelMs:
		"the harness's wall clock around each Chat Completions request; Ollama's /v1 endpoint reports no prompt " +
		'evaluation or generation durations, so none are recorded',
	toolMs: "mcp-client's wireMs per tools/call: the MCP server, Arranger and the search engine, without confirmation waits",
	confirmationWaitMs: "mcp-client's waitingMs: time answering the server's confirmations",
	completionTokensPerSecond:
		'completion tokens over the whole request time, prompt evaluation included: an end-to-end rate, not the ' +
		"serving stack's own generation speed",
	tokens: "the serving stack's usage on each response (prompt_tokens, completion_tokens)",
} as const;

export type ComponentRecord = Record<ContextComponent, number>;

export type SplitMethod = 'measured' | 'estimated' | 'not recorded';

/** One request's context budget. */
export type ContextSplit = {
	/**
	 * `measured`: each part counted by the serving stack's tokenize endpoint. `estimated`: each part's share of its
	 * characters, scaled so the parts sum to the measured prompt total. `not recorded`: no usage to scale by.
	 */
	method: SplitMethod;
	/** The window the run used. */
	window: number;
	/** The prompt tokens the serving stack counted; `null` when the request got no response. */
	promptTokens: number | null;
	/** `promptTokens` over the window. */
	fraction: number | null;
	chars: ComponentRecord;
	/** Each part's tokens, summing to `promptTokens`; `null` when not recorded. */
	tokens: ComponentRecord | null;
};

export type RequestRecord = {
	/** From 1 within the phrasing, prior turns included. */
	index: number;
	/** Host-core's turn within its run. */
	turn: number;
	hostRunId?: string;
	/** A turn of the case's prior conversation, sent before the phrasing. */
	priorTurn: boolean;
	startedAt: string;
	/** See {@link TIMING_SOURCES}. */
	modelMs: number;
	promptTokens: number | null;
	completionTokens: number | null;
	reasoningTokens?: number;
	completionTokensPerSecond: number | null;
	outcome: 'response' | 'error';
	stopReason?: string;
	errorKind?: string;
	/** MCP wire time of the tool calls this response made. */
	toolMs: number;
	context: ContextSplit;
};

export type ToolCallRecord = {
	callId: string;
	tool: string;
	catalogueId?: string;
	/** The request whose response made the call. */
	requestIndex: number | null;
	wireMs: number | null;
	waitingMs: number | null;
	/** The tool message the model was sent, in characters, and its tokens (measured or estimated as the split). */
	resultChars: number | null;
	resultTokens: number | null;
};

export type PhrasingPerformance = {
	performanceVersion: typeof PERFORMANCE_VERSION;
	splitMethod: SplitMethod;
	window: number;
	wallClockMs: number;
	/** Summed over requests. */
	modelMs: number;
	/** Summed MCP wire time. */
	toolMs: number;
	confirmationWaitMs: number;
	/** Wall clock less model, tool and confirmation time: connecting, the host's own work. */
	otherMs: number;
	promptTokensPeak: number | null;
	peakFraction: number | null;
	/** The request with the fullest prompt. */
	peakRequestIndex: number | null;
	completionTokens: number;
	/**
	 * Each tool's definition, by tool, in tokens: from the first request with a split, measured or estimated as it was.
	 * Absent from records written before it was recorded.
	 */
	toolDefinitionTokens?: Record<string, number>;
	requests: RequestRecord[];
	toolCalls: ToolCallRecord[];
};

/** A tokenize endpoint, when the serving stack has one. */
export type TokenCounter = { endpoint: string; count: (text: string) => Promise<number> };

/** The tokenizer as a run used it, for the manifest. */
export type TokenizerProbe = { counter?: TokenCounter; endpoint: string | null; note: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const emptyComponents = (): ComponentRecord =>
	Object.fromEntries(CONTEXT_COMPONENTS.map((component) => [component, 0])) as ComponentRecord;

/** The Arranger tool a model-facing name such as `mcp__arranger__get_catalogue_fields` calls. */
const toolOf = (name: string) => name.split('__').at(-1) ?? name;

const parseArgs = (raw: string): Record<string, unknown> => {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
};

/** The text of each part of a request, as Chat Completions sends it, and each tool message on its own. */
export type RequestTexts = {
	texts: Record<ContextComponent, string>;
	toolResults: { callId: string; tool: string; catalogueId?: string; text: string }[];
	/** Each tool's definition as it appears in `texts.toolDefinitions`. */
	toolDefinitions: { tool: string; text: string }[];
};

/**
 * Splits a request into its parts. The system prompt is the CRE's instructions, then the server's under host-core's
 * heading; tools are sent as Chat Completions function definitions; the model's own tool calls count as
 * conversation, and each tool message by the tool that produced it.
 *
 * @param creInstructions - The CRE's instructions, or `undefined` with EVAL_INSTRUCTIONS=off.
 */
export const requestTexts = (request: ProviderRequest, creInstructions: string | undefined): RequestTexts => {
	const texts = Object.fromEntries(CONTEXT_COMPONENTS.map((component) => [component, ''])) as Record<
		ContextComponent,
		string
	>;
	const system = request.systemPrompt;
	if (creInstructions && system.startsWith(creInstructions)) {
		texts.creInstructions = creInstructions;
		texts.serverInstructions = system.slice(creInstructions.length);
	} else {
		texts.serverInstructions = system;
	}
	const toolDefinitions = request.tools.map(({ name, description, parameters }) => ({
		tool: toolOf(name),
		text: JSON.stringify({
			type: 'function',
			function: { name, ...(description !== undefined && { description }), parameters },
		}),
	}));
	texts.toolDefinitions =
		toolDefinitions.length === 0 ? '' : `[${toolDefinitions.map(({ text }) => text).join(',')}]`;
	const calls = new Map<string, { tool: string; catalogueId?: string }>();
	const conversation: string[] = [];
	const toolResults: RequestTexts['toolResults'] = [];
	for (const item of request.messages as ConversationItem[]) {
		switch (item.type) {
			case 'message':
				conversation.push(item.text);
				break;
			case 'function_call': {
				const catalogueId = parseArgs(item.arguments).catalogueId;
				calls.set(item.callId, {
					tool: toolOf(item.name),
					...(typeof catalogueId === 'string' && { catalogueId }),
				});
				conversation.push(`${item.name}${item.arguments}`);
				break;
			}
			case 'function_call_output': {
				const call = calls.get(item.callId) ?? { tool: 'unknown' };
				toolResults.push({ callId: item.callId, ...call, text: item.output });
				break;
			}
		}
	}
	texts.conversation = conversation.join('\n');
	const join = (tools: (tool: string) => boolean) =>
		toolResults
			.filter(({ tool }) => tools(tool))
			.map(({ text }) => text)
			.join('\n');
	texts.fieldLists = join((tool) => tool === GET_CATALOGUE_FIELDS);
	texts.queryResults = join((tool) => tool === EXECUTE_QUERY);
	texts.otherToolResults = join((tool) => tool !== GET_CATALOGUE_FIELDS && tool !== EXECUTE_QUERY);
	return { texts, toolResults, toolDefinitions };
};

/**
 * Splits a whole number into integer parts proportional to the weights, summing exactly to the total (largest
 * remainder). All-zero weights give all zeros, and the total is then unassigned: the caller decides.
 */
export const apportion = <K extends string>(total: number, weights: Record<K, number>): Record<K, number> => {
	const keys = Object.keys(weights) as K[];
	const sum = keys.reduce((acc, key) => acc + Math.max(0, weights[key]), 0);
	const result = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
	if (sum === 0 || total <= 0) {
		return result;
	}
	const exact = keys.map((key) => ({ key, value: (Math.max(0, weights[key]) / sum) * total }));
	let assigned = 0;
	for (const { key, value } of exact) {
		result[key] = Math.floor(value);
		assigned += result[key];
	}
	const byRemainder = [...exact].sort((a, b) => b.value - Math.floor(b.value) - (a.value - Math.floor(a.value)));
	for (let index = 0; assigned < total; index = (index + 1) % byRemainder.length) {
		const { key } = byRemainder[index] as { key: K };
		result[key] += 1;
		assigned += 1;
	}
	return result;
};

const lengths = (texts: Record<ContextComponent, string>): ComponentRecord =>
	Object.fromEntries(CONTEXT_COMPONENTS.map((component) => [component, texts[component].length])) as ComponentRecord;

/**
 * The estimated split: each part's share of the characters, scaled so the parts sum to the measured prompt total.
 * The chat template's tokens are spread across the parts in proportion, so `template` stays 0.
 */
export const estimateSplit = (chars: ComponentRecord, promptTokens: number | null, window: number): ContextSplit => ({
	method: promptTokens === null ? 'not recorded' : 'estimated',
	window,
	promptTokens,
	fraction: promptTokens === null ? null : promptTokens / window,
	chars,
	tokens: promptTokens === null ? null : apportion(promptTokens, { ...chars, template: 0 }),
});

/**
 * The measured split: each part counted by the tokenize endpoint, and `template` what the serving stack's prompt
 * total holds beyond them. Without a prompt total (an error), the parts' sum stands in for it.
 */
export const measureSplit = async (
	texts: Record<ContextComponent, string>,
	promptTokens: number | null,
	window: number,
	counter: TokenCounter,
): Promise<ContextSplit> => {
	const tokens = emptyComponents();
	for (const component of CONTEXT_COMPONENTS) {
		if (component !== 'template' && texts[component] !== '') {
			tokens[component] = await counter.count(texts[component]);
		}
	}
	const counted = CONTEXT_COMPONENTS.reduce((sum, component) => sum + tokens[component], 0);
	const total = promptTokens ?? counted;
	tokens.template = total - counted;
	return { method: 'measured', window, promptTokens: total, fraction: total / window, chars: lengths(texts), tokens };
};

/** What the recording provider keeps per request, before the phrasing's events are known. */
export type CapturedRequest = {
	request: ProviderRequest;
	startedAt: string;
	modelMs: number;
	response?: Extract<ProviderStreamItem, { type: typeof STREAM_ITEM_TYPES.RESPONSE }>['response'];
	errorKind?: string;
};

/**
 * Wraps a provider so that every request and its response are kept, in order. Each `generate` is one request: the
 * harness turns retries off, so each matches one `model_request` event.
 */
export const recordingProvider = (inner: LlmProvider): { provider: LlmProvider; captured: CapturedRequest[] } => {
	const captured: CapturedRequest[] = [];
	const provider: LlmProvider = {
		url: inner.url,
		...(inner.sendsReasoning !== undefined && { sendsReasoning: inner.sendsReasoning }),
		async *generate(request, signal) {
			const entry: CapturedRequest = { request, startedAt: new Date().toISOString(), modelMs: 0 };
			captured.push(entry);
			const started = performance.now();
			try {
				for await (const item of inner.generate(request, signal)) {
					if (item.type === STREAM_ITEM_TYPES.RESPONSE) {
						entry.response = item.response;
					} else if (item.type === STREAM_ITEM_TYPES.ERROR) {
						entry.errorKind = item.error.kind;
					}
					yield item;
				}
			} finally {
				entry.modelMs = Math.round(performance.now() - started);
			}
		},
		...(inner.modelDigest && { modelDigest: inner.modelDigest.bind(inner) }),
		...(inner.contextWindow && { contextWindow: inner.contextWindow.bind(inner) }),
		...(inner.assertSettings && { assertSettings: inner.assertSettings.bind(inner) }),
		...(inner.reduceReasoning && { reduceReasoning: inner.reduceReasoning.bind(inner) }),
	};
	return { provider, captured };
};

/**
 * Each tool's definition in tokens: counted one by one with a tokenize endpoint, otherwise the request's tool
 * definition tokens shared out by each definition's characters.
 */
export const perToolTokens = async (
	definitions: readonly { tool: string; text: string }[],
	total: number,
	counter?: TokenCounter,
): Promise<Record<string, number>> => {
	if (counter) {
		const counted: Record<string, number> = {};
		for (const { tool, text } of definitions) {
			counted[tool] = await counter.count(text);
		}
		return counted;
	}
	return apportion(total, Object.fromEntries(definitions.map(({ tool, text }) => [tool, text.length])));
};

const callTiming = (outcome: unknown) => ({
	wireMs: isRecord(outcome) && typeof outcome.wireMs === 'number' ? outcome.wireMs : null,
	waitingMs: isRecord(outcome) && typeof outcome.waitingMs === 'number' ? outcome.waitingMs : null,
});

/**
 * Builds one phrasing's performance record from the captured requests and its events.
 *
 * @param input.priorRunIds - Host runs of the case's prior turns, whose requests are marked as such.
 * @param input.counter - The tokenize endpoint, when there is one; otherwise the split is estimated.
 */
export const phrasingPerformance = async (input: {
	captured: readonly CapturedRequest[];
	events: readonly HostEvent[];
	priorRunIds: readonly string[];
	creInstructions: string | undefined;
	window: number;
	wallClockMs: number;
	counter?: TokenCounter;
}): Promise<PhrasingPerformance> => {
	const { captured, events, window } = input;
	const modelRequests = events.filter(
		(event): event is Extract<HostEvent, { type: typeof EVENT_TYPES.MODEL_REQUEST }> =>
			event.type === EVENT_TYPES.MODEL_REQUEST,
	);
	// Tool calls belong to the request whose response made them: the last `model_request` before each.
	const toolCalls: ToolCallRecord[] = [];
	const byCall = new Map<string, ToolCallRecord>();
	let requestIndex = 0;
	for (const event of events) {
		if (event.type === EVENT_TYPES.MODEL_REQUEST) {
			requestIndex += 1;
		} else if (event.type === EVENT_TYPES.TOOL_CALL) {
			const catalogueId = parseArgs(event.arguments).catalogueId;
			const record: ToolCallRecord = {
				callId: event.callId,
				tool: event.tool,
				...(typeof catalogueId === 'string' && { catalogueId }),
				requestIndex: requestIndex || null,
				wireMs: null,
				waitingMs: null,
				resultChars: null,
				resultTokens: null,
			};
			byCall.set(event.callId, record);
			toolCalls.push(record);
		} else if (event.type === EVENT_TYPES.TOOL_RESULT) {
			const record = byCall.get(event.callId);
			if (record) {
				Object.assign(record, callTiming(event.outcome));
			}
		}
	}

	const requests: RequestRecord[] = [];
	let toolDefinitionTokens: Record<string, number> | undefined;
	for (const [position, entry] of captured.entries()) {
		const index = position + 1;
		const event = modelRequests[position];
		const usage = entry.response?.usage;
		const promptTokens = usage?.inputTokens ?? null;
		const completionTokens = usage?.outputTokens ?? null;
		const { texts, toolResults, toolDefinitions } = requestTexts(entry.request, input.creInstructions);
		const context = input.counter
			? await measureSplit(texts, promptTokens, window, input.counter)
			: estimateSplit(lengths(texts), promptTokens, window);
		// The definitions are the same in every request, so the first split gives each tool's share.
		if (!toolDefinitionTokens && context.tokens && toolDefinitions.length > 0) {
			toolDefinitionTokens = await perToolTokens(toolDefinitions, context.tokens.toolDefinitions, input.counter);
		}
		// Each tool message's size, the first time it is sent, in the same unit as the split.
		const totalChars = CONTEXT_COMPONENTS.reduce((sum, component) => sum + context.chars[component], 0);
		for (const result of toolResults) {
			const record = byCall.get(result.callId);
			if (!record || record.resultChars !== null) {
				continue;
			}
			record.resultChars = result.text.length;
			record.resultTokens = input.counter
				? await input.counter.count(result.text)
				: promptTokens === null || totalChars === 0
					? null
					: Math.round((result.text.length / totalChars) * promptTokens);
		}
		requests.push({
			index,
			turn: event?.turn ?? index,
			...(event && { hostRunId: event.runId }),
			priorTurn: event ? input.priorRunIds.includes(event.runId) : false,
			startedAt: entry.startedAt,
			modelMs: entry.modelMs,
			promptTokens,
			completionTokens,
			...(usage?.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
			completionTokensPerSecond:
				completionTokens !== null && entry.modelMs > 0
					? Math.round((completionTokens / entry.modelMs) * 10_000) / 10
					: null,
			outcome: entry.response ? 'response' : 'error',
			...(entry.response && { stopReason: entry.response.stopReason }),
			...(entry.errorKind && { errorKind: entry.errorKind }),
			toolMs: toolCalls
				.filter((call) => call.requestIndex === index)
				.reduce((sum, call) => sum + (call.wireMs ?? 0), 0),
			context,
		});
	}

	const modelMs = requests.reduce((sum, request) => sum + request.modelMs, 0);
	const toolMs = toolCalls.reduce((sum, call) => sum + (call.wireMs ?? 0), 0);
	const confirmationWaitMs = toolCalls.reduce((sum, call) => sum + (call.waitingMs ?? 0), 0);
	const peak = requests.reduce<RequestRecord | undefined>(
		(best, request) =>
			request.promptTokens !== null && (best?.promptTokens ?? -1) < request.promptTokens ? request : best,
		undefined,
	);
	const methods = new Set(
		requests.map(({ context }) => context.method).filter((method) => method !== 'not recorded'),
	);
	return {
		performanceVersion: PERFORMANCE_VERSION,
		splitMethod: methods.has('measured') ? 'measured' : methods.has('estimated') ? 'estimated' : 'not recorded',
		window,
		wallClockMs: input.wallClockMs,
		modelMs,
		toolMs,
		confirmationWaitMs,
		otherMs: Math.max(0, input.wallClockMs - modelMs - toolMs - confirmationWaitMs),
		promptTokensPeak: peak?.promptTokens ?? null,
		peakFraction: peak?.promptTokens == null ? null : peak.promptTokens / window,
		peakRequestIndex: peak?.index ?? null,
		completionTokens: requests.reduce((sum, request) => sum + (request.completionTokens ?? 0), 0),
		...(toolDefinitionTokens && { toolDefinitionTokens }),
		requests,
		toolCalls,
	};
};
