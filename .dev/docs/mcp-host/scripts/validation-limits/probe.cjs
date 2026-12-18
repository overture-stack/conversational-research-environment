// One probe, run inside Electron's main process: checks one Arranger-shaped result in `mcp-client`'s validation
// worker, started as the module starts it, with a given heap. Each probe runs in a process of its own, since under
// Electron a worker that runs out of heap with a large result just under its limit can abort the whole process.
// Prints one JSON line. Run by `measure.cjs`, not directly.
const { app } = require('electron');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const { containersIn, resultOf, SCHEMA } = require('./shapes.cjs');

const root = path.join(__dirname, '..', '..', '..', '..', '..');
const source = readFileSync(
	path.join(root, 'modules', 'mcp-client', 'generated', 'outputValidationWorker.cjs'),
	'utf8',
);
const [shape, script, characters, heapMb] = process.argv.slice(process.argv.indexOf(__filename) + 1);

app.whenReady().then(() => {
	const json = JSON.stringify(resultOf(shape, script, Number(characters)));
	const started = performance.now();
	const worker = new Worker(source, {
		eval: true,
		execArgv: [],
		resourceLimits: { maxOldGenerationSizeMb: Number(heapMb) },
	});
	const report = (outcome) => {
		process.stdout.write(
			`${JSON.stringify({ outcome, characters: json.length, containers: containersIn(json), ms: Math.round(performance.now() - started) })}\n`,
		);
		process.exit(0);
	};
	worker.once('message', (reply) => report(reply.message === undefined ? 'valid' : 'invalid'));
	worker.once('error', (error) => report(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'out_of_memory' : 'error'));
	worker.postMessage({ type: 'register', clientKey: 'measure', schemas: [['execute_query', SCHEMA]] });
	worker.postMessage({ type: 'check', id: 1, clientKey: 'measure', tool: 'execute_query', json });
});
