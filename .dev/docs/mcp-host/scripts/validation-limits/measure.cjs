// Measures what `mcp-client`'s output validation worker needs inside Electron's main process: the smallest heap that
// validates each Arranger-shaped result, and how long a check takes from a cold start. Electron counts a result copied
// into a worker against that worker's heap, where Node doesn't, so only a run under Electron sets the defaults.
//
// Each probe runs `probe.cjs` in an Electron process of its own, since a worker that runs out of heap with a large
// result just under its limit can abort the whole process. `-ApplePersistenceIgnoreState YES` keeps macOS from asking,
// on the next launch, whether to reopen the windows of a process that aborted. Prints one JSON line per measurement.
//
// Usage, from the repository's root, after `npm run build`:
//   node .dev/docs/mcp-host/scripts/validation-limits/measure.cjs
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const electron = require('electron');

const { SHAPES } = require('./shapes.cjs');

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
// Characters of structured content: about half of 64, 128 and 256 MiB responses, since a result carries its content
// as text too.
for (const megaCharacters of [32, 64, 128]) {
	for (const shape of Object.keys(SHAPES)) {
		for (const script of ['ascii', 'cjk']) {
			const characters = megaCharacters * 1_000_000;
			const { heapMb, aborted } = smallestHeapMb(shape, script, characters);
			const cold = probe(shape, script, characters, heapMb * 2);
			print({
				shape,
				script,
				megaCharacters: Number((cold.characters / 1_000_000).toFixed(1)),
				heapMb,
				heapMbPerMillionCharacters: Number((heapMb / (cold.characters / 1_000_000)).toFixed(2)),
				abortedAtHeapMb: aborted,
				coldCheckMs: cold.ms,
				coldCheck: cold.outcome,
			});
		}
	}
}
