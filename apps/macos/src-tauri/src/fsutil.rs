//! Shared file helpers for the app's own JSON files (`config.rs`, `store.rs`).

use std::path::Path;

/// Replaces `target` with `bytes` atomically: a temp file in the same folder
/// (same file system, so `rename` is atomic), written and fsynced, carrying the
/// original file's permission bits (mode only — owner, ACLs and xattrs belong
/// to the old inode and are not carried over), then renamed over `target`; the
/// folder is fsynced afterwards, best effort. A crash or full disk leaves
/// either the old or the new file, never a truncated one; the temp file is
/// removed on every error path once it exists. Creates the folder if needed.
pub(crate) fn write_atomically(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);

    let dir = target
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no parent folder"))?;
    std::fs::create_dir_all(dir)?;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let original_perms = std::fs::metadata(target).ok().map(|m| m.permissions());

    // Not created (yet): nothing to clean up, and an existing file of that
    // name (`AlreadyExists`) must not be removed — it is not ours.
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let result = (|| -> std::io::Result<()> {
        if let Some(perms) = original_perms {
            f.set_permissions(perms)?;
        }
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, target)?;
        // Persist the rename itself; best effort (the data is already safe).
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
        Ok(())
    })();
    drop(f);
    result.inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}
