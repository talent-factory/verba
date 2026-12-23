//! Continuous dictation (VERBA-65): microphone → Deepgram live transcription
//! over a WebSocket, one event per finished utterance.
//!
//! Counterpart of the VS Code `continuousRecorder.ts` (TF-260). `@deepgram/sdk`
//! cannot run in the WebView (see `transcribe.rs`), so the socket lives here.
//! Deepgram's VAD segments the speech: `is_final` results are collected until
//! an `UtteranceEnd` message, then the utterance is emitted as
//! `continuous:utterance`. Cleanup, delivery, history and costs happen in the
//! frontend (`continuous.ts`), per utterance. While an utterance runs, its
//! text so far (finals plus Deepgram's latest interim result) goes out as
//! `continuous:preview` for the HUD (VERBA-71): only changes, never under
//! Secure Input ([`PreviewGate`]).
//!
//! - **Capture** runs on its own thread (cpal streams are `!Send`). The audio
//!   callback only converts to 16-bit mono and hands the samples to a channel;
//!   the session task sends them. On stop the callback is muted first, then the
//!   thread drops the stream on its own time — like `audio.rs`, nothing waits
//!   on the CoreAudio teardown.
//! - **One microphone user**: a session refuses to start while a single-shot
//!   recording runs and `audio::start_capture` refuses while a session runs
//!   (both decided under the `CaptureState` lock, see [`session_running`]).
//! - **Stop** (`continuous_stop`) mutes the capture, sends the rest of the audio
//!   and `CloseStream`, waits (bounded) for Deepgram's last results and emits
//!   what was said up to then. **Cancel** (`continuous_cancel`, Esc) mutes the
//!   capture and drops everything not yet emitted as an utterance.
//! - Every session ends with exactly one `continuous:ended` event, also when
//!   Deepgram closes the connection or the network breaks mid-session.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::SampleFormat;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

/// The live socket `connect_async` opens.
type WsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

use crate::audio::CaptureState;
use crate::transcribe::{add_language_words, language_word_counts, majority_language};

/// Deepgram's live endpoint.
const DEEPGRAM_LISTEN_WSS: &str = "wss://api.deepgram.com/v1/listen";
/// Bound for opening the socket (TCP + TLS + HTTP upgrade).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound for the capture thread to open the microphone.
const CAPTURE_READY_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound for one socket write: a stalled network must end the session, not hang it.
const SEND_TIMEOUT: Duration = Duration::from_secs(4);
/// The whole Stop path (rest of the audio, `CloseStream`, Deepgram's last
/// results). With an audio write in flight when Stop arrives (≤ SEND_TIMEOUT)
/// and the bounded close it stays inside COMMAND_TIMEOUT, so the reply — after
/// every utterance was emitted — reaches the frontend while it still waits.
const STOP_BUDGET: Duration = Duration::from_secs(5);
/// After a cancel: how long to wait for the socket to close (results are ignored).
const CANCEL_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
/// Bound for `continuous_stop`/`continuous_cancel` to get the session's summary.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(12);
/// cpal delivers buffers continuously, silence included. None for this long
/// means the microphone is gone (unplugged, AirPods off): the session ends with
/// a message instead of looking alive while nothing is transcribed.
const MIC_SILENT_AFTER: Duration = Duration::from_secs(3);

/// Same value as `DEEPGRAM_UNAUTHORIZED` in `transcribe.rs` and
/// `UNAUTHORIZED_SENTINEL` in `deepgramTauriProvider.ts`: the frontend clears
/// the stored key and asks for a new one next time.
const DEEPGRAM_UNAUTHORIZED: &str = "deepgram_unauthorized";

/// A session is running (or starting). Read by `audio::start_capture` under
/// the `CaptureState` lock; set by [`continuous_start`] under the same lock.
static SESSION_ACTIVE: AtomicBool = AtomicBool::new(false);
static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

/// Whether a continuous session holds the microphone. `audio::start_capture`
/// must call this while holding the `CaptureState` lock.
pub(crate) fn session_running() -> bool {
    SESSION_ACTIVE.load(Ordering::SeqCst)
}

/// Managed state: the running session's command channel, if any.
#[derive(Default)]
pub struct ContinuousState(Mutex<Option<Control>>);

struct Control {
    id: u64,
    cmd_tx: mpsc::UnboundedSender<Command>,
}

enum Command {
    Stop(oneshot::Sender<Summary>),
    Cancel(oneshot::Sender<Summary>),
}

/// Why a session ended.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EndReason {
    /// `continuous_stop`: everything said was emitted.
    Stopped,
    /// `continuous_cancel` (Esc): the utterance in progress was dropped.
    Cancelled,
    /// Deepgram closed the socket or the network broke; `error` says why.
    Error,
}

/// Payload of `continuous:ended`, also returned by stop/cancel.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    session_id: u64,
    reason: EndReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Seconds of audio streamed to Deepgram: what the live API bills.
    audio_sec: f64,
    /// Number of `continuous:utterance` events of this session.
    utterances: u32,
}

