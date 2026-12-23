import * as assert from 'assert';
import * as sinon from 'sinon';
import { createKeytermReporter } from '../../keytermNotice';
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
});
