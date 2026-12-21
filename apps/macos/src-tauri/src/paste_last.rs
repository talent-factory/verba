//! "Paste last dictation" (VERBA-69): the `shortcuts.pasteLast` shortcut (and
//! the tray entry) pastes the newest history entry again into the frontmost
//! app, through the same paste path as a dictation
//! ([`crate::paste::paste_text_blocking`]: clipboard, ⌘V, clipboard restore).
//!
//! **One native command**, like `history_reinsert`: the shortcut fires in the
//! hidden main WebView, whose IPC responses may stall without the heartbeat
//! (see heartbeat.rs). So the lookup, the checks, the paste and every notice
//! happen here, and the WebView only fires the command. The WebView decides
//! beforehand whether the shortcut counts at all (no dictation running,
//! history switched on), because that state lives there.
//!
//! Order of the checks: an empty history is a notice; without Accessibility
//! nothing is pasted; the shortcut's own modifiers (still held at key down)
//! must be released first, or the target app would see ⌃⌥⌘V; under Secure
//! Event Input (a password field) or with a Verba window in front nothing is
//! pasted and the clipboard is left alone. Unlike a dictation, whose fresh
//! text is left on the clipboard when a paste is blocked, a late block here
//! restores the user's clipboard: the text is in the history anyway.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

use crate::history::Entry;
use crate::i18n::{tr, tr_with};
use crate::paste::PasteOutcome;

/// How long to wait for the shortcut's modifiers to be released.
const MODIFIER_RELEASE_TIMEOUT: Duration = Duration::from_millis(1500);
const MODIFIER_POLL: Duration = Duration::from_millis(15);

/// What [`history_paste_last`] did; every outcome but `Pasted` and `Busy` was
/// reported by a notification.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PasteLastOutcome {
    Pasted,
    /// No entry in the history.
    Empty,
    /// No Accessibility permission: nothing pasted, clipboard untouched.
    NeedsAccessibility,
    /// The modifiers were still held after the timeout: nothing pasted.
    ModifiersHeld,
    /// Secure Event Input is on: nothing pasted, clipboard untouched.
    SecureInput,
    /// A Verba window is in front: nothing pasted, clipboard untouched.
    VerbaFrontmost,
    /// The paste was blocked late (Secure Input came on, a menu was open and
    /// focus moved, a Verba window came to the front): nothing pasted, the
    /// previous clipboard text restored — the text is in the history anyway.
    Blocked,
    /// The history could not be read or the paste failed.
    Failed,
    /// A paste of the last dictation is already running.
    Busy,
}

/// Host primitives of [`paste_last`], injected for tests.
pub(crate) trait PasteLastPorts {
    fn latest_entry(&mut self) -> Result<Option<Entry>, String>;
    fn has_accessibility(&mut self) -> bool;
    /// Waits (bounded) until no modifier key is held; `false` on timeout.
    fn wait_for_modifiers_released(&mut self) -> bool;
    fn secure_input(&mut self) -> bool;
    fn verba_frontmost(&mut self) -> bool;
    /// The dictation paste; on any outcome but `Pasted` the previous
    /// clipboard text is restored (unlike a dictation's, this text is not lost).
    fn paste(&mut self, text: &str) -> Result<PasteOutcome, String>;
    fn notify(&mut self, body: &str);
}

/// The text to paste again: the cleaned text, or the raw transcript if the
/// cleaned text is empty; `None` if both are.
pub(crate) fn text_of(entry: &Entry) -> Option<&str> {
    [entry.cleaned_text.as_str(), entry.raw_transcript.as_str()]
        .into_iter()
        .find(|t| !t.trim().is_empty())
}

