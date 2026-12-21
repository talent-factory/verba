//! Offline transcription with whisper.cpp, compiled into the app (VERBA-17).
//!
//! `whisper_transcribe` reads the recording `audio.rs` wrote (16-bit PCM at the
//! device's own rate and channel count), turns it into what whisper.cpp
//! expects (mono f32 at 16 kHz), and runs the model on a blocking thread. No
//! network is involved: the audio never leaves the machine.
//!
//! The loaded model (`WhisperContext`) is cached per file, so only the first
//! dictation after a start or a model switch pays for loading it;
//! `whisper_preload` lets the frontend do that ahead of time. A cancel from the
//! frontend (`cancel_request`, the controller's transcribe timeout) reaches the
//! running model through whisper.cpp's abort callback.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio_util::sync::CancellationToken;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

use crate::cancel::{run_cancellable_with, CancelRegistry, Cancelled};
use crate::models;

/// whisper.cpp's input rate.
pub const WHISPER_RATE: u32 = 16_000;

/// If even the loudest [`GATE_FRAME`] stays below this RMS (of samples in
/// -1..1), the recording counts as silence and is not run through the model:
/// whisper tends to invent text for silence ("Thank you.", subtitle credits).
/// Roughly -50 dBFS.
const SILENCE_RMS: f32 = 0.003;

/// Frame of the silence gate: 50 ms at 16 kHz. Per frame, not over the whole
/// recording, so a long take with a little quiet speech is not averaged away.
const GATE_FRAME: usize = 800;

/// whisper.cpp's no-speech threshold. whisper.cpp drops a window only when it
/// is above this *and* decoded with low confidence, so no own filter on top.
const NO_SPEECH_PROB: f32 = 0.6;

/// whisper's prompt window is 224 tokens; a glossary longer than this many
/// characters is cut so the prompt never crowds out the decoding.
const MAX_PROMPT_CHARS: usize = 600;

#[derive(Serialize, Debug, PartialEq)]
pub struct LocalTranscription {
    text: String,
    #[serde(rename = "detectedLanguage", skip_serializing_if = "Option::is_none")]
    detected_language: Option<String>,
}

/// Prefix of the error when the configured model is not downloaded. Keep in
/// sync with `MODEL_MISSING_SENTINEL` in `../../src/whisperTauriProvider.ts`.
const MODEL_MISSING: &str = "whisper_model_missing";

/// Downmixes interleaved samples to mono and resamples to 16 kHz. Resampling
/// averages the input samples that fall into each output sample's window (a
/// box filter): enough low-pass for speech when going down from 44.1/48 kHz,
/// and it handles any ratio.
pub fn to_whisper_input(interleaved: &[f32], channels: u16, rate: u32) -> Vec<f32> {
    let channels = usize::from(channels.max(1));
    let mono: Vec<f32> = interleaved
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
        .collect();
    resample(&mono, rate)
}

fn resample(mono: &[f32], rate: u32) -> Vec<f32> {
    if rate == WHISPER_RATE || rate == 0 || mono.is_empty() {
        return mono.to_vec();
    }
    let ratio = f64::from(rate) / f64::from(WHISPER_RATE);
    let out_len = ((mono.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let start = (i as f64 * ratio) as usize;
        let end = (((i + 1) as f64 * ratio) as usize).clamp(start + 1, mono.len());
        let window = &mono[start.min(mono.len() - 1)..end];
        out.push(window.iter().sum::<f32>() / window.len() as f32);
    }
    out
}

/// Reads a WAV file into 16 kHz mono f32.
pub fn read_wav(path: &Path) -> Result<Vec<f32>, String> {
    let reader = hound::WavReader::open(path).map_err(|e| format!("could not read recording: {e}"))?;
    let spec = reader.spec();
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader
            .into_samples::<f32>()
            .collect::<Result<_, _>>()
            .map_err(|e| format!("could not read recording: {e}"))?,
        hound::SampleFormat::Int => {
            let scale = (1i64 << (spec.bits_per_sample.saturating_sub(1))) as f32;
            reader
                .into_samples::<i32>()
                .map(|s| s.map(|v| v as f32 / scale))
                .collect::<Result<_, _>>()
                .map_err(|e| format!("could not read recording: {e}"))?
        }
    };
    Ok(to_whisper_input(&samples, spec.channels, spec.sample_rate))
}

/// The RMS of the loudest [`GATE_FRAME`] (the whole input if shorter).
pub fn peak_frame_rms(samples: &[f32]) -> f32 {
    samples.chunks(GATE_FRAME).map(rms).fold(0.0, f32::max)
}

pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Maps the configured transcription language to whisper's: Deepgram's
/// `multi` (and an empty value) means auto-detect.
pub fn whisper_language(language: &str) -> Option<String> {
    let l = language.trim();
    match l {
        "" | "multi" | "auto" => None,
        _ => Some(l.split(['-', '_']).next().unwrap_or(l).to_ascii_lowercase()),
    }
}

/// The glossary as whisper's initial prompt — whisper's way to bias spelling,
/// like Deepgram's keyterms. `None` without terms. `glossary` is in priority
/// order (glossary, then VERBA-68 context hints): the first terms that fit in
/// [`MAX_PROMPT_CHARS`] are kept and written in reverse order, since
/// whisper.cpp keeps only the *last* tokens of a long prompt (half its text
/// context) — so it drops the least important terms, never the glossary.
pub fn initial_prompt(glossary: &[String]) -> Option<String> {
    let mut kept: Vec<&str> = Vec::new();
    let mut len = 0;
    for term in glossary.iter().map(|t| t.trim()).filter(|t| !t.is_empty() && !t.contains('\0')) {
        let sep = if kept.is_empty() { 0 } else { 2 };
        if len + sep + term.chars().count() > MAX_PROMPT_CHARS {
            break;
        }
        len += sep + term.chars().count();
        kept.push(term);
    }
    kept.reverse();
    (!kept.is_empty()).then(|| kept.join(", "))
}

/// Joins whisper's segments into one transcript. whisper.cpp has already
/// left out the windows it judged to be no speech ([`NO_SPEECH_PROB`]).
pub fn join_segments<'a>(segments: impl IntoIterator<Item = &'a str>) -> String {
    segments
        .into_iter()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The loaded model, cached per file.
static CONTEXT: Mutex<Option<(PathBuf, Arc<WhisperContext>)>> = Mutex::new(None);

/// Serializes model loads (a preload and a dictation must not load the same
/// model twice). Separate from [`CONTEXT`], which is only held briefly, so a
/// quit during a long load can still free the cache.
static LOADING: Mutex<()> = Mutex::new(());

fn cached(path: &Path) -> Option<Arc<WhisperContext>> {
    let guard = CONTEXT.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().filter(|(p, _)| p == path).map(|(_, ctx)| ctx.clone())
}

fn context_for(path: &Path) -> Result<Arc<WhisperContext>, String> {
    static LOGS: Once = Once::new();
    // Route whisper.cpp/ggml logging away from stderr (it prints per run).
    LOGS.call_once(whisper_rs::install_logging_hooks);
    if let Some(ctx) = cached(path) {
        return Ok(ctx);
    }
    let _loading = LOADING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ctx) = cached(path) {
        return Ok(ctx);
    }
    // Drop the old model before loading the next: two large models at once
    // could need several GB.
    CONTEXT.lock().unwrap_or_else(|e| e.into_inner()).take();
    let started = std::time::Instant::now();
    let ctx = WhisperContext::new_with_params(path, WhisperContextParameters::default())
        .map_err(|e| format!("could not load the whisper model {}: {e}", path.display()))?;
    eprintln!("[Verba] whisper model {} loaded in {} ms", path.display(), started.elapsed().as_millis());
    let ctx = Arc::new(ctx);
    *CONTEXT.lock().unwrap_or_else(|e| e.into_inner()) = Some((path.to_path_buf(), ctx.clone()));
    register_unload_at_exit();
    Ok(ctx)
}

/// Model loads and runs in flight; each holds Metal buffers of its own.
static BUSY: AtomicUsize = AtomicUsize::new(0);

/// Set at exit: every run in flight aborts at its next check.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

/// How long the exit waits for runs and loads to end.
const EXIT_WAIT: Duration = Duration::from_secs(3);

/// Counts one load or run in [`BUSY`] for its lifetime.
struct Busy;

