//! Reads the user's JSON config file (`~/.config/verba/config.json`, honoring
//! `$XDG_CONFIG_HOME`) for the frontend, and writes single keys for the tray
//! menu. Parsing and validation of settings happen on the frontend. Writes
//! never destroy the user's file (VERBA-43): a file that is unreadable, not
//! valid JSON or not an object is left untouched; a valid one is replaced
//! atomically (temp file + fsync + rename, permissions kept), through a
//! symlink to its target.

use std::path::{Path, PathBuf};

/// The bundled default templates — the same file the frontend imports.
pub const DEFAULT_TEMPLATES_JSON: &str =
    include_str!("../../../../packages/core/src/config/defaultTemplates.json");

/// `$XDG_CONFIG_HOME/verba/config.json` if that var is set and non-empty, else
/// `$HOME/.config/verba/config.json`. `None` if `HOME` is also unavailable.
pub(crate) fn config_path() -> Option<PathBuf> {
    let base = match std::env::var("XDG_CONFIG_HOME") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => PathBuf::from(std::env::var("HOME").ok()?).join(".config"),
    };
    Some(base.join("verba").join("config.json"))
}

/// The raw config text for a read result: `"{}"` if the file is absent, an
/// error if it exists but cannot be read (permissions, I/O, not UTF-8). The
/// frontend treats an error like a malformed file: defaults, and no history
/// pruning with them (VERBA-13).
fn config_text(read: std::io::Result<String>) -> Result<String, String> {
    match read {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".to_string()),
        Err(e) => Err(format!("could not read config.json: {e}")),
    }
}

/// Returns the raw contents of the config file, `"{}"` if it is absent, an
/// error if it exists but is unreadable. The frontend parses and applies defaults.
#[tauri::command]
pub fn read_config() -> Result<String, String> {
    match config_path() {
        Some(p) => config_text(std::fs::read_to_string(p)),
        None => Ok("{}".to_string()),
    }
}

/// The object a tray change is written into: `{}` for an absent file, the
/// parsed object otherwise. A file that cannot be read, is not valid JSON or
/// is not an object is an error: overwriting it would destroy the user's
/// config (and, for history, re-enable pruning with defaults).
fn root_for_write(read: std::io::Result<String>) -> Result<serde_json::Value, String> {
    let text = match read {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::json!({})),
        Err(e) => return Err(format!("config.json is not readable ({e}); not overwriting it")),
    };
    if text.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Err("config.json is not a JSON object; fix it first, not overwriting it".into()),
        Err(e) => Err(format!("config.json is not valid JSON ({e}); fix it first, not overwriting it")),
    }
}

/// Sets `dotted` (e.g. `"transcription.language"`) to `value` inside `root`,
/// creating intermediate objects and coercing non-object levels to objects.
pub fn set_json_key(root: &mut serde_json::Value, dotted: &str, value: serde_json::Value) {
    if !root.is_object() {
        *root = serde_json::json!({});
    }
    let parts: Vec<&str> = dotted.split('.').collect();
    let mut cur = root;
    for part in &parts[..parts.len() - 1] {
        let obj = cur.as_object_mut().expect("coerced to object above/below");
        let entry = obj
            .entry((*part).to_string())
            .or_insert_with(|| serde_json::json!({}));
        if !entry.is_object() {
            *entry = serde_json::json!({});
        }
        cur = entry;
    }
    if let Some(obj) = cur.as_object_mut() {
        obj.insert(parts[parts.len() - 1].to_string(), value);
    }
}

/// The file a write to `path` must change (VERBA-43). A symlinked config (e.g.
/// into a dotfiles repo) is resolved to its target, so the target is updated
/// in place and the link survives — replacing the link by a plain file would
/// silently detach the user's config from where they keep it. A dangling link
/// is an error: writing would either fail or create a stray file elsewhere.
fn write_target(path: &Path) -> Result<PathBuf, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path.to_path_buf()),
        Err(e) => Err(format!("{} is not accessible ({e}); not writing it", path.display())),
        Ok(m) if m.file_type().is_symlink() => std::fs::canonicalize(path).map_err(|e| {
            format!("{} is a symlink whose target is missing or unreachable ({e}); not writing it", path.display())
        }),
        Ok(_) => Ok(path.to_path_buf()),
    }
}

