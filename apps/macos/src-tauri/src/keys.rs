//! API key management (VERBA-64): the tray entry "API-Keys verwalten…" and the
//! `keys` window.
//!
//! The window shows, per key (Deepgram, Anthropic), whether one is stored in
//! the Keychain and whether an environment variable overrides it, each value
//! **masked here in Rust** — the plain key never reaches the window, and no
//! value is ever logged. The window can replace a key (`keys_set`, the new
//! value goes straight to the Keychain) or delete it (`keys_delete`, after a
//! confirmation in the window). Only the two known keys are accepted; the
//! window names them by id (`deepgram` / `anthropic`), never by storage key.
//!
//! The next dictation uses a changed key without a restart: the Deepgram key
//! is read per dictation, and core's `CleanupService` builds a new Anthropic
//! client when the stored key differs from its cached client's.
//!
//! Like the cost overview, the window is created once (`tauri.conf.json`) and
//! only hidden. Opening it records the frontmost app; closing it (Esc, red
//! button) hands focus back to that app while Verba is still in front, no
//! other Verba window has keyboard focus and the About panel is not open, then
//! hides it — so the next ⌘V never lands in Verba.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// Window label (never `main`: the key prompt hides `main`).
pub const WINDOW: &str = "keys";
/// Tray entry that opens the window.
pub const MENU_ID_OPEN: &str = "keys:open";

const EVENT_OPENED: &str = "keys:opened";

/// Upper bound for a key typed into the window (real keys are < 200 chars).
const MAX_KEY_LEN: usize = 512;
/// Below this length a key is shown fully masked (prefix + last 4 would reveal
/// most of it).
const MIN_LEN_FOR_HINT: usize = 16;

/// A key the window can manage.
struct KeySpec {
    /// Id used by the window.
    id: &'static str,
    /// Keychain entry, = core's storage key.
    storage_key: &'static str,
    /// Environment variables that override the Keychain, in lookup order.
    /// Mirrors `ENV_NAMES` in `src/adapters/envAwareSecretStore.ts` (test-checked).
    env_names: [&'static str; 2],
}

const KEYS: [KeySpec; 2] = [
    KeySpec {
        id: "deepgram",
        storage_key: "verba.deepgramApiKey",
        env_names: ["VERBA_DEEPGRAM_API_KEY", "DEEPGRAM_API_KEY"],
    },
    KeySpec {
        id: "anthropic",
        storage_key: "anthropic-api-key",
        env_names: ["VERBA_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
    },
];

fn spec(id: &str) -> Result<&'static KeySpec, String> {
    KEYS.iter().find(|k| k.id == id).ok_or_else(|| "unknown key".to_string())
}

/// Status of one key, as sent to the window (values masked).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    id: &'static str,
    /// `set`, `unset` or `error` (Keychain unreadable).
    keychain: &'static str,
    keychain_masked: Option<String>,
    keychain_error: Option<String>,
    /// The environment variable that overrides the Keychain, if one is set.
    env_name: Option<&'static str>,
    env_masked: Option<String>,
}

