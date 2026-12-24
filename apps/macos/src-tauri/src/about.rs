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
//! in front and the user did not move on to another Verba window, so the next
//! dictation's ⌘V does not land in Verba (paste focus theft, see `focus.rs`).
//! The panel is AppKit's own, so its close is noticed by polling its
//! visibility on the main thread (no delegate to hook).
//!
//! "Moved on to another Verba window" is decided from what happened while the
//! panel was open, not from the windows at close (VERBA-53): a history or cost
//! window left open behind the user's app stays visible, and when the panel
//! closes AppKit may make it key on its own. So neither "visible" nor
//! "focused" at close tells whether the user works there. Instead: a Verba
//! window that became visible while the panel was open (opened from the tray,
//! a key form popping up) or one the user clicked into after the panel had
//! been key, as long as it is still on screen, keeps focus in Verba; windows
//! that were already visible when the panel opened do not. While another app
//! is in front with the panel still open, the count starts afresh from that
//! app: what the user left behind it does not count either.
//!
//! The menu texts are constants so the tray translation (VERBA-50) can swap
//! them without touching the logic.

use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager};

/// Menu id of the tray entry.
pub const MENU_ID: &str = "about";
pub const REPO_URL: &str = "https://github.com/talent-factory/verba";

/// App version (`Cargo.toml`, kept equal to `tauri.conf.json` and `package.json`).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Short commit (`+dirty` with uncommitted changes, `unknown` without git); set by `build.rs`.
pub const BUILD_COMMIT: &str = env!("VERBA_BUILD_COMMIT");
/// Build date `YYYY-MM-DD` (UTC) or `unknown`; set by `build.rs`.
pub const BUILD_DATE: &str = env!("VERBA_BUILD_DATE");
/// `release` for the signed, notarized DMG from CI, else `source`; set by
/// `build.rs` from `VERBA_DISTRIBUTION` (VERBA-10).
pub const DISTRIBUTION: &str = env!("VERBA_DISTRIBUTION");

/// Text key of the About note: a source build must not claim notarization,
/// and the DMG must not claim to be built from source.
pub fn build_note_key(distribution: &str) -> &'static str {
    if distribution == "release" {
        "about.buildNoteRelease"
    } else {
        "about.buildNote"
    }
}

/// How often the panel's visibility is checked after it opened.
const CLOSE_POLL: Duration = Duration::from_millis(250);

/// Build stamp inside the parentheses: `b44819c, 2026-12-20`. Empty parts
/// count as `unknown`, so the line never shows `(, )`.
pub fn build_stamp(commit: &str, date: &str) -> String {
    let or_unknown = |s: &str| if s.trim().is_empty() { "unknown".to_string() } else { s.trim().to_string() };
    format!("{}, {}", or_unknown(commit), or_unknown(date))
}

/// The full version line: `Verba 1.0.0 (b44819c, 2026-12-20)`.
pub fn version_line(version: &str, commit: &str, date: &str) -> String {
    format!("Verba {version} ({})", build_stamp(commit, date))
}

/// The version line of this binary (also logged at startup).
pub fn current_version_line() -> String {
    version_line(VERSION, BUILD_COMMIT, BUILD_DATE)
}

/// Panel bookkeeping, one lock for all of it, so the close watcher's teardown
/// and a re-open from the tray cannot interleave.
struct AboutState {
    /// pid of the app to hand focus back to when the panel closes.
    target: Option<i32>,
    /// Address of the open About panel (`NSWindow`), compared, never dereferenced.
    panel: Option<usize>,
    /// Bumped on every open: a watcher tears down only if nothing re-opened
    /// the panel since it saw it closed (AppKit reuses the same window).
    generation: u64,
    /// One close watcher at a time.
    watching: bool,
    /// Labels of the Verba windows already visible when the panel opened for
    /// `target`: they do not keep focus in Verba when the panel closes.
    baseline: Vec<String>,
    /// Labels of the Verba windows the user worked in (keyboard focus) while
    /// the panel was still open.
    used: Vec<String>,
    /// The panel has been the key window since the last fresh start: focus on
    /// another Verba window before that is AppKit restoring an old key
    /// window on activation, not a click.
    panel_key_seen: bool,
}