/// The parsed object at `path` that a change would be written into, plus the
/// file to write. Errors name the path and mean: nothing may be written.
fn prepare_write(path: &Path) -> Result<(PathBuf, serde_json::Value), String> {
    let target = write_target(path)?;
    // `rename` only needs a writable directory, so it would replace a file the
    // user made read-only on purpose (a plain write used to fail with EACCES).
    if std::fs::metadata(&target).is_ok_and(|m| m.permissions().readonly()) {
        return Err(format!("{} is read-only; not writing it", target.display()));
    }
    let root = root_for_write(std::fs::read_to_string(&target))
        .map_err(|e| format!("{e} ({})", target.display()))?;
    Ok((target, root))
}

/// Why a tray change to the config file would be refused right now, or `None`
/// if it would be written. Drives the tray warning entry (VERBA-43).
pub fn config_write_blocked() -> Option<String> {
    prepare_write(&config_path()?).err()
}

/// Replaces `target` with `bytes` atomically: a temp file in the same
/// directory (same file system, so `rename` is atomic), written and fsynced,
/// carrying the original file's permission bits, then renamed over `target`.
/// A crash or full disk leaves either the old or the new file, never a
/// truncated one; the temp file is removed on every error path.
fn write_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);

    let dir = target.parent().ok_or_else(|| format!("{} has no parent directory", target.display()))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("could not create {} ({e})", dir.display()))?;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let original_perms = std::fs::metadata(target).ok().map(|m| m.permissions());

    let result = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        if let Some(perms) = original_perms {
            f.set_permissions(perms)?;
        }
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, target)?;
        // Persist the rename itself; best effort (the data is already safe).
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
        Ok(())
    })();
    result.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("could not write {} ({e}); the file was not changed", target.display())
    })
}

/// [`write_config_key`] against an explicit path (tests use a temp dir; never
/// set `XDG_CONFIG_HOME` in tests — env vars are process-wide).
fn write_config_key_at(path: &Path, dotted: &str, value: serde_json::Value) -> Result<(), String> {
    let (target, mut root) = prepare_write(path)?;
    set_json_key(&mut root, dotted, value);
    let mut pretty = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    pretty.push('\n');
    write_atomically(&target, pretty.as_bytes())
}

/// Reads the config file (or `{}` if absent), sets `dotted` to `value`, and
/// writes the result back as pretty JSON (creating `~/.config/verba/` if
/// needed), atomically and through a symlink to its target (VERBA-43).
/// Refuses (error naming the path) when the existing file is unreadable or
/// malformed, see [`root_for_write`] — the file is then left byte-for-byte
/// unchanged. Comments in the original file are lost (JSON round-trip).
pub fn write_config_key(dotted: &str, value: serde_json::Value) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "no HOME/XDG_CONFIG_HOME".to_string())?;
    write_config_key_at(&path, dotted, value)
}

