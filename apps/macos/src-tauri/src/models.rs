//! Whisper models for offline transcription (VERBA-17): the catalogue, where
//! the files live, and their download.
//!
//! The catalogue matches the VS Code extension (`src/extensionHelpers.ts`,
//! `WHISPER_MODELS`), including the default `base`, so both hosts offer the same
//! models under the same names (`transcription.localModel`). Files go to
//! `<app data dir>/models/` (`~/Library/Application Support/<bundle id>/models`).
//!
//! A download runs on the async runtime, one at a time. It writes
//! `<file>.part`, checks size and SHA-256 against what Hugging Face's LFS
//! redirect announces (`x-linked-size`, `x-linked-etag`), and only then renames
//! the file into place — a cancelled, interrupted or corrupt download never
//! leaves a file that looks installed. Progress is pushed to the tray
//! (`menu::set_download_line`) and the end reported by a notification.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio_util::sync::CancellationToken;

use crate::i18n::{tr, tr_with};

/// One downloadable model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelSpec {
    /// Config value of `transcription.localModel`.
    pub name: &'static str,
    /// File name on Hugging Face and on disk.
    pub file: &'static str,
    /// Approximate size for the tray label.
    pub size_label: &'static str,
}

/// Same list and order as the VS Code extension's `WHISPER_MODELS`.
pub const MODELS: &[ModelSpec] = &[
    ModelSpec { name: "tiny", file: "ggml-tiny.bin", size_label: "~75 MB" },
    ModelSpec { name: "base", file: "ggml-base.bin", size_label: "~148 MB" },
    ModelSpec { name: "small", file: "ggml-small.bin", size_label: "~488 MB" },
    ModelSpec { name: "medium", file: "ggml-medium.bin", size_label: "~1.5 GB" },
    ModelSpec { name: "large-v3-turbo", file: "ggml-large-v3-turbo.bin", size_label: "~1.6 GB" },
];

/// Default of `transcription.localModel` in `@verba/core` and VS Code.
pub const DEFAULT_MODEL: &str = "base";

/// Same source as the VS Code extension (`WHISPER_MODEL_BASE_URL`).
const BASE_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";

/// Bounds for a download: connecting, and silence between two chunks. No
/// overall bound — 1.6 GB on a slow line legitimately takes long.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

pub fn spec(name: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|m| m.name == name)
}

/// `<app data dir>/models`, set once at startup.
static MODELS_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init(app_data_dir: Option<PathBuf>) {
    if let Some(dir) = app_data_dir {
        let _ = MODELS_DIR.set(dir.join("models"));
    }
}

pub fn models_dir() -> Option<&'static Path> {
    MODELS_DIR.get().map(PathBuf::as_path)
}

pub fn model_path_in(dir: &Path, spec: &ModelSpec) -> PathBuf {
    dir.join(spec.file)
}

/// Path of an installed model, `None` if unknown or not downloaded.
pub fn installed_path(name: &str) -> Option<PathBuf> {
    let path = model_path_in(models_dir()?, spec(name)?);
    is_installed_at(&path).then_some(path)
}

pub fn is_installed_at(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.is_file() && m.len() > 0).unwrap_or(false)
}

/// The download in progress (at most one).
struct Download {
    model: &'static str,
    received: u64,
    total: Option<u64>,
    cancel: CancellationToken,
}

static DOWNLOAD: Mutex<Option<Download>> = Mutex::new(None);

fn download_lock() -> std::sync::MutexGuard<'static, Option<Download>> {
    DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner())
}

/// The running download: model name and percent (if the size is known).
pub fn download_status() -> Option<(&'static str, Option<u8>)> {
    download_lock().as_ref().map(|d| (d.model, percent(d.received, d.total)))
}

pub fn percent(received: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|t| *t > 0)?;
    Some(((received.min(total) * 100) / total) as u8)
}

/// Tray line while a download runs, e.g. "⬇ base – 42 % (abbrechen)".
pub fn download_line(model: &str, pct: Option<u8>) -> String {
    let progress = pct.map(|p| format!("{p} %")).unwrap_or_else(|| "…".to_string());
    tr_with("menu.modelDownloading", &[("model", model), ("progress", &progress)])
}

