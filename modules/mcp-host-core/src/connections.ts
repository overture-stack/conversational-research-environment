// A conversation's connections: one `McpClient` per configured server, and re-reading their surfaces.
import { type ElicitResult, type InputQuestion, McpClient, ReconnectRequiredError } from '@overture-stack/mcp-client';

import { type McpHostOptions, type ServerConfig } from './options.js';
import { type SurfaceServer } from './registry.js';
import { errorMessage } from './utils.js';

/** A connected server, with the flags host-core reads from its configuration. */
export type Connected = {
	config: ServerConfig;
	trusted: boolean;
	containsOnlyOpenData: boolean;
	client: McpClient;
	/** Set when the server reports a change of tools, until its surface is re-read. */
	stale: boolean;
};

/** Bridges a server's question to the consumer. */
export type QuestionResolver = (server: string, question: InputQuestion) => Promise<ElicitResult>;

/** A surface that could not be re-read, by server. */
export type RefreshError = { key: string; message: string };

/** The connections of one conversation, by server key. */
export class Connections {
	readonly #servers = new Map<string, Connected>();
	/** The configured keys, in configuration order, which servers connecting in parallel would not keep. */
	readonly #order: string[];
	readonly #options: Pick<McpHostOptions, 'confirmations' | 'onServerError' | 'clientInfo' | 'fetch'>;
	readonly #resolve: QuestionResolver;
	/** Set by {@link Connections.close}, so a client that finishes connecting afterwards is closed, not added. */
	#closed = false;

	/**
	 * @param options - The host's options, for the servers' order, confirmations, the server error handler and the
	 * client's name.
	 * @param resolve - Answers a server's question; used only when the consumer answers confirmations.
	 */
	constructor(options: McpHostOptions, resolve: QuestionResolver) {
		this.#options = options;
		this.#order = options.servers.map(({ key }) => key);
		this.#resolve = resolve;
	}

	/** Every connected server, in configuration order. */
	all(): Connected[] {
		return this.#order.flatMap((key) => this.#servers.get(key) ?? []);
	}

	/** Every connected server's key, in configuration order. */
	keys(): string[] {
		return this.all().map(({ config }) => config.key);
	}

	/** The connected server with this key, if there is one. */
	get(key: string): Connected | undefined {
		return this.#servers.get(key);
	}

	/**
	 * Connects to one server, replacing any earlier connection under its key.
	 *
	 * @remarks
	 * Declares `elicitation` only when the consumer answers confirmations, listens for tool changes only when the
	 * server's configuration asks for it, and shields the connection from a server error handler that throws.
	 *
	 * @param config - The server's configuration.
	 * @param signal - Aborts connecting.
	 * @throws Whatever `McpClient.connect` throws, and `Error` when the connections were closed while it connected, once
	 * the new client is closed.
	 */
	async connect(config: ServerConfig, signal?: AbortSignal): Promise<void> {
		this.#servers.set(config.key, await this.#open(config, signal));
	}

	/** Connects a new client for one server, as {@link Connections.connect} does, without adding it. */
	async #open(config: ServerConfig, signal?: AbortSignal): Promise<Connected> {
		const { key } = config;
		const { confirmations, onServerError, clientInfo, fetch } = this.#options;
		const client = await McpClient.connect(
			{
				...config.connection,
				clientInfo,
				// Set even when the host has none, so a `fetch` in the server's `connection` is never used.
				fetch,
				...(confirmations !== false && {
					inputResolver: (question: InputQuestion) => this.#resolve(key, question),
				}),
				...(config.changeNotifications && {
					changeNotifications: {
						onChange: () => {
							const server = this.#servers.get(key);
							if (server) {
								server.stale = true;
							}
						},
					},
				}),
				...(onServerError && {
					onError: (error: Error) => {
						try {
							onServerError(key, error);
						} catch {
							// The consumer's handler failing must not break the connection.
						}
					},
				}),
			},
			signal,
		);
		if (this.#closed) {
			await Promise.allSettled([client.close()]);
			throw new Error('The connections were closed while this server was connecting');
		}
		return {
			config,
			trusted: config.trusted === true,
			containsOnlyOpenData: config.containsOnlyOpenData === true,
			client,
			stale: false,
		};
	}

	/**
	 * Closes every server's connection, whether or not each close succeeds. A client still connecting, such as a
	 * reconnect's, is closed once it connects, and never added.
	 */
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.allSettled(this.all().map(({ client }) => client.close()));
	}

	/**
	 * Re-reads every server's surface, in parallel. A server that requires a reconnect gets one attempt.
	 *
	 * @param signal - Aborts the reads.
	 * @returns A message for each server whose surface could not be read, empty when every read succeeded.
	 */
	async refreshAll(signal: AbortSignal): Promise<string[]> {
		const failures = await Promise.all(
			this.all().map(async (server): Promise<string | undefined> => {
				const failure = await this.#reread(server, signal);
				return failure === undefined ? undefined : `${server.config.key}: ${failure}`;
			}),
		);
		return failures.filter((failure) => failure !== undefined);
	}

	/**
	 * Re-reads the surfaces of servers that reported a change, one at a time. A server that requires a reconnect gets
	 * one attempt. A server whose read or reconnect fails keeps its previous client and tools.
	 *
	 * @param signal - Aborts the reads.
	 * @returns The servers re-read, each with its current client, and any read errors, or `undefined` when no server
	 * reported a change.
	 */
	async refreshStale(signal: AbortSignal): Promise<{ refreshed: Connected[]; errors: RefreshError[] } | undefined> {
		const stale = this.all().filter((server) => server.stale);
		if (stale.length === 0) {
			return undefined;
		}
		const errors: RefreshError[] = [];
		for (const server of stale) {
			const failure = await this.#reread(server, signal);
			if (failure !== undefined) {
				errors.push({ key: server.config.key, message: failure });
			}
		}
		// A reconnect replaces a server's entry, so the entries read above may hold closed clients.
		const keys = new Set(stale.map(({ config }) => config.key));
		return { refreshed: this.all().filter(({ config }) => keys.has(config.key)), errors };
	}

	/**
	 * Re-reads one server's surface. A server that requires a reconnect gets one attempt, and keeps its previous
	 * client until the new one has connected, so a failed attempt leaves it as it was.
	 *
	 * @param server - The server's current entry.
	 * @param signal - Aborts the read and the reconnect.
	 * @returns Why the surface could not be read, or `undefined` when it was.
	 */
	async #reread(server: Connected, signal: AbortSignal): Promise<string | undefined> {
		server.stale = false;
		try {
			await server.client.refreshSurface(signal);
			return undefined;
		} catch (error) {
			if (!(error instanceof ReconnectRequiredError)) {
				return errorMessage(error);
			}
		}
		try {
			this.#servers.set(server.config.key, await this.#open(server.config, signal));
		} catch (error) {
			return `reconnecting failed: ${errorMessage(error)}`;
		}
		try {
			await server.client.close();
		} catch {
			// The new client is in place, so the old one failing to close changes nothing for the conversation.
		}
		return undefined;
	}

	/** Each server's key, trust and latest surface snapshot, for the registry and the model surface. */
	surfaceServers(): SurfaceServer[] {
		return this.all().map(({ config, trusted, client }) => ({
			key: config.key,
			trusted,
			snapshot: client.surface.snapshot,
		}));
	}
}
