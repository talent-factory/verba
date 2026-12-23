//! Where a dictation goes: the app, window and herdr pane in front when its
//! recording started (VERBA-97). The user may switch away while Verba
//! transcribes and cleans up; the text still goes to the start target.
//!
//! [`capture_target`] stores the target here (the window is an Accessibility
//! element, which cannot leave Rust) and gives the frontend an id.
//! [`paste_to_target`] brings the target to the front if needed, pastes,
//! presses Enter on a submit and hands the front back, all in one native
//! command, so nothing can come between the check and the ⌘V. Whenever the
//! target cannot be reached *and verified*, the text is left on the clipboard:
//! never a paste into whatever happens to be in front.
//!
//! Not covered: tabs and the cursor position inside a window.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use accessibility::{AXAttribute, AXUIElement};
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::string::CFString;
use objc2::rc::autoreleasepool;
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};

use crate::context_hints::ax;
use crate::detect::{self, PaneNow, StartPane};
use crate::focus::wait_until;
use crate::paste::{HeldClipboard, PasteOutcome};

/// How long the target may take to come to the front.
const BRING_TIMEOUT: Duration = Duration::from_millis(1000);
/// How long a check without bringing it to the front may take to succeed: a
/// single Accessibility read can fail in a busy app.
const CHECK_TIMEOUT: Duration = Duration::from_millis(200);
/// After a switch and after Enter: the app handles the key events only later,
/// and they must not reach the wrong window.
const SETTLE: Duration = Duration::from_millis(100);
const POLL: Duration = Duration::from_millis(20);

/// Remembered targets. Only the newest one is in use; a few more, so a
/// recording discarded with Esc never pushes out one still being delivered.
const MAX_TARGETS: usize = 8;

/// An app's window. `CFEqual` (`==` on the CF type) compares the window itself,
/// so a changed title does not matter.
#[derive(Clone)]
struct Window(AXUIElement);

// SAFETY: an AXUIElement is an immutable, reference-counted token (pid and
// element id); its calls are messages to the other app and not bound to a thread.
unsafe impl Send for Window {}

impl Window {
    fn focused(pid: i32) -> Option<Self> {
        let app = AXUIElement::application(pid);
        ax::bounded(&app);
        let window = ax::element(&app, "AXFocusedWindow")?;
        ax::bounded(&window);
        Some(Self(window))
    }

    fn is(&self, other: &Self) -> bool {
        self.0.as_CFType() == other.0.as_CFType()
    }

    /// Whether the window still exists. Any other error, such as a timeout of a
    /// busy app, does not mean closed; bringing it to the front then decides.
    fn exists(&self) -> bool {
        const INVALID_ELEMENT: i32 = -25202; // kAXErrorInvalidUIElement
        let role = self.0.attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string("AXRole")));
        !matches!(role, Err(code) if code == INVALID_ELEMENT)
    }

    fn raise(&self) {
        set_flag(&self.0, "AXMinimized", false);
        // Failures show in the check that follows.
        let _ = self.0.perform_action(&CFString::from_static_string("AXRaise"));
        set_flag(&self.0, "AXMain", true);
    }
}

fn set_flag(element: &AXUIElement, name: &'static str, value: bool) {
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string(name));
    let _ = element.set_attribute(&attribute, CFBoolean::from(value).as_CFType());
}

/// An app and, if it was readable, its focused window.
#[derive(Clone)]
struct Place {
    pid: i32,
    window: Option<Window>,
}

impl Place {
    /// `None` while the focused window cannot be read.
    fn front(&self) -> Option<bool> {
        if front_pid() != Some(self.pid) {
            return Some(false);
        }
        self.window.as_ref().map_or(Some(true), |w| Window::focused(self.pid).map(|now| now.is(w)))
    }

    /// One look, for callers that ask again themselves.
    fn is_front(&self) -> bool {
        self.front() == Some(true)
    }

