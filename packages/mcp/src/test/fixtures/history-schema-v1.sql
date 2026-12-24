-- Copy of MIGRATION_V1 from apps/macos/src-tauri/src/history.rs (VERBA-13),
-- used to build test databases for the history reader. If history.rs changes
-- its schema, update this file (history.test.ts checks the view columns).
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
PRAGMA user_version = 1;
