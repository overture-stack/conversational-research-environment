// A case's elicitation policy, as the scripted answer to a server's confirmation.
import { type Answer } from '@overture-stack/mcp-host-core';

import { type ElicitationPolicy } from './cases.js';

type JsonSchemaProperty = { type?: string; default?: unknown };

/** What an elicitation form field may hold. */
type FormValue = string | number | boolean | string[];

const isFormValue = (value: unknown): value is FormValue =>
	['string', 'number', 'boolean'].includes(typeof value) ||
	(Array.isArray(value) && value.every((item) => typeof item === 'string'));

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The content an `accept` sends: `true` for every boolean property (for Arranger, `{ confirm: true }`), and each
 * other property's default where its schema gives one.
 *
 * @returns `undefined` when a required property has neither, so the form cannot be filled.
 */
export const acceptContent = (requestedSchema: unknown): Record<string, FormValue> | undefined => {
	const properties =
		isRecord(requestedSchema) && isRecord(requestedSchema.properties) ? requestedSchema.properties : {};
	const required =
		isRecord(requestedSchema) && Array.isArray(requestedSchema.required) ? requestedSchema.required : [];
	const content: Record<string, FormValue> = {};
	for (const [name, raw] of Object.entries(properties)) {
		const property = (isRecord(raw) ? raw : {}) as JsonSchemaProperty;
		if (property.type === 'boolean') {
			content[name] = true;
		} else if (isFormValue(property.default)) {
			content[name] = property.default;
		}
	}
	return required.every((name) => typeof name === 'string' && name in content) ? content : undefined;
};

/**
 * The answer to one confirmation under a policy. `not-advertised` never gets here: the host declares no
 * `elicitation`, so the server asks nothing.
 */
export const policyAnswer = (
	policy: Exclude<ElicitationPolicy, 'not-advertised'>,
	requestedSchema: unknown,
): Answer => {
	if (policy === 'decline') {
		return { action: 'decline' };
	}
	const content = acceptContent(requestedSchema);
	return content ? { action: 'accept', content } : { action: 'decline' };
};
