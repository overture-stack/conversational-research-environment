import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareRuns, diffManifests } from './compare.js';
import { sha256 } from './hash.js';
import { withoutServerImage } from './testbed.js';

/** A version-3 manifest with only the fields the dimension check reads. */
const manifest = (
	overrides: {
		hostCoreSha256?: string;
		caseSetHash?: string;
		creCommit?: string;
		serverImage?: string;
		snapshot?: string;
		/** `null` for a run recorded before the hash without the server image existed. */
		withoutServerImage?: string | null;
	} = {},
) => ({
	manifestVersion: 3,
	fingerprint: {
		server: { surfaceHash: 'surface', version: '0.0.0-dev' },
		testbed: {
			snapshotSha256: overrides.snapshot ?? 'testbed',
			...(overrides.withoutServerImage === null
				? {}
				: { withoutServerImageSha256: overrides.withoutServerImage ?? 'rest-a' }),
			images: { 'arranger-mcp': overrides.serverImage ?? 'arranger-mcp-server@sha256:baseline' },
		},
	},
	host: { instructions: 'on', systemPrompt: { path: 'instructions.md', sha256: 'prompt' } },
	harness: {
		git: { sha: overrides.creCommit ?? 'commit-a', dirty: false },
		mcpHostCore: {
			name: '@overture-stack/mcp-host-core',
			version: '0.0.0',
			distSha256: overrides.hostCoreSha256 ?? 'engine-a',
		},
	},
	model: { model: 'gemma4:e4b', digest: 'digest' },
	caseSet: { hash: overrides.caseSetHash ?? 'cases-a' },
});

const differing = (a: Record<string, unknown>, b: Record<string, unknown>) =>
	diffManifests(a, b)
		.filter(({ differs }) => differs)
		.map(({ dimension }) => dimension);

describe('compare: what counts as a host change', () => {
	it('flags the host when the host engine changed, with the same instructions', () => {
		assert.deepEqual(differing(manifest(), manifest({ hostCoreSha256: 'engine-b' })), ['host']);
	});

	it('does not flag the host when only the case set changed in a new CRE commit', () => {
		assert.deepEqual(differing(manifest(), manifest({ caseSetHash: 'cases-b', creCommit: 'commit-b' })), [
			'caseSet',
		]);
	});

	it('finds no difference between identical runs', () => {
		assert.deepEqual(differing(manifest(), manifest()), []);
	});
});

describe('compare: a server build', () => {
	const build = { serverImage: 'arranger-mcp-server@sha256:build', snapshot: 'live' };

	it('reads another server image as a server change only', () => {
		const dimensions = diffManifests(manifest(), manifest(build));
		assert.deepEqual(
			dimensions.filter(({ differs }) => differs).map(({ dimension }) => dimension),
			['server'],
		);
		assert.deepEqual(dimensions[0]?.b.image, 'arranger-mcp-server@sha256:build');
	});

	it('still flags the test bed when more than the server image changed', () => {
		assert.deepEqual(differing(manifest(), manifest({ ...build, withoutServerImage: 'rest-b' })), [
			'server',
			'testbed',
		]);
	});

	it('falls back to the whole snapshot for an older run, and says why the test bed differs', () => {
		const summary = { summaryVersion: 2 as const, cases: [] };
		const older = { dir: 'a', id: 'older-run', manifest: manifest({ withoutServerImage: null }), summary };
		const newer = { dir: 'b', id: 'newer-run', manifest: manifest(build), summary };
		const comparison = compareRuns(older, newer);
		assert.deepEqual(
			comparison.dimensions.filter(({ differs }) => differs).map(({ dimension }) => dimension),
			['server', 'testbed'],
		);
		assert.deepEqual(comparison.dimensions.at(-1)?.a, { snapshotSha256: 'testbed' });
		assert.ok(comparison.warnings.some((warning) => /older-run predates the test-bed hash/.test(warning)));
	});
});

describe('test bed: the hash without the server image', () => {
	const snapshot = (server: string, arranger = 'arranger-search-server@sha256:aaa') =>
		[`image/arranger = ${arranger}`, `image/arranger-mcp = ${server}`, 'index/donor-index/count = 373', ''].join(
			'\n',
		);

	it('is the same for two server builds on the same test bed', () => {
		const baseline = snapshot('arranger-mcp-server@sha256:baseline');
		const build = snapshot('arranger-mcp-server@sha256:build');
		assert.notEqual(sha256(baseline), sha256(build));
		assert.equal(sha256(withoutServerImage(baseline)), sha256(withoutServerImage(build)));
	});

	it('still changes when another image changes', () => {
		const server = 'arranger-mcp-server@sha256:baseline';
		assert.notEqual(
			sha256(withoutServerImage(snapshot(server))),
			sha256(withoutServerImage(snapshot(server, 'arranger-search-server@sha256:bbb'))),
		);
	});
});