/// Payload of `continuous:preview` (VERBA-71): the utterance in progress
/// (`index` = the index its `continuous:utterance` will carry). An empty
/// `text` takes a shown preview down (Secure Input turned on).
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct PreviewPayload {
    session_id: u64,
    index: u32,
    text: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct UtterancePayload {
    session_id: u64,
    index: u32,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    detected_language: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    mixed_languages: bool,
}

// ---------------------------------------------------------------------------
// Pure parts (unit-tested)
// ---------------------------------------------------------------------------

/// Builds the live URL. Same model and formatting as the pre-recorded call and
/// the VS Code stream: `utterance_end_ms` segments on a 1.5 s pause, the audio
/// is 16-bit mono at the device rate (no resampling).
pub(crate) fn build_url(
    language: &str,
    keyterms: &[String],
    sample_rate: u32,
) -> Result<String, String> {
    let mut params: Vec<(&str, String)> = vec![
        ("model", "nova-3".into()),
        ("language", language.into()),
        ("smart_format", "true".into()),
        ("interim_results", "true".into()),
        ("utterance_end_ms", "1500".into()),
        ("vad_events", "true".into()),
        ("endpointing", "300".into()),
        ("encoding", "linear16".into()),
        ("sample_rate", sample_rate.to_string()),
        ("channels", "1".into()),
    ];
    for kt in keyterms {
        params.push(("keyterm", kt.clone()));
    }
    reqwest::Url::parse_with_params(DEEPGRAM_LISTEN_WSS, &params)
        .map(|u| u.to_string())
        .map_err(|e| format!("invalid Deepgram URL: {e}"))
}

/// Interleaved samples (any channel count) → 16-bit mono, by averaging each frame.
pub(crate) fn to_mono_i16<T: Copy>(
    data: &[T],
    channels: usize,
    to_f32: impl Fn(T) -> f32,
) -> Vec<i16> {
    data.chunks(channels.max(1))
        .map(|frame| {
            let sum: f32 = frame.iter().map(|&s| to_f32(s)).sum();
            let v = (sum / frame.len() as f32).clamp(-1.0, 1.0);
            (v * i16::MAX as f32) as i16
        })
        .collect()
}

/// A finished utterance.
#[derive(Debug, PartialEq)]
pub(crate) struct Utterance {
    index: u32,
    text: String,
    /// The language with the most words (VERBA-79).
    detected_language: Option<String>,
    mixed_languages: bool,
}

/// Collects `is_final` results into utterances, ended by `UtteranceEnd` (as
/// the VS Code recorder does). The pending text is cleared on every flush, so
/// nothing is emitted twice; a sentence really said twice is kept.
///
/// The latest interim result is kept apart for the live preview (VERBA-71,
/// [`Segmenter::preview`]); it never becomes part of an utterance.
#[derive(Default)]
pub(crate) struct Segmenter {
    pending: String,
    /// Deepgram's latest interim (`is_final: false`) text of the words after `pending`.
    interim: String,
    /// Words per language over the utterance's final results (VERBA-79).
    languages: Vec<(String, usize)>,
    next_index: u32,
}

impl Segmenter {
    /// Number of utterances emitted so far.
    pub(crate) fn emitted(&self) -> u32 {
        self.next_index
    }

    /// The utterance in progress as far as Deepgram heard it: its final parts
    /// plus the latest interim result. Empty right after a flush or discard.
    pub(crate) fn preview(&self) -> String {
        match (self.pending.is_empty(), self.interim.is_empty()) {
            (_, true) => self.pending.clone(),
            (true, false) => self.interim.clone(),
            (false, false) => format!("{} {}", self.pending, self.interim),
        }
    }

    /// Feeds one text message from Deepgram; returns an utterance when one is
    /// complete. Interim results only update the preview; unknown or malformed
    /// messages are ignored.
    pub(crate) fn feed(&mut self, raw: &str) -> Option<Utterance> {
        let v = serde_json::from_str::<serde_json::Value>(raw).ok()?;
        match v.get("type").and_then(|t| t.as_str()) {
            Some("Results") => {
                let alt = &v["channel"]["alternatives"][0];
                let transcript = alt["transcript"].as_str().unwrap_or("").trim();
                let is_final = v["is_final"].as_bool() == Some(true);
                if !is_final {
                    // Each interim result replaces the previous one (same audio span).
                    self.interim = transcript.to_string();
                    return None;
                }
                // A final result settles the span the interim text stood for.
                self.interim.clear();
                if !transcript.is_empty() {
                    if !self.pending.is_empty() {
                        self.pending.push(' ');
                    }
                    self.pending.push_str(transcript);
                    // Deepgram reports languages per result, the utterance may span several.
                    for (language, words) in language_word_counts(&v["channel"]) {
                        add_language_words(&mut self.languages, language, words);
                    }
                }
                None
            }
            Some("UtteranceEnd") => self.flush(),
            _ => None,
        }
    }

    /// Emits the pending text as an utterance (end of speech, stop, connection loss).
    pub(crate) fn flush(&mut self) -> Option<Utterance> {
        self.interim.clear();
        let text = std::mem::take(&mut self.pending);
        let languages = std::mem::take(&mut self.languages);
        if text.is_empty() {
            return None;
        }
        let index = self.next_index;
        self.next_index += 1;
        Some(Utterance {
            index,
            text,
            detected_language: majority_language(&languages),
            mixed_languages: languages.len() > 1,
        })
    }

    /// Drops the utterance in progress (Esc).
    pub(crate) fn discard(&mut self) {
        self.pending.clear();
        self.interim.clear();
        self.languages.clear();
    }
}

/// Decides which live previews (VERBA-71) leave Rust: only changes, never a
/// text while Secure Input is on (a password field may have focus), and one
/// empty text to take a shown preview down when Secure Input turns on or the
/// words vanished without an utterance (an interim "ähm" Deepgram dropped in
/// its final). An empty preview because an utterance was just emitted is not
/// sent: the frontend keeps the last one until that utterance is inserted.
/// Words spoken under Secure Input stay hidden after it turns off: no text
/// until the utterance in progress is gone (the preview is empty again).
#[derive(Default)]
pub(crate) struct PreviewGate {
    /// The text the frontend got last (empty = none since the last utterance).
    last: String,
    /// The frontend may still show a preview: also after its utterance ended,
    /// until it is inserted. Secure Input must take that one down too.
    shown: bool,
    /// Secure Input was on during the utterance in progress: its text may hold
    /// what was typed or said into a password field, so it is never shown.
    secure_seen: bool,
}

impl PreviewGate {
    /// The text to emit for `preview`, if any. `utterance_emitted`: this
    /// message ended an utterance (its preview leaves with the insertion).
    pub(crate) fn update(
        &mut self,
        preview: String,
        secure_input: bool,
        utterance_emitted: bool,
    ) -> Option<String> {
        if secure_input {
            self.secure_seen = true;
            self.last.clear();
            return std::mem::take(&mut self.shown).then(String::new);
        }
        if preview.is_empty() {
            // Nothing of the utterance is left: the next one may be shown.
            self.secure_seen = false;
            // Forget it, so the same words said again are shown again.
            let vanished = !self.last.is_empty() && !utterance_emitted;
            self.last.clear();
            if vanished {
                self.shown = false;
                return Some(String::new());
            }
            return None;
        }
        if self.secure_seen || preview == self.last {
            return None;
        }
        self.last = preview.clone();
        self.shown = true;
        Some(preview)
    }
}

/// Opens the live socket with `keyterms`. The outer `Err` is final (bad URL,
/// timeout); the inner one is Deepgram's or the network's answer, which the
/// caller may retry (VERBA-82).
async fn connect(
    language: &str,
    keyterms: &[String],
    sample_rate: u32,
    auth: &HeaderValue,
) -> Result<Result<WsStream, WsError>, String> {
    let url = build_url(language, keyterms, sample_rate)?;
    let mut request = url.into_client_request().map_err(|e| e.to_string())?;
    request.headers_mut().insert("Authorization", auth.clone());
    match tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(request)).await {
        Ok(result) => Ok(result.map(|(ws, _)| ws)),
        Err(_) => Err("Deepgram live connection timed out — check your network connection".into()),
    }
}

/// Whether Deepgram refused the handshake because the keyterms are over its
/// limit (VERBA-82): a 400 naming it in the `dg-error` header or the body
/// (both carry it, live 2026-12-21; tungstenite may not keep the body).
fn is_keyterm_limit_refusal(e: &WsError) -> bool {
    let WsError::Http(resp) = e else { return false };
    let status = resp.status().as_u16();
    let (header, body) = refusal_texts(resp);
    crate::transcribe::is_keyterm_limit(status, &header) || crate::transcribe::is_keyterm_limit(status, &body)
}

/// Deepgram's error text of a refused handshake: its `dg-error` header and the
/// body (either may be missing). Neither holds the URL or the keyterms.
fn refusal_texts(resp: &tokio_tungstenite::tungstenite::http::Response<Option<Vec<u8>>>) -> (String, String) {
    let header = resp
        .headers()
        .get("dg-error")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let body = resp
        .body()
        .as_ref()
        .map(|b| String::from_utf8_lossy(b).chars().take(300).collect())
        .unwrap_or_default();
    (header, body)
}

/// The reason of a refused handshake for log lines: the body, else the header.
fn refusal_reason(e: &WsError) -> String {
    match e {
        WsError::Http(resp) => {
            let (header, body) = refusal_texts(resp);
            if body.trim().is_empty() { header } else { body }
        }
        other => other.to_string(),
    }
}

