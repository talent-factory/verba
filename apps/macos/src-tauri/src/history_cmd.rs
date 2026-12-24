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
//! Anything that goes wrong *after* the window is hidden is reported by a
//! notification from here, never through the hidden WebView.

use crate::i18n::{tr, tr_with};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::history::{Entry, HistoryState, NewEntry};
use crate::paste::PasteOutcome;

/// Window label of the history window (never `main`: the key prompt hides `main`).
pub const WINDOW: &str = "history";
/// Emitted after the history changed (insert, delete, clear) so an open window refreshes.
pub const EVENT_CHANGED: &str = "history:changed";
/// Emitted when the window is opened, so it resets and focuses the search field.
pub const EVENT_OPENED: &str = "history:opened";

/// The re-insert target: the app that was frontmost when the history window
/// was opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReinsertTarget {
    pub pid: i32,
    pub name: Option<String>,
}

/// The current re-insert target (`None` if there was none, or it was Verba).
#[derive(Default)]
pub struct HistoryWindowState(pub Mutex<Option<ReinsertTarget>>);

/// The target after the tray opened the window again. Another app in front
/// becomes the new target; with Verba in front (`None`) an already visible
/// window keeps its target, because the user is just re-opening it.
fn next_target(
    window_visible: bool,
    current: Option<ReinsertTarget>,
    frontmost: Option<ReinsertTarget>,
) -> Option<ReinsertTarget> {
    match frontmost {
        Some(app) => Some(app),
        None if window_visible => current,
        None => None,
    }
}

/// Retention/limits from the macOS config (resolved in `verbaConfig.ts`).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPolicy {
    pub retention_days: u32,
    pub max_entries: u32,
    pub save_audio: bool,
}

/// The app a dictation went to, for the history entry. Always returned, so the
/// Secure Input state is known even without a usable app (Verba itself in
/// front, or an app without a bundle id): then `bundle_id` is `None`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetApp {
    pub bundle_id: Option<String>,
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

/// Bundle id and display name of the frontmost app (both `None` if there is
/// none or it is Verba itself), plus the Secure Event Input state, which is
/// read in every case. Read when recording stops (the controller), only
/// for `secure_input`: the entry names the start target (VERBA-97).
#[tauri::command]
pub async fn frontmost_app_info() -> Result<TargetApp, String> {
    // Off the main thread: read right before `stop_capture`, so a busy main
    // thread must not delay it (the controller also no longer waits for it
    // before stopping the microphone).
    tauri::async_runtime::spawn_blocking(read_frontmost_app)
        .await
        .map_err(|e| e.to_string())
}

fn read_frontmost_app() -> TargetApp {
    use objc2_app_kit::NSWorkspace;
    let secure_input = crate::paste::secure_event_input_enabled();
    let (bundle_id, name) = objc2::rc::autoreleasepool(|_| {
        match NSWorkspace::sharedWorkspace().frontmostApplication() {
            Some(app) if app.processIdentifier() != std::process::id() as i32 => (
                app.bundleIdentifier().map(|b| b.to_string()),
                app.localizedName().map(|n| n.to_string()),
            ),
            _ => (None, None),
        }
    });
    TargetApp { bundle_id, name, secure_input }
}

/// Deletes this dictation's recording when the flow ends (also when no
/// history entry is written: Secure Input, history off, no text), so it does
/// not stay in the cache until the next recording. Only our own recordings in
/// the cache dir are accepted; a missing file is fine (the insert took it).
#[tauri::command]
pub fn discard_capture(app: AppHandle, path: String) {
    let Ok(dir) = app.path().app_cache_dir() else { return };
    if let Some(p) = crate::audio::own_capture_file(&dir, &path) {
        if let Err(e) = std::fs::remove_file(&p) {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[Verba] could not delete the recording {p:?}: {e}");
            }
        }
    }
}

/// Whether an entry may be written now. Secure Event Input means a password
/// field (or Secure Keyboard Entry) is in front: never keep that text,
/// whatever the delivery path was (VERBA-13, N5). Checked here as a second,
/// independent gate next to the controller's check at recording stop.
fn may_store(secure_input_now: bool) -> bool {
    !secure_input_now
}

