//! "Über Verba" (VERBA-49): the tray entry that shows the app's version and
//! build stamp in the native macOS About panel.
//!
//! Why not Tauri's `PredefinedMenuItem::about`: muda opens the panel directly
//! in its click handler and sends no `MenuEvent`, so Verba could neither
//! remember the app the user was working in nor activate itself first. Verba is
//! an accessory app (no Dock icon) that a tray click does not activate, so the
//! panel could open behind the frontmost app.
//!
//! The sequence here, like the history window (`history_cmd::open_window`):
//! read the frontmost app *before* showing anything, activate Verba, show the
//! panel. When the panel closes, focus goes back to that app if Verba is still
//! in front, so the next dictation's ⌘V does not land in Verba (paste focus
//! theft, see `focus.rs`). The panel is AppKit's own, so its close is noticed
//! by polling its visibility on the main thread (no delegate to hook).
//!
//! The menu texts are constants so the tray translation (VERBA-50) can swap
//! them without touching the logic.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager};

/// Menu id of the tray entry.
pub const MENU_ID: &str = "about";
/// Tray label (German, like the rest of the tray until VERBA-50).
pub const MENU_LABEL: &str = "Über Verba…";
/// Shown in the panel's credits.
pub const BETA_NOTE: &str = "Public Beta – aus dem Quellcode gebaut, nicht von Apple notarisiert.";
pub const REPO_URL: &str = "https://github.com/talent-factory/verba";

/// App version (`Cargo.toml`, kept equal to `tauri.conf.json` and `package.json`).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Short commit (`+dirty` with uncommitted changes, `unknown` without git); set by `build.rs`.
pub const BUILD_COMMIT: &str = env!("VERBA_BUILD_COMMIT");
/// Build date `YYYY-MM-DD` (UTC) or `unknown`; set by `build.rs`.
pub const BUILD_DATE: &str = env!("VERBA_BUILD_DATE");

/// How often the panel's visibility is checked after it opened.
const CLOSE_POLL: Duration = Duration::from_millis(250);

/// Build stamp inside the parentheses: `b44819c, 2026-12-20`. Empty parts
/// count as `unknown`, so the line never shows `(, )`.
pub fn build_stamp(commit: &str, date: &str) -> String {
    let or_unknown = |s: &str| if s.trim().is_empty() { "unknown".to_string() } else { s.trim().to_string() };
    format!("{}, {}", or_unknown(commit), or_unknown(date))
}

/// The full version line: `Verba 0.1.0-beta (b44819c, 2026-12-20)`.
pub fn version_line(version: &str, commit: &str, date: &str) -> String {
    format!("Verba {version} ({})", build_stamp(commit, date))
}

/// The version line of this binary (also logged at startup).
pub fn current_version_line() -> String {
    version_line(VERSION, BUILD_COMMIT, BUILD_DATE)
}

/// pid of the app to hand focus back to when the panel closes.
static TARGET: Mutex<Option<i32>> = Mutex::new(None);
/// Address of the open About panel (`NSWindow`), compared, never dereferenced.
static PANEL: Mutex<Option<usize>> = Mutex::new(None);
/// One close watcher at a time.
static WATCHING: AtomicBool = AtomicBool::new(false);

/// The hand-back target after the tray opened the panel again: another app in
/// front becomes the target; with Verba in front (`None`, e.g. the panel is
/// already open and focused) the earlier target stays.
fn next_target(current: Option<i32>, frontmost: Option<i32>) -> Option<i32> {
    frontmost.or(current)
}

/// Opens the About panel (tray click). Runs on the main thread.
pub fn open(app: &AppHandle) {
    let frontmost = crate::focus::frontmost_app_pid();
    {
        let mut target = TARGET.lock().unwrap_or_else(|e| e.into_inner());
        *target = next_target(*target, frontmost);
    }
    let handle = app.clone();
    let shown = app.run_on_main_thread(move || {
        let panel = show_panel(&handle);
        *PANEL.lock().unwrap_or_else(|e| e.into_inner()) = panel;
        if panel.is_none() {
            eprintln!("[Verba] about: panel window not found; focus will not be handed back");
            return;
        }
        if !WATCHING.swap(true, Ordering::SeqCst) {
            let app = handle.clone();
            std::thread::spawn(move || watch_until_closed(app));
        }
    });
    if let Err(e) = shown {
        eprintln!("[Verba] about: could not show the panel: {e}");
    }
}

