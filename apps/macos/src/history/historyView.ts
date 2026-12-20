/**
 * The history window (VERBA-13): search, browse, copy, re-insert, delete.
 *
 * Text from the store is only ever set via `textContent`, never as HTML.
 * Re-insert, copy and close are native commands (`history_cmd.rs`): the
 * focus hand-back and ⌘V must not depend on this WebView once it is hidden.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { HistoryEntry, ReinsertOutcome } from './historyEntry';
import {
	PAGE_SIZE, SEARCH_DEBOUNCE_MS, LatestOnly, debounce, entryMeta, excerpt, formatTime, insertLabel,
	moveSelection, reinsertMessage, whenSettled,
} from './historyModel';
import { syncUiLanguage, t, uiLanguage, uiLocale } from '../i18n';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const search = $<HTMLInputElement>('search');
const list = $<HTMLUListElement>('list');
const more = $<HTMLButtonElement>('more');
const status = $<HTMLParagraphElement>('status');
const detail = $<HTMLElement>('detail');
const cleaned = $<HTMLPreElement>('cleaned');
const raw = $<HTMLPreElement>('raw');
const meta = $<HTMLParagraphElement>('meta');
const copyBtn = $<HTMLButtonElement>('copy');
const insertBtn = $<HTMLButtonElement>('insert');
const deleteBtn = $<HTMLButtonElement>('delete');
const clearBtn = $<HTMLButtonElement>('clear');
const audioBtn = $<HTMLButtonElement>('delete-audio');
const confirmBox = $<HTMLElement>('confirm');
const confirmText = $<HTMLParagraphElement>('confirm-text');
const confirmYes = $<HTMLButtonElement>('confirm-yes');
const confirmNo = $<HTMLButtonElement>('confirm-no');

/** The fixed texts of `history.html`, in the active interface language (VERBA-50). */
function applyStaticTexts(): void {
	document.documentElement.lang = uiLanguage();
	search.placeholder = t('history.search');
	more.textContent = t('history.more');
	copyBtn.textContent = t('history.copy');
	deleteBtn.textContent = t('history.delete');
	$('cleaned-title').textContent = t('history.cleaned');
	$('raw-title').textContent = t('history.raw');
	audioBtn.textContent = t('history.deleteAudio');
	clearBtn.textContent = t('history.clear');
	confirmYes.textContent = t('history.confirmYes');
	confirmNo.textContent = t('history.confirmNo');
	insertBtn.textContent = insertLabel(targetName);
}

const latest = new LatestOnly();
let entries: HistoryEntry[] = [];
/** The latest search; actions await it ({@link whenSettled}). */
let inflight: Promise<void> = Promise.resolve();
/** Where ⌘Enter pastes: the app in front when the window was opened. */
let targetName: string | null = null;
let selected = -1;
let pendingConfirm: (() => Promise<void>) | null = null;

