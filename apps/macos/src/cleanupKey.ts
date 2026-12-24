import type { SecretStore } from '@verba/core';
import { t } from './i18n';

/**
 * Storage key core's `CleanupService` reads the Anthropic key from. Core does
 * not export it; keep in sync with `API_KEY_STORAGE_KEY` in
 * `packages/core/src/cleanupService.ts`. If they drift, the gate never finds a
 * stored key and prompts on every dictation.
 */
export const ANTHROPIC_API_KEY_STORAGE_KEY = 'anthropic-api-key';

/**
 * Resolves the Anthropic key *before* cleanup starts (VERBA-40, PR #62 review).
 *
 * Core's `CleanupService` asks for a missing key from inside `process()`, which
 * the controller bounds with the 30s cleanup timeout. A prompt there could be
 * closed while the user was still typing the key, and focus went back to the
 * target app: the rest of the key, and Enter, landed there. So the controller
 * calls {@link prepare} outside the cleanup timeout (under the longer key-prep
 * bound, like Deepgram), and the host's `CleanupService.promptForApiKey` only
 * returns the prepared key via {@link take} — it never opens a form mid-cleanup.
 *
 * Kept free of `@tauri-apps/api` (ESM-only) so it is unit-testable.
 */
export class CleanupKeyGate {
	private prepared: string | undefined;

	/**
	 * @param store The cleanup store (rejects on a Keychain read failure — then
	 *   cleanup is skipped, no prompt).
	 * @param ask Opens the key prompt; `signal` aborts with the key-prep timeout.
	 */
	constructor(
		private readonly store: SecretStore,
		private readonly ask: (signal?: AbortSignal) => Promise<string | undefined>,
	) {}

	/**
	 * Ensures a key for the next cleanup: a stored key, or one the user enters now.
	 * Rejects when there is none (cancelled, timed out, unreadable Keychain), so
	 * the caller skips cleanup and delivers the raw transcript.
	 */
	async prepare(signal?: AbortSignal): Promise<void> {
		this.prepared = undefined;
		if (await this.store.get(ANTHROPIC_API_KEY_STORAGE_KEY)) { return; }
		const key = await this.ask(signal);
		if (!key) {
			throw new Error(t('error.anthropicKeyRequired'));
		}
		// A failed save is reported by the store and not thrown; the prepared
		// key still serves this run (see `take`).
		await this.store.store(ANTHROPIC_API_KEY_STORAGE_KEY, key);
		this.prepared = key;
	}

	/** The key prepared for this run, once; `undefined` if none. */
	take(): string | undefined {
		const key = this.prepared;
		this.prepared = undefined;
		return key;
	}
}