/// Activates Verba and shows the panel; returns the panel's address if it
/// could be told apart from Verba's own windows.
fn show_panel(app: &AppHandle) -> Option<usize> {
    use objc2::runtime::AnyObject;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSAboutPanelOptionApplicationName, NSAboutPanelOptionApplicationVersion, NSAboutPanelOptionCredits,
        NSAboutPanelOptionVersion, NSApplication, NSLinkAttributeName,
    };
    use objc2_foundation::{NSAttributedString, NSDictionary, NSMutableAttributedString, NSString, NSURL};

    let mtm = MainThreadMarker::new()?;
    objc2::rc::autoreleasepool(|_| {
        let ns_app = NSApplication::sharedApplication(mtm);
        let before = visible_windows(&ns_app);

        let credits = NSMutableAttributedString::from_nsstring(&NSString::from_str(&format!("{BETA_NOTE}\n")));
        let url_text = NSString::from_str(REPO_URL);
        let link = match NSURL::URLWithString(&url_text) {
            Some(url) => {
                let attrs = NSDictionary::from_retained_objects(
                    &[unsafe { NSLinkAttributeName }],
                    &[objc2::rc::Retained::into_super(objc2::rc::Retained::into_super(url))],
                );
                unsafe { NSAttributedString::new_with_attributes(&url_text, &attrs) }
            }
            None => NSAttributedString::from_nsstring(&url_text),
        };
        credits.appendAttributedString(&link);

        let keys = unsafe {
            [
                NSAboutPanelOptionApplicationName,
                NSAboutPanelOptionApplicationVersion,
                NSAboutPanelOptionVersion,
                NSAboutPanelOptionCredits,
            ]
        };
        let name: objc2::rc::Retained<AnyObject> = objc2::rc::Retained::into_super(
            objc2::rc::Retained::into_super(NSString::from_str("Verba")),
        );
        let version: objc2::rc::Retained<AnyObject> =
            objc2::rc::Retained::into_super(objc2::rc::Retained::into_super(NSString::from_str(VERSION)));
        // `Version` is shown in parentheses after `ApplicationVersion`:
        // "Version 0.1.0-beta (b44819c, 2026-12-20)".
        let stamp: objc2::rc::Retained<AnyObject> = objc2::rc::Retained::into_super(
            objc2::rc::Retained::into_super(NSString::from_str(&build_stamp(BUILD_COMMIT, BUILD_DATE))),
        );
        let credits: objc2::rc::Retained<AnyObject> = objc2::rc::Retained::into_super(
            objc2::rc::Retained::into_super(objc2::rc::Retained::into_super(credits)),
        );
        let options = NSDictionary::from_retained_objects(&keys, &[name, version, stamp, credits]);

        // A tray click does not activate an accessory app; without this the
        // panel opens behind the frontmost app. `activate` needs macOS 14,
        // the app supports 12.
        #[allow(deprecated)]
        ns_app.activateIgnoringOtherApps(true);
        unsafe { ns_app.orderFrontStandardAboutPanelWithOptions(&options) };

        let ours = own_windows(app);
        let after = visible_windows(&ns_app);
        pick_panel(&before, &after, &ours)
    })
}

/// Addresses of Verba's visible windows.
fn visible_windows(ns_app: &objc2_app_kit::NSApplication) -> Vec<usize> {
    ns_app
        .windows()
        .iter()
        .filter(|w| w.isVisible())
        .map(|w| objc2::rc::Retained::as_ptr(&w) as usize)
        .collect()
}

/// Addresses of the Tauri windows (main, history, HUD), which are never the panel.
fn own_windows(app: &AppHandle) -> Vec<usize> {
    app.webview_windows()
        .values()
        .filter_map(|w| w.ns_window().ok())
        .map(|p| p as usize)
        .collect()
}

/// The panel: the window that became visible and is no Tauri window. If it
/// was already open (re-opened from the tray), the one known before stays.
fn pick_panel(before: &[usize], after: &[usize], ours: &[usize]) -> Option<usize> {
    let mut new = after.iter().filter(|w| !before.contains(w) && !ours.contains(w));
    match (new.next(), new.next()) {
        (Some(w), None) => Some(*w),
        (Some(_), Some(_)) => None, // ambiguous: better no hand-back than a wrong one
        (None, _) => *PANEL.lock().unwrap_or_else(|e| e.into_inner()),
    }
}

