# mcp-client: Architecture

How `@overture-stack/mcp-client` works inside, drawn from its source. The [README](../README.md) covers usage, options and the outcome table. The [MCP Host Plan](../../../.dev/docs/mcp-host/mcp-host-plan.md) §2.1 records why each choice was made. For where this module sits among the other pieces, see [MCP Host: Architecture](../../../.dev/docs/mcp-host/architecture.md).

Each section names the functions it draws and the test files that cover them.

## Module map

A host creates one `McpClient` per server. `McpClient` owns the SDK's `Client` and hands each call to `runConfirmationLoop`, which turns everything that can happen into a `CallOutcome`.

```mermaid
flowchart LR
    host["Host<br/>(mcp-host-core)"]

    subgraph module["@overture-stack/mcp-client"]
        client["McpClient<br/>client.ts"]
        wrap["toSdkFetch<br/>fetch.ts"]
        loop["runConfirmationLoop<br/>confirmationLoop.ts"]
        classify["classifyError<br/>outcomes.ts"]
        validate["screenOutputSchemas<br/>checkToolOutput<br/>outputValidation.ts"]
        shared["ValidationWorker<br/>validationWorker.ts"]
        surface["toSurfaceSnapshot<br/>hashSurface<br/>surface.ts"]
    end

    subgraph thread["worker thread, one per process"]
        checker["outputValidationWorker.ts"]
    end

    subgraph sdk["@modelcontextprotocol/client"]
        sdkClient["Client"]
        transport["StreamableHTTPClientTransport"]
        ajv["AjvJsonSchemaValidator"]
    end

    server["MCP server"]

    host -->|"connect, callTool,<br/>getPrompt, readResource,<br/>refreshSurface, close"| client
    client -->|"each call"| loop
    loop -->|"a leg threw"| classify
    loop -->|"send each leg:<br/>request()"| sdkClient
    client -->|"discover, list*"| sdkClient
    client -->|"each snapshot"| surface
    client -->|"each snapshot,<br/>each result"| validate
    validate -->|"screened schemas,<br/>each result as JSON"| shared
    shared -->|"one check at a time"| checker
    checker --> ajv
    sdkClient --> transport
    client -->|"wraps the host's fetch"| wrap
    transport -->|"every request"| wrap
    wrap -->|"Streamable HTTP,<br/>revision 2026-07-28,<br/>http and https only"| server
```