/// User-facing text for a failed connect; 401/403 become the sentinel.
fn connect_error_message(e: &WsError) -> String {
    match e {
        WsError::Http(resp) if matches!(resp.status().as_u16(), 401 | 403) => {
            DEEPGRAM_UNAUTHORIZED.to_string()
        }
        WsError::Http(resp) => {
            let message = format!(
                "Deepgram refused the live connection ({}): {}",
                resp.status().as_u16(),
                refusal_reason(e)
            );
            // Over the limit with no shorter list left (VERBA-82): say what to change.
            if is_keyterm_limit_refusal(e) {
                crate::transcribe::keyterm_limit_error(&message)
            } else {
                message
            }
        }
        WsError::Io(io) => format!("Deepgram could not be reached: {io}"),
        other => format!("Deepgram live connection failed: {other}"),
    }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/// The running capture thread. Dropping it stops the capture.
struct Capture {
    stop_tx: std::sync::mpsc::Sender<()>,
    muted: Arc<AtomicBool>,
}

impl Capture {
    /// Mutes the callback at once and tells the thread to drop the stream. Never blocks.
    fn stop(&self) {
        self.muted.store(true, Ordering::SeqCst);
        let _ = self.stop_tx.send(());
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop();
    }
}

fn build_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    tx: mpsc::UnboundedSender<Vec<i16>>,
    err_tx: mpsc::UnboundedSender<String>,
    muted: Arc<AtomicBool>,
    to_f32: fn(T) -> f32,
) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample + Send + 'static,
{
    let channels = config.channels as usize;
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                if muted.load(Ordering::Relaxed) {
                    return;
                }
                let _ = tx.send(to_mono_i16(data, channels, to_f32));
            },
            // Ends the session with a message (a lost device must not look alive).
            move |err| {
                eprintln!("[Verba] continuous audio stream error: {err}");
                let _ = err_tx.send(err.to_string());
            },
            None,
        )
        .map_err(|e| e.to_string())
}

/// Opens the configured microphone (`audio::input_device`, VERBA-63) on its own thread. Returns once it records
/// (with the device's sample rate) or failed. Blocking: call off the async runtime.
fn spawn_capture(
    app: AppHandle,
    tx: mpsc::UnboundedSender<Vec<i16>>,
    err_tx: mpsc::UnboundedSender<String>,
) -> Result<(Capture, u32), String> {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<u32, String>>();
    let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
    let muted = Arc::new(AtomicBool::new(false));
    let thread_muted = muted.clone();
    std::thread::spawn(move || {
        let opened = (|| -> Result<(cpal::Stream, u32), String> {
            let device = crate::audio::input_device(&app)?;
            let supported = device.default_input_config().map_err(|e| e.to_string())?;
            let rate = supported.sample_rate().0;
            let format = supported.sample_format();
            let config: cpal::StreamConfig = supported.into();
            let stream = match format {
                SampleFormat::I16 => {
                    build_stream::<i16>(&device, &config, tx, err_tx, thread_muted, |s| {
                        s as f32 / 32768.0
                    })
                }
                SampleFormat::U16 => {
                    build_stream::<u16>(&device, &config, tx, err_tx, thread_muted, |s| {
                        (s as f32 - 32768.0) / 32768.0
                    })
                }
                SampleFormat::F32 => {
                    build_stream::<f32>(&device, &config, tx, err_tx, thread_muted, |s| s)
                }
                other => Err(format!("Unsupported sample format: {other:?}")),
            }?;
            stream.play().map_err(|e| e.to_string())?;
            Ok((stream, rate))
        })();
        match opened {
            Ok((stream, rate)) => {
                let _ = ready_tx.send(Ok(rate));
                // Until stop (or the handle is gone). The teardown below may block
                // on CoreAudio; nobody waits for it.
                let _ = stop_rx.recv();
                let _ = stream.pause();
                drop(stream);
            }
            Err(e) => {
                let _ = ready_tx.send(Err(e));
            }
        }
    });
    let capture = Capture { stop_tx, muted };
    match ready_rx.recv_timeout(CAPTURE_READY_TIMEOUT) {
        Ok(Ok(rate)) => Ok((capture, rate)),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("The microphone did not start in time.".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Releases the microphone reservation unless the session took it over.
struct Reservation(bool);

/// Takes the microphone for a session: refused while a single-shot recording
/// runs (`capture_busy`, read under the `CaptureState` lock) or a session does.
fn reserve(capture_busy: bool) -> Result<Reservation, String> {
    if capture_busy {
        return Err("A recording is already in progress.".into());
    }
    if SESSION_ACTIVE.swap(true, Ordering::SeqCst) {
        return Err("Continuous dictation is already running.".into());
    }
    Ok(Reservation(true))
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.0 {
            SESSION_ACTIVE.store(false, Ordering::SeqCst);
        }
    }
}

/// Reply of `continuous_start`.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    session_id: u64,
    /// Keyterms of the accepted handshake (VERBA-84): fewer than passed after
    /// the keyterm fallback (VERBA-82).
    keyterms_sent: usize,
}

/// Starts a continuous session; resolves with its id once the microphone
/// records and Deepgram accepted the connection. `keyterms` are glossary terms
/// already truncated by the frontend (as for `deepgram_transcribe`); if
/// Deepgram refuses the handshake because they are over its limit, it is
/// opened once more with `fallback_keyterms` (VERBA-82; only if shorter). No
/// audio was sent before the handshake, and the capture buffers meanwhile.
#[tauri::command]
pub async fn continuous_start(
    app: AppHandle,
    api_key: String,
    keyterms: Vec<String>,
    fallback_keyterms: Option<Vec<String>>,
    language: String,
) -> Result<Started, String> {
    // Reserve the microphone under the single-shot capture lock (see `session_running`).
    let mut reservation = {
        let capture = app.state::<CaptureState>();
        let guard = capture
            .0
            .lock()
            .map_err(|_| "capture state poisoned".to_string())?;
        reserve(guard.is_some())?
    };

    let (audio_tx, audio_rx) = mpsc::unbounded_channel::<Vec<i16>>();
    let (mic_err_tx, mic_err_rx) = mpsc::unbounded_channel::<String>();
    let capture_app = app.clone();
    let (capture, sample_rate) =
        tauri::async_runtime::spawn_blocking(move || spawn_capture(capture_app, audio_tx, mic_err_tx))
            .await
            .map_err(|e| format!("capture thread failed: {e}"))??;

    let auth = HeaderValue::from_str(&format!("Token {api_key}"))
        .map_err(|_| "invalid Deepgram API key".to_string())?;
    let fallback_keyterms = fallback_keyterms.filter(|f| f.len() < keyterms.len());
    let (ws, keyterms_sent) = match connect(&language, &keyterms, sample_rate, &auth).await? {
        Ok(ws) => (ws, keyterms.len()),
        Err(e) if is_keyterm_limit_refusal(&e) && fallback_keyterms.is_some() => {
            let fallback = fallback_keyterms.unwrap_or_default();
            eprintln!(
                "[Verba] continuous: Deepgram rejected {} keyterms as over its limit ({}); reconnecting once with {}",
                keyterms.len(),
                refusal_reason(&e),
                fallback.len()
            );
            let ws = connect(&language, &fallback, sample_rate, &auth)
                .await?
                .map_err(|e| connect_error_message(&e))?;
            (ws, fallback.len())
        }
        Err(e) => return Err(connect_error_message(&e)),
    };
    // (`capture` is dropped on the error returns above, which stops it.)

    let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
    {
        let state = app.state::<ContinuousState>();
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "continuous state poisoned".to_string())?;
        *guard = Some(Control { id, cmd_tx });
    }
    reservation.0 = false; // the session task releases it when it ends
                           // Tray label "end continuous dictation". Off this reply: a menu the user
                           // holds open would otherwise delay it.
    let menu_app = app.clone();
    std::thread::spawn(move || {
        crate::menu::rebuild_menu(&menu_app);
    });
    let task_app = app.clone();
    let emit_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (sink, stream) = ws.split();
        let channels = Channels {
            audio_rx,
            mic_err_rx,
            cmd_rx,
        };
        let emit = move |u: Utterance| emit_utterance(&emit_app, id, u);
        let preview_app = task_app.clone();
        let mut gate = PreviewGate::default();
        let preview = move |index: u32, text: String, ended: bool| {
            if let Some(text) = gate.update(text, crate::paste::secure_event_input_enabled(), ended)
            {
                emit_preview(&preview_app, id, index, text);
            }
        };
        let summary = run_session(
            id,
            sink,
            stream,
            channels,
            move || capture.stop(),
            sample_rate,
            emit,
            preview,
        )
        .await;
        end_session(&task_app, id, summary);
    });
    Ok(Started { session_id: id, keyterms_sent })
}

