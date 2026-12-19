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
		setStatus(entries.length === 0 ? (search.value.trim() ? 'Keine Treffer.' : 'Noch keine Diktate gespeichert.') : '');
	} catch (err) {
		if (!latest.isLatest(ticket)) { return; }
		entries = [];
		selected = -1;
		render();
		setStatus(`Historie nicht verfügbar: ${errText(err)}`);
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
	meta.textContent = `${new Date(e.timestamp).toLocaleString('de-CH')} · ${entryMeta(e)}${e.detectedLanguage ? ` · ${e.detectedLanguage}` : ''}`;
	insertBtn.textContent = insertLabel(targetName);
}

async function copySelected(): Promise<void> {
	const e = entries[selected];
	if (!e) { return; }
	try {
		await invoke('history_copy', { id: e.id });
		setStatus('In die Zwischenablage kopiert.');
	} catch (err) {
		setStatus(`Kopieren fehlgeschlagen: ${errText(err)}`);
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
		setStatus(`Einfügen fehlgeschlagen: ${errText(err)}`);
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
	void invoke('history_delete', { id: e.id }).catch((err) => setStatus(`Löschen fehlgeschlagen: ${errText(err)}`));
});
clearBtn.addEventListener('click', () => askConfirm(
	'Die ganze Historie löschen, inklusive gespeicherter Audios? Das lässt sich nicht rückgängig machen.',
	async () => {
		try {
			await invoke('history_clear');
			setStatus('Historie gelöscht.');
		} catch (err) {
			setStatus(`Löschen fehlgeschlagen: ${errText(err)}`);
		}
	},
));
audioBtn.addEventListener('click', () => askConfirm(
	'Alle gespeicherten Audios löschen? Die Texte bleiben erhalten.',
	async () => {
		try {
			await invoke('history_delete_audio');
			setStatus('Gespeicherte Audios gelöscht.');
		} catch (err) {
			setStatus(`Löschen fehlgeschlagen: ${errText(err)}`);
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
	void loadTarget();
	void load();
	search.focus();
});

void loadTarget();
void load();
