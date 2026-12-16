// An executed `execute_query` result, reduced to what a case can assert. Shared by `bootstrap-expectations` and the
// scorer, so an expectation and a run are read the same way.
import { type Bucket, type PrimaryKey } from './cases.js';
import { canonicalJson } from './hash.js';

/**
 * The fields that identify a record in each Drug Discovery catalogue, the same ones `crosscheck.py` uses. A STRING
 * interaction is a pair, so its key has two parts.
 */
export const PRIMARY_KEY_FIELDS: Record<string, string[]> = {
	differential_expression: ['data.hugo_symbol'],
	expression: ['data.hugo_symbol'],
	mutation: ['data.hugo_symbol'],
	protein: ['data.hugo_symbol_a', 'data.hugo_symbol_b'],
	protein_abundance: ['data.hugo_symbol'],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The value at a dotted path, such as `data.hugo_symbol`. */
export const valueAt = (record: unknown, path: string): unknown =>
	path.split('.').reduce<unknown>((inner, part) => (isRecord(inner) ? inner[part] : undefined), record);

const keyOf = (hit: unknown, fields: string[]): PrimaryKey => {
	const values = fields.map((field) => String(valueAt(hit, field) ?? ''));
	return values.length === 1 ? (values[0] as string) : values;
};

/**
 * Reduces an executed `execute_query`'s `structuredContent` to what a case can assert: the primary keys of its hits
 * and the buckets of each aggregation.
 *
 * @param keyFields - The primary-key fields to read from each hit; empty reads none.
 * @param aggregationFields - The fields aggregated on, as sent; Arranger keys them with `.` replaced by `__`.
 */
export const reduceQueryResult = (
	structured: Record<string, unknown>,
	keyFields: string[],
	aggregationFields: unknown,
): {
	primaryKeys: PrimaryKey[];
	hitKeys: PrimaryKey[];
	aggregations: Record<string, { buckets: Bucket[]; bucketCount?: number }>;
} => {
	const hits = Array.isArray(structured.hits) ? structured.hits : [];
	const hitKeys = keyFields.length > 0 ? hits.map((hit: unknown) => keyOf(hit, keyFields)) : [];
	const primaryKeys = [...new Map(hitKeys.map((key) => [canonicalJson(key), key])).values()];
	const fields = Array.isArray(aggregationFields)
		? aggregationFields.filter((field): field is string => typeof field === 'string')
		: [];
	const aggregations: Record<string, { buckets: Bucket[]; bucketCount?: number }> = {};
	for (const field of fields) {
		const aggregation = isRecord(structured.aggregations)
			? structured.aggregations[field.replaceAll('.', '__')]
			: undefined;
		if (!isRecord(aggregation) || !Array.isArray(aggregation.buckets)) {
			continue;
		}
		aggregations[field] = {
			buckets: aggregation.buckets.map((bucket: unknown) => ({
				key: String(isRecord(bucket) ? bucket.key : ''),
				docCount: isRecord(bucket) && typeof bucket.doc_count === 'number' ? bucket.doc_count : -1,
			})),
			...(typeof aggregation.bucket_count === 'number' && { bucketCount: aggregation.bucket_count }),
		};
	}
	return { primaryKeys, hitKeys, aggregations };
};
