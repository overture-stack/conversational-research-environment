import assert from 'node:assert/strict';
import path from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import * as index from './index.js';

// The module's public surface. A change to either list is a change to the API, so it is reviewed here.
const RUNTIME_EXPORTS = [
	'APPROVAL_DECISIONS',
	'CONTEXT_POLICIES',
	'DEFAULT_CHARS_PER_TOKEN',
	'DENIED_BY',
	'DONE_REASONS',
	'EVENT_TYPES',
	'holdsRestrictedData',
	'HOST_OUTCOMES',
	'InsecureTransportError',
	'ITEM_TYPES',
	'LEFT_OUT_REASONS',
	'McpHost',
	'MODEL_ERROR_KINDS',
	'OpenAiCompatibleProvider',
	'OUTPUT_LIMIT_FIELDS',
	'QUESTION_KINDS',
	'renderToolResult',
	'RESPOND_RESULTS',
	'ResponseTooLargeError',
	'RETRY_KINDS',
	'RETURNED_DATA',
	'ROLES',
	'RunActiveError',
	'ServerSetError',
	'STATE_VERSION',
	'STOP_REASONS',
	'STREAM_ITEM_TYPES',
	'TOOL_CALL_KINDS',
	'toModelSurface',
	'UnsupportedSchemeError',
];

const TYPE_EXPORTS = [
	'Answer',
	'ApprovalCall',
	'ApprovalDecision',
	'ApprovalPolicy',
	'ApprovalRequest',
	'AssistantMessage',
	'AuthProvider',
	'CallOutcome',
	'CallRecord',
	'CallTiming',
	'CallToolResult',
	'CancelledOutcome',
	'CarriedContent',
	'CarryRecord',
	'ContextWindowSettings',
	'ConversationItem',
	'ConversationState',
	'DoneReason',
	'ElicitResult',
	'EndpointIdentity',
	'Fetch',
	'FinalResponse',
	'FunctionCall',
	'FunctionCallOutput',
	'HostEvent',
	'HostOutcome',
	'InputFailedOutcome',
	'InputStateRejectedOutcome',
	'LeftOutTool',
	'LlmProvider',
	'McpClientOptions',
	'McpHostOptions',
	'ModelError',
	'ModelErrorKind',
	'ModelSettings',
	'ModelSurface',
	'OpenAiCompatibleOptions',
	'OutcomeFields',
	'OutputInvalidOutcome',
	'OutputLimitField',
	'PendingApproval',
	'PendingConfirmation',
	'PendingQuestion',
	'Prompt',
	'ProviderMalformedCall',
	'ProviderRequest',
	'ProviderStreamItem',
	'ProviderToolCall',
	'RejectedOutcome',
	'Resource',
	'ResourceTemplateType',
	'RespondResult',
	'ResultOutcome',
	'RetryKind',
	'RetrySettings',
	'ReturnedData',
	'RoundsExceededOutcome',
	'RunInput',
	'RunLimits',
	'RunServer',
	'RunSummary',
	'RunTotals',
	'ServerCapabilities',
	'ServerConfig',
	'ServerRecord',
	'ShortenedResult',
	'StopReason',
	'SurfaceServer',
	'SurfaceSnapshot',
	'TokenUsage',
	'Tool',
	'ToolCallOutcome',
	'ToolDefinition',
	'TransportErrorKind',
	'TransportErrorOutcome',
	'UserMessage',
];

const namesApart = (actual: Iterable<string>, expected: readonly string[]): { missing: string[]; extra: string[] } => {
	const actualNames = new Set(actual);
	return {
		missing: expected.filter((name) => !actualNames.has(name)).sort(),
		extra: [...actualNames].filter((name) => !expected.includes(name)).sort(),
	};
};

// The name of every export of the index, types included, as the compiler resolves it.
const compiledExportNames = (): string[] => {
	const indexPath = fileURLToPath(new URL('./index.ts', import.meta.url));
	const configPath = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
	const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
	const { options } = ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(configPath));
	const program = ts.createProgram({ rootNames: [indexPath], options });
	const sourceFile = program.getSourceFile(indexPath);
	assert.ok(sourceFile, 'index.ts is in the program');

	// An export the compiler cannot resolve, such as one from a stale build of mcp-client, would be left out silently.
	const errors = ts
		.getPreEmitDiagnostics(program, sourceFile)
		.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
	assert.deepEqual(errors, []);

	const checker = program.getTypeChecker();
	const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
	assert.ok(moduleSymbol, 'index.ts is a module');
	return checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.getName());
};

suite('index', () => {
	test('exports the listed runtime values and no others', () => {
		assert.deepEqual(namesApart(Object.keys(index), RUNTIME_EXPORTS), { missing: [], extra: [] });
	});

	test('exports the listed runtime values and types and no others', () => {
		assert.deepEqual(namesApart(compiledExportNames(), [...RUNTIME_EXPORTS, ...TYPE_EXPORTS]), {
			missing: [],
			extra: [],
		});
	});
});
