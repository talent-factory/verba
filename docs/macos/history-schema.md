# Dictation history: storage format (macOS)

The macOS app keeps a local history of finished dictations (VERBA-13). This
page is the contract for tools that read it from outside the app, such as the
[MCP server](../mcp-server.md) (VERBA-14). Only the app writes; other tools only read.

## Location

```
~/Library/Application Support/ch.talent-factory.verba/history.sqlite
~/Library/Application Support/ch.talent-factory.verba/history-audio/<id>.wav   (only with history.saveAudio)
```

This is Tauri's `app_data_dir` for the bundle identifier `ch.talent-factory.verba`.
In Rust, `verba_macos_lib::history::default_db_path()` returns the path.

## Reading

- SQLite 3 in WAL mode, with FTS5. Open it **read-only**
  (`SQLITE_OPEN_READONLY`, `sqlite3 -readonly …`). A read-only connection works
  while the app writes, because the `-wal`/`-shm` files exist or can be created
  in the directory.
- Query the view **`history_v1`**, not the tables. The view is stable within
  schema version 1; the tables may change.
- Check `PRAGMA user_version`: `1` is the version described here. A higher
  value means a newer layout; `history_v1` is kept as long as possible.
- From Rust: `verba_macos_lib::history::HistoryReader::open_read_only(path)`
  with `search(query, limit, offset)` and `get(id)`, the same search as the app.

### `history_v1`

| Column | Type | Meaning |
|---|---|---|
| `id` | INTEGER | Entry id, stable and never reused (also not after deletes) |
| `created_at` | INTEGER | ms since the Unix epoch |
| `raw_transcript` | TEXT | Transcript as returned by Deepgram |
| `cleaned_text` | TEXT | Text after the Claude cleanup; equals `raw_transcript` if cleanup was skipped or failed |
| `template_name` | TEXT, NULL | Template of a successful cleanup |
| `target_bundle_id` | TEXT, NULL | Bundle id of the app dictated into, e.g. `com.apple.Terminal` |
| `target_app_name` | TEXT, NULL | Its display name |
| `delivery` | TEXT | `pasted`, `herdr`, `not-submitted`, `shown` (only in the Verba window) or `failed` |

Full-text search: `entries_fts` (FTS5, `trigram` tokenizer) indexes
`raw_transcript` and `cleaned_text`; `rowid` = `id`. Quote the user's query as
one FTS5 string (`"…"` with `"` doubled). Queries under 3 characters match
nothing in a trigram index; scan the view instead.

```sql
SELECT h.* FROM history_v1 h JOIN entries_fts f ON f.rowid = h.id
WHERE entries_fts MATCH '"glossar"' ORDER BY h.created_at DESC LIMIT 20;
```

## What is not stored

- Dictations made while Secure Event Input was on (often a password field, or Terminal's Secure Keyboard Entry), checked when recording stops and again before writing. If the state could not be read at stop, nothing is stored either.
- Dictations without text (no speech, transcription failure).
- With `history.enabled: false` nothing new is written, and neither while `config.json` cannot be read or parsed or `history.enabled` holds anything but `true`/`false`.
- Audio only with `history.saveAudio: true`.

Deleting ("Alles löschen…" in the history window) removes the database files
and the audio directory. Single deletions remove the text from the full-text
index (FTS5 `secure-delete`), overwrite the freed pages (`PRAGMA secure_delete`)
and truncate the WAL. While a reader keeps a read transaction open, SQLite
cannot truncate the WAL: the app then retries after its next write and at its
next start. **Readers should keep read transactions short** and close the
connection when idle, or deleted text can stay in `history.sqlite-wal` until then.