static STATE: Mutex<AboutState> = Mutex::new(AboutState {
    target: None,
    panel: None,
    generation: 0,
    watching: false,
    baseline: Vec::new(),
    used: Vec::new(),
    panel_key_seen: false,
});

fn state() -> std::sync::MutexGuard<'static, AboutState> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The hand-back target after the tray opened the panel again: another app in
/// front becomes the target; with Verba in front (`None`, e.g. the panel is
/// already open and focused) the earlier target stays.
fn next_target(current: Option<i32>, frontmost: Option<i32>) -> Option<i32> {
    frontmost.or(current)
}

/// Bookkeeping for a tray open: `frontmost` is the app in front (`None` =
/// Verba), `visible` the Verba windows visible then (read only when another app
/// is in front). Another app in front is a fresh start from that app; with
/// Verba in front (re-open) the target, the baseline and the Verba windows
/// used since the first open still count.
fn on_open(st: &mut AboutState, frontmost: Option<i32>, visible: Option<Vec<String>>) {
    st.target = next_target(st.target, frontmost);
    if let Some(visible) = visible {
        restart_from(st, visible);
    }
    st.generation += 1;
}

/// A fresh start: only what happens from now on keeps focus in Verba.
fn restart_from(st: &mut AboutState, visible: Vec<String>) {
    st.baseline = visible;
    st.used.clear();
    st.panel_key_seen = false;
}

