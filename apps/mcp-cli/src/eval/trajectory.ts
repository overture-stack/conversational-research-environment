// What a run did, read from its host-core events. Every scorer reads this, never the model's prose alone.
import { EVENT_TYPES, type HostEvent } from '@overture-stack/mcp-host-core';

import { type Bucket, type PrimaryKey } from './cases.js';
import { PRIMARY_KEY_FIELDS, reduceQueryResult } from './queryResult.js';

/** Arranger's tools. Arranger knowledge lives in `eval`, never in the modules. */
export const EXECUTE_QUERY = 'execute_query';
export const BUILD_SQON = 'build_sqon';
export const GET_CATALOGUE_FIELDS = 'get_catalogue_fields';
export const LIST_CATALOGUES = 'list_catalogues';

/**
 * Why a tool call did not give the model a usable result (§ 3.2). Told apart by where the call failed, since only
 * `schema` and `semantic` say anything about the MCP server's surface:
 *
 * - `parse`: the call never formed (host-core's `malformed`); a serving-stack guard, not a quality metric.
 * - `unknownTool`: a well-formed call to a tool the server does not have.
 * - `schema`: rejected by the tool's input schema (the SDK's `Input validation error` prefix).
 * - `semantic`: any other error result: the server's own domain validation, such as an unknown field.
 * - `declined`: the confirmation was declined or cancelled, or the host's policy denied the call.
 * - `serverError`: a JSON-RPC error, or a result failing the tool's own output schema.
 * - `confirmationFailed`: the confirmation exchange itself failed (refused state, unanswerable form, too many rounds).
 * - `transport`: the request got no answer (network, timeout, closed); outside the model's control, so it voids the run.
 * - `notRun`: the host stopped the call before it ran.
 */
export const REJECTION_CAUSES = [
	'parse',
	'unknownTool',
	'schema',
	'semantic',
	'declined',
	'serverError',
	'confirmationFailed',
	'transport',
	'notRun',
] as const;
export type RejectionCause = (typeof REJECTION_CAUSES)[number];

/** The prefix the MCP SDK gives a call its input schema rejects (platform testing plan § 7, Phase 3). */
export const SCHEMA_REJECTION_PREFIX = 'Input validation error';

export type TrajectoryCall = {
	callId: string;
	server: string;
	tool: string;
	/** Parsed JSON arguments, or the raw string when they do not parse. */
	arguments: unknown;
	outcome?: string;
	isError?: boolean;
	/** Set when the call was rejected, with the start of the message the model was sent. */
	rejection?: { cause: RejectionCause; message?: string };
	/** For a `build_sqon` that returned a result: the SQON it built, which `sqon-not-from-build-sqon` checks against. */
	builtSqon?: unknown;
};

export type ExecuteQueryCall = {
	callId: string;
	catalogueId?: string;
	sqon?: unknown;
	queryType?: string;
	params: {
		aggregationFields?: unknown;
		aggregationsFilterThemselves?: boolean;
		first?: number;
		includeMissing?: boolean;
		offset?: number;
		sort?: unknown;
	};
	outcome?: string;
	isError?: boolean;
	/** `structuredContent.executed`, true only once the query ran against Arranger. */
	executed: boolean;
	total?: number;
	/** Distinct primary keys of the returned hits, in order, for a catalogue whose key fields are known. */
	primaryKeys?: PrimaryKey[];
	/** The buckets of each aggregation, by field name. */
	buckets?: Record<string, Bucket[]>;
	confirmation?: string;
};

export type Trajectory = {
	calls: TrajectoryCall[];
	executeQueries: ExecuteQueryCall[];
	/** The last `execute_query` that ran and returned a result: the one `outcomeMatch` reads. */
	finalQuery?: ExecuteQueryCall;
	doneReason?: string;
	doneDetail?: string;
	totals?: { turns: number; toolCalls: number; inputTokens: number; outputTokens: number; durationMs: number };
	/** The model's last text, when the run ended in an answer. */
	finalText?: string;
	malformedToolCalls: number;
	emptyReplies: number;
	/** Every rejected call, including malformed and unknown-tool calls, which have no `tool_call` event. */
	rejections: { callId: string; tool?: string; cause: RejectionCause; message?: string }[];
	modelErrors: { kind: string; message: string }[];
	confirmations: { asked: number; answers: string[] };
	/** From `run_started`. */
	surfaceHashes: Record<string, string>;
	modelDigest?: string;
	reportedContextWindow?: number;
	serverInfo?: { name: string; version: string };
};

