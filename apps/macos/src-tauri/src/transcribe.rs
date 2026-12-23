//! Native Deepgram REST transcription (M3).
//!
//! `@deepgram/sdk`'s `AbstractRestClient` constructor refuses to run in any
//! browser-like environment unless a `proxy` option is configured — it
//! throws unconditionally, before a custom `fetch` implementation even gets a
//! chance to run. Tauri's WebView is a real browser engine, so the SDK-based
//! `DeepgramProvider` in `@verba/core` cannot be used here. This module makes
//! the same REST call natively instead; `deepgramTauriProvider.ts` is the
//! concrete `TranscriptionBackend` (from `@verba/core`) that calls it.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::cancel::{run_cancellable, CancelRegistry, Cancelled};

/// Sentinel error string the frontend checks for to distinguish "bad API
/// key, clear it and re-prompt" from any other transcription failure.
///
/// Keep in sync with `UNAUTHORIZED_SENTINEL` in
/// `../../src/deepgramTauriProvider.ts` — there is no shared type across the
/// Rust/TypeScript IPC boundary to enforce this, so a drift here silently
/// breaks the invalid-key recovery path (the key is never cleared, and the
/// user sees a raw `Transcription failed: deepgram_unauthorized` instead).
const DEEPGRAM_UNAUTHORIZED: &str = "deepgram_unauthorized";

/// Prefix of the error when Deepgram could not be reached at all (VERBA-17
/// fallback to local whisper). Keep in sync with `OFFLINE_SENTINEL` in
/// `../../src/transcriptionSwitch.ts`.
const DEEPGRAM_OFFLINE: &str = "deepgram_offline";

/// Requests hang instead of failing without this: `reqwest::Client::new()`
/// has no default timeout, and a stalled connection would otherwise leave
/// the frontend's "Transcribing…" phase stuck forever with no error.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Bound for establishing the connection. A network that drops packets (Wi-Fi
/// without internet, captive portal) would otherwise use up the whole 30 s
/// before failing — and then as a timeout, not as "offline", so the local
/// fallback (VERBA-17) could never step in.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Error bodies that aren't JSON (e.g. an HTML page from a proxy/WAF in
/// front of Deepgram) are truncated to this many characters before being
/// embedded in an error message, so a large error page doesn't end up
/// verbatim in a user-facing notification.
const MAX_RAW_BODY_IN_ERROR: usize = 300;

#[derive(Serialize, Debug, PartialEq)]
pub struct TranscriptionResult {
    text: String,
    #[serde(rename = "detectedLanguage", skip_serializing_if = "Option::is_none")]
    detected_language: Option<String>,
    /// The recording mixes languages; the cleanup then gets no language hint (VERBA-79).
    #[serde(rename = "mixedLanguages", skip_serializing_if = "std::ops::Not::not")]
    mixed_languages: bool,
    /// Length of the sent recording in seconds, read from its WAV header — what
    /// Deepgram bills (VERBA-51 cost tracking). Set only for a successful
    /// (billed) response; `None` if the header is unusable.
    #[serde(rename = "audioDurationSec", skip_serializing_if = "Option::is_none")]
    audio_duration_sec: Option<f64>,
    /// How many keyterms the answered request carried (VERBA-84): fewer than
    /// the frontend passed after a keyterm fallback (VERBA-82). `None` until
    /// the request loop fills it in.
    #[serde(rename = "keytermsSent", skip_serializing_if = "Option::is_none")]
    keyterms_sent: Option<usize>,
}

/// Duration in seconds of a PCM WAV file: the `data` chunk size divided by the
/// `fmt ` chunk's byte rate. Walks the RIFF chunks, so extra chunks (e.g.
/// `LIST`) before `data` are fine. `None` for anything that is not a RIFF/WAVE
/// file with both chunks and a non-zero byte rate. A `data` size larger than
/// the bytes present (an unfinalized header) is capped to what is there.
pub(crate) fn wav_duration_sec(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let u32_at = |i: usize| -> Option<u32> {
        bytes.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let mut pos = 12;
    let mut byte_rate: Option<u32> = None;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32_at(pos + 4)? as usize;
        let body = pos + 8;
        if id == b"fmt " {
            byte_rate = u32_at(body + 8);
        } else if id == b"data" {
            let rate = byte_rate.filter(|r| *r > 0)?;
            let present = bytes.len().saturating_sub(body);
            return Some(size.min(present) as f64 / rate as f64);
        }
        // Chunks are padded to an even size.
        pos = body.checked_add(size)?.checked_add(size & 1)?;
    }
    None
}

