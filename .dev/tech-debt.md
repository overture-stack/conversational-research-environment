# Tech debt

## modules/mcp-client

### A tool's `inputSchema` has no depth or size limit

**File:** `modules/mcp-client/src/surface.ts` (`toSurfaceSnapshot`), `modules/mcp-host-core/src/registry.ts`
**Severity:** must be fixed before the CRE desktop app ships, since users can add their own servers (MCP host plan §2.4)
**Kind:** hardening
**Issue:** A tool's `inputSchema` comes from the server, and neither module limits it. Host-core passes it to the model unchanged as the tool's `parameters`, so one deeply nested or very large schema can fill the model's context, slow or break the provider's request, or exhaust anything that walks it. `outputSchema` and an elicitation's `requestedSchema` are refused past `MAX_OUTPUT_SCHEMA_DEPTH` and `MAX_OUTPUT_SCHEMA_BYTES`, through `schemaLimitBroken`.
**Fix:** Apply `schemaLimitBroken` to each tool's `inputSchema` when the surface is read, and leave a tool past either limit out of the model's tool list, under a new `LEFT_OUT_REASONS` entry beside the name collision host-core already reports. Test with a schema past each limit.
**Standalone:** yes

### Export the `fetch` wrapper once the app calls the SDK's sign-in code itself

**File:** `modules/mcp-client/src/fetch.ts` (`toSdkFetch`)
**Severity:** low until the app calls the SDK's sign-in code outside a server connection
**Kind:** API surface
**Issue:** A connection sends every request through `toSdkFetch`, sign-in included, so each gets the scheme check and the size limit. SDK sign-in code called outside a connection, such as `auth()` from a sign-in button, `CrossAppAccessProvider` or the grant helpers, takes its own `fetch`, defaulting to the global one, so its requests get neither.
**Fix:** When the app first calls such code, export `toSdkFetch` from the index, and pass that code the app's network function wrapped by it.
**Standalone:** no; no current design calls such code

### `wireMs` overstates server time, which the evaluation harness would read it as

