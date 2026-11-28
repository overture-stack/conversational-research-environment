// The messages between the validation worker and the main thread.

/** A tool's output schema, by the tool's name. */
export type NamedSchema = [tool: string, schema: Record<string, unknown>];

/** What the main thread sends the worker. */
export type WorkerRequest =
	/** Replaces a client's schemas, and the validator compiling them. */
	| { type: 'register'; clientKey: string; schemas: NamedSchema[] }
	/** Forgets a client's schemas. */
	| { type: 'drop'; clientKey: string }
	/** Checks one result, sent as the JSON the server sent. */
	| { type: 'check'; id: number; clientKey: string; tool: string; json: string };

/** The worker's answer to a check: no `message` when the result is valid. */
export type WorkerReply = { id: number; message?: string };
