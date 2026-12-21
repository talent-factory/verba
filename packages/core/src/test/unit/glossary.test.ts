import * as assert from 'assert';

import { truncateKeyterms } from '../../deepgramProvider';
import { mergeGlossary, parseGlossaryEntries, parseGlossaryFile, prioritizeGlossary, PROJECT_GLOSSARY_FILE, toGlossaryTerm } from '../../glossary';

suite('parseGlossaryFile', () => {
	test('returns the string terms of a JSON array', () => {
		assert.deepStrictEqual(parseGlossaryFile('["Verba", "Deepgram"]').terms, ['Verba', 'Deepgram']);
		assert.strictEqual(parseGlossaryFile('["Verba"]').warning, undefined);
	});

	test('drops invalid and blank entries per element', () => {
		assert.deepStrictEqual(parseGlossaryFile('["a", 1, null, "", "  ", {"x":1}, {"term": "  "}, {"term": 5}, "b"]').terms, ['a', 'b']);
	});

	test('accepts {term, important} objects and lists important terms first (VERBA-70)', () => {
		const r = parseGlossaryFile('["a", {"term": "b"}, {"term": "c", "important": true}, "d"]');
		assert.deepStrictEqual(r.terms, ['c', 'a', 'b', 'd']);
		assert.deepStrictEqual(r.entries, [
			{ term: 'a', important: false },
			{ term: 'b', important: false },
			{ term: 'c', important: true },
			{ term: 'd', important: false },
		]);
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
	test('puts global terms first and deduplicates (VERBA-75)', () => {
		assert.deepStrictEqual(mergeGlossary(['b', 'a'], ['a', 'c']), ['a', 'c', 'b']);
	});

	test('handles empty inputs', () => {
		assert.deepStrictEqual(mergeGlossary([], []), []);
		assert.deepStrictEqual(mergeGlossary([], ['x']), ['x']);
		assert.deepStrictEqual(mergeGlossary(['x'], []), ['x']);
	});

	test('important project terms come before unimportant global terms (VERBA-70)', () => {
		assert.deepStrictEqual(
			mergeGlossary(['p1', { term: 'p2', important: true }], ['g1', { term: 'g2', important: true }]),
			['g2', 'p2', 'g1', 'p1'],
		);
	});

	test('a term in both sources keeps its global position', () => {
		assert.deepStrictEqual(mergeGlossary(['x', 'both'], ['g', 'both']), ['g', 'both', 'x']);
	});

	test('a term marked important in either source is important', () => {
		assert.deepStrictEqual(mergeGlossary(['x', 'both'], [{ term: 'both', important: true }]), ['both', 'x']);
		assert.deepStrictEqual(mergeGlossary([{ term: 'both', important: true }], ['g', 'both']), ['both', 'g']);
	});

	test('a large generated project glossary does not push global terms out of the keyterm budget (VERBA-75)', () => {
		const project = Array.from({ length: 204 }, (_, i) => `projectSymbolName${i}`);
		const keyterms = truncateKeyterms(mergeGlossary(project, ['Deepgram', 'Verba']));
		assert.ok(keyterms.length < 204, 'the scenario must actually truncate');
		assert.deepStrictEqual(keyterms.slice(0, 2), ['Deepgram', 'Verba']);
	});

	test('an important project term still goes before global terms under truncation', () => {
		const project = [...Array.from({ length: 204 }, (_, i) => `projectSymbolName${i}`), { term: 'MustKeep', important: true }];
		const keyterms = truncateKeyterms(mergeGlossary(project, ['Deepgram']));
		assert.deepStrictEqual(keyterms.slice(0, 2), ['MustKeep', 'Deepgram']);
	});
});

suite('toGlossaryTerm / parseGlossaryEntries / prioritizeGlossary', () => {
	test('normalizes strings and objects, trims terms', () => {
		assert.deepStrictEqual(toGlossaryTerm(' Verba '), { term: 'Verba', important: false });
		assert.deepStrictEqual(toGlossaryTerm({ term: ' Verba ', important: true }), { term: 'Verba', important: true });
	});

	test('a non-boolean important counts as not important', () => {
		assert.deepStrictEqual(toGlossaryTerm({ term: 'a', important: 'yes' }), { term: 'a', important: false });
	});

	test('rejects what is no term', () => {
		for (const raw of [undefined, null, 1, '', ' ', [], ['a'], {}, { term: '' }, { term: 1 }]) {
			assert.strictEqual(toGlossaryTerm(raw), undefined, JSON.stringify(raw));
		}
	});

	test('a non-array yields no entries', () => {
		assert.deepStrictEqual(parseGlossaryEntries('nope'), []);
		assert.deepStrictEqual(parseGlossaryEntries({ term: 'a' }), []);
	});

	test('prioritizeGlossary keeps the order within each priority and deduplicates', () => {
		assert.deepStrictEqual(
			prioritizeGlossary(['a', { term: 'b', important: true }, 'c', 'a', { term: 'd', important: true }]),
			['b', 'd', 'a', 'c'],
		);
	});
});