| File                        | Owns                                                                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.ts`                 | `McpClient`: SDK client options, the scheme and credential checks, reading the surface, and the four request methods.                                                             |
| `confirmationLoop.ts`       | `runConfirmationLoop`: sending each leg, `input_required` rounds, questions to the resolver, timing. Knows nothing of the SDK client.                                             |
| `fetch.ts`                  | `toSdkFetch`, which hands the host's `Fetch` to the SDK as a string-only call after `assertHttpScheme` refuses any other scheme, and bounds every response by `maxResponseBytes`. |
| `operations.ts`             | `Operations`, which records the operation each request belongs to, by its correlation id, so a refused response ends that operation alone.                                        |
| `outcomes.ts`               | The `CallOutcome` types, and `classifyError`, which maps whatever a leg threw to one outcome.                                                                                     |
| `outputValidation.ts`       | Screening each snapshot's `outputSchema`s for size, depth and `$async`, and deciding whether a tool's final result needs checking.                                                |
| `validationWorker.ts`       | `ValidationWorker`: the process's one worker thread, its queue, its time and heap limits, and every client's schemas.                                                             |
| `outputValidationWorker.ts` | What runs inside the worker: one Ajv instance per client, compiling on first use and checking each result. Built with the SDK's validator into one script, held as a string.      |
| `validationProtocol.ts`     | The messages between the worker and the main thread.                                                                                                                              |
| `surface.ts`                | Building the snapshot from named fields, canonical JSON, and the SHA-256 hash.                                                                                                    |
| `types.ts`                  | `InputResolver`, `InputQuestion`, `RoundInfo`, `CallOptions`, `Fetch`, and the SDK types re-exported for hosts.                                                                   |
| `index.ts`                  | The public surface, with every export listed by name. `index.test.ts` pins its values and types, so a change to the surface changes that test too.                                |

**Not in this module:** models, tool-name namespacing, approvals, event formatting, retries, the timer on waiting for a person, and anything specific to Arranger. Those belong to the host.

`runConfirmationLoop` takes a `send` function rather than the SDK client, so `confirmationLoop.test.ts` drives it with scripted replies, including requests a compliant server never sends.

## Connecting and reading the surface

`McpClient.connect` checks the credential's transport before sending anything. It then reads the server's surface with every cache bypassed.

```mermaid
sequenceDiagram
    autonumber
    participant H as Host
    participant C as McpClient
    participant S as SDK Client
    participant M as MCP server

    H->>C: connect(options, signal)
    C->>C: assertHttpScheme(url), assertCredentialTransport(url)
    Note over C: Throws UnsupportedSchemeError unless url is http or https,<br/>since the SDK would wrap a refusal from the fetch in an SdkError.<br/>Throws InsecureTransportError if auth would go<br/>over plain HTTP to a non-loopback host<br/>without allowInsecureHttp
    C->>S: new Client(clientInfo, options)
    Note over C,S: versionNegotiation pins 2026-07-28<br/>inputRequired.autoFulfill is false<br/>elicitation form is declared only with a resolver<br/>listChanged handlers only on opt-in
    C->>S: connect(StreamableHTTPClientTransport)
    C->>S: discover()
    S->>M: server/discover, never cached
    M-->>S: supportedVersions, capabilities, instructions
    par each list the capabilities advertise
        C->>S: listTools, listResources,<br/>listResourceTemplates, listPrompts<br/>with cacheMode refresh
        S->>M: tools/list, resources/list, ...
        M-->>S: items
    end
    C->>C: toSurfaceSnapshot, hashSurface
    C->>C: screenOutputSchemas, then register them with the validation worker
    alt the surface was read
        C-->>H: McpClient, with surface set
    else a read failed
        C->>S: close()
        C-->>H: throws
    end
```

`refreshSurface()` runs the same read, from `discover()` onward, and replaces both the snapshot and the schemas the validation worker holds for this client. Host-core calls it at the start of each run, so a redeploy is seen even though a server may mark its lists fresh for a long time. Arranger's MCP server, for example, marks them fresh for an hour.

A list the server does not advertise is not requested, and is recorded as empty.

The SDK records the server's identity and capabilities only at connect, and its list methods check that copy. So each read takes the server's name and version from its own `discover()` result. A read that finds a list advertised now but not at connect throws `ReconnectRequiredError`, rather than recording that list as empty.

### Change notifications

Off by default. When a host passes `changeNotifications`, the SDK holds a `subscriptions/listen` stream open for the client's life, and the client reports which list changed. It does not re-read the list.

```mermaid
sequenceDiagram
    participant H as Host
    participant C as McpClient
    participant S as SDK Client
    participant M as MCP server

    M-->>S: list changed, on the listen stream
    S->>C: onChanged(error or null)
    C->>H: onChange({ kind, error? })
    Note over H: Between turns, not mid-call
    H->>C: refreshSurface()
```

Errors the SDK raises outside any call, such as a listen stream that failed to open, go to `onError`. Anything `onError` throws is swallowed, since the SDK calls it from inside its own promise handlers.

**Tested in** `client.test.ts` (credential transport, surface reads, change notifications, `onError`, and `a given fetch` for the scheme check at connect) and `fetch.test.ts`.

## Calling a tool

`callTool`, `getPrompt` and `readResource` all go through the private `#call`, which sends with `client.request()` and `allowInputRequired: true`. Only `callTool` then checks the result against the tool's `outputSchema`.

This is the path when the server asks nothing:

