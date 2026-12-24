//! The `main` window: transcript, API-key form, Accessibility notice.
//!
//! Its WebView runs the whole dictation flow (`main.ts`), so the window may
//! only ever be hidden: destroying it left a running app in which no shortcut
//! did anything (VERBA-97). Closing also cancels what is open in it, since the
//! flow waits for an answer there, and hands focus back like the cost overview
//! (`costs.rs`): with Verba still in front, the next dictation has no target.

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};

use crate::costs::{next_target, should_hand_back};

pub const WINDOW: &str = "main";
const EVENT_CLOSED: &str = "main:closed";

/// pid of the app to hand focus back to when the window closes.
static TARGET: Mutex<Option<i32>> = Mutex::new(None);

fn target() -> std::sync::MutexGuard<'static, Option<i32>> {
    TARGET.lock().unwrap_or_else(|e| e.into_inner())
}

/// Shows and focuses the window; remembers the app in front *before* that.
#[tauri::command]
pub fn main_window_reveal(app: AppHandle) -> Result<(), String> {
    {
        let mut target = target();
        *target = next_target(*target, crate::focus::frontmost_app_pid());
    }
    let window = app.get_webview_window(WINDOW).ok_or("the main window does not exist")?;
    window.show().and_then(|()| window.set_focus()).map_err(|e| e.to_string())
}

/// Red button or ⌘W: hands focus back, hides the window, and tells its WebView
/// to cancel an open form.
pub(crate) async fn close_window(app: AppHandle) {
    let target = target().take();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let other = crate::focus::other_verba_window_focused(&app, &[WINDOW]) || crate::about::panel_open();
        if let Some(pid) = should_hand_back(target, crate::focus::frontmost_app_pid(), other) {
            if !crate::focus::restore_focus_blocking(pid) {
                eprintln!("[Verba] main: could not hand focus back to pid {pid}");
            }
        }
        if let Some(w) = app.get_webview_window(WINDOW) {
            if let Err(e) = w.hide() {
                eprintln!("[Verba] main: could not hide the window: {e}");
            }
        }
        // Last: a cancelled key prompt lets the flow go on to its paste.
        if let Err(e) = app.emit_to(WINDOW, EVENT_CLOSED, ()) {
            eprintln!("[Verba] main: could not cancel an open form: {e}");
        }
        crate::costs::wake_main(&app);
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_frontend_listens_for_the_close_event_and_reveals_through_the_command() {
        assert!(include_str!("../../src/main.ts").contains(&format!("listen('{EVENT_CLOSED}'")));
        assert!(include_str!("../../src/ui.ts").contains("invoke('main_window_reveal')"));
    }
}
