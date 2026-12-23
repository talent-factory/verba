//! Accessibility permission check, System Settings deep-link, and the real
//! paste mechanism (M3). It pastes via clipboard + synthetic ⌘V:
//! AX value insertion was evaluated and dropped (unproven FFI, two code
//! paths, little benefit) — see
//! docs/superpowers/specs/2026-07-03-macos-paste-cleanup-design.md.

use std::{rc::Rc, sync::MutexGuard, thread, time::Duration};

use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGKeyCode};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

use crate::clipboard::{self, Pasteboard, Saved};

/// URL that opens System Settings directly on the Accessibility pane.
pub(crate) const ACCESSIBILITY_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/// Virtual keycode for the `V` key (kVK_ANSI_V in Carbon's Events.h).
const KEY_V: CGKeyCode = 9;

/// Virtual keycode for the `C` key (kVK_ANSI_C).
const KEY_C: CGKeyCode = 8;

/// Virtual keycode `Return` (kVK_Return in Carbon's Events.h).
const KEY_RETURN: CGKeyCode = 0x24;

/// Wait after writing the pasteboard so the write has propagated before the
/// synthetic ⌘V fires.
const PASTEBOARD_PROPAGATION_DELAY: Duration = Duration::from_millis(50);

/// Wait after ⌘V before restoring the previous clipboard content: the target
/// app reads the pasteboard asynchronously, and restoring too early makes it
/// paste the old content instead of the transcript.
const CLIPBOARD_RESTORE_DELAY: Duration = Duration::from_millis(300);

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    /// True when the frontmost app has **Secure Event Input** enabled (e.g. a
    /// terminal with "Secure Keyboard Entry" on, or any password field). While
    /// active, the OS silently swallows synthetic key events — so a synthetic ⌘V
    /// never reaches the app. `HIToolbox`/Carbon's `IsSecureEventInputEnabled`.
    fn IsSecureEventInputEnabled() -> bool;
}

/// Whether Secure Event Input is currently on. Also used
/// by the PTT tap liveness check (`tap_liveness.rs`, VERBA-38).
pub(crate) fn secure_event_input_enabled() -> bool {
    unsafe { IsSecureEventInputEnabled() }
}

/// The result of a paste attempt. In every case but `Pasted` the transcript was
/// left on the clipboard for the user to paste manually.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PasteOutcome {
    Pasted,
    SecureInput,
    /// A Verba menu was open and another app or window was frontmost once it
    /// closed (VERBA-46), or a dictation's target lost the front (VERBA-97).
    FocusChanged,
    /// Verba itself was frontmost (e.g. the "Getting started" window, VERBA-10):
    /// the ⌘V would land in a Verba window and the clipboard restore would then
    /// lose the transcript, so it is left on the clipboard instead.
    VerbaFrontmost,
}

/// Whether this process is trusted for Accessibility (required to paste into
/// other apps). This is a passive check — unlike
/// `AXIsProcessTrustedWithOptions`, it never triggers the system's own
/// permission prompt; Verba shows its own onboarding UI instead.
#[tauri::command]
pub fn has_accessibility_permission() -> bool {
    unsafe { AXIsProcessTrusted() }
}

/// Opens System Settings on the Accessibility pane so the user can grant
/// permission to Verba.
#[tauri::command]
pub fn open_accessibility_settings() -> Result<(), String> {
    open_settings_url(ACCESSIBILITY_SETTINGS_URL)
}

/// Opens a System Settings deep-link (`x-apple.systempreferences:…`) via
/// `open`. Shared with the tray permission notice (`permissions.rs`).
pub(crate) fn open_settings_url(url: &str) -> Result<(), String> {
    let status = std::process::Command::new("open")
        .arg(url)
        .status()
        .map_err(|e| e.to_string())?;

    if !status.success() {
        return Err(format!("`open` exited with {status}"));
    }
    Ok(())
}

