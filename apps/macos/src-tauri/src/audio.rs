//! Microphone capture → 16-bit mono/stereo WAV (M2).
//!
//! cpal `Stream`s are `!Send`, so the stream is created, played, and dropped
//! entirely on a dedicated capture thread; `start_capture`/`stop_capture`
//! coordinate with it over mpsc channels and Tauri managed state.
//!
//! The capture thread finalizes the WAV and reports its path back over `done_tx`
//! *before* tearing down the cpal stream, so `stop_capture` returns as soon as the
//! audio is on disk and never blocks on the CoreAudio stream teardown (which on
//! macOS can be slow) — see `record` and `stop_capture` for the handshake. This
//! decoupling, together with disabling App Nap (`lib.rs`), fixes the intermittent
//! "Transcribing…" freeze; both were verified against the running macOS app.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::SampleFormat;
use tauri::{AppHandle, Manager};

/// Managed state holding the in-flight capture, if any.
#[derive(Default)]
pub struct CaptureState(pub Mutex<Option<Running>>);

pub struct Running {
    stop_tx: Sender<()>,
    /// The capture thread finalizes the WAV and reports its path here *before*
    /// tearing down the (possibly blocking) cpal stream, so `stop_capture` can
    /// return as soon as the audio is on disk.
    done_rx: Receiver<Result<PathBuf, String>>,
    /// Kept only to own the thread; intentionally never joined — the thread
    /// drops the cpal stream on its own time after reporting back.
    _handle: JoinHandle<()>,
}

/// File name prefix of a recording in the app cache dir.
const CAPTURE_PREFIX: &str = "verba-capture";

/// Whether `name` is a recording file of ours (`verba-capture….wav`, including
/// the single-file name used before VERBA-13).
fn is_capture_name(name: &str) -> bool {
    name.starts_with(CAPTURE_PREFIX) && name.ends_with(".wav") && !name.contains('/')
}

/// A new, unique WAV path per recording. One file per dictation, so the
/// history can take *this* dictation's audio even when it records late and a
/// new recording has started meanwhile (VERBA-13).
pub(crate) fn new_capture_path(dir: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.join(format!("{CAPTURE_PREFIX}-{ms}-{}.wav", NEXT.fetch_add(1, Ordering::Relaxed)))
}

/// `path` if it is one of our recordings directly in `cache_dir`, else `None`.
/// Guards `history_insert`, which gets the path from the WebView.
pub(crate) fn own_capture_file(cache_dir: &Path, path: &str) -> Option<PathBuf> {
    let p = PathBuf::from(path);
    let name = p.file_name()?.to_str()?;
    (p.parent()? == cache_dir && is_capture_name(name)).then_some(p)
}