/// Whether the window at `panel` is still one of Verba's visible windows
/// (main thread).
fn panel_visible(panel: usize) -> bool {
    let Some(mtm) = objc2::MainThreadMarker::new() else { return false };
    objc2::rc::autoreleasepool(|_| {
        visible_windows(&objc2_app_kit::NSApplication::sharedApplication(mtm)).contains(&panel)
    })
}

/// Polls until the panel is gone, then hands focus back (off the main thread).
fn watch_until_closed(app: AppHandle) {
    loop {
        std::thread::sleep(CLOSE_POLL);
        let Some(panel) = *PANEL.lock().unwrap_or_else(|e| e.into_inner()) else { break };
        let (tx, rx) = std::sync::mpsc::channel();
        if app.run_on_main_thread(move || { let _ = tx.send(panel_visible(panel)); }).is_err() {
            break;
        }
        // A busy main thread (an open menu) just delays the check.
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(true) | Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Ok(false) | Err(_) => break,
        }
    }
    *PANEL.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let target = TARGET.lock().unwrap_or_else(|e| e.into_inner()).take();
    WATCHING.store(false, Ordering::SeqCst);
    // Only while Verba is still in front: if the user already switched to
    // another app, that choice wins.
    if let (Some(pid), None) = (target, crate::focus::frontmost_app_pid()) {
        if !crate::focus::restore_focus_blocking(pid) {
            eprintln!("[Verba] about: could not hand focus back to pid {pid}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_the_version_line() {
        assert_eq!(version_line("0.1.0-beta", "b44819c", "2026-12-20"), "Verba 0.1.0-beta (b44819c, 2026-12-20)");
    }

    #[test]
    fn marks_a_dirty_tree_and_a_missing_git() {
        assert_eq!(
            version_line("0.1.0-beta", "b44819c+dirty", "2026-12-20"),
            "Verba 0.1.0-beta (b44819c+dirty, 2026-12-20)"
        );
        assert_eq!(version_line("0.1.0-beta", "unknown", "unknown"), "Verba 0.1.0-beta (unknown, unknown)");
        assert_eq!(build_stamp("", "  "), "unknown, unknown");
    }

    #[test]
    fn the_embedded_stamp_is_well_formed() {
        assert!(!BUILD_COMMIT.is_empty());
        let commit = BUILD_COMMIT.trim_end_matches("+dirty");
        assert!(
            commit == "unknown" || (commit.len() >= 7 && commit.chars().all(|c| c.is_ascii_hexdigit())),
            "{BUILD_COMMIT}"
        );
        let d = BUILD_DATE.as_bytes();
        assert!(
            BUILD_DATE == "unknown"
                || (d.len() == 10 && d[4] == b'-' && d[7] == b'-'
                    && BUILD_DATE.chars().filter(|c| c.is_ascii_digit()).count() == 8),
            "{BUILD_DATE}"
        );
    }

    #[test]
    fn the_version_is_the_same_in_all_three_manifests() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let pkg: serde_json::Value = serde_json::from_str(include_str!("../../package.json")).unwrap();
        assert_eq!(conf["version"], VERSION, "tauri.conf.json");
        assert_eq!(pkg["version"], VERSION, "apps/macos/package.json");
        assert_eq!(VERSION, "0.1.0-beta");
    }

    #[test]
    fn a_reopen_from_verba_keeps_the_hand_back_target() {
        assert_eq!(next_target(None, Some(42)), Some(42));
        assert_eq!(next_target(Some(42), Some(7)), Some(7));
        assert_eq!(next_target(Some(42), None), Some(42));
        assert_eq!(next_target(None, None), None);
    }

    #[test]
    fn picks_the_one_new_non_tauri_window_as_the_panel() {
        // 1 = status item window, 2 = HUD (Tauri), 9 = the panel.
        assert_eq!(pick_panel(&[1, 2], &[1, 2, 9], &[2]), Some(9));
        // A Tauri window that appeared at the same time is not the panel.
        assert_eq!(pick_panel(&[1], &[1, 2, 9], &[2]), Some(9));
        // Two unknown new windows: no guess.
        assert_eq!(pick_panel(&[1], &[1, 8, 9], &[]), None);
    }
}
