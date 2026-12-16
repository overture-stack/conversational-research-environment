// The test bed's identity, from Prelude's saved snapshot (`setup/testbed/snapshot.txt`, written by
// `make testbed-snapshot`): its SHA-256, and the image digests it lists. Shared by the run manifest and
// `bootstrap-expectations`, so both name the test bed alike.
import { readFile } from 'node:fs/promises';

import { sha256 } from './hash.js';

export type TestbedIdentity = {
	/** As given, or relative to wherever the caller records it. */
	snapshotPath: string;
	/** `null` when the file is missing. */
	snapshotSha256: string | null;
	/** Each `image/<name> = <reference>` line of the snapshot, such as the MCP server's pinned digest. */
	images: Record<string, string>;
};

/** The `image/<name> = <reference>` lines of a snapshot. */
export const snapshotImages = (text: string): Record<string, string> =>
	Object.fromEntries(
		text.split('\n').flatMap((line) => {
			const match = /^image\/(\S+)\s*=\s*(\S+)\s*$/.exec(line);
			return match ? [[match[1] as string, match[2] as string]] : [];
		}),
	);

/**
 * Reads the snapshot's identity.
 *
 * @param path - The snapshot file.
 * @param recordedPath - The path to record, such as one relative to the output file; `path` unless given.
 */
export const readTestbedIdentity = async (path: string, recordedPath = path): Promise<TestbedIdentity> => {
	const text = await readFile(path, 'utf8').catch(() => undefined);
	return {
		snapshotPath: recordedPath,
		snapshotSha256: text === undefined ? null : sha256(text),
		images: text === undefined ? {} : snapshotImages(text),
	};
};
