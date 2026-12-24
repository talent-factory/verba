//! Selected text as cleanup context (VERBA-89): the text marked in the app the
//! user dictates into, read once when a dictation starts and handed to the
//! cleanup (Claude or the local model) as `<selection>`.
//!
//! - Only `AXSelectedText` of the focused element. No synthetic ⌘C here (that
//!   is `selection_copy.rs`, with an opt-in of its own) and no `AXManualAccessibility` (it would switch
//!   VS Code into screen-reader mode), so apps that do not expose their
//!   selection give nothing.
//! - Not from terminals: ⌘V cannot replace a selection there, and it often
//!   stays marked long after it was of interest.
//! - Never cut: the cleaned answer replaces the whole selection, so a
//!   shortened one would lose text. Over [`MAX_SELECTION_CHARS`] it is refused.
//!
//! Privacy: opt-in (`cleanup.selectionContext: true`; the frontend does not
//! call this command otherwise). Nothing under Secure Event Input, from a
//! secure text field, or from a window whose title or document names a
//! secret-looking file. Never stored, never sent to the transcription; the log
//! gets the outcome and a length.
use crate::context_hints::ax::{self, SelectedText};
use crate::context_hints::Withheld;

/// Longest selection used. Its answer must fit the cleanup's 4096 output
/// tokens and 30 s, and the local model's 8k context holds both.
const MAX_SELECTION_CHARS: usize = 6_000;

/// The outcome for the frontend (`SelectionCapture` in `selectionContext.ts`).
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Selection {
    /// `pid`: the app it is from, so the cleanup never uses it for another one.
    Text { text: String, pid: i32 },
    /// Nothing selected, or the app does not expose its selection.
    None,
    TooLong,
    /// By ⌘C only: one line with its line break, which editors also copy when
    /// nothing is selected.
    WholeLine,
    /// By ⌘C only: the clipboard holds something that could not be put back.
    ClipboardInUse,
    /// By ⌘C only: it was not sent or not answered; the reason is for the log.
    NotCopied {
        #[serde(skip)]
        why: &'static str,
    },
    /// Secure Input, a secure text field or a secret-looking file.
    Withheld,
    /// Nothing could be read, so text may be marked; the reason is for the log.
    Unreadable {
        #[serde(skip)]
        why: &'static str,
    },
    /// A terminal is in front: not read, and nothing there could be replaced.
    Terminal,
    /// No Accessibility permission, so nothing can be pasted either.
    NoPermission,
}

impl Selection {
    /// The length only: the text is the user's.
    pub(crate) fn for_log(&self) -> String {
        match self {
            Self::Text { text, .. } => format!("{} chars", text.chars().count()),
            Self::None => "none".into(),
            Self::TooLong => format!("over {MAX_SELECTION_CHARS} chars, not used"),
            Self::WholeLine => "one whole line, not used".into(),
            Self::ClipboardInUse => "skipped (the clipboard could not be put back)".into(),
            Self::NotCopied { why } => format!("not copied ({why})"),
            Self::Withheld => "withheld (secure input or secret-looking file)".into(),
            Self::Unreadable { why } => format!("unreadable ({why})"),
            Self::Terminal => "skipped (terminal)".into(),
            Self::NoPermission => "skipped (no Accessibility permission)".into(),
        }
    }
}

pub(crate) fn from_text(text: String, pid: i32) -> Selection {
    if text.trim().is_empty() {
        Selection::None
    } else if text.chars().count() > MAX_SELECTION_CHARS {
        Selection::TooLong
    } else {
        Selection::Text { text, pid }
    }
}

fn from_ax(read: SelectedText, pid: i32) -> Selection {
    match read {
        SelectedText::Withheld(Withheld::Secure | Withheld::SecretFile) => Selection::Withheld,
        SelectedText::Withheld(Withheld::Unlabeled) => Selection::Unreadable { why: "role or window title unreadable" },
        // An app without a selection to report (Electron) looks like a timeout.
        SelectedText::Unavailable => Selection::Unreadable { why: "the app reports no selection" },
        SelectedText::Text(text) => from_text(text, pid),
    }
}

/// `secure_input` is asked before and after the read: a password field may
/// have taken the focus in between.
fn read_guarded(pid: i32, secure_input: impl Fn() -> bool, read: impl FnOnce() -> SelectedText) -> Selection {
    if secure_input() {
        return Selection::Withheld;
    }
    let selection = from_ax(read(), pid);
    if secure_input() {
        return Selection::Withheld;
    }
    selection
}

/// Why nothing is read at all, before any Accessibility call. `front` is the
/// frontmost app's pid and bundle ID; `None` if there is none or it has no
/// bundle ID (a program started from a terminal), where text may be marked.
pub(crate) fn skipped(trusted: bool, front: Option<(i32, &str)>, own_pid: i32, terminal_apps: &[String]) -> Option<Selection> {
    match front {
        _ if !trusted => Some(Selection::NoPermission),
        None => Some(Selection::Unreadable { why: "no frontmost app with a bundle ID" }),
        Some((pid, _)) if pid == own_pid => Some(Selection::None),
        Some((_, app)) if terminal_apps.iter().any(|t| t == app) => Some(Selection::Terminal),
        Some(_) => None,
    }
}

