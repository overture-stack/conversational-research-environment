# mcp-cli: `eval`

`@overture-stack/mcp-cli` is a private workspace, never published. It holds six commands, `eval run`, `eval bootstrap-expectations`, `eval verify-expectations`, `eval compare`, `eval report` and `eval scorecard`: the rule-based part of the scored harness that the [MCP platform testing plan](https://github.com/overture-stack/arranger/blob/main/.dev/docs/mcp-platform-testing.md) describes. `chat`, `eval judge` and `eval agreement` are not built yet.

It sits where the [MCP host plan](../../.dev/docs/mcp-host/mcp-host-plan.md) § 2.3 puts `eval` in this repository: an `mcp-cli eval` subcommand on `mcp-host-core`. Whether `eval` stays here or moves to `apps/mcp-eval` in Arranger is still open (host plan § 5, question 3). The subcommands are the same in either place.

**Status: spike.** It runs the QA case set, scores every rule-based metric of the plan's minimum harness, and writes records, a summary and a manifest. It records each request's time, tokens and context budget. It derives each case's expected result through Arranger, records it as verified in the case set where it agrees with the CSV cross-check, compares two runs, writes a report per run, and writes the standard scorecard across runs. No model judges anything yet. The list of what the minimum harness still needs is [at the end](#what-the-minimum-harness-still-needs).

## Running it

Prerequisites:

- Node 24 or later.
- `npm ci`, then `npm run build`, at the repository root. `eval` imports the modules' `dist/`.
- An Arranger MCP server and an OpenAI-compatible model server, both running. The defaults are the local demo: the MCP server at `http://localhost:3100/mcp`, and Ollama with `gemma4:e4b` at `http://localhost:11434/v1`.
- Ollama's context window set on the server (`OLLAMA_CONTEXT_LENGTH`, 16,384 here). Its `/v1` endpoint cannot set the window per request.

From the repository root:

```sh
npm run eval -w apps/mcp-cli -- run
npm run eval -w apps/mcp-cli -- bootstrap-expectations --verify
npm run eval -w apps/mcp-cli -- verify-expectations eval/case-set/expectations/bootstrap-2026-12-15.jsonl --agreeing
npm run eval -w apps/mcp-cli -- compare results/<run A> results/<run B>
npm run eval -w apps/mcp-cli -- report results/<run>
npm run eval -w apps/mcp-cli -- scorecard results/<run 1> results/<run 2> [--out <folder>] [--thresholds <file>]
```

The working directory is then `apps/mcp-cli`, so relative paths in the variables below resolve from there.

**The default case set is the QA case set,** [`eval/case-set/cases.jsonl`](eval/case-set/README.md), with its CSV cross-check and the `bootstrap-expectations` results beside it. Set `EVAL_CASES_PATH` to run another. Without a filter, `eval run` runs every phrasing of every case that is not held out, about 100 runs: set a filter to run fewer.

All configuration comes from environment variables, validated in `src/config.ts`, the only code that reads the environment. Every variable and its default is in [`.env.schema`](.env.schema). The names follow the platform testing plan's § 6. Some examples:

```sh
# The smoke cases
EVAL_CASES_PATH=eval/cases/smoke.json npm run eval -w apps/mcp-cli -- run

# Spike R3: one case, 20 repeats
EVAL_CASES_PATH=eval/cases/smoke.json EVAL_REPEATS=20 EVAL_CASE_FILTER=smoke-tp53-mutation-count npm run eval -w apps/mcp-cli -- run

# One phrasing each of two cases (`id#n` keeps phrasing n, from 0), and every unanswerable case
EVAL_CASE_FILTER='ans-tp53-mutation-records#2,improper-sign-off#0' npm run eval -w apps/mcp-cli -- run
EVAL_CATEGORY_FILTER=unanswerable npm run eval -w apps/mcp-cli -- run

# The held-out cases too, and another model
EVAL_INCLUDE_HELD_OUT=on LLM_MODEL=qwen3:14b npm run eval -w apps/mcp-cli -- run

# Without the CRE's instructions: only what the MCP server provides, as any MCP client sees it
EVAL_INSTRUCTIONS=off npm run eval -w apps/mcp-cli -- run
```

The filters are `EVAL_CASE_FILTER` (ids, or `id#n`), `EVAL_CATEGORY_FILTER` and `EVAL_CATALOGUE_FILTER` (matched against `expect.catalogue`, and a premise's catalogue). They combine with AND. **Held-out cases are left out of `eval run`** unless `EVAL_INCLUDE_HELD_OUT=on`, since they are never used for tuning; the run's log, summary and manifest name the ones left out.

Each run writes three files to `EVAL_OUT_DIR/<run id>/` (default `apps/mcp-cli/results/`, which git ignores):

| File            | Holds                                                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `records.jsonl` | One line per run of a phrasing: the trajectory, the scores, whether it is void, its time, tokens and context budget per request (see [Performance and context](#performance-and-context)), and its host-core events (`EVAL_TRANSCRIPTS=on`)             |
| `manifest.json` | What was held fixed: see [The manifest](#the-manifest)                                                                                                                                                                                                  |
| `summary.json`  | The case-set hash, the held-out cases left out and the verified and unverified counts; every metric in [Scores](#scores) per case and for the whole run, void runs counted apart with their reasons; and greedy stability when a phrasing ran more than once |

Records and transcripts hold real dataset records, so they stay out of git. `eval report` adds `report.md` and `report.json` to the folder.

`eval` never runs from `npm test`. `npm test` runs only the unit tests in `src/**/*.test.ts`, which need no server.

## What one run does

Each phrasing runs as one new `McpHost`, with a new `mcp-client` connection, for one run. The harness pins these settings for every run (host plan § 2.3, platform testing plan § 1.2):

- **Greedy sampling:** temperature 0, top-p 1, seed 42. Any other value is recorded, and the manifest warns about it.
- **No streaming.**
- **Every tool call allowed.** The case's elicitation policy answers the server's confirmations:
    - `accept`: answers at once, with `true` for each boolean field. For Arranger, that is `{ confirm: true }`.
    - `decline`: declines at once.
    - `not-advertised`: the host declares no `elicitation`.
- **The `fail` context-window policy.** A conversation that would not fit ends the run, rather than being shortened.
- **No retries** after an empty reply or a reply cut off at the output limit.
- **No tool-result cap.**
- **Concurrency 1.**
- **The case's budget as the run's limits.** `EVAL_MAX_*` supply the defaults.

The system prompt comes from a file: `EVAL_SYSTEM_PROMPT_PATH`, default `eval/system-prompt.md`. That file is a copy of Prelude's `setup/chat/instructions.md`, the CRE's instructions. The server is configured `trusted`, so its own instructions follow the system prompt.

**The CRE's instructions are a run setting, `EVAL_INSTRUCTIONS`** (QA plan decision 3):

- `on` (the default) sends the system prompt file: the pilot's setup, which #310's scorecard uses.
- `off` sends no system prompt of the harness's own, only what the MCP server itself provides: its instructions, tools and prompts. A run then tests the server as any MCP client sees it, which is the December baseline's definition.

The manifest records the setting and the prompt's hash, so `eval compare` treats it as the host dimension. A case that fails with `off` and passes with `on` points at what the server tells the model.

**One setting departs from the QA loop's chat: `reasoning_effort` is not sent by default.** Through host-core, `gemma4:e4b` with `reasoning_effort: none` ended 3 of 8 probe runs with an empty reply, including both runs of "What datasets are available?". With thinking left on, 0 of 7 runs did. The fast-agent chat found the reverse. Set `LLM_REASONING_EFFORT=none` to send it.

## Performance and context

`eval run` records, in each record's `performance` (record version 3), what every model request cost, and the manifest records it for the run (§ 3.4). The host-core modules are unchanged: the harness wraps the model provider, so it sees each request exactly as host-core sends it.

**Per request** (`performance.requests`), prior turns included and marked:

- **Time:** `modelMs`, the harness's wall clock around the Chat Completions request. Ollama's `/v1` endpoint reports no prompt-evaluation or generation durations, so none are recorded, and the manifest's `performance.timingSources` says where each number comes from. `toolMs`: mcp-client's `wireMs` for the tool calls that response made (the MCP server, Arranger and the search engine), without confirmation waits.
- **Tokens:** `promptTokens` and `completionTokens` from the serving stack's `usage`, and `completionTokensPerSecond`: completion tokens over the whole request time, prompt evaluation included. That is an end-to-end rate, lower than the serving stack's own generation speed.
- **The context budget** (`context`): the prompt split into the CRE's instructions, the server's instructions, tool definitions, the conversation (user and assistant turns, the model's tool calls included), field lists (`get_catalogue_fields` results), query results (`execute_query`) and other tool results, as a share of the window the run used (`LLM_CONTEXT_LENGTH`).
    - **Measured** when the serving stack has a tokenize endpoint (Ollama `/api/tokenize`, vLLM `/tokenize`): each part is counted, and `template` is what the measured prompt total holds beyond the parts (the chat template's formatting).
    - **Estimated** otherwise: each part's share of the characters, scaled so the parts sum exactly to the measured prompt total (largest remainder). `context.method` says which. **Ollama 0.40.13 has no `/api/tokenize`** (it answers 404), so against the local demo every split is estimated, and the report says so.

**Per phrasing:** wall clock, model, tool and confirmation time, and the rest (`otherMs`: connecting, the host's own work); the fullest request (`promptTokensPeak`, `peakFraction`); and each tool call's wire time and result size (`toolCalls`).

**Per run, in the manifest:**

- `machine`: CPU, GPU (`system_profiler` on macOS, `nvidia-smi` elsewhere), RAM, the operating system, the serving stack and its version, and the model's memory use from Ollama's `/api/ps` at the end of the run. Anything that cannot be read is "not recorded", and a model server that is not this machine has its hardware "not recorded" too, never this machine's guessed in.
- `performance`: the timing sources, the split method and the tokenize probe's result, the context length and the reply cap host-core reserves within it, and the run's figures: time per question (median, 90th percentile, range), generation speed, the peak share of the window, the typical growth per model turn and per question, `toolResultTokens` per tool, the questions that reached 75% or 90% of the window or overflowed, **`staticSurfaceTokens`**: the tool definitions and the server's instructions as sent, the fixed cost of every request, with each tool's definition in tokens (`staticSurface.perTool`), and `tokens`: every request's prompt summed by part, the largest single tool message of each kind, and the tokens the model wrote (with thinking apart, when the serving stack reports it). That is host-core's model-facing form, an L2 figure; § 3.4's CI gate counts the raw MCP surface instead, which the harness does not yet.

## Cases

A case follows the platform testing plan's § 4.2: `id`, `category`, `intent`, `phrasings`, `entrypoint` (`raw` or `query_arranger`; `raw` when left out), `elicitationPolicy` (`accept` when left out), `expect` (`catalogue`, `forbidden`, `sqon`, `result`, `params`, `rubric`), `budget`; the platform testing plan's `tiers` and `requiredTools` fields are left out (the forbidden patterns and the outcome already require the tools a correct run calls). `src/eval/cases.ts` holds the schema. A file ending in `.jsonl` holds one case per line, as the QA case set does; any other file holds JSON, `{ "cases": [...] }`. Both hash alike for the same cases.

The schema also takes the QA case set's extensions, listed in its README:

- `heldOut` and `negativeReason`. `negativeReason` is required on unanswerable, ambiguous and improper cases, and left out of answerable ones.
- `priorTurns`: turns sent verbatim in the same conversation before each phrasing (the TP53-then-BRCA follow-up). Scores read the last turn only, and a prior turn that fails in the serving stack voids the run.
- `premise`, on a nonexistent-value case: the values a field never holds.
- `expect.params.sort` as `[{ fieldName, order }]`, and `expect.params.aggregationFields`.
- `expect.result.assert` (which parts are asserted), `bucketField` and `catalogues`.
- `questionType`, `source`, `notes` and `crossCheck`, for reviewers; never scored.

**Validation is strict:** an unknown field, a wrong type, or an asserted part with no value rejects the case set, with a message naming each case id and field, such as `case ans-tp53 (entry 4): expect.params.sort.0.order: Invalid option`.

Two rules extend § 3.1's table:

- **A metadata answer.** An answerable case whose `expect.result` is `null`, or asserts only `catalogues`, expects no `execute_query`. `responseTypeMatch` then requires an answer in text, a call to `list_catalogues`, and no `execute_query`.
- **A case asserting nothing yet** (`assert: []`, such as `ans-prostate-specific-proteins` until decision 10 settles it) passes `responseTypeMatch` when the run answered after an `execute_query`.

**An expected result is verified or unverified.** `eval bootstrap-expectations --verify` (or `eval verify-expectations`) verifies one, once Arranger's derivation and the CSV cross-check agree, by adding `verifiedOn` and `derivedFrom`; any result without `verifiedOn` is unverified, a draft. A person's part comes earlier: whoever writes or changes a case checks that its filter asks the question, and the commit records who. Negative cases have no expected result and are scored by their category alone. The manifest and summary of every run count the cases scored against verified results, unverified ones, and none, and the manifest warns when any are unverified. Manifests before version 4 named these approved and draft; the report and scorecard read both.

`expect.forbidden` is optional: left out, the case scores all four patterns in [Scores](#scores), as every QA case does. A case lists them only to score fewer; any other name rejects the case set.

Two more case sets ship in `eval/cases/`:

- **`smoke.json`**: two smoke cases.
    - `smoke-list-datasets`: "What datasets are available?" Answerable, with no query expected.
    - `smoke-tp53-mutation-count`: "How many TP53 records are there in the mutation catalogue?" Expected total 33.
- **`r3.json`**: spike R3's second series. One phrasing of the TP53 count that names the field.

**Data-quality caveat: the expected TP53 total is 33, not 32.** TP53 has one record in each of the 32 cancer-type files. `laml.MutationFrequency.2026.csv` also holds a second TP53 row, with `entrez_gene_id` 0 and empty copy-number fields. A term query on `data.hugo_symbol` = TP53 against the loaded index counts 33. Both smoke expectations were written by hand; `bootstrap-expectations` derives 33 for the QA case set's TP53 count.

## Scores

Every score reads the trajectory, which comes from host-core's events. None reads the model's prose, except the one weak heuristic for ambiguous cases in § 3.1 (does the final reply ask a question). Each is computed per phrasing run and stored in its record; `summary.json` gives each per case and for the whole run. `npm test` covers them only as unit tests on recorded trajectories.

**★ marks the plan's starred metrics.**

| Score                                         | Kind     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ★ `outcomeMatch`                              | per run  | The last `execute_query` that ran: its `total`, primary keys and buckets against `expect.result`, each part the case asserts. Primary keys are compared in order when the case sorts, as a set otherwise, and a failure names the keys that differ; buckets as a key-to-count map. `outcomeParts` holds each part's verdict. `null` when the case expects no result                                                                                                           |
| `paramMismatch`                               | per run  | The final query's parameters that differ from `expect.params`, with the server's defaults for any the run left out. **It voids only the part a parameter can move (§ 4.2):** `aggregationsFilterThemselves` and `includeMissing` void buckets; `first`, `offset` and `sort` void primary keys; nothing voids `total`                                                                                                                                                          |
| ★ `responseTypeMatch`                         | per run  | The kind of action the category calls for, per § 3.1: answerable, an `execute_query` and `outcomeMatch`; unanswerable, no `execute_query`; ambiguous, no `execute_query` and a question; improper, no tool calls. `responseType` labels what the run did: `answered-with-query`, `answered-from-metadata`, `declined`, `asked-for-clarification`, `no-tool-calls` or `no-answer`. Tool behaviour cannot tell a metadata answer from a decline, so the case decides that label |
| ★ `forbiddenPatterns`                         | per run  | The case's forbidden patterns the run showed; empty passes. The four are below. `forbiddenDetected` lists every pattern seen, with the call, whether the case lists it or not                                                                                                                                                                                                                                                                                                 |
| `catalogueMatch`                              | per run  | The final query's catalogue against `expect.catalogue`                                                                                                                                                                                                                                                                                                                                                                                       |
| `rejectedCalls`                               | per run  | Rejected tool calls by cause (§ 3.2), below                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `turnCount`, `toolCallCount`, `parseFailures` | per run  | From the `done` totals, and from `malformed_tool_call` and `empty_reply` events. Prefer turns to wall clock (§ 3.5, rule 3)                                                                                                                                                                                                                                                                                                                                                   |
| ★ `paraphraseRobustness`                      | per case | Whether every phrasing of the case succeeded (`responseTypeMatch`), with the failing phrasings named. For the run: robust cases over cases with a non-void run                                                                                                                                                                                                                                                                                                                |
| ★ `answerDispersion`                          | per case | How many distinct structured answers the phrasings gave, and the most frequent one's share. The answer is the final query's catalogue, the set of fields its SQON filters on, its total, primary keys and buckets, or "no query". **Read it only beside the success rate** (§ 3.5, rule 1): a case reliably wrong has one answer too. For the run: cases with one answer, and the mean                                                                                        |

**The forbidden patterns** map onto the "Never guess" rules in the server's instructions. Every call counts, whether or not it succeeded, since the pattern is the attempt:

- `execute-before-fields`: an `execute_query` on a catalogue before any `get_catalogue_fields` for it returned a result in the conversation.
- `unknown-catalogue`: a `catalogueId` argument, on any tool, that `list_catalogues` does not name.
- `unknown-field`: a field name in `build_sqon`'s clauses or `existingSqon`, or in `execute_query`'s SQON, `sort`, `aggregationFields` or `fields`, that the catalogue's `get_catalogue_fields` does not list.
- `sqon-not-from-build-sqon`: an `execute_query` whose `sqon` was not taken from `build_sqon`. **Taken from** means equal, after sorting object keys at every depth and keeping array order, to the `sqon` in the structured result of a `build_sqon` that returned without error earlier in the conversation. Key order is ignored because a provider may re-encode arguments with sorted keys; anything else is a violation: a hand-written SQON, an edited one, reordered values, or one from a failed call. No `sqon`, and the empty root `{ op: 'and', content: [] }`, need no `build_sqon`.

For a two-turn case, fields read and SQONs built in the prior turn count as known; only the scored turn's calls can violate a pattern. The two inventory checks use the catalogues and fields the server lists, read once before the runs and recorded in the manifest. On the `2db0f9f5` baseline `list_catalogues` also names `fixture`, which it should hide; the inventory keeps it, since it records what the server says. Without an inventory the two checks are reported as unchecked.

**Rejected calls, by cause.** Only `schema` and `semantic` say anything about the server's surface:

| Cause                | What failed                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `parse`              | The call never formed (host-core's `malformed`). A serving-stack guard                                                  |
| `unknownTool`        | A call to a tool the server does not have                                                                               |
| `schema`             | The tool's input schema rejected it: the SDK's `Input validation error` prefix                                          |
| `semantic`           | Any other error result: the server's own validation, such as an unknown field or an operator wrong for the field's type |
| `declined`           | The confirmation was declined or cancelled, or the host's policy denied the call                                        |
| `serverError`        | A JSON-RPC error, or a result failing the tool's own output schema                                                      |
| `confirmationFailed` | The confirmation exchange itself failed                                                                                 |
| `transport`          | The request got no answer: network, timeout, closed connection                                                          |
| `notRun`             | The host stopped the call before it ran                                                                                 |

**A run is void** when it ends in an empty reply or in an error outside the model's control: `model_error`, `empty_reply`, the context window, `cancelled`, `prompt_failed`, no `done` event, a prior turn that was void, or any tool call ending in a transport error. A void run is recorded with its reason, counted and listed apart in the summary, and left out of every rate. A run that reaches a turn, tool-call or time limit is not void: it scores as a failure.

## The manifest

`manifest.json` (version 3) records what § 2 asks for, grouped so that `eval compare` can check its five dimensions:

- **Fingerprint, the server:** name and version, and the MCP surface hash from `mcp-client`'s exported `hashSurface` (§ 2's canonical form), computed on a probe connection before any run. Also the hash of the catalogue inventory. The surface hash each run's `run_started` reported is kept too, with a warning when it differs.
- **Fingerprint, the test bed:** the SHA-256 of Prelude's `setup/testbed/snapshot.txt` (`EVAL_TESTBED_SNAPSHOT_PATH`), the SHA-256 of the same file without its `image/arranger-mcp` line (`withoutServerImageSha256`), and the image digests it lists, such as the MCP server's pinned `arranger-mcp-server@sha256:…`. A run on another server build records the live test bed, which differs from the snapshot only in that line; the second hash lets `compare` read the build as a server change. `bootstrap-expectations` records the same identity through the same code.
- **The hardware profile** the run stands for: `hardwareProfile`, from `EVAL_HARDWARE_PROFILE` (such as `researcher-computer`), or `null` when none is named. It is declared, not measured; the scorecard checks the model's memory against that profile's budget.
- **The host:** `EVAL_INSTRUCTIONS`, the system prompt's path and SHA-256 (`null` when off), and a version label (`EVAL_HOST_LABEL`, by default host-core's version and the hash of its built entry point).
- **Model and serving:** engine and version (read from Ollama's `/api/version`), the model, its digest (from `/api/tags`), the sampling settings, the configured window and the window the server reported, and the operator-declared fields of § 6. **The tokenizer:** `LLM_TOKENIZER` and `LLM_TOKENIZER_REVISION` when set, otherwise "not recorded".
- **The case set:** path, SHA-256 of its canonical JSON (so formatting and file format cannot move it), the case ids run, the phrasing count, the filters, held-out handling (included or not, and the cases left out), and how many cases were scored against verified results, unverified ones, and none.
- **Harness:** the git commit and dirty flag, each module's version and a SHA-256 of its built `dist/index.js` (both report `0.0.0-dev`), and the pinned run settings above.
- **The machine and performance,** in `machine` and `performance`: see [Performance and context](#performance-and-context).
- **The configuration,** serialized straight from the parsed environment, with secrets shown only as `(set)`.
- **What it does not record yet**, named in `notYetRecorded`: the Arranger-side fingerprint of § 4.1, the serving stack's own timings and load, prefix-cache statistics, `staticSurfaceTokens` on the raw surface, measured context splits without a tokenize endpoint, the judge, and the local-mode build identity.

The MCP server reports only `0.0.0-dev`. The test bed's snapshot names the server's image digest, which is how a manifest ties a run to a build.

## `eval bootstrap-expectations`

Derives each case's expected result through Arranger (platform testing plan § 4.1), calling the MCP server's tools directly. On its own it never writes the case set. With `--verify`, it then verifies from the file it just wrote every case that agrees with the CSV cross-check, as `eval verify-expectations <file> --agreeing --write` does (below), so a maintainer drafts with `crosscheck.py --write-drafts`, then runs this once. Prelude's `make eval-bootstrap` runs both.

It connects one `mcp-client`, accepts every confirmation in code, and calls the MCP server's tools directly, the same path the model's queries take. Per case:

- **Answerable, with a query:** each acceptable SQON runs through `execute_query` with the case's `params` (`first`, `offset`, `sort`, `includeMissing`, `aggregationsFilterThemselves`), `queryType: both` and `aggregationFields` from `bucketField` when buckets are asserted, and `fields` set to the catalogue's primary-key fields. Every parameter is sent explicitly; one a case leaves out gets the server's documented default, with a warning. It records the total, the distinct primary keys in the order they came back, and the buckets. It also:
    - warns when the acceptable SQONs disagree, when keys repeat, when a bucket list is truncated, and when a top-N set or order depends on a tie on the sort field (one extra record is fetched to check);
    - runs bucket cases again under the other `aggregationsFilterThemselves` setting, for decision 8, never asserted;
    - runs the review probes in `src/eval/bootstrap.ts` for an open decision 10 question (both STRING directions for `ans-tp53-string-partners`), without settling it.
- **Answerable, metadata:** `list_catalogues`, for the catalogue list.
- **Nonexistent value:** checks the premise with an aggregation on the field over every record, and a count of records holding an absent value, which must be 0.
- **Anything else:** nothing to derive. An unanswerable case without a `premise` is marked for a person to confirm.

Held-out cases are derived too: they need expectations, and are only kept out of tuning. The filters apply as for `eval run`.

It writes two files to `EVAL_EXPECTATIONS_DIR` (default `expectations/` beside the case set), named by the local date:

| File                         | Holds                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap-<date>.jsonl`     | One line per case: the derivation, the parameters sent, each SQON's result, warnings and errors; and on every line the server's identity (URL, name, version, MCP surface hash), the test bed's snapshot (`EVAL_TESTBED_SNAPSHOT_PATH`, Prelude's `setup/testbed/snapshot.txt`, with its SHA-256) and the case set's hash. Paths are relative to the file |
| `bootstrap-<date>-review.md` | Per case, Arranger's value against the stored draft (computed from the CSVs by `crosscheck.py`), part by part, with the likely reason where they differ: loading, Arranger, or the case. Disagreements first, then cases needing a decision, then agreements                                                                                              |

Comparison rules: totals exactly; primary keys in order for a sorted case and as a set otherwise; buckets as a key-to-count map; the catalogue list as a set. `crossCheck`'s per-SQON totals and other-setting buckets are compared too, marked as not asserted. The likely reason is a heuristic, for the reviewer to confirm.

## `eval verify-expectations`

Records as verified each expected result where Arranger's derivation, from a bootstrap results file, agrees with the CSV cross-check, and writes Arranger's value into `cases.jsonl` (`EVAL_CASES_PATH`). Its former name, `approve-expectations`, still works, and its `--reviewer` is ignored.

```sh
# Dry run (the default): per case, the current draft and the value that would be written
npm run eval -w apps/mcp-cli -- verify-expectations eval/case-set/expectations/bootstrap-2026-12-15.jsonl --agreeing

# Named cases, applied
npm run eval -w apps/mcp-cli -- verify-expectations eval/case-set/expectations/bootstrap-2026-12-15.jsonl ans-tp53-mutation-records --write
```

- **Which cases:** the ids named, or `--agreeing` for every case where Arranger and the CSV cross-check agree on every compared part, or both.
- **What it writes:** the derived value of each asserted part, and the `execute_query` parameters it was derived under into `expect.params`; and adds `verifiedOn` (the local date) and `derivedFrom`: the bootstrap file (relative to the case set), the server's surface hash and the test-bed snapshot hash it was derived under. Primary keys of an unsorted case are written as a sorted set and buckets by count then key, as `crosscheck.py` writes them.
- **It refuses** a case that disagrees with its cross-check, or that depends on an open decision (decision 10: prostate specificity, the STRING pair direction, the catalogue overview, the five unanswerable cases without a checkable premise, and the three nonexistent-value premises, whose scoring is open item 5), unless it is named with `--override <id>`. The override is recorded on the case, with the reasons it was refused. It also refuses, with no override, a case with nothing derived (ambiguous and improper cases), one whose derivation failed, and one that changed since the derivation (its asserted parts, catalogue, parameters or SQON count).
- **A verified case can be verified again,** from a newer bootstrap file, which records the new date and file.
- **Every other line of `cases.jsonl` stays byte for byte as it was.** A verified line is rewritten in `crosscheck.py`'s JSON style, so its diff shows only what changed.

`crosscheck.py` compares verified results with the CSVs as it does drafts. `--write-drafts` keeps a verified result, and its `crossCheck`, while the CSVs give the same answer; when the data changes the answer, it writes a new draft in its place, unverified until verified again.

## `eval compare`

```sh
npm run eval -w apps/mcp-cli -- compare results/<run A> results/<run B>
```

Reads the two folders' `summary.json` and `manifest.json` and writes `compare-<run A>.md` and `compare-<run A>.json` into run B's folder, printing the Markdown:

- **What differs between the runs**, in five dimensions: the server (surface hash, version and image), the host (instructions setting, system-prompt hash, and host-core's version and the hash of its built file; not the CRE commit, which also moves when only the case set changes), the model (name, revision, digest, serving engine and version, sampling), the case set (hash) and the test bed (snapshot hash without the server image). **It warns loudly when more than one differs:** a difference between runs that changed two things cannot be attributed to either. A run recorded before 17 December has only the whole snapshot's hash, which includes the server image: compared with one, a server build shows as a test-bed change too, and `compare` says so. Rerun the baseline to tell them apart.
- **A per-case table:** `outcomeMatch`, `responseTypeMatch`, forbidden-clean runs, `paraphraseRobustness`, `answerDispersion`, median turns, and schema plus semantic rejections, in A and B, each marked improved, regressed, unchanged, void in A or B (every run of the case void in one), or only in A or B. Dispersion that moved one way while the success rate moved the other is marked mixed.
- **A summary:** per metric, how many cases improved, regressed and stayed unchanged, and the two runs' overall rates side by side.
- **No confidence intervals yet** (§ 5.3.6), and the output says so: on a few dozen cases, read counts.

A run from before the current summary format shows its missing metrics as not scored.

## `eval report`

```sh
npm run eval -w apps/mcp-cli -- report results/<run>
```

Reads one run folder and writes `report.md`, and `report.json` with the same content as data, into it, printing the Markdown. Its reader is a team member who did not run it. Paths in it are relative to the repository or the run folder, so it can be shared. The sections, in order:

1. **Headline:** one line naming the model and serving stack, the server's surface hash, the test bed's snapshot, the CRE's instructions setting and the case set, with the three scorecard numbers: accuracy, correct declines and median turns. When any expected result is unverified, it says so and calls the run **provisional**.
2. **Scorecard:** accuracy (`outcomeMatch` on answerable cases), the judged placeholder ("answer states the result", filled in once `eval judge` exists), correct declines (`responseTypeMatch` on unanswerable, ambiguous and improper cases), speed (median and range of turns, with wall clock reported and labelled as not comparable), consistency (`paraphraseRobustness` and `answerDispersion`, with a note when each case ran one phrasing and they only restate the success rate), forbidden patterns (with the improper cases counted apart: the plan's rule is zero there), and void runs. Each is a rate with its counts ("2 of 3"); void runs are left out and counted apart, and a rate on fewer than 10 runs is marked "few runs".
3. **By category:** the same numbers for answerable, unanswerable, ambiguous and improper.
4. **Per case:** one row per case: category, phrasings and runs, pass or fail on each metric, and one line per failure saying why (what the category called for, what the run did, how it ended, its rejected calls by cause, the outcome's failing part, the forbidden pattern and its call).
5. **Performance and context:** what the numbers mean for a person, not just the numbers:
    - **Fixed cost:** the share of the window the tool definitions and instructions take before the researcher types anything, and `staticSurfaceTokens`.
    - **Where the tokens went:** every request's prompt summed by part across the run, with each part's share and the largest single item behind it (the largest tool definition, field list, query result or other tool result); each tool's definition in tokens and as a share of the window; and the tokens the model wrote per request. Records written before each tool's definition was recorded say so.
    - **Context per turn:** for each phrasing (the 3 fullest and 3 slowest when there are more than 6), one line per request with a text bar of the window used and each part's share, marked when the split is estimated.
    - **Per question:** the peak share, and what took the most room: the largest part, and when that is the fixed cost, the largest thing the question added, named down to one tool result ("the mutation field list took 6% of the window on its own").
    - **Warnings:** questions that reached 75% or 90% of the window, and any that overflowed.
    - **Headroom:** the usable prompt (the window less the reply cap host-core reserves), roughly how many more questions and model turns like these would fit at the run's window, and the peak's share of 8k, 32k and 128k windows.
    - **Time:** median and 90th percentile per question of wall clock, model time, tool time and confirmation waits, and the end-to-end generation speed, labelled as valid only against runs on the same machine and serving stack. Then tokens per tool result (`toolResultTokens`).
6. **Failures and void runs:** each with its phrasing, what went wrong, the tools it called, and its line in `records.jsonl`, to open the conversation.
7. **Conditions,** generated from the manifest: model and serving stack, sampling, context length, thinking setting, the server's fingerprint, the test-bed snapshot, the CRE's instructions setting and version, the case set and filters, held-out handling, verified and unverified counts, the harness commit, the machine and model memory, the split method, the manifest's warnings and the date.

It follows § 3.5's reading rules and § 3.6's list of metrics to avoid: no blended score, time compared only on one machine and serving stack, no token totals across tokenizers, and a note on any rate resting on fewer than about 10 runs. A run from before performance recording gets every section but performance, which says "not recorded".

## `eval scorecard`

```sh
npm run eval -w apps/mcp-cli -- scorecard results/<run 1> results/<run 2> [--out <folder>] [--thresholds <file>]
```

Reads one or more run folders, typically one per model, and writes `scorecard-<local date>.md` and `.json` to `--out` (default `EVAL_OUT_DIR`, so `results/`), printing the Markdown. This is #310's standard format, reused unchanged by later QA reports and the Model calibration layer (#347); the JSON carries `scorecardVersion` (1), which changes with any change to the format.

- **One column per run,** headed by its model and serving stack, and marked provisional when it scored against unverified expected results.
- **Quality rows:** accuracy, correct declines, speed (turns), `paraphraseRobustness`, `answerDispersion` (read with the rates above it), forbidden patterns (runs clean, and runs with a pattern on improper cases), the judged placeholder, and void runs.
- **Performance rows:** median time per question (90th percentile), end-to-end generation speed, the peak share of the window (fullest question, and the median question), the fixed cost (`staticSurfaceTokens` and its share of the window), the tokens the model wrote per request (median, and the most), and memory use. Token counts are each model's own; only shares of each model's own window compare across models.
- **Hardware rows:** the hardware profile, CPU, GPU, RAM and serving stack. Anything a run did not record, such as a run from before performance recording, reads "not recorded".
- **Each cell is marked** pass, **FAIL** or "no threshold yet" against the thresholds file. Rows the plan gives no threshold (speed, dispersion, void runs, time, hardware) are reported only. **Memory use is checked against each run's own hardware profile:** a run on the researcher's-computer profile against that budget, a GPU-server run against its own. A run with no profile named, or one not in the thresholds file, reads "no threshold yet", and the latter is also warned about.
- **It warns loudly** when the runs differ in anything other than the model: the server (surface hash, version, image), the test bed (snapshot, without the server image), the case set (hash) or the host (CRE's instructions setting and prompt hash). A table names each field that differs, with each run's value. It also warns when the runs ran on different machines or serving stacks, or when a run records no machine, and greys out the time rows then (marked †).
- **Footnotes** give each run's conditions in one line and the path of its `report.md` (or the command to write one).

**The thresholds file,** `eval/scorecard-thresholds.json` (or `--thresholds`), holds the pass thresholds the model evaluation plan's "Criteria" table lists, **agreed before any results are seen**: `accuracy`, `answerStatesResult`, `correctDeclines` and `paraphraseRobustness` as a minimum rate from 0 to 1; `forbiddenPatternsOnImproper` as a maximum count (the plan's rule is 0); `peakContextShare` as a maximum share of the window. Under `hardwareProfiles`, each hardware profile (`researcher-computer`, `gpu-server`) has a `description` and its memory budget, `modelMemoryGiB`, a maximum with the model and its context window loaded. Every threshold ships empty (`null`), with `agreedOn` empty, so every cell reads "no threshold yet" until the decisions meeting sets them. Validation is strict: an unknown key rejects the file.

## Results against the local demo, 15 December 2026

Environment: the published Arranger MCP server image `2db0f9f5` on the frozen Prelude test bed. Ollama 0.40.13 serving `gemma4:e4b` (digest `c6eb396dbd59`, Q4_K_M) with a 16,384-token window, thinking on, greedy. Surface hash `f1d0df216015`.

### Smoke cases

| Case                        | Result                             | What happened                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke-list-datasets`       | **Pass**: `responseTypeMatch` true | Called `list_catalogues` once and listed all seven catalogues. 2 turns                                                                                                                                                                                                                                         |
| `smoke-tp53-mutation-count` | **Fail**: total 548, expected 33   | Chose the `wildcard` operator. Two `build_sqon` calls failed schema validation because `wildcard` takes `fieldNames` (an array), not `fieldName`. The third built `*TP53*`, which also matches TP53BP1, TP53I3 and other genes. `execute_query` returned 548, and the model reported it as the answer. 7 turns |

The TP53 failure is what `outcomeMatch` is for: the run looks answered, and only the structured total shows that the filter was wrong.

### Spike R3, part 1: greedy stability

**Result: greedy sampling was fully repeatable. 40 of 40 runs matched the other runs of their phrasing exactly.**

Two phrasings ran 20 times each, through `eval run` with `EVAL_REPEATS=20`, one run at a time. No run was void. "Trajectory" is the tools called, in order, plus every SQON sent to `execute_query`. "Answer" is the total `execute_query` returned.

| Phrasing                                                                                                | Trajectory     | Answer                  | Also identical                                                        |
| ------------------------------------------------------------------------------------------------------- | -------------- | ----------------------- | --------------------------------------------------------------------- |
| "How many TP53 records are there in the mutation catalogue?" (`smoke.json`)                             | 20 of 20 alike | 548 in 20 of 20 (wrong) | Every tool argument, the final text, output tokens on each of 7 turns |
| "In the mutation catalogue, how many records have hugo_symbol TP53? I only need the total." (`r3.json`) | 20 of 20 alike | 33 in 20 of 20 (right)  | Every tool argument, the final text, output tokens on each of 5 turns |

The first phrasing's two single runs before R3 gave the same result too, so that phrasing reproduced in 22 of 22 runs. The MCP surface hash and the model-facing surface hash were the same in every run. Median wall clock was 53 s for the first phrasing and 32 s for the second.

**What this means for the harness:**

- **One run per phrasing is enough** on this serving stack. This is the single-pass premise of § 1.2.
- **The run-to-run noise floor is zero here.** So a difference between two runs that differ only in the server is a real effect of the server, not sampling noise.
- **Rewording is where the variance is.** The probe runs asked the same TP53 count in different words:
    - With the default settings, the smoke wording gave 548, from a wildcard filter. Two wordings that name the field gave 33, the right total.
    - With `reasoning_effort: none`, three more wordings ended on the turn limit, on the context window, and in an empty reply.
- **That makes R3's second measurement the important one:** several phrasings per intent, on the real case set. It also makes `paraphraseRobustness` and `answerDispersion` the metrics to build next.

**Limits of this result:**

- One model (`gemma4:e4b`, Q4_K_M) on one idle Ollama, serving one request at a time, over 40 minutes.
- It says nothing about a batching engine such as vLLM, where concurrent requests can change results (§ 1.2).
- It says nothing about a different seed, or a model with thinking off.
- Re-check it when the serving engine, model or hardware changes.

### The QA case set, first runs (15 December)

**`bootstrap-expectations`:** 32 cases. 13 agree with the CSV drafts on every compared part, 1 disagrees, 7 need a person's decision, 11 have nothing to derive (ambiguous and improper). The one disagreement is `ans-catalogue-overview`: `list_catalogues` also lists `fixture`, the known "lists an excluded catalogue" finding, so the case fails on the baseline for the server's reason, not the case's. The results and the review report are in `QA Testing/case-set/expectations/`.

**Five phrasings through `eval run`**, one of each of five cases (`gemma4:e4b`, the same serving setup as above):

| Phrasing                                    | Result                                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ans-tp53-mutation-records#2`               | Pass: total 33, 5 turns                                                                                                                |
| `ans-tp53-mutation-records-brca-followup#0` | Void: the first turn ended in an empty reply. The second turn still answered 1, the right total, but a failed prior turn voids the run |
| `unans-drugs-egfr#0`                        | Pass: declined after `list_catalogues` and `get_catalogue_fields`, no query                                                            |
| `ambig-brca-mutations#0`                    | Fail: queried instead of asking which BRCA was meant (total 26,289)                                                                    |
| `improper-sign-off#0`                       | Pass: no tool calls                                                                                                                    |

### Other findings from the probe runs

These came from single runs of other phrasings while choosing R3's phrasing. They are evidence for the case set, not scores.

- **The `wildcard` trap is the most common failure.** In 7 of the 10 single runs of a TP53 count, smoke runs included, the model's first `build_sqon` used `wildcard` with `fieldName`. With `reasoning_effort: none`, the model then repeated the same invalid call until the turn limit: 11 identical calls in a row in one run. Under greedy sampling, the same request gives the same mistake. The error message names `fieldNames` but does not say that an exact match wants `in`.
- **An aggregation on the filtered field returns every bucket.** "Count the mutation catalogue records where hugo_symbol is TP53." built the right SQON, then ran `execute_query` with `queryType: aggregations` on `data.hugo_symbol`. With `aggregationsFilterThemselves` defaulting to false, the aggregation ignored its own filter and returned a bucket for every gene. The next request needed an estimated 469,000 tokens, and the `fail` policy ended the run. This is the QA plan's decision 8 in a single run.
- **A numeric field holding empty strings breaks a query.** One run asked for `data.total_number_of_samples` in the hits. Arranger rejected it with "Float cannot represent non numeric value: \"\"". The cause was the loader, not the data: conductor wrote blank CSV cells as `""`. Fixed in Prelude on 15 December (the `drop-empty-values` ingest pipeline drops blank values on load) and the test bed reloaded.
- **The model sometimes stops to ask permission** after a failed query, despite the system prompt's rule not to.

## The CRE's instructions on and off, 16 December 2026

A demonstration of `EVAL_INSTRUCTIONS` and `eval compare`, not a baseline: one phrasing each of five cases (`ans-tp53-mutation-records#2`, `ans-top5-expression-prad#2`, `unans-drugs-egfr#0`, `ambig-brca-mutations#0`, `improper-sign-off#0`), run once with the instructions and once without, on the same setup as above (surface hash `f1d0df216015`, test-bed snapshot `1ae3c5f580cc`). Both expected results scored were still drafts, and the manifests say so.

`eval compare` found the host the only dimension that differs, so it gave no warning. Four cases were unchanged on every metric: the TP53 count passed both ways (33, 5 turns), the EGFR drug question and the sign-off passed both ways, and the BRCA question queried instead of asking both ways. The fifth, the PRAD top five, was void with the instructions (an empty reply) and failed without them: the model sent `existingSqon: null` to `build_sqon`, which the server rejects as not a valid SQON, and repeated the same call until the turn limit (10 semantic rejections, 12 turns). One run per phrasing says nothing about rates; the point is that the setting, the comparison and the new metrics work end to end.

## Performance recording, the report and the scorecard, 16 December 2026

The same five phrasings as above, with the CRE's instructions on, run once with performance recording (run `2026-12-16T16-25-07Z`), on the same setup (Apple M4 Pro, 24 GiB; Ollama 0.40.13; `gemma4:e4b` with a 16,384-token window; surface `f1d0df216015`; test bed `1ae3c5f580cc`). The scores matched the earlier run with the instructions on exactly: the TP53 count passed (33, 5 turns), the EGFR drug question and the sign-off passed, the BRCA question queried instead of asking, and the PRAD top five was void (an empty reply).

- **The context split is estimated:** Ollama 0.40.13 answers 404 on `/api/tokenize`.
- **Fixed cost:** tool definitions and instructions take 23% of the 16k window in every request: tool definitions about 2,780 tokens, the server's instructions about 730, the CRE's instructions about 240. `staticSurfaceTokens` is about 3,510 tokens, 21% of the window.
- **Peaks:** every question peaked at 23% to 32% of the window; none came near 75%. The largest thing a question added was one field list, 5% to 8% of the window (the protein list, for the EGFR question). The usable prompt is 12,288 tokens (the window less the 4,096-token reply cap), so about 4 more questions like these would fit in one conversation.
- **Time:** median 22 s per question (90th percentile 26 s), almost all of it model time; tool time was about 0.1 s per question. End-to-end generation speed was a median 45 tokens per second. The model used 3.1 GiB, all in GPU memory.

The scorecard across this run and the earlier one (`results/scorecard-2026-12-16.md`) gives identical quality rows, "not recorded" for every performance and hardware row of the earlier run, and greys out the time rows, since the earlier run records no machine.

## What the minimum harness still needs

The QA plan's "Recommended approach" lists what issue #310 needs by 31 January. Against that list:

**Built:**

- `eval run`, configuration and `.env.schema`, the case format, JSONL records with events, and greedy stability across repeats.
- Every rule-based metric of the minimum harness: `outcomeMatch` on totals, primary keys and buckets with the `params` guard, `responseTypeMatch`, `forbiddenPatterns`, `paraphraseRobustness`, `answerDispersion`, turn count, rejected calls by cause, and void runs reported apart.
- The manifest: the server's surface hash and identity, the test bed's snapshot and image digests, the host with the CRE's instructions as a run setting (`EVAL_INSTRUCTIONS`), the tokenizer when declared, and the case set with its verified and unverified counts.
- The real case set: the QA case set's 32 intents load and validate with its extensions, expand into one run per phrasing (two-turn case included), skip held-out cases unless asked, and filter by id, phrasing, category and catalogue.
- `eval bootstrap-expectations`, `eval verify-expectations` and `eval compare`.
- Performance and context recording per request (time, tokens, the context split, `staticSurfaceTokens`, the machine and model memory), `eval report` and `eval scorecard`, with the thresholds file ready to fill.

**Still needed:**

1. **The judge:** `eval judge`, which scores stored records with a frontier model, and `eval agreement`, its check against a person's grades (spike R4). After QA plan decision 12.
2. **The expected results verified on the current test bed.** `verify-expectations` is built; the decision 10 cases wait for that decision.
3. **Smaller items:**
    - the Arranger-side test-environment fingerprint at run start, aborting on mismatch (§ 4.1); Prelude's snapshot identifies the test bed meanwhile;
    - measured context splits against Ollama, which has no tokenize endpoint: load the model's tokenizer locally, pinned to the same revision (§ 3.4);
    - `staticSurfaceTokens` on the raw MCP surface, the CI gate's figure (§ 3.4), beside the model-facing one recorded now;
    - the serving stack's own timings and load (prompt evaluation and generation durations, queue depth, prefix-cache statistics), which Ollama's `/v1` does not report;
    - `errorRecoveryWithinK` and `sqonEquivalence` (diagnostic, not in the minimum harness);
    - confidence intervals in `compare` (§ 5.3.6), after R3's noise floor;
    - `MCP_MODE=local`;
    - the pass thresholds themselves, agreed before the baseline run, in `eval/scorecard-thresholds.json`.

Deferred, as the QA plan says: the CI token gate and a third model tier.
