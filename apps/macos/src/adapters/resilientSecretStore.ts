import type { SecretStore } from '@verba/core';

/**
 * What a failed Keychain *read* turns into:
 * - `'prompt'`: report it and return "no key", so the caller prompts for the key.
 *   Used for Deepgram: without a key there is nothing to deliver. The prompt
 *   still runs mid-flow (the ⌘V paste comes later in the same flow), so it must
 *   go through `KeyPromptCoordinator`, which hides the window and hands focus
 *   back to the target app before the flow continues (VERBA-40).
 * - `'throw'`: reject with a descriptive error (not reported here — the caller
 *   surfaces it). Used for the Anthropic cleanup key: cleanup is optional, and a
 *   rejection makes it fall back to the raw transcript at once instead of
 *   holding the flow on a prompt that only has the 30s cleanup budget.
 */
export type ReadFailureMode = 'prompt' | 'throw';

/**
 * Wraps the Keychain-backed store so a Keychain failure is reported to the user
 * instead of silently losing a key or the dictation (VERBA-37).
 *
 * The real Keychain can fail where the old in-memory mock never did: the user
 * denies the "allow access" dialog (common after an ad-hoc rebuild changes the
 * code signature), the keychain is locked, or the ACL no longer matches. The
 * core key resolvers (`resolveApiKey`, `CleanupService.getApiKey`) await the
 * store unguarded. Here instead:
 * - a failed read follows {@link ReadFailureMode};
 * - a failed write is reported, and the typed key is still used for this run;
 * - a failed delete rejects with a descriptive error. It is NOT swallowed: the
 *   invalid-key path (`DeepgramTauriProvider`) deletes a rejected key and then
 *   probes the store; a swallowed failure would leave the bad key in place and
 *   be misreported as an env-pinned key.
 *
 * Kept free of `@tauri-apps/api` (ESM-only) so it is unit-testable.
 */
export class ResilientSecretStore implements SecretStore {
	constructor(
		private readonly inner: SecretStore,
		private readonly onError: (message: string) => void,
		private readonly readFailure: ReadFailureMode = 'prompt',
	) {}

	async get(key: string): Promise<string | undefined> {
		try {
			return await this.inner.get(key);
		} catch (err) {
			const reason = `could not read the API key from the Keychain (${detail(err)}). Allow Verba access when macOS asks, or in Keychain Access`;
			if (this.readFailure === 'throw') {
				throw new Error(reason);
			}
			this.onError(`Verba: ${reason}. You will be asked for the key instead.`);
			return undefined;
		}
	}

	async store(key: string, value: string): Promise<void> {
		try {
			await this.inner.store(key, value);
		} catch (err) {
			this.onError(
				`Verba: could not save the API key to the Keychain (${detail(err)}). It is used for now, but you will be asked again after a restart.`
			);
		}
	}

	async delete(key: string): Promise<void> {
		try {
			await this.inner.delete(key);
		} catch (err) {
			throw new Error(
				`could not remove the rejected API key from the Keychain (${detail(err)}). Delete the "ch.talent-factory.verba" entry in Keychain Access, then try again`
			);
		}
	}
}

function detail(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
