// Runs inside the validation worker, never in the main thread. It is bundled with the SDK's validator into one
// CommonJS script, held as a string, so it loads the same way wherever the module is bundled or packaged.
import { parentPort } from 'node:worker_threads';

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';

import { type WorkerReply, type WorkerRequest } from './validationProtocol.js';

type Validate = ReturnType<AjvJsonSchemaValidator['getValidator']>;

/** One client's schemas, compiled on first use by a validator of its own, so two clients' `$id`s never meet. */
type ClientSchemas = {
	compiled: Map<string, Validate | Error>;
	schemas: Map<string, Record<string, unknown>>;
	validator: AjvJsonSchemaValidator;
};

const clients = new Map<string, ClientSchemas>();

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const compiled = (client: ClientSchemas, tool: string): Validate | Error | undefined => {
	const known = client.compiled.get(tool);
	if (known) {
		return known;
	}
	const schema = client.schemas.get(tool);
	if (!schema) {
		return undefined;
	}
	try {
		const validate = client.validator.getValidator(schema);
		client.compiled.set(tool, validate);
		return validate;
	} catch (error) {
		const failure = new Error(`Tool ${tool} has an invalid outputSchema: ${errorMessage(error)}`);
		client.compiled.set(tool, failure);
		return failure;
	}
};

const check = (clientKey: string, tool: string, json: string): string | undefined => {
	const client = clients.get(clientKey);
	const validate = client && compiled(client, tool);
	if (!validate) {
		return `Tool ${tool} has no output schema registered`;
	}
	if (validate instanceof Error) {
		return validate.message;
	}
	try {
		const checked = validate(JSON.parse(json));
		return checked.valid
			? undefined
			: `Structured content does not match the tool's output schema: ${checked.errorMessage}`;
	} catch (error) {
		return `Failed to validate structured content: ${errorMessage(error)}`;
	}
};

parentPort?.on('message', (request: WorkerRequest) => {
	switch (request.type) {
		case 'register':
			clients.set(request.clientKey, {
				compiled: new Map(),
				schemas: new Map(request.schemas),
				validator: new AjvJsonSchemaValidator(),
			});
			return;
		case 'drop':
			clients.delete(request.clientKey);
			return;
		case 'check': {
			const message = check(request.clientKey, request.tool, request.json);
			const reply: WorkerReply = message === undefined ? { id: request.id } : { id: request.id, message };
			parentPort?.postMessage(reply);
			return;
		}
	}
});
