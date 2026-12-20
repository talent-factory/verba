/**
 * The `keys` window (VERBA-64): per API key its status (Keychain, environment
 * override; masked by Rust), a field to store a new key and a delete with
 * confirmation. A typed key goes straight to `keys_set` and the field is
 * cleared; it is never kept, logged or shown. Esc or the red button closes the
 * window and hands focus back (keys.rs).
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { canDelete, envHint, errorText, isKeyStatusList, keyName, keyTitle, statusLines, type KeyId, type KeyStatus } from './keysModel';
import { syncUiLanguage, t, uiLanguage } from '../i18n';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const content = $('content');
const note = $('note');
const status = $('status');
const confirmBox = $('confirm');
const confirmText = $('confirm-text');
const confirmYes = $<HTMLButtonElement>('confirm-yes');
const confirmNo = $<HTMLButtonElement>('confirm-no');

let keys: KeyStatus[] | null = null;
let loadError: string | null = null;
/** The key a pending delete confirmation is for. */
let pendingDelete: KeyId | null = null;
/** A store/delete is running: the buttons are disabled meanwhile. */
let busy = false;

function applyStaticTexts(): void {
	document.documentElement.lang = uiLanguage();
	note.textContent = t('keys.mcpNote');
	confirmYes.textContent = t('keys.deleteYes');
	confirmNo.textContent = t('keys.deleteNo');
}

function el(tag: string, cls: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	if (cls) { e.className = cls; }
	if (text !== undefined) { e.textContent = text; }
	return e;
}

function setStatus(text: string): void {
	status.textContent = text;
}

function card(s: KeyStatus): HTMLElement {
	const box = el('section', 'card');
	box.append(el('h2', '', keyTitle(s.id)));
	for (const line of statusLines(s)) { box.append(el('div', 'line', line)); }
	const hint = envHint(s);
	if (hint) { box.append(el('p', 'hint', hint)); }

	const form = document.createElement('form');
	const input = document.createElement('input');
	input.type = 'password';
	input.autocomplete = 'off';
	input.spellcheck = false;
	input.placeholder = t('keys.placeholderNew');
	input.setAttribute('aria-label', `${keyTitle(s.id)}: ${t('keys.placeholderNew')}`);
	const save = el('button', '', t('keys.save')) as HTMLButtonElement;
	save.type = 'submit';
	save.disabled = busy;
	const del = el('button', '', t('keys.delete')) as HTMLButtonElement;
	del.type = 'button';
	del.disabled = busy || !canDelete(s);
	form.append(input, save, del);
	form.addEventListener('submit', (ev) => {
		ev.preventDefault();
		const value = input.value;
		input.value = '';
		void storeKey(s.id, value);
	});
	del.addEventListener('click', () => openConfirm(s.id));
	box.append(form);
	return box;
}

function render(): void {
	content.replaceChildren();
	if (loadError !== null) {
		content.append(el('div', 'empty', t('keys.notLoaded', { error: loadError })));
		return;
	}
	if (!keys) {
		content.append(el('div', 'empty', t('keys.loading')));
		return;
	}
	for (const s of keys) { content.append(card(s)); }
}

let loading: Promise<void> | null = null;

/** Single-flight: `keys:opened` and the first focus may both ask at once. */
function load(): Promise<void> {
	loading ??= loadOnce().finally(() => { loading = null; });
	return loading;
}

async function loadOnce(): Promise<void> {
	try {
		const value = await invoke<unknown>('keys_status');
		if (isKeyStatusList(value)) {
			keys = value;
			loadError = null;
		} else {
			keys = null;
			loadError = 'unexpected answer';
		}
	} catch (err) {
		keys = null;
		loadError = err instanceof Error ? err.message : String(err);
	}
	render();
}

async function run(action: () => Promise<void>, done: string): Promise<void> {
	if (busy) { return; }
	busy = true;
	render();
	try {
		await action();
		setStatus(done);
	} catch (err) {
		setStatus(errorText(err));
	} finally {
		busy = false;
		await load();
	}
}

function storeKey(id: KeyId, value: string): Promise<void> {
	if (value.trim().length === 0) {
		setStatus(t('keys.errorEmpty'));
		return Promise.resolve();
	}
	return run(() => invoke<void>('keys_set', { id, value }), t('keys.saved', { name: keyName(id) }));
}

function openConfirm(id: KeyId): void {
	pendingDelete = id;
	confirmText.textContent = t('keys.deleteConfirm', { name: keyName(id) });
	confirmBox.hidden = false;
	confirmNo.focus();
}

function closeConfirm(): void {
	pendingDelete = null;
	confirmBox.hidden = true;
}

confirmNo.addEventListener('click', closeConfirm);
confirmYes.addEventListener('click', () => {
	const id = pendingDelete;
	closeConfirm();
	if (id) { void run(() => invoke<void>('keys_delete', { id }), t('keys.deleted', { name: keyName(id) })); }
});

document.addEventListener('keydown', (ev) => {
	if (ev.key !== 'Escape') { return; }
	ev.preventDefault();
	if (!confirmBox.hidden) { closeConfirm(); return; }
	void invoke('keys_close');
});

void listen('keys:opened', () => {
	closeConfirm();
	setStatus('');
	void syncUiLanguage(invoke).then(() => { applyStaticTexts(); return load(); });
});
void listen('config:changed', () => {
	void syncUiLanguage(invoke).then((changed) => {
		if (changed) { applyStaticTexts(); render(); }
	});
});

// The window is created hidden at app start: no Keychain read until the user
// opens it (`keys:opened`), otherwise every launch could trigger Keychain
// prompts. Fallback for an open that beat this script's listener: load on the
// first focus if nothing was loaded yet.
window.addEventListener('focus', () => {
	if (keys === null && loadError === null) { void load(); }
});

applyStaticTexts();
render();
void syncUiLanguage(invoke).then(() => { applyStaticTexts(); render(); });