/// Ends the session and inserts what was said (bounded).
#[tauri::command]
pub async fn continuous_stop(app: AppHandle) -> Result<Summary, String> {
    send_command(&app, Command::Stop).await
}

/// Ends the session and drops the utterance in progress (Esc).
#[tauri::command]
pub async fn continuous_cancel(app: AppHandle) -> Result<Summary, String> {
    send_command(&app, Command::Cancel).await
}

async fn send_command(
    app: &AppHandle,
    make: fn(oneshot::Sender<Summary>) -> Command,
) -> Result<Summary, String> {
    let (reply_tx, reply_rx) = oneshot::channel();
    {
        let state = app.state::<ContinuousState>();
        let guard = state
            .0
            .lock()
            .map_err(|_| "continuous state poisoned".to_string())?;
        let control = guard
            .as_ref()
            .ok_or_else(|| "No continuous dictation is running.".to_string())?;
        control
            .cmd_tx
            .send(make(reply_tx))
            .map_err(|_| "The continuous dictation has already ended.".to_string())?;
    }
    match tokio::time::timeout(COMMAND_TIMEOUT, reply_rx).await {
        Ok(Ok(summary)) => Ok(summary),
        Ok(Err(_)) => Err("The continuous dictation ended without a result.".into()),
        Err(_) => Err("The continuous dictation did not end in time.".into()),
    }
}

/// Removes the session's control, unless a newer session holds the slot.
fn clear_if_current(slot: &mut Option<Control>, id: u64) {
    if slot.as_ref().is_some_and(|c| c.id == id) {
        *slot = None;
    }
}

fn end_session(app: &AppHandle, id: u64, summary: Summary) {
    if let Ok(mut guard) = app.state::<ContinuousState>().0.lock() {
        clear_if_current(&mut guard, id);
    }
    SESSION_ACTIVE.store(false, Ordering::SeqCst);
    if let Err(e) = app.emit("continuous:ended", summary) {
        eprintln!("[Verba] continuous: could not emit the session end: {e}");
    }
    let menu_app = app.clone();
    std::thread::spawn(move || {
        crate::menu::rebuild_menu(&menu_app);
    });
}

fn emit_utterance(app: &AppHandle, session_id: u64, u: Utterance) {
    let Utterance {
        index,
        text,
        detected_language,
        mixed_languages,
    } = u;
    let payload = UtterancePayload {
        session_id,
        index,
        text,
        detected_language,
        mixed_languages,
    };
    if let Err(e) = app.emit("continuous:utterance", payload) {
        eprintln!("[Verba] continuous: could not emit utterance {index}: {e}");
    }
}

/// Best-effort; the text itself is never logged.
fn emit_preview(app: &AppHandle, session_id: u64, index: u32, text: String) {
    let payload = PreviewPayload {
        session_id,
        index,
        text,
    };
    // Only the main WebView listens; spoken text goes to no other window.
    if let Err(e) = app.emit_to("main", "continuous:preview", payload) {
        eprintln!("[Verba] continuous: could not emit the preview of utterance {index}: {e}");
    }
}

/// Puts text on the clipboard without pasting it (and without restoring the
/// previous content, unlike `paste_text`): an utterance the frontend could not
/// insert because another app is in front stays there for ⌘V.
/// Async (off the main thread): a sync command waits behind an open menu and
/// would time out in the frontend although the write happens later.
#[tauri::command]
pub async fn continuous_hold_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        arboard::Clipboard::new()
            .and_then(|mut c| c.set_text(text))
            .map_err(|e| format!("could not write the clipboard: {e}"))
    })
    .await
    .map_err(|e| format!("clipboard thread failed: {e}"))?
}

/// `focus::frontmost_app_pid` for the session, off the main thread for the
/// same reason (read once per utterance, also while a menu is open).
#[tauri::command]
pub async fn continuous_frontmost_pid() -> Result<Option<i32>, String> {
    tauri::async_runtime::spawn_blocking(crate::focus::frontmost_app_pid)
        .await
        .map_err(|e| format!("frontmost-app thread failed: {e}"))
}

// ---------------------------------------------------------------------------
// Session loop
// ---------------------------------------------------------------------------

/// The receiving ends a session listens on.
struct Channels {
    audio_rx: mpsc::UnboundedReceiver<Vec<i16>>,
    mic_err_rx: mpsc::UnboundedReceiver<String>,
    cmd_rx: mpsc::UnboundedReceiver<Command>,
}

fn pcm_bytes(chunks: &[Vec<i16>]) -> Vec<u8> {
    chunks
        .iter()
        .flatten()
        .flat_map(|s| s.to_le_bytes())
        .collect()
}

/// Text of a close frame, for the error message.
fn close_reason(frame: Option<&tokio_tungstenite::tungstenite::protocol::CloseFrame>) -> String {
    match frame {
        Some(f) if !f.reason.is_empty() => format!(
            "Deepgram closed the connection: {} ({})",
            f.reason,
            u16::from(f.code)
        ),
        Some(f) => format!("Deepgram closed the connection ({})", u16::from(f.code)),
        None => "Deepgram closed the connection".to_string(),
    }
}

const STALLED: &str = "Deepgram connection stalled — check your network connection";

