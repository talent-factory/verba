import type { SecretStore } from '@verba/core';

/**
 * Wraps the Keychain-backed store so a Keychain failure is reported to the user
 * instead of aborting the dictation (VERBA-37).
 *
 * The real Keychain can fail where the old in-memory mock never did: the user
 * denies the "allow access" dialog (common after an ad-hoc rebuild changes the
 * code signature), the keychain is locked, or the ACL no longer matches. The
 * core key resolvers (`resolveApiKey`, `CleanupService.getApiKey`) await the
 * store unguarded, so a rejection there would discard a key the user just typed
 * and lose the recording. Here instead:
 * - a failed read is reported and treated as "no key", so the user is prompted;
 * - a failed write is reported, and the typed key is still used for this run;
 * - a failed delete is reported and otherwise ignored.
 *
 * Kept free of `@tauri-apps/api` (ESM-only) so it is unit-testable.
 */
export class ResilientSecretStore implements SecretStore {
	constructor(
		private readonly inner: SecretStore,
		private readonly onError: (message: string) => void,
	) {}

	async get(key: string): Promise<string | undefined> {
		try {
			return await this.inner.get(key);
		} catch (err) {
			this.onError(
				`Verba: could not read the API key from the Keychain (${detail(err)}). Allow Verba access when macOS asks, or in Keychain Access. You will be asked for the key instead.`
			);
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
			this.onError(`Verba: could not remove the API key from the Keychain (${detail(err)}).`);
		}
	}
}

function detail(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
