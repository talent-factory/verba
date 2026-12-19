//! Local dictation history (VERBA-13): SQLite (`rusqlite`, bundled build with
//! FTS5) in the app data dir, never synced anywhere.
//!
//! - **Storage:** one table `entries` plus an external-content FTS5 index
//!   (`trigram` tokenizer → case-insensitive substring search, so a part of a
//!   German compound matches). WAL, so a reader in another process (the planned
//!   MCP server, VERBA-14) can read while the app writes. Schema version in
//!   `PRAGMA user_version`; external readers use the stable view `history_v1`.
//! - **Privacy:** deleted text is removed from the FTS index (FTS5
//!   `secure-delete`) and its pages overwritten (`PRAGMA secure_delete`), and
//!   the WAL is truncated after deletes (if a reader pins it, retried after
//!   the next write and at the next open); "clear all" removes the database files (`-wal`/`-shm` included) and every stored
//!   audio file. Audio is only copied here when the user enabled
//!   `history.saveAudio`; files are removed explicitly (SQL triggers can't).
//! - **Policy lives in the frontend:** retention/limits/enabled come from the
//!   macOS config (`verbaConfig.ts`), passed in with each call.
//!
//! [`HistoryDb`] is the read-write store owned by the app; [`HistoryReader`]
//! opens the same file read-only for external consumers.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

/// Database file name inside the history directory.
pub const DB_FILE: &str = "history.sqlite";
/// Sub-directory for opt-in audio recordings (`<entry id>.wav`).
pub const AUDIO_DIR: &str = "history-audio";
/// Current schema version (`PRAGMA user_version`).
pub const SCHEMA_VERSION: i64 = 1;
/// FTS5's trigram tokenizer matches nothing for queries shorter than this.
const MIN_FTS_CHARS: usize = 3;
/// Upper bound on one result page, whatever the caller asks for.
const MAX_PAGE: u32 = 500;
const MS_PER_DAY: i64 = 86_400_000;

const MIGRATION_V1: &str = "
CREATE TABLE entries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        INTEGER NOT NULL,
  raw_transcript    TEXT    NOT NULL,
  cleaned_text      TEXT    NOT NULL,
  template_name     TEXT,
  cleanup_status    TEXT    NOT NULL,
  delivery          TEXT    NOT NULL,
  intent            TEXT    NOT NULL,
  target_bundle_id  TEXT,
  target_app_name   TEXT,
  detected_language TEXT,
  audio_file        TEXT
);
CREATE INDEX entries_created_at ON entries(created_at);
CREATE VIRTUAL TABLE entries_fts USING fts5(
  raw_transcript, cleaned_text,
  content = 'entries', content_rowid = 'id',
  tokenize = 'trigram'
);
-- FTS5 normally only adds delete-keys and keeps the old index entries until a
-- merge, so deleted text stays reconstructible from entries_fts_data. With
-- 'secure-delete' (persistent, FTS5 >= 3.42) they are really removed.
INSERT INTO entries_fts(entries_fts, rank) VALUES('secure-delete', 1);
CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, raw_transcript, cleaned_text)
  VALUES (new.id, new.raw_transcript, new.cleaned_text);
END;
CREATE TRIGGER entries_ad AFTER DELETE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, raw_transcript, cleaned_text)
  VALUES ('delete', old.id, old.raw_transcript, old.cleaned_text);
END;
CREATE TRIGGER entries_au AFTER UPDATE OF raw_transcript, cleaned_text ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, raw_transcript, cleaned_text)
  VALUES ('delete', old.id, old.raw_transcript, old.cleaned_text);
  INSERT INTO entries_fts(rowid, raw_transcript, cleaned_text)
  VALUES (new.id, new.raw_transcript, new.cleaned_text);
END;
CREATE VIEW history_v1 AS
  SELECT id, created_at, raw_transcript, cleaned_text, template_name,
         target_bundle_id, target_app_name, delivery
  FROM entries;
";

/// A new entry as the dictation flow reports it (camelCase over IPC).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewEntry {
    pub created_at: i64,
    pub raw_transcript: String,
    pub cleaned_text: String,
    pub template_name: Option<String>,
    /// `cleaned` | `raw-fallback` | `skipped`
    pub cleanup_status: String,
    /// `pasted` | `herdr` | `not-submitted` | `shown` | `failed`
    pub delivery: String,
    /// `insert` | `submit`
    pub intent: String,
    pub target_bundle_id: Option<String>,
    pub target_app_name: Option<String>,
    pub detected_language: Option<String>,
}

