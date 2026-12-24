//! Build script: Tauri's codegen plus the build stamp for "Über Verba" (VERBA-49).
//!
//! Embeds `VERBA_BUILD_COMMIT` (short commit, `+dirty` for uncommitted changes
//! to tracked files, `unknown` without git) and `VERBA_BUILD_DATE` (UTC,
//! `YYYY-MM-DD`). Both can be set from outside (same variable names) to
//! override git and the clock, e.g. for reproducible builds. A missing git is
//! never a build error.
//!
//! Re-run policy: Cargo re-runs a build script only when one of its
//! `rerun-if-*` inputs changed. Release builds (`just macos-build`) therefore
//! watch a path that never exists, so the stamp is recomputed on every build.
//! Debug builds watch only HEAD, the current branch ref and the index, so a dev
//! binary may show a stale date or a stale `+dirty` until the next commit/stage.

use std::path::PathBuf;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

// Shared with the crate (unit-tested there), so the calendar math has one copy.
#[path = "src/build_stamp.rs"]
mod build_stamp;
use build_stamp::civil_from_days;

fn main() {
    tauri_build::build();

    println!("cargo:rerun-if-env-changed=VERBA_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=VERBA_BUILD_DATE");
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        println!("cargo:rerun-if-changed=.verba-build-stamp-always-rerun");
    } else {
        for name in ["HEAD", "index"] {
            if let Some(path) = git_path(name) {
                println!("cargo:rerun-if-changed={}", path.display());
            }
        }
        if let Some(path) = git(&["symbolic-ref", "-q", "HEAD"]).and_then(|r| git_path(&r)) {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }

    let commit = env_override("VERBA_BUILD_COMMIT").unwrap_or_else(git_commit);
    let date = env_override("VERBA_BUILD_DATE").unwrap_or_else(today_utc);
    println!("cargo:rustc-env=VERBA_BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=VERBA_BUILD_DATE={date}");
    // VERBA-10: the release workflow sets VERBA_DISTRIBUTION=release for the
    // signed, notarized DMG; every other build counts as built from source.
    // Only the About note depends on it.
    println!("cargo:rerun-if-env-changed=VERBA_DISTRIBUTION");
    let distribution = match env_override("VERBA_DISTRIBUTION").as_deref() {
        Some("release") => "release",
        _ => "source",
    };
    println!("cargo:rustc-env=VERBA_DISTRIBUTION={distribution}");
}

fn env_override(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Runs git in the crate dir; `None` if git is missing, fails or prints nothing.
fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Absolute path of a file inside the git dir (works in worktrees, where
/// `.git` is a file).
fn git_path(name: &str) -> Option<PathBuf> {
    let p = PathBuf::from(git(&["rev-parse", "--git-path", name])?);
    let p = if p.is_absolute() {
        p
    } else {
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?).join(p)
    };
    p.exists().then_some(p)
}

fn git_commit() -> String {
    let Some(hash) = git(&["rev-parse", "--short=7", "HEAD"]) else {
        return "unknown".to_string();
    };
    // Tracked files only: untracked scratch files do not make a build dirty.
    let dirty = Command::new("git")
        .args(["status", "--porcelain", "--untracked-files=no"])
        .output()
        .map(|o| o.status.success() && !o.stdout.is_empty())
        .unwrap_or(false);
    if dirty {
        format!("{hash}+dirty")
    } else {
        hash
    }
}

fn today_utc() -> String {
    let Ok(since_epoch) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return "unknown".to_string();
    };
    let (y, m, d) = civil_from_days((since_epoch.as_secs() / 86_400) as i64);
    format!("{y:04}-{m:02}-{d:02}")
}