/// Stores a finished dictation, then applies retention. With
/// `policy.save_audio`, this dictation's recording (`audio_path`) is copied along. Returns
/// `None` (nothing stored, no audio copied) while Secure Event Input is on.
#[tauri::command]
pub async fn history_insert(
    app: AppHandle,
    entry: NewEntry,
    policy: HistoryPolicy,
    audio_path: Option<String>,
) -> Result<Option<i64>, String> {
    // This dictation's own recording (one file per dictation, see
    // `audio::new_capture_path`), never "the latest" one. Deleted below in any case.
    let capture = match (audio_path, app.path().app_cache_dir()) {
        (Some(p), Ok(dir)) => crate::audio::own_capture_file(&dir, &p),
        _ => None,
    };
    if !may_store(crate::paste::secure_event_input_enabled()) {
        if let Some(p) = capture {
            let _ = std::fs::remove_file(p);
        }
        return Ok(None);
    }
    let handle = app.clone();
    let id = tauri::async_runtime::spawn_blocking(move || {
        let audio = if policy.save_audio { capture.as_deref() } else { None };
        let result = history_state(&handle).and_then(|state| {
            state.with(|db| {
                let id = db.insert(&entry, audio)?;
                if let Err(e) = db.prune(now_ms(), policy.retention_days, policy.max_entries) {
                    eprintln!("[Verba] history: prune after insert failed: {e}");
                }
                Ok(id)
            })
        });
        if let Some(p) = capture {
            let _ = std::fs::remove_file(p);
        }
        result
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(Some(id))
}

/// Runs `f` on the store off the main thread: the store's mutex and SQLite's
/// busy timeout (a reader can pin the WAL for up to 2s) must never block the
/// UI thread, which plain sync commands run on.
async fn on_store<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&HistoryState) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || f(&*history_state(&handle)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn history_search(app: AppHandle, query: String, limit: u32, offset: u32) -> Result<Vec<Entry>, String> {
    on_store(&app, move |s| s.with(|db| db.search(&query, limit, offset))).await
}

#[tauri::command]
pub async fn history_delete(app: AppHandle, id: i64) -> Result<bool, String> {
    let deleted = on_store(&app, move |s| s.with(|db| db.delete(id))).await?;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(deleted)
}

/// Applies retention now (startup, after a config change).
#[tauri::command]
pub async fn history_prune(app: AppHandle, policy: HistoryPolicy) -> Result<usize, String> {
    on_store(&app, move |s| s.with(|db| db.prune(now_ms(), policy.retention_days, policy.max_entries))).await
}

/// Deletes the whole history: entries, database files and stored audio.
#[tauri::command]
pub async fn history_clear(app: AppHandle) -> Result<(), String> {
    let result = on_store(&app, |s| s.clear_all()).await;
    // Also after a failure: the list may have changed (store reopened).
    let _ = app.emit(EVENT_CHANGED, ());
    result
}

/// Deletes every stored recording, keeps the text.
#[tauri::command]
pub async fn history_delete_audio(app: AppHandle) -> Result<(), String> {
    on_store(&app, |s| s.with(|db| db.delete_all_audio())).await?;
    let _ = app.emit(EVENT_CHANGED, ());
    Ok(())
}

fn cleaned_text_of(app: &AppHandle, id: i64) -> Result<String, String> {
    history_state(app)?
        .with(|db| db.get(id))?
        .map(|e| e.cleaned_text)
        .ok_or_else(|| format!("history entry {id} not found"))
}

/// The newest entry, `None` for an empty history (VERBA-69, `paste_last.rs`).
pub(crate) fn latest_entry(app: &AppHandle) -> Result<Option<Entry>, String> {
    Ok(history_state(app)?.with(|db| db.search("", 1, 0))?.into_iter().next())
}

fn copy_to_clipboard(text: &str) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text))
        .map_err(|e| format!("could not write the clipboard: {e}"))
}

