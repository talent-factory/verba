//! The selected text by ⌘C (VERBA-98), for apps that do not report their
//! selection to Accessibility (Sublime Text, VS Code and other Electron apps;
//! `selection.rs` then gives `none` or `unreadable`).
//!
//! Opt-in of its own (`cleanup.selectionCopyFallback`): the app in front writes
//! the text to the clipboard, where clipboard managers and other devices
//! (Universal Clipboard) see it. The frontend calls this only for a template
//! that works on the selection.
//!
//! - When the recording has **stopped**: during push-to-talk a modifier is held
//!   all the time, and a recording discarded with Esc never touches the clipboard.
//! - Only into the dictation's start target, still in front, and behind the
//!   checks of `selection.rs`: no terminal, Secure Input, secure field or
//!   secret-looking file; a window that cannot be checked gets no ⌘C.
//! - Only when the clipboard can be put back whole ([`Saved::must_stay`]).
//! - Many editors copy the whole line when nothing is selected. VS Code says so
//!   in its metadata; elsewhere exactly one line with its line break is refused.
//!   Not recognised: several cursors without a selection, and a last line that
//!   is copied without a line break.
use std::time::{Duration, Instant};

use crate::clipboard::{self, Pasteboard, Saved};
use crate::context_hints::{ax, Withheld};
use crate::selection::{self, Selection};

/// How long the app may take to write the clipboard.
const COPY_TIMEOUT: Duration = Duration::from_millis(800);
/// The same for an app that is busy: its ⌘C is still to come. One handled even
/// later is not noticed any more and stays on the clipboard.
const BUSY_TIMEOUT: Duration = Duration::from_secs(3);
/// For reading what the app copied.
const READ_TIMEOUT: Duration = Duration::from_millis(1000);
/// Within that, for the app to add the text after it has cleared the clipboard.
const CONTENT_TIMEOUT: Duration = Duration::from_millis(500);
/// Quiet time after which a write counts as finished: apps clear the clipboard
/// first, and may write twice.
const COPY_SETTLE: Duration = Duration::from_millis(60);
const POLL: Duration = Duration::from_millis(10);

/// Editors whose copy always carries VS Code's metadata. Without it the text is
/// from something else in their window, such as the integrated terminal.
const VSCODE_APPS: &[&str] = &[
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.vscodium",
    "com.todesktop.230313mzl4w4u92", // Cursor
    "com.exafunction.windsurf",
];

/// What the ⌘C put on the clipboard.
#[derive(Debug, Default)]
struct Copied {
    text: Option<String>,
    files: bool,
    /// Marked as a secret by the app, e.g. a password manager; not read then.
    concealed: bool,
    /// See [`Pasteboard::copied_without_selection`].
    without_selection: Option<bool>,
}

/// What [`copy_selection`] does to the desktop; faked in tests.
trait Desktop {
    type Saved;
    /// Waits (bounded) until no modifier key is held; `false` on timeout.
    fn modifiers_released(&mut self) -> bool;
    /// Why the target must not be read now.
    fn refused(&mut self) -> Option<Selection>;
    /// `None`: the clipboard could not be put back as it is.
    fn save(&mut self) -> Option<Self::Saved>;
    /// Sends ⌘C; `false` when the app copied nothing.
    fn copy(&mut self) -> Result<bool, &'static str>;
    /// `None` when the app does not deliver what it copied.
    fn read(&mut self) -> Option<Copied>;
    fn restore(&mut self, saved: Self::Saved);
}

fn copy_selection<D: Desktop>(desktop: &mut D, pid: i32, bundle_id: &str) -> Selection {
    if !desktop.modifiers_released() {
        return Selection::NotCopied { why: "modifier keys still held" };
    }
    // Before the clipboard is read, and again right before the ⌘C: saving takes a moment.
    if let Some(refused) = desktop.refused() {
        return refused;
    }
    let Some(saved) = desktop.save() else { return Selection::ClipboardInUse };
    if let Some(refused) = desktop.refused() {
        return refused;
    }
    match desktop.copy() {
        Ok(true) => {}
        Ok(false) => return Selection::None,
        Err(why) => return Selection::NotCopied { why },
    }
    let copied = desktop.read();
    // The window may have switched to another file or field meanwhile.
    let refused = desktop.refused();
    desktop.restore(saved);
    refused.unwrap_or_else(|| match copied {
        Some(copied) => judge(copied, pid, bundle_id),
        None => Selection::NotCopied { why: "the app did not deliver the copied text" },
    })
}