    /// Asks again while unreadable: a single read can fail in a busy app.
    fn is_front_for_sure(&self) -> bool {
        let mut front = None;
        wait_until(CHECK_TIMEOUT, POLL, || { front = self.front(); front.is_some() });
        front == Some(true)
    }

    /// Asks for the front; whether it worked is for the caller to check.
    fn activate(&self) {
        if let Some(window) = &self.window {
            window.raise();
        }
        autoreleasepool(|_| {
            if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid) {
                app.activateWithOptions(NSApplicationActivationOptions::empty());
            }
        });
        // macOS 14+ may ignore an activation request from an app that is not
        // active itself, as Verba is here; Accessibility is not bound to that.
        let app = AXUIElement::application(self.pid);
        ax::bounded(&app);
        set_flag(&app, "AXFrontmost", true);
    }
}

#[derive(Clone)]
struct Stored {
    id: u32,
    place: Place,
    bundle_id: Option<String>,
    pane: StartPane,
    /// To recognise an agent by the window title again before Enter.
    agent_markers: Vec<String>,
    terminal_apps: Vec<String>,
}

static TARGETS: Mutex<VecDeque<Stored>> = Mutex::new(VecDeque::new());
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn remember(targets: &mut VecDeque<Stored>, target: Stored) {
    targets.push_back(target);
    while targets.len() > MAX_TARGETS {
        targets.pop_front();
    }
}

fn stored(id: u32) -> Option<Stored> {
    TARGETS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|t| t.id == id).cloned()
}

/// pid of the frontmost app, Verba included.
fn front_pid() -> Option<i32> {
    autoreleasepool(|_| NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier()))
}

/// The app's bundle ID; the outer `None` if it does not run any more.
pub(crate) fn bundle_id_of(pid: i32) -> Option<Option<String>> {
    autoreleasepool(|_| {
        NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .filter(|a| !a.isTerminated())
            .map(|a| a.bundleIdentifier().map(|b| b.to_string()))
    })
}

/// The start target as the frontend sees it: what the template choice and the
/// delivery route need (`detect.rs`), and the id for [`paste_to_target`].
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedTarget {
    id: u32,
    pid: i32,
    name: Option<String>,
    #[serde(flatten)]
    target: detect::Target,
}

/// Remembers the app in front as a dictation's target; `None` if there is none
/// or it is Verba itself.
#[tauri::command]
pub async fn capture_target(
    app: tauri::AppHandle,
    agent_markers: Vec<String>,
    terminal_apps: Vec<String>,
    editor_apps: Vec<String>,
) -> Result<Option<CapturedTarget>, String> {
    let captured = tauri::async_runtime::spawn_blocking(move || capture(&agent_markers, &terminal_apps, &editor_apps))
        .await
        .map_err(|e| format!("reading the start target failed: {e}"));
    // While recording the heartbeat is off (see heartbeat.rs).
    crate::costs::wake_main(&app);
    captured
}

fn capture(agent_markers: &[String], terminal_apps: &[String], editor_apps: &[String]) -> Option<CapturedTarget> {
    // App and window first: the reads below take longer, and the user may switch.
    let (pid, bundle_id, name) = autoreleasepool(|_| {
        let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        Some((
            app.processIdentifier(),
            app.bundleIdentifier().map(|b| b.to_string()),
            app.localizedName().map(|n| n.to_string()),
        ))
    })?;
    if pid == std::process::id() as i32 {
        return None;
    }
    // A single read can fail in a busy app; without the window, another one of
    // the same app would count as the target.
    let mut window = None;
    if !wait_until(CHECK_TIMEOUT, POLL, || { window = Window::focused(pid); window.is_some() }) {
        eprintln!("[Verba] the start window is unreadable; only the app counts as the target");
    }
    let place = Place { pid, window };
    let front = bundle_id.clone().map(|bundle_id| detect::FrontApp { bundle_id, pid });
    let (target, pane) = detect::target_of(front, agent_markers, terminal_apps, editor_apps);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    remember(
        &mut TARGETS.lock().unwrap_or_else(|e| e.into_inner()),
        Stored {
            id,
            place,
            bundle_id,
            pane,
            agent_markers: agent_markers.to_vec(),
            terminal_apps: terminal_apps.to_vec(),
        },
    );
    Some(CapturedTarget { id, pid, name, target })
}