/// The slice of clipboard behavior the paste flow needs. Abstracted over
/// [`Pasteboard`] so the save/restore sequencing can be tested against an
/// in-memory fake — the real system pasteboard is a single global resource and
/// concurrent test access to it races.
trait PasteClipboard {
    type Saved;
    /// Everything on it, or only its text where that is not possible.
    fn save(&mut self) -> Self::Saved;
    fn set_text(&mut self, text: &str) -> Result<(), String>;
    fn restore(&mut self, saved: Self::Saved) -> Result<(), String>;
}

/// The general clipboard, locked, with its content saved ahead of the paste:
/// saving can take a second, so it must come before the checks that decide
/// whether ⌘V still goes to the right place.
pub(crate) struct HeldClipboard {
    board: Pasteboard,
    /// With the change count it belongs to.
    saved: Option<(Rc<Saved>, isize)>,
    _exclusive: MutexGuard<'static, ()>,
}

impl HeldClipboard {
    /// Waits for a ⌘C or ⌘V still running. Not reentrant: drop it before [`copy_text`].
    pub(crate) fn take() -> Self {
        let exclusive = clipboard::exclusive();
        let mut held = Self { board: Pasteboard::general(), saved: None, _exclusive: exclusive };
        held.refresh();
        held
    }

    /// Saves again if anything was copied since.
    pub(crate) fn refresh(&mut self) -> Rc<Saved> {
        if let Some((saved, at)) = &self.saved {
            if *at == self.board.change_count() {
                return saved.clone();
            }
        }
        let (saved, at) = self.board.save_settled();
        if let Saved::TextOnly(text, why) = &saved {
            let kept = if text.is_some() { "only its text" } else { "nothing" };
            eprintln!("[Verba] {kept} of the previous clipboard can be restored: {why}");
        }
        let saved = Rc::new(saved);
        self.saved = Some((saved.clone(), at));
        saved
    }

    /// Pastes `text` unless `must_not_type` gives a reason right before ⌘V; then
    /// the text stays on the clipboard and the reason is returned.
    pub(crate) fn paste(&mut self, text: &str, must_not_type: impl FnOnce() -> Option<PasteOutcome>) -> Result<PasteOutcome, String> {
        paste_via_clipboard(self, text, None, must_not_type, synthesize_cmd_v)
    }
}

impl PasteClipboard for HeldClipboard {
    type Saved = Rc<Saved>;
    fn save(&mut self) -> Rc<Saved> {
        self.refresh()
    }
    fn set_text(&mut self, text: &str) -> Result<(), String> {
        self.board.set_text(text)
    }
    fn restore(&mut self, saved: Rc<Saved>) -> Result<(), String> {
        self.board.restore(&saved)
    }
}

/// Pastes `text` into the frontmost app: saves the current clipboard,
/// writes `text`, synthesizes ⌘V, and restores the previous clipboard with
/// its images and files; what cannot be saved whole only as its text
/// (`clipboard.rs`, VERBA-98). Requires the Accessibility permission; the caller
/// gates on `has_accessibility_permission` first (without it the synthetic
/// keystroke is silently dropped by the OS).
///
/// Blocks for ~350ms (two sleeps). "Paste last dictation" and the history's
/// re-insert use it; a dictation goes to its start target (`dictation_target.rs`).
///
/// Returns [`PasteOutcome::SecureInput`] (without pasting) when Secure Event
/// Input is active: the synthetic ⌘V would be swallowed and the restore would
/// then lose the transcript, so the text is left on the clipboard for the user
/// to paste manually and the caller is told to surface that.
pub(crate) fn paste_text_blocking(text: &str) -> Result<PasteOutcome, String> {
    paste_text(text, true)
}

/// As [`paste_text_blocking`], but a paste that is blocked leaves the user's own
/// clipboard content, not `text`.
pub(crate) fn paste_text_or_nothing(text: &str) -> Result<PasteOutcome, String> {
    paste_text(text, false)
}

