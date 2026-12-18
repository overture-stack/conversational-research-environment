// One worker per process checks every client's results against their output schemas, so a server's schema can take
// neither the main thread's time nor its memory. Under Electron, the main process and its workers share one heap
// region of about 4 GB, so the worker is shared rather than one per server, and its heap has a ceiling.
//
// The queue lives here, not in the worker: a check is sent only when the worker is free, and timed from then, so a
// slow check delays the others without failing them, and a worker that is ended loses nothing still waiting.
import { Worker, type WorkerOptions } from 'node:worker_threads';

import { OUTPUT_VALIDATION_WORKER_SOURCE } from './generated/outputValidationWorkerSource.js';
import { type NamedSchema, type WorkerReply, type WorkerRequest } from './validationProtocol.js';

/**
 * How long one check may take, by default: start-up and compiling included, sending the result not. About three times
 * the slowest cold-start check measured for a result the default heap admits, to allow for slower machines and load.
 */
export const DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS = 6_000;

/**
 * The largest heap the worker may have, in MB, so that it and the main process fit their shared region even with a
 * response of the costliest shape measured.
 */
export const MAX_OUTPUT_VALIDATION_HEAP_MB = 736;

// The estimate charges a result for its characters, its objects and arrays, and its keys made only of digits: empty
// objects need about five times the heap per character of Arranger's long values, and objects keyed by an index, such
// as `{"33":0}`, about nine times. `.dev/docs/mcp-host/scripts/validation-limits/measure.cjs` measured the coefficients
// under Electron 45.3.4, and prints each shape's need beside this estimate. Objects with a different key each need
// about twice their estimate, so they get only about their need; `.dev/tech-debt.md` tracks the fix.

/** The worker's heap besides the result it checks, in MB. */
const BASE_HEAP_MB = 12;

/** The worker's heap per million characters of a result's JSON, in MB, for CJK, the costliest characters measured. */
const HEAP_MB_PER_MILLION_CHARACTERS = 4.1;

/** The worker's heap per million objects and arrays in a result, in MB, in addition to their characters. */
const HEAP_MB_PER_MILLION_CONTAINERS = 21;

/**
 * The worker's heap per million keys made only of digits, in MB, beyond their objects. V8 stores such a key as an
 * array element, with room for the elements below a small index.
 */
const HEAP_MB_PER_MILLION_INDEX_KEYS = 130;

/** Objects and arrays per character in the densest Arranger-shaped result measured, used to size a client's heap. */
const ARRANGER_CONTAINERS_PER_CHARACTER = 1 / 8;

/**
 * How much more heap a result is given than it is estimated to need. Under Electron, a worker that runs out of heap
 * with a large result just under its limit can abort the whole process rather than end alone, so no result is sent
 * that would come near the limit.
 */
const HEAP_MARGIN = 2;

const OPEN_BRACE = 0x7b;
const OPEN_BRACKET = 0x5b;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const ZERO = 0x30;
const NINE = 0x39;

/** What the heap estimate counts in a result's JSON, besides its characters. */
type JsonCounts = {
	/** Objects and arrays. */
	containers: number;
	/** Keys made only of digits, which V8 stores as array elements. */
	indexKeys: number;
};

/** The heap, in MB, given to a result with this many characters, objects and arrays, and index keys. */
const heapMbFor = (characters: number, { containers, indexKeys }: JsonCounts): number =>
	HEAP_MARGIN *
	(BASE_HEAP_MB +
		(HEAP_MB_PER_MILLION_CHARACTERS * characters) / 1_000_000 +
		(HEAP_MB_PER_MILLION_CONTAINERS * containers) / 1_000_000 +
		(HEAP_MB_PER_MILLION_INDEX_KEYS * indexKeys) / 1_000_000);

/** Whether a character code is JSON whitespace. */
const isWhitespace = (code: number): boolean => code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;

/**
 * Counts a JSON text's objects and arrays and its keys made only of digits, in one pass, skipping brackets inside
 * strings. An escape inside a key counts as a digit, so `"\u0033"` can't hide an index; this can only overestimate.
 */
const countsIn = (json: string): JsonCounts => {
	const { length } = json;
	let containers = 0;
	let indexKeys = 0;
	let index = 0;
	while (index < length) {
		const code = json.charCodeAt(index);
		if (code === QUOTE) {
			let end = index + 1;
			let digitsOnly = true;
			while (end < length) {
				const inner = json.charCodeAt(end);
				if (inner === QUOTE) {
					break;
				}
				if (inner === BACKSLASH) {
					end += 2;
					continue;
				}
				if (inner < ZERO || inner > NINE) {
					digitsOnly = false;
				}
				end++;
			}
			if (digitsOnly && end > index + 1) {
				let next = end + 1;
				while (next < length && isWhitespace(json.charCodeAt(next))) {
					next++;
				}
				if (json.charCodeAt(next) === COLON) {
					indexKeys++;
				}
			}
			index = end + 1;
		} else {
			if (code === OPEN_BRACE || code === OPEN_BRACKET) {
				containers++;
			}
			index++;
		}
	}
	return { containers, indexKeys };
};