/// pid and bundle ID of a target.
pub(crate) fn app_of(id: u32) -> Option<(i32, String)> {
    stored(id).and_then(|t| Some((t.place.pid, t.bundle_id?)))
}

/// Whether the target (app and window) is in front; bounded. `false` when the
/// start window is unknown: any window of the app would pass otherwise.
pub(crate) fn is_in_front(id: u32) -> bool {
    stored(id).is_some_and(|t| t.place.window.is_some() && t.place.is_front_for_sure())
}

/// Whether the target is in front right now (continuous dictation holds its
/// text back otherwise).
#[tauri::command]
pub async fn target_in_front(id: u32) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        stored(id).is_some_and(|t| wait_until(CHECK_TIMEOUT, POLL, || t.place.is_front()))
    })
    .await
    .map_err(|e| format!("target check failed: {e}"))
}

/// How [`paste_to_target`] ended. In every case but `Pasted` and
/// `NotSubmitted` the text is on the clipboard and was not pasted.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum TargetOutcome {
    Pasted,
    /// Pasted, but Enter was not pressed although asked for.
    NotSubmitted,
    SecureInput,
    /// A Verba menu stayed open and would have received the ⌘V.
    FocusChanged,
    /// The target is gone, did not come to the front or could not be verified.
    TargetLost,
}

/// Pastes `text` into the target. `target_id: None` = the start target is
/// unknown. `bring_to_front: false` pastes only if it is in front already.
#[tauri::command]
pub async fn paste_to_target(
    text: String,
    target_id: Option<u32>,
    submit: bool,
    bring_to_front: bool,
) -> Result<TargetOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use crate::menu_shortcut::{wait_until_menu_closed, MenuWait};
        // An open Verba menu would receive the ⌘V (VERBA-46/59). What is in
        // front once it has closed does not matter: the target is checked below.
        if wait_until_menu_closed(Duration::from_secs(60)) == MenuWait::StillOpen {
            crate::paste::copy_text(&text)?;
            return Ok(TargetOutcome::FocusChanged);
        }
        let Some(target) = target_id.and_then(stored) else {
            eprintln!("[Verba] the start target is unknown; text left on the clipboard");
            crate::paste::copy_text(&text)?;
            return Ok(TargetOutcome::TargetLost);
        };
        deliver(&mut Mac { target, text: &text, previous: None, clipboard: None }, submit, bring_to_front)
    })
    .await
    .map_err(|e| format!("Paste failed: {e}"))?
}

/// What [`deliver`] does to the desktop; faked in the tests.
trait Desktop {
    fn secure_input(&mut self) -> bool;
    /// The target app is frontmost with the target window focused.
    fn target_in_front(&mut self) -> bool;
    fn target_exists(&mut self) -> bool;
    /// `true` once the target is in front; bounded.
    fn bring_to_front(&mut self) -> bool;
    /// herdr's focused pane compared with the one at the start; without a pane,
    /// whether the window still shows an agent.
    /// The latter matters only for Enter, so it is read only on `submit`.
    fn pane(&mut self, submit: bool) -> PaneNow;
    /// Saves the clipboard ahead of the paste, again if it changed since. Can
    /// take a second, so it comes before the switch (the user's typing must not
    /// land in the target meanwhile) and before the checks.
    fn save_clipboard(&mut self);
    fn paste(&mut self) -> Result<PasteOutcome, String>;
    fn press_enter(&mut self) -> Result<(), String>;
    /// Leaves the text on the clipboard.
    fn copy(&mut self) -> Result<(), String>;
    /// Brings back what was in front before [`Desktop::bring_to_front`].
    fn hand_back(&mut self);
}

