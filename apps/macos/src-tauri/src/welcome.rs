//! "Getting started" window (VERBA-10): explains the three macOS permissions
//! (Microphone, Input Monitoring, Accessibility) once, on the first launch,
//! and again from the tray.
//!
//! Shown automatically only when the marker file `welcome-shown` is missing in
//! the app data dir; the marker is written once the window is shown (not when
//! it could not be created), so a crash or quit while it is open does not
//! bring it back on every launch. Users of an earlier build have no marker and
//! see it once after updating — intended, the permissions change with the
//! signature anyway.
//!
//! The window never triggers a system prompt (VERBA-36 rule): it shows the
//! passive grant status from `permissions::check()` and offers deep links to
//! System Settings. The microphone has no passive check here; macOS asks on
//! the first recording, so the window only explains it.
//!
//! Focus follows the `costs` window (VERBA-51): it is created in Rust (not in
//! `tauri.conf.json`), only hidden on close, and closing hands focus back to
//! the app that was in front when it opened — only while Verba is still in
//! front and no other Verba window has keyboard focus — so a later ⌘V never
//! lands in Verba.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// Window label (never `main`: the key prompt hides `main`).
pub const WINDOW: &str = "welcome";
/// Tray entry that reopens the window.
pub const MENU_ID: &str = "welcome:open";
const MARKER: &str = "welcome-shown";
const EVENT_OPENED: &str = "welcome:opened";

/// pid of the app to hand focus back to when the window closes.
static TARGET: Mutex<Option<i32>> = Mutex::new(None);

/// Grants as shown in the window (camelCase for the WebView).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WelcomeStatus {
    input_monitoring: bool,
    accessibility: bool,
}

/// Which pane a button in the window opens.
fn pane_url(pane: &str) -> Option<&'static str> {
    match pane {
        "microphone" => Some(MICROPHONE_SETTINGS_URL),
        "input-monitoring" => Some(crate::permissions::INPUT_MONITORING_SETTINGS_URL),
        "accessibility" => Some(crate::paste::ACCESSIBILITY_SETTINGS_URL),
        _ => None,
    }
}

/// System Settings → Privacy & Security → Microphone.
const MICROPHONE_SETTINGS_URL: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

/// Whether the window should open by itself at this launch.
fn first_launch(marker: Option<&Path>) -> bool {
    match marker {
        Some(path) => !path.exists(),
        // No app data dir: better never than on every launch.
        None => false,
    }
}

fn marker_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(MARKER))
}

fn write_marker(path: &Path) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = std::fs::write(path, b"") {
        eprintln!("[Verba] welcome: could not write {}: {e}", path.display());
    }
}

/// Called once at startup: opens the window on the first launch.
pub fn show_on_first_launch(app: &AppHandle) {
    let marker = marker_path(app);
    if first_launch(marker.as_deref()) && open_window(app) {
        if let Some(path) = marker {
            write_marker(&path);
        }
    }
}

/// Same rule as the cost window: another app in front becomes the target,
/// with Verba in front the earlier target stays.
fn next_target(current: Option<i32>, frontmost: Option<i32>) -> Option<i32> {
    frontmost.or(current)
}

/// Opens (creating on first use) and focuses the window. Returns whether it
/// is on screen.
pub(crate) fn open_window(app: &AppHandle) -> bool {
    let frontmost = crate::focus::frontmost_app_pid();
    {
        let mut target = TARGET.lock().unwrap_or_else(|e| e.into_inner());
        *target = next_target(*target, frontmost);
    }
    let title = crate::i18n::tr("window.welcome");
    let window = match app.get_webview_window(WINDOW) {
        Some(w) => w,
        None => match WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("welcome.html".into()))
            .title(&title)
            .inner_size(560.0, 560.0)
            .min_inner_size(440.0, 420.0)
            .resizable(true)
            .visible(false)
            .build()
        {
            Ok(w) => w,
            Err(e) => {
                eprintln!("[Verba] welcome: could not create window: {e}");
                return false;
            }
        },
    };
    let _ = window.set_title(&title);
    let _ = window.center();
    if let Err(e) = window.show() {
        eprintln!("[Verba] welcome: could not show window: {e}");
        return false;
    }
    if let Err(e) = window.set_focus() {
        eprintln!("[Verba] welcome: could not focus window: {e}");
    }
    let _ = app.emit_to(WINDOW, EVENT_OPENED, ());
    true
}