fn judge(copied: Copied, pid: i32, bundle_id: &str) -> Selection {
    if copied.concealed {
        return Selection::Withheld;
    }
    let Copied { text: Some(text), files: false, without_selection, .. } = copied else { return Selection::None };
    match without_selection {
        Some(true) => Selection::None,
        None if VSCODE_APPS.contains(&bundle_id) => Selection::Unreadable { why: "not copied from an editor" },
        None if is_whole_line(&text) => Selection::WholeLine,
        _ => selection::from_text(text, pid),
    }
}

/// Exactly one line together with its line break.
fn is_whole_line(text: &str) -> bool {
    text.strip_suffix('\n').is_some_and(|line| !line.trim().is_empty() && !line.contains('\n'))
}

struct Mac<'a> {
    target_id: u32,
    pid: i32,
    bundle_id: &'a str,
    terminal_apps: &'a [String],
    board: Pasteboard,
    /// The clipboard's change count when it was saved.
    saved_at: isize,
    /// The same after the app's copy.
    copied_at: isize,
}

impl Desktop for Mac<'_> {
    type Saved = Saved;

    fn modifiers_released(&mut self) -> bool {
        crate::paste_last::wait_for_modifiers_released()
    }

    fn refused(&mut self) -> Option<Selection> {
        let trusted = crate::paste::has_accessibility_permission();
        let front = Some((self.pid, self.bundle_id));
        if let Some(skipped) = selection::skipped(trusted, front, std::process::id() as i32, self.terminal_apps) {
            return Some(skipped);
        }
        if crate::menu_shortcut::menu_open_now() {
            return Some(Selection::NotCopied { why: "a Verba menu is open" });
        }
        if !crate::dictation_target::is_in_front(self.target_id) {
            return Some(Selection::NotCopied { why: "the start target is not in front" });
        }
        match ax::copy_withheld(self.pid) {
            Some(Withheld::Unlabeled) => return Some(Selection::Unreadable { why: "role or window title unreadable" }),
            Some(Withheld::Secure | Withheld::SecretFile) => return Some(Selection::Withheld),
            None => {}
        }
        // Last: the checks above may take a moment.
        crate::paste::secure_event_input_enabled().then_some(Selection::Withheld)
    }

    fn save(&mut self) -> Option<Saved> {
        let (saved, at) = self.board.save_settled();
        self.saved_at = at;
        if let Some(why) = saved.must_stay() {
            eprintln!("[Verba] no ⌘C, the clipboard could not be put back: {why}");
            return None;
        }
        Some(saved)
    }

    fn copy(&mut self) -> Result<bool, &'static str> {
        if crate::paste_last::modifiers_held_now() {
            return Err("modifier keys held again");
        }
        let before = self.saved_at;
        if self.board.change_count() != before {
            // Putting the saved content back would lose it.
            return Err("something was copied meanwhile");
        }
        crate::paste::synthesize_cmd_c().map_err(|_| "could not send ⌘C")?;
        let written = wait_for_write(before, || self.board.change_count(), || {
            // They copy the line even without a selection, so no write means
            // "still to come"; their main process answers for a busy editor.
            !VSCODE_APPS.contains(&self.bundle_id) && ax::answers(self.pid)
        })?;
        self.copied_at = written.unwrap_or(before);
        Ok(written.is_some())
    }

    fn read(&mut self) -> Option<Copied> {
        let copied = self.board.read_within(READ_TIMEOUT, |board| {
            wait_for_content(|| board.has_concealed() || board.has_files() || board.text().is_some());
            if board.has_concealed() {
                return Copied { concealed: true, ..Default::default() };
            }
            Copied {
                concealed: false,
                text: board.text(),
                files: board.has_files(),
                without_selection: board.copied_without_selection(),
            }
        });
        // Written again meanwhile: this may be something else than the selection.
        copied.filter(|_| self.board.change_count() == self.copied_at)
    }

    fn restore(&mut self, saved: Saved) {
        if self.board.change_count() != self.copied_at {
            eprintln!("[Verba] the clipboard was written again after the ⌘C; left as it is");
            return;
        }
        if let Err(err) = self.board.restore(&saved) {
            eprintln!("[Verba] could not restore the clipboard after ⌘C: {err}");
        }
    }
}

/// The change count rises when an app clears the clipboard, not when it then
/// adds its data; other types may follow the first one.
fn wait_for_content(there: impl Fn() -> bool) {
    if !there() && crate::focus::wait_until(CONTENT_TIMEOUT, POLL, there) {
        std::thread::sleep(COPY_SETTLE);
    }
}