/// Masks a key for display: first 4 and last 4 characters of a long key,
/// only dots for a short one. Never returns the whole value.
fn mask(value: &str) -> String {
    let chars: Vec<char> = value.trim().chars().collect();
    if chars.len() < MIN_LEN_FOR_HINT {
        return "••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

/// Builds the status of one key from its Keychain read and environment lookup.
fn status_of(
    spec: &'static KeySpec,
    keychain: Result<Option<String>, String>,
    env: impl Fn(&str) -> Option<String>,
) -> KeyStatus {
    let (state, keychain_masked, keychain_error) = match keychain {
        Ok(Some(v)) if !v.trim().is_empty() => ("set", Some(mask(&v)), None),
        Ok(_) => ("unset", None, None),
        Err(e) => ("error", None, Some(e)),
    };
    let env_hit = spec.env_names.iter().find_map(|name| env(name).map(|v| (*name, mask(&v))));
    KeyStatus {
        id: spec.id,
        keychain: state,
        keychain_masked,
        keychain_error,
        env_name: env_hit.as_ref().map(|(n, _)| *n),
        env_masked: env_hit.map(|(_, m)| m),
    }
}

/// Validates a key typed into the window. Error codes (no value in them) are
/// mapped to texts by the window.
fn validate(value: &str) -> Result<&str, String> {
    let v = value.trim();
    if v.is_empty() {
        return Err("empty".to_string());
    }
    if v.chars().count() > MAX_KEY_LEN || v.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid".to_string());
    }
    Ok(v)
}

/// Status of both keys. Keychain reads run off the main thread (a Keychain
/// dialog may block them).
#[tauri::command]
pub async fn keys_status() -> Result<Vec<KeyStatus>, String> {
    crate::secret::off_main(|| {
        Ok(KEYS
            .iter()
            .map(|k| {
                let keychain = if crate::secret::read_failure_simulated(k.storage_key) {
                    Err("simulated read failure".to_string())
                } else {
                    crate::secret::get(k.storage_key)
                };
                status_of(k, keychain, |n| crate::env::env_var(n.to_string()))
            })
            .collect())
    })
    .await
}

/// Stores a new value for a key in the Keychain.
#[tauri::command]
pub async fn keys_set(id: String, value: String) -> Result<(), String> {
    let spec = spec(&id)?;
    let value = validate(&value)?.to_string();
    crate::secret::off_main(move || crate::secret::set(spec.storage_key, &value)).await
}

/// Deletes a key from the Keychain (the window asked for confirmation).
#[tauri::command]
pub async fn keys_delete(id: String) -> Result<(), String> {
    let spec = spec(&id)?;
    crate::secret::off_main(move || crate::secret::delete(spec.storage_key)).await
}

/// Closes the window (Esc in the window).
#[tauri::command]
pub async fn keys_close(app: AppHandle) {
    close_window(app).await;
}

#[derive(Default)]
struct KeysWindowState {
    /// pid of the app to hand focus back to when the window closes.
    target: Option<i32>,
}

static STATE: Mutex<KeysWindowState> = Mutex::new(KeysWindowState { target: None });

fn state() -> std::sync::MutexGuard<'static, KeysWindowState> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The hand-back target after the tray opened the window: another app in
/// front becomes the target; with Verba in front (`None`) the earlier one stays.
fn next_target(current: Option<i32>, frontmost: Option<i32>) -> Option<i32> {
    frontmost.or(current)
}

/// Whether closing should hand focus back: there is a target, Verba is still
/// in front (`frontmost_other` = `None`), and the user is not in another Verba
/// window or the About panel.
fn should_hand_back(target: Option<i32>, frontmost_other: Option<i32>, other_verba_window: bool) -> Option<i32> {
    match (target, frontmost_other, other_verba_window) {
        (Some(pid), None, false) => Some(pid),
        _ => None,
    }
}

/// Opens the window (tray). Records the frontmost app *before* showing it.
pub(crate) fn open_window(app: &AppHandle) {
    let frontmost = crate::focus::frontmost_app_pid();
    {
        let mut st = state();
        st.target = next_target(st.target, frontmost);
    }
    match app.get_webview_window(WINDOW) {
        Some(w) => {
            let _ = w.set_title(&crate::i18n::tr("window.keys"));
            if let Err(e) = w.show() {
                eprintln!("[Verba] keys: could not show the window: {e}");
            }
            let _ = w.set_focus();
            // The window reloads the key status on this event.
            if let Err(e) = app.emit_to(WINDOW, EVENT_OPENED, ()) {
                eprintln!("[Verba] keys: could not signal the window: {e}");
            }
        }
        None => eprintln!("[Verba] keys: window `{WINDOW}` is not configured"),
    }
}

/// Hands focus back (see module docs), then hides the window.
pub(crate) async fn close_window(app: AppHandle) {
    let target = state().target.take();
    let closed = tauri::async_runtime::spawn_blocking(move || {
        let other = crate::focus::other_verba_window_focused(&app, &[WINDOW]) || crate::about::panel_open();
        if let Some(pid) = should_hand_back(target, crate::focus::frontmost_app_pid(), other) {
            if !crate::focus::restore_focus_blocking(pid) {
                eprintln!("[Verba] keys: could not hand focus back to pid {pid}");
            }
        }
        if let Some(w) = app.get_webview_window(WINDOW) {
            if let Err(e) = w.hide() {
                eprintln!("[Verba] keys: could not hide the window: {e}");
            }
        }
    })
    .await;
    if let Err(e) = closed {
        eprintln!("[Verba] keys: closing the window failed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: &str = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz-WXYZ";

    #[test]
    fn a_long_key_shows_only_its_first_and_last_four_characters() {
        let m = mask(LONG);
        assert_eq!(m, "sk-a…WXYZ");
        assert!(!m.contains("abcdefgh"));
    }

    #[test]
    fn the_hint_starts_at_sixteen_characters() {
        assert_eq!(mask(&"a".repeat(MIN_LEN_FOR_HINT - 1)), "••••");
        assert_eq!(mask("0123456789abcdef"), "0123…cdef");
    }

    /// The window maps these codes to texts (`errorText` in keysModel.ts).
    #[test]
    fn the_validation_codes_are_the_ones_the_window_maps() {
        let ts = include_str!("../../src/keys/keysModel.ts");
        for code in ["empty", "invalid"] {
            assert!(ts.contains(&format!("message === '{code}'")), "keysModel.ts does not map `{code}`");
        }
    }

    #[test]
    fn a_short_key_is_fully_masked() {
        assert_eq!(mask("short-key-123"), "••••");
        assert_eq!(mask(""), "••••");
    }

    #[test]
    fn masking_counts_characters_not_bytes() {
        assert_eq!(mask("äöüäöüäöüäöüäöüäöü"), "äöüä…üäöü");
    }

    #[test]
    fn status_reports_keychain_and_env_masked() {
        let s = status_of(&KEYS[0], Ok(Some(LONG.into())), |_| None);
        assert_eq!(s.keychain, "set");
        assert_eq!(s.keychain_masked.as_deref(), Some("sk-a…WXYZ"));
        assert_eq!(s.env_name, None);

        let s = status_of(&KEYS[0], Ok(None), |n| (n == "DEEPGRAM_API_KEY").then(|| LONG.to_string()));
        assert_eq!(s.keychain, "unset");
        assert_eq!(s.env_name, Some("DEEPGRAM_API_KEY"));
        assert_eq!(s.env_masked.as_deref(), Some("sk-a…WXYZ"));
    }

    #[test]
    fn the_verba_prefixed_env_name_wins_like_in_the_frontend() {
        let s = status_of(&KEYS[1], Ok(None), |_| Some(LONG.to_string()));
        assert_eq!(s.env_name, Some("VERBA_ANTHROPIC_API_KEY"));
    }

    #[test]
    fn a_blank_keychain_value_counts_as_unset_and_a_read_error_is_reported() {
        assert_eq!(status_of(&KEYS[0], Ok(Some("  ".into())), |_| None).keychain, "unset");
        let s = status_of(&KEYS[1], Err("denied".into()), |_| None);
        assert_eq!(s.keychain, "error");
        assert_eq!(s.keychain_error.as_deref(), Some("denied"));
    }

    #[test]
    fn the_serialized_status_never_contains_the_plain_key() {
        let s = status_of(&KEYS[0], Ok(Some(LONG.into())), |_| Some(LONG.to_string()));
        let json = serde_json::to_string(&s).unwrap();
        assert!(!json.contains(LONG));
        assert!(json.contains("\"keychainMasked\""), "camelCase for the window: {json}");
    }

    #[test]
    fn only_the_two_known_keys_can_be_managed() {
        assert_eq!(spec("deepgram").unwrap().storage_key, "verba.deepgramApiKey");
        assert_eq!(spec("anthropic").unwrap().storage_key, "anthropic-api-key");
        assert!(spec("verba.deepgramApiKey").is_err());
        assert!(spec("openai").is_err());
    }

    #[test]
    fn validation_trims_and_rejects_empty_spaced_or_oversized_keys() {
        assert_eq!(validate("  abc  "), Ok("abc"));
        assert_eq!(validate("   "), Err("empty".into()));
        assert_eq!(validate("ab c"), Err("invalid".into()));
        assert_eq!(validate("ab\u{7}c"), Err("invalid".into()));
        assert_eq!(validate(&"x".repeat(MAX_KEY_LEN + 1)), Err("invalid".into()));
        assert!(validate(&"x".repeat(MAX_KEY_LEN)).is_ok());
    }

    /// The env names and storage keys must match the frontend's lookup
    /// (`ENV_NAMES` in envAwareSecretStore.ts) and env.rs's allowlist, or the
    /// window would report a different source than the one used.
    #[test]
    fn env_names_match_the_frontend_and_the_env_allowlist() {
        let ts = include_str!("../../src/adapters/envAwareSecretStore.ts");
        for k in &KEYS {
            let line = format!(
                "'{}': ['{}', '{}']",
                k.storage_key, k.env_names[0], k.env_names[1]
            );
            assert!(ts.contains(&line), "envAwareSecretStore.ts lacks `{line}`");
            for name in k.env_names {
                assert!(
                    crate::env::env_var_with(name, |_| Some("x".into())).is_some(),
                    "{name} is not on env.rs's allowlist"
                );
            }
        }
    }

    #[test]
    fn a_reopen_from_verba_keeps_the_hand_back_target() {
        assert_eq!(next_target(None, Some(7)), Some(7));
        assert_eq!(next_target(Some(7), None), Some(7));
        assert_eq!(next_target(Some(7), Some(9)), Some(9));
    }

    #[test]
    fn focus_goes_back_only_while_verba_is_in_front_and_alone() {
        assert_eq!(should_hand_back(Some(5), None, false), Some(5));
        assert_eq!(should_hand_back(None, None, false), None);
        assert_eq!(should_hand_back(Some(5), Some(8), false), None);
        assert_eq!(should_hand_back(Some(5), None, true), None);
    }

    #[test]
    fn the_menu_id_is_not_a_config_action() {
        assert!(!MENU_ID_OPEN.starts_with("set"));
    }
}