/// A stored entry (camelCase over IPC; field names match the VS Code
/// `HistoryRecord` where the meaning is the same).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: i64,
    /// ms since epoch (VS Code: `timestamp`).
    pub timestamp: i64,
    pub raw_transcript: String,
    pub cleaned_text: String,
    pub template_name: Option<String>,
    pub cleanup_status: String,
    pub delivery: String,
    pub intent: String,
    pub target_bundle_id: Option<String>,
    pub target_app_name: Option<String>,
    pub detected_language: Option<String>,
    pub has_audio: bool,
}

const ENTRY_COLUMNS: &str = "e.id, e.created_at, e.raw_transcript, e.cleaned_text, e.template_name, \
    e.cleanup_status, e.delivery, e.intent, e.target_bundle_id, e.target_app_name, \
    e.detected_language, e.audio_file";

fn entry_from_row(row: &Row<'_>) -> rusqlite::Result<Entry> {
    Ok(Entry {
        id: row.get(0)?,
        timestamp: row.get(1)?,
        raw_transcript: row.get(2)?,
        cleaned_text: row.get(3)?,
        template_name: row.get(4)?,
        cleanup_status: row.get(5)?,
        delivery: row.get(6)?,
        intent: row.get(7)?,
        target_bundle_id: row.get(8)?,
        target_app_name: row.get(9)?,
        detected_language: row.get(10)?,
        has_audio: row.get::<_, Option<String>>(11)?.is_some(),
    })
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Quotes user input as one FTS5 string (phrase): every character is literal,
/// so `AND`, `*`, `:` or `"` in a search never become query syntax.
fn fts_phrase(query: &str) -> String {
    format!("\"{}\"", query.replace('"', "\"\""))
}

/// Search and list, shared by the read-write store and the read-only reader.
/// Newest first. An empty query lists; a query shorter than the trigram
/// minimum falls back to a substring scan (ASCII case-insensitive).
fn search_on(conn: &Connection, query: &str, limit: u32, offset: u32) -> Result<Vec<Entry>, String> {
    let limit = i64::from(limit.clamp(1, MAX_PAGE));
    let offset = i64::from(offset);
    let q = query.trim();
    let (sql, arg): (String, Option<String>) = if q.is_empty() {
        (
            format!("SELECT {ENTRY_COLUMNS} FROM entries e ORDER BY e.created_at DESC, e.id DESC LIMIT ?1 OFFSET ?2"),
            None,
        )
    } else if q.chars().count() >= MIN_FTS_CHARS {
        (
            format!(
                "SELECT {ENTRY_COLUMNS} FROM entries e JOIN entries_fts f ON f.rowid = e.id \
                 WHERE entries_fts MATCH ?3 ORDER BY e.created_at DESC, e.id DESC LIMIT ?1 OFFSET ?2"
            ),
            Some(fts_phrase(q)),
        )
    } else {
        (
            format!(
                "SELECT {ENTRY_COLUMNS} FROM entries e \
                 WHERE instr(lower(e.raw_transcript), lower(?3)) > 0 OR instr(lower(e.cleaned_text), lower(?3)) > 0 \
                 ORDER BY e.created_at DESC, e.id DESC LIMIT ?1 OFFSET ?2"
            ),
            Some(q.to_string()),
        )
    };
    let mut stmt = conn.prepare(&sql).map_err(err)?;
    let rows = match arg {
        Some(a) => stmt.query_map(params![limit, offset, a], entry_from_row),
        None => stmt.query_map(params![limit, offset], entry_from_row),
    }
    .map_err(err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(err)
}

fn get_on(conn: &Connection, id: i64) -> Result<Option<Entry>, String> {
    conn.query_row(
        &format!("SELECT {ENTRY_COLUMNS} FROM entries e WHERE e.id = ?1"),
        params![id],
        entry_from_row,
    )
    .optional()
    .map_err(err)
}

/// Read-write history store (the app). Not `Sync`: wrap it in a `Mutex`.
pub struct HistoryDb {
    conn: Connection,
    dir: PathBuf,
    /// The DB was written by a newer Verba: read, but never write.
    read_only: bool,
    /// A delete happened but the WAL could not be truncated (a reader held
    /// it): deleted text may still sit in `-wal`. Retried after every write
    /// and at the next open.
    wal_dirty: bool,
}

impl HistoryDb {
    /// Opens (creating if needed) `dir/history.sqlite` and migrates it.
    pub fn open(dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(dir).map_err(err)?;
        let conn = Connection::open(dir.join(DB_FILE)).map_err(err)?;
        conn.busy_timeout(std::time::Duration::from_secs(2)).map_err(err)?;
        // secure_delete is per connection: overwrite deleted content.
        conn.pragma_update(None, "secure_delete", "ON").map_err(err)?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(err)?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).map_err(err)?;
        let read_only = version > SCHEMA_VERSION;
        if read_only {
            eprintln!("[Verba] history DB has schema v{version}, newer than v{SCHEMA_VERSION}: read-only");
        } else if version < 1 {
            conn.execute_batch(&format!("BEGIN; {MIGRATION_V1} PRAGMA user_version = 1; COMMIT;"))
                .map_err(err)?;
        }
        let mut db = Self { conn, dir: dir.to_path_buf(), read_only, wal_dirty: false };
        // A WAL left over from a run whose truncation failed may still hold
        // deleted text: fold it back now.
        db.checkpoint();
        Ok(db)
    }

    /// Whether deleted text may still be in the WAL (see [`Self::checkpoint`]).
    pub fn wal_dirty(&self) -> bool {
        self.wal_dirty
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn audio_dir(&self) -> PathBuf {
        self.dir.join(AUDIO_DIR)
    }

    fn writable(&self) -> Result<(), String> {
        if self.read_only {
            Err("history was written by a newer Verba version and is read-only".into())
        } else {
            Ok(())
        }
    }

    /// Inserts `entry`; with `audio_src`, copies that WAV to
    /// `history-audio/<id>.wav`. A failed copy keeps the entry without audio.
    pub fn insert(&mut self, entry: &NewEntry, audio_src: Option<&Path>) -> Result<i64, String> {
        self.writable()?;
        self.conn
            .execute(
                "INSERT INTO entries (created_at, raw_transcript, cleaned_text, template_name, cleanup_status, \
                 delivery, intent, target_bundle_id, target_app_name, detected_language) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    entry.created_at,
                    entry.raw_transcript,
                    entry.cleaned_text,
                    entry.template_name,
                    entry.cleanup_status,
                    entry.delivery,
                    entry.intent,
                    entry.target_bundle_id,
                    entry.target_app_name,
                    entry.detected_language,
                ],
            )
            .map_err(err)?;
        let id = self.conn.last_insert_rowid();
        if let Some(src) = audio_src {
            let name = format!("{id}.wav");
            let copied = std::fs::create_dir_all(self.audio_dir())
                .and_then(|()| std::fs::copy(src, self.audio_dir().join(&name)));
            match copied {
                Ok(_) => {
                    self.conn
                        .execute("UPDATE entries SET audio_file = ?1 WHERE id = ?2", params![name, id])
                        .map_err(err)?;
                }
                Err(e) => eprintln!("[Verba] history: could not keep the recording for entry {id}: {e}"),
            }
        }
        if self.wal_dirty {
            self.checkpoint();
        }
        Ok(id)
    }

    pub fn search(&self, query: &str, limit: u32, offset: u32) -> Result<Vec<Entry>, String> {
        search_on(&self.conn, query, limit, offset)
    }

    pub fn get(&self, id: i64) -> Result<Option<Entry>, String> {
        get_on(&self.conn, id)
    }

    /// Deletes the rows matched by `where_sql` and their audio files.
    fn delete_where(&mut self, where_sql: &str, args: &[&dyn rusqlite::ToSql]) -> Result<usize, String> {
        self.writable()?;
        let tx = self.conn.transaction().map_err(err)?;
        let files: Vec<String> = {
            let mut stmt = tx
                .prepare(&format!("SELECT audio_file FROM entries WHERE audio_file IS NOT NULL AND ({where_sql})"))
                .map_err(err)?;
            let rows = stmt.query_map(args, |r| r.get::<_, String>(0)).map_err(err)?;
            rows.collect::<Result<_, _>>().map_err(err)?
        };
        let n = tx.execute(&format!("DELETE FROM entries WHERE {where_sql}"), args).map_err(err)?;
        tx.commit().map_err(err)?;
        for f in files {
            self.remove_audio_file(&f);
        }
        if n > 0 || self.wal_dirty {
            self.checkpoint();
        }
        Ok(n)
    }

    fn remove_audio_file(&self, name: &str) {
        // Only bare file names are ever stored; refuse anything else.
        if name.contains('/') || name.contains("..") {
            return;
        }
        let path = self.audio_dir().join(name);
        if let Err(e) = std::fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[Verba] history: could not delete {path:?}: {e}");
            }
        }
    }

    /// Folds the WAL back into the DB and truncates it, so deleted text does
    /// not linger in `-wal`. While another connection reads (an external
    /// reader), SQLite cannot truncate and reports `busy`: then the WAL is
    /// marked dirty and the checkpoint is retried after the next write and at
    /// the next open. Returns whether the WAL is clean now.
    fn checkpoint(&mut self) -> bool {
        // Row: (busy, frames in the WAL, frames checkpointed).
        let row = self.conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        });
        let clean = match row {
            Ok((0, _, _)) => true,
            Ok((_, log, done)) => {
                eprintln!(
                    "[Verba] history: WAL not truncated, a reader holds it ({done}/{log} frames); retrying after the next write"
                );
                false
            }
            Err(e) => {
                eprintln!("[Verba] history: WAL checkpoint failed: {e}");
                false
            }
        };
        self.wal_dirty = !clean;
        clean
    }

    pub fn delete(&mut self, id: i64) -> Result<bool, String> {
        Ok(self.delete_where("id = ?1", &[&id])? > 0)
    }

    /// Removes entries older than `retention_days` (0 = keep forever) and the
    /// oldest beyond `max_entries` (0 = no limit). Returns how many went.
    pub fn prune(&mut self, now_ms: i64, retention_days: u32, max_entries: u32) -> Result<usize, String> {
        if self.read_only {
            return Ok(0);
        }
        let mut removed = 0;
        if retention_days > 0 {
            let cutoff = now_ms - i64::from(retention_days) * MS_PER_DAY;
            removed += self.delete_where("created_at < ?1", &[&cutoff])?;
        }
        if max_entries > 0 {
            let keep = i64::from(max_entries);
            removed += self.delete_where(
                "id NOT IN (SELECT id FROM entries ORDER BY created_at DESC, id DESC LIMIT ?1)",
                &[&keep],
            )?;
        }
        Ok(removed)
    }

    /// Deletes every stored recording but keeps the text entries.
    pub fn delete_all_audio(&mut self) -> Result<(), String> {
        self.writable()?;
        self.conn.execute("UPDATE entries SET audio_file = NULL", []).map_err(err)?;
        remove_dir_if_present(&self.audio_dir())
    }

    /// Deletes everything: closes the connection, removes the DB with its
    /// `-wal`/`-shm` files and the audio dir, and opens a fresh, empty DB.
    pub fn clear_all(mut self) -> Result<Self, String> {
        let dir = self.dir.clone();
        // Empty the DB *before* unlinking it: a reader that keeps the old
        // files open (VERBA-14) must not go on reading the cleared text from
        // the orphaned inode. Deletes are overwritten (`secure_delete`, FTS5
        // `secure-delete`) and the WAL is folded back.
        if !self.read_only {
            self.conn.execute("DELETE FROM entries", []).map_err(err)?;
            self.checkpoint();
        }
        self.conn.close().map_err(|(_, e)| err(e))?;
        for suffix in ["", "-wal", "-shm"] {
            let path = dir.join(format!("{DB_FILE}{suffix}"));
            if let Err(e) = std::fs::remove_file(&path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!("could not delete {path:?}: {e}"));
                }
            }
        }
        remove_dir_if_present(&dir.join(AUDIO_DIR))?;
        Self::open(&dir)
    }
}

