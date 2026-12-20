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

/// Also used by `mcp_host.rs` to hand the keys to the app-hosted verba-mcp.
pub(crate) fn get(key: &str) -> Result<Option<String>, String> {
    match entry(key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn set(key: &str, value: &str) -> Result<(), String> {
    entry(key)?.set_password(value).map_err(|e| e.to_string())
}

pub(crate) fn delete(key: &str) -> Result<(), String> {
    match entry(key)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Runs a Keychain call off the main thread. Keychain access can block on the
/// macOS "allow access" dialog (e.g. after an ad-hoc rebuild changes the code
/// signature); a sync Tauri command runs on the main thread and would freeze the
/// event loop (HUD, tray, heartbeat) for as long as that dialog is open.
pub(crate) async fn off_main<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("keychain task failed: {e}"))?
}

/// Debug builds only: make `secret_get` fail for chosen keys, to reproduce a
/// Keychain read failure (denied access dialog, ACL mismatch after a rebuild)
/// without touching the Keychain. Values: `deepgram`, `anthropic`, `all`.
/// Ignored in release builds. `deepgram` (and `all`) reproduce the mid-flow key
/// prompt (VERBA-40); `anthropic` does not prompt — the frontend's cleanup store
/// rejects a failed read (`ResilientSecretStore` `'throw'` mode), so cleanup is
/// skipped and the raw transcript pasted (VERBA-41). An env key masks it.
const SIMULATE_READ_FAILURE_ENV: &str = "VERBA_SIMULATE_KEYCHAIN_READ_FAILURE";

/// Whether the simulation value `sim` covers the secret `key`.
fn simulated_read_failure(key: &str, sim: Option<&str>) -> bool {
    match sim {
        Some("all") => true,
        Some("deepgram") => key == "verba.deepgramApiKey",
        Some("anthropic") => key == "anthropic-api-key",
        _ => false,
    }
}

/// Whether the debug read-failure simulation covers `key` right now (always
/// `false` in release builds). Also used by the key window (keys.rs).
pub(crate) fn read_failure_simulated(key: &str) -> bool {
    cfg!(debug_assertions)
        && simulated_read_failure(key, std::env::var(SIMULATE_READ_FAILURE_ENV).ok().as_deref())
}

#[tauri::command]
pub async fn secret_get(key: String) -> Result<Option<String>, String> {
    if read_failure_simulated(&key) {
        return Err(format!("simulated read failure ({SIMULATE_READ_FAILURE_ENV})"));
    }
    off_main(move || get(&key)).await
}

#[tauri::command]
pub async fn secret_set(key: String, value: String) -> Result<(), String> {
    off_main(move || set(&key, &value)).await
}

#[tauri::command]
pub async fn secret_delete(key: String) -> Result<(), String> {
    off_main(move || delete(&key)).await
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

#[cfg(test)]
mod simulation_tests {
    use super::simulated_read_failure;

    #[test]
    fn read_failure_simulation_targets_only_the_chosen_key() {
        assert!(simulated_read_failure("verba.deepgramApiKey", Some("deepgram")));
        assert!(!simulated_read_failure("anthropic-api-key", Some("deepgram")));
        assert!(simulated_read_failure("anthropic-api-key", Some("anthropic")));
        assert!(simulated_read_failure("anthropic-api-key", Some("all")));
        assert!(!simulated_read_failure("verba.deepgramApiKey", None));
        assert!(!simulated_read_failure("verba.deepgramApiKey", Some("yes")));
    }
}
