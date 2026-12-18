// Measures what `mcp-client`'s output validation worker needs inside Electron's main process: the smallest heap that
// validates each result shape, and how long a check takes from a cold start. Electron counts a result copied into a
// worker against that worker's heap, where Node doesn't, so only a run under Electron sets the defaults. Each line
// gives `estimateOverNeed`, `mcp-client`'s estimate over the heap measured. Under 1, the estimate no longer covers that
// shape, and its results no longer get twice the heap they need.
//
// Each probe runs `probe.cjs` in an Electron process of its own, since a worker that runs out of heap with a large
// result just under its limit can abort the whole process. `-ApplePersistenceIgnoreState YES` keeps macOS from asking,
// on the next launch, whether to reopen the windows of a process that aborted. Prints one JSON line per measurement.
//
// Usage, from the repository's root, after `npm run build`:
//   node .dev/docs/mcp-host/scripts/validation-limits/measure.cjs
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const electron = require('electron');

const { ASCII_ONLY, SHAPES } = require('./shapes.cjs');

// The estimate's coefficients, read from `mcp-client`'s source so this script can't drift from it.
const workerSource = readFileSync(
	path.join(__dirname, '..', '..', '..', '..', '..', 'modules', 'mcp-client', 'src', 'validationWorker.ts'),
	'utf8',
);
/** One of the estimate's coefficients, by the name of its constant. */
const coefficient = (name) => {
	const match = workerSource.match(new RegExp(`const ${name} = ([\\d.]+);`));
	if (!match) {
		throw new Error(`${name} not found in validationWorker.ts`);
	}
	return Number(match[1]);
};
const [base, perMillionCharacters, perMillionContainers, perMillionIndexKeys] = [
	'BASE_HEAP_MB',
	'HEAP_MB_PER_MILLION_CHARACTERS',
	'HEAP_MB_PER_MILLION_CONTAINERS',
	'HEAP_MB_PER_MILLION_INDEX_KEYS',
].map(coefficient);
/** `mcp-client`'s estimate of the heap a result needs, in MB, before its margin. */
const estimateMb = (characters, containers, indexKeys) =>
	base +
	(perMillionCharacters * characters) / 1_000_000 +
	(perMillionContainers * containers) / 1_000_000 +
	(perMillionIndexKeys * indexKeys) / 1_000_000;

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

/** Runs one probe, returning `valid`, `out_of_memory`, `aborted` (the whole process), or another failure. */
const probe = (shape, script, characters, heapMb) => {
	const run = spawnSync(
		electron,
		[
			path.join(__dirname, 'probe.cjs'),
			shape,
			script,
			String(characters),
			String(heapMb),
			'-ApplePersistenceIgnoreState',
			'YES',
		],
		{ encoding: 'utf8', env, timeout: 120_000 },
	);
	const line = run.stdout.split('\n').find((text) => text.startsWith('{'));
	if (line) {
		return JSON.parse(line);
	}
	return { outcome: run.stderr.includes('FATAL ERROR') ? 'aborted' : `failed (${run.signal ?? run.status})` };
};

/** The smallest heap, in MB, that validates the result, by binary search, and every heap that aborted the process. */
const smallestHeapMb = (shape, script, characters) => {
	const aborted = [];
	let low = 8;
	let high = 2048;
	while (high - low > 4) {
		const middle = Math.floor((low + high) / 2);
		const { outcome } = probe(shape, script, characters, middle);
		if (outcome === 'aborted') {
			aborted.push(middle);
		}
		if (outcome === 'valid') {
			high = middle;
		} else {
			low = middle;
		}
	}
	return { heapMb: high, aborted };
};

const print = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
print({ electron: spawnSync(electron, ['--version'], { encoding: 'utf8', env }).stdout.trim() });
// Characters of structured content: about half of 64 and 128 MiB responses, since a result carries its content as
// text too. 128 MiB is the largest response a client accepts.
for (const megaCharacters of [32, 64]) {
	for (const shape of Object.keys(SHAPES)) {
		for (const script of ASCII_ONLY.has(shape) ? ['ascii'] : ['ascii', 'cjk']) {
			const characters = megaCharacters * 1_000_000;
			const { heapMb, aborted } = smallestHeapMb(shape, script, characters);
			const cold = probe(shape, script, characters, heapMb * 2);
			print({
				shape,
				script,
				megaCharacters: Number((cold.characters / 1_000_000).toFixed(1)),
				megaContainers: Number((cold.containers / 1_000_000).toFixed(2)),
				megaIndexKeys: Number((cold.indexKeys / 1_000_000).toFixed(2)),
				heapMb,
				heapMbPerMillionCharacters: Number((heapMb / (cold.characters / 1_000_000)).toFixed(2)),
				estimateOverNeed: Number(
					(estimateMb(cold.characters, cold.containers, cold.indexKeys) / heapMb).toFixed(2),
				),
				abortedAtHeapMb: aborted,
				coldCheckMs: cold.ms,
				coldCheck: cold.outcome,
			});
		}
	}
}