/// Copies an entry's cleaned text to the clipboard.
#[tauri::command]
pub async fn history_copy(app: AppHandle, id: i64) -> Result<(), String> {
    let text = on_store(&app, move |s| {
        s.with(|db| db.get(id))?.map(|e| e.cleaned_text).ok_or_else(|| format!("history entry {id} not found"))
    })
    .await?;
    copy_to_clipboard(&text)
}

/// Display name of the current re-insert target, for the window's button.
#[tauri::command]
pub fn history_target_app(state: tauri::State<HistoryWindowState>) -> Option<String> {
    state.0.lock().ok().and_then(|g| g.as_ref().and_then(|t| t.name.clone()))
}

/// What [`history_reinsert`] did.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReinsertOutcome {
    /// Focus handed back, window hidden, text pasted.
    Pasted,
    /// Focus handed back, window hidden; Secure Input blocked ⌘V, text on the
    /// clipboard. Reported by a notification.
    SecureInput,
    /// Focus handed back, window hidden; the paste failed. The text was put on
    /// the clipboard if possible. Reported by a notification.
    PasteFailed,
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
    /// A system notification: the only channel once the window is hidden.
    fn notify(&mut self, body: &str);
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
    // From here on the window is hidden: report through notifications only.
    match ports.paste(text) {
        Ok(PasteOutcome::Pasted) => Ok(ReinsertOutcome::Pasted),
        Ok(PasteOutcome::SecureInput) => {
            ports.notify(&tr("history.notifySecureInput"));
            Ok(ReinsertOutcome::SecureInput)
        }
        // A Verba tray menu was open at paste time and focus moved (VERBA-46):
        // the text is already on the clipboard. Same for a Verba window that
        // came to the front after the hand-back (VERBA-10).
        Ok(PasteOutcome::FocusChanged | PasteOutcome::VerbaFrontmost) => {
            ports.notify(&tr("history.notifyFocusChanged"));
            Ok(ReinsertOutcome::FocusLost)
        }
        Err(e) => {
            eprintln!("[Verba] history: re-insert paste failed: {e}");
            let msg = match ports.copy(text) {
                Ok(()) => tr("history.notifyPasteFailed"),
                Err(copy_err) => tr_with("history.notifyPasteAndCopyFailed", &[("error", &e), ("copyError", &copy_err)]),
            };
            ports.notify(&msg);
            Ok(ReinsertOutcome::PasteFailed)
        }
    }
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
    fn notify(&mut self, body: &str) {
        if let Err(e) = self.app.notification().builder().title("Verba").body(body).show() {
            eprintln!("[Verba] history: notification failed: {e}");
        }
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
        .and_then(|s| s.0.lock().ok().and_then(|g| g.as_ref().map(|t| t.pid)))
}

/// The frontmost app as a re-insert target, `None` if there is none or it is Verba.
fn frontmost_target() -> Option<ReinsertTarget> {
    let pid = crate::focus::frontmost_app_pid()?;
    use objc2_app_kit::NSRunningApplication;
    let name = objc2::rc::autoreleasepool(|_| {
        NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .and_then(|a| a.localizedName())
            .map(|n| n.to_string())
    });
    Some(ReinsertTarget { pid, name })
}

