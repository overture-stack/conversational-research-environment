// The only code in this app that reads `process.env`. Everything else takes the parsed configuration as a parameter.
// Every variable is documented in `.env.schema`; the names follow the platform testing plan's § 6.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { CATEGORIES, type CaseSelection } from './eval/cases.js';

/** This app's own directory, so the defaults below work from any working directory. */
const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/**
 * The QA case set in the CRE workspace, beside the `overture-stack/` folder that holds this checkout (the
 * `CRE.code-workspace` layout). Outside that layout, set EVAL_CASES_PATH.
 */
export const DEFAULT_CASES_PATH = `${APP_DIR}eval/case-set/cases.jsonl`;
export const SMOKE_CASES_PATH = `${APP_DIR}eval/cases/smoke.json`;
/** Prelude's saved test-bed snapshot, in the sibling `prelude` checkout. */
export const DEFAULT_TESTBED_SNAPSHOT_PATH = resolve(APP_DIR, '../../../prelude/setup/testbed/snapshot.txt');
export const DEFAULT_SYSTEM_PROMPT_PATH = `${APP_DIR}eval/system-prompt.md`;
export const DEFAULT_OUT_DIR = `${APP_DIR}results`;
/** `eval scorecard`'s pass thresholds, agreed before any results. */
export const DEFAULT_THRESHOLDS_PATH = `${APP_DIR}eval/scorecard-thresholds.json`;

const onOff = z.enum(['on', 'off']);

const optional = <T extends z.ZodType>(schema: T) => schema.optional();
const positiveInt = z.coerce.number().int().positive();
const commaList = z.string().transform((value) =>
	value
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean),
);

const envSchema = z.object({
	// MCP server, the system under test. Only remote mode exists so far: the server is reached by URL.
	MCP_MODE: z.enum(['remote']).default('remote'),
	MCP_SERVER_URL: z.url().default('http://localhost:3100/mcp'),
	MCP_BEARER_TOKEN: optional(z.string()),
	MCP_REQUEST_TIMEOUT_MS: optional(positiveInt),

	// Model server.
	LLM_BASE_URL: z.url().default('http://localhost:11434/v1'),
	LLM_API_KEY: optional(z.string()),
	LLM_MODEL: z.string().min(1).default('gemma4:e4b'),
	LLM_MODEL_REVISION: optional(z.string()),
	LLM_TEMPERATURE: z.coerce.number().min(0).default(0),
	LLM_TOP_P: z.coerce.number().gt(0).max(1).default(1),
	LLM_TOP_K: optional(positiveInt),
	LLM_SEED: z.coerce.number().int().default(42),
	LLM_MAX_TOKENS: positiveInt.default(4_096),
	LLM_CONTEXT_LENGTH: positiveInt.default(16_384),
	// Not in § 6. `reasoning_effort` sent with every request, such as `none` or `low`; empty (the default) sends none,
	// leaving the model's thinking on. Through host-core, `gemma4:e4b` with `none` ended 3 of 8 probe runs with an
	// empty reply, and with thinking on 0 of 7 (see the README), the reverse of what fast-agent's chat showed.
	LLM_REASONING_EFFORT: z.string().default(''),
	LLM_REQUEST_TIMEOUT_MS: positiveInt.default(300_000),
	LLM_SERVING_ENGINE: z.string().min(1).default('ollama'),
	LLM_SERVING_VERSION: optional(z.string()),
	LLM_TOOL_TEMPLATE: optional(z.string()),
	// The pinned tokenizer (§ 2), recorded separately from the model. Unset: the manifest says "not recorded".
	LLM_TOKENIZER: optional(z.string().min(1)),
	LLM_TOKENIZER_REVISION: optional(z.string().min(1)),
	LLM_STRUCTURED_TOOL_ARGS: onOff.default('off'),
	LLM_BATCH_INVARIANT: onOff.default('off'),

	// Run.
	EVAL_CASES_PATH: z.string().min(1).default(DEFAULT_CASES_PATH),
	EVAL_SYSTEM_PROMPT_PATH: z.string().min(1).default(DEFAULT_SYSTEM_PROMPT_PATH),
	// The CRE's instructions as a run setting (QA plan decision 3). `on` sends the system prompt file; `off` sends only
	// what the MCP server itself provides, its instructions included, as any MCP client sees it.
	EVAL_INSTRUCTIONS: onOff.default('on'),
	// The host's version label in the manifest. Default: host-core's version and the hash of its built entry point.
	EVAL_HOST_LABEL: optional(z.string().min(1)),
	// The hardware profile the run stands for, as named under `hardwareProfiles` in the scorecard thresholds file (such
	// as `researcher-computer`). Recorded in the manifest; the scorecard checks the model's memory against its budget.
	EVAL_HARDWARE_PROFILE: optional(z.string().min(1)),
	EVAL_OUT_DIR: z.string().min(1).default(DEFAULT_OUT_DIR),
	EVAL_REPEATS: positiveInt.default(1),
	// Pinned: the plan fixes concurrency at 1, and the runner has no other mode.
	EVAL_CONCURRENCY: z.coerce.number().pipe(z.literal(1)).default(1),
	// Comma-separated case ids; `id#n` keeps only phrasing n (from 0).
	EVAL_CASE_FILTER: optional(commaList),
	EVAL_CATEGORY_FILTER: optional(commaList.pipe(z.array(z.enum(CATEGORIES)))),
	EVAL_CATALOGUE_FILTER: optional(commaList),
	// Held-out cases are never used for tuning, so a run leaves them out unless this is on.
	EVAL_INCLUDE_HELD_OUT: onOff.default('off'),
	EVAL_MAX_TOOL_CALLS: positiveInt.default(30),
	EVAL_MAX_TURNS: positiveInt.default(20),
	EVAL_MAX_WALLCLOCK_MS: positiveInt.default(600_000),
	EVAL_TRANSCRIPTS: onOff.default('on'),

	// `bootstrap-expectations`. The output folder defaults to `expectations/` beside the case set.
	EVAL_EXPECTATIONS_DIR: optional(z.string().min(1)),
	// Prelude's test-bed snapshot, hashed into the manifest of every run and every bootstrap line.
	EVAL_TESTBED_SNAPSHOT_PATH: z.string().min(1).default(DEFAULT_TESTBED_SNAPSHOT_PATH),
});