function setStatus(text: string): void {
	status.textContent = text;
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function load(append = false): Promise<void> {
	inflight = fetchPage(append);
	return inflight;
}

async function fetchPage(append: boolean): Promise<void> {
	const ticket = latest.next();
	const offset = append ? entries.length : 0;
	try {
		const page = await invoke<HistoryEntry[]>('history_search', { query: search.value, limit: PAGE_SIZE, offset });
		if (!latest.isLatest(ticket)) { return; }
		entries = append ? entries.concat(page) : page;
		more.hidden = page.length < PAGE_SIZE;
		if (!append) { selected = entries.length > 0 ? 0 : -1; }
		render();
		setStatus(entries.length === 0 ? (search.value.trim() ? t('history.noMatches') : t('history.empty')) : '');
	} catch (err) {
		if (!latest.isLatest(ticket)) { return; }
		entries = [];
		selected = -1;
		render();
		setStatus(t('history.unavailable', { error: errText(err) }));
	}
}

function render(): void {
	list.replaceChildren(...entries.map((e, i) => {
		const li = document.createElement('li');
		li.className = i === selected ? 'selected' : '';
		const head = document.createElement('div');
		head.className = 'head';
		head.textContent = `${formatTime(e.timestamp)} · ${entryMeta(e)}`;
		const body = document.createElement('div');
		body.className = 'body';
		body.textContent = excerpt(e.cleanedText);
		li.append(head, body);
		li.addEventListener('click', () => { selected = i; render(); });
		li.addEventListener('dblclick', () => { selected = i; void copySelected(); });
		return li;
	}));
	list.querySelector('li.selected')?.scrollIntoView({ block: 'nearest' });
	renderDetail();
}

function renderDetail(): void {
	const e = entries[selected];
	detail.hidden = !e;
	if (!e) { return; }
	cleaned.textContent = e.cleanedText;
	raw.textContent = e.rawTranscript;
	meta.textContent = `${new Date(e.timestamp).toLocaleString(uiLocale())} · ${entryMeta(e)}${e.detectedLanguage ? ` · ${e.detectedLanguage}` : ''}`;
	insertBtn.textContent = insertLabel(targetName);
}

async function copySelected(): Promise<void> {
	const e = entries[selected];
	if (!e) { return; }
	try {
		await invoke('history_copy', { id: e.id });
		setStatus(t('history.copied'));
	} catch (err) {
		setStatus(t('history.copyFailed', { error: errText(err) }));
	}
}

async function insertSelected(): Promise<void> {
	const e = entries[selected];
	if (!e) { return; }
	try {
		const outcome = await invoke<ReinsertOutcome>('history_reinsert', { id: e.id });
		const msg = reinsertMessage(outcome);
		if (msg) { setStatus(msg); }
	} catch (err) {
		setStatus(t('history.insertFailed', { error: errText(err) }));
	}
}

function askConfirm(text: string, action: () => Promise<void>): void {
	pendingConfirm = action;
	confirmText.textContent = text;
	confirmBox.hidden = false;
	confirmNo.focus();
}

function closeConfirm(): void {
	pendingConfirm = null;
	confirmBox.hidden = true;
	search.focus();
}

confirmYes.addEventListener('click', () => {
	const action = pendingConfirm;
	closeConfirm();
	if (action) { void action(); }
});
confirmNo.addEventListener('click', closeConfirm);

deleteBtn.addEventListener('click', () => {
	const e = entries[selected];
	if (!e) { return; }
	void invoke('history_delete', { id: e.id }).catch((err) => setStatus(t('history.deleteFailed', { error: errText(err) })));
});
clearBtn.addEventListener('click', () => askConfirm(
	t('history.clearConfirm'),
	async () => {
		try {
			await invoke('history_clear');
			setStatus(t('history.cleared'));
		} catch (err) {
			setStatus(t('history.deleteFailed', { error: errText(err) }));
		}
	},
));
audioBtn.addEventListener('click', () => askConfirm(
	t('history.deleteAudioConfirm'),
	async () => {
		try {
			await invoke('history_delete_audio');
			setStatus(t('history.audioDeleted'));
		} catch (err) {
			setStatus(t('history.deleteFailed', { error: errText(err) }));
		}
	},
));
copyBtn.addEventListener('click', () => { void copySelected(); });
insertBtn.addEventListener('click', () => { void insertSelected(); });
more.addEventListener('click', () => { void load(true); });

const searchSoon = debounce(() => { void load(); }, SEARCH_DEBOUNCE_MS);
search.addEventListener('input', () => searchSoon.trigger());

document.addEventListener('keydown', (ev) => {
	if (!confirmBox.hidden) {
		if (ev.key === 'Escape') { ev.preventDefault(); closeConfirm(); }
		return;
	}
	if (ev.key === 'Escape') {
		ev.preventDefault();
		void invoke('history_close');
	} else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
		ev.preventDefault();
		selected = moveSelection(selected, ev.key === 'ArrowDown' ? 1 : -1, entries.length);
		render();
	} else if (ev.key === 'Enter') {
		ev.preventDefault();
		const insert = ev.metaKey;
		// Act on the result of what was typed, not on the list shown before it.
		searchSoon.flush();
		void whenSettled(() => inflight).then(() => (insert ? insertSelected() : copySelected()));
	}
});

void listen('history:changed', () => { void load(); });
async function loadTarget(): Promise<void> {
	try {
		targetName = await invoke<string | null>('history_target_app');
	} catch {
		targetName = null;
	}
	renderDetail();
}

void listen('history:opened', () => {
	search.value = '';
	closeConfirm();
	setStatus('');
	// Language first, so the list and status line are built in it.
	void syncUiLanguage(invoke).then((changed) => {
		if (changed) { applyStaticTexts(); }
		return load();
	});
	void loadTarget();
	search.focus();
});
// A tray change of `uiLanguage` (VERBA-50) applies while the window is open.
void listen('config:changed', () => {
	void syncUiLanguage(invoke).then((changed) => {
		if (changed) { applyStaticTexts(); render(); }
	});
});

applyStaticTexts();
void loadTarget();
void syncUiLanguage(invoke).then((changed) => {
	if (changed) { applyStaticTexts(); }
	return load();
});