```mermaid
sequenceDiagram
    autonumber
    participant H as Host
    participant C as McpClient
    participant L as runConfirmationLoop
    participant S as SDK Client
    participant M as MCP server

    H->>C: callTool(callId, name, args, { signal, onRound })
    C->>L: callId, params, send, resolver, maxRounds
    L->>S: request({ method: tools/call, params }, allowInputRequired)
    S->>M: tools/call
    M-->>S: CallToolResult
    S-->>L: value, not input_required
    L-->>C: result, with wireMs, waitingMs 0, rounds 0
    C->>C: checkToolOutput(name, result), in the validation worker
    alt no outputSchema, isError true, or content matches
        C-->>H: result
    else no structuredContent, content does not match, the schema was refused,<br/>or the check ran past its time limit or heap
        C-->>H: output_invalid, with the result and why
    else the caller aborted during the check
        C-->>H: cancelled
    end
```

**Why `request()` instead of the SDK's `callTool()`:** when a tool declares an `outputSchema` and replies `input_required`, that reply has no `structuredContent`. With `tools/list` cached, `callTool()` throws `-32600` on that reply, and without the cache it returns the reply mistyped. Phase 0's S2 confirmed both against `execute_query` on Arranger's MCP server ([results](https://github.com/overture-stack/arranger/blob/main/.dev/docs/mcp-host/phase0-results.md#s2-calltool-against-request)). So this module validates the final result itself.

A schema over `MAX_OUTPUT_SCHEMA_BYTES` (64 KiB), deeper than `MAX_OUTPUT_SCHEMA_DEPTH` (32 levels), or containing `$async` is never compiled, since it comes from the server. `$async` makes the SDK's validator return a promise, which reads as valid and later rejects unhandled. The tool still runs, and each of its results is `output_invalid`.

**Tested in** `client.test.ts` (output checks, rejected calls) and `outputValidation.test.ts`.

## Checking results in a worker

A server's schema can make validation run for seconds, with a backtracking `pattern`, or exhaust memory, with a recursive `anyOf`, within the size and depth limits. So results are checked in a worker thread with a time limit and a heap limit.

**One worker serves the whole process**, since under Electron the main process and its workers share one heap region of about 4 GB. It starts on the first check, runs with the largest heap any client asks for, is replaced when idle if a larger request arrives, and stops when the last client closes. It is `unref`'d, so it never keeps the process alive.

**The queue lives in the main thread.**

1. A check waits until the worker is free.
2. The result is then written out as JSON and sent, and its timer starts. JSON blocks the main thread far less than a structured clone, and no waiting check holds a second copy.
3. The worker parses it, compiles the tool's schema on first use, and validates.
4. Past the time limit, or out of heap, the worker is terminated and the check is `output_invalid`. The next check starts a new worker, sent every client's schemas again.

So one server's slow check delays the others without using up their time, and ending a worker loses nothing still waiting.

**Each client has its own Ajv instance in the worker**, replaced on each snapshot and dropped on `close()`, since Ajv serves a schema with an `$id` from its cache.

**The worker is loaded from a string.** `scripts/buildValidationWorker.js` bundles `outputValidationWorker.ts` with the SDK's validator into one script, written into `src/generated/` as a string with the SDK version it was built from. A file loaded by path wouldn't survive an app's bundling or asar packaging, and the module reads no files. The worker starts with `execArgv: []`, so this process's flags never reach it. Upgrading the SDK means rebuilding and releasing this module: `validationWorker.test.ts` fails when the versions differ.

**The defaults are measured under Electron**, by `.dev/docs/mcp-host/scripts/validation-limits/measure.cjs`, since Node doesn't count a result copied into a worker against its heap. For that reason the app's Electron check, not a module test, confirms the heap default. Under Electron 45.3.4, with results of 32 and 64 million characters of JSON:

| Results                                             | Heap per million characters | Slowest check from a cold start |
| --------------------------------------------------- | --------------------------- | ------------------------------- |
| Long values, nested hits and buckets in ASCII       | 2.0 to 2.3 MB               | 145 ms                          |
| The same in CJK                                     | 3.7 to 4.1 MB               | 161 ms                          |
| Many tiny objects, ASCII and CJK                    | 3.4 to 5.2 MB               | 375 ms                          |
| Empty arrays, which any server can send             | 6.0 to 6.6 MB               | 1,422 ms                        |
| Empty objects, which any server can send            | 10.1 to 10.9 MB             | 1,952 ms                        |
| Objects with a different key each                   | 11.6 to 11.7 MB             | 2,124 ms                        |
| Objects keyed by an array index, such as `{"33":0}` | 19.7 to 19.9 MB             | 1,993 ms                        |

