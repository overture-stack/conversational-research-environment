/**
 * `mcp-cli eval`: `run`, `bootstrap-expectations`, `verify-expectations`, `compare`, `report` and `scorecard`.
 * `chat`, `eval judge` and `eval agreement` are not built yet.
 *
 *   npm run eval -w apps/mcp-cli -- run
 *   npm run eval -w apps/mcp-cli -- bootstrap-expectations [--verify]
 *   npm run eval -w apps/mcp-cli -- verify-expectations <bootstrap file> [case ids] [--agreeing]
 *       [--override <case id>]... [--write]
 *   (`approve-expectations` is the same command's former name, still accepted; its `--reviewer` is ignored.)
 *   npm run eval -w apps/mcp-cli -- compare <run A folder> <run B folder>
 *   npm run eval -w apps/mcp-cli -- report <run folder>
 *   npm run eval -w apps/mcp-cli -- scorecard <run folder>... [--out <folder>] [--thresholds <file>]
 *
 * Configuration comes from the environment only, read in `config.ts`; see `.env.schema`. Arguments here name files
 * and cases, never settings.
 */
import { parseArgs } from 'node:util';

import { DEFAULT_THRESHOLDS_PATH, type EvalConfig, loadConfig } from './config.js';
import { evalVerifyExpectations } from './eval/approve.js';
import { evalBootstrapExpectations } from './eval/bootstrapExpectations.js';
import { evalCompare } from './eval/compare.js';
import { evalReport } from './eval/report.js';
import { evalRun } from './eval/run.js';
import { evalScorecard } from './eval/scorecard.js';

const USAGE = [
	'Usage:',
	'  mcp-cli eval run',
	'  mcp-cli eval bootstrap-expectations [--verify]',
	'  mcp-cli eval verify-expectations <bootstrap file> [case ids...] [--agreeing]',
	'      [--override <case id>]... [--write]',
	'  mcp-cli eval compare <run A folder> <run B folder>',
	'  mcp-cli eval report <run folder>',
	'  mcp-cli eval scorecard <run folder>... [--out <folder>] [--thresholds <file>]',
].join('\n');

const PLANNED = ['judge', 'agreement'];

const verify = async (config: EvalConfig, args: string[]) => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			agreeing: { type: 'boolean', default: false },
			override: { type: 'string', multiple: true, default: [] },
			// Accepted from callers of the command's former name, approve-expectations; nothing records a reviewer now.
			reviewer: { type: 'string', default: '' },
			write: { type: 'boolean', default: false },
		},
	});
	const [bootstrapPath, ...ids] = positionals;
	if (!bootstrapPath) {
		throw new Error(`Name the bootstrap results file.\n${USAGE}`);
	}
	await evalVerifyExpectations(config, {
		bootstrapPath,
		ids,
		agreeing: values.agreeing,
		overrides: values.override,
		write: values.write,
	});
};

/** `--verify` then verifies, from the file just written, every case where Arranger and the CSV cross-check agree. */
const bootstrap = async (config: EvalConfig, args: string[]) => {
	const { values } = parseArgs({ args, options: { verify: { type: 'boolean', default: false } } });
	const { results } = await evalBootstrapExpectations(config);
	if (values.verify) {
		console.log('');
		await evalVerifyExpectations(config, {
			bootstrapPath: results,
			ids: [],
			agreeing: true,
			overrides: [],
			write: true,
		});
	}
};

const compare = async (_config: EvalConfig, args: string[]) => {
	const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
	const [dirA, dirB] = positionals;
	if (!dirA || !dirB || positionals.length !== 2) {
		throw new Error(`Name two result folders.\n${USAGE}`);
	}
	await evalCompare(dirA, dirB);
};

const report = async (_config: EvalConfig, args: string[]) => {
	const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
	const [dir] = positionals;
	if (!dir || positionals.length !== 1) {
		throw new Error(`Name one result folder.\n${USAGE}`);
	}
	await evalReport(dir);
};

const scorecard = async (config: EvalConfig, args: string[]) => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			out: { type: 'string', default: config.EVAL_OUT_DIR },
			thresholds: { type: 'string', default: DEFAULT_THRESHOLDS_PATH },
		},
	});
	if (positionals.length === 0) {
		throw new Error(`Name at least one result folder.\n${USAGE}`);
	}
	await evalScorecard(positionals, { outDir: values.out, thresholdsPath: values.thresholds });
};

const COMMANDS: Record<string, (config: EvalConfig, args: string[]) => Promise<unknown>> = {
	'approve-expectations': verify,
	'bootstrap-expectations': bootstrap,
	compare,
	report,
	run: (config) => evalRun(config),
	scorecard,
	'verify-expectations': verify,
};

const [command, subcommand = '', ...rest] = process.argv.slice(2);
const run = command === 'eval' && Object.hasOwn(COMMANDS, subcommand) ? COMMANDS[subcommand] : undefined;

if (!run) {
	const planned = PLANNED.includes(subcommand) ? `\n\`eval ${subcommand}\` is planned but not built yet.` : '';
	console.error(`${USAGE}${planned}`);
	process.exit(2);
}

try {
	await run(loadConfig(), rest);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