fn deliver(desktop: &mut impl Desktop, submit: bool, bring_to_front: bool) -> Result<TargetOutcome, String> {
    // Before any switch: the user may be typing a password in the app in front,
    // and its next keys would go to the target.
    if desktop.secure_input() {
        desktop.copy()?;
        return Ok(TargetOutcome::SecureInput);
    }
    if desktop.target_in_front() {
        return paste_in_front(desktop, submit);
    }
    if !bring_to_front || !desktop.target_exists() {
        eprintln!("[Verba] the start target is {}; text left on the clipboard", if bring_to_front { "gone" } else { "not in front" });
        desktop.copy()?;
        return Ok(TargetOutcome::TargetLost);
    }
    desktop.save_clipboard();
    let outcome = if desktop.bring_to_front() {
        paste_in_front(desktop, submit)
    } else {
        desktop.copy().map(|()| TargetOutcome::TargetLost)
    };
    desktop.hand_back();
    outcome
}

fn paste_in_front(desktop: &mut impl Desktop, submit: bool) -> Result<TargetOutcome, String> {
    desktop.save_clipboard();
    // Again: the target itself may have a password field focused by now.
    if desktop.secure_input() {
        desktop.copy()?;
        return Ok(TargetOutcome::SecureInput);
    }
    let pane = desktop.pane(submit);
    if pane == PaneNow::Other {
        eprintln!("[Verba] herdr's start pane is not in front or not certain; text left on the clipboard");
        desktop.copy()?;
        return Ok(TargetOutcome::TargetLost);
    }
    match desktop.paste()? {
        PasteOutcome::Pasted => {}
        PasteOutcome::SecureInput => return Ok(TargetOutcome::SecureInput),
        PasteOutcome::FocusChanged | PasteOutcome::VerbaFrontmost => return Ok(TargetOutcome::TargetLost),
    }
    if !submit {
        return Ok(TargetOutcome::Pasted);
    }
    // Where the agent has quit (or cannot be confirmed), Enter could run the
    // text in the shell.
    if pane == PaneNow::SameWithoutAgent || !desktop.target_in_front() {
        return Ok(TargetOutcome::NotSubmitted);
    }
    Ok(match desktop.press_enter() {
        Ok(()) => TargetOutcome::Pasted,
        Err(err) => {
            eprintln!("[Verba] pasted, but Enter failed: {err}");
            TargetOutcome::NotSubmitted
        }
    })
}

/// What the start pane allows now. `pane_now` asks herdr, `shows_agent` reads
/// the window title.
fn pane_state(start: &StartPane, pane_now: impl FnOnce(&str) -> PaneNow, shows_agent: impl FnOnce() -> bool) -> PaneNow {
    match start {
        StartPane::Pane(pane) => pane_now(pane),
        StartPane::NoHerdr if shows_agent() => PaneNow::Same,
        StartPane::NoHerdr | StartPane::Untracked => PaneNow::SameWithoutAgent,
        StartPane::Unresolved => PaneNow::Other,
    }
}

/// `false` if the user went on to a third app meanwhile: leave them there.
fn may_hand_back(front: Option<i32>, target: i32) -> bool {
    front.is_none_or(|pid| pid == target)
}

/// The real desktop.
struct Mac<'a> {
    target: Stored,
    text: &'a str,
    previous: Option<Place>,
    clipboard: Option<HeldClipboard>,
}

impl Mac<'_> {
    /// `false` when it cannot be verified, also if the start window is unknown.
    fn shows_agent(&self) -> bool {
        let Stored { place, bundle_id: Some(bundle_id), agent_markers, terminal_apps, .. } = &self.target else {
            return false;
        };
        let front = detect::FrontApp { bundle_id: bundle_id.clone(), pid: place.pid };
        place.window.is_some() && detect::title_names_agent(front, agent_markers, terminal_apps)
    }
}

