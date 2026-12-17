// The test bed's identity, from Prelude's saved snapshot (`setup/testbed/snapshot.txt`, written by
// `make testbed-snapshot`): its SHA-256, and the image digests it lists. Shared by the run manifest and
// `bootstrap-expectations`, so both name the test bed alike. A run on another MCP server build (ARRANGER_MCP_IMAGE)
// records the live test bed, which differs from the snapshot only in the server's image line: the hash without that
// line lets `compare` read the build as a server change, not a test-bed change too.
import { readFile } from 'node:fs/promises';

import { sha256 } from './hash.js';

export type TestbedIdentity = {
	/** As given, or relative to wherever the caller records it. */
	snapshotPath: string;
	/** `null` when the file is missing. */
	snapshotSha256: string | null;
	/** The snapshot's SHA-256 without its MCP server image line; `null` when the file is missing. */
	withoutServerImageSha256: string | null;
	/** Each `image/<name> = <reference>` line of the snapshot, such as the MCP server's pinned digest. */
	images: Record<string, string>;
};

/** The snapshot's name for the MCP server's image, the one a server build replaces. */
export const SERVER_IMAGE = 'arranger-mcp';

/** The snapshot without its MCP server image line. */
export const withoutServerImage = (text: string): string =>
	text
		.split('\n')
		.filter((line) => !new RegExp(`^image/${SERVER_IMAGE}\\s*=`).test(line))
		.join('\n');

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
		withoutServerImageSha256: text === undefined ? null : sha256(withoutServerImage(text)),
		images: text === undefined ? {} : snapshotImages(text),
	};
};