fn remove_dir_if_present(dir: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("could not delete {dir:?}: {e}")),
    }
}

/// Bundle identifier (`tauri.conf.json`); the app data dir is named after it.
pub const BUNDLE_IDENTIFIER: &str = "ch.talent-factory.verba";

/// Where the app keeps its history on macOS, for readers without a Tauri
/// handle: Tauri's `app_data_dir` = `$HOME/Library/Application Support/<bundle id>`.
pub fn default_db_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support")
            .join(BUNDLE_IDENTIFIER)
            .join(DB_FILE),
    )
}

/// Read-only access for other processes (e.g. the VERBA-14 MCP server).
/// Opening fails if the DB does not exist yet; writes through it fail.
pub struct HistoryReader {
    conn: Connection,
}

impl HistoryReader {
    pub fn open_read_only(db_path: &Path) -> Result<Self, String> {
        let conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(err)?;
        conn.busy_timeout(std::time::Duration::from_secs(2)).map_err(err)?;
        Ok(Self { conn })
    }

    pub fn search(&self, query: &str, limit: u32, offset: u32) -> Result<Vec<Entry>, String> {
        search_on(&self.conn, query, limit, offset)
    }

    pub fn get(&self, id: i64) -> Result<Option<Entry>, String> {
        get_on(&self.conn, id)
    }
}