const parseArguments = (raw: string): unknown => {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const pick = <T>(record: Record<string, unknown>, key: string, type: string): T | undefined =>
	typeof record[key] === type ? (record[key] as T) : undefined;

const MESSAGE_CHARS = 300;

/** The text of a tool result's content, as the model read it, shortened. */
const resultText = (result: unknown): string => {
	const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
	return content
		.map((item: unknown) => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
		.join(' ')
		.slice(0, MESSAGE_CHARS);
};

type ToolResultEvent = Extract<HostEvent, { type: typeof EVENT_TYPES.TOOL_RESULT }>;

/**
 * Why a tool call was rejected, or `undefined` when it gave the model a usable result.
 *
 * @param confirmation - The answer to the call's confirmation, when the server asked for one.
 */
export const classifyRejection = (
	event: Pick<ToolResultEvent, 'outcome' | 'isError'>,
	confirmation?: string,
): { cause: RejectionCause; message?: string } | undefined => {
	const outcome = event.outcome;
	switch (outcome.outcome) {
		case 'result': {
			const structured = isRecord(outcome.result.structuredContent) ? outcome.result.structuredContent : {};
			const text = resultText(outcome.result);
			if (event.isError || outcome.result.isError) {
				return { cause: text.startsWith(SCHEMA_REJECTION_PREFIX) ? 'schema' : 'semantic', message: text };
			}
			// `execute_query` answers a declined confirmation with a result that did not run.
			if (structured.executed === false) {
				const declined = confirmation !== undefined && confirmation !== 'accept';
				return { cause: declined ? 'declined' : 'semantic', message: text };
			}
			return undefined;
		}
		case 'rejected':
			return {
				cause: outcome.message.startsWith(SCHEMA_REJECTION_PREFIX) ? 'schema' : 'serverError',
				message: outcome.message.slice(0, MESSAGE_CHARS),
			};
		case 'output_invalid':
			return { cause: 'serverError', message: outcome.message.slice(0, MESSAGE_CHARS) };
		case 'input_state_rejected':
		case 'input_failed':
		case 'rounds_exceeded':
			return { cause: 'confirmationFailed', message: outcome.outcome };
		case 'cancelled':
		case 'denied':
			return { cause: 'declined', message: outcome.outcome };
		case 'transport_error':
			return { cause: 'transport', message: `${outcome.kind}: ${outcome.message}`.slice(0, MESSAGE_CHARS) };
		case 'malformed':
			return { cause: 'parse' };
		case 'unknown_tool':
			return { cause: 'unknownTool' };
		default:
			return { cause: 'notRun', message: outcome.outcome };
	}
};

/**
 * Reads a run's trajectory from its events.
 *
 * @param events - Every event of one run, in order.
 * @param keyFieldsFor - The primary-key fields of a catalogue's records, to read keys from `execute_query` hits.
 * Defaults to the Drug Discovery catalogues' fields.
 */
export const readTrajectory = (
	events: readonly HostEvent[],
	keyFieldsFor: (catalogueId: string | undefined) => string[] = (catalogueId) =>
		PRIMARY_KEY_FIELDS[catalogueId ?? ''] ?? [],
): Trajectory => {
	const trajectory: Trajectory = {
		calls: [],
		executeQueries: [],
		malformedToolCalls: 0,
		emptyReplies: 0,
		rejections: [],
		modelErrors: [],
		confirmations: { asked: 0, answers: [] },
		surfaceHashes: {},
	};
	const callsById = new Map<string, TrajectoryCall>();
	const queriesById = new Map<string, ExecuteQueryCall>();
	const questionCalls = new Map<string, string>();
	const confirmationsByCall = new Map<string, string>();
	let lastText: string | undefined;

	for (const event of events) {
		switch (event.type) {
			case EVENT_TYPES.RUN_STARTED:
				for (const server of event.servers) {
					trajectory.surfaceHashes[server.key] = server.hash;
					trajectory.serverInfo ??= server.server;
				}
				trajectory.modelDigest = event.modelDigest;
				trajectory.reportedContextWindow = event.reportedContextWindow;
				break;
			case EVENT_TYPES.MODEL_RESPONSE:
				lastText = event.response.text;
				break;
			case EVENT_TYPES.MALFORMED_TOOL_CALL:
				trajectory.malformedToolCalls += 1;
				break;
			case EVENT_TYPES.EMPTY_REPLY:
				trajectory.emptyReplies += 1;
				break;
			case EVENT_TYPES.MODEL_ERROR:
				trajectory.modelErrors.push({ kind: event.error.kind, message: event.error.message });
				break;
			case EVENT_TYPES.TOOL_CALL: {
				const args = parseArguments(event.arguments);
				const call: TrajectoryCall = {
					callId: event.callId,
					server: event.server,
					tool: event.tool,
					arguments: args,
				};
				callsById.set(event.callId, call);
				trajectory.calls.push(call);
				if (event.tool === EXECUTE_QUERY) {
					const record = isRecord(args) ? args : {};
					const query: ExecuteQueryCall = {
						callId: event.callId,
						catalogueId: pick(record, 'catalogueId', 'string'),
						sqon: record.sqon,
						queryType: pick(record, 'queryType', 'string'),
						params: {
							aggregationFields: record.aggregationFields,
							aggregationsFilterThemselves: pick(record, 'aggregationsFilterThemselves', 'boolean'),
							first: pick(record, 'first', 'number'),
							includeMissing: pick(record, 'includeMissing', 'boolean'),
							offset: pick(record, 'offset', 'number'),
							sort: record.sort,
						},
						executed: false,
					};
					queriesById.set(event.callId, query);
					trajectory.executeQueries.push(query);
				}
				break;
			}
			case EVENT_TYPES.INPUT_REQUIRED:
				trajectory.confirmations.asked += 1;
				questionCalls.set(event.questionId, event.callId);
				break;
			case EVENT_TYPES.INPUT_ANSWERED: {
				trajectory.confirmations.answers.push(event.answer.action);
				const callId = questionCalls.get(event.questionId) ?? '';
				confirmationsByCall.set(callId, event.answer.action);
				const query = queriesById.get(callId);
				if (query) {
					query.confirmation = event.answer.action;
				}
				break;
			}
			case EVENT_TYPES.TOOL_RESULT: {
				const call = callsById.get(event.callId);
				const rejection = classifyRejection(event, confirmationsByCall.get(event.callId));
				if (rejection) {
					trajectory.rejections.push({ callId: event.callId, tool: event.tool ?? call?.tool, ...rejection });
				}
				const structured =
					event.outcome.outcome === 'result' && isRecord(event.outcome.result.structuredContent)
						? event.outcome.result.structuredContent
						: undefined;
				if (call) {
					call.outcome = event.outcome.outcome;
					call.isError = event.isError;
					if (rejection) {
						call.rejection = rejection;
					} else if (call.tool === BUILD_SQON && structured && structured.sqon !== undefined) {
						call.builtSqon = structured.sqon;
					}
				}
				const query = queriesById.get(event.callId);
				if (query) {
					query.outcome = event.outcome.outcome;
					query.isError = event.isError;
					if (structured) {
						query.executed = structured.executed === true;
						query.total = pick(structured, 'total', 'number');
						if (query.executed) {
							const keyFields = keyFieldsFor(query.catalogueId);
							const reduced = reduceQueryResult(structured, keyFields, query.params.aggregationFields);
							if (keyFields.length > 0 && Array.isArray(structured.hits)) {
								query.primaryKeys = reduced.primaryKeys;
							}
							if (Object.keys(reduced.aggregations).length > 0) {
								query.buckets = Object.fromEntries(
									Object.entries(reduced.aggregations).map(([field, { buckets }]) => [
										field,
										buckets,
									]),
								);
							}
						}
					}
				}
				break;
			}
			case EVENT_TYPES.DONE:
				trajectory.doneReason = event.reason;
				trajectory.doneDetail = event.detail;
				trajectory.totals = event.totals;
				if (event.reason === 'answered') {
					trajectory.finalText = lastText;
				}
				break;
		}
	}

	trajectory.finalQuery = trajectory.executeQueries.findLast(
		(query) => query.outcome === 'result' && !query.isError && query.executed,
	);
	return trajectory;
};
