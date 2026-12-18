// Reading a run's folder (`manifest.json`, `records.jsonl`, `summary.json`) for `eval report` and `eval scorecard`,
// and the helpers both use to write shareable Markdown: no absolute paths, numbers as a person reads them.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type EvalRecord } from './record.js';

/** The repository root, which shareable paths are relative to. */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

export type RunFolder = {
	/** Absolute; never written into a report as it is. */
	dir: string;
	evalRunId: string;
	manifest: Record<string, unknown>;
	summary: Record<string, unknown>;
	records: EvalRecord[];
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A nested value of loosely typed JSON, such as a manifest of any version. */
export const at = (value: unknown, ...path: string[]): unknown =>
	path.reduce<unknown>((inner, key) => (isRecord(inner) ? inner[key] : undefined), value);

/**
 * A path as a report may show it: relative to `from` (the repository root by default). A relative path is kept.
 * Nothing absolute, so a report can be shared.
 */
export const shareablePath = (path: string, from = REPO_ROOT): string => {
	if (!isAbsolute(path)) {
		return path;
	}
	const rel = relative(from, path);
	return rel === '' ? '.' : rel.split(sep).join('/');
};

const readJson = async (path: string): Promise<Record<string, unknown>> => {
	const text = await readFile(path, 'utf8').catch((error: unknown) => {
		throw new Error(`Cannot read ${shareablePath(path)}: ${(error as Error).message}`);
	});
	return JSON.parse(text) as Record<string, unknown>;
};

/** Reads a run folder. Records keep their file order, so a record's line is its index plus 1. */
export const loadRunFolder = async (dir: string): Promise<RunFolder> => {
	const resolved = resolve(dir);
	const [manifest, summary, recordsText] = await Promise.all([
		readJson(`${resolved}/manifest.json`),
		readJson(`${resolved}/summary.json`),
		readFile(`${resolved}/records.jsonl`, 'utf8').catch((error: unknown) => {
			throw new Error(`Cannot read ${shareablePath(`${resolved}/records.jsonl`)}: ${(error as Error).message}`);
		}),
	]);
	const records = recordsText
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line) => JSON.parse(line) as EvalRecord);
	return {
		dir: resolved,
		evalRunId: typeof manifest.evalRunId === 'string' ? manifest.evalRunId : basename(resolved),
		manifest,
		summary,
		records,
	};
};

/** Replaces any absolute path left in a text with a shareable one: the repository root and the home folder. */
export const scrubPaths = (text: string): string =>
	text.replaceAll(`${REPO_ROOT}/`, '').replaceAll(REPO_ROOT, '.').replaceAll(homedir(), '~');

export const percent = (fraction: number | null | undefined, digits = 0): string =>
	fraction === null || fraction === undefined ? '-' : `${(fraction * 100).toFixed(digits)}%`;

export const integer = (value: number | null | undefined): string =>
	value === null || value === undefined ? '-' : Math.round(value).toLocaleString('en-CA');

export const seconds = (ms: number | null | undefined): string => {
	if (ms === null || ms === undefined) {
		return '-';
	}
	return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
};

/** A window size as people say it: 16k for 16,384. */
export const windowLabel = (tokens: number): string =>
	tokens % 1024 === 0 ? `${tokens / 1024}k` : `${Math.round(tokens / 1000)}k`;

export const bytes = (value: unknown): string =>
	typeof value === 'number' ? `${(value / 1024 ** 3).toFixed(1)} GiB` : 'not recorded';

/** A table cell: no pipes or line breaks. */
export const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export const short = (hash: unknown, length = 12): string =>
	typeof hash === 'string' && hash !== '' ? hash.replace(/^sha256:/, '').slice(0, length) : 'not recorded';

/**
 * A run's expected results by state: verified, unverified, or none (scored by category). Manifests before version 4
 * named the first two `approved` and `draft`.
 */
export const expectationCounts = (manifest: Record<string, unknown>) => {
	const counts = at(manifest, 'caseSet', 'expectations');
	const number = (key: string, old: string) => {
		const value = at(counts, key) ?? at(counts, old);
		return typeof value === 'number' ? value : null;
	};
	return {
		recorded: isRecord(counts),
		verified: number('verified', 'approved'),
		unverified: number('unverified', 'draft'),
		none: number('noExpectedResult', 'noExpectedResult'),
	};
};