/// The change count of a write after `before`, once the writes have ended;
/// `None` when there was none. No write only counts as "nothing copied" when the app `answers`: a
/// busy one has the ⌘C still in its queue.
fn wait_for_write(before: isize, change_count: impl Fn() -> isize, answers: impl Fn() -> bool) -> Result<Option<isize>, &'static str> {
    let started = Instant::now();
    let (mut last, mut since) = (before, started);
    loop {
        let now = change_count();
        if now != last {
            (last, since) = (now, Instant::now());
        }
        if last != before && since.elapsed() >= COPY_SETTLE {
            return Ok(Some(last));
        }
        if started.elapsed() >= BUSY_TIMEOUT {
            // An app that keeps writing has written.
            return if last != before { Ok(Some(last)) } else { Err("the app did not react to the ⌘C") };
        }
        // Counted again afterwards: it may have written just before it answered.
        if last == before && started.elapsed() >= COPY_TIMEOUT && answers() && change_count() == before {
            return Ok(None);
        }
        std::thread::sleep(POLL);
    }
}

/// Tauri command: the text selected in the start target `target_id`, by ⌘C.
/// Never fails; blocks for at most about 8 s, normally well under 0.5 s.
#[tauri::command]
pub async fn copy_selected_text(terminal_apps: Vec<String>, target_id: u32) -> Selection {
    let started = Instant::now();
    let selection = tauri::async_runtime::spawn_blocking(move || {
        let Some((pid, bundle_id)) = crate::dictation_target::app_of(target_id) else {
            return Selection::Unreadable { why: "start target unknown" };
        };
        let _exclusive = clipboard::exclusive();
        let board = Pasteboard::general();
        copy_selection(&mut Mac { target_id, pid, bundle_id: &bundle_id, terminal_apps: &terminal_apps, board, saved_at: 0, copied_at: 0 }, pid, &bundle_id)
    })
    .await
    .unwrap_or_else(|err| {
        eprintln!("[Verba] copying the selected text panicked: {err}");
        Selection::Unreadable { why: "task panicked" }
    });
    eprintln!("[Verba] selected text by ⌘C: {} in {} ms", selection.for_log(), started.elapsed().as_millis());
    selection
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::collections::VecDeque;

    const PID: i32 = 7;
    const SUBLIME: &str = "com.sublimetext.4";
    const VSCODE: &str = "com.microsoft.VSCode";

    struct Fake {
        steps: Vec<&'static str>,
        released: bool,
        /// Answers of `refused`, in order; then `None`.
        refused: VecDeque<Option<Selection>>,
        restorable: bool,
        copied: Result<bool, &'static str>,
        content: Option<Copied>,
    }

    impl Default for Fake {
        fn default() -> Self {
            let content = Some(Copied { text: Some("marked".into()), ..Default::default() });
            Self { steps: vec![], released: true, refused: VecDeque::new(), restorable: true, copied: Ok(true), content }
        }
    }

    impl Desktop for Fake {
        type Saved = ();
        fn modifiers_released(&mut self) -> bool {
            self.released
        }
        fn refused(&mut self) -> Option<Selection> {
            self.refused.pop_front().flatten()
        }
        fn save(&mut self) -> Option<()> {
            self.steps.push("save");
            self.restorable.then_some(())
        }
        fn copy(&mut self) -> Result<bool, &'static str> {
            self.steps.push("copy");
            self.copied
        }
        fn read(&mut self) -> Option<Copied> {
            self.content.take()
        }
        fn restore(&mut self, (): ()) {
            self.steps.push("restore");
        }
    }

    fn run(mut fake: Fake) -> (Selection, Vec<&'static str>) {
        let selection = copy_selection(&mut fake, PID, SUBLIME);
        (selection, fake.steps)
    }

    fn judged(text: &str, without_selection: Option<bool>, app: &str) -> Selection {
        judge(Copied { text: Some(text.into()), without_selection, ..Default::default() }, PID, app)
    }

    fn text(text: &str) -> Selection {
        Selection::Text { text: text.into(), pid: PID }
    }

    #[test]
    fn the_copied_text_is_used_and_the_clipboard_put_back() {
        assert_eq!(run(Fake::default()), (text("marked"), vec!["save", "copy", "restore"]));
    }

    #[test]
    fn held_modifiers_and_a_refused_target_leave_the_clipboard_untouched() {
        let (selection, steps) = run(Fake { released: false, ..Default::default() });
        assert!(matches!(selection, Selection::NotCopied { .. }) && steps.is_empty());
        let refused = VecDeque::from([Some(Selection::Withheld)]);
        assert_eq!(run(Fake { refused, ..Default::default() }), (Selection::Withheld, vec![]));
    }

    #[test]
    fn a_target_refused_after_saving_gets_no_keystroke() {
        let refused = VecDeque::from([None, Some(Selection::Withheld)]);
        assert_eq!(run(Fake { refused, ..Default::default() }), (Selection::Withheld, vec!["save"]));
    }

    #[test]
    fn a_target_refused_after_the_copy_drops_the_text_but_restores() {
        let refused = VecDeque::from([None, None, Some(Selection::Withheld)]);
        assert_eq!(run(Fake { refused, ..Default::default() }), (Selection::Withheld, vec!["save", "copy", "restore"]));
    }

    #[test]
    fn a_clipboard_that_cannot_be_put_back_is_left_alone() {
        assert_eq!(run(Fake { restorable: false, ..Default::default() }), (Selection::ClipboardInUse, vec!["save"]));
    }

    #[test]
    fn nothing_copied_means_nothing_selected_and_nothing_to_restore() {
        assert_eq!(run(Fake { copied: Ok(false), ..Default::default() }), (Selection::None, vec!["save", "copy"]));
        let (selection, steps) = run(Fake { copied: Err("no"), ..Default::default() });
        assert!(matches!(selection, Selection::NotCopied { .. }));
        assert_eq!(steps, ["save", "copy"]);
    }

    #[test]
    fn a_copy_the_app_does_not_deliver_is_undone_all_the_same() {
        let (selection, steps) = run(Fake { content: None, ..Default::default() });
        assert!(matches!(selection, Selection::NotCopied { .. }));
        assert_eq!(steps, ["save", "copy", "restore"]);
    }

    #[test]
    fn a_whole_line_is_not_taken_for_a_selection() {
        for line in ["  let x = 1;\n", "x\r\n"] {
            assert_eq!(judged(line, None, SUBLIME), Selection::WholeLine);
        }
        for selected in ["word", "one\ntwo\n", "one\ntwo", "\nword"] {
            assert_eq!(judged(selected, None, SUBLIME), text(selected));
        }
        assert_eq!(judged("\n", None, SUBLIME), Selection::None, "an empty line");
    }

    #[test]
    fn vs_codes_metadata_decides_and_must_be_there() {
        assert_eq!(judged("line\n", Some(true), VSCODE), Selection::None);
        assert_eq!(judged("line\n", Some(false), VSCODE), text("line\n"));
        assert!(matches!(judged("$ secret", None, VSCODE), Selection::Unreadable { .. }), "e.g. its terminal");
        // An editor of the same kind in a browser.
        assert_eq!(judged("line\n", Some(true), "com.apple.Safari"), Selection::None);
    }

    #[test]
    fn copied_files_images_and_long_texts_are_no_selection() {
        assert_eq!(judge(Copied { text: Some("a.txt".into()), files: true, ..Default::default() }, PID, SUBLIME), Selection::None);
        assert_eq!(judge(Copied::default(), PID, SUBLIME), Selection::None);
        assert_eq!(judge(Copied { text: Some("pw".into()), concealed: true, ..Default::default() }, PID, SUBLIME), Selection::Withheld);
        assert_eq!(judged(&"x".repeat(6_001), None, SUBLIME), Selection::TooLong);
    }

    #[test]
    fn a_write_counts_once_it_has_ended() {
        assert_eq!(wait_for_write(3, || 3, || true), Ok(None));
        // Cleared first, written 30 ms later.
        let started = Instant::now();
        let reads = Cell::new(0);
        let count = || {
            reads.set(reads.get() + 1);
            if started.elapsed() < Duration::from_millis(30) { 4 } else { 5 }
        };
        assert!(matches!(wait_for_write(3, count, || true), Ok(Some(_))));
        assert!(started.elapsed() >= Duration::from_millis(30) + COPY_SETTLE);
        assert!(reads.get() > 1);
    }

    #[test]
    fn text_added_after_the_clipboard_was_cleared_is_waited_for() {
        let started = Instant::now();
        let late = Duration::from_millis(100);
        wait_for_content(|| started.elapsed() >= late);
        assert!(started.elapsed() >= late + COPY_SETTLE);

        let started = Instant::now();
        wait_for_content(|| false);
        assert!(started.elapsed() < READ_TIMEOUT, "an image without text must not run into the read limit");
    }

    #[test]
    fn a_busy_app_gets_more_time_but_not_for_ever() {
        let started = Instant::now();
        // Writes only after the usual timeout, and does not answer until then.
        let late = COPY_TIMEOUT + Duration::from_millis(200);
        let count = || if started.elapsed() < late { 3 } else { 4 };
        assert_eq!(wait_for_write(3, count, || started.elapsed() >= late), Ok(Some(4)));

        let started = Instant::now();
        assert!(wait_for_write(3, || 3, || false).is_err());
        let endless = Cell::new(3);
        assert!(matches!(wait_for_write(3, || { endless.set(endless.get() + 1); endless.get() }, || true), Ok(Some(_))));
        assert!(started.elapsed() < BUSY_TIMEOUT * 2 + Duration::from_secs(1));
    }
}