export type EvalConfig = z.infer<typeof envSchema>;

/** Variables whose values never reach the manifest or the console. */
const SECRETS = ['MCP_BEARER_TOKEN', 'LLM_API_KEY'] as const satisfies (keyof EvalConfig)[];

/**
 * Reads and validates the environment.
 *
 * @param env - The environment, `process.env` unless given.
 * @throws An `Error` listing every invalid variable.
 */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): EvalConfig => {
	// An empty variable is unset, as in `.env.schema`, so it takes its default.
	const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
	const parsed = envSchema.safeParse(set);
	if (!parsed.success) {
		const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
		throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
	}
	return parsed.data;
};

/** The configuration as the manifest records it: straight from the parsed object, with secrets marked as set. */
export const redactedConfig = (config: EvalConfig): Record<string, unknown> => {
	const copy: Record<string, unknown> = { ...config };
	for (const key of SECRETS) {
		if (copy[key] !== undefined) {
			copy[key] = '(set)';
		}
	}
	return copy;
};

/** Whether sampling is greedy, the only configuration the plan supports (§ 1.2). */
export const isGreedy = (config: EvalConfig): boolean => config.LLM_TEMPERATURE === 0 && config.LLM_TOP_P === 1;

/** The case filters as a selection; `bootstrap-expectations` passes `includeHeldOut` itself. */
export const caseSelection = (
	config: EvalConfig,
	includeHeldOut = config.EVAL_INCLUDE_HELD_OUT === 'on',
): CaseSelection => ({
	...(config.EVAL_CASE_FILTER && { ids: config.EVAL_CASE_FILTER }),
	...(config.EVAL_CATEGORY_FILTER && { categories: config.EVAL_CATEGORY_FILTER }),
	...(config.EVAL_CATALOGUE_FILTER && { catalogues: config.EVAL_CATALOGUE_FILTER }),
	includeHeldOut,
});
