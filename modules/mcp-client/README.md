# @overture-stack/mcp-client

One connection to one MCP server over Streamable HTTP, for an MCP host. It wraps the MCP SDK's `Client` (`@modelcontextprotocol/client` 2.3.1 or later), and:

- speaks protocol revision `2026-07-28` only;
- drives server confirmations (`input_required`) itself, so the host sees each round's `requestState`;
- resolves every call with an outcome instead of throwing;
- snapshots the server's surface, with a hash that ignores its version and cache hints.

Not published: the package is `private` until its hardening entries in this repository's [tech debt](../../.dev/tech-debt.md) are fixed.

- Design: [MCP Host Plan](../../.dev/docs/mcp-host/mcp-host-plan.md) §2.1
- Architecture: [`mcp-client` Architecture](docs/architecture.md)

## Usage

```ts
import { McpClient } from '@overture-stack/mcp-client';

const client = await McpClient.connect({
	url: 'https://mcp.example.org/mcp',
	clientInfo: { name: 'my-host', version: '1.0.0' },
	auth: { headers: { Authorization: `Bearer ${token}` } },
	// Without a resolver, the client does not declare `elicitation`.
	inputResolver: async ({ message, requestedSchema, signal }) => askThePerson(message, requestedSchema, signal),
});

const outcome = await client.callTool('call-1', 'search_records', args, {
	signal,
	onRound: ({ round, requestState, keys }) => record(round, requestState, keys),
});
if (outcome.outcome === 'result') {
	use(outcome.result);
}

await client.close();
```

`connect` and `refreshSurface` throw on failure; `callTool`, `getPrompt` and `readResource` never do.

`connect` throws `InsecureTransportError`, a `TypeError` with the `host`, before any request when `auth` would go over plain HTTP to a non-loopback host without `allowInsecureHttp`. A host can apply the same rule to its own credentials with the exported `assertCredentialTransport`, as `mcp-host-core`'s provider does for its API key.

Every request goes through `fetch`, including OAuth discovery, registration and token requests, and addresses named by the server, such as its OAuth metadata. An address that isn't `http:` or `https:` is refused before `fetch` is called, with `UnsupportedSchemeError`, a `TypeError` naming the `scheme` and never the address. `connect` throws it for a refused `url`. A call ended by it reports `kind: 'network'`. A host can apply the same rule with the exported `assertHttpScheme`, as `mcp-host-core`'s provider does for its base URL.

Every response is bounded by `maxResponseBytes`, from the server and from any address it names:

- A body read whole, as JSON replies, errors and OAuth responses are, counts in full.
- An event stream counts one event at a time, so a change-notification stream held open for the client's life is never refused for its total.
- Past the limit, the read fails with `ResponseTooLargeError`, a `TypeError` naming the limit and never the address, and the request is aborted so its connection closes.
- The operation the response belonged to ends at once. A call reports `kind: 'response_too_large'`, and `connect` or `refreshSurface` throws the error. A refused event on the change-notification stream goes to `onError` and ends nothing.
- `maxResponseBytes` can be at most `MAX_RESPONSE_BYTES_CEILING`, 128 MiB, which is also the default. At that size, a response of the costliest shape measured, objects keyed by an array index, holds about 2.7 GB once parsed, which fits the app's memory with little to spare. A larger result can't be received at all: ask the server for less.

`refreshSurface` throws `ReconnectRequiredError`, naming the lists, when a redeploy advertises a list the client did not see at connect. The SDK checks capabilities as they stood at connect, so it would read that list as empty; connect a new client instead. Whenever `refreshSurface` throws, `surface` keeps the previous snapshot.

A tool's result is checked against its `outputSchema` from the latest snapshot. If that schema is larger than `MAX_OUTPUT_SCHEMA_BYTES`, nests deeper than `MAX_OUTPUT_SCHEMA_DEPTH`, is asynchronous (`$async`), or does not compile, the tool still runs, but each result is `output_invalid`.

Checks run one at a time in a worker thread shared by every client in the process, so a server's schema can't take the main thread's time or memory:

- A check past `outputValidationTimeoutMs`, or out of heap, is `output_invalid`. Each check is timed from when the worker takes it, so one server's slow check never uses up another's time.
- A result whose JSON wouldn't fit the heap with twice the room it needs is `output_invalid` without being checked: under Electron, a worker running out of heap just under its limit can abort the whole process. The need is estimated from a result's characters, objects and arrays, and keys made only of digits: empty objects need about five times the heap per character of long text, and objects keyed by an array index about nine times. Objects with a different key each get only about the heap they need. Taking structured content as half the response, as it is when the server also sends that content as text, the default heap fits Arranger's long-value results at any size `maxResponseBytes` allows, and its densest measured shape, one object per 8 characters, up to about 101 MiB. A result denser in objects fits only at a smaller size.
- A caller's abort during a check makes the call `cancelled`.

## Options

