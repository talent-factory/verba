//! Focus hand-back after an API-key prompt (VERBA-40).
//!
//! A key prompt mid-flow has to reveal and focus the Verba window. Hiding the
//! window again does not reliably give focus back to the app the user dictated
//! into: the accessory app can stay active with no window, and the later
//! synthetic ⌘V (`paste_text`) would then go to Verba. So the frontend records
//! the frontmost app once per dictation, when recording stops (`frontmost_app_pid`,
//! VERBA-41: by the time a prompt opens after a denied Keychain dialog, Verba or
//! SecurityAgent is frontmost) and explicitly re-activates it after the prompt
//! (`restore_focus`). `restore_focus` reports success
//! only once that app is really frontmost, so the caller can refuse to paste
//! blindly when it isn't.
//!
//! `NSApplication.hide` was not used: it hides *every* Verba window, including
//! the non-activating HUD pill that shows the flow's progress.

use std::time::{Duration, Instant};

use crate::detect::frontmost_app;

/// How long `restore_focus` waits for the target app to become frontmost.
/// Activation is asynchronous; it normally completes within a few frames.
const RESTORE_TIMEOUT: Duration = Duration::from_millis(1000);
const RESTORE_POLL: Duration = Duration::from_millis(20);

/// Labels of the visible Verba windows other than the non-activating HUD.
/// Used by the About panel's hand-back (VERBA-49, VERBA-53).
pub(crate) fn visible_verba_windows(app: &tauri::AppHandle) -> Vec<String> {
    use tauri::Manager;
    app.webview_windows()
        .iter()
        .filter(|(label, w)| label.as_str() != "hud" && w.is_visible().unwrap_or(false))
        .map(|(label, _)| label.clone())
        .collect()
}

/// Whether another Verba window (not the HUD, not `except`) has keyboard focus:
/// the user is working there, so a closing window must not take focus away.
/// Deliberately not "visible": a Verba window left open behind other apps
/// would otherwise keep focus in Verba, and the next ⌘V would land there.
pub(crate) fn other_verba_window_focused(app: &tauri::AppHandle, except: &[&str]) -> bool {
    use tauri::Manager;
    app.webview_windows().iter().any(|(label, w)| {
        label != "hud"
            && !except.contains(&label.as_str())
            && w.is_visible().unwrap_or(false)
            && w.is_focused().unwrap_or(false)
    })
}

/// Label of the Verba window (not the HUD) that has keyboard focus, if any.
/// Used by the About panel's watcher while the panel is open (VERBA-53).
pub(crate) fn focused_verba_window(app: &tauri::AppHandle) -> Option<String> {
    use tauri::Manager;
    app.webview_windows()
        .into_iter()
        .find(|(label, w)| label.as_str() != "hud" && w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
        .map(|(label, _)| label)
}

/// pid of the frontmost app, or `None` when there is none or it is Verba itself
/// (then there is no other app to hand focus back to).
#[tauri::command]
pub fn frontmost_app_pid() -> Option<i32> {
    // Own pool: cheap, and independent of which thread Tauri runs the command on.
    let front = objc2::rc::autoreleasepool(|_| frontmost_app())?;
    other_than_self(front.pid, std::process::id() as i32)
}

/// Whether Verba itself is the frontmost app (one of its windows is in front,
/// or the accessory app is active without one). A synthetic ⌘V would then go
/// to Verba, not to the app the user dictated into (VERBA-10).
pub(crate) fn verba_is_frontmost() -> bool {
    let front = objc2::rc::autoreleasepool(|_| frontmost_app());
    front.is_some_and(|f| other_than_self(f.pid, std::process::id() as i32).is_none())
}

/// Re-activates the app with `pid` and waits until it is frontmost.
/// `true` only when it is; `false` if the app is gone, refused activation, or
/// did not come to the front within [`RESTORE_TIMEOUT`].
#[tauri::command]
pub async fn restore_focus(pid: i32) -> bool {
    // Off the async runtime: the wait below sleeps between polls.
    tauri::async_runtime::spawn_blocking(move || restore_focus_blocking(pid))
        .await
        .unwrap_or_else(|e| {
            eprintln!("[Verba] restore_focus join failed: {e}");
            false
        })
}

/// Runs on a reused Tokio blocking-pool thread, which has no autorelease pool
/// of its own (unlike the main thread's run loop). The AppKit getters used here
/// (`runningApplicationWithProcessIdentifier`, `frontmost_app`) can return
/// autoreleased objects, so each AppKit step runs in its own
/// [`autoreleasepool`]: otherwise every poll would leak them onto the thread
/// for its whole lifetime (VERBA-41).
pub(crate) fn restore_focus_blocking(pid: i32) -> bool {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    let requested = autoreleasepool(|_| {
        match NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
            Some(app) => app.activateWithOptions(NSApplicationActivationOptions::empty()),
            None => false,
        }
    });
    if !requested {
        eprintln!("[Verba] restore_focus: could not activate pid {pid}");
        return false;
    }
    let ok = wait_until(RESTORE_TIMEOUT, RESTORE_POLL, || {
        autoreleasepool(|_| frontmost_app().map(|a| a.pid) == Some(pid))
    });
    if !ok {
        eprintln!("[Verba] restore_focus: pid {pid} not frontmost after {RESTORE_TIMEOUT:?}");
    }
    ok
}

fn other_than_self(front_pid: i32, own_pid: i32) -> Option<i32> {
    (front_pid != own_pid).then_some(front_pid)
}

/// Polls `done` every `step` until it returns true or `timeout` elapses.
/// Checks once more at the deadline, so a slow final step still counts.
fn wait_until(timeout: Duration, step: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(step);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verba_itself_frontmost_is_no_target() {
        assert_eq!(other_than_self(42, 42), None);
        assert_eq!(other_than_self(7, 42), Some(7));
    }

    #[test]
    fn wait_until_returns_as_soon_as_done() {
        let mut calls = 0;
        assert!(wait_until(Duration::from_millis(500), Duration::from_millis(1), || {
            calls += 1;
            calls == 3
        }));
        assert_eq!(calls, 3);
    }

    #[test]
    fn wait_until_gives_up_after_the_timeout() {
        let start = Instant::now();
        assert!(!wait_until(Duration::from_millis(30), Duration::from_millis(5), || false));
        assert!(start.elapsed() >= Duration::from_millis(30));
    }
}