/// Deletes earlier recordings (a late history insert then keeps no audio
/// rather than the wrong one; also nothing piles up in the cache).
fn remove_old_captures(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        if e.file_name().to_str().is_some_and(is_capture_name) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// `audioDevice` in `@verba/core`'s config schema (VERBA-63): the input
/// device name; empty or missing = the system default microphone.
pub(crate) const AUDIO_DEVICE_KEY: &str = "audioDevice";

/// The configured device name as core resolves it (trimmed; blank = none).
fn wanted_device(raw: &str) -> Option<&str> {
    let name = raw.trim();
    (!name.is_empty()).then_some(name)
}

/// Index of the device named `wanted` in `names` (exact match after trimming,
/// like core), or `None` if it is not connected.
fn pick_device(names: &[String], wanted: &str) -> Option<usize> {
    names.iter().position(|n| n.trim() == wanted)
}

/// Names of the input devices macOS offers right now, in system order,
/// without duplicates (a menu id must be unique). Empty if CoreAudio cannot
/// list them.
pub(crate) fn input_device_names() -> Vec<String> {
    let devices = match cpal::default_host().input_devices() {
        Ok(devices) => devices,
        Err(e) => {
            eprintln!("[Verba] could not list input devices: {e}");
            return Vec::new();
        }
    };
    let mut names: Vec<String> = Vec::new();
    for name in devices.filter_map(|d| d.name().ok()) {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// The device name the last fallback warning was about, so the warning comes
/// once per missing device and not on every push-to-talk press. Cleared when
/// the configured device is found again or the setting is cleared.
static WARNED_MISSING: Mutex<Option<String>> = Mutex::new(None);

/// Whether a fallback for `name` still has to be reported (and remembers it).
fn should_warn(warned: &mut Option<String>, name: &str) -> bool {
    if warned.as_deref() == Some(name) {
        return false;
    }
    *warned = Some(name.to_string());
    true
}

/// The input device to record from (VERBA-63): the one named in
/// `audioDevice` (read per recording, so a tray change applies to the next
/// one), else the system default. A configured device that is not connected
/// falls back to the default with a notification, once per device name.
/// Shared by single dictations and continuous dictation (`streaming.rs`).
pub(crate) fn input_device(app: &AppHandle) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let raw = crate::config::read_config_value(AUDIO_DEVICE_KEY, "");
    if let Some(wanted) = wanted_device(&raw) {
        let devices: Vec<cpal::Device> = host.input_devices().map(|d| d.collect()).unwrap_or_default();
        let names: Vec<String> = devices.iter().map(|d| d.name().unwrap_or_default()).collect();
        if let Some(i) = pick_device(&names, wanted) {
            *WARNED_MISSING.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return Ok(devices.into_iter().nth(i).expect("index from the same list"));
        }
        eprintln!("[Verba] input device {wanted:?} not found, using the default microphone");
        if should_warn(&mut WARNED_MISSING.lock().unwrap_or_else(|e| e.into_inner()), wanted) {
            use tauri_plugin_notification::NotificationExt;
            let body = crate::i18n::tr_with("audio.deviceFallback", &[("name", wanted)]);
            if let Err(e) = app.notification().builder().title("Verba").body(body).show() {
                eprintln!("[Verba] notification failed: {e}");
            }
        }
    } else {
        *WARNED_MISSING.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    host.default_input_device()
        .ok_or_else(|| "No input (microphone) device found.".to_string())
}

#[tauri::command]
pub fn start_capture(app: AppHandle, state: tauri::State<CaptureState>) -> Result<(), String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "capture state poisoned".to_string())?;
    if guard.is_some() {
        return Err("Recording already in progress.".into());
    }
    // One microphone user at a time (VERBA-65): checked under this lock, which
    // `streaming::continuous_start` holds while it reserves the microphone.
    if crate::streaming::session_running() {
        return Err("Continuous dictation is running.".into());
    }

    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    remove_old_captures(&dir);
    let path = new_capture_path(&dir);

    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let (done_tx, done_rx) = mpsc::channel::<Result<PathBuf, String>>();
    let thread_path = path;
    let thread_app = app.clone();
    let handle = std::thread::spawn(move || {
        // On a setup failure `record` returns Err without having reported; forward
        // it so `stop_capture` (blocked on `done_rx`) never waits forever. On the
        // success path `record` sends the finalized-WAV result itself, before the
        // (possibly blocking) stream teardown, so there is nothing to forward here.
        if let Err(e) = record(&thread_app, thread_path, stop_rx, &done_tx) {
            let _ = done_tx.send(Err(e));
        }
    });

    *guard = Some(Running {
        stop_tx,
        done_rx,
        _handle: handle,
    });
    Ok(())
}

#[tauri::command]
pub fn stop_capture(state: tauri::State<CaptureState>) -> Result<String, String> {
    let running = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "capture state poisoned".to_string())?;
        guard
            .take()
            .ok_or_else(|| "No recording in progress.".to_string())?
    };

    // Signal the capture thread to stop and wait for it to finalize the WAV —
    // NOT for it to tear down the cpal/CoreAudio stream. The thread reports the
    // finalized path over `done_rx` before dropping the stream, so we return as
    // soon as the audio is on disk and never block on the stream teardown, which
    // on macOS can take seconds or hang. The thread is intentionally not joined;
    // it drops the stream on its own and exits.
    let _ = running.stop_tx.send(());
    let path = running
        .done_rx
        .recv()
        .map_err(|_| "capture thread ended before finalizing the recording".to_string())??;

    path.to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "capture path is not valid UTF-8".to_string())
}

