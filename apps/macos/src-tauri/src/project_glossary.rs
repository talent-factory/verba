//! Project glossary (VERBA-87): the `.verba-glossary.json` of the repo the
//! user dictates into, read when a dictation starts.
//!
//! This module only finds the repo and reads the file; parsing, the term
//! checks (VERBA-85) and the merge with the global glossary happen in
//! `@verba/core` (`projectGlossary.ts`).
//!
//! - **Which repo:** terminal in front (`terminalApps`) → the directory of the
//!   focused herdr pane (agent or shell), else the directory the terminal
//!   reports as its window's document; editor in front (`editorApps`) → the
//!   window's document (`AXDocument`). From there up to the nearest `.git`. No
//!   `git` process runs, so nothing in the repo's config can matter.
//! - **Untrusted file:** only a regular file whose resolved path stays inside
//!   the repo, at most [`MAX_GLOSSARY_BYTES`].
//! - Nothing while Secure Event Input is on. Any failure only means "no
//!   project glossary"; the log gets counts and reasons, never terms or paths.
use std::io::{ErrorKind, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::detect::{FrontApp, HerdrPane};

/// Mirrors core's `PROJECT_GLOSSARY_FILE` (test-checked).
const GLOSSARY_FILE: &str = ".verba-glossary.json";
/// Bytes of a glossary file that are accepted. The cleanup prompt carries the
/// whole glossary, so a huge file would cost tokens in every dictation.
const MAX_GLOSSARY_BYTES: u64 = 64 * 1024;
/// From macOS' `<sys/fcntl.h>`: do not wait for a FIFO's writer, and refuse a
/// symlink anywhere in the path.
const O_NONBLOCK: i32 = 0x0004;
const O_NOFOLLOW_ANY: i32 = 0x2000_0000;

/// The local path of an `AXDocument` value: a `file://` URL (percent-encoded)
/// or a plain absolute path. Terminals may name this Mac as the URL's host
/// (zsh in Terminal.app announces `file://$HOST/…`). Other schemes and foreign
/// hosts give `None`.
pub(crate) fn document_to_path(document: &str, this_host: &str) -> Option<PathBuf> {
    if document.starts_with('/') {
        return Some(PathBuf::from(document));
    }
    let mut url = tauri::Url::parse(document).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    let short = |host: &str| host.trim_end_matches(".local").to_ascii_lowercase();
    if url.host_str().is_some_and(|host| !this_host.is_empty() && short(host) == short(this_host)) {
        url = tauri::Url::parse(&format!("file://{}", url.path())).ok()?;
    }
    url.to_file_path().ok()
}

/// This Mac's host name as the shell's `$HOST` has it, empty on failure.
fn host_name() -> String {
    extern "C" {
        fn gethostname(name: *mut std::ffi::c_char, len: usize) -> std::ffi::c_int;
    }
    let mut buf = [0u8; 256];
    // SAFETY: writes at most `len` bytes; one byte less keeps a NUL at the end.
    if unsafe { gethostname(buf.as_mut_ptr().cast(), buf.len() - 1) } != 0 {
        return String::new();
    }
    std::ffi::CStr::from_bytes_until_nul(&buf).map(|c| c.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The (resolved) top directory of the repo that contains `start`, a file or
/// directory: the nearest ancestor holding a `.git` (a directory, or a file in
/// a linked worktree or submodule). `Ok(None)` outside any repo. An error other
/// than "not found" ends the search instead of walking on to an outer repo.
pub(crate) fn repo_top(start: &Path) -> Result<Option<PathBuf>, String> {
    let start = start.canonicalize().map_err(|e| format!("directory unresolvable ({})", e.kind()))?;
    for dir in start.ancestors() {
        match std::fs::symlink_metadata(dir.join(".git")) {
            Ok(_) => return Ok(Some(dir.to_path_buf())),
            // `start` itself may be a file: `<file>/.git` is "not a directory".
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
            Err(e) => return Err(format!("repo lookup failed ({})", e.kind())),
        }
    }
    Ok(None)
}

/// Content of the glossary file in `top` (a resolved path from [`repo_top`]):
/// `Ok(None)` when there is none, `Err` with the reason (no path) when it is
/// refused or unreadable.
pub(crate) fn read_glossary(top: &Path) -> Result<Option<String>, String> {
    let link = top.join(GLOSSARY_FILE);
    if let Err(err) = std::fs::symlink_metadata(&link) {
        return if err.kind() == ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(format!("unreadable ({})", err.kind()))
        };
    }
    let path = link.canonicalize().map_err(|e| format!("unresolvable ({})", e.kind()))?;
    if !path.starts_with(top) {
        return Err("refused: symlink out of the repo".into());
    }
    // The resolved path has no symlink left; one swapped in since then is
    // refused, so the file stays inside the repo. The type is checked on the
    // open handle, and a FIFO cannot hold this thread.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NONBLOCK | O_NOFOLLOW_ANY)
        .open(&path)
        .map_err(|e| format!("unreadable ({})", e.kind()))?;
    let meta = file.metadata().map_err(|e| format!("unreadable ({})", e.kind()))?;
    if !meta.is_file() {
        return Err("refused: not a regular file".into());
    }
    let mut bytes = Vec::new();
    // One byte more than allowed, so the bound holds whatever the metadata says.
    file.take(MAX_GLOSSARY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("unreadable ({})", e.kind()))?;
    if bytes.len() as u64 > MAX_GLOSSARY_BYTES {
        return Err(format!("refused: larger than {} KB", MAX_GLOSSARY_BYTES / 1024));
    }
    String::from_utf8(bytes).map(Some).map_err(|_| "refused: not UTF-8".into())
}

/// Entries of the file for the log; core decides which of them are valid.
fn entry_note(content: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(serde_json::Value::Array(entries)) => format!("{} entries", entries.len()),
        Ok(_) => "not a JSON array".into(),
        Err(_) => "invalid JSON".into(),
    }
}

/// Where the dictation goes: a directory or file, or why it is unknown, and
/// what said so (both for the log, without the path).
type Location = (Result<PathBuf, &'static str>, &'static str);

/// The glossary content for a dictation into `location`, and the log note.
fn load((dir, source): Location) -> (Option<String>, String) {
    let top = match dir.map_err(str::to_string).and_then(|dir| repo_top(&dir)) {
        Ok(Some(top)) => top,
        Ok(None) => return (None, format!("none ({source}: not in a repo)")),
        Err(reason) => return (None, format!("none ({source}: {reason})")),
    };
    match read_glossary(&top) {
        Ok(Some(content)) => {
            let note = format!("{} ({source})", entry_note(&content));
            (Some(content), note)
        }
        Ok(None) => (None, format!("none ({source}: repo has no {GLOSSARY_FILE})")),
        Err(reason) => (None, format!("{reason} ({source})")),
    }
}

/// herdr's focused pane decides; only without herdr the terminal's window.
fn terminal_location(herdr: HerdrPane, window: impl FnOnce() -> Result<PathBuf, &'static str>) -> Location {
    match herdr {
        HerdrPane::Dir(dir) => (Ok(dir.into()), "herdr pane"),
        HerdrPane::Unresolved => (Err("herdr gave no directory"), "herdr pane"),
        HerdrPane::NoHerdr => (window(), "terminal window"),
    }
}

/// The location for the frontmost app.
fn locate(front: &FrontApp, is_terminal: bool) -> Location {
    let window = || {
        let document = crate::context_hints::ax::document(front.pid)?;
        document_to_path(&document, &host_name()).ok_or("document is no local file")
    };
    if is_terminal {
        terminal_location(crate::detect::focused_herdr_pane(), window)
    } else {
        (window(), "editor window")
    }
}

/// The whole lookup on injected probes, so its order is testable: nothing is
/// looked up under Secure Input or for an unlisted app, and what was read is
/// dropped when Secure Input came on meanwhile (herdr takes a moment).
fn collect(
    editor_apps: &[String],
    terminal_apps: &[String],
    target_pid: Option<i32>,
    secure_input: impl Fn() -> bool,
    front: impl FnOnce() -> Option<FrontApp>,
    locate: impl FnOnce(&FrontApp, bool) -> Location,
) -> (Option<String>, String) {
    if secure_input() {
        return (None, "skipped: secure input".into());
    }
    let Some(front) = front() else {
        return (None, "skipped: no frontmost app".into());
    };
    if target_pid.is_some_and(|pid| pid != front.pid) {
        return (None, "skipped: target app no longer in front".into());
    }
    let is_terminal = terminal_apps.contains(&front.bundle_id);
    if !is_terminal && !editor_apps.contains(&front.bundle_id) {
        return (None, "skipped: app not in editorApps/terminalApps".into());
    }
    let result = load(locate(&front, is_terminal));
    if secure_input() {
        return (None, "dropped: secure input".into());
    }
    result
}

/// Tauri command: the raw content of the active repo's `.verba-glossary.json`,
/// `None` when there is none or on any failure. Runs off the main thread; the
/// frontend bounds how long it waits.
///
/// `target_pid`: the app a continuous session inserts into; the glossary of
/// another app that came to the front meanwhile is not read.
#[tauri::command]
pub async fn project_glossary(editor_apps: Vec<String>, terminal_apps: Vec<String>, target_pid: Option<i32>) -> Option<String> {
    let started = Instant::now();
    let (content, note) = tauri::async_runtime::spawn_blocking(move || {
        collect(&editor_apps, &terminal_apps, target_pid, crate::paste::secure_event_input_enabled, crate::detect::frontmost_app, locate)
    })
        .await
        .unwrap_or_else(|_| (None, "task panicked".into()));
    eprintln!("[Verba] project glossary: {note} in {} ms", started.elapsed().as_millis());
    content
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    /// A fresh directory, removed on drop.
    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("verba-glossary-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            // Resolved: the temp dir itself is behind a symlink on macOS.
            Temp(dir.canonicalize().unwrap())
        }
        fn repo(&self) -> PathBuf {
            let repo = self.0.join("repo");
            std::fs::create_dir_all(repo.join(".git")).unwrap();
            repo
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn document_urls_and_paths() {
        let p = |s: &str| document_to_path(s, "m4.local");
        assert_eq!(p("file:///Users/me/my%20repo/%C3%BCber.rs"), Some("/Users/me/my repo/über.rs".into()));
        assert_eq!(p("file://localhost/Users/me/a.rs"), Some("/Users/me/a.rs".into()));
        assert_eq!(p("/Users/me/a.rs"), Some("/Users/me/a.rs".into()));
        for own in ["file://m4.local/Users/me/my%20repo/", "file://M4/Users/me/my%20repo/"] {
            assert_eq!(p(own), Some("/Users/me/my repo/".into()), "{own:?}: this Mac");
        }
        assert_eq!(document_to_path("file://m4/Users/me", ""), None, "own host unknown");
        assert!(!host_name().is_empty());
        for no in ["", "a.rs", "https://example.com/a.rs", "vscode-remote://ssh/x", "file://other-host/a.rs"] {
            assert_eq!(p(no), None, "{no:?}");
        }
    }

    #[test]
    fn an_unreadable_directory_never_yields_the_outer_repo() {
        use std::os::unix::fs::PermissionsExt;
        let t = Temp::new("denied");
        let sub = t.repo().join("inner");
        std::fs::create_dir_all(&sub).unwrap();
        let mode = |m| std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(m)).unwrap();
        mode(0o000);
        let top = repo_top(&sub);
        mode(0o755);
        assert!(top.is_err(), "{top:?}");
    }

    #[test]
    fn repo_top_from_file_subdirectory_and_worktree() {
        let t = Temp::new("top");
        let repo = t.repo();
        let sub = repo.join("apps/mac");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("a.rs"), "").unwrap();
        assert_eq!(repo_top(&sub), Ok(Some(repo.clone())));
        assert_eq!(repo_top(&sub.join("a.rs")), Ok(Some(repo.clone())), "an editor gives a file");
        // A linked worktree has a `.git` file and is its own top.
        let worktree = repo.join("wt");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: ../.git/worktrees/wt\n").unwrap();
        assert_eq!(repo_top(&worktree), Ok(Some(worktree.clone())));
        assert_eq!(repo_top(&t.0), Ok(None), "not in a repo");
        assert!(repo_top(&repo.join("missing")).unwrap_err().contains("unresolvable"), "a deleted directory is no \"not in a repo\"");
    }

    #[test]
    fn reads_the_glossary_of_the_repo_around_the_directory() {
        let t = Temp::new("read");
        let repo = t.repo();
        let sub = repo.join("src");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(read_glossary(&repo), Ok(None), "no file is no error");
        std::fs::write(repo.join(GLOSSARY_FILE), r#"["Verba", {"term":"gRPC","important":true}]"#).unwrap();
        let (content, note) = load((Ok(sub), "herdr pane"));
        assert!(content.unwrap().contains("gRPC"));
        assert_eq!(note, "2 entries (herdr pane)", "counts only, no term");
    }

    #[test]
    fn a_symlink_out_of_the_repo_is_refused_one_inside_is_read() {
        let t = Temp::new("link");
        let repo = t.repo();
        // Shares the repo path as a string prefix: must not count as inside.
        let outside = t.0.join("repo-other");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("g.json"), r#"["outsideTerm"]"#).unwrap();
        symlink(outside.join("g.json"), repo.join(GLOSSARY_FILE)).unwrap();
        assert!(read_glossary(&repo).unwrap_err().contains("symlink"));
        let (content, note) = load((Ok(repo.clone()), "editor window"));
        assert!(content.is_none() && !note.contains("outside"), "{note}");

        std::fs::remove_file(repo.join(GLOSSARY_FILE)).unwrap();
        std::fs::write(repo.join("g.json"), r#"["inside"]"#).unwrap();
        symlink("g.json", repo.join(GLOSSARY_FILE)).unwrap();
        assert_eq!(read_glossary(&repo), Ok(Some(r#"["inside"]"#.into())));

        std::fs::remove_file(repo.join("g.json")).unwrap();
        assert!(read_glossary(&repo).is_err(), "a dangling symlink");
    }

    #[test]
    fn oversized_non_utf8_and_special_files_are_refused() {
        let t = Temp::new("size");
        let repo = t.repo();
        let file = repo.join(GLOSSARY_FILE);
        std::fs::write(&file, vec![b' '; MAX_GLOSSARY_BYTES as usize]).unwrap();
        assert!(read_glossary(&repo).unwrap().is_some(), "exactly the limit");
        std::fs::write(&file, vec![b' '; MAX_GLOSSARY_BYTES as usize + 1]).unwrap();
        assert!(read_glossary(&repo).unwrap_err().contains("larger"));
        std::fs::write(&file, [0xff, 0xfe]).unwrap();
        assert!(read_glossary(&repo).unwrap_err().contains("UTF-8"));
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(read_glossary(&repo).unwrap_err().contains("regular"));
        std::fs::remove_dir(&file).unwrap();
        // Must return instead of blocking on a FIFO without a writer.
        assert!(std::process::Command::new("mkfifo").arg(&file).status().unwrap().success());
        assert!(read_glossary(&repo).unwrap_err().contains("regular"));
    }

    #[test]
    fn an_unresolved_herdr_pane_never_falls_back_to_the_terminal_window() {
        let window = || Ok(PathBuf::from("/where/herdr/started"));
        assert_eq!(terminal_location(HerdrPane::Dir("/repo".into()), window), (Ok("/repo".into()), "herdr pane"));
        assert_eq!(terminal_location(HerdrPane::Unresolved, window), (Err("herdr gave no directory"), "herdr pane"));
        assert_eq!(terminal_location(HerdrPane::NoHerdr, window), (Ok("/where/herdr/started".into()), "terminal window"));
    }

    #[test]
    fn secure_input_and_unlisted_apps_load_nothing() {
        use std::cell::Cell;
        let t = Temp::new("collect");
        let repo = t.repo();
        std::fs::write(repo.join(GLOSSARY_FILE), r#"["Verba"]"#).unwrap();
        // `secure`: the answer of each check in turn; returns whether a location was looked up.
        let run_for = |target: Option<i32>, bundle: &str, secure: [bool; 2]| {
            let (checks, located) = (Cell::new(0), Cell::new(false));
            let (content, note) = collect(
                &["ed".into()],
                &["term".into()],
                target,
                || { checks.set(checks.get() + 1); secure[checks.get() - 1] },
                || Some(FrontApp { bundle_id: bundle.into(), pid: 1 }),
                |_, is_terminal| {
                    located.set(true);
                    assert_eq!(is_terminal, bundle == "term");
                    (Ok(repo.clone()), "test")
                },
            );
            (content.is_some(), located.get(), note)
        };
        let run = |bundle: &str, secure: [bool; 2]| run_for(None, bundle, secure);
        assert!(run_for(Some(1), "ed", [false, false]).0, "the target app is in front");
        assert_eq!(run_for(Some(2), "ed", [false, false]), (false, false, "skipped: target app no longer in front".into()));
        assert_eq!(run("term", [false, false]), (true, true, "1 entries (test)".into()));
        assert_eq!(run("ed", [false, false]), (true, true, "1 entries (test)".into()));
        assert_eq!(run("term", [true, true]), (false, false, "skipped: secure input".into()));
        assert_eq!(run("term", [false, true]), (false, true, "dropped: secure input".into()));
        let (loaded, located, note) = run("mail", [false, false]);
        assert!(!loaded && !located && note.starts_with("skipped: app not in"), "{note}");
    }

    #[test]
    fn the_log_note_never_quotes_the_file() {
        assert_eq!(entry_note("[1, \"x\"]"), "2 entries");
        assert_eq!(entry_note("{\"hunterTwo\": 1}"), "not a JSON array");
        assert_eq!(entry_note("hunterTwo"), "invalid JSON");
    }

    #[test]
    fn file_name_matches_core() {
        let ts = include_str!("../../../../packages/core/src/glossary.ts");
        assert!(ts.contains(&format!("export const PROJECT_GLOSSARY_FILE = '{GLOSSARY_FILE}';")));
    }
}