fn collect(terminal_apps: &[String], pid: Option<i32>) -> Selection {
    let front = match pid {
        Some(pid) => crate::dictation_target::bundle_id_of(pid).flatten().map(|app| (pid, app)),
        None => crate::detect::frontmost_app().map(|f| (f.pid, f.bundle_id)),
    };
    let front = front.as_ref().map(|(pid, app)| (*pid, app.as_str()));
    let trusted = crate::paste::has_accessibility_permission();
    skipped(trusted, front, std::process::id() as i32, terminal_apps).unwrap_or_else(|| match front {
        Some((pid, _)) => read_guarded(pid, crate::paste::secure_event_input_enabled, || ax::selected_text(pid)),
        None => Selection::Unreadable { why: "no frontmost app" },
    })
}

/// Tauri command: the text selected in the frontmost app, or in the
/// app `pid` (a dictation's start app, which may be behind by now). Never fails; runs
/// off the main thread, the frontend bounds how long it waits.
#[tauri::command]
pub async fn selected_text(terminal_apps: Vec<String>, pid: Option<i32>) -> Selection {
    let started = std::time::Instant::now();
    let selection = tauri::async_runtime::spawn_blocking(move || collect(&terminal_apps, pid)).await.unwrap_or_else(|err| {
        eprintln!("[Verba] selected text task panicked: {err}");
        Selection::Unreadable { why: "task panicked" }
    });
    eprintln!("[Verba] selected text: {} in {} ms", selection.for_log(), started.elapsed().as_millis());
    selection
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const PID: i32 = 7;

    fn from_ax(read: SelectedText) -> Selection {
        super::from_ax(read, PID)
    }

    fn text(s: &str) -> SelectedText {
        SelectedText::Text(s.into())
    }

    #[test]
    fn selected_text_is_passed_on_unchanged() {
        assert_eq!(from_ax(text("  let x = 1;\n")), Selection::Text { text: "  let x = 1;\n".into(), pid: PID });
    }

    #[test]
    fn nothing_selected_is_none() {
        for read in [text(""), text(" \n\t")] {
            assert_eq!(from_ax(read), Selection::None);
        }
    }

    #[test]
    fn a_long_selection_is_refused_not_cut() {
        // Characters, not bytes.
        let max = "ü".repeat(MAX_SELECTION_CHARS);
        assert_eq!(from_ax(text(&max)), Selection::Text { text: max.clone(), pid: PID });
        assert_eq!(from_ax(text(&format!("{max}ü"))), Selection::TooLong);
    }

    #[test]
    fn secure_fields_and_secret_files_are_withheld() {
        assert_eq!(from_ax(SelectedText::Withheld(Withheld::Secure)), Selection::Withheld);
        assert_eq!(from_ax(SelectedText::Withheld(Withheld::SecretFile)), Selection::Withheld);
        assert!(matches!(from_ax(SelectedText::Withheld(Withheld::Unlabeled)), Selection::Unreadable { .. }));
        // Not "nothing selected": the app may only not report it.
        assert!(matches!(from_ax(SelectedText::Unavailable), Selection::Unreadable { .. }));
    }

    #[test]
    fn terminals_verba_itself_and_a_missing_permission_are_skipped() {
        let terminals = vec!["com.apple.Terminal".to_string()];
        let skipped = |trusted, front| skipped(trusted, front, 1, &terminals);
        assert_eq!(skipped(true, Some((2, "com.apple.TextEdit"))), None);
        assert_eq!(skipped(true, Some((2, "com.apple.Terminal"))), Some(Selection::Terminal));
        assert_eq!(skipped(true, Some((1, "ch.talent-factory.verba"))), Some(Selection::None));
        assert!(matches!(skipped(true, None), Some(Selection::Unreadable { .. })), "text may be marked there");
        assert_eq!(skipped(false, Some((2, "com.apple.TextEdit"))), Some(Selection::NoPermission));
    }

    #[test]
    fn secure_input_prevents_the_read_and_drops_a_late_one() {
        let selection = read_guarded(PID, || true, || panic!("must not read under Secure Input"));
        assert_eq!(selection, Selection::Withheld);

        let asked = Cell::new(0);
        let on_after_the_read = || {
            asked.set(asked.get() + 1);
            asked.get() > 1
        };
        assert_eq!(read_guarded(PID, on_after_the_read, || text("password")), Selection::Withheld);
    }

    #[test]
    fn wire_format_matches_the_frontend() {
        let json = |s: Selection| serde_json::to_string(&s).unwrap();
        assert_eq!(json(Selection::Text { text: "a".into(), pid: PID }), r#"{"kind":"text","text":"a","pid":7}"#);
        assert_eq!(json(Selection::None), r#"{"kind":"none"}"#);
        assert_eq!(json(Selection::TooLong), r#"{"kind":"too-long"}"#);
        assert_eq!(json(Selection::WholeLine), r#"{"kind":"whole-line"}"#);
        assert_eq!(json(Selection::ClipboardInUse), r#"{"kind":"clipboard-in-use"}"#);
        assert_eq!(json(Selection::NotCopied { why: "x" }), r#"{"kind":"not-copied"}"#);
        assert_eq!(json(Selection::Withheld), r#"{"kind":"withheld"}"#);
        assert_eq!(json(Selection::Unreadable { why: "x" }), r#"{"kind":"unreadable"}"#);
        assert_eq!(json(Selection::Terminal), r#"{"kind":"terminal"}"#);
        assert_eq!(json(Selection::NoPermission), r#"{"kind":"no-permission"}"#);
    }
}