fn paste_text(text: &str, keep_text_if_blocked: bool) -> Result<PasteOutcome, String> {
    // VERBA-46/59: while a Verba menu is open — opened by the shortcut or by a
    // click on the menu-bar icon — the synthetic ⌘V would go to the menu, not
    // the target app (e.g. a recording stopped with the menu open).
    use crate::menu_shortcut::{wait_until_menu_closed, MenuWait};
    match wait_until_menu_closed(std::time::Duration::from_secs(60)) {
        MenuWait::NotOpen | MenuWait::Closed { focus_kept: true } => {}
        MenuWait::Closed { focus_kept: false } | MenuWait::StillOpen => {
            if keep_text_if_blocked {
                copy_text(text)?;
            }
            return Ok(PasteOutcome::FocusChanged);
        }
    }
    let mut clipboard = HeldClipboard::take();
    let blocked = || {
        if crate::focus::verba_is_frontmost() {
            Some(PasteOutcome::VerbaFrontmost)
        } else {
            secure_event_input_enabled().then_some(PasteOutcome::SecureInput)
        }
    };
    let outcome = paste_via_clipboard(&mut clipboard, text, blocked(), || {
        // Again: saving the clipboard can take a second.
        crate::menu_shortcut::menu_open_now().then_some(PasteOutcome::FocusChanged).or_else(blocked)
    }, synthesize_cmd_v)?;
    if outcome != PasteOutcome::Pasted && !keep_text_if_blocked {
        if let Some((previous, _)) = clipboard.saved.take() {
            if let Err(e) = clipboard.restore(previous) {
                eprintln!("[Verba] could not restore the clipboard: {e}");
            }
        }
    }
    Ok(outcome)
}

/// Leaves `text` on the clipboard for the user to paste.
pub(crate) fn copy_text(text: &str) -> Result<(), String> {
    let _exclusive = clipboard::exclusive();
    Pasteboard::general().set_text(text).map_err(|e| format!("Paste failed: could not write clipboard: {e}"))
}

/// Clipboard save → write `text` → run `keystroke` (the synthetic ⌘V) → restore
/// the previous clipboard. The restore runs on **every** normal path, so a
/// failed keystroke never leaves the transcript stranded on the clipboard with
/// the user's previous content lost. `clipboard`, `secure_input`, and
/// `keystroke` are injected so this sequencing is unit-testable without a real
/// pasteboard, HID event, or Secure Event Input state.
///
/// `blocked` is set when the ⌘V must not fire: under Secure Event Input
/// ([`PasteOutcome::SecureInput`]) the OS would silently swallow it, and with
/// Verba itself frontmost ([`PasteOutcome::VerbaFrontmost`]) it would land in a
/// Verba window. Firing it and then restoring the previous clipboard would lose
/// the dictated text with no paste to show for it. Instead we leave the
/// transcript on the clipboard, skip the keystroke, skip the restore, and return
/// that outcome so the caller can prompt the user to paste.
fn paste_via_clipboard(
    clipboard: &mut impl PasteClipboard,
    text: &str,
    blocked: Option<PasteOutcome>,
    must_not_type: impl FnOnce() -> Option<PasteOutcome>,
    keystroke: impl FnOnce() -> Result<(), String>,
) -> Result<PasteOutcome, String> {
    if let Some(outcome) = blocked {
        // Leave the transcript on the clipboard; do NOT restore the previous
        // content and do NOT fire the keystroke.
        clipboard
            .set_text(text)
            .map_err(|e| format!("Paste failed: could not write clipboard: {e}"))?;
        return Ok(outcome);
    }

    let previous = clipboard.save();

    if let Err(e) = clipboard.set_text(text) {
        // It may be empty by now.
        let _ = clipboard.restore(previous);
        return Err(format!("Paste failed: could not write clipboard: {e}"));
    }
    thread::sleep(PASTEBOARD_PROPAGATION_DELAY);

    // Something may have changed since the checks before: a menu opened
    // (VERBA-59), Secure Input came on, the target lost the front (VERBA-97).
    // Leave the text on the clipboard (no keystroke, no restore).
    if let Some(outcome) = must_not_type() {
        return Ok(outcome);
    }

    let pasted = keystroke();
    // Only wait for the target app to consume the pasteboard if the keystroke
    // actually fired; on failure restore immediately.
    if pasted.is_ok() {
        thread::sleep(CLIPBOARD_RESTORE_DELAY);
    }

    if let Err(e) = clipboard.restore(previous) {
        // A failed restore is log-only — the paste (if any) already happened.
        eprintln!("[Verba] Could not restore previous clipboard content: {e}");
    }
    pasted.map(|()| PasteOutcome::Pasted)
}

