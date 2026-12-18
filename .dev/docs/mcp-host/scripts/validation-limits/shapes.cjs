// Arranger-shaped `execute_query` results, and its output schema, for measuring the validation worker.

// Arranger's `execute_query` output schema, as its server sends it.
const SCHEMA = {
	$schema: 'https://json-schema.org/draft/2020-12/schema',
	type: 'object',
	properties: {
		catalogueId: { type: 'string' },
		documentType: { type: 'string' },
		queryType: { type: 'string', enum: ['hits', 'aggregations', 'both'] },
		executed: { type: 'boolean' },
		endpoint: { type: 'string' },
		total: { type: 'number' },
		hits: { type: 'array', items: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} } },
		aggregations: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} },
		message: { type: 'string' },
	},
	required: ['catalogueId', 'documentType', 'queryType', 'executed', 'endpoint'],
	additionalProperties: false,
};

const envelope = {
	catalogueId: 'catalogue',
	documentType: 'file',
	queryType: 'both',
	executed: true,
	endpoint: '/graphql',
};

const text = (script, length, seed) => `${seed}`.padEnd(length, script === 'cjk' ? '中' : 'x');

// Each builds a result from a size parameter `n`.
const SHAPES = {
	// 1,000 hits, each with ten short fields and one long value: Arranger's route to large results at the default depth.
	long: (script, n) => ({
		...envelope,
		hits: Array.from({ length: 1000 }, (_, hit) => ({
			...Object.fromEntries(Array.from({ length: 10 }, (_, field) => [`field_${field}`, text(script, 20, hit)])),
			description: text(script, n, hit),
		})),
	}),
	// 1,000 hits, each with a nested field of `n` elements of five fields at 20 characters.
	nested: (script, n) => ({
		...envelope,
		hits: Array.from({ length: 1000 }, (_, hit) => ({
			donor: { city: text(script, 12, hit) },
			samples: Array.from({ length: n }, (_, element) =>
				Object.fromEntries(
					Array.from({ length: 5 }, (_, field) => [`f${field}`, text(script, 20, `${hit}-${element}`)]),
				),
			),
		})),
	}),
	// `n` buckets with 64-character keys.
	buckets: (script, n) => ({
		...envelope,
		aggregations: {
			donor__city: {
				bucket_count: n,
				buckets: Array.from({ length: n }, (_, bucket) => ({
					key: text(script, 64, bucket),
					doc_count: bucket,
				})),
			},
		},
	}),
	// 1,000 hits, each with an array field of `n` tiny objects: the densest Arranger-shaped result.
	tiny: (script, n) => ({
		...envelope,
		hits: Array.from({ length: 1000 }, (_, hit) => ({
			values: Array.from({ length: n }, (_, value) => ({ v: script === 'cjk' ? `中${value % 10}` : value % 10 })),
			id: hit,
		})),
	}),
	// `n` empty objects, one every 3 characters, which any server can send: the costliest heap per character measured.
	empty: (_script, n) => ({ ...envelope, hits: Array.from({ length: n }, () => ({})) }),
	// `n` empty arrays, also one every 3 characters.
	arrays: (_script, n) => ({ ...envelope, aggregations: { values: Array.from({ length: n }, () => []) } }),
};

/** Shapes with no text, which measure the same in either script. */
const ASCII_ONLY = new Set(['empty', 'arrays']);

const characters = (value) => JSON.stringify(value).length;

/** A result of the shape whose JSON is close to `target` characters, fitting its size as a fixed part plus a part per `n`. */
const resultOf = (shape, script, target) => {
	const [small, large] = [10, 1000];
	const [atSmall, atLarge] = [characters(SHAPES[shape](script, small)), characters(SHAPES[shape](script, large))];
	const perN = (atLarge - atSmall) / (large - small);
	return SHAPES[shape](script, Math.max(1, Math.round(small + (target - atSmall) / perN)));
};

/** The objects and arrays in a JSON text, counted as `mcp-client`'s estimate counts them. */
const containersIn = (json) => {
	let containers = 0;
	for (let index = 0; index < json.length; index++) {
		const code = json.charCodeAt(index);
		if (code === 0x7b || code === 0x5b) {
			containers++;
		}
	}
	return containers;
};

module.exports = { ASCII_ONLY, containersIn, resultOf, SCHEMA, SHAPES };