/// Runs one session on the two halves of a socket. `emit` gets every finished
/// utterance, `preview` the utterance in progress (index, text, whether this
/// message emitted an utterance) after every
/// Deepgram message while the session runs, and again on every watchdog tick
/// so a Secure Input turned on while Deepgram is silent still takes a shown
/// preview down — not during Stop/Cancel (VERBA-71);
/// `stop_capture` mutes the microphone (called once, when the loop ends).
/// Generic over the socket so the tests drive it without a network.
#[allow(clippy::too_many_arguments)]
async fn run_session<S, R>(
    id: u64,
    mut sink: S,
    mut stream: R,
    channels: Channels,
    stop_capture: impl FnOnce(),
    sample_rate: u32,
    emit: impl Fn(Utterance),
    mut preview: impl FnMut(u32, String, bool),
) -> Summary
where
    S: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let Channels {
        mut audio_rx,
        mut mic_err_rx,
        mut cmd_rx,
    } = channels;
    let mut seg = Segmenter::default();
    let mut samples_sent: u64 = 0;
    let mut last_audio = Instant::now();
    let mut watchdog = tokio::time::interval(Duration::from_millis(500));
    let emit_opt = |u: Option<Utterance>| {
        if let Some(u) = u {
            emit(u);
        }
    };

    let ending: Result<Command, String> = loop {
        tokio::select! {
            // Disabled once the channel is closed (the capture is gone), never a busy loop.
            Some(first) = audio_rx.recv() => {
                last_audio = Instant::now();
                let mut batch = vec![first];
                while let Ok(more) = audio_rx.try_recv() { batch.push(more); }
                let n: usize = batch.iter().map(Vec::len).sum();
                match tokio::time::timeout(SEND_TIMEOUT, sink.send(Message::binary(pcm_bytes(&batch)))).await {
                    Ok(Ok(())) => samples_sent += n as u64,
                    Ok(Err(e)) => break Err(format!("Deepgram connection lost: {e}")),
                    Err(_) => break Err(STALLED.into()),
                }
            }
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(t))) => {
                    let utterance = seg.feed(t.as_str());
                    let ended = utterance.is_some();
                    emit_opt(utterance);
                    preview(seg.emitted(), seg.preview(), ended);
                }
                Some(Ok(Message::Close(frame))) => break Err(close_reason(frame.as_ref())),
                Some(Ok(_)) => {}
                Some(Err(e)) => break Err(format!("Deepgram connection lost: {e}")),
                None => break Err(close_reason(None)),
            },
            cmd = cmd_rx.recv() => match cmd {
                Some(c) => break Ok(c),
                // Every sender is gone (state cleared): end like a cancel.
                None => break Err("continuous dictation abandoned".into()),
            },
            Some(err) = mic_err_rx.recv() => break Err(format!("the microphone failed: {err}")),
            _ = watchdog.tick() => {
                // Unchanged text passes the gate as nothing; only Secure Input acts here.
                preview(seg.emitted(), seg.preview(), false);
                // Queued audio counts (a slow send must not look like a dead microphone).
                if last_audio.elapsed() >= MIC_SILENT_AFTER && audio_rx.is_empty() {
                    break Err("the microphone stopped delivering audio".into());
                }
            }
        }
    };

    stop_capture();
    let summary =
        |seg: &Segmenter, samples: u64, reason: EndReason, error: Option<String>| Summary {
            session_id: id,
            reason,
            error,
            audio_sec: samples as f64 / sample_rate.max(1) as f64,
            utterances: seg.emitted(),
        };
    match ending {
        Ok(Command::Stop(reply)) => {
            let deadline = Instant::now() + STOP_BUDGET;
            // The rest of the audio already captured, then end of stream; a
            // stalled socket skips the steps that depend on it.
            let mut rest = Vec::new();
            while let Ok(more) = audio_rx.try_recv() {
                rest.push(more);
            }
            let n: usize = rest.iter().map(Vec::len).sum();
            let mut alive = true;
            if n > 0 {
                alive = matches!(
                    tokio::time::timeout_at(deadline, sink.send(Message::binary(pcm_bytes(&rest))))
                        .await,
                    Ok(Ok(()))
                );
                if alive {
                    samples_sent += n as u64;
                }
            }
            if alive {
                alive = matches!(
                    tokio::time::timeout_at(
                        deadline,
                        sink.send(Message::text(r#"{"type":"CloseStream"}"#))
                    )
                    .await,
                    Ok(Ok(()))
                );
            }
            if alive {
                while let Ok(Some(msg)) = tokio::time::timeout_at(deadline, stream.next()).await {
                    match msg {
                        Ok(Message::Text(t)) => emit_opt(seg.feed(t.as_str())),
                        Ok(Message::Close(_)) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            }
            emit_opt(seg.flush());
            let _ = tokio::time::timeout(CANCEL_CLOSE_TIMEOUT, sink.close()).await;
            let summary = summary(&seg, samples_sent, EndReason::Stopped, None);
            let _ = reply.send(summary.clone());
            summary
        }
        Ok(Command::Cancel(reply)) => {
            seg.discard();
            let _ = tokio::time::timeout(CANCEL_CLOSE_TIMEOUT, async {
                let _ = sink.send(Message::text(r#"{"type":"CloseStream"}"#)).await;
                let _ = sink.close().await;
            })
            .await;
            let summary = summary(&seg, samples_sent, EndReason::Cancelled, None);
            let _ = reply.send(summary.clone());
            summary
        }
        Err(error) => {
            // What Deepgram already finalized was said: keep it.
            emit_opt(seg.flush());
            let _ = tokio::time::timeout(CANCEL_CLOSE_TIMEOUT, sink.close()).await;
            summary(&seg, samples_sent, EndReason::Error, Some(error))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn results(text: &str, is_final: bool) -> String {
        json!({
            "type": "Results",
            "is_final": is_final,
            "speech_final": is_final,
            "channel": { "alternatives": [{ "transcript": text, "languages": ["de"] }] }
        })
        .to_string()
    }

    const UTTERANCE_END: &str = r#"{"type":"UtteranceEnd","last_word_end":2.1}"#;

    #[test]
    fn finals_are_joined_until_utterance_end() {
        let mut seg = Segmenter::default();
        assert_eq!(seg.feed(&results("Hallo", false)), None);
        assert_eq!(seg.feed(&results("Hallo Welt.", true)), None);
        assert_eq!(
            seg.feed(&results("Wie", false)),
            None,
            "interim results are not collected"
        );
        seg.feed(&results("Wie geht's?", true));
        assert_eq!(
            seg.feed(UTTERANCE_END),
            Some(Utterance {
                index: 0,
                text: "Hallo Welt. Wie geht's?".into(),
                detected_language: Some("de".into()),
                mixed_languages: false,
            })
        );
        assert_eq!(seg.emitted(), 1);
    }

    #[test]
    fn preview_is_the_finals_plus_the_latest_interim() {
        let mut seg = Segmenter::default();
        assert_eq!(seg.preview(), "");
        seg.feed(&results("Hallo", false));
        assert_eq!(seg.preview(), "Hallo");
        seg.feed(&results("Hallo Wel", false));
        assert_eq!(
            seg.preview(),
            "Hallo Wel",
            "an interim replaces the previous one"
        );
        seg.feed(&results("Hallo Welt.", true));
        assert_eq!(seg.preview(), "Hallo Welt.", "a final settles the interim");
        seg.feed(&results("Wie", false));
        assert_eq!(seg.preview(), "Hallo Welt. Wie");
        seg.feed(&results("", false));
        assert_eq!(
            seg.preview(),
            "Hallo Welt.",
            "an empty interim drops the interim part"
        );
        seg.feed(&results("Wie geht", false));
        let u = seg.feed(UTTERANCE_END).unwrap();
        assert_eq!(
            u.text, "Hallo Welt.",
            "interim text never becomes part of an utterance"
        );
        assert_eq!(seg.preview(), "", "cleared with the flush");
    }

    #[test]
    fn discard_clears_the_preview() {
        let mut seg = Segmenter::default();
        seg.feed(&results("geheim", true));
        seg.feed(&results("noch", false));
        seg.discard();
        assert_eq!(seg.preview(), "");
    }

    #[test]
    fn preview_gate_sends_changes_only() {
        let mut gate = PreviewGate::default();
        assert_eq!(
            gate.update(String::new(), false, false),
            None,
            "nothing to show"
        );
        assert_eq!(
            gate.update("Hallo".into(), false, false),
            Some("Hallo".into())
        );
        assert_eq!(gate.update("Hallo".into(), false, false), None, "unchanged");
        assert_eq!(
            gate.update("Hallo Welt".into(), false, false),
            Some("Hallo Welt".into())
        );
        assert_eq!(
            gate.update(String::new(), false, true),
            None,
            "after an utterance ended the frontend keeps the preview until it is inserted"
        );
        assert_eq!(
            gate.update("Hallo Welt".into(), false, false),
            Some("Hallo Welt".into()),
            "the same words of the next utterance are shown again"
        );
    }

    #[test]
    fn preview_gate_takes_down_words_that_vanished_without_an_utterance() {
        let mut gate = PreviewGate::default();
        assert_eq!(gate.update("Ähm".into(), false, false), Some("Ähm".into()));
        assert_eq!(
            gate.update(String::new(), false, false),
            Some(String::new()),
            "Deepgram dropped the interim words in its (empty) final"
        );
        assert_eq!(gate.update(String::new(), false, false), None, "only once");
    }

    #[test]
    fn secure_input_takes_down_a_preview_kept_after_its_utterance() {
        let mut gate = PreviewGate::default();
        assert_eq!(
            gate.update("Hallo".into(), false, false),
            Some("Hallo".into())
        );
        assert_eq!(
            gate.update(String::new(), false, true),
            None,
            "kept until inserted"
        );
        assert_eq!(
            gate.update(String::new(), true, false),
            Some(String::new()),
            "a password field got focus while the utterance is cleaned up"
        );
        assert_eq!(gate.update(String::new(), true, false), None, "only once");
    }

    #[test]
    fn words_spoken_under_secure_input_stay_hidden_after_it_turns_off() {
        let mut gate = PreviewGate::default();
        assert_eq!(gate.update("mein Passwort".into(), true, false), None);
        assert_eq!(
            gate.update("mein Passwort ist Sommer".into(), false, false),
            None,
            "Enter left the password field before the utterance ended"
        );
        assert_eq!(
            gate.update("mein Passwort ist Sommer".into(), false, false),
            None,
            "a watchdog tick does not show it either"
        );
        assert_eq!(
            gate.update(String::new(), false, false),
            None,
            "the words vanished; nothing was shown, so nothing to take down"
        );
        assert_eq!(
            gate.update("Hallo".into(), false, false),
            Some("Hallo".into())
        );
    }

    #[test]
    fn preview_gate_hides_the_text_under_secure_input() {
        let mut gate = PreviewGate::default();
        assert_eq!(
            gate.update("Kennwort".into(), true, false),
            None,
            "never a text under Secure Input"
        );
        assert_eq!(
            gate.update(String::new(), false, true),
            None,
            "that utterance ended"
        );
        assert_eq!(
            gate.update("Hallo".into(), false, false),
            Some("Hallo".into())
        );
        assert_eq!(
            gate.update("Hallo du".into(), true, false),
            Some(String::new()),
            "one empty text takes the shown preview down"
        );
        assert_eq!(
            gate.update("Hallo du da".into(), true, false),
            None,
            "only once"
        );
        assert_eq!(
            gate.update("Hallo du da".into(), false, false),
            None,
            "words of an utterance spoken under Secure Input stay hidden after it"
        );
        assert_eq!(
            gate.update(String::new(), false, true),
            None,
            "the utterance ended"
        );
        assert_eq!(
            gate.update("Danke".into(), false, false),
            Some("Danke".into()),
            "the next utterance is shown again"
        );
    }

    #[test]
    fn utterance_end_without_text_emits_nothing() {
        let mut seg = Segmenter::default();
        assert_eq!(seg.feed(UTTERANCE_END), None);
        seg.feed(&results("", true));
        assert_eq!(seg.feed(UTTERANCE_END), None);
        assert_eq!(seg.emitted(), 0);
    }

    #[test]
    fn indexes_count_up_and_a_repeated_sentence_is_kept() {
        let mut seg = Segmenter::default();
        seg.feed(&results("Ja.", true));
        seg.feed(UTTERANCE_END);
        seg.feed(&results("Ja.", true));
        assert_eq!(
            seg.feed(UTTERANCE_END),
            Some(Utterance {
                index: 1,
                text: "Ja.".into(),
                detected_language: Some("de".into()),
                mixed_languages: false,
            }),
            "said twice on purpose"
        );
        assert_eq!(
            seg.feed(UTTERANCE_END),
            None,
            "nothing pending, nothing emitted twice"
        );
        assert_eq!(seg.emitted(), 2);
    }

    #[test]
    fn discard_drops_the_utterance_in_progress() {
        let mut seg = Segmenter::default();
        seg.feed(&results("geheim", true));
        seg.discard();
        assert_eq!(seg.flush(), None);
    }

    #[test]
    fn the_language_is_the_majority_over_all_finals_of_the_utterance() {
        let result = |text: &str, languages: serde_json::Value| {
            json!({ "type": "Results", "is_final": true,
                "channel": { "alternatives": [{ "transcript": text, "languages": languages }] } })
            .to_string()
        };
        let mut seg = Segmenter::default();
        seg.feed(&result("Wir verschieben das Deployment auf morgen.", json!(["de"])));
        seg.feed(&result("Please review it.", json!(["en"])));
        let u = seg.flush().unwrap();
        assert_eq!(u.detected_language.as_deref(), Some("de"), "not the last result's language");
        assert!(u.mixed_languages);

        // Counted by words, not by results or by who spoke first.
        seg.feed(&result("Okay, thanks.", json!(["en"])));
        seg.feed(&result("Dann verschieben wir das Deployment auf morgen.", json!(["de"])));
        assert_eq!(seg.flush().unwrap().detected_language.as_deref(), Some("de"));

        // A transcript without spaces counts by its word list.
        let words = |language: &str, n: usize| vec![json!({ "language": language }); n];
        let ja = json!({ "type": "Results", "is_final": true, "channel": { "alternatives": [{
            "transcript": "今日は会議があります", "languages": ["ja"], "words": words("ja", 6)
        }] } });
        seg.feed(&ja.to_string());
        seg.feed(&result("Okay, thank you.", json!(["en"])));
        assert_eq!(seg.flush().unwrap().detected_language.as_deref(), Some("ja"));

        // Nothing carries over, neither after a flush nor after Esc.
        seg.feed(&result("Hallo zusammen, wie geht es euch?", json!(["de"])));
        seg.discard();
        seg.feed(&result("Thanks.", json!(["en"])));
        let u = seg.flush().unwrap();
        assert_eq!(u.detected_language.as_deref(), Some("en"));
        assert!(!u.mixed_languages);
    }

    #[test]
    fn single_language_comes_from_the_channel() {
        let mut seg = Segmenter::default();
        let msg = json!({
            "type": "Results", "is_final": true,
            "channel": { "alternatives": [{ "transcript": "hello" }], "detected_language": "en" }
        });
        seg.feed(&msg.to_string());
        assert_eq!(
            seg.flush(),
            Some(Utterance {
                index: 0,
                text: "hello".into(),
                detected_language: Some("en".into()),
                mixed_languages: false,
            })
        );
    }

    #[test]
    fn other_and_malformed_messages_are_ignored() {
        let mut seg = Segmenter::default();
        assert_eq!(seg.feed(r#"{"type":"SpeechStarted"}"#), None);
        assert_eq!(seg.feed(r#"{"type":"Metadata"}"#), None);
        assert_eq!(seg.feed("not json"), None);
    }

    #[test]
    fn url_carries_the_live_parameters_and_encodes_keyterms() {
        let url = build_url(
            "multi",
            &["Grüezi Welt:2".to_string(), "a&b".to_string()],
            48000,
        )
        .unwrap();
        assert!(url.starts_with("wss://api.deepgram.com/v1/listen?"));
        for p in [
            "model=nova-3",
            "language=multi",
            "smart_format=true",
            "interim_results=true",
            "utterance_end_ms=1500",
            "vad_events=true",
            "endpointing=300",
            "encoding=linear16",
            "sample_rate=48000",
            "channels=1",
        ] {
            assert!(url.contains(p), "{p} missing in {url}");
        }
        assert!(url.contains("keyterm=Gr%C3%BCezi+Welt%3A2"), "{url}");
        assert!(url.contains("keyterm=a%26b"), "{url}");
        assert!(!url.contains("Token"), "the key never goes into the URL");
    }

    #[test]
    fn stereo_is_averaged_to_mono() {
        let mono = to_mono_i16(&[1.0f32, 0.0, -1.0, -1.0, 0.5, 0.5], 2, |s| s);
        assert_eq!(mono, vec![i16::MAX / 2, -i16::MAX, i16::MAX / 2]);
        assert_eq!(
            to_mono_i16(&[16384i16], 1, |s| s as f32 / 32768.0),
            vec![i16::MAX / 2]
        );
    }

    fn refusal(status: u16, header: Option<&str>, body: Option<&str>) -> WsError {
        let mut builder = tokio_tungstenite::tungstenite::http::Response::builder().status(status);
        if let Some(h) = header {
            builder = builder.header("dg-error", h);
        }
        WsError::Http(Box::new(builder.body(body.map(|b| b.as_bytes().to_vec())).unwrap()))
    }

    #[test]
    fn the_start_reply_is_serialized_for_the_frontend() {
        let started = Started { session_id: 7, keyterms_sent: 30 };
        assert_eq!(serde_json::to_value(&started).unwrap(), serde_json::json!({ "sessionId": 7, "keytermsSent": 30 }));
    }

    #[test]
    fn a_keyterm_limit_handshake_is_recognized_by_header_or_body() {
        // Live answer (2026-12-21): both the header and the body name it.
        let text = "Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.";
        let body = format!(r#"{{"err_code":"Bad Request","err_msg":"{text}"}}"#);
        assert!(is_keyterm_limit_refusal(&refusal(400, Some(text), Some(&body))));
        assert!(is_keyterm_limit_refusal(&refusal(400, Some(text), None)));
        assert!(is_keyterm_limit_refusal(&refusal(400, None, Some(&body))));
        assert!(!is_keyterm_limit_refusal(&refusal(400, None, None)));
        assert!(!is_keyterm_limit_refusal(&refusal(400, Some("Bad Request: invalid sample rate"), None)));
        assert!(!is_keyterm_limit_refusal(&refusal(401, Some(text), None)));
        assert!(!is_keyterm_limit_refusal(&WsError::ConnectionClosed));
    }

    #[test]
    fn a_refusal_without_body_names_the_header_and_a_keyterm_refusal_says_what_to_change() {
        let text = "Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.";
        let message = connect_error_message(&refusal(400, Some(text), None));
        assert!(message.starts_with(&format!("Deepgram refused the live connection (400): {text}")), "{message}");
        assert!(message.contains("Remove or shorten glossary terms"), "{message}");
        assert_eq!(
            connect_error_message(&refusal(400, Some("Bad Request: invalid sample rate"), None)),
            "Deepgram refused the live connection (400): Bad Request: invalid sample rate"
        );
        assert_eq!(
            connect_error_message(&refusal(400, Some("header"), Some("body"))),
            "Deepgram refused the live connection (400): body"
        );
    }

    #[test]
    fn unauthorized_handshake_becomes_the_sentinel() {
        let resp = tokio_tungstenite::tungstenite::http::Response::builder()
            .status(401)
            .body(None)
            .unwrap();
        assert_eq!(
            connect_error_message(&WsError::Http(Box::new(resp))),
            "deepgram_unauthorized"
        );
        assert_eq!(DEEPGRAM_UNAUTHORIZED, "deepgram_unauthorized");
        // The frontend compares against its own copy (no shared type across IPC).
        let frontend = include_str!("../../src/continuous.ts");
        assert!(frontend.contains(&format!(
            "const UNAUTHORIZED_SENTINEL = '{DEEPGRAM_UNAUTHORIZED}';"
        )));
    }

    /// The socket's TLS config is built with rustls' process default provider.
    /// Two compiled-in providers (ring + aws-lc-rs) would make that panic at the
    /// first connect — no other test would notice.
    #[test]
    fn rustls_has_exactly_one_crypto_provider() {
        let _ = rustls::ClientConfig::builder();
    }

    #[test]
    fn end_reasons_serialize_lowercase() {
        assert_eq!(
            serde_json::to_string(&EndReason::Cancelled).unwrap(),
            "\"cancelled\""
        );
    }

    #[test]
    fn event_payloads_use_the_frontend_field_names() {
        let s = Summary {
            session_id: 3,
            reason: EndReason::Stopped,
            error: None,
            audio_sec: 1.5,
            utterances: 2,
        };
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            json!({ "sessionId": 3, "reason": "stopped", "audioSec": 1.5, "utterances": 2 })
        );
        let u = UtterancePayload {
            session_id: 3,
            index: 0,
            text: "hi".into(),
            detected_language: None,
            mixed_languages: false,
        };
        assert_eq!(
            serde_json::to_value(&u).unwrap(),
            json!({ "sessionId": 3, "index": 0, "text": "hi" })
        );
        let u = UtterancePayload {
            session_id: 3,
            index: 1,
            text: "x".into(),
            detected_language: Some("de".into()),
            mixed_languages: true,
        };
        assert_eq!(serde_json::to_value(&u).unwrap()["detectedLanguage"], "de");
        assert_eq!(serde_json::to_value(&u).unwrap()["mixedLanguages"], true);
        let p = PreviewPayload {
            session_id: 3,
            index: 1,
            text: "Hallo".into(),
        };
        assert_eq!(
            serde_json::to_value(&p).unwrap(),
            json!({ "sessionId": 3, "index": 1, "text": "Hallo" })
        );
    }

    #[test]
    fn the_microphone_reservation_is_exclusive_and_released_on_drop() {
        assert!(
            reserve(true).is_err(),
            "refused while a single-shot recording runs"
        );
        assert!(!session_running(), "a refused reservation takes nothing");
        let r = reserve(false).unwrap();
        assert!(session_running());
        assert!(reserve(false).is_err(), "only one session");
        drop(r);
        assert!(!session_running(), "an early error return releases it");
        let mut kept = reserve(false).unwrap();
        kept.0 = false; // the session took it over
        drop(kept);
        assert!(session_running());
        SESSION_ACTIVE.store(false, Ordering::SeqCst);
    }

    #[test]
    fn ending_an_old_session_keeps_a_newer_ones_control() {
        let (cmd_tx, _rx) = mpsc::unbounded_channel();
        let mut slot = Some(Control { id: 2, cmd_tx });
        clear_if_current(&mut slot, 1);
        assert!(slot.is_some());
        clear_if_current(&mut slot, 2);
        assert!(slot.is_none());
    }

    // -- session loop, driven without a network --------------------------------

    use futures_channel::mpsc as fmpsc;
    use std::cell::RefCell;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    struct Harness {
        audio_tx: mpsc::UnboundedSender<Vec<i16>>,
        mic_err_tx: mpsc::UnboundedSender<String>,
        cmd_tx: mpsc::UnboundedSender<Command>,
        server_tx: fmpsc::UnboundedSender<Result<Message, WsError>>,
    }

    fn harness() -> (
        Harness,
        Channels,
        fmpsc::UnboundedReceiver<Result<Message, WsError>>,
    ) {
        let (audio_tx, audio_rx) = mpsc::unbounded_channel();
        let (mic_err_tx, mic_err_rx) = mpsc::unbounded_channel();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (server_tx, server_rx) = fmpsc::unbounded();
        (
            Harness {
                audio_tx,
                mic_err_tx,
                cmd_tx,
                server_tx,
            },
            Channels {
                audio_rx,
                mic_err_rx,
                cmd_rx,
            },
            server_rx,
        )
    }

    fn text(m: &Message) -> Option<&str> {
        match m {
            Message::Text(t) => Some(t.as_str()),
            _ => None,
        }
    }

    /// A socket whose writes never complete (stalled network).
    struct StuckSink;
    impl Sink<Message> for StuckSink {
        type Error = WsError;
        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            Poll::Pending
        }
        fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), WsError> {
            Ok(())
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            Poll::Pending
        }
        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), WsError>> {
            Poll::Pending
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stop_sends_the_rest_and_close_stream_and_emits_the_last_results() {
        let (h, ch, server_rx) = harness();
        let (sink_tx, mut sink_rx) = fmpsc::unbounded::<Message>();
        h.audio_tx.send(vec![0; 1600]).unwrap();
        h.server_tx
            .unbounded_send(Ok(Message::text(results("Hallo Welt.", true))))
            .unwrap();
        let (reply_tx, reply_rx) = oneshot::channel();
        h.cmd_tx.send(Command::Stop(reply_tx)).unwrap();
        let emitted = RefCell::new(Vec::new());
        let stopped = std::cell::Cell::new(false);
        let summary = run_session(
            1,
            sink_tx.sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || stopped.set(true),
            16000,
            |u| emitted.borrow_mut().push(u.text),
            |_, _, _| {},
        )
        .await;
        assert!(stopped.get(), "the microphone is muted");
        assert_eq!(summary.reason, EndReason::Stopped);
        assert_eq!(*emitted.borrow(), vec!["Hallo Welt.".to_string()]);
        assert_eq!(summary.utterances, 1);
        assert!(
            (summary.audio_sec - 0.1).abs() < 1e-9,
            "the 1600 samples count"
        );
        assert_eq!(reply_rx.await.unwrap().utterances, 1);
        let mut sent = Vec::new();
        while let Ok(m) = sink_rx.try_recv() {
            sent.push(m);
        }
        assert!(sent
            .iter()
            .any(|m| text(m) == Some(r#"{"type":"CloseStream"}"#)));
        drop(h.audio_tx);
    }

    #[tokio::test(start_paused = true)]
    async fn previews_follow_the_running_utterance_with_its_index() {
        let (h, ch, server_rx) = harness();
        for msg in [
            results("Hallo", false),
            results("Hallo Welt.", true),
            UTTERANCE_END.to_string(),
            results("Zwei", false),
        ] {
            h.server_tx.unbounded_send(Ok(Message::text(msg))).unwrap();
        }
        h.server_tx
            .unbounded_send(Ok(Message::Close(None)))
            .unwrap();
        let previews = RefCell::new(Vec::<(u32, String)>::new());
        let emitted = RefCell::new(Vec::<String>::new());
        run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |u| emitted.borrow_mut().push(u.text),
            |i, t, _| {
                // Watchdog ticks repeat the current state; keep the changes.
                let mut p = previews.borrow_mut();
                if p.last() != Some(&(i, t.clone())) && !(p.is_empty() && t.is_empty()) {
                    p.push((i, t));
                }
            },
        )
        .await;
        assert_eq!(
            *previews.borrow(),
            vec![
                (0, "Hallo".to_string()),
                (0, "Hallo Welt.".to_string()),
                (1, String::new()),
                (1, "Zwei".to_string()),
            ],
            "raw previews; the gate in continuous_start filters them"
        );
        assert_eq!(*emitted.borrow(), vec!["Hallo Welt.".to_string()]);
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn watchdog_ticks_offer_the_preview_again_while_deepgram_is_silent() {
        // Without audio the session ends after MIC_SILENT_AFTER; until then
        // every tick re-offers the preview, so the gate can react to Secure Input.
        let (h, ch, server_rx) = harness();
        h.server_tx
            .unbounded_send(Ok(Message::text(results("Hallo", false))))
            .unwrap();
        let offers = RefCell::new(0usize);
        run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |_| {},
            |i, t, ended| {
                if i == 0 && t == "Hallo" && !ended {
                    *offers.borrow_mut() += 1;
                }
            },
        )
        .await;
        assert!(
            *offers.borrow() >= 3,
            "the message and later ticks offer it, got {}",
            offers.borrow()
        );
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn cancel_drops_the_utterance_in_progress() {
        let (h, ch, server_rx) = harness();
        h.server_tx
            .unbounded_send(Ok(Message::text(results("geheim", true))))
            .unwrap();
        let (reply_tx, _reply_rx) = oneshot::channel();
        h.cmd_tx.send(Command::Cancel(reply_tx)).unwrap();
        let emitted = RefCell::new(Vec::<String>::new());
        let summary = run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |u| emitted.borrow_mut().push(u.text),
            |_, _, _| {},
        )
        .await;
        assert_eq!(summary.reason, EndReason::Cancelled);
        assert!(emitted.borrow().is_empty());
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_connection_keeps_what_was_recognized() {
        let (h, ch, server_rx) = harness();
        h.server_tx
            .unbounded_send(Ok(Message::text(results("noch da", true))))
            .unwrap();
        h.server_tx
            .unbounded_send(Ok(Message::Close(None)))
            .unwrap();
        let emitted = RefCell::new(Vec::<String>::new());
        let summary = run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |u| emitted.borrow_mut().push(u.text),
            |_, _, _| {},
        )
        .await;
        assert_eq!(summary.reason, EndReason::Error);
        assert!(summary.error.unwrap().contains("closed the connection"));
        assert_eq!(*emitted.borrow(), vec!["noch da".to_string()]);
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_microphone_ends_the_session() {
        let (h, ch, server_rx) = harness();
        let summary = run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |_| {},
            |_, _, _| {},
        )
        .await;
        assert_eq!(summary.reason, EndReason::Error);
        assert!(summary.error.unwrap().contains("stopped delivering audio"));
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn a_microphone_error_ends_the_session() {
        let (h, ch, server_rx) = harness();
        h.mic_err_tx.send("device lost".into()).unwrap();
        let summary = run_session(
            1,
            fmpsc::unbounded::<Message>()
                .0
                .sink_map_err(|_| WsError::ConnectionClosed),
            server_rx,
            ch,
            || {},
            16000,
            |_| {},
            |_, _, _| {},
        )
        .await;
        assert!(summary.error.unwrap().contains("device lost"));
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_send_ends_the_session_instead_of_hanging() {
        let (h, ch, server_rx) = harness();
        h.audio_tx.send(vec![0; 160]).unwrap();
        let summary = run_session(
            1,
            StuckSink,
            server_rx,
            ch,
            || {},
            16000,
            |_| {},
            |_, _, _| {},
        )
        .await;
        assert_eq!(summary.error.as_deref(), Some(STALLED));
        drop(h);
    }

    #[tokio::test(start_paused = true)]
    async fn stop_on_a_stalled_socket_replies_within_the_command_bound() {
        let (h, ch, server_rx) = harness();
        let (reply_tx, reply_rx) = oneshot::channel();
        h.cmd_tx.send(Command::Stop(reply_tx)).unwrap();
        let started = Instant::now();
        let summary = run_session(
            1,
            StuckSink,
            server_rx,
            ch,
            || {},
            16000,
            |_| {},
            |_, _, _| {},
        )
        .await;
        assert_eq!(summary.reason, EndReason::Stopped);
        assert!(
            started.elapsed() <= STOP_BUDGET + CANCEL_CLOSE_TIMEOUT,
            "{:?}",
            started.elapsed()
        );
        assert!(STOP_BUDGET + CANCEL_CLOSE_TIMEOUT + SEND_TIMEOUT <= COMMAND_TIMEOUT);
        assert!(reply_rx.await.is_ok());
        drop(h);
    }
}
