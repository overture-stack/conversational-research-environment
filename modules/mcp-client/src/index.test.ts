import assert from 'node:assert/strict';
import path from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import * as index from './index.js';

// The module's public surface. A change to either list is a change to the API, so it is reviewed here.
const RUNTIME_EXPORTS = [
	'assertCredentialTransport',
	'assertHttpScheme',
	'canonicalizeSurface',
	'DEFAULT_MAX_RESPONSE_BYTES',
	'DEFAULT_MAX_ROUNDS',
	'DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS',
	'hashSurface',
	'InsecureTransportError',
	'MAX_OUTPUT_SCHEMA_BYTES',
	'MAX_OUTPUT_SCHEMA_DEPTH',
	'MAX_OUTPUT_VALIDATION_HEAP_MB',
	'MAX_RESPONSE_BYTES_CEILING',
	'McpClient',
	'PROTOCOL_REVISION',
	'ReconnectRequiredError',
	'ResponseTooLargeError',
	'toSurfaceSnapshot',
	'UnsupportedSchemeError',
];

const TYPE_EXPORTS = [
	'AuthProvider',
	'CallOptions',
	'CallOutcome',
	'CallTiming',
	'CallToolResult',
	'CancelledOutcome',
	'DiscoverResult',
	'ElicitResult',
	'Fetch',
	'GetPromptResult',
	'InputFailedOutcome',
	'InputQuestion',
	'InputResolver',
	'InputStateRejectedOutcome',
	'ListPromptsResult',
	'ListResourcesResult',
	'ListResourceTemplatesResult',
	'ListToolsResult',
	'McpClientOptions',
	'OutcomeFields',
	'OutputInvalidOutcome',
	'Prompt',
	'RawSurface',
	'ReadResourceResult',
	'RejectedOutcome',
	'Resource',
	'ResourceTemplateType',
	'ResultOutcome',
	'RoundInfo',
	'RoundsExceededOutcome',
	'ServerCapabilities',
	'SurfaceChange',
	'SurfaceChangeKind',
	'SurfaceRecord',
	'SurfaceSnapshot',
	'Tool',
	'TransportErrorKind',
	'TransportErrorOutcome',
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

	// An export the compiler cannot resolve, such as one from a stale build of a dependency, would be left out silently.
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
