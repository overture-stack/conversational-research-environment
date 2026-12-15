import { type CallToolResult, type Tool } from '@modelcontextprotocol/client';

import { exceedsDepth, hasKey } from './json.js';
import { type OutputCheck } from './validationWorker.js';

export { type OutputCheck } from './validationWorker.js';

/**
 * The largest schema from a server, serialized. A larger `outputSchema` makes every result `output_invalid`, and a
 * larger elicitation `requestedSchema` ends the call as `input_failed`.
 */
export const MAX_OUTPUT_SCHEMA_BYTES = 64 * 1024;

/**
 * The deepest schema from a server, in JSON levels. A deeper `outputSchema` makes every result `output_invalid`, and a
 * deeper elicitation `requestedSchema` ends the call as `input_failed`.
 */
export const MAX_OUTPUT_SCHEMA_DEPTH = 32;

/** A tool's output schema, ready for the validation worker, or refused with the reason every result fails. */
export type ScreenedSchema = { schema: Record<string, unknown> } | { refused: string };

/** One snapshot's output schemas, by tool name. Only tools that declare an `outputSchema` have one. */
export type OutputSchemas = ReadonlyMap<string, ScreenedSchema>;

/**
 * Which limit a schema from a server breaks, if any: its depth first, so measuring its size can't overflow the stack,
 * then its size. Applies to a tool's `outputSchema` and an elicitation's `requestedSchema` alike.
 *
 * @param schema - The schema, as the server sent it.
 * @returns How the schema breaks a limit, such as "nests deeper than 32 levels", or `undefined` within both.
 */
export const schemaLimitBroken = (schema: unknown): string | undefined => {
	if (exceedsDepth(schema, MAX_OUTPUT_SCHEMA_DEPTH)) {
		return `nests deeper than ${MAX_OUTPUT_SCHEMA_DEPTH} levels`;
	}
	if (Buffer.byteLength(JSON.stringify(schema)) > MAX_OUTPUT_SCHEMA_BYTES) {
		return `is larger than ${MAX_OUTPUT_SCHEMA_BYTES} bytes`;
	}
	return undefined;
};

/**
 * Screens a server's schema before the validation worker compiles it: within the size and depth limits, and not
 * `$async`, which makes the SDK's validator return a promise that reads as valid and later rejects unhandled.
 */
const screen = (tool: Tool): ScreenedSchema => {
	const schema = tool.outputSchema as Record<string, unknown>;
	const broken = schemaLimitBroken(schema);
	if (broken) {
		return { refused: `Tool ${tool.name}'s outputSchema ${broken}` };
	}
	if (hasKey(schema, '$async')) {
		return { refused: `Tool ${tool.name}'s outputSchema is asynchronous ($async), which can't be checked` };
	}
	return { schema };
};

/**
 * Screens a snapshot's output schemas: within the size and depth limits, and not asynchronous.
 *
 * @param tools - The snapshot's tools.
 * @returns A screened schema for each tool that declares an `outputSchema`.
 */
export const screenOutputSchemas = (tools: readonly Tool[]): OutputSchemas =>
	new Map(tools.filter((tool) => tool.outputSchema !== undefined).map((tool) => [tool.name, screen(tool)] as const));

/** Asks the validation worker about one result. */
export type CheckContent = (tool: string, structuredContent: unknown) => Promise<OutputCheck>;

/**
 * Checks a tool's final result against its declared `outputSchema`.
 *
 * @remarks
 * As in the SDK's `callTool()`, an error result is never checked, and a result without `structuredContent`
 * fails. Unlike `callTool()`, a schema that was refused or does not compile does not stop the call: the tool runs,
 * and its result is `output_invalid`.
 *
 * @param options - The tool's name, its result, the latest snapshot's screened schemas, and the check to run.
 * @returns How the check ended.
 */
export const checkToolOutput = async ({
	check,
	name,
	result,
	schemas,
}: {
	check: CheckContent;
	name: string;
	result: CallToolResult;
	schemas: OutputSchemas;
}): Promise<OutputCheck> => {
	const screened = schemas.get(name);
	if (!screened || result.isError) {
		return { verdict: 'valid' };
	}
	if (result.structuredContent === undefined) {
		return {
			verdict: 'invalid',
			message: `Tool ${name} has an output schema but did not return structured content`,
		};
	}
	if ('refused' in screened) {
		return { verdict: 'invalid', message: screened.refused };
	}
	return check(name, result.structuredContent);
};
