// Ties each request to the client operation that sent it, so a refused response ends that operation and no other.
// The SDK keeps reading a call's event stream after its result, and resumes a change-notification stream with
// requests that carry no headers of ours, so a refusal can arrive long after, or apart from, any operation.
import { randomUUID } from 'node:crypto';

import { type RequestOptions } from '@modelcontextprotocol/client';

import { CORRELATION_ID_HEADER, type RefusedRequest, type ResponseTooLargeError } from './fetch.js';

/** One client operation, such as a call or a surface read, whose requests a refused response ends together. */
export type Operation = {
	/** Aborts when the caller's signal does, or when a response to one of this operation's requests is refused. */
	signal: AbortSignal;
	/** Why this client ended the operation itself, or `undefined` if it did not. */
	stopReason: () => unknown;
	/**
	 * Sends one request under a correlation id of its own, held only while the request is in flight.
	 *
	 * @param request - Sends the request with the options given, which carry the id and the operation's signal.
	 */
	send: <T>(request: (options: RequestOptions) => Promise<T>) => Promise<T>;
};

/**
 * The operations of one client in flight, by the correlation ids of their requests. Decides which operation a refused
 * response belongs to, and ends that one alone.
 */
export class Operations {
	readonly #inFlight = new Map<string, AbortController>();
	#connecting: AbortController | undefined;

	/**
	 * Ends the operation a refused response belongs to. A response without a correlation id belongs to a connect in
	 * progress, since none of this client's operations is in flight then, unless it is the change-notification
	 * stream's, which may open before connecting ends. Any other refusal ends nothing: the SDK reports it through its
	 * `onerror`.
	 *
	 * @param error - The refusal.
	 * @param request - The refused request.
	 */
	readonly refused = (error: ResponseTooLargeError, { correlationId, notificationStream }: RefusedRequest): void => {
		if (correlationId) {
			this.#inFlight.get(correlationId)?.abort(error);
			return;
		}
		if (notificationStream) {
			return;
		}
		this.#connecting?.abort(error);
	};

	/**
	 * Starts an operation.
	 *
	 * @param requestOptions - The options every request of the operation is sent with, the caller's signal included.
	 * @returns The operation.
	 */
	start(requestOptions: RequestOptions): Operation {
		const controller = new AbortController();
		const signal = requestOptions.signal
			? AbortSignal.any([requestOptions.signal, controller.signal])
			: controller.signal;
		return {
			signal,
			stopReason: () => (controller.signal.aborted ? controller.signal.reason : undefined),
			send: async (request) => {
				const correlationId = randomUUID();
				this.#inFlight.set(correlationId, controller);
				try {
					return await request({
						...requestOptions,
						headers: { ...requestOptions.headers, [CORRELATION_ID_HEADER]: correlationId },
						signal,
					});
				} finally {
					this.#inFlight.delete(correlationId);
				}
			},
		};
	}

	/**
	 * Runs the SDK's connect, ending it at once if a response without a correlation id is refused meanwhile. The SDK
	 * sends its first requests, such as its version probe, with neither this client's headers nor its signal.
	 *
	 * @param connect - Starts the SDK's connect.
	 * @returns What `connect` resolves with.
	 * @throws The refusal, if one ended the connect.
	 */
	async whileConnecting<T>(connect: () => Promise<T>): Promise<T> {
		const controller = new AbortController();
		this.#connecting = controller;
		const refused = new Promise<never>((_resolve, reject) => {
			controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
		});
		try {
			return await Promise.race([connect(), refused]);
		} finally {
			this.#connecting = undefined;
		}
	}
}