/// Starts downloading `name` unless a download already runs. Returns whether
/// it started.
pub fn start_download(app: &AppHandle, name: &str) -> bool {
    let Some(spec) = spec(name) else { return false };
    let Some(dir) = models_dir() else {
        notify(app, &tr_with("notify.modelDownloadFailed", &[("model", spec.name), ("error", "no app data directory")]));
        return false;
    };
    let token = CancellationToken::new();
    {
        let mut guard = download_lock();
        if guard.is_some() {
            return false;
        }
        *guard = Some(Download { model: spec.name, received: 0, total: None, cancel: token.clone() });
    }
    crate::menu::rebuild_menu(app);
    let app = app.clone();
    let dir = dir.to_path_buf();
    tauri::async_runtime::spawn(async move {
        let progress_app = app.clone();
        let mut last_pct: Option<u8> = None;
        let result = download(BASE_URL, spec, &dir, &token, |received, total| {
            let pct = {
                let mut guard = download_lock();
                if let Some(d) = guard.as_mut() {
                    d.received = received;
                    d.total = total;
                }
                percent(received, total)
            };
            // Only on a new whole percent: a menu-item text update per chunk
            // would flood the main thread.
            if pct != last_pct {
                last_pct = pct;
                crate::menu::set_download_line(&progress_app, &download_line(spec.name, pct));
            }
        })
        .await;
        *download_lock() = None;
        match &result {
            Ok(()) => notify(&app, &tr_with("notify.modelDownloaded", &[("model", spec.name)])),
            Err(DownloadError::Cancelled) => {}
            Err(DownloadError::Failed(e)) => {
                eprintln!("[Verba] model download {} failed: {e}", spec.name);
                notify(&app, &tr_with("notify.modelDownloadFailed", &[("model", spec.name), ("error", e)]));
            }
        }
        crate::menu::rebuild_menu(&app);
        // The frontend re-reads the config and preloads the new model.
        let _ = app.emit("config:changed", ());
    });
    true
}