/**
 * Whether a result's JSON can be checked within a heap, with twice the room it is estimated to need.
 *
 * @param json - The result, as JSON.
 * @param heapMb - The worker's heap limit, in MB.
 * @returns `false` for a result to refuse rather than send.
 */
export const fitsHeap = (json: string, heapMb: number): boolean => heapMbFor(json.length, countsIn(json)) <= heapMb;

/**
 * The heap the worker needs to check the largest Arranger-shaped result a client can receive, up to
 * {@link MAX_OUTPUT_VALIDATION_HEAP_MB}. It takes the result's structured content as half the response, since a result
 * carries its content as text too. A result denser in objects than Arranger's fits only at a smaller size, and is
 * refused as too large to check beyond it.
 *
 * @param maxResponseBytes - The client's response limit.
 * @returns The heap, in MB.
 */
export const outputValidationHeapMbFor = (maxResponseBytes: number): number => {
	const characters = maxResponseBytes / 2;
	return Math.min(
		MAX_OUTPUT_VALIDATION_HEAP_MB,
		Math.ceil(heapMbFor(characters, { containers: characters * ARRANGER_CONTAINERS_PER_CHARACTER, indexKeys: 0 })),
	);
};

/**
 * How the worker is started: from its script as a string, with none of this process's flags, such as
 * `--input-type=module` or a loader's hooks, which would change how the script runs.
 *
 * @param heapMb - The heap limit, in MB.
 * @returns The worker's options.
 */
export const validationWorkerOptions = (heapMb: number): WorkerOptions => ({
	eval: true,
	execArgv: [],
	resourceLimits: { maxOldGenerationSizeMb: heapMb },
});

/** How a result's check ended. */
export type OutputCheck =
	| { verdict: 'valid' }
	| { verdict: 'invalid'; message: string }
	/** The caller's signal aborted the check. */
	| { verdict: 'cancelled' }
	/** The client closed during the check. */
	| { verdict: 'closed' };

/** One result to check. */
export type CheckRequest = {
	clientKey: string;
	tool: string;
	structuredContent: unknown;
	timeoutMs: number;
	signal?: AbortSignal;
};

type Pending = CheckRequest & { id: number; settle: (check: OutputCheck) => void };

type Running = { pending: Pending; timer: NodeJS.Timeout; worker: Worker };

/** The shared validation worker, its queue, and every client's schemas. */
export class ValidationWorker {
	readonly #clients = new Map<string, { heapMb: number; schemas: NamedSchema[] }>();
	readonly #queue: Pending[] = [];
	#heapMb: number | undefined;
	#nextId = 1;
	#running: Running | undefined;
	#worker: Worker | undefined;

	/** How many clients have schemas registered. */
	get clients(): number {
		return this.#clients.size;
	}

	/** The running worker's heap limit, in MB, or `undefined` when none is running. */
	get heapMb(): number | undefined {
		return this.#worker ? this.#heapMb : undefined;
	}

	/** Whether a worker is running. */
	get running(): boolean {
		return this.#worker !== undefined;
	}

	/**
	 * Registers a client's schemas, replacing any it registered before.
	 *
	 * @param clientKey - The client.
	 * @param schemas - Its tools' output schemas, already screened.
	 * @param heapMb - The heap its results need. The worker runs with the largest any client needs.
	 */
	register(clientKey: string, schemas: NamedSchema[], heapMb: number): void {
		this.#clients.set(clientKey, { heapMb, schemas });
		this.#post({ type: 'register', clientKey, schemas });
		this.#replaceIfTooSmall();
	}

	/**
	 * Forgets a client, ending its checks as `closed`, and stops the worker once no client is left.
	 *
	 * @param clientKey - The client.
	 */
	drop(clientKey: string): void {
		this.#clients.delete(clientKey);
		for (const pending of this.#queue.filter((waiting) => waiting.clientKey === clientKey)) {
			this.#unqueue(pending);
			pending.settle({ verdict: 'closed' });
		}
		if (this.#running?.pending.clientKey === clientKey) {
			// Stopped rather than left to finish, so the next client's check never waits behind it.
			this.#finish({ verdict: 'closed' }, { stop: true });
		}
		this.#post({ type: 'drop', clientKey });
		if (this.#clients.size === 0) {
			this.stop();
		}
	}