/// Pastes an entry's cleaned text into the app that was frontmost when the
/// history window was opened (see module docs for the order of steps).
#[tauri::command]
pub async fn history_reinsert(app: AppHandle, id: i64) -> Result<ReinsertOutcome, String> {
    let handle = app.clone();
    let text = tauri::async_runtime::spawn_blocking(move || cleaned_text_of(&handle, id))
        .await
        .map_err(|e| e.to_string())??;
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
/// showing it: that is where a re-insert goes (see [`next_target`]).
pub(crate) fn open_window(app: &AppHandle) {
    let window = app.get_webview_window(WINDOW);
    let visible = window.as_ref().and_then(|w| w.is_visible().ok()).unwrap_or(false);
    let frontmost = frontmost_target();
    if let Some(state) = app.try_state::<HistoryWindowState>() {
        if let Ok(mut g) = state.0.lock() {
            *g = next_target(visible, g.take(), frontmost);
        }
    }
    match window {
        Some(w) => {
            // Title in the interface language (VERBA-50; tauri.conf.json has the German default).
            let _ = w.set_title(&crate::i18n::tr("window.history"));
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
        copy_fails: bool,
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
            if self.copy_fails { Err("no clipboard".into()) } else { Ok(()) }
        }
        fn notify(&mut self, body: &str) {
            self.calls.push(format!("notify:{body}"));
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
    fn secure_input_after_hiding_is_notified() {
        let mut f = Fake { paste_result: Some(PasteOutcome::SecureInput), ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(1)).unwrap(), ReinsertOutcome::SecureInput);
        assert_eq!(f.calls.last().unwrap(), &format!("notify:{}", tr("history.notifySecureInput")));
    }

    #[test]
    fn a_paste_error_after_hiding_copies_and_notifies() {
        let mut f = Fake { paste_result: None, ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(1)).unwrap(), ReinsertOutcome::PasteFailed);
        assert_eq!(&f.calls[..4], ["ax", "restore:1", "hide", "paste:hi"]);
        assert_eq!(f.calls[4], "copy:hi");
        assert!(f.calls[5].starts_with("notify:Einfügen fehlgeschlagen – Text liegt in der Zwischenablage"));
    }

    #[test]
    fn a_paste_and_copy_error_after_hiding_still_notifies() {
        let mut f = Fake { paste_result: None, copy_fails: true, ..ready() };
        assert_eq!(reinsert(&mut f, "hi", Some(1)).unwrap(), ReinsertOutcome::PasteFailed);
        assert!(f.calls.last().unwrap().contains("auch Kopieren ging nicht"));
    }

    fn target(pid: i32, name: &str) -> Option<ReinsertTarget> {
        Some(ReinsertTarget { pid, name: Some(name.into()) })
    }

    #[test]
    fn reopening_a_visible_window_from_verba_keeps_the_target() {
        assert_eq!(next_target(true, target(1, "TextEdit"), None), target(1, "TextEdit"));
    }

    #[test]
    fn another_app_in_front_becomes_the_new_target() {
        assert_eq!(next_target(true, target(1, "TextEdit"), target(2, "Slack")), target(2, "Slack"));
        assert_eq!(next_target(false, target(1, "TextEdit"), target(2, "Slack")), target(2, "Slack"));
    }

    #[test]
    fn opening_a_hidden_window_from_verba_has_no_target() {
        assert_eq!(next_target(false, target(1, "TextEdit"), None), None);
    }

    #[test]
    fn nothing_is_stored_while_secure_input_is_on() {
        assert!(!may_store(true));
        assert!(may_store(false));
    }

    #[test]
    fn target_app_serializes_the_secure_input_flag() {
        let t = TargetApp { bundle_id: Some("com.apple.Terminal".into()), name: None, secure_input: true };
        assert_eq!(
            serde_json::to_string(&t).unwrap(),
            r#"{"bundleId":"com.apple.Terminal","name":null,"secureInput":true}"#
        );
        let none = TargetApp { bundle_id: None, name: None, secure_input: true };
        assert_eq!(serde_json::to_string(&none).unwrap(), r#"{"bundleId":null,"name":null,"secureInput":true}"#);
    }

    #[test]
    fn outcomes_serialize_kebab_case() {
        assert_eq!(serde_json::to_string(&ReinsertOutcome::FocusLost).unwrap(), "\"focus-lost\"");
        assert_eq!(serde_json::to_string(&ReinsertOutcome::PasteFailed).unwrap(), "\"paste-failed\"");
        assert_eq!(serde_json::to_string(&ReinsertOutcome::NeedsAccessibility).unwrap(), "\"needs-accessibility\"");
    }

    #[test]
    fn policy_deserializes_from_camel_case() {
        let p: HistoryPolicy =
            serde_json::from_str(r#"{"retentionDays":90,"maxEntries":5000,"saveAudio":false}"#).unwrap();
        assert_eq!((p.retention_days, p.max_entries, p.save_audio), (90, 5000, false));
    }
}