/// The sequence (see module docs). Never fires ⌘V unless every check passed.
pub(crate) fn paste_last(ports: &mut impl PasteLastPorts) -> PasteLastOutcome {
    let entry = match ports.latest_entry() {
        Ok(entry) => entry,
        Err(e) => {
            eprintln!("[Verba] paste last: could not read the history: {e}");
            ports.notify(&tr_with("pasteLast.unavailable", &[("error", &e)]));
            return PasteLastOutcome::Failed;
        }
    };
    let Some(text) = entry.as_ref().and_then(text_of).map(str::to_owned) else {
        ports.notify(&tr("pasteLast.empty"));
        return PasteLastOutcome::Empty;
    };
    if !ports.has_accessibility() {
        ports.notify(&tr("pasteLast.needsAccessibility"));
        return PasteLastOutcome::NeedsAccessibility;
    }
    if !ports.wait_for_modifiers_released() {
        ports.notify(&tr("pasteLast.modifiersHeld"));
        return PasteLastOutcome::ModifiersHeld;
    }
    if ports.secure_input() {
        ports.notify(&tr("pasteLast.secureInput"));
        return PasteLastOutcome::SecureInput;
    }
    // E.g. the history or cost window has focus: ⌘V would land there.
    if ports.verba_frontmost() {
        ports.notify(&tr("pasteLast.verbaFrontmost"));
        return PasteLastOutcome::VerbaFrontmost;
    }
    match ports.paste(&text) {
        Ok(PasteOutcome::Pasted) => PasteLastOutcome::Pasted,
        Ok(blocked) => {
            let key = match blocked {
                PasteOutcome::SecureInput => "pasteLast.secureInput",
                PasteOutcome::VerbaFrontmost => "pasteLast.verbaFrontmost",
                _ => "pasteLast.focusChanged",
            };
            ports.notify(&tr(key));
            PasteLastOutcome::Blocked
        }
        Err(e) => {
            eprintln!("[Verba] paste last: paste failed: {e}");
            // paste.rs errors already start with "Paste failed: ".
            let detail = e.strip_prefix("Paste failed: ").unwrap_or(&e);
            ports.notify(&tr_with("pasteLast.failed", &[("error", detail)]));
            PasteLastOutcome::Failed
        }
    }
}

/// Modifier bits of `CGEventFlags`: Shift, Control, Option, Command.
const MODIFIER_MASK: u64 = 0x0002_0000 | 0x0004_0000 | 0x0008_0000 | 0x0010_0000;

/// Whether a `CGEventFlags` value has a modifier key down (Caps Lock and Fn
/// do not count: they do not turn ⌘V into another shortcut).
pub(crate) fn modifiers_held(flags: u64) -> bool {
    flags & MODIFIER_MASK != 0
}

mod ffi {
    /// `CGEventSourceStateID` (int32_t) — `kCGEventSourceStateHIDSystemState`.
    pub const HID_SYSTEM_STATE: i32 = 1;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        /// The modifier state of the keyboard hardware (no TCC requirement).
        pub fn CGEventSourceFlagsState(state_id: i32) -> u64;
    }
}

fn current_flags() -> u64 {
    unsafe { ffi::CGEventSourceFlagsState(ffi::HID_SYSTEM_STATE) }
}

struct NativePasteLast<'a> {
    app: &'a AppHandle,
}

impl PasteLastPorts for NativePasteLast<'_> {
    fn latest_entry(&mut self) -> Result<Option<Entry>, String> {
        crate::history_cmd::latest_entry(self.app)
    }
    fn has_accessibility(&mut self) -> bool {
        crate::paste::has_accessibility_permission()
    }
    fn wait_for_modifiers_released(&mut self) -> bool {
        let deadline = Instant::now() + MODIFIER_RELEASE_TIMEOUT;
        while modifiers_held(current_flags()) {
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(MODIFIER_POLL);
        }
        true
    }
    fn secure_input(&mut self) -> bool {
        crate::paste::secure_event_input_enabled()
    }
    fn verba_frontmost(&mut self) -> bool {
        crate::focus::verba_is_frontmost()
    }
    fn paste(&mut self, text: &str) -> Result<PasteOutcome, String> {
        let previous = arboard::Clipboard::new().ok().and_then(|mut c| c.get_text().ok());
        let outcome = crate::paste::paste_text_blocking(text)?;
        if outcome != PasteOutcome::Pasted {
            // paste.rs leaves a fresh dictation on the clipboard when blocked;
            // this text is in the history, so the user's clipboard wins.
            if let Some(prev) = previous {
                if let Err(e) = arboard::Clipboard::new().and_then(|mut c| c.set_text(prev)) {
                    eprintln!("[Verba] paste last: could not restore the clipboard: {e}");
                }
            }
        }
        Ok(outcome)
    }
    fn notify(&mut self, body: &str) {
        if let Err(e) = self.app.notification().builder().title("Verba").body(body).show() {
            eprintln!("[Verba] paste last: notification failed: {e}");
        }
    }
}

