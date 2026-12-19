//! Tauri side of the dictation history (VERBA-13): IPC commands over
//! [`crate::history`], the `history` window, and re-inserting an entry.
//!
//! **Re-insert is one native command** ([`history_reinsert`]), not a JS
//! sequence: the history window must give focus back to the app that was
//! frontmost when it was opened *before* it hides (macOS 14+ activation is
//! cooperative, same order as `KeyPromptCoordinator.handBackFocus`), and only
//! then may ⌘V fire. Doing that from a WebView that is about to be hidden would
//! depend on its throttled IPC (see heartbeat.rs). If focus cannot be handed
//! back, nothing is pasted: the text goes to the clipboard and the window stays.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::history::{Entry, HistoryState, NewEntry};
use crate::paste::PasteOutcome;

/// Window label of the history window (never `main`: the key prompt hides `main`).
pub const WINDOW: &str = "history";
/// Emitted after the history changed (insert, delete, clear) so an open window refreshes.
pub const EVENT_CHANGED: &str = "history:changed";
/// Emitted when the window is opened, so it resets and focuses the search field.
pub const EVENT_OPENED: &str = "history:opened";

/// The app that was frontmost when the history window was opened: the
/// re-insert target (`None` if there was none, or it was Verba itself).
#[derive(Default)]
pub struct HistoryWindowState(pub Mutex<Option<i32>>);

/// Retention/limits from the macOS config (resolved in `verbaConfig.ts`).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPolicy {
    pub retention_days: u32,
    pub max_entries: u32,
    pub save_audio: bool,
}

/// The app a dictation went to, for the history entry.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetApp {
    pub bundle_id: String,
    pub name: Option<String>,
    /// Secure Event Input was on when the app was read (often a password
    /// field): the controller then keeps no history entry for this dictation.
    pub secure_input: bool,
}