/// Hands focus back (see module docs), then hides the window.
pub(crate) async fn close_window(app: AppHandle) {
    let target = TARGET.lock().unwrap_or_else(|e| e.into_inner()).take();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let other = crate::focus::other_verba_window_focused(&app, &[WINDOW]) || crate::about::panel_open();
        let in_front = crate::focus::frontmost_app_pid();
        if let (Some(pid), None, false) = (target, in_front, other) {
            if !crate::focus::restore_focus_blocking(pid) {
                eprintln!("[Verba] welcome: could not hand focus back to pid {pid}");
            }
        }
        if let Some(w) = app.get_webview_window(WINDOW) {
            if let Err(e) = w.hide() {
                eprintln!("[Verba] welcome: could not hide window: {e}");
            }
        }
    })
    .await;
    if let Err(e) = result {
        eprintln!("[Verba] welcome: closing the window failed: {e}");
    }
}

/// Current grants (passive checks only, never a system prompt).
#[tauri::command]
pub fn welcome_status() -> WelcomeStatus {
    let status = crate::permissions::check();
    WelcomeStatus { input_monitoring: status.input_monitoring, accessibility: status.accessibility }
}

/// Opens the System Settings pane for `pane` (`microphone`,
/// `input-monitoring`, `accessibility`).
#[tauri::command]
pub fn welcome_open_settings(pane: String) -> Result<(), String> {
    let url = pane_url(&pane).ok_or_else(|| format!("unknown pane {pane}"))?;
    crate::paste::open_settings_url(url)
}

/// Restarts Verba (a new Input Monitoring grant reaches the event tap only
/// after a restart).
#[tauri::command]
pub fn welcome_restart(app: AppHandle) {
    app.restart();
}

/// Closes the window (Esc, "Done").
#[tauri::command]
pub async fn welcome_close(app: AppHandle) {
    close_window(app).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_panes_open_settings() {
        assert_eq!(pane_url("microphone"), Some(MICROPHONE_SETTINGS_URL));
        assert!(pane_url("input-monitoring").unwrap().ends_with("Privacy_ListenEvent"));
        assert!(pane_url("accessibility").is_some());
        assert_eq!(pane_url("https://example.com"), None);
        assert_eq!(pane_url(""), None);
    }

    #[test]
    fn the_window_opens_by_itself_only_without_the_marker() {
        let dir = std::env::temp_dir().join(format!("verba-welcome-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let marker = dir.join(MARKER);
        assert!(first_launch(Some(&marker)));
        write_marker(&marker);
        assert!(!first_launch(Some(&marker)));
        assert!(!first_launch(None), "no app data dir: never");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_reopen_from_verba_keeps_the_hand_back_target() {
        assert_eq!(next_target(None, Some(7)), Some(7));
        assert_eq!(next_target(Some(7), None), Some(7));
        assert_eq!(next_target(Some(7), Some(9)), Some(9));
    }

    #[test]
    fn status_is_camel_case_for_the_webview() {
        let json = serde_json::to_value(WelcomeStatus { input_monitoring: true, accessibility: false }).unwrap();
        assert_eq!(json, serde_json::json!({"inputMonitoring": true, "accessibility": false}));
    }

    #[test]
    fn the_menu_id_is_not_a_config_action() {
        assert!(!MENU_ID.starts_with("set"));
    }
}