impl Busy {
    fn enter() -> Self {
        BUSY.fetch_add(1, Ordering::SeqCst);
        Busy
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Waits until no load or run is in flight; `false` after `timeout`.
fn wait_idle(timeout: Duration) -> bool {
    let until = Instant::now() + timeout;
    while BUSY.load(Ordering::SeqCst) > 0 {
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    true
}

/// Frees every model before ggml's own exit-time teardown: its static Metal
/// device asserts that no buffers are left (`GGML_ASSERT([rsets->data count]
/// == 0)` → SIGABRT). Runs in flight are aborted and awaited (bounded); a
/// load that does not end in time (it cannot be aborted) leaves buffers
/// behind, so the process then ends with `_exit`, skipping that teardown.
extern "C" fn unload_at_exit() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    let idle = wait_idle(EXIT_WAIT);
    if idle {
        CONTEXT.lock().unwrap_or_else(|e| e.into_inner()).take();
        return;
    }
    eprintln!("[Verba] whisper still busy at exit; skipping the ggml teardown");
    unsafe extern "C" {
        fn _exit(status: std::ffi::c_int) -> !;
    }
    // SAFETY: plain libc call; the process is exiting anyway.
    unsafe { _exit(0) }
}

/// Registers [`unload_at_exit`] once, after the first model load. `atexit`
/// runs handlers last-in first-out, and ggml registers its Metal device's
/// destructor when the first model initialises it — so ours, registered
/// later, runs first. Covers every exit path (quit, `exit`, `restart`).
fn register_unload_at_exit() {
    static REGISTERED: Once = Once::new();
    REGISTERED.call_once(|| {
        unsafe extern "C" {
            fn atexit(cb: extern "C" fn()) -> std::ffi::c_int;
        }
        // SAFETY: plain libc call with a static `extern "C"` function.
        if unsafe { atexit(unload_at_exit) } != 0 {
            eprintln!("[Verba] could not register the whisper unload at exit");
        }
    });
}

fn threads() -> i32 {
    std::thread::available_parallelism().map(|n| n.get().min(8) as i32).unwrap_or(4)
}

/// Runs the model; blocking. `cancel` stops it between decoder steps.
fn run_whisper(
    model: &Path,
    audio: &[f32],
    language: Option<&str>,
    prompt: Option<&str>,
    cancel: CancellationToken,
) -> Result<LocalTranscription, String> {
    // First, so it is dropped last: after `state` and `ctx`.
    let _busy = Busy::enter();
    let ctx = context_for(model)?;
    if cancel.is_cancelled() {
        return Err("cancelled".to_string());
    }
    let mut state = ctx.create_state().map_err(|e| format!("whisper state: {e}"))?;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_n_threads(threads());
    params.set_language(language);
    if let Some(p) = prompt {
        params.set_initial_prompt(p);
    }
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_special(false);
    params.set_print_timestamps(false);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    params.set_no_speech_thold(NO_SPEECH_PROB);
    // Not `set_abort_callback_safe`: in whisper-rs 0.16 its trampoline reads
    // the boxed `dyn FnMut` as the closure type itself (garbage → crash on the
    // first call). Our own C callback gets a pointer to `cancel`, which lives
    // on this stack frame until `full` has returned.
    unsafe extern "C" fn should_abort(data: *mut std::ffi::c_void) -> bool {
        // SAFETY: `data` is `&cancel` below, valid for the whole `full` call.
        SHUTTING_DOWN.load(Ordering::SeqCst) || unsafe { (*(data as *const CancellationToken)).is_cancelled() }
    }
    // SAFETY: the callback only reads the token; `cancel` outlives `state.full`.
    unsafe {
        params.set_abort_callback(Some(should_abort));
        params.set_abort_callback_user_data(&cancel as *const CancellationToken as *mut std::ffi::c_void);
    }
    let started = std::time::Instant::now();
    let ran = state.full(params, audio);
    if cancel.is_cancelled() {
        return Err("cancelled".to_string());
    }
    ran.map_err(|e| format!("whisper failed: {e}"))?;
    let segments: Vec<String> =
        state.as_iter().map(|s| s.to_str_lossy().map(|t| t.into_owned()).unwrap_or_default()).collect();
    let text = join_segments(segments.iter().map(String::as_str));
    let detected_language = if language.is_none() {
        whisper_rs::get_lang_str(state.full_lang_id_from_state()).map(str::to_string)
    } else {
        language.map(str::to_string)
    };
    eprintln!(
        "[Verba] whisper: {:.1} s audio in {} ms",
        audio.len() as f64 / f64::from(WHISPER_RATE),
        started.elapsed().as_millis()
    );
    Ok(LocalTranscription { text, detected_language })
}

/// Transcribes the WAV at `audio_path` with the downloaded model `model`
/// (`transcription.localModel`), entirely on this machine.
#[tauri::command]
pub async fn whisper_transcribe(
    audio_path: String,
    model: String,
    language: String,
    glossary: Vec<String>,
    request_id: Option<String>,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<LocalTranscription, String> {
    let Some(model_path) = models::installed_path(&model) else {
        return Err(format!("{MODEL_MISSING}:{model}"));
    };
    let work = |token: CancellationToken| async move {
        tokio::task::spawn_blocking(move || {
            let audio = read_wav(Path::new(&audio_path))?;
            let level = peak_frame_rms(&audio);
            if level < SILENCE_RMS {
                eprintln!("[Verba] whisper: recording below the silence gate (rms {level:.4} < {SILENCE_RMS}), not transcribed");
                return Ok(LocalTranscription { text: String::new(), detected_language: None });
            }
            let lang = whisper_language(&language);
            let prompt = initial_prompt(&glossary);
            run_whisper(&model_path, &audio, lang.as_deref(), prompt.as_deref(), token)
        })
        .await
        .map_err(|e| format!("whisper task failed: {e}"))?
    };
    match run_cancellable_with(&registry, request_id.as_deref(), work).await {
        Ok(result) => result,
        Err(Cancelled) => Err("whisper_transcribe cancelled".to_string()),
    }
}

/// Loads `model` in the background so the first dictation does not wait for
/// it. Unknown or missing models are ignored (the dictation reports them). A
/// model that does not load (corrupt file, too large for the memory) is
/// reported right away, not only after the next dictation.
#[tauri::command]
pub fn whisper_preload(app: tauri::AppHandle, model: String) {
    let Some(path) = models::installed_path(&model) else { return };
    std::thread::spawn(move || {
        let _busy = Busy::enter();
        if let Err(e) = context_for(&path) {
            eprintln!("[Verba] whisper preload: {e}");
            models::notify(
                &app,
                &crate::i18n::tr_with("notify.modelLoadFailed", &[("model", &model), ("path", &path.display().to_string())]),
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_16k_mono_as_is() {
        let s = vec![0.1, -0.2, 0.3];
        assert_eq!(to_whisper_input(&s, 1, 16_000), s);
    }

    #[test]
    fn downmixes_stereo() {
        let s = vec![1.0, 0.0, 0.5, 0.5];
        assert_eq!(to_whisper_input(&s, 2, 16_000), vec![0.5, 0.5]);
    }

    #[test]
    fn resamples_48k_to_16k_by_averaging() {
        let s: Vec<f32> = (0..48).map(|i| (i % 3) as f32).collect(); // 0,1,2,0,1,2…
        let out = to_whisper_input(&s, 1, 48_000);
        assert_eq!(out.len(), 16);
        assert!(out.iter().all(|v| (*v - 1.0).abs() < 1e-6));
    }

    #[test]
    fn resamples_44_1k_to_the_right_length() {
        let s = vec![0.25f32; 44_100];
        let out = to_whisper_input(&s, 1, 44_100);
        assert_eq!(out.len(), 16_000);
        assert!(out.iter().all(|v| (*v - 0.25).abs() < 1e-6));
    }

    #[test]
    fn empty_input_stays_empty() {
        assert!(to_whisper_input(&[], 2, 48_000).is_empty());
    }

    #[test]
    fn reads_a_16bit_stereo_wav() {
        let path = std::env::temp_dir().join(format!("verba-whisper-{}.wav", std::process::id()));
        let spec = hound::WavSpec { channels: 2, sample_rate: 32_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(&path, spec).unwrap();
        for _ in 0..3200 {
            w.write_sample(16_384i16).unwrap();
            w.write_sample(0i16).unwrap();
        }
        w.finalize().unwrap();
        let out = read_wav(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(out.len(), 1600);
        assert!(out.iter().all(|v| (*v - 0.25).abs() < 1e-4), "half scale on one channel → 0.25 mono");
    }

    #[test]
    fn rms_of_silence_and_signal() {
        assert_eq!(rms(&[]), 0.0);
        assert_eq!(rms(&[0.0; 10]), 0.0);
        assert!((rms(&[0.5, -0.5]) - 0.5).abs() < 1e-6);
        assert!(rms(&[0.001; 100]) < SILENCE_RMS);
    }

    #[test]
    fn maps_languages() {
        assert_eq!(whisper_language("multi"), None);
        assert_eq!(whisper_language(""), None);
        assert_eq!(whisper_language("auto"), None);
        assert_eq!(whisper_language("de"), Some("de".to_string()));
        assert_eq!(whisper_language("en-US"), Some("en".to_string()));
        assert_eq!(whisper_language("PT"), Some("pt".to_string()));
    }

    #[test]
    fn builds_the_prompt_from_the_glossary() {
        assert_eq!(initial_prompt(&[]), None);
        assert_eq!(initial_prompt(&[" ".to_string()]), None);
        assert_eq!(
            initial_prompt(&["Verba".to_string(), " Tauri ".to_string(), "bad\0".to_string()]),
            Some("Tauri, Verba".to_string()),
            "most important term last: whisper.cpp cuts a long prompt from the front"
        );
        let long: Vec<String> = (0..500).map(|i| format!("Term{i}")).collect();
        let prompt = initial_prompt(&long).unwrap();
        assert!(prompt.chars().count() <= MAX_PROMPT_CHARS);
        assert!(prompt.ends_with(", Term0"), "the first terms are kept, at the end");
    }

    #[test]
    fn joins_the_segments_whisper_kept() {
        let segs = [" Hallo", " Welt ", " ", ""];
        assert_eq!(join_segments(segs), "Hallo Welt");
    }

    #[test]
    fn quiet_speech_in_a_long_take_passes_the_gate() {
        // 28 s of silence and 2 s of speech at about -40 dBFS (RMS 0.01):
        // the mean over the take is below the gate, the loudest frame is not.
        let rate = WHISPER_RATE as usize;
        let mut take = vec![0.0f32; 28 * rate];
        take.extend((0..2 * rate).map(|i| if i % 2 == 0 { 0.01 } else { -0.01 }));
        assert!(rms(&take) < SILENCE_RMS);
        assert!(peak_frame_rms(&take) >= SILENCE_RMS);
        assert!(peak_frame_rms(&vec![0.001; 30 * rate]) < SILENCE_RMS);
        assert_eq!(peak_frame_rms(&[]), 0.0);
    }

    #[test]
    fn exit_waits_for_runs_in_flight() {
        assert!(wait_idle(Duration::from_millis(10)));
        let busy = Busy::enter();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(busy);
        });
        assert!(wait_idle(Duration::from_secs(2)), "ends once the run is done");
        release.join().unwrap();
        let stuck = Busy::enter();
        assert!(!wait_idle(Duration::from_millis(30)), "gives up after the timeout");
        drop(stuck);
    }

    /// End to end without the app: downloads `$VERBA_WHISPER_TEST_MODEL`
    /// (default `tiny`) through the real download path (redirect, LFS hash
    /// check) into `$VERBA_WHISPER_TEST_DIR`, then
    /// transcribes `$VERBA_WHISPER_TEST_WAV`. Network + ~75 MB, so opt-in:
    /// `cargo test -- --ignored whisper_end_to_end --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn whisper_end_to_end() {
        let dir = PathBuf::from(std::env::var("VERBA_WHISPER_TEST_DIR").expect("VERBA_WHISPER_TEST_DIR"));
        let wav = PathBuf::from(std::env::var("VERBA_WHISPER_TEST_WAV").expect("VERBA_WHISPER_TEST_WAV"));
        let name = std::env::var("VERBA_WHISPER_TEST_MODEL").unwrap_or_else(|_| "tiny".to_string());
        let spec = models::spec(&name).expect("known model");
        let model = models::model_path_in(&dir, spec);
        if !models::is_installed_at(&model) {
            let started = std::time::Instant::now();
            models::download_for_test(spec, &dir).await.expect("download");
            eprintln!("download: {} ms", started.elapsed().as_millis());
        }
        assert!(models::is_installed_at(&model));
        let audio = read_wav(&wav).unwrap();
        let started = std::time::Instant::now();
        let out = run_whisper(&model, &audio, None, Some("Verba"), CancellationToken::new()).unwrap();
        eprintln!("first run incl. load: {} ms", started.elapsed().as_millis());
        eprintln!("transcript: {:?} ({:?})", out.text, out.detected_language);
        let started = std::time::Instant::now();
        let _ = run_whisper(&model, &audio, None, Some("Verba"), CancellationToken::new()).unwrap();
        eprintln!("warm run: {} ms", started.elapsed().as_millis());
        assert!(!out.text.is_empty());
        // Second run uses the cached context.
        let started = std::time::Instant::now();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let aborted = run_whisper(&model, &audio, None, None, cancel);
        eprintln!("pre-cancelled run: {:?} in {} ms", aborted.as_ref().map(|r| &r.text), started.elapsed().as_millis());
        assert!(aborted.is_err(), "a cancelled run must not return a transcript");

        // Cancelled mid-run: exercises the abort callback inside `state.full`.
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(30));
            trigger.cancel();
        });
        let long: Vec<f32> = audio.iter().cycle().take(audio.len() * 8).copied().collect();
        let started = std::time::Instant::now();
        let mid = run_whisper(&model, &long, None, None, cancel);
        canceller.join().unwrap();
        eprintln!("mid-run cancel: {:?} after {} ms", mid.as_ref().err(), started.elapsed().as_millis());
        assert_eq!(mid, Err("cancelled".to_string()));
    }

    #[test]
    fn the_model_missing_sentinel_matches_the_frontend() {
        let ts = include_str!("../../src/whisperTauriProvider.ts");
        assert!(ts.contains(&format!("'{MODEL_MISSING}'")));
    }
}
