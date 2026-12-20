import * as assert from 'assert';

import { canDelete, envHint, errorText, isKeyStatusList, keyName, statusLines, type KeyStatus } from '../../keys/keysModel';
import { setUiLanguage } from '../../i18n';

const base: KeyStatus = {
	id: 'deepgram',
	keychain: 'unset',
	keychainMasked: null,
	keychainError: null,
	envName: null,
	envMasked: null,
};

suite('keysModel (VERBA-64)', () => {
	setup(() => setUiLanguage('de'));
	// The language is module state: leave the default for the other suites.
	teardown(() => setUiLanguage('de'));

	test('accepts the status list Rust sends and rejects anything else', () => {
		assert.ok(isKeyStatusList([base, { ...base, id: 'anthropic', keychain: 'set', keychainMasked: 'sk-a…WXYZ' }]));
		assert.ok(isKeyStatusList([]));
		assert.ok(!isKeyStatusList(null));
		assert.ok(!isKeyStatusList([{ ...base, id: 'openai' }]));
		assert.ok(!isKeyStatusList([{ ...base, keychain: 'maybe' }]));
		assert.ok(!isKeyStatusList([{ ...base, keychainMasked: 42 }]));
	});

	test('a stored key shows its masked form', () => {
		const lines = statusLines({ ...base, keychain: 'set', keychainMasked: 'abcd…wxyz' });
		assert.deepStrictEqual(lines, ['Im Schlüsselbund: abcd…wxyz']);
	});

	test('no key and an unreadable Keychain are reported', () => {
		assert.deepStrictEqual(statusLines(base), ['Kein Key im Schlüsselbund']);
		assert.deepStrictEqual(
			statusLines({ ...base, keychain: 'error', keychainError: 'denied' }),
			['Schlüsselbund nicht lesbar: denied'],
		);
	});

	test('an environment override is shown with a hint that it wins', () => {
		const s: KeyStatus = { ...base, keychain: 'set', keychainMasked: 'a…b', envName: 'DEEPGRAM_API_KEY', envMasked: 'c…d' };
		assert.deepStrictEqual(statusLines(s), [
			'Im Schlüsselbund: a…b',
			'Aktiv aus der Umgebung (DEEPGRAM_API_KEY): c…d',
		]);
		assert.match(envHint(s) ?? '', /DEEPGRAM_API_KEY/);
		assert.strictEqual(envHint(base), undefined);
	});

	test('delete is offered for a stored or an unreadable entry, not for none', () => {
		assert.ok(canDelete({ ...base, keychain: 'set' }));
		assert.ok(!canDelete(base));
		assert.ok(canDelete({ ...base, keychain: 'error' }));
	});

	test('Rust error codes become texts, other errors are passed through', () => {
		assert.strictEqual(errorText('empty'), 'Bitte einen Key eingeben.');
		assert.match(errorText(new Error('invalid')), /Leer- oder Steuerzeichen/);
		assert.strictEqual(errorText('keychain locked'), 'Fehlgeschlagen: keychain locked');
	});

	test('texts follow the interface language', () => {
		setUiLanguage('en');
		assert.deepStrictEqual(statusLines(base), ['No key in the Keychain']);
		assert.strictEqual(keyName('anthropic'), 'Anthropic');
	});
});
