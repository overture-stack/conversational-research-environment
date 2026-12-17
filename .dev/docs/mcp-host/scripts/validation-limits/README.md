# Measuring the output validation worker's limits

The scripts behind `mcp-client`'s defaults for `outputValidationMaxHeapMb` and `outputValidationTimeoutMs`, recorded in [`mcp-client`'s architecture](../../../../../modules/mcp-client/docs/architecture.md). They run under Electron, which counts a result sent to a worker against the worker's heap where Node doesn't. Rerun them at each Electron or SDK upgrade.

| Script        | What it does                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `measure.cjs` | For each result shape at two sizes, finds the smallest heap that validates it, compares that with `mcp-client`'s estimate, and times a check from a cold start. Prints one JSON line per measurement |
| `probe.cjs`   | One check in its own Electron process, since running out of heap can abort the whole process                                                                                                         |
| `shapes.cjs`  | Result shapes: Arranger's `execute_query` results in ASCII and CJK, and arrays of empty objects or empty arrays, which any server can send. Also Arranger's output schema                            |

## Running them

From the repository's root, after `npm ci` and `npm run build`:

```sh
node .dev/docs/mcp-host/scripts/validation-limits/measure.cjs
```

Each probe passes `-ApplePersistenceIgnoreState YES`, so on macOS an aborted probe doesn't stall the next launch on an offer to reopen its windows. macOS may still offer to send a crash report, which can be ignored. A full run takes a few minutes.
