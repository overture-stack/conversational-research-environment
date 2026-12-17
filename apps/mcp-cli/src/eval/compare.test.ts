import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { diffManifests } from './compare.js';

/** A version-3 manifest with only the fields the dimension check reads. */
const manifest = (overrides: { hostCoreSha256?: string; caseSetHash?: string; creCommit?: string } = {}) => ({
	manifestVersion: 3,
	fingerprint: {
		server: { surfaceHash: 'surface', version: '0.0.0-dev' },
		testbed: { snapshotSha256: 'testbed' },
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