/// App state: the store (None if it could not be opened) and its directory.
pub struct HistoryState {
    pub db: Mutex<Option<HistoryDb>>,
}

/// After a failed "clear all", reopen whatever is left in `dir`, so history
/// keeps working instead of staying unavailable until the next launch.
fn reopen_after_failed_clear(dir: &Path, e: String) -> (Option<HistoryDb>, String) {
    match HistoryDb::open(dir) {
        Ok(db) => (Some(db), e),
        Err(open_err) => {
            eprintln!("[Verba] history: reopening after a failed clear failed: {open_err}");
            (None, e)
        }
    }
}

impl HistoryState {
    /// Opens the store; on failure logs and keeps history disabled (the app
    /// still starts).
    pub fn open(dir: Option<PathBuf>) -> Self {
        let db = dir.and_then(|d| match HistoryDb::open(&d) {
            Ok(db) => Some(db),
            Err(e) => {
                eprintln!("[Verba] history unavailable ({d:?}): {e}");
                None
            }
        });
        Self { db: Mutex::new(db) }
    }

    /// Runs `f` on the open store; an error if history is unavailable.
    pub fn with<T>(&self, f: impl FnOnce(&mut HistoryDb) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.db.lock().map_err(|_| "history state poisoned".to_string())?;
        let db = guard.as_mut().ok_or_else(|| "history is unavailable".to_string())?;
        f(db)
    }

