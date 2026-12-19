import * as assert from 'assert';

import { mergeGlossary, parseGlossaryFile, PROJECT_GLOSSARY_FILE } from '../../glossary';

suite('parseGlossaryFile', () => {
	test('returns the string terms of a JSON array', () => {
		assert.deepStrictEqual(parseGlossaryFile('["Verba", "Deepgram"]'), { terms: ['Verba', 'Deepgram'] });
	});

	test('drops non-string and blank entries per element', () => {
		assert.deepStrictEqual(parseGlossaryFile('["a", 1, null, "", "  ", {"x":1}, "b"]').terms, ['a', 'b']);
	});

	test('invalid JSON yields no terms and a warning', () => {
		const r = parseGlossaryFile('["a",');
		assert.deepStrictEqual(r.terms, []);
		assert.match(r.warning ?? '', /invalid JSON/);
	});

	test('a non-array yields no terms and a warning naming the file', () => {
		const r = parseGlossaryFile('{"terms": ["a"]}');
		assert.deepStrictEqual(r.terms, []);
		assert.ok(r.warning?.includes(PROJECT_GLOSSARY_FILE));
	});
});

suite('mergeGlossary', () => {
	test('puts project terms first and deduplicates', () => {
		assert.deepStrictEqual(mergeGlossary(['b', 'a'], ['a', 'c']), ['b', 'a', 'c']);
	});

	test('handles empty inputs', () => {
		assert.deepStrictEqual(mergeGlossary([], []), []);
		assert.deepStrictEqual(mergeGlossary([], ['x']), ['x']);
	});
});
