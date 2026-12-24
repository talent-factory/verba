/**
 * The `costs` window (VERBA-51): cost cards per model for this session or the
 * current month, the estimate note, and a reset with confirmation. Reads the
 * snapshot the main WebView published to Rust (`costs_snapshot`) and
 * refreshes on `costs:changed`; never writes the records itself (see
 * `costTracking.ts`). Esc or the red button closes it and hands focus back.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { formatCost } from '@verba/core';
import { groupByProvider, isCostSnapshot, usageLines, type CostSnapshot } from './costModel';
import { COST_TEXT } from './costText';
import { syncUiLanguage, uiLanguage } from '../i18n';

type Scope = 'session' | 'month';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const scopeSession = $<HTMLButtonElement>('scope-session');
const scopeMonth = $<HTMLButtonElement>('scope-month');
const scopeHint = $('scope-hint');
const content = $('content');
const total = $('total');
const note = $('note');
const status = $('status');
const resetButton = $<HTMLButtonElement>('reset');
const confirmBox = $('confirm');
const confirmYes = $<HTMLButtonElement>('confirm-yes');
const confirmNo = $<HTMLButtonElement>('confirm-no');

/** The fixed texts, in the active interface language (VERBA-50). */
function applyStaticTexts(): void {
	document.documentElement.lang = uiLanguage();
	scopeSession.textContent = COST_TEXT.scopeSession;
	scopeMonth.textContent = COST_TEXT.scopeMonth;
	resetButton.textContent = COST_TEXT.reset;
	$('confirm-text').textContent = COST_TEXT.resetConfirm;
	confirmYes.textContent = COST_TEXT.resetYes;
	confirmNo.textContent = COST_TEXT.resetNo;
}
applyStaticTexts();

let scope: Scope = 'session';
let snapshot: CostSnapshot | null = null;
/** A reset was requested and its new snapshot has not arrived yet. */
let resetPending = false;

function el(tag: string, cls: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	e.className = cls;
	if (text !== undefined) { e.textContent = text; }
	return e;
}

function setStatus(text: string): void {
	status.textContent = text;
}

function render(): void {
	scopeSession.classList.toggle('active', scope === 'session');
	scopeMonth.classList.toggle('active', scope === 'month');
	content.replaceChildren();
	if (!snapshot) {
		scopeHint.textContent = '';
		content.append(el('div', 'empty', COST_TEXT.notLoaded));
		total.textContent = '';
		note.textContent = '';
		return;
	}
	scopeHint.textContent = scope === 'session' ? COST_TEXT.sessionHint : snapshot.monthLabel;
	const view = scope === 'session' ? snapshot.session : snapshot.month;
	if (view.models.length === 0) {
		content.append(el('div', 'empty', COST_TEXT.empty));
	}
	for (const group of groupByProvider(view.models)) {
		const section = el('section', 'provider');
		section.append(el('h2', '', group.provider));
		const cards = el('div', 'cards');
		for (const m of group.models) {
			const card = el('div', 'card');
			card.append(el('div', 'model', m.model));
			card.append(el('div', 'category', COST_TEXT.category[m.category] ?? m.category));
			const usage = el('div', 'usage');
			for (const line of usageLines(m)) { usage.append(el('div', '', line)); }
			card.append(usage);
			card.append(el('div', 'cost', formatCost(m.totalCostUsd)));
			cards.append(card);
		}
		section.append(cards);
		content.append(section);
	}
	total.textContent = `${COST_TEXT.total}: ${formatCost(view.totalUsd)}`;
	note.textContent = COST_TEXT.estimate(snapshot.pricesAsOf);
}

async function load(): Promise<void> {
	try {
		const value = await invoke<unknown>('costs_snapshot');
		snapshot = isCostSnapshot(value) ? value : null;
	} catch (err) {
		console.warn('[Verba] costs_snapshot failed:', err);
	}
	render();
}

function openConfirm(): void { confirmBox.hidden = false; confirmNo.focus(); }
function closeConfirm(): void { confirmBox.hidden = true; }

scopeSession.addEventListener('click', () => { scope = 'session'; render(); });
scopeMonth.addEventListener('click', () => { scope = 'month'; render(); });
resetButton.addEventListener('click', openConfirm);
confirmNo.addEventListener('click', closeConfirm);
confirmYes.addEventListener('click', () => {
	closeConfirm();
	resetPending = true;
	setStatus(COST_TEXT.resetting);
	invoke('costs_reset').catch((err: unknown) => {
		resetPending = false;
		setStatus(COST_TEXT.resetFailed(err instanceof Error ? err.message : String(err)));
	});
});

document.addEventListener('keydown', (ev) => {
	if (ev.key !== 'Escape') { return; }
	ev.preventDefault();
	if (!confirmBox.hidden) { closeConfirm(); return; }
	void invoke('costs_close');
});

void listen('costs:changed', () => {
	void load().then(() => {
		// Other publishes (a refresh, a dictation) may arrive first: the reset
		// is done once a snapshot shows nothing recorded.
		if (resetPending && snapshot && snapshot.session.totalUsd === 0 && snapshot.month.totalUsd === 0) {
			resetPending = false;
			setStatus(COST_TEXT.resetDone);
		}
	});
});
void listen('costs:opened', () => {
	closeConfirm();
	if (!resetPending) { setStatus(''); }
	void syncUiLanguage(invoke).then(() => { applyStaticTexts(); return load(); });
});
// A tray change of `uiLanguage` (VERBA-50): the main WebView republishes the
// snapshot (tray line, month label) in the new language, see main.ts.
void listen('config:changed', () => {
	void syncUiLanguage(invoke).then((changed) => {
		if (changed) { applyStaticTexts(); render(); }
	});
});

void syncUiLanguage(invoke).then(() => { applyStaticTexts(); return load(); });