impl Desktop for Mac<'_> {
    fn secure_input(&mut self) -> bool {
        crate::paste::secure_event_input_enabled()
    }

    fn target_in_front(&mut self) -> bool {
        self.target.place.is_front_for_sure()
    }

    fn target_exists(&mut self) -> bool {
        // The bundle ID too: a pid may have been given to another app.
        bundle_id_of(self.target.place.pid) == Some(self.target.bundle_id.clone())
            && self.target.place.window.as_ref().is_none_or(Window::exists)
    }

    fn bring_to_front(&mut self) -> bool {
        self.previous = front_pid().map(|pid| Place { pid, window: Window::focused(pid) });
        let target = &self.target.place;
        target.activate();
        let ok = wait_until(BRING_TIMEOUT, POLL, || target.is_front());
        if ok {
            std::thread::sleep(SETTLE);
        }
        if !ok {
            eprintln!("[Verba] the dictation's target did not come to the front; text left on the clipboard");
        }
        ok
    }

    fn pane(&mut self, submit: bool) -> PaneNow {
        pane_state(&self.target.pane, detect::pane_now, || submit && self.shows_agent())
    }

    fn save_clipboard(&mut self) {
        match &mut self.clipboard {
            Some(clipboard) => {
                clipboard.refresh();
            }
            None => self.clipboard = Some(HeldClipboard::take()),
        }
    }

    fn paste(&mut self) -> Result<PasteOutcome, String> {
        self.save_clipboard();
        let mut clipboard = self.clipboard.take().ok_or("Paste failed: no clipboard")?;
        let target = &self.target.place;
        clipboard.paste(self.text, || {
            // First, since it may take a moment; Secure Input has the last word.
            let front = target.is_front_for_sure();
            if crate::paste::secure_event_input_enabled() {
                Some(PasteOutcome::SecureInput)
            } else {
                (crate::menu_shortcut::menu_open_now() || !front).then_some(PasteOutcome::FocusChanged)
            }
        })
    }

    fn press_enter(&mut self) -> Result<(), String> {
        crate::paste::press_enter()?;
        std::thread::sleep(SETTLE);
        Ok(())
    }

    fn copy(&mut self) -> Result<(), String> {
        // Its lock is not reentrant.
        self.clipboard = None;
        crate::paste::copy_text(self.text)
    }

    fn hand_back(&mut self) {
        let Some(previous) = self.previous.take() else { return };
        if !may_hand_back(front_pid(), self.target.place.pid) {
            return;
        }
        previous.activate();
        if !wait_until(BRING_TIMEOUT, POLL, || front_pid() == Some(previous.pid)) {
            eprintln!("[Verba] could not bring the previous app back to the front");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Records the steps; `in_front` follows `bring_to_front`.
    struct Fake {
        steps: Vec<&'static str>,
        in_front: bool,
        exists: bool,
        comes_to_front: bool,
        /// Answers of `secure_input`, in order; then `false`.
        secure: VecDeque<bool>,
        pane: PaneNow,
        paste: Option<Result<PasteOutcome, String>>,
        leaves_front_after_paste: bool,
        enter_fails: bool,
    }

    impl Default for Fake {
        fn default() -> Self {
            Self {
                steps: vec![],
                in_front: true,
                exists: true,
                comes_to_front: true,
                secure: VecDeque::new(),
                pane: PaneNow::Same,
                paste: Some(Ok(PasteOutcome::Pasted)),
                leaves_front_after_paste: false,
                enter_fails: false,
            }
        }
    }

    impl Desktop for Fake {
        fn secure_input(&mut self) -> bool {
            self.secure.pop_front().unwrap_or(false)
        }
        fn target_in_front(&mut self) -> bool {
            self.in_front
        }
        fn target_exists(&mut self) -> bool {
            self.exists
        }
        fn bring_to_front(&mut self) -> bool {
            self.steps.push("bring");
            self.in_front = self.comes_to_front;
            self.comes_to_front
        }
        fn pane(&mut self, _submit: bool) -> PaneNow {
            self.steps.push("pane");
            self.pane
        }
        fn save_clipboard(&mut self) {
            self.steps.push("save");
        }
        fn paste(&mut self) -> Result<PasteOutcome, String> {
            self.steps.push("paste");
            if self.leaves_front_after_paste {
                self.in_front = false;
            }
            self.paste.take().expect("pasted at most once")
        }
        fn press_enter(&mut self) -> Result<(), String> {
            self.steps.push("enter");
            if self.enter_fails { Err("no".into()) } else { Ok(()) }
        }
        fn copy(&mut self) -> Result<(), String> {
            self.steps.push("copy");
            Ok(())
        }
        fn hand_back(&mut self) {
            self.steps.push("back");
        }
    }

    fn run(mut fake: Fake, submit: bool, bring: bool) -> (Result<TargetOutcome, String>, Vec<&'static str>) {
        let outcome = deliver(&mut fake, submit, bring);
        // Their order has a test of its own.
        fake.steps.retain(|step| !["save", "pane"].contains(step));
        (outcome, fake.steps)
    }

    #[test]
    fn the_clipboard_is_saved_before_the_switch_and_before_the_pane_check() {
        let mut fake = Fake { in_front: false, ..Default::default() };
        deliver(&mut fake, false, true).unwrap();
        assert_eq!(fake.steps, ["save", "bring", "save", "pane", "paste", "back"]);
    }

    #[test]
    fn a_target_still_in_front_is_pasted_into_without_any_switch() {
        assert_eq!(run(Fake::default(), false, true), (Ok(TargetOutcome::Pasted), vec!["paste"]));
        assert_eq!(run(Fake::default(), true, true), (Ok(TargetOutcome::Pasted), vec!["paste", "enter"]));
    }

    #[test]
    fn another_app_or_window_in_front_gets_nothing_and_comes_back_after_enter() {
        let fake = Fake { in_front: false, ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::Pasted), vec!["bring", "paste", "enter", "back"]));
    }

    #[test]
    fn continuous_dictation_never_takes_the_front() {
        let fake = Fake { in_front: false, ..Default::default() };
        assert_eq!(run(fake, false, false), (Ok(TargetOutcome::TargetLost), vec!["copy"]));
    }

    #[test]
    fn a_closed_target_leaves_the_text_on_the_clipboard_without_a_switch() {
        let fake = Fake { in_front: false, exists: false, ..Default::default() };
        assert_eq!(run(fake, false, true), (Ok(TargetOutcome::TargetLost), vec!["copy"]));
    }

    #[test]
    fn a_refused_activation_leaves_the_text_on_the_clipboard() {
        let fake = Fake { in_front: false, comes_to_front: false, ..Default::default() };
        assert_eq!(run(fake, false, true), (Ok(TargetOutcome::TargetLost), vec!["bring", "copy", "back"]));
    }

    #[test]
    fn secure_input_in_the_app_in_front_prevents_the_switch() {
        let fake = Fake { in_front: false, secure: [true].into(), ..Default::default() };
        assert_eq!(run(fake, false, true), (Ok(TargetOutcome::SecureInput), vec!["copy"]));
    }

    #[test]
    fn secure_input_in_the_target_prevents_the_paste_and_hands_back() {
        let fake = Fake { in_front: false, secure: [false, true].into(), ..Default::default() };
        assert_eq!(run(fake, false, true), (Ok(TargetOutcome::SecureInput), vec!["bring", "copy", "back"]));
    }

    #[test]
    fn another_herdr_pane_gets_nothing() {
        let fake = Fake { pane: PaneNow::Other, ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::TargetLost), vec!["copy"]));
    }

    #[test]
    fn enter_is_not_pressed_where_the_agent_has_quit() {
        let fake = Fake { pane: PaneNow::SameWithoutAgent, ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::NotSubmitted), vec!["paste"]));
    }

    #[test]
    fn enter_is_not_pressed_into_an_app_that_came_to_the_front_after_the_paste() {
        let fake = Fake { leaves_front_after_paste: true, ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::NotSubmitted), vec!["paste"]));
    }

    #[test]
    fn a_failed_enter_is_not_a_failed_paste() {
        let fake = Fake { enter_fails: true, ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::NotSubmitted), vec!["paste", "enter"]));
    }

    #[test]
    fn a_switch_right_before_the_keystroke_counts_as_lost_and_a_failed_paste_still_hands_back() {
        let fake = Fake { paste: Some(Ok(PasteOutcome::FocusChanged)), ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::TargetLost), vec!["paste"]));
        let fake = Fake { in_front: false, paste: Some(Err("boom".into())), ..Default::default() };
        assert_eq!(run(fake, true, true), (Err("boom".into()), vec!["bring", "paste", "back"]));
    }

    #[test]
    fn secure_input_right_before_the_keystroke_is_reported_as_such() {
        // Not as a lost target: that one is kept in the history.
        let fake = Fake { paste: Some(Ok(PasteOutcome::SecureInput)), ..Default::default() };
        assert_eq!(run(fake, true, true), (Ok(TargetOutcome::SecureInput), vec!["paste"]));
    }

    #[test]
    fn an_agent_must_be_confirmed_and_a_pane_be_certain() {
        let state = |start, title| pane_state(&start, |pane| if pane == "p1" { PaneNow::Same } else { PaneNow::Other }, || title);
        assert_eq!(state(StartPane::Pane("p1".into()), false), PaneNow::Same);
        assert_eq!(state(StartPane::Pane("p2".into()), true), PaneNow::Other, "herdr decides, not the title");
        assert_eq!(state(StartPane::NoHerdr, true), PaneNow::Same);
        assert_eq!(state(StartPane::NoHerdr, false), PaneNow::SameWithoutAgent);
        assert_eq!(state(StartPane::Untracked, true), PaneNow::SameWithoutAgent);
        assert_eq!(state(StartPane::Unresolved, true), PaneNow::Other);
    }

    #[test]
    fn the_front_goes_back_only_from_the_target() {
        assert!(may_hand_back(Some(7), 7));
        assert!(!may_hand_back(Some(8), 7));
    }

    #[test]
    fn a_captured_target_has_the_shape_of_start_target_ts() {
        let (target, _) = detect::target_of(None, &[], &[], &[]);
        let json = serde_json::to_value(CapturedTarget { id: 3, pid: 7, name: Some("Notes".into()), target }).unwrap();
        assert_eq!(json, serde_json::json!({ "id": 3, "pid": 7, "name": "Notes", "class": "generic" }));
    }

    #[test]
    fn windows_are_compared_by_identity() {
        let window = |pid| Window(AXUIElement::application(pid));
        assert!(window(1).is(&window(1)));
        assert!(!window(1).is(&window(2)));
    }

    #[test]
    fn only_the_newest_targets_are_kept() {
        let mut targets = VecDeque::new();
        for id in 0..20 {
            remember(&mut targets, Stored { id, place: Place { pid: 1, window: None }, bundle_id: None, pane: StartPane::NoHerdr, agent_markers: vec![], terminal_apps: vec![] });
        }
        assert_eq!(targets.len(), MAX_TARGETS);
        assert_eq!(targets.back().map(|t| t.id), Some(19));
    }

    #[test]
    fn outcomes_serialize_to_the_strings_of_delivery_ts() {
        let wire = |o| serde_json::to_value(o).unwrap();
        assert_eq!(wire(TargetOutcome::Pasted), "pasted");
        assert_eq!(wire(TargetOutcome::NotSubmitted), "not-submitted");
        assert_eq!(wire(TargetOutcome::SecureInput), "secure-input");
        assert_eq!(wire(TargetOutcome::FocusChanged), "focus-changed");
        assert_eq!(wire(TargetOutcome::TargetLost), "target-lost");
    }
}
