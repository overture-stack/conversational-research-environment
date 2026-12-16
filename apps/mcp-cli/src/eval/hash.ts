import { createHash } from 'node:crypto';

/** JSON with object keys sorted at every depth and array order kept, so equal values serialize equally. */
export const canonicalJson = (value: unknown): string =>
	JSON.stringify(value, (_key, inner: unknown) =>
		inner && typeof inner === 'object' && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: inner,
	) ?? 'null';

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The SHA-256 of a value's canonical JSON. */
export const hashValue = (value: unknown): string => sha256(canonicalJson(value));