| Name                        | Description                                                                                                                                                                                                                                                                                                                                                       | Type                                                                | Required     | Default                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `url`                       | The server's Streamable HTTP endpoint.                                                                                                                                                                                                                                                                                                                            | `string \| URL`                                                     | **Required** |                                                                                                                           |
| `clientInfo`                | This host's name and version, sent to the server.                                                                                                                                                                                                                                                                                                                 | `{ name: string; version: string }`                                 | **Required** |                                                                                                                           |
| `auth`                      | Static headers, or an SDK `AuthProvider`, which supplies a token per request and retries once on a 401. Refused over plain HTTP except to loopback, with `InsecureTransportError`.                                                                                                                                                                                | `{ headers: Record<string, string> } \| { provider: AuthProvider }` | Optional     | None                                                                                                                      |
| `allowInsecureHttp`         | Allows `auth` over plain HTTP to a non-loopback host, which exposes the credential on the network.                                                                                                                                                                                                                                                                | `boolean`                                                           | Optional     | `false`                                                                                                                   |
| `fetch`                     | The function every request goes through, such as Electron's `net.fetch`. Called only with a string address. A network failure must reject with a `TypeError`, as the platform's `fetch` does, since the SDK reads any other failure during OAuth discovery as no metadata. When the request's `signal` aborts, it must stop the request and close its connection. | `Fetch`                                                             | Optional     | The global `fetch`                                                                                                        |
| `maxResponseBytes`          | The most bytes read of one response, or of one event of an event stream. A whole number from 1 to `MAX_RESPONSE_BYTES_CEILING` (128 MiB, the default), or `connect` throws a `RangeError`.                                                                                                                                                                        | `number`                                                            | Optional     | `DEFAULT_MAX_RESPONSE_BYTES`, 128 MiB                                                                                     |
| `inputResolver`             | Answers each server question with an `ElicitResult`. Without it, the client does not declare `elicitation`, so servers ask nothing.                                                                                                                                                                                                                               | `InputResolver`                                                     | Optional     | None                                                                                                                      |
| `changeNotifications`       | Reports which list changed, over a stream held open for the client's life. The list is not re-read: call `refreshSurface()`.                                                                                                                                                                                                                                      | `{ onChange: (change: SurfaceChange) => void }`                     | Optional     | None, so no stream is opened                                                                                              |
| `onError`                   | Receives errors raised outside any call, such as a change stream that failed to open. Anything it throws is ignored.                                                                                                                                                                                                                                              | `(error: Error) => void`                                            | Optional     | None, so those errors are dropped                                                                                         |
| `requestTimeoutMs`          | Timeout per request leg. Waiting on the resolver is not timed.                                                                                                                                                                                                                                                                                                    | `number`                                                            | Optional     | `60_000`, the SDK's default                                                                                               |
| `maxRounds`                 | Retries allowed after the original request.                                                                                                                                                                                                                                                                                                                       | `number`                                                            | Optional     | `10`                                                                                                                      |
| `outputValidationTimeoutMs` | How long checking one result may take. A whole number from 1, or `connect` throws a `RangeError`.                                                                                                                                                                                                                                                                 | `number`                                                            | Optional     | `DEFAULT_OUTPUT_VALIDATION_TIMEOUT_MS`, 6 s                                                                               |
| `outputValidationMaxHeapMb` | The validation worker's heap for this client's results. The shared worker runs with the largest any client asks for. A whole number from 1 to `MAX_OUTPUT_VALIDATION_HEAP_MB` (736), or `connect` throws a `RangeError`.                                                                                                                                          | `number`                                                            | Optional     | Sized for the densest Arranger-shaped result `maxResponseBytes` allows, up to 736 MB, which it reaches from about 101 MiB |

## Outcomes

Each also carries `wireMs`, `waitingMs` (in the resolver) and `rounds`.

| Outcome                | Meaning                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result`               | The tool ran. Includes `isError: true`.                                                                                                                                   |
| `output_invalid`       | The tool ran, but its `structuredContent` failed the tool's `outputSchema`, or couldn't be checked within its limits.                                                     |
| `rejected`             | A JSON-RPC error, with its `code`, `message` and `data`.                                                                                                                  |
| `input_state_rejected` | The server refused the echoed `requestState`, for example once expired.                                                                                                   |
| `input_failed`         | The client could not answer: an unsupported request, a `requestedSchema` past `MAX_OUTPUT_SCHEMA_DEPTH` or `MAX_OUTPUT_SCHEMA_BYTES`, or the resolver or `onRound` threw. |
| `rounds_exceeded`      | Still asking after `maxRounds`.                                                                                                                                           |
| `cancelled`            | The caller's signal aborted the call.                                                                                                                                     |
| `transport_error`      | A request leg got no usable answer; `kind` says why. `response_too_large` means the server answered past `maxResponseBytes`.                                              |

## Surface hash

`client.surface` holds the latest snapshot, its hash, and the server's name and version beside it. `toSurfaceSnapshot`, `canonicalizeSurface` and `hashSurface` are exported, so a test can hash a raw SDK client's responses the same way.

## Development

From the repository root:

```sh
npm run build -w modules/mcp-client
npm run test -w modules/mcp-client
npm run typecheck -w modules/mcp-client
```

Tests run against an in-process server, `src/testing/server.ts`, over loopback HTTP.