/// Creates `path` as `{}` only if nothing exists there (not even a dangling
/// symlink): `create_new` is O_EXCL, so an existing file is never truncated,
/// even if it appeared after a check. Used before opening the file in an editor.
pub fn ensure_config_exists_at(path: &Path) -> Result<(), String> {
    if std::fs::symlink_metadata(path).is_ok() {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not create {} ({e})", dir.display()))?;
    }
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut f) => {
            use std::io::Write;
            f.write_all(b"{}\n").map_err(|e| format!("could not write {} ({e})", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(format!("could not create {} ({e})", path.display())),
    }
}

/// Returns the string at `dotted` in `root`, or `default` if the key is missing
/// or its value is not a string. Pure (no I/O) so the traversal is unit-testable.
fn value_at(root: &serde_json::Value, dotted: &str, default: &str) -> String {
    let mut cur = root;
    for part in dotted.split('.') {
        match cur.get(part) {
            Some(v) => cur = v,
            None => return default.to_string(),
        }
    }
    cur.as_str().unwrap_or(default).to_string()
}

/// Returns the string at `dotted` in the config file, or `default` if the file
/// is absent/malformed or the key is missing/not-a-string.
pub fn read_config_value(dotted: &str, default: &str) -> String {
    let root: serde_json::Value = config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    value_at(&root, dotted, default)
}

/// Returns the bool at `dotted` in `root`, or `default` if the key is missing
/// or not a JSON bool. Pure, like [`value_at`].
fn bool_at(root: &serde_json::Value, dotted: &str, default: bool) -> bool {
    let mut cur = root;
    for part in dotted.split('.') {
        match cur.get(part) {
            Some(v) => cur = v,
            None => return default,
        }
    }
    cur.as_bool().unwrap_or(default)
}

/// Returns the bool at `dotted` in the config file (for tray checkmarks), or
/// `default` if the file is absent/malformed or the key is missing/not-a-bool.
pub fn read_config_bool(dotted: &str, default: bool) -> bool {
    let root: serde_json::Value = config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    bool_at(&root, dotted, default)
}

/// A JSON value counts as a valid template entry only if it is an object with
/// a non-empty string `name` and a string `prompt` — mirrors the per-entry
/// check inside the TS `isTemplateArray` predicate in
/// `packages/core/src/config.ts` (the non-empty-array rule lives on
/// [`template_choices_from_value`], matching `isTemplateArray`'s `length > 0`).
fn is_valid_template_entry(t: &serde_json::Value) -> bool {
    t.is_object()
        && t.get("name")
            .and_then(|n| n.as_str())
            .is_some_and(|s| !s.trim().is_empty())
        && t.get("prompt").is_some_and(|p| p.is_string())
}

/// Returns `(label, name)` pairs for the tray "Vorlage" submenu. Uses the
/// config's `templates` array only if it is a non-empty array and *every*
/// entry is valid (see [`is_valid_template_entry`]) — all-or-nothing, to stay
/// in lockstep with the TS `isTemplateArray` reader. Otherwise falls back to
/// parsing `default_json`. `label` prefixes the emoji `icon` when present.
pub fn template_choices_from_value(
    cfg: &serde_json::Value,
    default_json: &str,
) -> Vec<(String, String)> {
    let arr: Vec<serde_json::Value> = match cfg.get("templates").and_then(|v| v.as_array()) {
        Some(a) if !a.is_empty() && a.iter().all(is_valid_template_entry) => a.clone(),
        _ => serde_json::from_str(default_json).unwrap_or_default(),
    };
    arr.iter()
        .filter_map(|t| {
            let name = t.get("name").and_then(|n| n.as_str())?;
            let label = match t.get("icon").and_then(|i| i.as_str()) {
                Some(icon) if !icon.is_empty() => format!("{icon} {name}"),
                _ => name.to_string(),
            };
            Some((label, name.to_string()))
        })
        .collect()
}

/// Reads the config file (or `{}`) and returns the tray template choices.
pub fn read_template_choices() -> Vec<(String, String)> {
    let cfg: serde_json::Value = config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    template_choices_from_value(&cfg, DEFAULT_TEMPLATES_JSON)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn io_err(kind: std::io::ErrorKind) -> std::io::Result<String> {
        Err(std::io::Error::new(kind, "x"))
    }

    #[test]
    fn a_malformed_or_unreadable_config_is_never_overwritten() {
        assert!(root_for_write(Ok("{ \"history\": { \"retentionDays\": 0 }, }".into())).is_err());
        assert!(root_for_write(Ok("[1, 2]".into())).is_err());
        assert!(root_for_write(io_err(std::io::ErrorKind::PermissionDenied)).is_err());
        assert!(root_for_write(io_err(std::io::ErrorKind::InvalidData)).is_err());
    }

    /// A fresh directory per call (tests run in parallel: a counter, not a clock).
    fn tmp() -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "verba-config-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Names in `dir` other than `keep` (leftover temp files).
    fn others(dir: &Path, keep: &[&str]) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| !keep.contains(&n.as_str()))
            .collect()
    }

    fn read_json(p: &Path) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn an_absent_file_and_directory_are_created() {
        let dir = tmp();
        let path = dir.join("verba").join("config.json");
        write_config_key_at(&path, "transcription.language", serde_json::json!("de")).unwrap();
        assert_eq!(read_json(&path), serde_json::json!({ "transcription": { "language": "de" } }));
        assert!(others(path.parent().unwrap(), &["config.json"]).is_empty());
    }

    #[test]
    fn a_valid_file_keeps_its_other_keys() {
        let dir = tmp();
        let path = dir.join("config.json");
        std::fs::write(&path, r#"{ "glossary": ["Verba"], "language": "auto" }"#).unwrap();
        write_config_key_at(&path, "language", serde_json::json!("de")).unwrap();
        assert_eq!(read_json(&path), serde_json::json!({ "glossary": ["Verba"], "language": "de" }));
        assert!(others(&dir, &["config.json"]).is_empty());
    }

    #[test]
    fn invalid_or_non_object_files_stay_byte_for_byte_unchanged() {
        for original in ["{ \"language\": \"de\", }", "[1, 2]", "\"text\"", "{ broken"] {
            let dir = tmp();
            let path = dir.join("config.json");
            std::fs::write(&path, original).unwrap();
            let err = write_config_key_at(&path, "language", serde_json::json!("en")).unwrap_err();
            assert!(err.contains(&path.display().to_string()), "error names the path: {err}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
            assert!(others(&dir, &["config.json"]).is_empty());
            assert!(config_write_blocked_at(&path).is_some());
        }
    }

    fn config_write_blocked_at(path: &Path) -> Option<String> {
        prepare_write(path).err()
    }

    #[test]
    fn a_directory_in_place_of_the_file_is_refused() {
        let dir = tmp();
        let path = dir.join("config.json");
        std::fs::create_dir(&path).unwrap();
        assert!(write_config_key_at(&path, "language", serde_json::json!("de")).is_err());
        assert!(path.is_dir());
    }

    #[test]
    fn permissions_of_the_original_file_are_kept() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp();
        let path = dir.join("config.json");
        std::fs::write(&path, "{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        write_config_key_at(&path, "language", serde_json::json!("de")).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn a_read_only_file_is_not_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp();
        let path = dir.join("config.json");
        std::fs::write(&path, r#"{"a":1}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
        let err = write_config_key_at(&path, "language", serde_json::json!("de")).unwrap_err();
        assert!(err.contains("read-only") && err.contains(&path.display().to_string()), "{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"a":1}"#);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o444);
        assert!(others(&dir, &["config.json"]).is_empty());
        assert!(config_write_blocked_at(&path).is_some());
    }

    #[test]
    fn a_symlinked_config_updates_the_target_and_keeps_the_link() {
        let dir = tmp();
        let real = dir.join("dotfiles").join("verba.json");
        std::fs::create_dir_all(real.parent().unwrap()).unwrap();
        std::fs::write(&real, r#"{ "glossary": ["x"] }"#).unwrap();
        let link = dir.join("config.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        write_config_key_at(&link, "language", serde_json::json!("de")).unwrap();

        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(read_json(&real), serde_json::json!({ "glossary": ["x"], "language": "de" }));
        assert!(others(real.parent().unwrap(), &["verba.json"]).is_empty());
    }

    #[test]
    fn a_dangling_symlink_is_refused_and_left_alone() {
        let dir = tmp();
        let link = dir.join("config.json");
        std::os::unix::fs::symlink(dir.join("missing.json"), &link).unwrap();
        let err = write_config_key_at(&link, "language", serde_json::json!("de")).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert!(!dir.join("missing.json").exists());
    }

    #[test]
    fn a_failed_write_leaves_no_temp_file_and_the_original_intact() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp();
        let sub = dir.join("ro");
        std::fs::create_dir(&sub).unwrap();
        let path = sub.join("config.json");
        std::fs::write(&path, r#"{"a":1}"#).unwrap();
        // A read-only directory: the temp file cannot be created.
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o500)).unwrap();
        let res = write_config_key_at(&path, "language", serde_json::json!("de"));
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(res.unwrap_err().contains("not changed"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"a":1}"#);
        assert!(others(&sub, &["config.json"]).is_empty());
    }

    #[test]
    fn ensure_config_exists_never_overwrites() {
        let dir = tmp();
        let path = dir.join("verba").join("config.json");
        ensure_config_exists_at(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}\n");

        std::fs::write(&path, "{ invalid but mine").unwrap();
        ensure_config_exists_at(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ invalid but mine");

        // A dangling symlink is left alone too (no file created at its target).
        let link = dir.join("link.json");
        std::os::unix::fs::symlink(dir.join("nowhere.json"), &link).unwrap();
        ensure_config_exists_at(&link).unwrap();
        assert!(!dir.join("nowhere.json").exists());
    }

    #[test]
    fn an_absent_empty_or_valid_config_is_written() {
        assert_eq!(root_for_write(io_err(std::io::ErrorKind::NotFound)).unwrap(), serde_json::json!({}));
        assert_eq!(root_for_write(Ok("  ".into())).unwrap(), serde_json::json!({}));
        assert_eq!(root_for_write(Ok("{\"a\":1}".into())).unwrap(), serde_json::json!({"a": 1}));
    }

    #[test]
    fn read_config_reports_unreadable_files_but_not_absent_ones() {
        assert_eq!(config_text(io_err(std::io::ErrorKind::NotFound)).unwrap(), "{}");
        assert!(config_text(io_err(std::io::ErrorKind::PermissionDenied)).is_err());
        assert!(config_text(io_err(std::io::ErrorKind::InvalidData)).is_err());
        assert_eq!(config_text(Ok("{\"x\":1}".into())).unwrap(), "{\"x\":1}");
    }

    #[test]
    fn bool_at_reads_nested_bools_and_falls_back() {
        let root = serde_json::json!({ "history": { "saveAudio": true, "s": "true" } });
        assert!(bool_at(&root, "history.saveAudio", false));
        // a string "true" is not a bool → default
        assert!(!bool_at(&root, "history.s", false));
        assert!(bool_at(&root, "history.missing", true));
        assert!(!bool_at(&root, "nope.saveAudio", false));
    }

    #[test]
    fn read_config_never_panics_and_returns_nonempty() {
        // Regardless of whether a config file exists on the test machine, the
        // command must never panic; a readable or absent file yields a
        // non-empty string. Parsing and default-handling are covered by the
        // frontend `loadConfig` tests.
        if let Ok(text) = read_config() {
            assert!(!text.is_empty());
        }
    }

    #[test]
    fn config_path_ends_with_verba_config_json() {
        if let Some(p) = config_path() {
            assert!(p.ends_with("verba/config.json"));
        }
    }

    #[test]
    fn set_json_key_creates_nested_object() {
        let mut v = serde_json::json!({});
        set_json_key(&mut v, "transcription.language", serde_json::json!("de"));
        assert_eq!(v, serde_json::json!({ "transcription": { "language": "de" } }));
    }

    #[test]
    fn set_json_key_overwrites_existing_leaf_and_preserves_siblings() {
        let mut v = serde_json::json!({ "language": "auto", "glossary": ["x"] });
        set_json_key(&mut v, "language", serde_json::json!("de"));
        assert_eq!(v, serde_json::json!({ "language": "de", "glossary": ["x"] }));
    }

    #[test]
    fn value_at_reads_nested_keys_and_falls_back_to_default() {
        let cfg = serde_json::json!({
            "transcription": { "language": "de" },
            "language": "auto",
            "glossary": ["x"],
        });
        // present nested string
        assert_eq!(value_at(&cfg, "transcription.language", "multi"), "de");
        // present flat string
        assert_eq!(value_at(&cfg, "language", "auto"), "auto");
        // missing key → default
        assert_eq!(value_at(&cfg, "transcription.provider", "deepgram"), "deepgram");
        // present but not a string (array) → default
        assert_eq!(value_at(&cfg, "glossary", "fallback"), "fallback");
    }

    #[test]
    fn set_json_key_coerces_non_object_root() {
        let mut v = serde_json::json!(5);
        set_json_key(&mut v, "a.b", serde_json::json!("x"));
        assert_eq!(v, serde_json::json!({ "a": { "b": "x" } }));
    }

    #[test]
    fn template_choices_uses_config_templates_when_present() {
        let cfg = serde_json::json!({
            "templates": [ { "name": "Custom", "prompt": "x", "icon": "🎯" } ]
        });
        let choices = template_choices_from_value(&cfg, DEFAULT_TEMPLATES_JSON);
        assert_eq!(choices, vec![("🎯 Custom".to_string(), "Custom".to_string())]);
    }

    #[test]
    fn template_choices_falls_back_to_bundled_defaults() {
        let choices = template_choices_from_value(&serde_json::json!({}), DEFAULT_TEMPLATES_JSON);
        assert_eq!(choices.len(), 10);
        assert_eq!(choices[0].1, "Freitext");
        assert_eq!(choices[0].0, "✏️ Freitext");
    }

    #[test]
    fn template_choices_falls_back_when_any_entry_is_invalid() {
        // non-array templates → defaults
        let bad = serde_json::json!({ "templates": "nope" });
        assert_eq!(template_choices_from_value(&bad, DEFAULT_TEMPLATES_JSON).len(), 10);
        // a mixed array where one entry lacks a valid name/prompt is entirely
        // invalid (all-or-nothing) → falls back to the 10 bundled defaults,
        // matching the TS `isTemplateArray` semantics.
        let mixed = serde_json::json!({
            "templates": [ { "prompt": "no name" }, { "name": "Ok", "prompt": "y" } ]
        });
        let choices = template_choices_from_value(&mixed, DEFAULT_TEMPLATES_JSON);
        assert_eq!(choices.len(), 10);
        assert_eq!(choices[0].1, "Freitext");
    }

    #[test]
    fn template_choices_falls_back_when_name_is_whitespace_only() {
        // A whitespace-only `name` must be treated as invalid, mirroring the
        // TS `nonEmptyString` helper (`s.trim().length > 0`) in
        // apps/macos/src/config/verbaConfig.ts.
        let cfg = serde_json::json!({
            "templates": [ { "name": "   ", "prompt": "x" } ]
        });
        let choices = template_choices_from_value(&cfg, DEFAULT_TEMPLATES_JSON);
        assert_eq!(choices.len(), 10);
        assert_eq!(choices[0].1, "Freitext");
    }

    #[test]
    fn template_choices_uses_multi_entry_config_templates_verbatim() {
        let cfg = serde_json::json!({
            "templates": [
                { "name": "Custom", "prompt": "x", "icon": "🎯" },
                { "name": "Other", "prompt": "y" },
            ]
        });
        let choices = template_choices_from_value(&cfg, DEFAULT_TEMPLATES_JSON);
        assert_eq!(
            choices,
            vec![
                ("🎯 Custom".to_string(), "Custom".to_string()),
                ("Other".to_string(), "Other".to_string()),
            ]
        );
    }
}