- **Heap:** a result is estimated to need 12 MB, plus 4.1 MB per million characters, plus 21 MB per million objects and arrays, plus 130 MB per million keys made only of digits, which V8 stores as array elements. One pass counts them, skipping strings. A result is sent only to a heap twice its estimate.
- **What the margin covers:** every shape measured needs at most its estimate, and so gets at least twice its need, except objects with a different key each. V8 builds a hidden class for each key, so these need about twice their estimate and get only about their need.
- **The default heap** gives that room to the largest Arranger-shaped result `maxResponseBytes` allows: structured content of half the response, with one object per 8 characters. It is capped at 736 MB, which it reaches from about 101 MiB. A result denser in objects can be checked only at a smaller size: empty objects up to about 32 million characters and index-keyed objects up to about 17 million. Objects with a different key each are admitted up to about 62 million characters, which need about 725 of the 736 MB.
- **Time:** 6 s, to allow for slower machines and load. That is about three times the slowest check of a result the default heap admits: about 2 s, for about 62 million characters of objects with a different key each.

**Why the margin.** Electron 45.3.4 aborted the whole process, not just the worker, when a large result ran out of heap just under its need: at 130 and 135 MB for 64 MiB of long-value JSON. At 110, 120 and 140 MB, and at every heap under Node, only the worker ended, as it did for a hostile schema at every heap. Empty objects aborted it the same way: at 645, 677 and 693 MB for 64 million characters, which need 697 MB. Moving checks into a separate process is tracked in `.dev/tech-debt.md`.

**Memory budget**, assuming one host per process: one call's main-process peak plus the worker is about 0.5 GB plus 736 MB for an Arranger-shaped response. For a 128 MiB response of objects keyed by an array index, which holds about 21 MB of heap per MiB once parsed, it is about 2.8 GB plus 736 MB, leaving about 0.5 GB of the 4 GB region for the rest of the app. The defaults are also the ceilings, and `.dev/tech-debt.md` tracks this.