/// Cancels the running download, if any.
pub fn cancel_download() {
    if let Some(d) = download_lock().as_ref() {
        d.cancel.cancel();
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DownloadError {
    Cancelled,
    Failed(String),
}

impl From<String> for DownloadError {
    fn from(e: String) -> Self {
        DownloadError::Failed(e)
    }
}

/// What Hugging Face's LFS redirect announces about the file.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Expected {
    pub sha256: Option<String>,
    pub size: Option<u64>,
}

/// Reads `x-linked-etag` (the LFS SHA-256, quoted) and `x-linked-size`.
pub fn expected_from_headers(etag: Option<&str>, size: Option<&str>) -> Expected {
    let sha256 = etag
        .map(|e| e.trim().trim_start_matches("W/").trim_matches('"').to_ascii_lowercase())
        .filter(|e| e.len() == 64 && e.chars().all(|c| c.is_ascii_hexdigit()));
    let size = size.and_then(|s| s.trim().parse::<u64>().ok()).filter(|s| *s > 0);
    Expected { sha256, size }
}

/// Checks a finished download against [`Expected`]: the received length
/// against the announced size, the hash against the LFS hash. Fails closed —
/// without an announced SHA-256 nothing is installed, since whisper.cpp parses
/// the file natively.
pub fn verify(expected: &Expected, received: u64, sha256_hex: &str) -> Result<(), String> {
    if received == 0 {
        return Err("empty download".to_string());
    }
    if expected.sha256.is_none() {
        return Err("Hugging Face announced no SHA-256 for the file; not installed".to_string());
    }
    if let Some(size) = expected.size {
        if size != received {
            return Err(format!("size mismatch: expected {size} bytes, got {received}"));
        }
    }
    if let Some(sha) = &expected.sha256 {
        if sha != sha256_hex {
            return Err("SHA-256 mismatch".to_string());
        }
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn download(
    base_url: &str,
    spec: &ModelSpec,
    dir: &Path,
    cancel: &CancellationToken,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<(), DownloadError> {
    std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let url = format!("{base_url}/{}", spec.file);

    // First request without following the redirect: the LFS headers sit on
    // Hugging Face's 302, not on the CDN response behind it.
    let probe = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let first = tokio::select! {
        _ = cancel.cancelled() => return Err(DownloadError::Cancelled),
        r = probe.get(&url).send() => r.map_err(|e| e.to_string())?,
    };
    let header = |name: &str| first.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let expected = expected_from_headers(header("x-linked-etag").as_deref(), header("x-linked-size").as_deref());
    let response = if first.status().is_redirection() {
        let location = header("location").ok_or_else(|| "redirect without location".to_string())?;
        let target = first.url().join(&location).map_err(|e| e.to_string())?;
        drop(first);
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())?;
        tokio::select! {
            _ = cancel.cancelled() => return Err(DownloadError::Cancelled),
            r = client.get(target).send() => r.map_err(|e| e.to_string())?,
        }
    } else {
        first
    };
    if !response.status().is_success() {
        return Err(DownloadError::Failed(format!("HTTP {}", response.status().as_u16())));
    }
    let total = expected.size.or(response.content_length());

    let target = model_path_in(dir, spec);
    let part = target.with_extension("bin.part");
    let result = write_part(response, &part, total, cancel, &mut on_progress).await.and_then(|(received, sha)| {
        verify(&expected, received, &sha).map_err(DownloadError::Failed)?;
        std::fs::rename(&part, &target).map_err(|e| DownloadError::Failed(format!("rename failed: {e}")))
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

/// The download without tray/progress, for the opt-in end-to-end test.
#[cfg(test)]
pub async fn download_for_test(spec: &ModelSpec, dir: &Path) -> Result<(), DownloadError> {
    download(BASE_URL, spec, dir, &CancellationToken::new(), |_, _| {}).await
}

/// Streams the body into `part` (fsynced), returning length and SHA-256.
async fn write_part(
    mut response: reqwest::Response,
    part: &Path,
    total: Option<u64>,
    cancel: &CancellationToken,
    on_progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<(u64, String), DownloadError> {
    let mut file = std::fs::File::create(part).map_err(|e| format!("could not write {}: {e}", part.display()))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    on_progress(0, total);
    loop {
        let chunk = tokio::select! {
            _ = cancel.cancelled() => return Err(DownloadError::Cancelled),
            c = response.chunk() => c.map_err(|e| e.to_string())?,
        };
        let Some(chunk) = chunk else { break };
        file.write_all(&chunk).map_err(|e| format!("write failed: {e}"))?;
        hasher.update(&chunk);
        received += chunk.len() as u64;
        on_progress(received, total);
    }
    file.sync_all().map_err(|e| format!("fsync failed: {e}"))?;
    Ok((received, hex(&hasher.finalize())))
}

pub(crate) fn notify(app: &AppHandle, body: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title("Verba").body(body).show() {
        eprintln!("[Verba] notification failed: {e}");
    }
}

/// Tray label of a model entry: name, size and whether it is downloaded.
pub fn model_label(spec: &ModelSpec, installed: bool) -> String {
    let state = if installed { tr("menu.modelInstalled") } else { tr("menu.modelMissing") };
    format!("{} ({}) – {state}", spec.name, spec.size_label)
}

/// Status of a model for the frontend (`whisper_model_status`).
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
pub struct ModelStatus {
    known: bool,
    installed: bool,
    downloading: bool,
}

#[tauri::command]
pub fn whisper_model_status(model: String) -> ModelStatus {
    ModelStatus {
        known: spec(&model).is_some(),
        installed: installed_path(&model).is_some(),
        downloading: download_status().is_some_and(|(m, _)| m == model),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_catalogue_matches_the_vscode_extension() {
        let names: Vec<&str> = MODELS.iter().map(|m| m.name).collect();
        assert_eq!(names, ["tiny", "base", "small", "medium", "large-v3-turbo"]);
        for m in MODELS {
            assert_eq!(m.file, format!("ggml-{}.bin", m.name));
        }
        assert!(spec(DEFAULT_MODEL).is_some());
    }

    #[test]
    fn the_vscode_catalogue_has_the_same_files() {
        // Guards drift: the extension's list is the reference (same names,
        // same files, same default).
        let ts = include_str!("../../../../src/extensionHelpers.ts");
        for m in MODELS {
            assert!(ts.contains(&format!("name: '{}', file: '{}'", m.name, m.file)), "{} missing in VS Code list", m.name);
        }
        assert!(ts.contains(BASE_URL));
    }

    #[test]
    fn unknown_models_have_no_spec() {
        assert_eq!(spec("huge"), None);
        assert_eq!(spec(""), None);
    }

    #[test]
    fn percent_is_clamped_and_needs_a_total() {
        assert_eq!(percent(0, Some(200)), Some(0));
        assert_eq!(percent(100, Some(200)), Some(50));
        assert_eq!(percent(300, Some(200)), Some(100));
        assert_eq!(percent(10, None), None);
        assert_eq!(percent(10, Some(0)), None);
    }

    #[test]
    fn reads_the_lfs_headers() {
        let sha = "A".repeat(64);
        let e = expected_from_headers(Some(&format!("\"{sha}\"")), Some("147951465"));
        assert_eq!(e.sha256.as_deref(), Some("a".repeat(64).as_str()));
        assert_eq!(e.size, Some(147_951_465));
    }

    #[test]
    fn ignores_non_sha_etags_and_bad_sizes() {
        // A git-object etag (40 hex chars) is not the LFS SHA-256.
        let e = expected_from_headers(Some("\"0123456789abcdef0123456789abcdef01234567\""), Some("abc"));
        assert_eq!(e, Expected::default());
        assert_eq!(expected_from_headers(None, Some("0")), Expected::default());
    }

    #[test]
    fn verify_checks_size_and_hash() {
        let sha = "ab".repeat(32);
        let expected = Expected { sha256: Some(sha.clone()), size: Some(10) };
        assert_eq!(verify(&expected, 10, &sha), Ok(()));
        assert!(verify(&expected, 9, &sha).unwrap_err().contains("size"));
        assert!(verify(&expected, 10, &"cd".repeat(32)).unwrap_err().contains("SHA-256"));
        assert!(verify(&Expected::default(), 0, "").is_err(), "an empty file is never a model");
        let no_size = Expected { sha256: Some(sha.clone()), size: None };
        assert_eq!(verify(&no_size, 5, &sha), Ok(()));
    }

    #[test]
    fn verify_fails_closed_without_a_hash() {
        let err = verify(&Expected { sha256: None, size: Some(5) }, 5, "x").unwrap_err();
        assert!(err.contains("SHA-256"));
    }

    /// A one-shot HTTP stub: `/ggml-tiny.bin` → 302 with the LFS headers
    /// (`etag`, `size`) to `/blob`, which serves `body`.
    async fn stub_server(etag: String, size: usize, body: Vec<u8>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let resp: Vec<u8> = if req.starts_with("GET /ggml-tiny.bin") {
                    format!("HTTP/1.1 302 Found\r\nLocation: /blob\r\nX-Linked-ETag: \"{etag}\"\r\nX-Linked-Size: {size}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes()
                } else {
                    let mut r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
                    r.extend_from_slice(&body);
                    r
                };
                sock.write_all(&resp).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("verba-dl-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn a_verified_download_is_installed_and_leaves_no_part_file() {
        let body = b"ggml model bytes".to_vec();
        let sha = hex(&Sha256::digest(&body));
        let base = stub_server(sha, body.len(), body.clone()).await;
        let dir = temp_dir("ok");
        let spec = spec("tiny").unwrap();
        download(&base, spec, &dir, &CancellationToken::new(), |_, _| {}).await.unwrap();
        assert_eq!(std::fs::read(model_path_in(&dir, spec)).unwrap(), body);
        assert!(!model_path_in(&dir, spec).with_extension("bin.part").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_download_with_the_wrong_hash_installs_nothing() {
        let body = b"tampered".to_vec();
        let base = stub_server("ab".repeat(32), body.len(), body).await;
        let dir = temp_dir("bad");
        let spec = spec("tiny").unwrap();
        let err = download(&base, spec, &dir, &CancellationToken::new(), |_, _| {}).await.unwrap_err();
        assert!(matches!(&err, DownloadError::Failed(e) if e.contains("SHA-256")), "{err:?}");
        assert!(!model_path_in(&dir, spec).exists());
        assert!(!model_path_in(&dir, spec).with_extension("bin.part").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_cancelled_download_installs_nothing() {
        let body = vec![0u8; 64];
        let base = stub_server(hex(&Sha256::digest(&body)), body.len(), body).await;
        let dir = temp_dir("cancel");
        let spec = spec("tiny").unwrap();
        let token = CancellationToken::new();
        token.cancel();
        let err = download(&base, spec, &dir, &token, |_, _| {}).await.unwrap_err();
        assert_eq!(err, DownloadError::Cancelled);
        assert!(!model_path_in(&dir, spec).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_encodes_lowercase() {
        assert_eq!(hex(&[0x00, 0xab, 0xff]), "00abff");
    }

    #[test]
    fn an_empty_or_missing_file_is_not_installed() {
        let dir = std::env::temp_dir().join(format!("verba-models-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ggml-tiny.bin");
        assert!(!is_installed_at(&path));
        std::fs::write(&path, b"").unwrap();
        assert!(!is_installed_at(&path));
        std::fs::write(&path, b"ggml").unwrap();
        assert!(is_installed_at(&path));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