/// One paste of the last dictation at a time (a held shortcut may repeat).
static RUNNING: AtomicBool = AtomicBool::new(false);

struct RunningGuard;

impl Drop for RunningGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Pastes the newest history entry into the frontmost app (see module docs).
#[tauri::command]
pub async fn history_paste_last(app: AppHandle) -> Result<PasteLastOutcome, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(PasteLastOutcome::Busy);
    }
    let guard = RunningGuard;
    let handle = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || paste_last(&mut NativePasteLast { app: &handle })).await;
    drop(guard);
    outcome.map_err(|e| {
        // A panic in the sequence: the hidden WebView would only log it.
        eprintln!("[Verba] paste last: {e}");
        NativePasteLast { app: &app }.notify(&tr_with("pasteLast.failed", &[("error", &tr("pasteLast.internalError"))]));
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        entry: Option<Entry>,
        read_fails: bool,
        accessibility: bool,
        released: bool,
        secure: bool,
        verba_front: bool,
        paste_result: Option<PasteOutcome>,
        calls: Vec<String>,
    }

    impl PasteLastPorts for Fake {
        fn latest_entry(&mut self) -> Result<Option<Entry>, String> {
            self.calls.push("read".into());
            if self.read_fails { Err("locked".into()) } else { Ok(self.entry.take()) }
        }
        fn has_accessibility(&mut self) -> bool {
            self.calls.push("ax".into());
            self.accessibility
        }
        fn wait_for_modifiers_released(&mut self) -> bool {
            self.calls.push("mods".into());
            self.released
        }
        fn secure_input(&mut self) -> bool {
            self.calls.push("secure".into());
            self.secure
        }
        fn verba_frontmost(&mut self) -> bool {
            self.calls.push("verba".into());
            self.verba_front
        }
        fn paste(&mut self, text: &str) -> Result<PasteOutcome, String> {
            self.calls.push(format!("paste:{text}"));
            self.paste_result.take().ok_or_else(|| "boom".to_string())
        }
        fn notify(&mut self, body: &str) {
            self.calls.push(format!("notify:{body}"));
        }
    }

    fn entry(cleaned: &str, raw: &str) -> Entry {
        Entry {
            id: 1,
            timestamp: 0,
            raw_transcript: raw.into(),
            cleaned_text: cleaned.into(),
            template_name: None,
            cleanup_status: "ok".into(),
            delivery: "pasted".into(),
            intent: "insert".into(),
            target_bundle_id: None,
            target_app_name: None,
            detected_language: None,
            has_audio: false,
        }
    }

    fn ready(cleaned: &str) -> Fake {
        Fake {
            entry: Some(entry(cleaned, "raw")),
            accessibility: true,
            released: true,
            paste_result: Some(PasteOutcome::Pasted),
            ..Fake::default()
        }
    }

    fn notified(f: &Fake) -> bool {
        f.calls.iter().any(|c| c.starts_with("notify:"))
    }

    fn pasted(f: &Fake) -> bool {
        f.calls.iter().any(|c| c.starts_with("paste:"))
    }

    #[test]
    fn pastes_the_cleaned_text_after_all_checks() {
        let mut f = ready("Hallo Welt.");
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Pasted);
        assert_eq!(f.calls, vec!["read", "ax", "mods", "secure", "verba", "paste:Hallo Welt."]);
    }

    #[test]
    fn falls_back_to_the_raw_transcript_when_the_cleaned_text_is_empty() {
        let mut f = ready("  ");
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Pasted);
        assert_eq!(f.calls.last().unwrap(), "paste:raw");
    }

    #[test]
    fn an_empty_history_is_a_notice_not_an_error() {
        let mut f = Fake { accessibility: true, released: true, ..Fake::default() };
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Empty);
        assert_eq!(f.calls, vec!["read".to_string(), format!("notify:{}", tr("pasteLast.empty"))]);
    }

    #[test]
    fn an_entry_without_text_counts_as_empty() {
        let mut f = ready("");
        f.entry = Some(entry("", " "));
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Empty);
        assert!(!pasted(&f));
    }

    #[test]
    fn a_failed_read_is_reported() {
        let mut f = ready("x");
        f.read_fails = true;
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Failed);
        assert!(notified(&f) && !pasted(&f));
    }

    #[test]
    fn without_accessibility_nothing_is_pasted() {
        let mut f = ready("x");
        f.accessibility = false;
        assert_eq!(paste_last(&mut f), PasteLastOutcome::NeedsAccessibility);
        assert!(notified(&f) && !pasted(&f));
    }

    #[test]
    fn held_modifiers_block_the_paste() {
        let mut f = ready("x");
        f.released = false;
        assert_eq!(paste_last(&mut f), PasteLastOutcome::ModifiersHeld);
        assert!(notified(&f) && !pasted(&f));
    }

    #[test]
    fn secure_input_blocks_the_paste_without_touching_the_clipboard() {
        let mut f = ready("secret");
        f.secure = true;
        assert_eq!(paste_last(&mut f), PasteLastOutcome::SecureInput);
        // `paste` is the only port that writes the clipboard.
        assert!(notified(&f) && !pasted(&f));
    }

    #[test]
    fn a_verba_window_in_front_blocks_the_paste_without_touching_the_clipboard() {
        let mut f = ready("x");
        f.verba_front = true;
        assert_eq!(paste_last(&mut f), PasteLastOutcome::VerbaFrontmost);
        assert_eq!(f.calls.last().unwrap(), &format!("notify:{}", tr("pasteLast.verbaFrontmost")));
        assert!(!pasted(&f));
    }

    #[test]
    fn a_paste_blocked_late_is_reported_as_not_pasted() {
        for (outcome, key) in [
            (PasteOutcome::SecureInput, "pasteLast.secureInput"),
            (PasteOutcome::FocusChanged, "pasteLast.focusChanged"),
            (PasteOutcome::VerbaFrontmost, "pasteLast.verbaFrontmost"),
        ] {
            let mut f = ready("x");
            f.paste_result = Some(outcome);
            assert_eq!(paste_last(&mut f), PasteLastOutcome::Blocked);
            assert_eq!(f.calls.last().unwrap(), &format!("notify:{}", tr(key)));
        }
    }

    #[test]
    fn a_paste_error_is_reported_without_a_doubled_prefix() {
        struct Failing(Fake);
        impl PasteLastPorts for Failing {
            fn latest_entry(&mut self) -> Result<Option<Entry>, String> { self.0.latest_entry() }
            fn has_accessibility(&mut self) -> bool { true }
            fn wait_for_modifiers_released(&mut self) -> bool { true }
            fn secure_input(&mut self) -> bool { false }
            fn verba_frontmost(&mut self) -> bool { false }
            fn paste(&mut self, _: &str) -> Result<PasteOutcome, String> { Err("Paste failed: no event source".into()) }
            fn notify(&mut self, body: &str) { self.0.notify(body) }
        }
        let mut f = Failing(ready("x"));
        assert_eq!(paste_last(&mut f), PasteLastOutcome::Failed);
        assert_eq!(f.0.calls.last().unwrap(), &format!("notify:{}", tr_with("pasteLast.failed", &[("error", "no event source")])));
    }

    #[test]
    fn only_real_modifier_keys_count_as_held() {
        assert!(!modifiers_held(0));
        assert!(!modifiers_held(0x0001_0000)); // Caps Lock
        assert!(!modifiers_held(0x0080_0000)); // Fn
        assert!(modifiers_held(0x0004_0000 | 0x0008_0000)); // ⌃⌥
        assert!(modifiers_held(0x0010_0000)); // ⌘
        assert!(modifiers_held(0x0002_0000)); // ⇧
    }

    #[test]
    fn outcomes_serialize_kebab_case() {
        assert_eq!(serde_json::to_string(&PasteLastOutcome::VerbaFrontmost).unwrap(), "\"verba-frontmost\"");
        assert_eq!(serde_json::to_string(&PasteLastOutcome::NeedsAccessibility).unwrap(), "\"needs-accessibility\"");
    }
}