	/**
	 * Checks one result, once every check ahead of it has finished.
	 *
	 * @param request - The result, its client and tool, the time limit, and the caller's signal.
	 * @returns How the check ended. Never rejects.
	 */
	check(request: CheckRequest): Promise<OutputCheck> {
		if (request.signal?.aborted) {
			return Promise.resolve({ verdict: 'cancelled' });
		}
		return new Promise((resolve) => {
			// Removes the abort listener once the check settles, however it settles.
			const settled = new AbortController();
			const pending: Pending = {
				...request,
				id: this.#nextId++,
				settle: (check) => {
					settled.abort();
					resolve(check);
				},
			};
			request.signal?.addEventListener('abort', () => this.#cancel(pending), {
				once: true,
				signal: settled.signal,
			});
			this.#queue.push(pending);
			this.#pump();
		});
	}

	/** Stops the worker, if one is running. Checks still waiting start a new one. */
	stop(): void {
		const worker = this.#worker;
		this.#worker = undefined;
		this.#heapMb = undefined;
		void worker?.terminate();
	}

	#cancel(pending: Pending): void {
		if (this.#running?.pending === pending) {
			this.#finish({ verdict: 'cancelled' }, { stop: true });
			return;
		}
		this.#unqueue(pending);
		pending.settle({ verdict: 'cancelled' });
	}

	#unqueue(pending: Pending): void {
		const index = this.#queue.indexOf(pending);
		if (index >= 0) {
			this.#queue.splice(index, 1);
		}
	}

	#requiredHeapMb(): number {
		return Math.max(0, ...[...this.#clients.values()].map(({ heapMb }) => heapMb));
	}

	#replaceIfTooSmall(): void {
		if (this.#worker && !this.#running && (this.#heapMb ?? 0) < this.#requiredHeapMb()) {
			this.stop();
		}
	}

	#post(request: WorkerRequest): void {
		this.#worker?.postMessage(request);
	}

	#start(): Worker {
		const heapMb = this.#requiredHeapMb();
		const worker = new Worker(OUTPUT_VALIDATION_WORKER_SOURCE, validationWorkerOptions(heapMb));
		worker.unref();
		worker.on('message', (reply: WorkerReply) => {
			if (this.#running?.worker === worker && this.#running.pending.id === reply.id) {
				this.#finish(
					reply.message === undefined ? { verdict: 'valid' } : { verdict: 'invalid', message: reply.message },
				);
			}
		});
		worker.on('error', (error: Error & { code?: string }) => {
			if (this.#running?.worker === worker) {
				this.#finish(
					{
						verdict: 'invalid',
						message:
							error.code === 'ERR_WORKER_OUT_OF_MEMORY'
								? `Validating structured content ran out of memory: outputValidationMaxHeapMb (${heapMb} MB)`
								: `Validating structured content failed: ${error.message}`,
					},
					{ stop: true },
				);
			}
		});
		worker.on('exit', () => {
			if (this.#running?.worker === worker) {
				this.#finish(
					{ verdict: 'invalid', message: 'The output validation worker stopped during the check' },
					{ stop: true },
				);
			}
			if (this.#worker === worker) {
				this.#worker = undefined;
				this.#heapMb = undefined;
			}
		});
		for (const [clientKey, { schemas }] of this.#clients) {
			worker.postMessage({ type: 'register', clientKey, schemas } satisfies WorkerRequest);
		}
		this.#worker = worker;
		this.#heapMb = heapMb;
		return worker;
	}

	#pump(): void {
		if (this.#running) {
			return;
		}
		const pending = this.#queue.shift();
		if (!pending) {
			return;
		}
		const json = (() => {
			try {
				return JSON.stringify(pending.structuredContent);
			} catch {
				// A server controls the nesting, and deep enough nesting overflows the stack.
				return undefined;
			}
		})();
		if (json === undefined) {
			pending.settle({ verdict: 'invalid', message: 'Structured content nests too deeply to check' });
			this.#pump();
			return;
		}
		const heapMb = this.#worker ? (this.#heapMb ?? 0) : this.#requiredHeapMb();
		if (!fitsHeap(json, heapMb)) {
			pending.settle({
				verdict: 'invalid',
				message: `Structured content is too large to check within outputValidationMaxHeapMb (${heapMb} MB)`,
			});
			this.#pump();
			return;
		}
		const worker = this.#worker ?? this.#start();
		worker.postMessage({
			type: 'check',
			id: pending.id,
			clientKey: pending.clientKey,
			tool: pending.tool,
			json,
		} satisfies WorkerRequest);
		const timer = setTimeout(
			() =>
				this.#finish(
					{
						verdict: 'invalid',
						message: `Validating structured content took longer than outputValidationTimeoutMs (${pending.timeoutMs} ms)`,
					},
					{ stop: true },
				),
			pending.timeoutMs,
		);
		this.#running = { pending, timer, worker };
	}

	/** Settles the running check, stopping its worker if asked, then sends the next. */
	#finish(check: OutputCheck, { stop = false } = {}): void {
		const running = this.#running;
		if (!running) {
			return;
		}
		this.#running = undefined;
		clearTimeout(running.timer);
		if (stop && this.#worker === running.worker) {
			this.stop();
		}
		running.pending.settle(check);
		this.#replaceIfTooSmall();
		this.#pump();
	}
}

const shared: { worker?: ValidationWorker } = {};

/** The process's one validation worker, shared by every client. */
export const sharedValidationWorker = (): ValidationWorker => {
	shared.worker ??= new ValidationWorker();
	return shared.worker;
};