/// The managed store; an error (not a panic) if setup has not managed it yet.
fn history_state(app: &AppHandle) -> Result<tauri::State<'_, HistoryState>, String> {
    app.try_state::<HistoryState>().ok_or_else(|| "history is not initialized".to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Bundle id and display name of the frontmost app, or `None` if there is
/// none or it is Verba itself. Read when recording stops (the controller),
/// while the user's app is still in front.
#[tauri::command]
pub fn frontmost_app_info() -> Option<TargetApp> {
    use objc2_app_kit::NSWorkspace;
    objc2::rc::autoreleasepool(|_| {
        let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        if app.processIdentifier() == std::process::id() as i32 {
            return None;
        }
        let bundle_id = app.bundleIdentifier()?.to_string();
        let name = app.localizedName().map(|n| n.to_string());
        let secure_input = crate::paste::secure_event_input_enabled();
        Some(TargetApp { bundle_id, name, secure_input })
    })
}

/// Whether an entry may be written now. Secure Event Input means a password
/// field (or Secure Keyboard Entry) is in front: never keep that text,
/// whatever the delivery path was (VERBA-13, N5). Checked here as a second,
/// independent gate next to the controller's check at recording stop.
fn may_store(secure_input_now: bool) -> bool {
    !secure_input_now
}

/// Stores a finished dictation, then applies retention. With
/// `policy.save_audio`, the current capture WAV is copied along. Returns
/// `None` (nothing stored, no audio copied) while Secure Event Input is on.
#[tauri::command]
pub async fn history_insert(
    app: AppHandle,
    entry: NewEntry,
    policy: HistoryPolicy,
) -> Result<Option<i64>, String> {
    if !may_store(crate::paste::secure_event_input_enabled()) {
        return Ok(None);
    }
    let audio = if policy.save_audio { crate::audio::capture_wav_path(&app).ok() } else { None };
    let handle = app.clone();
    let id = tauri::async_runtime::spawn_blocking(move || {
        history_state(&handle)?.with(|db| {
            let id = db.insert(&entry, audio.as_deref())?;
            if let Err(e) = db.prune(now_ms(), policy.retention_days, policy.max_entries) {
                eprintln!("[Verba] history: prune after insert failed: {e}");
            }
            Ok(id)
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(Some(id))
}

#[tauri::command]
pub fn history_search(
    state: tauri::State<HistoryState>,
    query: String,
    limit: u32,
    offset: u32,
) -> Result<Vec<Entry>, String> {
    state.with(|db| db.search(&query, limit, offset))
}

#[tauri::command]
pub fn history_delete(app: AppHandle, state: tauri::State<HistoryState>, id: i64) -> Result<bool, String> {
    let deleted = state.with(|db| db.delete(id))?;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(deleted)
}

/// Applies retention now (startup, after a config change).
#[tauri::command]
pub fn history_prune(state: tauri::State<HistoryState>, policy: HistoryPolicy) -> Result<usize, String> {
    state.with(|db| db.prune(now_ms(), policy.retention_days, policy.max_entries))
}

/// Deletes the whole history: entries, database files and stored audio.
#[tauri::command]
pub fn history_clear(app: AppHandle, state: tauri::State<HistoryState>) -> Result<(), String> {
    state.clear_all()?;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(())
}

/// Deletes every stored recording, keeps the text.
#[tauri::command]
pub fn history_delete_audio(app: AppHandle, state: tauri::State<HistoryState>) -> Result<(), String> {
    state.with(|db| db.delete_all_audio())?;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(())
}

fn cleaned_text_of(app: &AppHandle, id: i64) -> Result<String, String> {
    history_state(app)?
        .with(|db| db.get(id))?
        .map(|e| e.cleaned_text)
        .ok_or_else(|| format!("history entry {id} not found"))
}

fn copy_to_clipboard(text: &str) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text))
        .map_err(|e| format!("could not write the clipboard: {e}"))
}

/// Copies an entry's cleaned text to the clipboard.
#[tauri::command]
pub fn history_copy(app: AppHandle, id: i64) -> Result<(), String> {
    copy_to_clipboard(&cleaned_text_of(&app, id)?)
}

/// What [`history_reinsert`] did.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReinsertOutcome {
    /// Focus handed back, window hidden, text pasted.
    Pasted,
    /// Focus handed back, window hidden; Secure Input blocked ⌘V, text on the clipboard.
    SecureInput,
    /// No target app known: copied, window stays.
    Copied,
    /// No Accessibility permission: copied, window stays.
    NeedsAccessibility,
    /// Focus could not be handed back: copied, nothing pasted, window stays.
    FocusLost,
}

/// Host primitives of the re-insert sequence, injected for tests.
pub(crate) trait ReinsertPorts {
    fn has_accessibility(&mut self) -> bool;
    fn restore_focus(&mut self, pid: i32) -> bool;
    fn hide_window(&mut self);
    fn paste(&mut self, text: &str) -> Result<PasteOutcome, String>;
    fn copy(&mut self, text: &str) -> Result<(), String>;
}

/// The re-insert sequence: never ⌘V unless the target app is really in front.
pub(crate) fn reinsert(
    ports: &mut impl ReinsertPorts,
    text: &str,
    target: Option<i32>,
) -> Result<ReinsertOutcome, String> {
    let Some(pid) = target else {
        ports.copy(text)?;
        return Ok(ReinsertOutcome::Copied);
    };
    if !ports.has_accessibility() {
        ports.copy(text)?;
        return Ok(ReinsertOutcome::NeedsAccessibility);
    }
    // Hand focus over while Verba is still active, *then* hide (macOS 14+).
    if !ports.restore_focus(pid) {
        ports.copy(text)?;
        return Ok(ReinsertOutcome::FocusLost);
    }
    ports.hide_window();
    Ok(match ports.paste(text)? {
        PasteOutcome::Pasted => ReinsertOutcome::Pasted,
        PasteOutcome::SecureInput => ReinsertOutcome::SecureInput,
    })
}

struct NativeReinsert<'a> {
    app: &'a AppHandle,
}

impl ReinsertPorts for NativeReinsert<'_> {
    fn has_accessibility(&mut self) -> bool {
        crate::paste::has_accessibility_permission()
    }
    fn restore_focus(&mut self, pid: i32) -> bool {
        crate::focus::restore_focus_blocking(pid)
    }
    fn hide_window(&mut self) {
        hide_window(self.app);
    }
    fn paste(&mut self, text: &str) -> Result<PasteOutcome, String> {
        crate::paste::paste_text_blocking(text)
    }
    fn copy(&mut self, text: &str) -> Result<(), String> {
        copy_to_clipboard(text)
    }
}

fn hide_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(WINDOW) {
        if let Err(e) = w.hide() {
            eprintln!("[Verba] history: could not hide the window: {e}");
        }
    }
}

fn target_pid(app: &AppHandle) -> Option<i32> {
    app.try_state::<HistoryWindowState>()
        .and_then(|s| s.0.lock().ok().and_then(|g| *g))
}

/// Pastes an entry's cleaned text into the app that was frontmost when the
/// history window was opened (see module docs for the order of steps).
#[tauri::command]
pub async fn history_reinsert(app: AppHandle, id: i64) -> Result<ReinsertOutcome, String> {
    let text = cleaned_text_of(&app, id)?;
    let target = target_pid(&app);
    tauri::async_runtime::spawn_blocking(move || reinsert(&mut NativeReinsert { app: &app }, &text, target))
        .await
        .map_err(|e| e.to_string())?
}

/// Closes the window: focus back to the app it was opened from, then hide.
#[tauri::command]
pub async fn history_close(app: AppHandle) {
    close_window(app).await;
}

