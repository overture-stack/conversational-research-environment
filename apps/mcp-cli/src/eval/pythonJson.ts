// JSON written the way Python's `json.dumps(value, ensure_ascii=False)` writes it: `, ` and `: ` separators,
// non-ASCII characters as they are, and Python's float format. `crosscheck.py` writes `cases.jsonl` that way, so a
// line `eval approve-expectations` rewrites keeps the file's style, and its diff shows only what changed.

/** A finite number as Python's `repr` gives it, for an integer read from JSON or a float. */
const pythonNumber = (value: number): string => {
	if (!Number.isFinite(value)) {
		throw new Error(`Cannot write ${value} as JSON`);
	}
	// JSON cannot tell 5 from 5.0, so an integral value is written as Python writes an int.
	if (Number.isInteger(value) && Math.abs(value) < 1e16) {
		return String(value);
	}
	// The shortest digits that round-trip, as both languages choose them; only the notation differs.
	const [mantissa = '', exponentText = '0'] = value.toExponential().split('e');
	const exponent = Number(exponentText);
	if (exponent >= -4 && exponent < 16) {
		const text = value.toFixed(Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - exponent));
		return text.includes('.') ? text : `${text}.0`;
	}
	const sign = exponent < 0 ? '-' : '+';
	return `${mantissa}e${sign}${String(Math.abs(exponent)).padStart(2, '0')}`;
};

/**
 * Serializes a JSON value as Python's `json.dumps(value, ensure_ascii=False)` does, keeping object key order.
 *
 * @throws An `Error` for a value JSON cannot hold, such as `undefined` or a function.
 */
export const pythonJson = (value: unknown): string => {
	if (value === null) {
		return 'null';
	}
	switch (typeof value) {
		case 'string':
		case 'boolean':
			return JSON.stringify(value);
		case 'number':
			return pythonNumber(value);
		case 'object':
			if (Array.isArray(value)) {
				return `[${value.map(pythonJson).join(', ')}]`;
			}
			return `{${Object.entries(value as Record<string, unknown>)
				.filter(([, inner]) => inner !== undefined)
				.map(([key, inner]) => `${JSON.stringify(key)}: ${pythonJson(inner)}`)
				.join(', ')}}`;
		default:
			throw new Error(`Cannot write a ${typeof value} as JSON`);
	}
};
