import * as assert from 'assert';
import { isWelcomeStatus, offersSettings, permissionRows, stateLabel } from '../../welcome/welcomeModel';

suite('welcomeModel (VERBA-10)', () => {
	test('isWelcomeStatus accepts only the two booleans', () => {
		assert.ok(isWelcomeStatus({ inputMonitoring: true, accessibility: false }));
		assert.ok(!isWelcomeStatus(null));
		assert.ok(!isWelcomeStatus('x'));
		assert.ok(!isWelcomeStatus({ inputMonitoring: 'yes', accessibility: false }));
		assert.ok(!isWelcomeStatus({ inputMonitoring: true }));
	});

	test('rows: microphone is always asked on use, the others follow the status', () => {
		const rows = permissionRows({ inputMonitoring: false, accessibility: true }, { inputMonitoring: false, accessibility: true });
		assert.deepStrictEqual(rows.map((r) => [r.pane, r.state]), [
			['microphone', 'askedOnUse'],
			['input-monitoring', 'missing'],
			['accessibility', 'granted'],
		]);
		assert.ok(rows.every((r) => !r.restartNeeded));
	});

	test('rows: no status yet (or a failed check) is unknown, never "granted"', () => {
		const rows = permissionRows(null, null);
		assert.strictEqual(rows[1].state, 'unknown');
		assert.strictEqual(rows[2].state, 'unknown');
		assert.ok(rows.every((r) => !r.restartNeeded));
	});

	test('rows: Input Monitoring granted while open asks for a restart', () => {
		const rows = permissionRows({ inputMonitoring: true, accessibility: true }, { inputMonitoring: false, accessibility: true });
		assert.strictEqual(rows[1].state, 'granted');
		assert.strictEqual(rows[1].restartNeeded, true);
		const already = permissionRows({ inputMonitoring: true, accessibility: true }, { inputMonitoring: true, accessibility: true });
		assert.strictEqual(already[1].restartNeeded, false, 'granted before the window opened: no restart');
	});

	test('badges and the settings button', () => {
		assert.strictEqual(stateLabel('granted'), 'welcome.granted');
		assert.strictEqual(stateLabel('missing'), 'welcome.missing');
		assert.strictEqual(stateLabel('askedOnUse'), 'welcome.askedOnUse');
		assert.strictEqual(stateLabel('unknown'), null);
		assert.ok(!offersSettings('granted'));
		assert.ok(offersSettings('missing'));
		assert.ok(offersSettings('askedOnUse'));
		assert.ok(offersSettings('unknown'));
	});
});
