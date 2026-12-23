import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { KeyPromptHandle } from './keyPrompt';
import { t } from './i18n';

/**
 * Minimal DOM UI for the (normally hidden) main window. M2 uses it to show a
 * transcript and to collect the Deepgram API key; M3 adds the Accessibility
 * onboarding message. A richer settings UI comes in M4.
 */

/** Brings the main window to the foreground. */
async function reveal(): Promise<void> {
	try {
		await invoke('main_window_reveal');
	} catch (err) {
		console.warn('[Verba] Failed to reveal window:', err);
	}
}

function setStatus(text: string): void {
	const status = document.getElementById('status');
	if (status) { status.textContent = text; }
}

/** Shows the given transcript text in the window. */
export async function showTranscript(text: string): Promise<void> {
	await reveal();
	const out = document.getElementById('transcript') ?? createTranscriptEl();
	out.textContent = text;
	setStatus(t('ui.transcript'));
}

function createTranscriptEl(): HTMLElement {
	const el = document.createElement('pre');
	el.id = 'transcript';
	el.style.whiteSpace = 'pre-wrap';
	document.getElementById('app')?.appendChild(el);
	return el;
}

/** Reflects recording/processing state in the window status line. */
export function setPhase(text: string): void {
	setStatus(text);
}

/** Cancels what is open in the window; each removes itself when it closes. */
const openPrompts = new Set<() => void>();

/**
 * The user closed the window (it is only hidden): counts as Cancel, since the
 * dictation flow waits for the answer.
 */
export function cancelOpenPrompts(): void {
	for (const cancel of [...openPrompts]) { cancel(); }
}

/** Hides the main window (after a key prompt, so focus can go back to the target app). */
export async function hideWindow(): Promise<void> {
	await getCurrentWindow().hide();
}

/**
 * Reveals the main window with an API-key form. The handle's `result` settles
 * with the entered value (or undefined on Cancel / dismiss); `dismiss()` removes
 * the form. Never call this directly in the dictation flow — go through
 * `KeyPromptCoordinator`, which hides the window and hands focus back afterwards.
 */
export async function showKeyForm(label: string): Promise<KeyPromptHandle> {
	await reveal();
	let dismiss = (): void => {};
	const result = new Promise<string | undefined>((resolve) => {
		const app = document.getElementById('app');
		if (!app) { resolve(undefined); return; }

		const form = document.createElement('form');
		const input = document.createElement('input');
		input.type = 'password';
		input.placeholder = label;
		input.autofocus = true;
		const submit = document.createElement('button');
		submit.type = 'submit';
		submit.textContent = t('ui.save');
		const cancel = document.createElement('button');
		cancel.type = 'button';
		cancel.textContent = t('ui.cancel');

		const close = (value: string | undefined): void => {
			form.remove();
			openPrompts.delete(dismiss);
			resolve(value);
		};
		form.addEventListener('submit', (e) => {
			e.preventDefault();
			const value = input.value.trim();
			close(value.length > 0 ? value : undefined);
		});
		cancel.addEventListener('click', () => close(undefined));
		dismiss = () => close(undefined);
		openPrompts.add(dismiss);

		form.append(input, submit, cancel);
		app.appendChild(form);
		input.focus();
	});
	return { result, dismiss: () => dismiss() };
}

/**
 * Shows an Accessibility-permission onboarding message with a button that
 * opens System Settings. Resolves once the user dismisses it — clicking
 * "Open System Settings" does not dismiss the box, since the user needs to
 * switch away to System Settings and back before retrying the hotkey.
 */
export async function showAccessibilityOnboarding(onOpenSettings: () => Promise<void>): Promise<void> {
	await reveal();
	if (document.getElementById('accessibility-onboarding')) { return; }

	const app = document.getElementById('app');
	if (!app) {
		console.warn('[Verba] Cannot show Accessibility onboarding: #app element not found');
		return;
	}

	return new Promise((resolve) => {
		const box = document.createElement('div');
		box.id = 'accessibility-onboarding';

		const message = document.createElement('p');
		message.textContent = t('ui.accessibilityNeeded');

		const openSettings = document.createElement('button');
		openSettings.type = 'button';
		openSettings.textContent = t('ui.openSystemSettings');
		openSettings.addEventListener('click', () => {
			onOpenSettings().catch((err) => {
				console.warn('[Verba] Failed to open Accessibility settings:', err);
				message.textContent = t('ui.openSettingsFailed');
			});
		});

		const dismiss = document.createElement('button');
		dismiss.type = 'button';
		dismiss.textContent = t('ui.dismiss');
		const close = (): void => {
			box.remove();
			openPrompts.delete(close);
			resolve();
		};
		openPrompts.add(close);
		dismiss.addEventListener('click', close);

		box.append(message, openSettings, dismiss);
		app.appendChild(box);
	});
}
