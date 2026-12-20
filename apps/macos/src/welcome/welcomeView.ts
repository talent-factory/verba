/**
 * The `welcome` window (VERBA-10): explains Microphone, Input Monitoring and
 * Accessibility, shows the passive grant status (re-checked every 2 s while
 * the window is visible) and opens the matching System Settings pane. Esc or
 * "Done" closes it; Rust hands focus back to the previous app.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { syncUiLanguage, t, uiLanguage } from '../i18n';
import { isWelcomeStatus, offersSettings, permissionRows, stateLabel, type WelcomeStatus } from './welcomeModel';

const POLL_MS = 2_000;

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const rowsEl = $('rows');

let status: WelcomeStatus | null = null;
let firstStatus: WelcomeStatus | null = null;

function el(tag: string, cls: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	e.className = cls;
	if (text !== undefined) { e.textContent = text; }
	return e;
}

function render(): void {
	document.documentElement.lang = uiLanguage();
	document.title = t('window.welcome');
	$('title').textContent = t('welcome.title');
	$('intro').textContent = t('welcome.intro');
	$('keys').textContent = t('welcome.keys');
	$('reopen').textContent = t('welcome.reopen');
	$('done').textContent = t('welcome.done');
	rowsEl.replaceChildren(...permissionRows(status, firstStatus).map((row) => {
		const box = el('section', `row ${row.state}`);
		const head = el('div', 'head');
		head.append(el('h2', '', t(row.title)));
		const label = stateLabel(row.state);
		if (label) { head.append(el('span', `badge ${row.state}`, t(label))); }
		box.append(head, el('p', '', t(row.text)));
		const actions = el('div', 'actions');
		if (offersSettings(row.state)) {
			const open = el('button', '', t('welcome.openSettings')) as HTMLButtonElement;
			open.addEventListener('click', () => {
				invoke('welcome_open_settings', { pane: row.pane }).catch((err) => console.warn('[Verba] welcome: open settings failed:', err));
			});
			actions.append(open);
		}
		if (row.restartNeeded) {
			const restart = el('button', 'primary', t('welcome.restart')) as HTMLButtonElement;
			restart.addEventListener('click', () => {
				invoke('welcome_restart').catch((err) => console.warn('[Verba] welcome: restart failed:', err));
			});
			actions.append(restart);
		}
		if (actions.childElementCount > 0) { box.append(actions); }
		return box;
	}));
}

async function refresh(): Promise<void> {
	try {
		const next = await invoke<unknown>('welcome_status');
		status = isWelcomeStatus(next) ? next : null;
	} catch (err) {
		console.warn('[Verba] welcome_status failed:', err);
		status = null;
	}
	if (firstStatus === null && status !== null) { firstStatus = status; }
	render();
}

function close(): void {
	invoke('welcome_close').catch((err) => console.warn('[Verba] welcome: close failed:', err));
}

document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape') { e.preventDefault(); close(); }
});
$('done').addEventListener('click', close);

setInterval(() => {
	if (document.visibilityState === 'visible') { void refresh(); }
}, POLL_MS);

void listen('welcome:opened', async () => {
	// A new opening starts a new "granted while open" comparison.
	firstStatus = null;
	await syncUiLanguage(invoke);
	await refresh();
});
void listen('config:changed', async () => {
	if (await syncUiLanguage(invoke)) { render(); }
});

void (async () => {
	await syncUiLanguage(invoke);
	await refresh();
})();