/// Opens the About panel (tray click). Runs on the main thread.
pub fn open(app: &AppHandle) {
    let frontmost = crate::focus::frontmost_app_pid();
    // Read before the lock: the window getters may wait for the main thread.
    let visible = frontmost.map(|_| crate::focus::visible_verba_windows(app));
    on_open(&mut state(), frontmost, visible);
    let handle = app.clone();
    let shown = app.run_on_main_thread(move || {
        let known = state().panel;
        let panel = show_panel(&handle, known);
        let mut st = state();
        st.panel = panel;
        if panel.is_none() {
            eprintln!("[Verba] about: panel window not found; focus will not be handed back");
            return;
        }
        if !st.watching {
            st.watching = true;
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
fn show_panel(app: &AppHandle, known: Option<usize>) -> Option<usize> {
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

        let credits = NSMutableAttributedString::from_nsstring(&NSString::from_str(&format!("{}\n", crate::i18n::tr(build_note_key(DISTRIBUTION)))));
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
        // "Version 1.0.0 (b44819c, 2026-12-20)".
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
        pick_panel(&before, &after, &ours, known)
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
/// was already open (re-opened from the tray), the `known` one stays.
fn pick_panel(before: &[usize], after: &[usize], ours: &[usize], known: Option<usize>) -> Option<usize> {
    let mut new = after.iter().filter(|w| !before.contains(w) && !ours.contains(w));
    match (new.next(), new.next()) {
        (Some(w), None) => Some(*w),
        (Some(_), Some(_)) => None, // ambiguous: better no hand-back than a wrong one
        (None, _) => known,
    }
}

/// The panel's state and, while it is visible, what else is going on (main
/// thread).
fn check_panel(app: &AppHandle, panel: usize) -> PanelCheck {
    let Some(mtm) = objc2::MainThreadMarker::new() else { return PanelCheck::GONE };
    let (visible, panel_key) = objc2::rc::autoreleasepool(|_| {
        let ns_app = objc2_app_kit::NSApplication::sharedApplication(mtm);
        let window = ns_app
            .windows()
            .iter()
            .find(|w| objc2::rc::Retained::as_ptr(w) as usize == panel && w.isVisible());
        (window.is_some(), window.is_some_and(|w| w.isKeyWindow()))
    });
    if !visible {
        return PanelCheck::GONE;
    }
    let foreign_front = crate::focus::frontmost_app_pid().map(|pid| (pid, crate::focus::visible_verba_windows(app)));
    let other_focused = crate::focus::focused_verba_window(app);
    PanelCheck { visible, panel_key, other_focused, foreign_front }
}

/// One check of the panel on the main thread.
/// Read only while the panel is visible: once it closed, AppKit may make
/// another window key on its own.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PanelCheck {
    /// The panel is still one of Verba's visible windows.
    visible: bool,
    /// The panel is the key window.
    panel_key: bool,
    /// Label of another Verba window (not the HUD) with keyboard focus.
    other_focused: Option<String>,
    /// Another app is in front (its pid) with the Verba windows visible then.
    foreign_front: Option<(i32, Vec<String>)>,
}

impl PanelCheck {
    const GONE: PanelCheck = PanelCheck { visible: false, panel_key: false, other_focused: None, foreign_front: None };
}

/// What a closed panel leaves for the hand-back.
#[derive(Debug, PartialEq, Eq)]
struct Closed {
    target: Option<i32>,
    baseline: Vec<String>,
    used: Vec<String>,
}

/// What the watcher does after one visibility check.
#[derive(Debug, PartialEq, Eq)]
enum Teardown {
    /// The panel is still open (or the check was inconclusive): poll again.
    KeepWatching,
    /// Re-opened since the check (or now another window): poll again, keep the target.
    Reopened,
    /// Closed: stop watching and hand focus back (if [`hand_back_to`] allows).
    Closed(Closed),
}

/// The watcher's decision for `panel` (seen at `generation`), applied to the
/// shared state under its lock. Pure apart from the state, so it is tested.
fn teardown(st: &mut AboutState, panel: usize, generation: u64, check: Option<PanelCheck>) -> Teardown {
    match check {
        None => Teardown::KeepWatching,
        Some(PanelCheck { visible: true, panel_key, other_focused, foreign_front }) => {
            if let Some((pid, visible)) = foreign_front {
                // The user went back to an app with the panel still open:
                // that app is the target now, what Verba showed so far is
                // behind it.
                st.target = Some(pid);
                restart_from(st, visible);
            } else if panel_key {
                st.panel_key_seen = true;
            } else if let Some(label) = other_focused.filter(|_| st.panel_key_seen) {
                if !st.used.contains(&label) {
                    st.used.push(label);
                }
            }
            Teardown::KeepWatching
        }
        Some(_) if st.generation != generation || st.panel != Some(panel) => Teardown::Reopened,
        Some(_) => {
            st.panel = None;
            st.watching = false;
            st.panel_key_seen = false;
            Teardown::Closed(Closed {
                target: st.target.take(),
                baseline: std::mem::take(&mut st.baseline),
                used: std::mem::take(&mut st.used),
            })
        }
    }
}

/// Whom to hand focus back to after the panel closed: `target` unless another
/// app is in front by now (`verba_front` false: the user switched apps), a
/// Verba window the user worked in while the panel was open is still on screen
/// (one closed again does not count: Verba would stay in front with nothing
/// to type into), or a Verba window opened since the panel did (not in
/// `baseline`; this covers a key form popping up in `main`). Windows visible
/// already when the panel opened, e.g. a history or a transcript left behind
/// the editor, do not count.
fn hand_back_to(closed: &Closed, verba_front: bool, visible_now: &[String]) -> Option<i32> {
    let pid = closed.target?;
    let used_still_open = closed.used.iter().any(|w| visible_now.contains(w));
    let opened_since = visible_now.iter().any(|w| !closed.baseline.contains(w));
    (verba_front && !used_still_open && !opened_since).then_some(pid)
}

/// Polls until the panel is gone, then hands focus back (off the main thread).
fn watch_until_closed(app: AppHandle) {
    loop {
        std::thread::sleep(CLOSE_POLL);
        let (panel, generation) = {
            let mut st = state();
            match st.panel {
                Some(p) => (p, st.generation),
                None => {
                    st.watching = false;
                    return;
                }
            }
        };
        let (tx, rx) = std::sync::mpsc::channel();
        let gone = Some(PanelCheck::GONE);
        let main_app = app.clone();
        let check = if app
            .run_on_main_thread(move || {
                // Same main-thread turn: the focus reads belong to this visibility.
                let _ = tx.send(check_panel(&main_app, panel));
            })
            .is_err()
        {
            gone.clone() // event loop gone: the app is quitting
        } else {
            // A busy main thread (an open menu) just delays the check.
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(c) => Some(c),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => gone,
            }
        };
        let decision = teardown(&mut state(), panel, generation, check);
        if let Teardown::Closed(closed) = decision {
            hand_back(&app, &closed);
            return;
        }
    }
}

/// Gives focus back to the app the panel was opened from, as far as
/// [`hand_back_to`] allows: if the user switched apps or moved on to another
/// Verba window, that wins.
fn hand_back(app: &AppHandle, closed: &Closed) {
    if closed.target.is_none() {
        return;
    }
    let verba_front = crate::focus::frontmost_app_pid().is_none();
    let visible_now = crate::focus::visible_verba_windows(app);
    let Some(pid) = hand_back_to(closed, verba_front, &visible_now) else { return };
    if !crate::focus::restore_focus_blocking(pid) {
        eprintln!("[Verba] about: could not hand focus back to pid {pid}");
    }
}

/// Whether the About panel is open (a window the user may be reading): a
/// closing Verba window then leaves focus where it is.
pub(crate) fn panel_open() -> bool {
    state().panel.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_the_version_line() {
        assert_eq!(version_line("1.0.0", "b44819c", "2026-12-20"), "Verba 1.0.0 (b44819c, 2026-12-20)");
    }

    #[test]
    fn marks_a_dirty_tree_and_a_missing_git() {
        assert_eq!(
            version_line("1.0.0", "b44819c+dirty", "2026-12-20"),
            "Verba 1.0.0 (b44819c+dirty, 2026-12-20)"
        );
        assert_eq!(version_line("1.0.0", "unknown", "unknown"), "Verba 1.0.0 (unknown, unknown)");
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
        assert_eq!(VERSION, "1.1.0");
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
        assert_eq!(pick_panel(&[1, 2], &[1, 2, 9], &[2], None), Some(9));
        // A Tauri window that appeared at the same time is not the panel.
        assert_eq!(pick_panel(&[1], &[1, 2, 9], &[2], None), Some(9));
        // Two unknown new windows: no guess.
        assert_eq!(pick_panel(&[1], &[1, 8, 9], &[], None), None);
        // Already open (re-opened from the tray): the known panel stays.
        assert_eq!(pick_panel(&[1, 9], &[1, 9], &[], Some(9)), Some(9));
    }

    fn st(target: Option<i32>, panel: Option<usize>, generation: u64) -> AboutState {
        AboutState { target, panel, generation, watching: true, baseline: labels(&["history"]), used: vec![], panel_key_seen: true }
    }

    fn labels(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
    }

    const OPEN: Option<PanelCheck> =
        Some(PanelCheck { visible: true, panel_key: false, other_focused: None, foreign_front: None });
    const PANEL_KEY: Option<PanelCheck> =
        Some(PanelCheck { visible: true, panel_key: true, other_focused: None, foreign_front: None });
    const GONE: Option<PanelCheck> = Some(PanelCheck::GONE);

    /// The panel is open and the user works in `label`.
    fn open_in(label: &str) -> Option<PanelCheck> {
        Some(PanelCheck { visible: true, panel_key: false, other_focused: Some(label.to_string()), foreign_front: None })
    }

    fn closed(target: Option<i32>, baseline: &[&str], used: &[&str]) -> Closed {
        Closed { target, baseline: labels(baseline), used: labels(used) }
    }

    #[test]
    fn a_closed_panel_ends_the_watch_and_releases_the_target() {
        let mut s = st(Some(42), Some(9), 3);
        assert_eq!(teardown(&mut s, 9, 3, GONE), Teardown::Closed(closed(Some(42), &["history"], &[])));
        assert_eq!((s.target, s.panel, s.watching), (None, None, false));
        assert!(s.baseline.is_empty() && s.used.is_empty());
    }

    #[test]
    fn an_open_or_unanswered_check_keeps_watching() {
        let mut s = st(Some(42), Some(9), 3);
        assert_eq!(teardown(&mut s, 9, 3, OPEN), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 3, None), Teardown::KeepWatching);
        assert_eq!((s.target, s.panel, s.watching), (Some(42), Some(9), true));
        assert!(s.used.is_empty());
    }

    #[test]
    fn a_click_into_another_verba_window_while_the_panel_is_open_is_remembered() {
        let mut s = st(Some(42), Some(9), 3);
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 3, OPEN), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 3, GONE), Teardown::Closed(closed(Some(42), &["history"], &["history"])));
    }

    #[test]
    fn a_window_made_key_by_the_close_is_no_user_action() {
        // After the close AppKit may make another window key.
        let mut s = st(Some(42), Some(9), 3);
        let gone_other_key = Some(PanelCheck { other_focused: Some("history".into()), ..PanelCheck::GONE });
        assert_eq!(teardown(&mut s, 9, 3, gone_other_key), Teardown::Closed(closed(Some(42), &["history"], &[])));
    }

    #[test]
    fn a_reopen_during_the_check_is_not_torn_down() {
        // Re-opened (same reused window) after the watcher saw it closed;
        // what was recorded since the first open is kept.
        let mut s = st(Some(7), Some(9), 4);
        s.used = labels(&["history"]);
        assert_eq!(teardown(&mut s, 9, 3, GONE), Teardown::Reopened);
        assert_eq!((s.target, s.panel, s.watching), (Some(7), Some(9), true));
        assert_eq!(s.used, labels(&["history"]));
        assert_eq!(s.baseline, labels(&["history"]));
        // Re-opened as a different window.
        let mut s = st(Some(7), Some(5), 3);
        assert_eq!(teardown(&mut s, 9, 3, GONE), Teardown::Reopened);
        assert_eq!((s.target, s.panel, s.watching), (Some(7), Some(5), true));
    }

    #[test]
    fn a_verba_window_left_behind_the_editor_does_not_keep_focus() {
        // VERBA-53: history or costs open behind the editor, About opened from
        // the editor and closed: focus goes back to the editor.
        let c = closed(Some(42), &["history"], &[]);
        assert_eq!(hand_back_to(&c, true, &labels(&["history"])), Some(42));
        let c = closed(Some(42), &["history", "costs"], &[]);
        assert_eq!(hand_back_to(&c, true, &labels(&["costs", "history"])), Some(42));
        assert_eq!(hand_back_to(&closed(Some(42), &[], &[]), true, &[]), Some(42));
    }

    #[test]
    fn opened_from_a_verba_window_focus_stays_in_verba() {
        // VERBA-49: About opened while the user worked in the history (Verba in
        // front at open): there is no target, focus stays in Verba.
        assert_eq!(hand_back_to(&closed(None, &[], &[]), true, &labels(&["history"])), None);
    }

    #[test]
    fn moving_on_to_another_verba_window_keeps_focus_in_verba() {
        // Clicked into the history while the panel was open.
        assert_eq!(hand_back_to(&closed(Some(42), &["history"], &["history"]), true, &labels(&["history"])), None);
        // A Verba window opened since the panel did (history from the tray).
        assert_eq!(hand_back_to(&closed(Some(42), &[], &[]), true, &labels(&["history"])), None);
        assert_eq!(hand_back_to(&closed(Some(42), &["history"], &[]), true, &labels(&["history", "costs"])), None);
        // A key form popped up in `main` while the panel was open.
        assert_eq!(hand_back_to(&closed(Some(42), &[], &[]), true, &labels(&["main"])), None);
    }

    #[test]
    fn a_click_seen_by_a_stale_watcher_check_still_counts() {
        let mut s = st(Some(42), Some(9), 4);
        assert_eq!(teardown(&mut s, 9, 3, open_in("costs")), Teardown::KeepWatching);
        assert_eq!(s.used, labels(&["costs"]));
    }

    #[test]
    fn a_reopen_from_verba_keeps_what_happened_since_the_first_open() {
        let mut s = st(Some(42), Some(9), 3);
        s.used = labels(&["history"]);
        on_open(&mut s, None, None);
        assert_eq!((s.target, s.generation), (Some(42), 4));
        assert_eq!(s.used, labels(&["history"]));
        assert_eq!(s.baseline, labels(&["history"]));
    }

    #[test]
    fn an_open_from_another_app_starts_fresh() {
        let mut s = st(Some(42), Some(9), 3);
        s.used = labels(&["history"]);
        on_open(&mut s, Some(7), Some(labels(&["costs"])));
        assert_eq!((s.target, s.generation), (Some(7), 4));
        assert!(s.used.is_empty());
        assert_eq!(s.baseline, labels(&["costs"]));
    }

    #[test]
    fn click_into_history_then_reopen_from_verba_keeps_focus_in_verba() {
        // Opened from the editor, clicked into the history, re-opened from the
        // tray (Verba in front), closed: the user works in the history.
        let mut s = AboutState { target: None, panel: None, generation: 0, watching: false, baseline: vec![], used: vec![], panel_key_seen: false };
        on_open(&mut s, Some(42), Some(labels(&["history"])));
        s.panel = Some(9);
        s.watching = true;
        assert_eq!(teardown(&mut s, 9, 1, PANEL_KEY), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 1, open_in("history")), Teardown::KeepWatching);
        on_open(&mut s, None, None);
        let Teardown::Closed(c) = teardown(&mut s, 9, 2, GONE) else { panic!("not closed") };
        assert_eq!(hand_back_to(&c, true, &labels(&["history"])), None);
    }

    #[test]
    fn a_window_used_and_closed_again_while_the_panel_was_open_does_not_keep_focus() {
        // Costs opened from the tray and used while the panel was open, then
        // closed with Esc (its own close skips the hand-back while the panel is
        // open): nothing of Verba is left to type into.
        let c = closed(Some(42), &[], &["costs"]);
        assert_eq!(hand_back_to(&c, true, &[]), Some(42));
        let c = closed(Some(42), &["history"], &["history"]);
        assert_eq!(hand_back_to(&c, true, &[]), Some(42));
    }

    #[test]
    fn a_window_closed_while_the_panel_was_open_is_no_move() {
        let c = closed(Some(42), &["history", "costs"], &[]);
        assert_eq!(hand_back_to(&c, true, &labels(&["history"])), Some(42));
    }

    #[test]
    fn a_main_window_left_behind_the_editor_does_not_keep_focus() {
        // A transcript shown in `main` (paste fallback) and left behind the editor.
        let c = closed(Some(42), &["main"], &[]);
        assert_eq!(hand_back_to(&c, true, &labels(&["main"])), Some(42));
    }

    #[test]
    fn focus_on_another_window_before_the_panel_was_key_is_no_click() {
        // On activation AppKit may make an old key window key for a moment.
        let mut s = st(Some(42), Some(9), 3);
        s.panel_key_seen = false;
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        assert!(s.used.is_empty());
        assert_eq!(teardown(&mut s, 9, 3, PANEL_KEY), Teardown::KeepWatching);
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        assert_eq!(s.used, labels(&["history"]));
    }

    #[test]
    fn another_app_in_front_with_the_panel_open_starts_afresh_from_that_app() {
        // Opened from the editor, history opened from the tray and used, then
        // back to the editor (history left behind it), panel closed later.
        let mut s = st(Some(42), Some(9), 3);
        s.baseline = vec![];
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        let back_in_editor = Some(PanelCheck {
            visible: true,
            panel_key: false,
            other_focused: None,
            foreign_front: Some((42, labels(&["history"]))),
        });
        assert_eq!(teardown(&mut s, 9, 3, back_in_editor), Teardown::KeepWatching);
        assert_eq!((s.target, s.panel_key_seen), (Some(42), false));
        assert!(s.used.is_empty());
        // Cmd-Tab back to Verba restores the history as key: no click.
        assert_eq!(teardown(&mut s, 9, 3, open_in("history")), Teardown::KeepWatching);
        let Teardown::Closed(c) = teardown(&mut s, 9, 3, GONE) else { panic!("not closed") };
        assert_eq!(hand_back_to(&c, true, &labels(&["history"])), Some(42));
    }

    #[test]
    fn another_app_in_front_becomes_the_target() {
        let mut s = st(Some(42), Some(9), 3);
        let in_browser = Some(PanelCheck { foreign_front: Some((7, vec![])), ..PANEL_KEY.unwrap() });
        assert_eq!(teardown(&mut s, 9, 3, in_browser), Teardown::KeepWatching);
        assert_eq!(s.target, Some(7));
    }

    #[test]
    fn another_app_in_front_wins() {
        assert_eq!(hand_back_to(&closed(Some(42), &["history"], &[]), false, &labels(&["history"])), None);
    }

    #[test]
    fn the_release_workflow_builds_the_release_distribution() {
        // Without it the notarized DMG would call itself a source build.
        let workflow = include_str!("../../../../.github/workflows/macos-release.yml");
        assert!(workflow.contains("VERBA_DISTRIBUTION: release"));
    }

    #[test]
    fn only_the_release_build_claims_notarization() {
        assert_eq!(build_note_key("release"), "about.buildNoteRelease");
        assert_eq!(build_note_key("source"), "about.buildNote");
        assert_eq!(build_note_key(""), "about.buildNote");
    }

}
