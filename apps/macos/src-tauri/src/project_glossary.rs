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
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Mirrors core's `PROJECT_GLOSSARY_FILE` (test-checked).
const GLOSSARY_FILE: &str = ".verba-glossary.json";
/// Bytes of a glossary file that are accepted. The cleanup prompt carries the
/// whole glossary, so a huge file would cost tokens in every dictation.
const MAX_GLOSSARY_BYTES: u64 = 64 * 1024;

/// The local path of an `AXDocument` value: a `file://` URL (percent-encoded)
/// or a plain absolute path. Other schemes and foreign hosts give `None`.
pub(crate) fn document_to_path(document: &str) -> Option<PathBuf> {
    if document.starts_with('/') {
        return Some(PathBuf::from(document));
    }
    let url = tauri::Url::parse(document).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    url.to_file_path().ok()
}

/// The (resolved) top directory of the repo that contains `start`, a file or
/// directory: the nearest ancestor holding a `.git` (a directory, or a file in
/// a linked worktree or submodule).
pub(crate) fn repo_top(start: &Path) -> Option<PathBuf> {
    let start = start.canonicalize().ok()?;
    start
        .ancestors()
        .find(|dir| std::fs::symlink_metadata(dir.join(".git")).is_ok())
        .map(Path::to_path_buf)
}

/// Content of the glossary file in `top` (a resolved path from [`repo_top`]):
/// `Ok(None)` when there is none, `Err` with the reason (no path) when it is
/// refused or unreadable.
pub(crate) fn read_glossary(top: &Path) -> Result<Option<String>, String> {
    let link = top.join(GLOSSARY_FILE);
    if let Err(err) = std::fs::symlink_metadata(&link) {
        return if err.kind() == std::io::ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(format!("unreadable ({})", err.kind()))
        };
    }
    let path = link.canonicalize().map_err(|e| format!("unresolvable ({})", e.kind()))?;
    if !path.starts_with(top) {
        return Err("refused: symlink out of the repo".into());
    }
    let meta = std::fs::metadata(&path).map_err(|e| format!("unreadable ({})", e.kind()))?;
    // Before opening: opening a FIFO would block.
    if !meta.is_file() {
        return Err("refused: not a regular file".into());
    }
    let file = std::fs::File::open(&path).map_err(|e| format!("unreadable ({})", e.kind()))?;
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

/// The glossary content for a dictation into `dir`, and the log note.
fn load(dir: Option<PathBuf>, source: &str) -> (Option<String>, String) {
    let Some(dir) = dir else {
        return (None, format!("none ({source}: no directory)"));
    };
    let Some(top) = repo_top(&dir) else {
        return (None, format!("none ({source}: not in a repo)"));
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

fn collect(editor_apps: &[String], terminal_apps: &[String]) -> (Option<String>, String) {
    if crate::paste::secure_event_input_enabled() {
        return (None, "skipped: secure input".into());
    }
    let Some(front) = crate::detect::frontmost_app() else {
        return (None, "skipped: no frontmost app".into());
    };
    let is_terminal = terminal_apps.contains(&front.bundle_id);
    if !is_terminal && !editor_apps.contains(&front.bundle_id) {
        return (None, "skipped: app not in editorApps/terminalApps".into());
    }
    let window_dir = || crate::context_hints::ax::document(front.pid).as_deref().and_then(document_to_path);
    let (dir, source) = if is_terminal {
        match crate::detect::focused_herdr_pane_dir() {
            Some(dir) => (Some(PathBuf::from(dir)), "herdr pane"),
            None => (window_dir(), "terminal window"),
        }
    } else {
        (window_dir(), "editor window")
    };
    let (content, note) = load(dir, source);
    // The herdr call takes a moment: a password prompt may have come up.
    if crate::paste::secure_event_input_enabled() {
        return (None, "dropped: secure input".into());
    }
    (content, note)
}

/// Tauri command: the raw content of the active repo's `.verba-glossary.json`,
/// `None` when there is none or on any failure. Runs off the main thread; the
/// frontend bounds how long it waits.
#[tauri::command]
pub async fn project_glossary(editor_apps: Vec<String>, terminal_apps: Vec<String>) -> Option<String> {
    let started = Instant::now();
    let (content, note) = tauri::async_runtime::spawn_blocking(move || collect(&editor_apps, &terminal_apps))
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
        let p = |s: &str| document_to_path(s);
        assert_eq!(p("file:///Users/me/my%20repo/%C3%BCber.rs"), Some("/Users/me/my repo/über.rs".into()));
        assert_eq!(p("file://localhost/Users/me/a.rs"), Some("/Users/me/a.rs".into()));
        assert_eq!(p("/Users/me/a.rs"), Some("/Users/me/a.rs".into()));
        for no in ["", "a.rs", "https://example.com/a.rs", "vscode-remote://ssh/x", "file://other-host/a.rs"] {
            assert_eq!(p(no), None, "{no:?}");
        }
    }

    #[test]
    fn repo_top_from_file_subdirectory_and_worktree() {
        let t = Temp::new("top");
        let repo = t.repo();
        let sub = repo.join("apps/mac");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("a.rs"), "").unwrap();
        assert_eq!(repo_top(&sub).as_ref(), Some(&repo));
        assert_eq!(repo_top(&sub.join("a.rs")).as_ref(), Some(&repo), "an editor gives a file");
        // A linked worktree has a `.git` file and is its own top.
        let worktree = repo.join("wt");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: ../.git/worktrees/wt\n").unwrap();
        assert_eq!(repo_top(&worktree).as_ref(), Some(&worktree));
        assert_eq!(repo_top(&t.0), None, "not in a repo");
        assert_eq!(repo_top(&repo.join("missing")), None);
    }

    #[test]
    fn reads_the_glossary_of_the_repo_around_the_directory() {
        let t = Temp::new("read");
        let repo = t.repo();
        let sub = repo.join("src");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(read_glossary(&repo), Ok(None), "no file is no error");
        std::fs::write(repo.join(GLOSSARY_FILE), r#"["Verba", {"term":"gRPC","important":true}]"#).unwrap();
        let (content, note) = load(Some(sub), "herdr pane");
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
        let (content, note) = load(Some(repo.clone()), "editor window");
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