/// Posts a synthetic ⌘V key-down/key-up pair to the HID event tap.
fn synthesize_cmd_v() -> Result<(), String> {
    synthesize_cmd(KEY_V)
}

/// ⌘C, to read the selection of apps that do not report it (`selection_copy.rs`).
pub(crate) fn synthesize_cmd_c() -> Result<(), String> {
    synthesize_cmd(KEY_C)
}

fn synthesize_cmd(key: CGKeyCode) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "Paste failed: could not create event source".to_string())?;

    for key_down in [true, false] {
        let event = CGEvent::new_keyboard_event(source.clone(), key, key_down)
            .map_err(|_| "Paste failed: could not create the ⌘ key event".to_string())?;
        event.set_flags(CGEventFlags::CGEventFlagCommand);
        event.post(CGEventTapLocation::HID);
    }
    Ok(())
}

/// Synthesizes a single Return keystroke into the frontmost app: the submit
/// step after a paste (the herdr path submits itself via `herdr pane send-keys`).
pub(crate) fn press_enter() -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .map_err(|_| "press_enter: could not create event source".to_string())?;
    for key_down in [true, false] {
        let event = CGEvent::new_keyboard_event(source.clone(), KEY_RETURN, key_down)
            .map_err(|_| "press_enter: could not create Return event".to_string())?;
        event.post(CGEventTapLocation::HID);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accessibility_settings_url_targets_the_privacy_pane() {
        assert_eq!(
            ACCESSIBILITY_SETTINGS_URL,
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
    }

    #[test]
    fn has_accessibility_permission_does_not_panic() {
        // Real permission state depends on the machine running the test; the
        // meaningful thing to assert is that the FFI call completes cleanly.
        let _: bool = has_accessibility_permission();
    }

    #[test]
    fn keycodes_match_the_ansi_virtual_keycodes() {
        // kVK_ANSI_V and kVK_ANSI_C from Carbon's Events.h.
        assert_eq!((KEY_V, KEY_C), (9, 8));
    }

    #[test]
    fn restore_waits_longer_than_pasteboard_propagation() {
        // Restoring before the target app has read the pasteboard would paste
        // the OLD clipboard content; the restore delay must dominate.
        assert!(CLIPBOARD_RESTORE_DELAY > PASTEBOARD_PROPAGATION_DELAY);
    }

    /// In-memory `PasteClipboard` so the save/restore logic is tested without the
    /// real system pasteboard (a global resource that races across test threads).
    #[derive(Default)]
    struct FakeClipboard {
        text: Option<String>,
        write_fails: bool,
    }

    impl PasteClipboard for FakeClipboard {
        type Saved = Option<String>;
        fn save(&mut self) -> Option<String> {
            self.text.clone()
        }
        fn restore(&mut self, saved: Option<String>) -> Result<(), String> {
            self.text = saved;
            Ok(())
        }
        fn set_text(&mut self, text: &str) -> Result<(), String> {
            // As the real one: cleared before the write.
            self.text = (!self.write_fails).then(|| text.to_string());
            if self.write_fails { Err("no".into()) } else { Ok(()) }
        }
    }

    #[test]
    fn restores_previous_clipboard_after_a_successful_keystroke() {
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };

        // A no-op stands in for the synthetic ⌘V.
        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", None, || None, || Ok(())).unwrap();

        assert!(matches!(outcome, PasteOutcome::Pasted));
        assert_eq!(clipboard.text.as_deref(), Some("previous-value"));
    }

    #[test]
    fn restores_previous_clipboard_even_when_the_keystroke_fails() {
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };

        // The bug this guards: an early `?` return skipping the restore, leaving
        // "dictated-text" on the clipboard and the user's "previous-value" lost.
        let result = paste_via_clipboard(&mut clipboard, "dictated-text", None, || None, || Err("keystroke boom".to_string()));

        assert!(result.is_err());
        assert_eq!(clipboard.text.as_deref(), Some("previous-value"));
    }

    #[test]
    fn a_failed_write_puts_the_previous_content_back() {
        let mut clipboard = FakeClipboard { text: Some("previous-value".into()), write_fails: true };
        let result = paste_via_clipboard(&mut clipboard, "dictated-text", None, || None, || panic!("nothing to paste"));
        assert!(result.is_err());
        assert_eq!(clipboard.text.as_deref(), Some("previous-value"));
    }

    #[test]
    fn an_empty_clipboard_is_empty_again_after_the_paste() {
        let mut clipboard = FakeClipboard::default();

        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", None, || None, || Ok(())).unwrap();

        assert!(matches!(outcome, PasteOutcome::Pasted));
        assert_eq!(clipboard.text, None);
    }

    #[test]
    fn secure_input_leaves_transcript_and_never_restores_or_types() {
        // Secure Event Input (e.g. a terminal with "Secure Keyboard Entry" on)
        // silently swallows the synthetic ⌘V. Restoring the previous clipboard
        // then loses the dictation entirely. Under secure input we must instead
        // leave the transcript on the clipboard, NOT restore, and NOT fire the
        // keystroke (it would be swallowed anyway).
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };
        let mut keystroke_fired = false;

        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", Some(PasteOutcome::SecureInput), || None, || {
            keystroke_fired = true;
            Ok(())
        })
        .unwrap();

        assert!(!keystroke_fired, "the ⌘V keystroke must never fire under secure input");
        assert_eq!(clipboard.text.as_deref(), Some("dictated-text"), "transcript stays on the clipboard");
        assert!(matches!(outcome, PasteOutcome::SecureInput));
    }

    #[test]
    fn verba_frontmost_leaves_transcript_and_never_restores_or_types() {
        // VERBA-10: the "Getting started" window opens focused on first launch.
        // A ⌘V would go into that window and the restore would lose the text.
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };
        let mut keystroke_fired = false;

        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", Some(PasteOutcome::VerbaFrontmost), || None, || {
            keystroke_fired = true;
            Ok(())
        })
        .unwrap();

        assert!(!keystroke_fired, "the ⌘V must not go into a Verba window");
        assert_eq!(clipboard.text.as_deref(), Some("dictated-text"), "transcript stays on the clipboard");
        assert!(matches!(outcome, PasteOutcome::VerbaFrontmost));
    }

    #[test]
    fn a_menu_opened_just_before_the_keystroke_gets_no_paste_and_keeps_the_text() {
        // VERBA-59: e.g. a click on the menu-bar icon right after closing the menu.
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };
        let mut keystroke_fired = false;

        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", None, || Some(PasteOutcome::FocusChanged), || {
            keystroke_fired = true;
            Ok(())
        })
        .unwrap();

        assert!(!keystroke_fired, "the ⌘V must not go to the open menu");
        assert_eq!(clipboard.text.as_deref(), Some("dictated-text"), "transcript stays on the clipboard");
        assert!(matches!(outcome, PasteOutcome::FocusChanged));
    }

    #[test]
    fn non_secure_input_pastes_and_reports_pasted() {
        let mut clipboard = FakeClipboard { text: Some("previous-value".to_string()), ..Default::default() };
        let mut keystroke_fired = false;

        let outcome = paste_via_clipboard(&mut clipboard, "dictated-text", None, || None, || {
            keystroke_fired = true;
            Ok(())
        })
        .unwrap();

        assert!(keystroke_fired, "the ⌘V keystroke fires on the normal path");
        assert_eq!(clipboard.text.as_deref(), Some("previous-value"), "previous clipboard is restored");
        assert!(matches!(outcome, PasteOutcome::Pasted));
    }
}