**File:** `modules/mcp-client/src/outcomes.ts` (`CallTiming`), `modules/mcp-client/src/confirmationLoop.ts`
**Severity:** low until the evaluation harness is built (MCP host plan, Phase 4)
**Kind:** measurement
**Issue:** `wireMs` is all of a call's time outside the resolver, including the 250 ms pause before each round without questions and the time `onRound` takes. Read as the harness's `serverLatency` (Arranger's [`.dev/docs/mcp-platform-testing.md`](https://github.com/overture-stack/arranger/blob/main/.dev/docs/mcp-platform-testing.md)), it overstates the server's time on any call with confirmation rounds.
**Fix:** Time each request leg separately and report their sum beside `wireMs`, or report the pauses and `onRound` time as their own fields so the harness can subtract them.
**Standalone:** no; decide with the harness's metric definitions when Phase 4 resumes

### A refused event on a resumed stream is retried, and never ends its call

**File:** `modules/mcp-client/src/fetch.ts` (`describeRequest`), `modules/mcp-client/src/operations.ts` (`Operations.refused`), and the SDK's `StreamableHTTPClientTransport`
**Severity:** medium: a call whose resumed stream is refused ends only at `requestTimeoutMs`, as a timeout. Each attempt is capped at `maxResponseBytes`, so memory stays bounded. Arranger's change-notification stream sends no event ids, so it can't trigger the change-notification case
**Kind:** resource use, correctness
**Issue:** When a stream whose events carry ids drops, the SDK resumes it with a `GET` carrying `Last-Event-ID` and none of the original request's headers, restarting its attempt count each time (`dist/index.mjs:1629-1652` and `_startOrAuthSse` in SDK 2.4.0). With no correlation id, `describeRequest` reads every such `GET` as the change-notification stream, whose refusals `Operations.refused` ignores. On the `subscriptions/listen` stream, a buggy server that replays one oversized event makes the client download it again and again, at the server's `retry:` interval or after a backoff of 1 to 30 s, with an `onError` report each time. On a call's own stream, resumed when it drops after an event with an id and before the result, a refusal aborts the request but not the call. The SDK resumes it again, and the call ends at `requestTimeoutMs` as a timeout rather than `response_too_large`, so the model isn't told to ask for less.
**Fix:** After a refusal on the change-notification stream, close that stream and report it once, rather than leaving the SDK to resume it. End a call whose resumed stream is refused with that refusal. The resumed request's headers can't tell the two streams apart, so this needs another way to link a resumed request to its call. Test each with a stream that replays one oversized event.
**Standalone:** yes

### Error messages carry text from a server with no length limit

**File:** `modules/mcp-client/src/outcomes.ts` (`classifyError`), `modules/mcp-client/src/outputValidation.ts` (`checkToolOutput`)
**Severity:** medium: a server controls the length, up to `maxResponseBytes`, of text that reaches every consumer of host-core's events
**Kind:** hardening
**Issue:** Three SDK paths build an error message from a server's text, whole:

- Ajv's `errorsText` lists every failed check of an invalid result (`dist/ajvProvider-BIwGVY6G.mjs:7983` in SDK 2.4.0). An `output_invalid` message reached 6.2 MiB for one invalid result.
- An `SdkHttpError` puts the whole body of a response that isn't OK into its message (`dist/index.mjs:1776`).
- `parseErrorResponse` adds `Raw body: <body>` when an OAuth error response doesn't parse (`dist/public-CvV4ZHkX.mjs:612-622`, called at `:1281` and `:1286`).

The message reaches host-core's `tool_call_end` event whole, as the outcome (`modules/mcp-host-core/src/events.ts`), and a failed prompt's message is copied into the run's `detail` (`modules/mcp-host-core/src/run.ts`).
**Fix:** Cap the outcome's `message` where `mcp-client` builds it, in `classifyError` and the output check, so every path is covered at once, noting the cut. Test each of the three sources with a message past the cap.
**Standalone:** yes

### Under Electron, a validation worker out of heap can abort the whole app

**File:** `modules/mcp-client/src/validationWorker.ts`, and the app's main process
**Severity:** must be settled before the CRE desktop app ships: under Electron the worker doesn't fully isolate memory
**Kind:** hardening
**Issue:** Under Electron 45.3.4, a worker whose heap is just under what a large result needs can abort the whole process (`FATAL ERROR: Reached heap limit`) instead of ending alone, as it does under Node. With 64 MiB of long-value JSON, heaps of 130 and 135 MB aborted the process in 6 of 6 runs, while 110, 120 and 140 MB ended only the worker. A hostile schema ended only the worker at every heap tried. Arrays of empty objects, at about 10.8 MB of heap per million characters, aborted it the same way. The worker sends a result only to a heap twice its estimated need, and the estimate counts objects and arrays as well as characters, so every measured shape gets at least twice the heap it needs. A shape costlier than any measured could still land in that band.
**Fix:** Check results in a separate OS process: `mcp-client` takes a validator from its host, and the app supplies one in Electron's `utilityProcess`, where running out of memory can't take down the main process. `mcp-client` can't do this itself without depending on Electron. Rerun `.dev/docs/mcp-host/scripts/validation-limits/measure.cjs` at each Electron upgrade.
**Standalone:** no; decide with wiring host-core into the app's main process (`.dev/roadmap.md`)

---

## modules/mcp-host-core

### A consumer can't recognize the SDK's errors from connecting

**File:** `modules/mcp-client/src/client.ts` (`McpClient.connect`), `modules/mcp-host-core/src/index.ts`
**Severity:** must be settled before the app first connects with a person's credentials
**Kind:** API surface
**Issue:** `McpClient.connect`, and through it `McpHost.create`, throws whatever the SDK throws when connecting fails, such as its `UnauthorizedError` for a refused credential. The app needs to tell a refused credential from other failures, to ask the person to sign in again. Neither module exports the SDK's error classes, so the app can't without depending on the SDK itself, and `AGENTS.md`'s dependency rule has each app depend on `mcp-host-core` alone.
**Fix:** Decide which failures the app must tell apart. Then either re-export those SDK classes from both indexes, adding them to each `index.test.ts`, or have `mcp-client` throw its own errors for them, so the SDK's classes stay out of host-core's API.
**Standalone:** no; decide with connecting with a person's credentials ([MCP host: connection authentication](docs/mcp-host/connections.md))

### Host-core's public types have no `types.ts`

**File:** `modules/mcp-host-core/src/` (`events.ts`, `provider.ts`, `options.ts`, `answers.ts`, `state.ts` and others)
**Severity:** low
**Kind:** module structure
**Issue:** agentics' `module-structure.md` says a module with types in its public surface keeps them in a `types.ts` holding no runtime code. Host-core's public types sit in the files of the code using them, several of which hold runtime code too, such as `options.ts` with `validateOptions`.
**Fix:** Move the exported types into `src/types.ts`, importing any runtime value they derive from, such as `typeof EVENT_TYPES`, as a type only. Make it a commit of its own, since every file importing one of the types changes. `index.test.ts`'s lists stay as they are.
**Standalone:** yes

### Responses from the model endpoint must have a size limit

**File:** `modules/mcp-host-core/src/providers/openAiCompatible.ts` (`generate`, `#native`)
**Severity:** must be fixed before the CRE desktop app ships, since the person configures the model endpoint as they do a server (MCP host plan §2.4)
**Kind:** hardening
**Issue:** Each event of a streamed reply is bounded by `MAX_EVENT_BYTES`, but nothing bounds the rest of what the provider reads: a streamed reply as a whole, since `max_tokens` is a request an endpoint can ignore; a reply that isn't streamed, read with `response.json()`; an error body, read whole with `response.text()` before being cut to `MAX_ERROR_BODY_CHARS`; and Ollama's `/api/ps` and `/api/tags`, read with `response.json()`. `mcp-client`'s size limit covers only MCP servers.
**Fix:** Bound each read by bytes, and report a reply past the limit as a model error. Read at most `MAX_ERROR_BODY_CHARS` worth of an error body. Past any limit, abort the request through the provider's own `AbortController`, joined to the caller's signal: under Electron's `net.fetch`, only cancelling the body leaves the connection open ([`fetch-option.md`](docs/mcp-host/fetch-option.md#8-fixes-needed-under-every-option) §8). Apply the limit inside the provider, so it holds whatever `fetch` the app passes in. Test with an oversized streamed reply, an oversized whole reply and an oversized error body, and that each ends the connection.
**Standalone:** yes

### Servers are ordered by when they connected, not by their configuration

**File:** `modules/mcp-host-core/src/connections.ts` (`connect`, `all`), `src/host.ts` (`create`)
**Severity:** low
**Kind:** determinism
**Issue:** `create` connects every server in parallel, and each joins the connection map when its own connect resolves, so the registry, the model surface, `run_started` and `content_carried` list servers in the order they finished connecting. `buildRegistry`'s doc promises configuration order. Two hosts with the same configuration can offer the model its tools in different orders, which works against comparing transcripts across runs. It affects only conversations with more than one server, which now requires every server to be flagged `containsOnlyOpenData`. Reproduced with two in-process test servers, one behind a proxy that delays each request by 300 ms: whichever server was delayed came last in the tool list, `run_started` and `content_carried`, whatever its place in the configuration.
**Fix:** Keep the configuration's order, such as by reserving each key's slot in `options.servers` order before connecting, or by ordering `Connections.all()` by it.
**Standalone:** yes

### Re-reading a changed surface between turns never reconnects

**File:** `modules/mcp-host-core/src/connections.ts` (`refreshStale`, `refreshAll`)
**Severity:** low
**Kind:** behaviour
**Issue:** `refreshAll`, at the start of each run, reconnects once when a surface read throws `ReconnectRequiredError`. `refreshStale`, between turns, records the same error in `tools_changed` and keeps the server's previous tools until the next run re-reads it. Nothing records whether the difference is intended.
**Fix:** Decide whether a between-turn read should reconnect too; if so, give `refreshStale` the same single attempt, and otherwise say why in its doc.
**Standalone:** yes

### A policy's `deny` reaches the model as the user declining

**File:** `modules/mcp-host-core/src/toolMessages.ts` (`toolMessageFor`, `TOOL_MESSAGES.denied`)
**Severity:** low
**Kind:** model-facing wording
**Issue:** Every `denied` outcome gets "The user declined the call", whether `by` is `person`, `timeout`, `policy` or `policy_error`, so a call the policy denied without asking anyone tells the model a person refused it.
**Fix:** Give `denied` a fixed wording for each `by`, such as "The call was not permitted" for a policy, so the model is told what happened and transcripts still compare.
**Standalone:** yes

### Results kept over a session have no memory budget

**File:** `modules/mcp-host-core/src/events.ts` (`tool_call_end`), and whatever in the app keeps events or results
**Severity:** must be settled before the CRE desktop app ships: `mcp-client`'s limit bounds one response, not how many are kept
**Kind:** resource use
**Issue:** Each `tool_call_end` event carries the call's whole outcome, result included, and a parsed Arranger-shaped result holds about 1.1 to 1.7 MB of heap per MiB of its JSON, while an array of empty objects holds about 11.2 MB (both measured under Electron 45.3.4). `maxResponseBytes` admits up to 128 MiB per result, or about 1.4 GB of heap for empty objects, and the main process shares a heap region of about 4 GB with its workers. A conversation that keeps several large results, in events, history or the app's own state, can fill that region, which aborts the whole app. Unmeasured: the app's own baseline heap, and how many conversations run at once.
**Fix:** When host-core is wired into the app's main process, decide how long a full result is kept and where, such as keeping the model's capped text and dropping or writing out the full result. Measure the baseline heap, and add a scenario to the app's Electron check that keeps several large results in one conversation.
**Standalone:** no; decide with wiring host-core into the app's main process (`.dev/roadmap.md`)

## apps/desktop

### Move the app's network function to option C when a trigger fires

**File:** `apps/desktop/src/main/`, the function that hands both modules Electron's `net.fetch`
**Severity:** low until a trigger fires
**Kind:** networking
**Issue:** Under option B, `net.fetch` on an in-memory session, a request fails on any redirect, same-origin ones included, and can't answer a proxy that asks for a username and password ([`fetch-option.md`](docs/mcp-host/fetch-option.md#3-what-electrons-network-stack-does) §3, findings 1 and 5).
**Fix:** Replace the function with option C, the app's own `fetch` on `net.request`, once one of [`fetch-option.md`](docs/mcp-host/fetch-option.md#10-decision) §10's triggers fires: a server redirects in a way the person can't avoid by typing a different address, the deployment's Keycloak redirects an address the SDK calls, or a target network's proxy asks for a username and password. Check the deployment's Keycloak before authenticated Arranger ships. The modules need no change.
**Standalone:** no; the function comes with connecting host-core to the app's main process (roadmap, "MCP host modules and desktop app")

## Dependencies

### `npm audit` baseline, established 2026-11-19

**Severity:** informational, since neither advisory reaches the shipped app
**Kind:** reference
**Issue:** `npm audit` reports two advisories, both in build tools, and none in the production tree:

| Scope                          | high | low | total |
| ------------------------------ | ---- | --- | ----- |
| Full tree                      | 4    | 1   | 5     |
| Production only (`--omit=dev`) | 0    | 0   | 0     |

- **`image-size`, high ([GHSA-w3rx-r6r6-pgpr](https://github.com/advisories/GHSA-w3rx-r6r6-pgpr)), no fix available:** its ICNS parser can loop forever. It counts four times, once for each package in the chain from `@electron-forge/maker-dmg` through `electron-installer-dmg` and `appdmg`. The DMG maker runs it only at build time, on this repository's own icons.
- **`esbuild` 0.27.7 under `tsup`, low ([GHSA-g7r4-m6w7-qqqr](https://github.com/advisories/GHSA-g7r4-m6w7-qqqr)):** it concerns esbuild's development server on Windows, which `tsup` builds never start. The affected range is 0.27.3 to 0.28.0.

**Fix:** For `esbuild`, either `npm audit fix`, which installs 0.27.2 within `tsup` 8.5.1's `^0.27.0`, or an upgrade to `tsup` 9, which asks for `^0.28.2`. For `image-size`, nothing until `appdmg` depends on a fixed version. Re-run `npm audit` and `npm audit --omit=dev` after either change, and update this baseline.
**Standalone:** yes
