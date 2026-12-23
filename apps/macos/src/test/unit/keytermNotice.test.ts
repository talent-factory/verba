import * as assert from 'assert';
import * as sinon from 'sinon';
import { createKeytermReporter, transcribeWithNotice } from '../../keytermNotice';
import { useUiLanguage } from './uiLanguageHook';

suite('keyterm notice (VERBA-84)', () => {
	useUiLanguage('en');

	test('warns once per glossary and language with counts, never with terms', () => {
		const warn = sinon.stub();
		const report = createKeytermReporter({ warn });
		const glossary = ['SecretProject', 'Verba', 'Deepgram'];

		report(glossary, 'multi')(2);
		report(glossary, 'multi')(2);
		report(glossary, 'de')(2);

		assert.strictEqual(warn.callCount, 2);
		assert.match(warn.firstCall.args[0], /first 2 of 3 glossary terms/);
		assert.ok(!warn.firstCall.args[0].includes('SecretProject'));
	});

	test('stays silent when only context hints after the glossary were cut', () => {
		const warn = sinon.stub();
		createKeytermReporter({ warn })(['Verba'], 'multi')(20);
		sinon.assert.notCalled(warn);
	});

	test('a dictation reports a cut glossary once, whatever the context hints, and cut hints never', async () => {
		const warn = sinon.stub();
		const report = createKeytermReporter({ warn });
		const glossary = ['Verba', 'Deepgram'];
		const dictate = async (hints: string[], sent: number): Promise<string[]> => {
			let passed: string[] = [];
			const result = await transcribeWithNotice(async (terms) => {
				passed = terms;
				return { text: 'hi', keytermTruncation: { sent, total: terms.length } };
			}, glossary, hints, report(glossary, 'multi'));
			assert.strictEqual(result.text, 'hi');
			return passed;
		};

		assert.deepStrictEqual(await dictate(['fooBar', 'bazQux'], 2), ['Verba', 'Deepgram', 'fooBar', 'bazQux']);
		sinon.assert.notCalled(warn);
		await dictate(['fooBar'], 1);
		await dictate(['other_hint'], 1);
		sinon.assert.calledOnce(warn);
		assert.match(warn.firstCall.args[0], /first 1 of 2/);
	});
});
