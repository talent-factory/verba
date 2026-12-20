//! JSON-file key/value store (`<app config dir>/store.json`). Backs the
//! frontend `TauriKeyValueStore`; today it holds the API cost records
//! (`verba.costRecords`, VERBA-51).
//!
//! VERBA-48: writes are atomic (temp file + fsync + rename via
//! [`crate::fsutil::write_atomically`]), so a crash or full disk never leaves a
//! truncated file. A file that is not a valid JSON object is **moved aside**
//! (`store.json.corrupt-<ms>`) and the user is told, instead of being silently
//! reset. Unlike `config.json` (VERBA-43, where a broken file is refused and
//! left in place for the user to fix) this file is the app's own data: nobody
//! edits it by hand, so refusing every write would only stop cost tracking for
//! good. Keeping a backup preserves the data for recovery and lets the app go on.
//! A file that cannot be read at all (permissions, I/O) is neither moved nor
//! overwritten: load and set fail with an error instead.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Manager};

/// Serializes every read-modify-write of the file: the commands run on
/// blocking-pool threads, so two `kv_set` calls may overlap. (Their order is
/// kept by the frontend, which sends one write at a time — `TauriKeyValueStore`.)
static STORE_LOCK: Mutex<()> = Mutex::new(());

/// The result of reading the store file.
#[derive(Debug, PartialEq)]
pub(crate) struct Loaded {
    pub map: HashMap<String, Value>,
    /// Where a corrupt file was moved to (`None` if the file was fine or absent).
    pub backup: Option<PathBuf>,
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("store.json"))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// A free name next to `path` for the backup of a corrupt file
/// (`store.json.corrupt-<ms>`, then `-1`, `-2`, … if taken): an earlier
/// backup is never overwritten.
fn backup_path(path: &Path, stamp: u128) -> PathBuf {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let base = path.with_file_name(format!("{name}.corrupt-{stamp}"));
    if std::fs::symlink_metadata(&base).is_err() {
        return base;
    }
    (1..)
        .map(|i| path.with_file_name(format!("{name}.corrupt-{stamp}-{i}")))
        .find(|p| std::fs::symlink_metadata(p).is_err())
        .expect("an unbounded counter finds a free name")
}

/// Reads the store at `path`. Absent or empty (whitespace only) = empty map.
/// Not a valid JSON object (invalid JSON, not UTF-8, an array, …) = the file is
/// renamed to a backup and an empty map is returned with the backup's path.
/// Unreadable = error, the file is left alone.
pub(crate) fn load_at(path: &Path) -> Result<Loaded, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Loaded { map: HashMap::new(), backup: None })
        }
        Err(e) => return Err(format!("could not read {} ({e}); not overwriting it", path.display())),
    };
    // An empty file holds no data worth keeping (it is what a crash during the
    // old non-atomic `fs::write` left behind): start empty, nothing to back up.
    if bytes.iter().all(u8::is_ascii_whitespace) {
        eprintln!("[Verba] {} is empty; starting with an empty store", path.display());
        return Ok(Loaded { map: HashMap::new(), backup: None });
    }
    match serde_json::from_slice::<HashMap<String, Value>>(&bytes) {
        Ok(map) => Ok(Loaded { map, backup: None }),
        Err(parse_err) => {
            let backup = backup_path(path, now_ms());
            std::fs::rename(path, &backup).map_err(|e| {
                format!(
                    "{} is corrupt ({parse_err}) and could not be moved aside ({e}); not overwriting it",
                    path.display()
                )
            })?;
            eprintln!(
                "[Verba] {} was corrupt ({parse_err}); moved to {} and starting empty",
                path.display(),
                backup.display()
            );
            Ok(Loaded { map: HashMap::new(), backup: Some(backup) })
        }
    }
}

/// Sets `key` to `value` in the store at `path` and writes it atomically.
/// Returns the backup path if a corrupt file had to be moved aside first.
pub(crate) fn set_at(path: &Path, key: String, value: Value) -> Result<Option<PathBuf>, String> {
    let Loaded { mut map, backup } = load_at(path)?;
    map.insert(key, value);
    let json = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    crate::fsutil::write_atomically(path, json.as_bytes())
        .map_err(|e| format!("could not write {} ({e}); the file was not changed", path.display()))?;
    Ok(backup)
}

/// The user-facing note for a moved-aside store (German, like the tray).
pub(crate) const CORRUPT_NOTICE_PREFIX: &str = "Gespeicherte Verba-Daten (store.json) waren beschädigt und wurden gesichert unter";
pub(crate) const CORRUPT_NOTICE_SUFFIX: &str = "Die Kostenerfassung beginnt neu.";

fn corrupt_notice(backup: &Path) -> String {
    format!("{CORRUPT_NOTICE_PREFIX} {}. {CORRUPT_NOTICE_SUFFIX}", backup.display())
}

/// Tells the user a corrupt store was moved aside: a native notification
/// (best effort; may be off) — the backup path is also logged.
fn report_backup(app: &AppHandle, backup: Option<PathBuf>) {
    let Some(backup) = backup else { return };
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title("Verba").body(corrupt_notice(&backup)).show() {
        eprintln!("[Verba] notification failed: {e}");
    }
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Async + `spawn_blocking`: a sync command would run on the main thread
/// (Tauri v2), and the read, re-serialization and fsync of a growing file
/// would stall the tray, the HUD and IPC replies mid-dictation.
#[tauri::command]
pub async fn kv_load(app: AppHandle) -> Result<HashMap<String, Value>, String> {
    let path = store_path(&app)?;
    let loaded = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock();
        load_at(&path)
    })
    .await
    .map_err(|e| e.to_string())??;
    report_backup(&app, loaded.backup);
    Ok(loaded.map)
}