    /// Replaces the store with a freshly cleared one.
    pub fn clear_all(&self) -> Result<(), String> {
        let mut guard = self.db.lock().map_err(|_| "history state poisoned".to_string())?;
        let db = guard.take().ok_or_else(|| "history is unavailable".to_string())?;
        let dir = db.dir.clone();
        match db.clear_all() {
            Ok(fresh) => {
                *guard = Some(fresh);
                Ok(())
            }
            Err(e) => {
                let (db, e) = reopen_after_failed_clear(&dir, e);
                *guard = db;
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh directory per call (tests run in parallel: a counter, not a clock).
    fn tmp() -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "verba-history-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entry(at: i64, raw: &str, cleaned: &str) -> NewEntry {
        NewEntry {
            created_at: at,
            raw_transcript: raw.into(),
            cleaned_text: cleaned.into(),
            template_name: Some("Default Cleanup".into()),
            cleanup_status: "cleaned".into(),
            delivery: "pasted".into(),
            intent: "insert".into(),
            target_bundle_id: Some("com.apple.TextEdit".into()),
            target_app_name: Some("TextEdit".into()),
            detected_language: Some("de".into()),
        }
    }

    fn texts(v: &[Entry]) -> Vec<&str> {
        v.iter().map(|e| e.cleaned_text.as_str()).collect()
    }

    #[test]
    fn migration_sets_user_version_once() {
        let dir = tmp();
        {
            let db = HistoryDb::open(&dir).unwrap();
            let v: i64 = db.conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
            assert_eq!(v, SCHEMA_VERSION);
        }
        let mut db = HistoryDb::open(&dir).unwrap(); // reopen: no second migration
        db.insert(&entry(1, "a", "b"), None).unwrap();
        assert_eq!(db.search("", 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn newer_schema_is_read_only() {
        let dir = tmp();
        {
            let db = HistoryDb::open(&dir).unwrap();
            db.conn.pragma_update(None, "user_version", 99).unwrap();
        }
        let mut db = HistoryDb::open(&dir).unwrap();
        assert!(db.is_read_only());
        assert!(db.insert(&entry(1, "a", "b"), None).is_err());
        assert_eq!(db.prune(0, 1, 1).unwrap(), 0);
    }

    #[test]
    fn search_finds_substrings_case_insensitively_newest_first() {
        let mut db = HistoryDb::open(&tmp()).unwrap();
        db.insert(&entry(1, "projektglossar anlegen", "Projektglossar anlegen."), None).unwrap();
        db.insert(&entry(2, "commit message", "Fix the Glossary loader."), None).unwrap();
        db.insert(&entry(3, "nichts", "Gar nichts."), None).unwrap();
        assert_eq!(texts(&db.search("GLOSSARY", 10, 0).unwrap()), vec!["Fix the Glossary loader."]);
        assert_eq!(texts(&db.search("glos", 10, 0).unwrap()), vec!["Fix the Glossary loader.", "Projektglossar anlegen."]);
        // raw transcript is searched too
        assert_eq!(texts(&db.search("commit", 10, 0).unwrap()), vec!["Fix the Glossary loader."]);
        assert_eq!(texts(&db.search("", 10, 0).unwrap()), vec!["Gar nichts.", "Fix the Glossary loader.", "Projektglossar anlegen."]);
    }

    #[test]
    fn search_handles_umlauts_and_query_syntax_literally() {
        let mut db = HistoryDb::open(&tmp()).unwrap();
        db.insert(&entry(1, "x", "Grüsse an \"alle\" AND mehr: a*b"), None).unwrap();
        db.insert(&entry(2, "y", "Gruesse ohne Umlaut"), None).unwrap();
        assert_eq!(db.search("Grüs", 10, 0).unwrap().len(), 1);
        assert_eq!(db.search("\"alle\"", 10, 0).unwrap().len(), 1);
        assert_eq!(db.search("AND mehr:", 10, 0).unwrap().len(), 1);
        assert_eq!(db.search("a*b", 10, 0).unwrap().len(), 1);
        assert_eq!(db.search("NOT", 10, 0).unwrap().len(), 0);
    }

    #[test]
    fn short_queries_fall_back_to_a_scan() {
        let mut db = HistoryDb::open(&tmp()).unwrap();
        db.insert(&entry(1, "x", "Run ls in the repo"), None).unwrap();
        db.insert(&entry(2, "y", "nothing"), None).unwrap();
        assert_eq!(texts(&db.search("LS", 10, 0).unwrap()), vec!["Run ls in the repo"]);
        assert_eq!(db.search("q", 10, 0).unwrap().len(), 0);
    }

    #[test]
    fn paging_returns_consecutive_pages() {
        let mut db = HistoryDb::open(&tmp()).unwrap();
        for i in 0..5 {
            db.insert(&entry(i, "r", &format!("t{i}")), None).unwrap();
        }
        assert_eq!(texts(&db.search("", 2, 0).unwrap()), vec!["t4", "t3"]);
        assert_eq!(texts(&db.search("", 2, 2).unwrap()), vec!["t2", "t1"]);
        assert_eq!(texts(&db.search("", 2, 4).unwrap()), vec!["t0"]);
    }

    #[test]
    fn delete_removes_index_entry_and_audio() {
        let dir = tmp();
        let wav = dir.join("capture.wav");
        std::fs::write(&wav, b"RIFF").unwrap();
        let mut db = HistoryDb::open(&dir).unwrap();
        let id = db.insert(&entry(1, "x", "unique phrase"), Some(&wav)).unwrap();
        let audio = dir.join(AUDIO_DIR).join(format!("{id}.wav"));
        assert!(audio.exists());
        assert!(db.get(id).unwrap().unwrap().has_audio);
        assert!(db.delete(id).unwrap());
        assert!(db.search("unique", 10, 0).unwrap().is_empty());
        assert!(!audio.exists());
        assert!(!db.delete(id).unwrap());
    }

    /// Whether any raw page of the DB file (main or WAL) or the FTS index
    /// still holds `needle`.
    fn index_contains(db: &HistoryDb, needle: &[u8]) -> bool {
        let mut stmt = db.conn.prepare("SELECT block FROM entries_fts_data").unwrap();
        let blocks: Vec<Vec<u8>> = stmt
            .query_map([], |r| r.get::<_, Option<Vec<u8>>>(0))
            .unwrap()
            .filter_map(|b| b.unwrap())
            .collect();
        blocks.iter().any(|b| b.windows(needle.len()).any(|w| w == needle))
    }

    fn files_contain(dir: &Path, needle: &[u8]) -> bool {
        ["", "-wal"].iter().any(|suffix| {
            std::fs::read(dir.join(format!("{DB_FILE}{suffix}")))
                .map(|bytes| bytes.windows(needle.len()).any(|w| w == needle))
                .unwrap_or(false)
        })
    }

    #[test]
    fn deleted_text_is_gone_from_the_index_and_the_files() {
        let dir = tmp();
        let mut db = HistoryDb::open(&dir).unwrap();
        db.insert(&entry(1, "kept", "harmless"), None).unwrap();
        let id = db.insert(&entry(2, "zqxjvwk", "Passwort zqxjvwk"), None).unwrap();
        // positive control: the trigram and the text are there before the delete
        assert!(index_contains(&db, b"zqx"));
        assert!(files_contain(&dir, b"Passwort zqxjvwk"));
        db.delete(id).unwrap();
        assert!(!index_contains(&db, b"zqx"), "FTS index still holds a trigram of deleted text");
        assert!(!files_contain(&dir, b"Passwort zqxjvwk"), "deleted text still in the DB/WAL file");
        assert!(!files_contain(&dir, b"zqx"), "a trigram of deleted text is still in the DB/WAL file");
        assert_eq!(db.search("harmless", 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn a_reader_blocking_the_wal_truncation_is_retried_after_the_next_write() {
        let dir = tmp();
        let mut db = HistoryDb::open(&dir).unwrap();
        let id = db.insert(&entry(1, "zqxjvwk", "Passwort zqxjvwk"), None).unwrap();
        // An external reader inside a read transaction pins the WAL.
        let reader = Connection::open_with_flags(dir.join(DB_FILE), OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        let _: i64 = reader.query_row("SELECT count(*) FROM entries", [], |r| r.get(0)).unwrap();
        db.conn.busy_timeout(std::time::Duration::from_millis(50)).unwrap();
        db.delete(id).unwrap();
        assert!(db.wal_dirty(), "a pinned WAL must be reported, not ignored");
        reader.execute_batch("COMMIT").unwrap();
        drop(reader);
        db.insert(&entry(2, "later", "later"), None).unwrap();
        assert!(!db.wal_dirty());
        assert!(!files_contain(&dir, b"Passwort zqxjvwk"));
    }

    #[test]
    fn ids_are_never_reused_after_deleting_the_newest_entry() {
        let dir = tmp();
        let mut db = HistoryDb::open(&dir).unwrap();
        db.insert(&entry(1, "a", "alpha"), None).unwrap();
        let newest = db.insert(&entry(2, "b", "beta"), None).unwrap();
        db.delete(newest).unwrap();
        let next = db.insert(&entry(3, "c", "gamma"), None).unwrap();
        assert!(next > newest, "id {newest} was handed out again");
    }

    #[test]
    fn a_reader_that_stays_open_sees_nothing_after_clear_all() {
        let dir = tmp();
        let state = HistoryState::open(Some(dir.clone()));
        state.with(|db| db.insert(&entry(1, "geheim", "Geheimtext"), None)).unwrap();
        let reader = HistoryReader::open_read_only(&dir.join(DB_FILE)).unwrap();
        assert_eq!(reader.search("Geheim", 10, 0).unwrap().len(), 1);
        state.clear_all().unwrap();
        assert_eq!(reader.search("Geheim", 10, 0).unwrap_or_default().len(), 0, "old handle still shows cleared text");
    }

    #[test]
    fn a_failed_clear_all_keeps_history_usable() {
        let dir = tmp();
        let state = HistoryState::open(Some(dir.clone()));
        state.with(|db| db.insert(&entry(1, "a", "alpha"), None)).unwrap();
        // A plain file where the audio *directory* is expected makes the clear fail.
        std::fs::write(dir.join(AUDIO_DIR), b"not a dir").unwrap();
        assert!(state.clear_all().is_err());
        state.with(|db| db.insert(&entry(2, "b", "beta"), None)).unwrap();
        assert_eq!(state.with(|db| db.search("beta", 10, 0)).unwrap().len(), 1);
    }

    #[test]
    fn insert_without_audio_source_or_failed_copy_keeps_entry() {
        let dir = tmp();
        let mut db = HistoryDb::open(&dir).unwrap();
        let a = db.insert(&entry(1, "x", "a"), None).unwrap();
        let b = db.insert(&entry(2, "x", "b"), Some(&dir.join("missing.wav"))).unwrap();
        assert!(!db.get(a).unwrap().unwrap().has_audio);
        assert!(!db.get(b).unwrap().unwrap().has_audio);
    }

    #[test]
    fn prune_by_age_and_count_removes_audio_too() {
        let dir = tmp();
        let wav = dir.join("capture.wav");
        std::fs::write(&wav, b"RIFF").unwrap();
        let mut db = HistoryDb::open(&dir).unwrap();
        let day = MS_PER_DAY;
        let old = db.insert(&entry(0, "x", "old"), Some(&wav)).unwrap();
        for i in 1..=4 {
            db.insert(&entry(10 * day + i, "x", &format!("new{i}")), None).unwrap();
        }
        // 10 days later + retention 5 days → `old` goes
        assert_eq!(db.prune(10 * day + 10, 5, 0).unwrap(), 1);
        assert!(db.get(old).unwrap().is_none());
        assert!(!dir.join(AUDIO_DIR).join(format!("{old}.wav")).exists());
        // keep only the newest 2
        assert_eq!(db.prune(10 * day + 10, 0, 2).unwrap(), 2);
        assert_eq!(texts(&db.search("", 10, 0).unwrap()), vec!["new4", "new3"]);
        // 0/0 = keep everything
        assert_eq!(db.prune(i64::MAX / 2, 0, 0).unwrap(), 0);
    }

    #[test]
    fn delete_all_audio_keeps_text() {
        let dir = tmp();
        let wav = dir.join("capture.wav");
        std::fs::write(&wav, b"RIFF").unwrap();
        let mut db = HistoryDb::open(&dir).unwrap();
        let id = db.insert(&entry(1, "x", "keep me"), Some(&wav)).unwrap();
        db.delete_all_audio().unwrap();
        assert!(!dir.join(AUDIO_DIR).exists());
        let e = db.get(id).unwrap().unwrap();
        assert!(!e.has_audio);
        assert_eq!(e.cleaned_text, "keep me");
    }

    #[test]
    fn clear_all_removes_files_and_leaves_a_usable_db() {
        let dir = tmp();
        let wav = dir.join("capture.wav");
        std::fs::write(&wav, b"RIFF").unwrap();
        let mut db = HistoryDb::open(&dir).unwrap();
        db.insert(&entry(1, "x", "secret"), Some(&wav)).unwrap();
        let mut db = db.clear_all().unwrap();
        assert!(!dir.join(AUDIO_DIR).exists());
        assert!(db.search("", 10, 0).unwrap().is_empty());
        assert!(db.search("secret", 10, 0).unwrap().is_empty());
        db.insert(&entry(2, "x", "after"), None).unwrap();
        assert_eq!(db.search("", 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn reader_reads_alongside_writer_and_cannot_write() {
        let dir = tmp();
        let mut db = HistoryDb::open(&dir).unwrap();
        db.insert(&entry(1, "x", "visible to the reader"), None).unwrap();
        let reader = HistoryReader::open_read_only(&dir.join(DB_FILE)).unwrap();
        assert_eq!(reader.search("reader", 10, 0).unwrap().len(), 1);
        db.insert(&entry(2, "x", "written later"), None).unwrap();
        assert_eq!(reader.search("", 10, 0).unwrap().len(), 2);
        assert!(reader.conn.execute("DELETE FROM entries", []).is_err());
        let v1: i64 = reader.conn.query_row("SELECT count(*) FROM history_v1", [], |r| r.get(0)).unwrap();
        assert_eq!(v1, 2);
    }

    #[test]
    fn reader_fails_when_the_db_does_not_exist() {
        assert!(HistoryReader::open_read_only(&tmp().join(DB_FILE)).is_err());
    }

    #[test]
    fn default_db_path_matches_the_tauri_app_data_dir() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], BUNDLE_IDENTIFIER, "keep in sync with tauri.conf.json");
        if let Some(p) = default_db_path() {
            assert!(p.ends_with("Library/Application Support/ch.talent-factory.verba/history.sqlite"));
        }
    }

    #[test]
    fn state_reports_unavailable_history() {
        let state = HistoryState { db: Mutex::new(None) };
        assert!(state.with(|db| db.search("", 1, 0)).is_err());
        assert!(state.clear_all().is_err());
    }
}