pub(crate) async fn close_window(app: AppHandle) {
    let target = target_pid(&app);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Some(pid) = target {
            crate::focus::restore_focus_blocking(pid);
        }
        hide_window(&app);
    })
    .await;
}

/// Opens the history window (tray). Records the frontmost app *before*
/// showing it: that is where a re-insert goes.
pub(crate) fn open_window(app: &AppHandle) {
    let pid = crate::focus::frontmost_app_pid();
    if let Some(state) = app.try_state::<HistoryWindowState>() {
        if let Ok(mut g) = state.0.lock() {
            *g = pid;
        }
    }
    match app.get_webview_window(WINDOW) {
        Some(w) => {
            let _ = w.show();
            let _ = w.set_focus();
            let _ = app.emit_to(WINDOW, EVENT_OPENED, ());
        }
        None => eprintln!("[Verba] history: window `{WINDOW}` is not configured"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        accessibility: bool,
        restore_ok: bool,
        paste_result: Option<PasteOutcome>,
        calls: Vec<String>,
    }

    impl ReinsertPorts for Fake {
        fn has_accessibility(&mut self) -> bool {
            self.calls.push("ax".into());
            self.accessibility
        }
        fn restore_focus(&mut self, pid: i32) -> bool {
            self.calls.push(format!("restore:{pid}"));
            self.restore_ok
        }
        fn hide_window(&mut self) {
            self.calls.push("hide".into());
        }
        fn paste(&mut self, text: &str) -> Result<PasteOutcome, String> {
            self.calls.push(format!("paste:{text}"));
            self.paste_result.take().ok_or_else(|| "boom".to_string())
        }
        fn copy(&mut self, text: &str) -> Result<(), String> {
            self.calls.push(format!("copy:{text}"));
            Ok(())
        }
    }

    fn ready() -> Fake {
        Fake { accessibility: true, restore_ok: true, paste_result: Some(PasteOutcome::Pasted), ..Fake::default() }
    }

    #[test]
    fn restores_focus_then_hides_then_pastes() {
        let mut f = ready();
        assert_eq!(reinsert(&mut f, "hi", Some(42)).unwrap(), ReinsertOutcome::Pasted);
        assert_eq!(f.calls, vec!["ax", "restore:42", "hide", "paste:hi"]);
    }

    #[test]
    fn focus_lost_copies_and_never_pastes_or_hides() {
        let mut f = Fake { restore_ok: false, ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(42)).unwrap(), ReinsertOutcome::FocusLost);
        assert_eq!(f.calls, vec!["ax", "restore:42", "copy:hi"]);
    }

    #[test]
    fn no_target_only_copies() {
        let mut f = ready();
        assert_eq!(reinsert(&mut f, "hi", None).unwrap(), ReinsertOutcome::Copied);
        assert_eq!(f.calls, vec!["copy:hi"]);
    }

    #[test]
    fn no_accessibility_only_copies() {
        let mut f = Fake { accessibility: false, ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(1)).unwrap(), ReinsertOutcome::NeedsAccessibility);
        assert_eq!(f.calls, vec!["ax", "copy:hi"]);
    }

    #[test]
    fn secure_input_is_reported() {
        let mut f = Fake { paste_result: Some(PasteOutcome::SecureInput), ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(1)).unwrap(), ReinsertOutcome::SecureInput);
    }

    #[test]
    fn paste_error_propagates() {
        let mut f = Fake { paste_result: None, ..ready() };
        assert!(reinsert(&mut f, "hi", Some(1)).is_err());
    }

    #[test]
    fn nothing_is_stored_while_secure_input_is_on() {
        assert!(!may_store(true));
        assert!(may_store(false));
    }

    #[test]
    fn target_app_serializes_the_secure_input_flag() {
        let t = TargetApp { bundle_id: "com.apple.Terminal".into(), name: None, secure_input: true };
        assert_eq!(
            serde_json::to_string(&t).unwrap(),
            r#"{"bundleId":"com.apple.Terminal","name":null,"secureInput":true}"#
        );
    }

    #[test]
    fn outcomes_serialize_kebab_case() {
        assert_eq!(serde_json::to_string(&ReinsertOutcome::FocusLost).unwrap(), "\"focus-lost\"");
        assert_eq!(serde_json::to_string(&ReinsertOutcome::NeedsAccessibility).unwrap(), "\"needs-accessibility\"");
    }

    #[test]
    fn policy_deserializes_from_camel_case() {
        let p: HistoryPolicy =
            serde_json::from_str(r#"{"retentionDays":90,"maxEntries":5000,"saveAudio":false}"#).unwrap();
        assert_eq!((p.retention_days, p.max_entries, p.save_audio), (90, 5000, false));
    }
}
