// The machine and serving stack a run used (platform testing plan § 3.4: time is only comparable on the same ones),
// and the serving stack's tokenize endpoint, when it has one. Anything that cannot be read is written as
// "not recorded", never guessed.
import { execFile } from 'node:child_process';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { promisify } from 'node:util';

import { type EvalConfig } from '../config.js';

import { type TokenizerProbe } from './performance.js';

export const NOT_RECORDED = 'not recorded';

const run = promisify(execFile);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The serving stack's root, under its OpenAI-compatible `/v1`. */
const servingRoot = (config: EvalConfig) => config.LLM_BASE_URL.replace(/\/v1\/?$/, '');

/** Whether the model server runs on this machine, so this machine's hardware is the hardware that served the model. */
export const isLocalServer = (baseUrl: string): boolean => {
	const host = new URL(baseUrl).hostname;
	return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
};

/** The GPU, from the platform's own tool: `system_profiler` on macOS, `nvidia-smi` elsewhere. */
const readGpu = async (): Promise<string> => {
	try {
		if (platform() === 'darwin') {
			const { stdout } = await run('system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 10_000 });
			const parsed: unknown = JSON.parse(stdout);
			const displays =
				isRecord(parsed) && Array.isArray(parsed.SPDisplaysDataType) ? parsed.SPDisplaysDataType : [];
			const names = displays.filter(isRecord).map((gpu) => {
				const cores = typeof gpu.sppci_cores === 'string' ? `, ${gpu.sppci_cores} cores` : '';
				return `${String(gpu.sppci_model ?? 'unknown')}${cores}`;
			});
			return names.length > 0 ? names.join('; ') : NOT_RECORDED;
		}
		const { stdout } = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], {
			timeout: 10_000,
		});
		const lines = stdout
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);
		return lines.length > 0 ? lines.join('; ') : NOT_RECORDED;
	} catch {
		return NOT_RECORDED;
	}
};

export type ModelMemory = { sizeBytes: number; vramBytes: number | null; contextLength: number | null; source: string };

/** The model's memory use as Ollama reports it in `/api/ps`, while the model is loaded. */
export const readModelMemory = async (config: EvalConfig): Promise<ModelMemory | typeof NOT_RECORDED> => {
	if (config.LLM_SERVING_ENGINE !== 'ollama') {
		return NOT_RECORDED;
	}
	try {
		const response = await fetch(`${servingRoot(config)}/api/ps`, { signal: AbortSignal.timeout(5_000) });
		const body: unknown = await response.json();
		const models = isRecord(body) && Array.isArray(body.models) ? body.models.filter(isRecord) : [];
		const model = models.find((entry) => entry.name === config.LLM_MODEL || entry.model === config.LLM_MODEL);
		if (!model || typeof model.size !== 'number') {
			return NOT_RECORDED;
		}
		return {
			sizeBytes: model.size,
			vramBytes: typeof model.size_vram === 'number' ? model.size_vram : null,
			contextLength: typeof model.context_length === 'number' ? model.context_length : null,
			source: "Ollama's /api/ps at the end of the run",
		};
	} catch {
		return NOT_RECORDED;
	}
};

export type MachineIdentity = {
	/** Whether the model server is this machine; when not, its hardware is not recorded. */
	modelServerIsLocal: boolean;
	cpu: string;
	cpuCores: number | typeof NOT_RECORDED;
	gpu: string;
	ramBytes: number | typeof NOT_RECORDED;
	os: string;
	servingStack: { engine: string; version: string };
	modelMemory: ModelMemory | typeof NOT_RECORDED;
};

/**
 * The machine that served the model, as far as it can be read. The harness only sees its own machine, so a remote
 * model server's hardware is "not recorded".
 */
export const readMachine = async (config: EvalConfig, servingVersion: string | null): Promise<MachineIdentity> => {
	const local = isLocalServer(config.LLM_BASE_URL);
	const remote = `${NOT_RECORDED} (the model server is not this machine)`;
	const [gpu, modelMemory] = await Promise.all([local ? readGpu() : remote, readModelMemory(config)]);
	const cpuList = cpus();
	return {
		modelServerIsLocal: local,
		cpu: local ? (cpuList[0]?.model.trim() ?? NOT_RECORDED) : remote,
		cpuCores: local && cpuList.length > 0 ? cpuList.length : NOT_RECORDED,
		gpu,
		ramBytes: local ? totalmem() : NOT_RECORDED,
		os: local ? `${platform()} ${release()} ${arch()}` : remote,
		servingStack: { engine: config.LLM_SERVING_ENGINE, version: servingVersion ?? NOT_RECORDED },
		modelMemory,
	};
};

/**
 * Finds the serving stack's tokenize endpoint (§ 3.4): Ollama's `/api/tokenize`, or vLLM's `/tokenize`. One probe
 * request decides; without an endpoint, every split is estimated.
 */
export const probeTokenizer = async (config: EvalConfig): Promise<TokenizerProbe> => {
	const root = servingRoot(config);
	const candidates =
		config.LLM_SERVING_ENGINE === 'ollama'
			? [{ path: '/api/tokenize', body: (text: string) => ({ model: config.LLM_MODEL, content: text }) }]
			: [{ path: '/tokenize', body: (text: string) => ({ model: config.LLM_MODEL, prompt: text }) }];
	const tried: string[] = [];
	for (const { path, body } of candidates) {
		const endpoint = `${root}${path}`;
		const count = async (text: string): Promise<number> => {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					...(config.LLM_API_KEY && { authorization: `Bearer ${config.LLM_API_KEY}` }),
				},
				body: JSON.stringify(body(text)),
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok) {
				throw new Error(`${path} answered ${response.status}`);
			}
			const parsed: unknown = await response.json();
			if (isRecord(parsed) && typeof parsed.count === 'number') {
				return parsed.count;
			}
			if (isRecord(parsed) && Array.isArray(parsed.tokens)) {
				return parsed.tokens.length;
			}
			throw new Error(`${path} gave no token count`);
		};
		try {
			await count('probe');
			return { counter: { endpoint: path, count }, endpoint: path, note: `measured with ${path}` };
		} catch (error) {
			tried.push(error instanceof Error ? error.message : String(error));
		}
	}
	return {
		endpoint: null,
		note:
			`estimated: no tokenize endpoint (${tried.join('; ') || 'none to try'}), so each part's share of its ` +
			'characters is scaled to the measured prompt total',
	};
};
