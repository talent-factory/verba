//! Keychain-backed secret storage (M2). Backs the frontend `TauriSecretStore`.

use keyring::credential::CredentialPersistence;
use keyring::{Entry, Error as KeyringError};

/// Keychain service name; entries are keyed by the core's storage keys
/// (e.g. `verba.deepgramApiKey`, `anthropic-api-key`).
const SERVICE: &str = "ch.talent-factory.verba";

/// Whether keyring's default credential store persists secrets on disk.
///
/// keyring v3 has no default store of its own: if the `apple-native` feature is
/// missing, the in-memory mock store is silently used and every key vanishes on
/// quit (VERBA-37). This makes such a regression loud instead of silent.
fn default_store_is_persistent() -> bool {
    matches!(
        keyring::default::default_credential_builder().persistence(),
        CredentialPersistence::UntilDelete
    )
}

fn entry(key: &str) -> Result<Entry, String> {
    if !default_store_is_persistent() {
        return Err(
            "secret store is not persistent (keyring built without the apple-native \
             feature) — API keys would be lost on quit"
                .to_string(),
        );
    }
    Entry::new(SERVICE, key).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn secret_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_delete(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// Regression guard for VERBA-37: fails if keyring falls back to the
    /// in-memory mock store (e.g. the `apple-native` feature is dropped from
    /// Cargo.toml). Touches no Keychain entries.
    #[test]
    fn default_store_is_the_persistent_macos_keychain() {
        assert!(
            default_store_is_persistent(),
            "keyring's default store is not persistent — is the `apple-native` feature enabled?"
        );
    }

    /// Real Keychain round-trip under a dedicated test service (never the app's
    /// own service, so no user keys are read or overwritten). Ignored by default
    /// because it writes to the login Keychain and may need an unlocked keychain.
    /// Run: `cargo test -- --ignored keychain_round_trip`.
    ///
    /// Persistence beyond the process is checked from a separate process via
    /// `security find-generic-password` (attributes only, no `-w`: the value is
    /// never printed).
    #[test]
    #[ignore = "writes to the real login Keychain (own test service, cleaned up)"]
    fn keychain_round_trip_persists_outside_the_process() {
        const TEST_SERVICE: &str = "ch.talent-factory.verba.test-verba37";
        const TEST_USER: &str = "round-trip";
        let entry = Entry::new(TEST_SERVICE, TEST_USER).expect("entry");
        let _ = entry.delete_credential();

        entry.set_password("dummy-not-a-secret").expect("set_password");
        assert_eq!(entry.get_password().expect("get_password"), "dummy-not-a-secret");

        let found = std::process::Command::new("security")
            .args(["find-generic-password", "-s", TEST_SERVICE, "-a", TEST_USER])
            .output()
            .expect("run security");

        entry.delete_credential().expect("cleanup");
        assert!(
            found.status.success(),
            "item not visible to another process — not stored in the Keychain"
        );
        assert!(matches!(entry.get_password(), Err(KeyringError::NoEntry)));
    }
}