**Tested in** `validationWorker.test.ts` (time and heap limits, the heap estimate's charges for objects and index keys, refusing a result too large to check, the queue, schemas kept apart, aborts, closing, replacing the worker, the worker's options and SDK version) and `client.test.ts` (a slow check ending as `output_invalid`, a caller's abort during a check).

## Bounding responses

`toSdkFetch` counts every response before the SDK parses it, against `maxResponseBytes`.

**How a body is counted depends on how it is read, not on its `Content-Type`.** The SDK reads `.body` only to feed its event-stream parser, and reads every other body whole, error responses and OAuth included, whatever they are labelled. So the wrapper keeps the platform's own `Response` and defines on it:

- **`body`**: the original stream through a counter that restarts at the end of each event. A line ends at CRLF, LF or CR, CRLF being one ending, and an empty line ends an event, as the parser reads them. Restarting anywhere earlier would let one event grow without a limit while the parser kept collecting it.
- **`text`, `json`, `arrayBuffer`, `blob`, `formData` and `bytes`**: the whole body through one counter.
- **`clone`**: the platform's clone, counted the same way, since a clone drops whatever was defined on the instance.

Keeping the platform's object keeps its `url`, `redirected`, `type` and `bodyUsed`. A status that never carries a body (101, 103, 204, 205, 304) is returned as it came, and if a host's `fetch` returns a body for one anyway, it reads as empty and the request is aborted.

**Past the limit the request is aborted, not only its body cancelled**, through a controller joined to the SDK's signal, since under Electron's `net.fetch` a cancelled body leaves the connection open. The order is fixed:

1. `onRefused` is called, synchronously, which ends the operation the request belongs to.
2. The request is aborted with the `ResponseTooLargeError`.
3. The read fails with the same error.

The operation has to end first because the SDK swallows a failed read of an error response and reports an ordinary HTTP error instead. Ending it first makes the refusal, not that error, set the outcome.

**Each request carries a correlation id tying it to the operation that sent it.** `Operations` gives every call and every surface read its own `AbortController`, and every request the operation sends a fresh id in the `x-mcp-client-correlation-id` header, recorded only while that request is in flight. The wrapper removes the header before the host's `fetch` sees it.

| A refused request                                                          | Ends                                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Carries the correlation id of a request in flight                          | That call or surface read                                           |
| Carries an id no longer in flight, such as a late event on a call's stream | Nothing                                                             |
| Carries no id, during the SDK's `connect`                                  | The connect                                                         |
| Belongs to the change-notification stream, at any time                     | Nothing; the SDK reports it to `onError`                            |
| Carries no id after connecting, such as a sign-in request during a call    | Nothing directly; the failed read reaches the request waiting on it |

Correlation ids are needed because the SDK keeps reading a call's event stream after its result arrives, so a refusal can come long after its call. The connect window is needed because the SDK sends its version probe with neither this client's headers nor its signal. A connect or surface read ended this way throws the `ResponseTooLargeError` itself, rather than the timeout the SDK reports.

**Tested in** `fetch.test.ts` (counting, line endings, clones, statuses without a body, the correlation id) and `client.test.ts` (`a response size limit`: each operation ending at once, the connection closing, late and resumed events, OAuth, the option's range).

## The confirmation loop

On revision `2026-07-28`, a server that needs a person's answer replies `input_required` instead of a result. The SDK's automatic handling is off, so `runConfirmationLoop` drives each round itself. Every path out of the loop is one outcome:

```mermaid
flowchart TD
    start(["callTool, getPrompt or readResource"]) --> aborted{"Caller's signal<br/>aborted?"}
    aborted -->|"yes"| cancelled1(["cancelled"])
    aborted -->|"no"| send["send params, plus retry fields<br/>from the previous round"]
    send -->|"throws"| classify(["classifyError:<br/>see How errors become outcomes"])
    send -->|"returns"| isInput{"input_required?"}
    isInput -->|"no"| result(["result<br/>callTool then checks output"])
    isInput -->|"yes"| count["rounds += 1"]
    count --> tooMany{"rounds > maxRounds?"}
    tooMany -->|"yes"| exceeded(["rounds_exceeded"])
    tooMany -->|"no"| onRound["onRound: callId, round,<br/>requestState, keys"]
    onRound -->|"throws"| failedObserver(["input_failed:<br/>resolver_error"])
    onRound --> check["formQuestions checks<br/>every entry before asking any"]
    check -->|"not a form elicitation, no resolver,<br/>or a requestedSchema past the size or depth limit"| unsupported(["input_failed:<br/>unsupported_request"])
    check --> anyQuestions{"Any questions?"}
    anyQuestions -->|"no"| pause["Wait 250 ms"]
    pause -->|"aborted"| cancelled2(["cancelled"])
    pause --> retry
    anyQuestions -->|"yes"| ask["Ask the resolver all of them together,<br/>raced against the caller's abort"]
    ask -->|"aborted"| cancelled3(["cancelled"])
    ask -->|"a resolver threw"| failedResolver(["input_failed:<br/>resolver_error"])
    ask -->|"all answered"| retry["retry = this round's inputResponses<br/>and requestState, echoed byte for byte"]
    retry --> aborted
```

Points the diagram cannot show:

- **`maxRounds` counts retries**, not replies. With the default of 10, the eleventh `input_required` ends the call, and that round is never reported to `onRound`.
- **A round without questions still counts toward `maxRounds`.**
- **The whole round is checked before anything is asked.** A round with one form and one URL-mode request asks the person nothing.
- **A `requestedSchema` gets the same limits as an `outputSchema`**, `MAX_OUTPUT_SCHEMA_DEPTH` and `MAX_OUTPUT_SCHEMA_BYTES`, since host-core passes it to the resolver and to the person's form unchanged, and a form renderer may recurse over it.
- **`#call` never rejects.** Anything unexpected inside the loop becomes `transport_error` with kind `unknown`.

**Tested in** `confirmationLoop.test.ts` (each exit, with scripted replies) and `client.test.ts` (round counting and limits).

## One confirmation round in detail

Which questions a server asks, and how long it keeps a round's state, are the server's own choices. This example is one real exchange with one server: `execute_query` on Arranger's MCP server (`apps/mcp-server` in the Arranger repository), which asks one question, keyed `confirm`, before it runs a query. The shaded span is the part counted as `waitingMs`. Everything else is `wireMs`.

```mermaid
sequenceDiagram
    autonumber
    participant H as Host<br/>(onRound, resolver)
    participant L as runConfirmationLoop
    participant S as SDK Client
    participant M as MCP server

    L->>S: tools/call execute_query(args)
    S->>M: request leg 1
    M-->>L: input_required<br/>requestState, inputRequests.confirm
    L->>H: onRound({ callId c1, round 1, requestState, keys [confirm] })
    Note over H: Host-core records requestState<br/>before anyone is asked
    L->>L: formQuestions: confirm is a form elicitation
    rect rgba(128, 128, 128, 0.15)
        L->>H: resolver({ questionId c1/1/confirm, message,<br/>requestedSchema, signal })
        Note over H: message is untrusted server text:<br/>render it as text, never HTML
        H-->>L: ElicitResult { action accept, content { confirm true } }
    end
    L->>S: tools/call execute_query(args,<br/>inputResponses, requestState)
    S->>M: request leg 2
    Note over M: Verifies requestState before the handler runs.<br/>apps/mcp-server also checks that the query<br/>rebuilt from args is the one confirmed
    M-->>L: CallToolResult
    L-->>H: result, rounds 1, waitingMs, wireMs
```

`questionId` is `${callId}/${round}/${key}`, so it is unique within a run as long as the host's call ids are.

When a round has several questions, the resolver is called for each at once. The first to throw aborts the signal passed to the others, and the call ends `input_failed`.

The ways the second leg can go wrong:

```mermaid
sequenceDiagram
    participant H as Host
    participant L as runConfirmationLoop
    participant M as MCP server

    alt the caller aborts while the resolver waits
        H->>L: signal aborts
        Note over L: The race ends even if the resolver<br/>ignores its own signal
        L-->>H: cancelled, and no retry is sent
    else the server refuses the echoed state
        L->>M: retry with requestState
        M-->>L: -32602, data.reason invalid_request_state
        L-->>H: input_state_rejected, with waitedMs
    else the person declines
        L->>M: retry with action decline
        M-->>L: CallToolResult: executed false
        L-->>H: result, since the server answered
    end
```

A server gives the same error for a state that has expired, was forged, or belongs to another request. Arranger's MCP server, restarted without `MCP_REQUEST_STATE_SECRET`, gives that error for every earlier state too. The client cannot tell these cases apart. The host compares `waitedMs` with the server's window (600 s for Arranger's MCP server) and, if it is over, says "probably expired".

**Tested in** `client.test.ts` (answers, declines, aborts, expired state) and `confirmationLoop.test.ts` (withdrawn questions, refused state).

## How errors become outcomes

When a request leg throws, `classifyError` picks the outcome. The checks run top to bottom, and the first match wins.

```mermaid
flowchart TD
    thrown(["A request leg threw"]) --> refused{"The call ended by a refused response,<br/>or a ResponseTooLargeError thrown?"}
    refused -->|"yes"| tooLarge(["transport_error:<br/>response_too_large"])
    refused -->|"no"| aborted{"Caller's signal aborted?"}
    aborted -->|"yes"| cancelled(["cancelled"])
    aborted -->|"no"| protocol{"ProtocolError?"}
    protocol -->|"yes"| state{"-32602 with<br/>data.reason invalid_request_state,<br/>on a leg that echoed a requestState?"}
    state -->|"yes"| stateRejected(["input_state_rejected"])
    state -->|"no"| rejected(["rejected:<br/>code, message, data"])
    protocol -->|"no"| unauthorized{"UnauthorizedError?"}
    unauthorized -->|"yes"| kindUnauthorized(["transport_error:<br/>unauthorized"])
    unauthorized -->|"no"| sdkError{"SdkError?"}
    sdkError -->|"yes"| byCode(["transport_error, kind by code:<br/>RequestTimeout: timeout<br/>ConnectionClosed: closed<br/>InvalidResult: invalid_result<br/>NotConnected: not_connected<br/>ClientHttpAuthentication or Forbidden: unauthorized<br/>any other SdkHttpError: http<br/>anything else: unknown"])
    sdkError -->|"no"| typeError{"TypeError?"}
    typeError -->|"yes"| network(["transport_error:<br/>network"])
    typeError -->|"no"| notConnected{"message is<br/>Not connected?"}
    notConnected -->|"yes"| kindNotConnected(["transport_error:<br/>not_connected"])
    notConnected -->|"no"| unknown(["transport_error:<br/>unknown"])
```

- **A refused response is checked first.** The client ends the call by aborting its own signal, and the SDK reports that abort as a `RequestTimeout` with no cause, so the reason on the call's own signal is what identifies it. It also wins over a caller's abort that arrived at the same time.
- **The caller's abort is checked next** because the SDK reports a caller's abort the same way as a timeout. Only the caller's own signal tells the two apart.
- **A refused state counts only on a leg that echoed one.** On the first leg, `-32602` is an ordinary `rejected`.
- **An undecodable reply is a `transport_error`**, not `rejected`, because whether the tool ran is unknown.
- **Any other `TypeError` is a failed `fetch`**, which the SDK passes through unwrapped. That includes `UnsupportedSchemeError`, so an address refused for its scheme is a `network` failure. A host's `fetch` must reject a network failure with a `TypeError` for it to count. Nothing converts other errors, so a bug in a host's `fetch` reports as `unknown`.

**Tested in** `outcomes.test.ts`, `client.test.ts` (timeouts, aborts, lost connections, 401 retries, and `a given fetch` for refused schemes and rejections that aren't a `TypeError`) and `fetch.test.ts`.

## What the surface hash covers

The snapshot is built from named fields, never by stripping fields from the raw results. Stripping every `_meta` key would also delete an input-schema property that happens to be named `_meta`.

```mermaid
flowchart LR
    subgraph raw["What the server returns"]
        discover["server/discover:<br/>supportedVersions, capabilities,<br/>instructions"]
        items["Each list's items,<br/>with their own _meta"]
        resultMeta["Result-level _meta,<br/>including serverInfo"]
        cache["ttlMs, cacheScope,<br/>nextCursor"]
        version["getServerVersion():<br/>name, version"]
    end

    snapshot["SurfaceSnapshot"]
    record["SurfaceRecord, beside the hash:<br/>server name and version, takenAt"]
    dropped["Left out"]
    canonical["canonicalizeSurface:<br/>object keys sorted,<br/>list order kept,<br/>undefined dropped"]
    hash["hashSurface:<br/>SHA-256, lowercase hex"]

    discover --> snapshot
    items --> snapshot
    resultMeta --> dropped
    cache --> dropped
    version --> record
    snapshot --> canonical --> hash
    hash --> record
    snapshot --> record
```

- **Why the version and cache hints are left out:** neither changes what the model sees, so neither should change the hash.
- **Why list order is kept:** the model sees it. Keeping it also lets the evaluation harness catch a server whose list order varies between reads.
- **Exported for tests elsewhere:** `toSurfaceSnapshot`, `canonicalizeSurface` and `hashSurface`, so a contract test can hash a raw SDK client's responses the same way.
- **Safe on hostile input:** `canonicalizeSurface` is iterative, so a deeply nested server schema cannot overflow the stack.

**Tested in** `surface.test.ts` and `client.test.ts` (hash stability, resources and templates).
