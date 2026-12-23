//! API cost overview (VERBA-51): the tray info line, the tray entry and the
//! `costs` window.
//!
//! The main WebView owns the cost records (`@verba/core`'s `CostTracker` on
//! `store.json`) and publishes a snapshot here after every change
//! (`costs_publish`). Rust keeps the last one: the tray line is rebuilt from
//! it, and the `costs` window reads it (`costs_snapshot`) instead of asking the
//! hidden main WebView, which may answer late outside a dictation. A reset or a
//! refresh from the window goes to the main WebView as an event
//! (`costs:reset-requested` / `costs:refresh-requested`); its new snapshot
//! comes back through `costs_publish`, which emits `costs:changed`.
//!
//! The window is created once (`tauri.conf.json`) and only hidden. Opening it
//! records the frontmost app; closing it (Esc, red button) hands focus back to
//! that app — but only while Verba is still in front, no other Verba window
//! (history, key form) has keyboard focus and the About panel is not open —
//! then hides it. A Verba window merely left open behind other apps does not
//! block the hand-back (it would keep the next ⌘V in Verba). Nothing is ever
//! pasted from this window, so it cannot break a ⌘V.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

/// Window label (never `main`: the key prompt hides `main`).
pub const WINDOW: &str = "costs";
/// Tray entry that opens the window.
pub const MENU_ID_OPEN: &str = "costs:open";
/// The disabled tray info line (never an action).
pub const MENU_ID_INFO: &str = "costs:info";

const EVENT_CHANGED: &str = "costs:changed";
const EVENT_OPENED: &str = "costs:opened";
const EVENT_RESET_REQUESTED: &str = "costs:reset-requested";
const EVENT_REFRESH_REQUESTED: &str = "costs:refresh-requested";

/// Heartbeats after a request to the hidden main WebView: they wake the event
/// loop so its reply (`costs_publish`) is delivered promptly, as during a
/// dictation (see heartbeat.rs).
const WAKE_TICKS: u32 = 10;
const WAKE_TICK: Duration = Duration::from_millis(200);

#[derive(Default)]
struct CostsState {
    /// The last published snapshot (opaque to Rust; built by `costModel.ts`).
    snapshot: Option<Value>,
    /// The tray info line of that snapshot.
    tray_line: Option<String>,
    /// pid of the app to hand focus back to when the window closes.
    target: Option<i32>,
}

static STATE: Mutex<CostsState> = Mutex::new(CostsState { snapshot: None, tray_line: None, target: None });

fn state() -> std::sync::MutexGuard<'static, CostsState> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The tray info line, `None` until the main WebView published one.
pub fn tray_line() -> Option<String> {
    state().tray_line.clone()
}

/// Stores a snapshot. Returns whether the tray line changed (menu rebuild needed).
fn store_snapshot(st: &mut CostsState, snapshot: Value, tray_line: String) -> bool {
    st.snapshot = Some(snapshot);
    let changed = st.tray_line.as_deref() != Some(tray_line.as_str());
    st.tray_line = Some(tray_line);
    changed
}

/// The main WebView publishes the current snapshot (after startup, every
/// tracked cost, a reset, and on request).
#[tauri::command]
pub fn costs_publish(app: AppHandle, snapshot: Value, tray_line: String) {
    let changed = store_snapshot(&mut state(), snapshot, tray_line);
    if changed {
        crate::menu::rebuild_menu(&app);
    }
    let _ = app.emit_to(WINDOW, EVENT_CHANGED, ());
}

/// The last snapshot, for the `costs` window (`null` before the first publish).
#[tauri::command]
pub fn costs_snapshot() -> Option<Value> {
    state().snapshot.clone()
}

/// The window's "Zurücksetzen" (after its confirmation): the main WebView,
/// which owns the records, deletes them and publishes the empty snapshot.
#[tauri::command]
pub fn costs_reset(app: AppHandle) -> Result<(), String> {
    app.emit_to("main", EVENT_RESET_REQUESTED, ()).map_err(|e| e.to_string())?;
    wake_main(&app);
    Ok(())
}

/// Closes the window (Esc in the window).
#[tauri::command]
pub async fn costs_close(app: AppHandle) {
    close_window(app).await;
}

/// A few heartbeats so the hidden main WebView handles a request (or an IPC
/// reply, `capture_target`) promptly.
pub(crate) fn wake_main(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        for _ in 0..WAKE_TICKS {
            let _ = app.emit("verba:heartbeat", ());
            std::thread::sleep(WAKE_TICK);
        }
    });
}

/// The hand-back target after the tray opened the window: another app in
/// front becomes the target; with Verba in front (`None`, e.g. the window is
/// already open and focused) the earlier target stays.
pub(crate) fn next_target(current: Option<i32>, frontmost: Option<i32>) -> Option<i32> {
    frontmost.or(current)
}

/// Whether closing should hand focus back: there is a target, Verba is still
/// in front (`frontmost_other` = `None`), and the user is not in another Verba
/// window or the About panel.
pub(crate) fn should_hand_back(target: Option<i32>, frontmost_other: Option<i32>, other_verba_window: bool) -> Option<i32> {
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
    // Recompute in the main WebView (e.g. a month that ended while Verba ran).
    if app.emit_to("main", EVENT_REFRESH_REQUESTED, ()).is_ok() {
        wake_main(app);
    }
    match app.get_webview_window(WINDOW) {
        Some(w) => {
            // Title in the interface language (VERBA-50; tauri.conf.json has the German default).
            let _ = w.set_title(&crate::i18n::tr("window.costs"));
            let _ = w.show();
            let _ = w.set_focus();
            let _ = app.emit_to(WINDOW, EVENT_OPENED, ());
        }
        None => eprintln!("[Verba] costs: window `{WINDOW}` is not configured"),
    }
}

/// Hands focus back (see module docs), then hides the window.
pub(crate) async fn close_window(app: AppHandle) {
    let target = state().target.take();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let other = crate::focus::other_verba_window_focused(&app, &[WINDOW]) || crate::about::panel_open();
        if let Some(pid) = should_hand_back(target, crate::focus::frontmost_app_pid(), other) {
            if !crate::focus::restore_focus_blocking(pid) {
                eprintln!("[Verba] costs: could not hand focus back to pid {pid}");
            }
        }
        if let Some(w) = app.get_webview_window(WINDOW) {
            if let Err(e) = w.hide() {
                eprintln!("[Verba] costs: could not hide the window: {e}");
            }
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_new_tray_line_asks_for_a_menu_rebuild_an_equal_one_does_not() {
        let mut st = CostsState::default();
        assert!(store_snapshot(&mut st, json!({"a": 1}), "Kosten: A".into()));
        assert!(!store_snapshot(&mut st, json!({"a": 2}), "Kosten: A".into()));
        assert_eq!(st.snapshot, Some(json!({"a": 2})), "the snapshot is always replaced");
        assert!(store_snapshot(&mut st, json!({}), "Kosten: B".into()));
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
        assert_eq!(should_hand_back(None, None, false), None, "no target");
        assert_eq!(should_hand_back(Some(5), Some(8), false), None, "the user already switched apps");
        assert_eq!(should_hand_back(Some(5), None, true), None, "another Verba window is open");
    }

    #[test]
    fn the_menu_ids_are_not_config_actions() {
        assert!(!MENU_ID_OPEN.starts_with("set"));
        assert!(!MENU_ID_INFO.starts_with("set"));
        assert_ne!(MENU_ID_OPEN, MENU_ID_INFO);
    }
}
