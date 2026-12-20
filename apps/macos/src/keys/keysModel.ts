/**
 * Pure logic of the `keys` window (VERBA-64): the status shape Rust sends
 * (`keys_status`, values already masked there) and the lines the window shows
 * per key. No Tauri imports (tested).
 */
import { t } from '../i18n';

export type KeyId = 'deepgram' | 'anthropic';

/** One key's status, as `keys.rs` serializes it. Never holds a plain key. */
export interface KeyStatus {
	id: KeyId;
	keychain: 'set' | 'unset' | 'error';
	keychainMasked: string | null;
	keychainError: string | null;
	envName: string | null;
	envMasked: string | null;
}

const KEY_IDS: readonly KeyId[] = ['deepgram', 'anthropic'];

const isNullableString = (v: unknown): boolean => v === null || v === undefined || typeof v === 'string';

/** Guards the `keys_status` answer; anything unexpected is rejected. */
export function isKeyStatusList(value: unknown): value is KeyStatus[] {
	return Array.isArray(value) && value.every((s: unknown) => {
		if (typeof s !== 'object' || s === null) { return false; }
		const o = s as Record<string, unknown>;
		return KEY_IDS.includes(o.id as KeyId)
			&& (o.keychain === 'set' || o.keychain === 'unset' || o.keychain === 'error')
			&& isNullableString(o.keychainMasked)
			&& isNullableString(o.keychainError)
			&& isNullableString(o.envName)
			&& isNullableString(o.envMasked);
	});
}

/** Product name of a key, for status messages ("Deepgram-Key gespeichert."). */
export function keyName(id: KeyId): string {
	return id === 'deepgram' ? 'Deepgram' : 'Anthropic';
}

/** Card title of a key. */
export function keyTitle(id: KeyId): string {
	return id === 'deepgram' ? t('keys.title.deepgram') : t('keys.title.anthropic');
}

/** The status lines of a card: Keychain state, then the environment override. */
export function statusLines(s: KeyStatus): string[] {
	const lines: string[] = [];
	if (s.keychain === 'set') {
		lines.push(t('keys.state.set', { masked: s.keychainMasked ?? '••••' }));
	} else if (s.keychain === 'error') {
		lines.push(t('keys.state.error', { error: s.keychainError ?? '?' }));
	} else {
		lines.push(t('keys.state.unset'));
	}
	if (s.envName) {
		lines.push(t('keys.env', { name: s.envName, masked: s.envMasked ?? '••••' }));
	}
	return lines;
}

/** The hint under a card whose key comes from the environment, else `undefined`. */
export function envHint(s: KeyStatus): string | undefined {
	return s.envName ? t('keys.envHint', { name: s.envName }) : undefined;
}

/**
 * Whether "Löschen…" is offered: there is a Keychain entry, or one that cannot
 * be read (deleting is then the only way to get rid of it).
 */
export function canDelete(s: KeyStatus): boolean {
	return s.keychain !== 'unset';
}

/** Text for an error of `keys_set` / `keys_delete` (Rust codes `empty` / `invalid`). */
export function errorText(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	if (message === 'empty') { return t('keys.errorEmpty'); }
	if (message === 'invalid') { return t('keys.errorInvalid'); }
	return t('keys.failed', { error: message });
}
