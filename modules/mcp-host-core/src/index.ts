// mcp-client's errors and types used in host-core's own API, and the types those are built from, so a consumer needs no
// dependency on mcp-client.
export {
	type AuthProvider,
	type CallOutcome,
	type CallTiming,
	type CallToolResult,
	type CancelledOutcome,
	type ElicitResult,
	type Fetch,
	type InputFailedOutcome,
	type InputStateRejectedOutcome,
	InsecureTransportError,
	type McpClientOptions,
	type OutcomeFields,
	type OutputInvalidOutcome,
	type Prompt,
	type RejectedOutcome,
	type Resource,
	type ResourceTemplateType,
	ResponseTooLargeError,
	type ResultOutcome,
	type RoundsExceededOutcome,
	type ServerCapabilities,
	type SurfaceSnapshot,
	type Tool,
	type TransportErrorKind,
	type TransportErrorOutcome,
	UnsupportedSchemeError,
} from '@overture-stack/mcp-client';
export {
	type Answer,
	type ApprovalCall,
	type PendingApproval,
	type PendingConfirmation,
	type PendingQuestion,
	type RespondResult,
} from './answers.js';
export {
	APPROVAL_DECISIONS,
	CONTEXT_POLICIES,
	DENIED_BY,
	DONE_REASONS,
	EVENT_TYPES,
	HOST_OUTCOMES,
	ITEM_TYPES,
	LEFT_OUT_REASONS,
	MODEL_ERROR_KINDS,
	QUESTION_KINDS,
	RESPOND_RESULTS,
	RETRY_KINDS,
	RETURNED_DATA,
	ROLES,
	STOP_REASONS,
	STREAM_ITEM_TYPES,
	TOOL_CALL_KINDS,
} from './constants.js';
export { type ContextWindowSettings, DEFAULT_CHARS_PER_TOKEN, type ShortenedResult } from './context.js';
export {
	type EndpointIdentity,
	holdsRestrictedData,
	type ReturnedData,
	type ServerRecord,
	ServerSetError,
} from './crossing.js';
export type { DoneReason, HostEvent, RunLimits, RunServer, RunSummary, RunTotals } from './events.js';
export { McpHost, RunActiveError } from './host.js';
export {
	type ApprovalDecision,
	type ApprovalPolicy,
	type ApprovalRequest,
	type CarriedContent,
	type McpHostOptions,
	type RunInput,
	type ServerConfig,
} from './options.js';
export type { AssistantMessage, ConversationItem, FunctionCall, FunctionCallOutput, UserMessage } from './messages.js';
export type {
	FinalResponse,
	LlmProvider,
	ModelError,
	ModelErrorKind,
	ModelSettings,
	ProviderMalformedCall,
	ProviderRequest,
	ProviderStreamItem,
	ProviderToolCall,
	StopReason,
	TokenUsage,
} from './provider.js';
export {
	OpenAiCompatibleProvider,
	type OpenAiCompatibleOptions,
	OUTPUT_LIMIT_FIELDS,
	type OutputLimitField,
} from './providers/openAiCompatible.js';
export {
	type LeftOutTool,
	type ModelSurface,
	type SurfaceServer,
	type ToolDefinition,
	toModelSurface,
} from './registry.js';
export type { RetryKind, RetrySettings } from './reply.js';
export { type CallRecord, type CarryRecord, type ConversationState, STATE_VERSION } from './state.js';
export { type HostOutcome, renderToolResult, type ToolCallOutcome } from './toolMessages.js';