#[tauri::command]
pub async fn kv_set(app: AppHandle, key: String, value: Value) -> Result<(), String> {
    let path = store_path(&app)?;
    let backup = tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock();
        set_at(&path, key, value)
    })
    .await
    .map_err(|e| e.to_string())??;
    report_backup(&app, backup);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp() -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "verba-store-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn an_absent_file_loads_empty_and_is_created_on_set() {
        let dir = tmp();
        let path = dir.join("sub").join("store.json");
        assert_eq!(load_at(&path).unwrap(), Loaded { map: HashMap::new(), backup: None });
        assert_eq!(set_at(&path, "a".into(), json!(1)).unwrap(), None);
        let loaded = load_at(&path).unwrap();
        assert_eq!(loaded.map.get("a"), Some(&json!(1)));
        assert_eq!(names(path.parent().unwrap()), vec!["store.json"], "no temp file left");
    }

    #[test]
    fn a_valid_file_keeps_its_other_keys() {
        let dir = tmp();
        let path = dir.join("store.json");
        std::fs::write(&path, r#"{ "keep": [1, 2], "a": 0 }"#).unwrap();
        set_at(&path, "a".into(), json!("x")).unwrap();
        let map = load_at(&path).unwrap().map;
        assert_eq!(map.get("keep"), Some(&json!([1, 2])));
        assert_eq!(map.get("a"), Some(&json!("x")));
        assert_eq!(names(&dir), vec!["store.json"]);
    }

    #[test]
    fn a_corrupt_file_is_moved_aside_byte_for_byte_and_reported() {
        let dir = tmp();
        let path = dir.join("store.json");
        let broken = b"{ \"verba.costRecords\": [ {\"costUsd\": 0.1";
        std::fs::write(&path, broken).unwrap();
        let loaded = load_at(&path).unwrap();
        assert!(loaded.map.is_empty());
        let backup = loaded.backup.expect("a backup path");
        assert!(backup.file_name().unwrap().to_string_lossy().starts_with("store.json.corrupt-"));
        assert_eq!(std::fs::read(&backup).unwrap(), broken, "backup is the original bytes");
        assert!(!path.exists(), "the corrupt file is no longer in place");
        assert!(corrupt_notice(&backup).contains(&backup.display().to_string()));
    }

    #[test]
    fn a_set_on_a_corrupt_file_backs_it_up_then_writes_the_new_key() {
        let dir = tmp();
        let path = dir.join("store.json");
        std::fs::write(&path, "not json").unwrap();
        let backup = set_at(&path, "a".into(), json!(true)).unwrap().expect("a backup");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), "not json");
        assert_eq!(load_at(&path).unwrap().map.get("a"), Some(&json!(true)));
        assert_eq!(names(&dir).len(), 2, "store.json + one backup, no temp file: {:?}", names(&dir));
    }

    #[test]
    fn non_object_json_and_non_utf8_count_as_corrupt() {
        for content in [&b"[1, 2, 3]"[..], &b"\"text\""[..], &[0xff, 0xfe, 0x00][..]] {
            let dir = tmp();
            let path = dir.join("store.json");
            std::fs::write(&path, content).unwrap();
            let loaded = load_at(&path).unwrap();
            assert!(loaded.map.is_empty());
            assert_eq!(std::fs::read(loaded.backup.unwrap()).unwrap(), content);
        }
    }

    #[test]
    fn an_empty_file_loads_empty_without_a_backup() {
        let dir = tmp();
        let path = dir.join("store.json");
        std::fs::write(&path, " \n").unwrap();
        assert_eq!(load_at(&path).unwrap(), Loaded { map: HashMap::new(), backup: None });
        set_at(&path, "a".into(), json!(1)).unwrap();
        assert_eq!(names(&dir), vec!["store.json"]);
    }

    #[test]
    fn an_earlier_backup_is_never_overwritten() {
        let dir = tmp();
        let path = dir.join("store.json");
        std::fs::write(path.with_file_name("store.json.corrupt-7"), "old").unwrap();
        let next = backup_path(&path, 7);
        assert_eq!(next.file_name().unwrap(), "store.json.corrupt-7-1");
        std::fs::write(&next, "older").unwrap();
        assert_eq!(backup_path(&path, 7).file_name().unwrap(), "store.json.corrupt-7-2");
    }

    #[test]
    fn an_unreadable_file_is_neither_moved_nor_overwritten() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp();
        let path = dir.join("store.json");
        std::fs::write(&path, r#"{"a":1}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root can read anything; the check is meaningless then.
        if std::fs::read(&path).is_ok() {
            return;
        }
        assert!(load_at(&path).is_err());
        assert!(set_at(&path, "a".into(), json!(2)).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"a":1}"#);
        assert_eq!(names(&dir), vec!["store.json"]);
    }

    #[test]
    fn a_failed_write_leaves_the_old_file_and_no_temp_file() {
        let dir = tmp();
        // `store.json` is a non-empty folder: reading fails with an I/O error
        // (not NotFound) → refused before anything is written.
        let path = dir.join("store.json");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("keep"), "x").unwrap();
        assert!(set_at(&path, "a".into(), json!(1)).is_err());
        assert_eq!(names(&dir), vec!["store.json"]);
        assert_eq!(std::fs::read_to_string(path.join("keep")).unwrap(), "x");
    }

    #[test]
    fn the_atomic_write_removes_its_temp_file_when_the_rename_fails() {
        let dir = tmp();
        let target = dir.join("store.json");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("keep"), "x").unwrap();
        assert!(crate::fsutil::write_atomically(&target, b"{}").is_err());
        assert_eq!(names(&dir), vec!["store.json"]);
    }
}
