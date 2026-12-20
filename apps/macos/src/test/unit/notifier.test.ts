import * as assert from 'assert';
import * as sinon from 'sinon';
import { TauriNotifier } from '../../adapters/notifier';

suite('TauriNotifier banners (VERBA-52)', () => {
	teardown(() => sinon.restore());

	test('info shows no banner, only logs the message', () => {
		const showBanner = sinon.stub();
		const log = sinon.stub(console, 'info');
		const notifier = new TauriNotifier(showBanner);

		notifier.info('Verba: pasted.');
		notifier.info('Verba: sent.');
		notifier.info('Verba: inserted.');
		notifier.info('Verba: recording…');

		sinon.assert.notCalled(showBanner);
		sinon.assert.calledWith(log, '[Verba] Verba: pasted.');
		assert.strictEqual(log.callCount, 4);
	});

	test('warn shows a banner', () => {
		const showBanner = sinon.stub();
		new TauriNotifier(showBanner).warn('Verba: inserted but not submitted — press Enter to send.');
		sinon.assert.calledOnceWithExactly(showBanner, {
			title: 'Verba',
			body: 'Verba: inserted but not submitted — press Enter to send.',
		});
	});

	test('error shows a banner', () => {
		const showBanner = sinon.stub();
		new TauriNotifier(showBanner).error('Verba: delivery failed — boom');
		sinon.assert.calledOnceWithExactly(showBanner, { title: 'Verba', body: 'Verba: delivery failed — boom' });
	});

	test('a failing banner never throws', () => {
		const showBanner = sinon.stub().throws(new Error('no plugin'));
		const warn = sinon.stub(console, 'warn');
		const notifier = new TauriNotifier(showBanner);

		assert.doesNotThrow(() => notifier.error('Verba: x'));
		assert.doesNotThrow(() => notifier.warn('Verba: y'));
		assert.strictEqual(warn.callCount, 2);
	});
});