/// Records from the configured input device ([`input_device`]) until a stop signal arrives, writing a
/// 16-bit PCM WAV to `path`. Runs on its own thread (owns the `!Send` stream).
///
/// On success it reports the finalized WAV path over `done_tx` *before* dropping
/// the cpal stream, so `stop_capture` never blocks on the CoreAudio teardown. A
/// setup error is returned instead (and forwarded by the spawning closure).
fn record(
    app: &AppHandle,
    path: PathBuf,
    stop_rx: Receiver<()>,
    done_tx: &Sender<Result<PathBuf, String>>,
) -> Result<(), String> {
    let device = input_device(app)?;
    let supported = device.default_input_config().map_err(|e| e.to_string())?;

    let spec = hound::WavSpec {
        channels: supported.channels(),
        sample_rate: supported.sample_rate().0,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let writer = hound::WavWriter::create(&path, spec).map_err(|e| e.to_string())?;
    let writer = Arc::new(Mutex::new(Some(writer)));

    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let err_fn = |err| eprintln!("[Verba] audio stream error: {err}");

    // Write helper: push i16 samples into the shared WAV writer.
    let w = writer.clone();
    let write_i16 = move |samples: &[i16]| {
        if let Ok(mut guard) = w.lock() {
            if let Some(writer) = guard.as_mut() {
                for &s in samples {
                    let _ = writer.write_sample(s);
                }
            }
        }
    };

    let stream = match sample_format {
        SampleFormat::I16 => {
            let write = write_i16.clone();
            device.build_input_stream(
                &config,
                move |data: &[i16], _: &cpal::InputCallbackInfo| write(data),
                err_fn,
                None,
            )
        }
        SampleFormat::U16 => {
            let write = write_i16.clone();
            device.build_input_stream(
                &config,
                move |data: &[u16], _: &cpal::InputCallbackInfo| {
                    let converted: Vec<i16> =
                        data.iter().map(|&s| (s as i32 - 32768) as i16).collect();
                    write(&converted);
                },
                err_fn,
                None,
            )
        }
        SampleFormat::F32 => {
            let write = write_i16.clone();
            device.build_input_stream(
                &config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    let converted: Vec<i16> = data
                        .iter()
                        .map(|&s| (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)
                        .collect();
                    write(&converted);
                },
                err_fn,
                None,
            )
        }
        other => return Err(format!("Unsupported sample format: {other:?}")),
    }
    .map_err(|e| e.to_string())?;

    stream.play().map_err(|e| e.to_string())?;

    // Block until stop is requested (or the sender is dropped).
    let _ = stop_rx.recv();

    // Finalize the WAV FIRST — before tearing down the stream. Taking the writer
    // out of the `Option` makes the audio callback a no-op (it only writes while
    // `Some`), so this can't race a late callback, and it means finalization no
    // longer depends on the stream being dropped first.
    let finalize_result = (|| -> Result<PathBuf, String> {
        if let Some(writer) = writer
            .lock()
            .map_err(|_| "writer poisoned".to_string())?
            .take()
        {
            writer.finalize().map_err(|e| e.to_string())?;
        }
        Ok(path)
    })();

    // Hand the finalized-WAV result back to `stop_capture` NOW, before the stream
    // teardown. That is the whole point: the user-visible flow returns the moment
    // the audio is on disk and never waits on the drop below.
    let _ = done_tx.send(finalize_result);

    // Stop and drop the stream LAST. On macOS this cpal/CoreAudio teardown can
    // block for seconds (or, rarely, hang); doing it here — after we've reported
    // the WAV path — keeps that latency entirely off the dictation flow.
    let _ = stream.pause();
    drop(stream);
    Ok(())
}

#[cfg(test)]
mod capture_file_tests {
    use super::*;

    #[test]
    fn the_configured_device_is_trimmed_and_blank_means_default() {
        assert_eq!(wanted_device(""), None);
        assert_eq!(wanted_device("   "), None);
        assert_eq!(wanted_device(" USB Mic "), Some("USB Mic"));
    }

    #[test]
    fn the_device_is_found_by_its_exact_name() {
        let names = vec!["MacBook Pro Microphone".to_string(), "USB: Mic".to_string()];
        assert_eq!(pick_device(&names, "USB: Mic"), Some(1));
        assert_eq!(pick_device(&names, "MacBook Pro Microphone"), Some(0));
        // No prefix or case-insensitive match: a near miss is a missing device.
        assert_eq!(pick_device(&names, "USB"), None);
        assert_eq!(pick_device(&names, "usb: mic"), None);
        assert_eq!(pick_device(&[], "USB: Mic"), None);
    }

    #[test]
    fn a_missing_device_is_reported_once_per_name() {
        let mut warned = None;
        assert!(should_warn(&mut warned, "AirPods"));
        assert!(!should_warn(&mut warned, "AirPods"));
        assert!(should_warn(&mut warned, "USB Mic"));
        warned = None; // found again or setting cleared
        assert!(should_warn(&mut warned, "USB Mic"));
    }

    #[test]
    fn the_fallback_text_exists_in_both_languages() {
        for lang in [crate::i18n::Lang::De, crate::i18n::Lang::En] {
            assert_ne!(crate::i18n::tr_in(lang, "audio.deviceFallback"), "audio.deviceFallback");
        }
    }

    #[test]
    fn every_recording_gets_its_own_file() {
        let dir = Path::new("/c");
        assert_ne!(new_capture_path(dir), new_capture_path(dir));
        assert!(own_capture_file(dir, new_capture_path(dir).to_str().unwrap()).is_some());
    }

    #[test]
    fn only_our_recordings_in_the_cache_dir_are_accepted() {
        let dir = Path::new("/cache");
        assert!(own_capture_file(dir, "/cache/verba-capture-1-2.wav").is_some());
        assert!(own_capture_file(dir, "/elsewhere/verba-capture-1-2.wav").is_none());
        assert!(own_capture_file(dir, "/cache/../etc/verba-capture-1.wav").is_none());
        assert!(own_capture_file(dir, "/cache/history.sqlite").is_none());
        assert!(own_capture_file(dir, "/cache/verba-capture-1.txt").is_none());
    }

    #[test]
    fn old_recordings_are_removed_other_files_kept() {
        let dir = std::env::temp_dir().join(format!("verba-capture-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for n in ["verba-capture.wav", "verba-capture-1-0.wav", "other.wav"] {
            std::fs::write(dir.join(n), b"x").unwrap();
        }
        remove_old_captures(&dir);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("other.wav")]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