/// Transcribes the WAV file at `audio_path` via Deepgram's Nova-3 pre-recorded
/// REST API. `keyterms` are glossary terms already prioritized and truncated by
/// the caller (plain terms: Nova-3's `keyterm` takes no weight suffix);
/// passed through as repeated `keyterm` query params. `fallback_keyterms` is
/// core's `fallbackKeyterms` of that list: if Deepgram rejects `keyterms` as
/// over its limit, the request is sent once more with it (VERBA-82; only if
/// it is shorter, `None` = no retry).
#[tauri::command]
pub async fn deepgram_transcribe(
    api_key: String,
    audio_path: String,
    keyterms: Vec<String>,
    fallback_keyterms: Option<Vec<String>>,
    language: String,
    request_id: Option<String>,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<TranscriptionResult, String> {
    let audio = std::fs::read(&audio_path)
        .map_err(|e| format!("Transcription failed: could not read recording: {e}"))?;
    let audio_duration_sec = wav_duration_sec(&audio);

    let pinned = should_pin(&language, &PIN_REFUSED);

    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .expect("failed to build the Deepgram HTTP client");

    // Run the request under cancellation so a frontend abort (the controller's
    // `withTranscribeTimeout` firing `cancel_request` with `request_id`) stops
    // the reqwest mid-flight instead of letting it run to the 30s `reqwest`
    // timeout and still bill Deepgram for a discarded result (TF-521). With no
    // request id it runs unmediated, exactly as before. The VERBA-78 and
    // VERBA-82 retries run inside, so a cancel stops them too.
    let work = async {
        let known = REJECTED_KEYTERMS.lock().ok().and_then(|g| known_rejection(g.as_ref(), &language));
        let mut plan = RetryPlan::new(keyterms, fallback_keyterms, pinned, known);
        if plan.known_to_fail {
            eprintln!(
                "[Verba] deepgram_transcribe: keyterms rejected before; sending the shorter list of {} at once",
                plan.keyterms.len()
            );
        }
        let mut audio = audio;
        let outcome = loop {
            // The audio is kept only while a retry is still possible.
            let body = if plan.can_retry() { audio.clone() } else { std::mem::take(&mut audio) };
            let params = build_query_params(&language, &plan.keyterms, plan.pinned);
            let attempt = request_once(&client, &api_key, &params, body, plan.pinned).await;
            match plan.next(attempt) {
                Next::Finish(result) => break result,
                Next::RetryUnpinned { message } => {
                    // Remembered until the app quits: later `multi` dictations go
                    // out unpinned at once instead of uploading the audio twice.
                    PIN_REFUSED.store(true, Ordering::Relaxed);
                    eprintln!(
                        "[Verba] deepgram_transcribe: Deepgram refused model version {MULTI_BATCH_VERSION} ({message}); retrying once without version"
                    );
                }
                Next::RetryWithFallback { message, rejected, sending, remember } => {
                    // Remembered at once (not after the retry), so a cancel or a
                    // failed retry does not make the next dictation upload twice.
                    if let Ok(mut guard) = REJECTED_KEYTERMS.lock() {
                        *guard = Some((language.clone(), remember));
                    }
                    eprintln!(
                        "[Verba] deepgram_transcribe: Deepgram rejected {rejected} keyterms as over its limit ({message}); retrying once with {sending}"
                    );
                }
            }
        };
        plan.complete(outcome, audio_duration_sec)
    };

    match run_cancellable(&registry, request_id.as_deref(), work).await {
        Ok(result) => result,
        Err(Cancelled) => Err("deepgram_transcribe cancelled".to_string()),
    }
}

/// Outcome of one `/listen` request (VERBA-78, VERBA-82).
#[derive(Debug, PartialEq)]
enum Attempt {
    /// Final: a transcript or an error for the frontend.
    Done(Result<TranscriptionResult, String>),
    /// Deepgram refused the pinned model version; retry without it.
    /// `message` is the status-coded error, without URL or keyterms.
    VersionRejected { message: String },
    /// Deepgram rejected the keyterm list as over its limit; retry with the
    /// fallback list if there is one. `message` as above.
    KeytermLimit { message: String },
}

/// What to do after an [`Attempt`] (pure, tested).
#[derive(Debug, PartialEq)]
enum Next {
    Finish(Result<TranscriptionResult, String>),
    RetryUnpinned { message: String },
    RetryWithFallback { message: String, rejected: usize, sending: usize, remember: RejectedKeyterms },
}

/// A keyterm list Deepgram rejected as over its limit (VERBA-82), remembered
/// until the app quits like [`PIN_REFUSED`]: a hash of its first `len` terms,
/// the part its fallback kept. That is the glossary; context hints (VERBA-68)
/// come after it and change with every dictation, so matching the whole list
/// would never hit. Only a hash, never the terms (they may come from the screen).
#[derive(Debug, Clone, Copy, PartialEq)]
struct RejectedKeyterms {
    len: usize,
    hash: u64,
}

impl RejectedKeyterms {
    /// `rejected` is never empty (an empty list cannot exceed the limit).
    fn of(rejected: &[String], fallback_len: usize) -> Self {
        let len = fallback_len.max(1).min(rejected.len());
        Self { len, hash: hash_terms(&rejected[..len]) }
    }

    /// Whether `keyterms` starts like the rejected list. A wrong match only
    /// sends the shorter list; it never fails a dictation.
    fn matches(&self, keyterms: &[String]) -> bool {
        keyterms.len() >= self.len && hash_terms(&keyterms[..self.len]) == self.hash
    }
}

fn hash_terms(terms: &[String]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    terms.hash(&mut hasher);
    hasher.finish()
}

/// See [`RejectedKeyterms`]; with the language it was rejected in, because
/// Deepgram counts keyterm tokens differently per language (VERBA-83).
static REJECTED_KEYTERMS: std::sync::Mutex<Option<(String, RejectedKeyterms)>> = std::sync::Mutex::new(None);

/// The remembered rejection, if it happened in `language`.
fn known_rejection(remembered: Option<&(String, RejectedKeyterms)>, language: &str) -> Option<RejectedKeyterms> {
    remembered.filter(|(rejected_in, _)| rejected_in == language).map(|(_, rejected)| *rejected)
}

/// The retries one transcription may still take: each at most once, so a
/// transcription makes at most three requests (VERBA-78 version pin, VERBA-82
/// keyterm fallback, in either order).
#[derive(Debug)]
struct RetryPlan {
    keyterms: Vec<String>,
    fallback: Option<Vec<String>>,
    pinned: bool,
    /// The list starts like one Deepgram rejected before: its fallback is sent
    /// at once, without a keyterm retry.
    known_to_fail: bool,
}

impl RetryPlan {
    /// A fallback is kept only if it is shorter than `keyterms`: sending the
    /// same list again could only be rejected again. If `keyterms` starts like
    /// a list rejected before (`known`), the fallback is sent instead, at once.
    fn new(keyterms: Vec<String>, fallback: Option<Vec<String>>, pinned: bool, known: Option<RejectedKeyterms>) -> Self {
        let fallback = fallback.filter(|f| f.len() < keyterms.len());
        if let (Some(rejected), Some(_)) = (known, &fallback) {
            if rejected.matches(&keyterms) {
                return Self { keyterms: fallback.unwrap_or_default(), fallback: None, pinned, known_to_fail: true };
            }
        }
        Self { keyterms, fallback, pinned, known_to_fail: false }
    }

    /// Adds to the kept response what only the loop knows: the duration (so the
    /// cost is counted once) and the number of keyterms that request carried
    /// (VERBA-84; call it after the last attempt).
    fn complete(
        &self,
        outcome: Result<TranscriptionResult, String>,
        audio_duration_sec: Option<f64>,
    ) -> Result<TranscriptionResult, String> {
        let keyterms_sent = Some(self.keyterms.len());
        outcome.map(|result| TranscriptionResult { audio_duration_sec, keyterms_sent, ..result })
    }

    fn can_retry(&self) -> bool {
        self.pinned || self.fallback.is_some()
    }

    fn next(&mut self, attempt: Attempt) -> Next {
        match attempt {
            Attempt::Done(result) => Next::Finish(result),
            Attempt::VersionRejected { message } if self.pinned => {
                self.pinned = false;
                Next::RetryUnpinned { message }
            }
            Attempt::VersionRejected { message } => Next::Finish(Err(message)),
            Attempt::KeytermLimit { message } => match self.fallback.take() {
                Some(fallback) => {
                    let remember = RejectedKeyterms::of(&self.keyterms, fallback.len());
                    let rejected = std::mem::replace(&mut self.keyterms, fallback).len();
                    Next::RetryWithFallback { message, rejected, sending: self.keyterms.len(), remember }
                }
                None => Next::Finish(Err(keyterm_limit_error(&message))),
            },
        }
    }
}

/// Sends one request. `pinned` says whether `params` carry the version pin,
/// so only then can a refusal become [`Attempt::VersionRejected`]. The body of
/// a 401/403 is read first: a refused model was seen as a 403, which must not
/// clear the API key ([`classify`]).
async fn request_once(
    client: &reqwest::Client,
    api_key: &str,
    params: &[(&'static str, String)],
    audio: Vec<u8>,
    pinned: bool,
) -> Attempt {
    let response = match client
        .post("https://api.deepgram.com/v1/listen")
        .query(params)
        .header("Authorization", format!("Token {api_key}"))
        .header("Content-Type", "audio/wav")
        .body(audio)
        .send()
        .await
    {
        Ok(response) => response,
        Err(e) => return Attempt::Done(Err(send_error_message(e))),
    };

    let status = response.status().as_u16();
    let unauthorized = status == 401 || status == 403;
    let raw_body = match response.text().await {
        Ok(body) => body,
        Err(_) if unauthorized => return Attempt::Done(Err(DEEPGRAM_UNAUTHORIZED.to_string())),
        Err(e) => {
            return Attempt::Done(Err(format!(
                "Transcription failed ({status}): could not read response body: {}",
                e.without_url()
            )))
        }
    };

    classify(status, &raw_body, pinned)
}

/// Turns one response into an [`Attempt`] (VERBA-78; pure, tested). A refusal
/// of the model ([`is_version_rejection`]) is checked before the 401/403 key
/// path: pinned, it asks for the retry; unpinned (the retry itself or a fixed
/// language), it is an ordinary error, never `deepgram_unauthorized`, so a
/// valid key is not cleared because the account lacks a model.
fn classify(status: u16, raw_body: &str, pinned: bool) -> Attempt {
    // First: the keyterm error is a 400 too, and must never count as a refused pin.
    if is_keyterm_limit(status, raw_body) {
        return Attempt::KeytermLimit { message: build_error_message(status, raw_body) };
    }
    if is_version_rejection(status, raw_body) {
        let message = build_error_message(status, raw_body);
        return if pinned { Attempt::VersionRejected { message } } else { Attempt::Done(Err(message)) };
    }
    if status == 401 || status == 403 {
        return Attempt::Done(Err(DEEPGRAM_UNAUTHORIZED.to_string()));
    }
    if !(200..300).contains(&status) {
        return Attempt::Done(Err(build_error_message(status, raw_body)));
    }
    Attempt::Done(
        serde_json::from_str::<serde_json::Value>(raw_body)
            .map(|body| parse_transcription(&body))
            .map_err(|e| format!("Transcription failed ({status}): could not parse response: {e}")),
    )
}

/// Whether Deepgram refused the pinned model version (VERBA-78): status
/// 400/403/404 and a body naming the model or version ("No such
/// model/version combination found", "Project does not have access to the
/// requested model"). 401, 429, 5xx never are. Mirrors core's
/// `isVersionRejection`.
fn is_version_rejection(status: u16, raw_body: &str) -> bool {
    let body = raw_body.to_lowercase();
    matches!(status, 400 | 403 | 404) && (body.contains("model") || body.contains("version"))
}

/// Text of Deepgram's error for a keyterm list over its 500-token limit
/// (VERBA-82), matched case-insensitively. Mirrors core's
/// `DEEPGRAM_KEYTERM_LIMIT_MARKER` (test-checked); `streaming.rs` uses it for
/// the refused handshake.
pub(crate) const KEYTERM_LIMIT_MARKER: &str = "keyterm limit exceeded";

/// The final error once Deepgram rejected the keyterms and no shorter list is
/// left (VERBA-82): Deepgram's text plus what the user can change.
pub(crate) fn keyterm_limit_error(message: &str) -> String {
    format!("{message} Remove or shorten glossary terms: long, random-looking terms and punctuation cost the most.")
}

/// Whether Deepgram rejected the keyterm list as over its limit (VERBA-82):
/// status 400 and [`KEYTERM_LIMIT_MARKER`] in the body ("Bad Request: Keyterm
/// limit exceeded. The maximum number of tokens across all keyterms is 500.").
pub(crate) fn is_keyterm_limit(status: u16, raw_body: &str) -> bool {
    status == 400 && raw_body.to_lowercase().contains(KEYTERM_LIMIT_MARKER)
}

/// The error for a request that got no HTTP response. Without the URL:
/// reqwest's error text names it, and its query holds the keyterms
/// (glossary and VERBA-68 context hints from the screen), which must not
/// reach a log line or notification.
fn send_error_message(e: reqwest::Error) -> String {
    let e = e.without_url();
    // Connect first: a connect timeout is both, and it means "no connection",
    // so nothing was sent and the frontend may fall back to local whisper
    // (VERBA-17) — offline, DNS failure, refused, unreachable.
    if e.is_connect() {
        format!("{DEEPGRAM_OFFLINE}: {e}")
    } else if e.is_timeout() {
        "Transcription failed: request timed out — check your network connection".to_string()
    } else {
        format!("Transcription failed: {e}")
    }
}

/// Model version pinned for `language=multi` (VERBA-74): the 55-language
/// model Deepgram serves since 2026-10-23 drops one language of a recording
/// that switches languages; this pinned 10-language model keeps both. Mirrors
/// core's `DEEPGRAM_MULTI_BATCH_VERSION` (test-checked).
const MULTI_BATCH_VERSION: &str = "2026-01-27.9107";

/// Set once Deepgram refused [`MULTI_BATCH_VERSION`] (VERBA-78); until the app
/// quits, `multi` requests are then sent without the pin.
static PIN_REFUSED: AtomicBool = AtomicBool::new(false);

/// Whether a request in `language` carries the version pin: only `multi`, and
/// only while Deepgram has not refused the pin in this process.
fn should_pin(language: &str, refused: &AtomicBool) -> bool {
    language == "multi" && !refused.load(Ordering::Relaxed)
}

/// Builds the Deepgram `/listen` query params. `language` is passed through
/// verbatim ("multi" for multilingual code-switching, or a specific code like
/// "de"). `detect_language` is intentionally NOT set — combining it with an
/// explicit `language` produced wrong-language transcripts. `multi` pins
/// [`MULTI_BATCH_VERSION`] when `pin_version` is set (`false` for the VERBA-78
/// retry).
fn build_query_params(language: &str, keyterms: &[String], pin_version: bool) -> Vec<(&'static str, String)> {
    let is_multi = language == "multi";
    let mut params: Vec<(&'static str, String)> = vec![
        ("model", "nova-3".to_string()),
        ("language", language.to_string()),
        ("smart_format", "true".to_string()),
    ];
    if is_multi && pin_version {
        params.push(("version", MULTI_BATCH_VERSION.to_string()));
    }
    for kt in keyterms {
        params.push(("keyterm", kt.clone()));
    }
    params
}

/// Builds a status-coded error message from a non-2xx response body. JSON
/// bodies contribute Deepgram's own `err_msg`/`reason` field; anything else
/// (HTML error pages, plain text, empty bodies) falls back to a truncated
/// raw snippet so the status code and *some* detail always reach the user,
/// rather than a generic "could not parse response".
fn build_error_message(status: u16, raw_body: &str) -> String {
    let detail = serde_json::from_str::<serde_json::Value>(raw_body)
        .ok()
        .and_then(|v| {
            v.get("err_msg")
                .or_else(|| v.get("reason"))
                .and_then(|d| d.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| truncate_for_display(raw_body));

    format!("Transcription failed ({status}): {detail}")
}

fn truncate_for_display(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "(empty response body)".to_string();
    }
    if trimmed.chars().count() <= MAX_RAW_BODY_IN_ERROR {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(MAX_RAW_BODY_IN_ERROR).collect();
    format!("{truncated}…")
}

/// Extracts the transcript and detected language from a successful Deepgram
/// response body. Logs when the `channels` array is absent — that shape
/// mismatch (schema drift, a truncated/unexpected 200 body) would otherwise
/// be indistinguishable from a genuinely silent recording, since both
/// collapse to an empty transcript here.
fn parse_transcription(body: &serde_json::Value) -> TranscriptionResult {
    let channel = body
        .get("results")
        .and_then(|r| r.get("channels"))
        .and_then(|c| c.get(0));

    if channel.is_none() {
        eprintln!("[Verba] deepgram_transcribe: unexpected response shape (no channels): {body}");
    }

    let text = channel
        .and_then(|c| c.get("alternatives"))
        .and_then(|a| a.get(0))
        .and_then(|a| a.get("transcript"))
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();

    let languages = channel.map(language_word_counts).unwrap_or_default();

    TranscriptionResult {
        text,
        detected_language: majority_language(&languages),
        mixed_languages: languages.len() > 1,
        audio_duration_sec: None,
        keyterms_sent: None,
    }
}

/// Words per language of one result channel; with [`majority_language`] it
/// mirrors core's `detectedLanguageOf`, and more than one entry means core's
/// `mixesLanguages` (VERBA-79). With `language=multi` Deepgram sends no
/// `detected_language` but `alternatives[0].languages` and `words[].language`,
/// either of which may be absent (VERBA-74).
///
/// The entries are in order of precedence on a tie: first the languages as
/// Deepgram lists them, then as spoken. Exactly one listed language gets the
/// whole transcript, whatever the word tags say. Without usable word tags the
/// first listed language (Deepgram sorts the list by word count), else
/// `detected_language`, gets it. Empty = no language known.
pub(crate) fn language_word_counts(channel: &serde_json::Value) -> Vec<(String, usize)> {
    let non_empty = |v: &serde_json::Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let alternative = &channel["alternatives"][0];
    // `words` first: a transcript without spaces (Japanese) would count as one word.
    let transcript_words = match alternative["words"].as_array() {
        Some(words) if !words.is_empty() => words.len(),
        _ => alternative["transcript"].as_str().map_or(0, |t| t.split_whitespace().count()),
    };

    let mut counts: Vec<(String, usize)> = Vec::new();
    for language in alternative["languages"].as_array().into_iter().flatten().filter_map(non_empty) {
        add_language_words(&mut counts, language, 0);
    }
    if counts.len() != 1 {
        let words = alternative["words"].as_array().into_iter().flatten();
        for language in words.filter_map(|w| w.get("language").and_then(non_empty)) {
            add_language_words(&mut counts, language, 1);
        }
    }
    if counts.is_empty() {
        counts.extend(non_empty(&channel["detected_language"]).map(|l| (l, 0)));
    }
    if counts.iter().all(|(_, n)| *n == 0) {
        if let Some(first) = counts.first_mut() {
            first.1 = transcript_words;
        }
    }
    counts
}

/// Adds `words` to the entry of `language`, appending it when it is new.
pub(crate) fn add_language_words(counts: &mut Vec<(String, usize)>, language: String, words: usize) {
    match counts.iter_mut().find(|(l, _)| *l == language) {
        Some((_, n)) => *n += words,
        None => counts.push((language, words)),
    }
}

/// The language with the most words; on a tie the earlier entry.
pub(crate) fn majority_language(counts: &[(String, usize)]) -> Option<String> {
    let most = counts.iter().map(|(_, n)| *n).max()?;
    counts.iter().find(|(_, n)| *n == most).map(|(l, _)| l.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_query_params_sets_language_and_omits_detect_language() {
        let p = build_query_params("de", &[], true);
        assert!(p.contains(&("language", "de".to_string())));
        assert!(p.contains(&("model", "nova-3".to_string())));
        assert!(p.iter().all(|(k, _)| *k != "detect_language"));
    }

    #[test]
    fn build_query_params_pins_the_model_version_only_for_multi() {
        let multi = build_query_params("multi", &[], true);
        assert!(multi.contains(&("version", MULTI_BATCH_VERSION.to_string())));
        let fixed = build_query_params("de", &[], true);
        assert!(fixed.iter().all(|(k, _)| *k != "version"));
    }

    #[test]
    fn the_retry_params_drop_only_the_version() {
        let keyterms = ["Verba".to_string()];
        let pinned = build_query_params("multi", &keyterms, true);
        let unpinned = build_query_params("multi", &keyterms, false);
        let expected: Vec<_> = pinned.iter().filter(|(k, _)| *k != "version").cloned().collect();
        assert_eq!(unpinned, expected);
        assert_eq!(pinned.len(), unpinned.len() + 1);
    }

    #[test]
    fn a_refused_model_version_is_a_version_rejection() {
        let no_such = r#"{"err_code":"Bad Request","err_msg":"Bad Request: No such model/version combination found."}"#;
        let no_access = r#"{"err_code":"INSUFFICIENT_PERMISSIONS","err_msg":"Project does not have access to the requested model."}"#;
        assert!(is_version_rejection(400, no_such));
        assert!(is_version_rejection(404, no_such));
        assert!(is_version_rejection(403, no_access));
        assert!(is_version_rejection(400, "unknown VERSION"));
    }

    #[test]
    fn other_errors_are_not_a_version_rejection() {
        let model = r#"{"err_msg":"model"}"#;
        assert!(!is_version_rejection(401, model));
        assert!(!is_version_rejection(429, model));
        assert!(!is_version_rejection(500, model));
        assert!(!is_version_rejection(200, model));
        assert!(!is_version_rejection(400, r#"{"err_msg":"corrupt or unsupported data"}"#));
        assert!(!is_version_rejection(403, r#"{"err_msg":"Invalid credentials."}"#));
        assert!(!is_version_rejection(400, ""));
    }

    #[test]
    fn classify_retries_only_a_pinned_model_refusal() {
        let no_access = r#"{"err_msg":"Project does not have access to the requested model."}"#;
        let no_such = r#"{"err_msg":"No such model/version combination found."}"#;
        assert!(matches!(classify(403, no_access, true), Attempt::VersionRejected { .. }));
        assert!(matches!(classify(400, no_such, true), Attempt::VersionRejected { .. }));
        // The retry (unpinned) is never retried again.
        assert!(matches!(classify(400, no_such, false), Attempt::Done(Err(_))));
    }

    #[test]
    fn classify_never_takes_a_model_refusal_for_a_bad_key() {
        let no_access = r#"{"err_msg":"Project does not have access to the requested model."}"#;
        for pinned in [true, false] {
            assert_ne!(classify(403, no_access, pinned), Attempt::Done(Err(DEEPGRAM_UNAUTHORIZED.to_string())));
        }
        assert_eq!(
            classify(403, no_access, false),
            Attempt::Done(Err("Transcription failed (403): Project does not have access to the requested model.".to_string()))
        );
    }

    #[test]
    fn classify_keeps_the_key_path_for_real_auth_errors() {
        let unauthorized = Attempt::Done(Err(DEEPGRAM_UNAUTHORIZED.to_string()));
        assert_eq!(classify(403, r#"{"err_msg":"Invalid credentials."}"#, true), unauthorized);
        assert_eq!(classify(401, r#"{"err_msg":"Invalid credentials."}"#, true), unauthorized);
        assert_eq!(classify(401, r#"{"err_msg":"model"}"#, true), unauthorized);
        assert!(matches!(classify(429, r#"{"err_msg":"model"}"#, true), Attempt::Done(Err(m)) if m.contains("429")));
    }

    #[test]
    fn classify_parses_a_success() {
        let body = r#"{"results":{"channels":[{"alternatives":[{"transcript":"hallo","languages":["de"]}]}]}}"#;
        let Attempt::Done(Ok(result)) = classify(200, body, true) else { panic!("expected a transcript") };
        assert_eq!(result.text, "hallo");
    }

    #[test]
    fn a_refused_pin_is_not_sent_again() {
        let refused = AtomicBool::new(false);
        assert!(should_pin("multi", &refused));
        assert!(!should_pin("de", &refused));
        refused.store(true, Ordering::Relaxed);
        assert!(!should_pin("multi", &refused));
    }

    /// Deepgram's live answer for a list over the limit (2026-12-21).
    const KEYTERM_LIMIT_BODY: &str = r#"{"err_code":"Bad Request","err_msg":"Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.","request_id":"r"}"#;

    fn terms(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("term{i}")).collect()
    }

    #[test]
    fn a_keyterm_limit_error_is_recognized() {
        assert!(is_keyterm_limit(400, KEYTERM_LIMIT_BODY));
        assert!(is_keyterm_limit(400, "KEYTERM LIMIT EXCEEDED"));
        assert!(!is_keyterm_limit(413, KEYTERM_LIMIT_BODY));
        assert!(!is_keyterm_limit(400, r#"{"err_msg":"corrupt or unsupported data"}"#));
        assert!(!is_keyterm_limit(400, ""));
    }

    #[test]
    fn classify_takes_a_keyterm_error_before_a_version_rejection() {
        // Even with "model"/"version" in the body, pinned or not.
        let body = format!("{KEYTERM_LIMIT_BODY} model version");
        for pinned in [true, false] {
            assert!(matches!(classify(400, &body, pinned), Attempt::KeytermLimit { .. }));
        }
        let Attempt::KeytermLimit { message } = classify(400, KEYTERM_LIMIT_BODY, true) else { panic!() };
        assert!(message.starts_with("Transcription failed (400): Bad Request: Keyterm limit exceeded"));
    }

    #[test]
    fn keyterm_limit_marker_matches_core() {
        let ts = include_str!("../../../../packages/core/src/deepgramProvider.ts");
        let expected = format!("export const DEEPGRAM_KEYTERM_LIMIT_MARKER = '{KEYTERM_LIMIT_MARKER}';");
        assert!(ts.contains(&expected), "core's DEEPGRAM_KEYTERM_LIMIT_MARKER drifted from KEYTERM_LIMIT_MARKER");
    }

    fn keyterm_limit() -> Attempt {
        Attempt::KeytermLimit { message: "limit".into() }
    }

    fn version_rejected() -> Attempt {
        Attempt::VersionRejected { message: "version".into() }
    }

    #[test]
    fn a_keyterm_limit_is_retried_once_with_the_fallback() {
        let mut plan = RetryPlan::new(terms(50), Some(terms(30)), false, None);
        assert!(plan.can_retry());
        assert_eq!(
            plan.next(keyterm_limit()),
            Next::RetryWithFallback {
                message: "limit".into(),
                rejected: 50,
                sending: 30,
                remember: RejectedKeyterms::of(&terms(50), 30)
            }
        );
        assert_eq!(plan.keyterms, terms(30));
        assert!(!plan.can_retry());
        // The fallback rejected too: reported, no third request.
        assert_eq!(plan.next(keyterm_limit()), Next::Finish(Err(keyterm_limit_error("limit"))));
    }

    #[test]
    fn the_result_counts_the_keyterms_of_the_answered_request() {
        let done = || Ok(parse_transcription(&json!({ "results": { "channels": [{}] } })));
        let sent = |plan: &RetryPlan| plan.complete(done(), Some(2.0)).unwrap().keyterms_sent;

        let mut plan = RetryPlan::new(terms(50), Some(terms(30)), false, None);
        assert_eq!(sent(&plan), Some(50));
        plan.next(keyterm_limit());
        assert_eq!(sent(&plan), Some(30), "after the fallback");

        let known = RejectedKeyterms::of(&terms(50), 30);
        let plan = RetryPlan::new(terms(50), Some(terms(30)), false, Some(known));
        assert_eq!(sent(&plan), Some(30), "fallback sent at once");
        assert_eq!(plan.complete(Err("boom".into()), None), Err("boom".into()));
    }

    #[test]
    fn no_retry_without_a_shorter_fallback() {
        for fallback in [None, Some(terms(50)), Some(terms(60))] {
            let mut plan = RetryPlan::new(terms(50), fallback, false, None);
            assert!(!plan.can_retry());
            assert_eq!(plan.next(keyterm_limit()), Next::Finish(Err(keyterm_limit_error("limit"))));
            assert_eq!(plan.keyterms, terms(50));
        }
        // No keyterms at all: an empty fallback is not shorter.
        assert!(!RetryPlan::new(vec![], Some(vec![]), false, None).can_retry());
    }

    #[test]
    fn keyterm_then_version_retry_makes_three_requests() {
        let mut plan = RetryPlan::new(terms(50), Some(terms(30)), true, None);
        assert!(matches!(plan.next(keyterm_limit()), Next::RetryWithFallback { .. }));
        assert!(plan.pinned, "the keyterm retry keeps the pin");
        assert!(plan.can_retry());
        assert_eq!(plan.next(version_rejected()), Next::RetryUnpinned { message: "version".into() });
        assert!(!plan.pinned);
        assert!(!plan.can_retry());
        assert_eq!(plan.keyterms, terms(30));
        // A third rejection of either kind ends it.
        assert_eq!(plan.next(keyterm_limit()), Next::Finish(Err(keyterm_limit_error("limit"))));
    }

    #[test]
    fn version_then_keyterm_retry_makes_three_requests() {
        let mut plan = RetryPlan::new(terms(50), Some(terms(30)), true, None);
        assert!(matches!(plan.next(version_rejected()), Next::RetryUnpinned { .. }));
        assert!(plan.can_retry());
        assert!(matches!(plan.next(keyterm_limit()), Next::RetryWithFallback { sending: 30, .. }));
        assert!(!plan.can_retry());
        assert_eq!(plan.next(version_rejected()), Next::Finish(Err("version".into())));
    }

    /// The loop in `deepgram_transcribe` hands the audio over (`mem::take`) once
    /// `can_retry()` is false, so `next` must never ask for a retry then: the
    /// retry would upload an empty body.
    #[test]
    fn no_retry_is_asked_for_once_can_retry_is_false() {
        for pinned in [true, false] {
            for fallback in [None, Some(terms(2)), Some(terms(5)), Some(terms(9))] {
                for sequence in 0..8u8 {
                    let mut plan = RetryPlan::new(terms(5), fallback.clone(), pinned, None);
                    let mut requests = 0;
                    for step in 0..3 {
                        let attempt = if sequence >> step & 1 == 1 { keyterm_limit() } else { version_rejected() };
                        let could_retry = plan.can_retry();
                        requests += 1;
                        match plan.next(attempt) {
                            Next::Finish(_) => break,
                            _ => assert!(could_retry, "retry asked for without audio kept: {pinned} {fallback:?} {sequence}"),
                        }
                    }
                    assert!(requests <= 3);
                }
            }
        }
    }

    #[test]
    fn a_list_starting_like_a_rejected_one_sends_its_fallback_at_once() {
        // Rejected: 50 terms (glossary of 30 + hints), fallback kept the first 30.
        let remember = RejectedKeyterms::of(&terms(50), 30);
        // Same glossary, other context hints after it.
        let mut next: Vec<String> = terms(30);
        next.extend((0..15).map(|i| format!("hint{i}")));
        let plan = RetryPlan::new(next.clone(), Some(terms(28)), true, Some(remember));
        assert!(plan.known_to_fail);
        assert_eq!(plan.keyterms, terms(28));
        assert!(plan.fallback.is_none(), "no second keyterm retry");
        assert!(plan.pinned, "the version retry stays possible");
        // Another glossary: the full list again, with its retry.
        let mut other = vec!["Verba".to_string()];
        other.extend(terms(40));
        let plan = RetryPlan::new(other.clone(), Some(terms(20)), false, Some(remember));
        assert!(!plan.known_to_fail);
        assert_eq!(plan.keyterms, other);
        // No shorter fallback: nothing to send instead, the list goes out as is.
        let plan = RetryPlan::new(next.clone(), None, false, Some(remember));
        assert!(!plan.known_to_fail);
        assert_eq!(plan.keyterms, next);
    }

    #[test]
    fn a_rejection_counts_only_for_its_language() {
        // VERBA-83: a list too long for `multi` may fit with `de`.
        let remembered = ("multi".to_string(), RejectedKeyterms::of(&terms(50), 30));
        assert_eq!(known_rejection(Some(&remembered), "multi"), Some(remembered.1));
        assert_eq!(known_rejection(Some(&remembered), "de"), None);
        assert_eq!(known_rejection(None, "multi"), None);
    }

    #[test]
    fn the_remembered_prefix_is_what_the_fallback_kept() {
        let remember = RejectedKeyterms::of(&terms(50), 30);
        assert_eq!(remember.len, 30);
        assert!(remember.matches(&terms(30)));
        assert!(remember.matches(&terms(60)));
        assert!(!remember.matches(&terms(29)));
        let mut changed = terms(50);
        changed[3] = "changed".into();
        assert!(!remember.matches(&changed));
        // An empty fallback (a single term halved) still remembers that term.
        let single = RejectedKeyterms::of(&terms(1), 0);
        assert_eq!(single.len, 1);
        assert!(!single.matches(&[]));
    }

    #[test]
    fn a_finished_attempt_is_passed_through() {
        let mut plan = RetryPlan::new(terms(5), Some(terms(2)), true, None);
        assert_eq!(plan.next(Attempt::Done(Err("boom".into()))), Next::Finish(Err("boom".into())));
    }

    #[test]
    fn multi_batch_version_matches_core() {
        let ts = include_str!("../../../../packages/core/src/deepgramProvider.ts");
        let expected = format!("export const DEEPGRAM_MULTI_BATCH_VERSION = '{MULTI_BATCH_VERSION}';");
        assert!(ts.contains(&expected), "core's DEEPGRAM_MULTI_BATCH_VERSION drifted from MULTI_BATCH_VERSION");
    }

    #[test]
    fn build_query_params_appends_keyterms() {
        let p = build_query_params("multi", &["Verba:2".to_string()], true);
        assert!(p.contains(&("keyterm", "Verba:2".to_string())));
    }

    #[test]
    fn unauthorized_sentinel_matches_the_frontend_constant() {
        // Guards the cross-language IPC contract with UNAUTHORIZED_SENTINEL
        // in deepgramTauriProvider.ts — this test only catches drift on the
        // Rust side, so keep both in sync by hand when changing either.
        assert_eq!(DEEPGRAM_UNAUTHORIZED, "deepgram_unauthorized");
    }

    #[test]
    fn parse_transcription_extracts_text_and_language() {
        let body = json!({
            "results": {
                "channels": [{
                    "alternatives": [{ "transcript": "hello world" }],
                    "detected_language": "en"
                }]
            }
        });

        let result = parse_transcription(&body);
        assert_eq!(
            result,
            TranscriptionResult {
                text: "hello world".to_string(),
                detected_language: Some("en".to_string()),
                mixed_languages: false,
                audio_duration_sec: None,
                keyterms_sent: None,
            }
        );
    }

    /// A canonical 44-byte-header PCM WAV with `data_len` bytes of samples.
    fn wav(byte_rate: u32, data_len: u32, extra_chunk: Option<&[u8]>) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(b"RIFF");
        v.extend_from_slice(&0u32.to_le_bytes());
        v.extend_from_slice(b"WAVE");
        v.extend_from_slice(b"fmt ");
        v.extend_from_slice(&16u32.to_le_bytes());
        v.extend_from_slice(&1u16.to_le_bytes()); // PCM
        v.extend_from_slice(&1u16.to_le_bytes()); // mono
        v.extend_from_slice(&(byte_rate / 2).to_le_bytes()); // sample rate
        v.extend_from_slice(&byte_rate.to_le_bytes());
        v.extend_from_slice(&2u16.to_le_bytes());
        v.extend_from_slice(&16u16.to_le_bytes());
        if let Some(chunk) = extra_chunk {
            v.extend_from_slice(b"LIST");
            v.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
            v.extend_from_slice(chunk);
            if chunk.len() % 2 == 1 {
                v.push(0);
            }
        }
        v.extend_from_slice(b"data");
        v.extend_from_slice(&data_len.to_le_bytes());
        v.extend(std::iter::repeat(0u8).take(data_len as usize));
        v
    }

    #[test]
    fn wav_duration_is_data_size_over_byte_rate() {
        assert_eq!(wav_duration_sec(&wav(32_000, 48_000, None)), Some(1.5));
    }

    #[test]
    fn wav_duration_skips_extra_chunks_including_odd_padding() {
        assert_eq!(wav_duration_sec(&wav(32_000, 32_000, Some(b"abc"))), Some(1.0));
    }

    #[test]
    fn wav_duration_caps_an_oversized_data_header_to_the_bytes_present() {
        let mut bytes = wav(32_000, 16_000, None);
        let at = bytes.len() - 16_000 - 4;
        bytes[at..at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(wav_duration_sec(&bytes), Some(0.5));
    }

    #[test]
    fn wav_duration_rejects_non_wav_and_zero_byte_rate() {
        assert_eq!(wav_duration_sec(b"not a wav file at all"), None);
        assert_eq!(wav_duration_sec(&wav(0, 100, None)), None);
        assert_eq!(wav_duration_sec(&[]), None);
    }

    #[test]
    fn the_duration_is_serialized_for_the_frontend() {
        let r = TranscriptionResult { text: "x".into(), detected_language: None, mixed_languages: false, audio_duration_sec: Some(2.0), keyterms_sent: Some(30) };
        assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "text": "x", "audioDurationSec": 2.0, "keytermsSent": 30 }));
    }

    #[test]
    fn language_word_counts_mirror_core_detected_language_of() {
        let detected_language_of = |channel: &serde_json::Value| majority_language(&language_word_counts(channel));
        // Same cases as core's `detectedLanguageOf` suite plus the ties of `majorityLanguage`; keep in step by hand.
        let single = json!({ "alternatives": [{ "languages": ["de"] }], "detected_language": "fr" });
        assert_eq!(detected_language_of(&single), Some("de".to_string()));

        let mixed = json!({ "alternatives": [{
            "languages": ["en", "de"], "words": [{ "language": "en" }, { "language": "de" }, { "language": "de" }]
        }] });
        assert_eq!(detected_language_of(&mixed), Some("de".to_string()));

        let mixed_no_words = json!({ "alternatives": [{ "languages": ["en", "de"] }], "detected_language": "fr" });
        assert_eq!(detected_language_of(&mixed_no_words), Some("en".to_string()));

        let tie = json!({ "alternatives": [{
            "languages": ["de", "en"], "words": [{ "language": "en" }, { "language": "de" }]
        }] });
        assert_eq!(detected_language_of(&tie), Some("de".to_string()));

        let tie_no_list = json!({ "alternatives": [{ "words": [{ "language": "en" }, { "language": "de" }] }] });
        assert_eq!(detected_language_of(&tie_no_list), Some("en".to_string()));

        let words_single = json!({ "alternatives": [{ "words": [
            { "language": "en" }, { "language": "en" }, { "word": "x" }
        ] }] });
        assert_eq!(detected_language_of(&words_single), Some("en".to_string()));

        let words_mixed = json!({ "alternatives": [{ "words": [
            { "language": "de" }, { "language": "en" }, { "language": "en" }
        ] }] });
        assert_eq!(detected_language_of(&words_mixed), Some("en".to_string()));

        let legacy = json!({ "alternatives": [{ "languages": [] }], "detected_language": "de" });
        assert_eq!(detected_language_of(&legacy), Some("de".to_string()));

        let none = json!({ "alternatives": [{ "languages": [""], "words": [] }], "detected_language": "" });
        assert_eq!(detected_language_of(&none), None);

        let languages_win = json!({ "alternatives": [{
            "languages": ["de"], "words": [{ "language": "en" }, { "language": "de" }]
        }] });
        assert_eq!(detected_language_of(&languages_win), Some("de".to_string()));
        assert_eq!(language_word_counts(&languages_win).len(), 1, "stray word tags do not make it mixed");

        let listed_twice = json!({ "alternatives": [{
            "languages": ["de", "de"], "words": [{ "language": "en" }, { "language": "en" }]
        }] });
        assert_eq!(language_word_counts(&listed_twice), vec![("de".to_string(), 2)]);

        let malformed = json!({ "alternatives": [{ "languages": "en", "words": "x" }] });
        assert_eq!(detected_language_of(&malformed), None);
        assert_eq!(detected_language_of(&json!(null)), None);
    }

    #[test]
    fn parse_transcription_reads_the_multi_language_list() {
        let body = json!({
            "results": { "channels": [{ "alternatives": [{ "transcript": "hallo", "languages": ["de"] }] }] }
        });
        assert_eq!(parse_transcription(&body).detected_language, Some("de".to_string()));
        assert!(!parse_transcription(&body).mixed_languages);
    }

    #[test]
    fn parse_transcription_flags_a_mixed_recording() {
        let body = json!({ "results": { "channels": [{ "alternatives": [{
            "transcript": "ship it danach Doku bitte",
            "languages": ["en", "de"],
            "words": [{ "language": "en" }, { "language": "de" }, { "language": "de" }]
        }] }] } });
        let result = serde_json::to_value(parse_transcription(&body)).unwrap();
        assert_eq!(result["detectedLanguage"], "de");
        assert_eq!(result["mixedLanguages"], true);
    }

    #[test]
    fn parse_transcription_defaults_language_to_none_when_absent() {
        let body = json!({
            "results": {
                "channels": [{ "alternatives": [{ "transcript": "hi" }] }]
            }
        });

        let result = parse_transcription(&body);
        assert_eq!(result.detected_language, None);
    }

    #[test]
    fn parse_transcription_returns_empty_text_when_channels_missing() {
        // Schema drift and genuine silence both land here; the eprintln! in
        // parse_transcription is what makes the two distinguishable in logs.
        let body = json!({ "results": {} });

        let result = parse_transcription(&body);
        assert_eq!(result.text, "");
        assert_eq!(result.detected_language, None);
    }

    #[test]
    fn parse_transcription_returns_empty_text_when_alternatives_missing() {
        let body = json!({
            "results": { "channels": [{}] }
        });

        let result = parse_transcription(&body);
        assert_eq!(result.text, "");
    }

    #[test]
    fn build_error_message_prefers_err_msg() {
        let body = json!({ "err_msg": "invalid audio format" }).to_string();
        assert_eq!(
            build_error_message(400, &body),
            "Transcription failed (400): invalid audio format"
        );
    }

    #[test]
    fn build_error_message_falls_back_to_reason() {
        let body = json!({ "reason": "quota exceeded" }).to_string();
        assert_eq!(
            build_error_message(429, &body),
            "Transcription failed (429): quota exceeded"
        );
    }

    #[test]
    fn build_error_message_falls_back_to_raw_body_for_non_json() {
        let body = "<html>Bad Gateway</html>";
        assert_eq!(
            build_error_message(502, body),
            "Transcription failed (502): <html>Bad Gateway</html>"
        );
    }

    #[test]
    fn build_error_message_truncates_long_non_json_bodies() {
        let body = "x".repeat(500);
        let message = build_error_message(500, &body);
        assert!(message.starts_with("Transcription failed (500): "));
        assert!(message.ends_with('…'));
        assert!(message.len() < body.len());
    }

    #[test]
    fn build_error_message_handles_empty_body() {
        assert_eq!(
            build_error_message(503, ""),
            "Transcription failed (503): (empty response body)"
        );
    }

    async fn send_error_for(url: &str) -> String {
        let err = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_millis(300))
            .build()
            .unwrap()
            .post(url)
            .send()
            .await
            .expect_err("no server there");
        send_error_message(err)
    }

    #[tokio::test]
    async fn a_refused_connection_is_offline() {
        // Port 1 on loopback: nothing listens, the connect is refused locally.
        let msg = send_error_for("http://127.0.0.1:1/v1/listen").await;
        assert!(msg.starts_with(DEEPGRAM_OFFLINE), "{msg}");
    }

    #[tokio::test]
    async fn a_send_error_never_names_the_keyterms() {
        let msg = send_error_for("http://127.0.0.1:1/v1/listen?keyterm=customerLedgerId").await;
        assert!(msg.starts_with(DEEPGRAM_OFFLINE), "{msg}");
        assert!(!msg.contains("customerLedgerId") && !msg.contains("keyterm"), "{msg}");
    }

    #[tokio::test]
    async fn an_unresolvable_host_is_offline() {
        // `.invalid` never resolves (RFC 2606) — what DNS does with Wi-Fi off.
        let msg = send_error_for("https://api.deepgram.invalid/v1/listen").await;
        assert!(msg.starts_with(DEEPGRAM_OFFLINE), "{msg}");
    }

    #[tokio::test]
    async fn a_connect_timeout_is_offline_not_a_request_timeout() {
        // TEST-NET-1 (RFC 5737) is never routed: the connect hangs until the
        // connect timeout, like a network that drops packets. Must count as
        // offline, not as "request timed out".
        let msg = send_error_for("http://192.0.2.1/v1/listen").await;
        assert!(msg.starts_with(DEEPGRAM_OFFLINE), "{msg}");
    }

    #[test]
    fn the_offline_sentinel_matches_the_frontend() {
        let ts = include_str!("../../src/transcriptionSwitch.ts");
        assert!(ts.contains(&format!("'{DEEPGRAM_OFFLINE}'")));
    }
}
