//! Native Anthropic HTTPS forwarding.
//!
//! Claude cleanup runs through the Anthropic SDK, whose transport is the
//! WebView's `fetch`. Empirically, in a production build (where the WebView
//! loads from a `tauri://` origin) a `fetch` to `api.anthropic.com` never
//! completes and freezes the "Verarbeite mit Claude …" phase; the same call
//! works under `macos-dev` (origin `http://localhost:1420`). The exact cause
//! isn't confirmed — most likely the cross-origin preflight from a non-`http`
//! origin — but the fix is to leave the WebView transport entirely. Deepgram
//! transcription already uses a native `reqwest` path (`transcribe.rs`), though
//! for a different reason (the Deepgram SDK refuses to construct in a
//! browser-like environment at all); this module gives Claude an equivalent
//! native path. The Anthropic SDK is pointed here via a custom `fetch` in
//! `adapters/anthropicTauriFetch.ts`.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::cancel::{run_cancellable, CancelRegistry, Cancelled};

/// Requests hang instead of failing without this: `reqwest` has no default
/// timeout, and a stalled connection would otherwise leave the frontend's
/// "Verarbeite mit Claude …" phase stuck forever (same rationale as
/// `transcribe.rs`). The frontend's `withCleanupTimeout` is the outer bound;
/// this is the transport-level one.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// This command forwards caller-supplied headers verbatim — including the
/// Anthropic API key — so it must never reach any other host. Refuse anything
/// that isn't the Anthropic API (SSRF guard).
const ALLOWED_URL_PREFIX: &str = "https://api.anthropic.com/";

/// True only for URLs under the Anthropic API. The trailing slash in
/// `ALLOWED_URL_PREFIX` is load-bearing: it rejects look-alikes such as
/// `https://api.anthropic.com.evil.com/…` and `https://api.anthropic.com@evil.com/…`
/// (in both, the character after `api.anthropic.com` is not `/`).
fn is_allowed_anthropic_url(url: &str) -> bool {
    url.starts_with(ALLOWED_URL_PREFIX)
}

#[derive(Deserialize)]
pub struct HttpRequest {
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
    /// Cancellation id minted by the JS adapter (`anthropicTauriFetch.ts`).
    /// `anthropic_fetch` registers a `CancellationToken` under it so a mid-flight
    /// `cancel_request` can stop the reqwest. Absent/`None` for callers that
    /// don't opt into cancellation (e.g. the existing serde-wire tests).
    #[serde(default, rename = "requestId")]
    request_id: Option<String>,
}

#[derive(Serialize)]
pub struct HttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
}

/// One message of [`anthropic_fetch_stream`] to the WebView, in order:
/// one `head`, any number of `chunk`s, then `end`. A failure after `head`
/// rejects the command instead of sending `end`.
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum FetchStreamEvent {
    Head {
        status: u16,
        headers: HashMap<String, String>,
    },
    Chunk {
        text: String,
    },
    End,
}

/// Checks the URL and method and builds the request. Shared by both
/// commands so the SSRF allowlist, the no-redirect policy and the 30s
/// timeout cannot drift apart.
fn build_request(request: HttpRequest) -> Result<(reqwest::RequestBuilder, Option<String>), String> {
    if !is_allowed_anthropic_url(&request.url) {
        return Err(format!(
            "anthropic_fetch refused a non-Anthropic URL: {}",
            request.url
        ));
    }

    let method = reqwest::Method::from_bytes(request.method.as_bytes())
        .map_err(|e| format!("invalid HTTP method '{}': {e}", request.method))?;

    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        // Never follow redirects: `reqwest` does not strip custom headers on a
        // cross-host redirect, so a 3xx away from api.anthropic.com would carry
        // the `x-api-key` to another host — defeating the allowlist above. The
        // Anthropic API doesn't redirect, so this only closes an exfil vector.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("failed to build the Anthropic HTTP client: {e}"))?;

    let mut req = client.request(method, &request.url);
    for (name, value) in &request.headers {
        req = req.header(name, value);
    }
    if let Some(body) = request.body {
        req = req.body(body);
    }
    Ok((req, request.request_id))
}

fn response_headers(response: &reqwest::Response) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    for (name, value) in response.headers() {
        if let Ok(v) = value.to_str() {
            headers.insert(name.as_str().to_string(), v.to_string());
        }
    }
    headers
}

/// Performs an Anthropic HTTPS request natively via `reqwest` and returns the
/// status, headers, and body for the JS side to rebuild into a `Response`.
#[tauri::command]
pub async fn anthropic_fetch(
    request: HttpRequest,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<HttpResponse, String> {
    let (req, request_id) = build_request(request)?;

    // Run the whole request — send *and* body read — under cancellation, so a
    // frontend abort (which fires `cancel_request` with this id) stops it
    // mid-flight instead of letting it run to the 30s `reqwest` timeout and
    // still bill Anthropic for a result already discarded (TF-521). With no
    // request id the request runs unmediated, exactly as before.
    let work = async {
        let response = req
            .send()
            .await
            .map_err(|e| format!("Anthropic request failed: {e}"))?;

        let status = response.status().as_u16();
        let headers = response_headers(&response);

        let body = response
            .text()
            .await
            .map_err(|e| format!("failed to read the Anthropic response body: {e}"))?;

        Ok::<HttpResponse, String>(HttpResponse {
            status,
            headers,
            body,
        })
    };

    match run_cancellable(&registry, request_id.as_deref(), work).await {
        Ok(result) => result,
        Err(Cancelled) => Err("anthropic_fetch cancelled".to_string()),
    }
}

/// Streaming variant of [`anthropic_fetch`] (VERBA-66): the status and
/// headers go to the WebView as soon as they arrive, then the body piece by
/// piece over `on_event`, so a streamed Claude cleanup (SSE) can show its
/// progress in the HUD instead of arriving all at once at the end. Same
/// allowlist, redirect policy, 30s bound and cancellation as `anthropic_fetch`.
/// A failure before `head` rejects the command (the JS `fetch` then rejects,
/// which the SDK reports as a connection error); after `head` it also
/// rejects, and the JS side errors the body stream.
#[tauri::command]
pub async fn anthropic_fetch_stream(
    request: HttpRequest,
    on_event: Channel<FetchStreamEvent>,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<(), String> {
    let (req, request_id) = build_request(request)?;
    let send = |event: FetchStreamEvent| {
        on_event
            .send(event)
            .map_err(|e| format!("failed to pass the Anthropic response to the WebView: {e}"))
    };

    let work = async {
        let mut response = req
            .send()
            .await
            .map_err(|e| format!("Anthropic request failed: {e}"))?;

        send(FetchStreamEvent::Head {
            status: response.status().as_u16(),
            headers: response_headers(&response),
        })?;

        let mut decoder = Utf8Chunker::default();
        while let Some(bytes) = response
            .chunk()
            .await
            .map_err(|e| format!("failed to read the Anthropic response body: {e}"))?
        {
            let text = decoder.push(&bytes);
            if !text.is_empty() {
                send(FetchStreamEvent::Chunk { text })?;
            }
        }
        let tail = decoder.finish();
        if !tail.is_empty() {
            send(FetchStreamEvent::Chunk { text: tail })?;
        }
        send(FetchStreamEvent::End)
    };

    match run_cancellable(&registry, request_id.as_deref(), work).await {
        Ok(result) => result,
        Err(Cancelled) => Err("anthropic_fetch cancelled".to_string()),
    }
}

/// Turns network chunks into text without splitting a UTF-8 character: a
/// sequence cut at a chunk border waits for the next chunk. Invalid bytes
/// become U+FFFD (the Anthropic API sends UTF-8; this only keeps a broken
/// byte from stopping the stream).
#[derive(Default)]
struct Utf8Chunker {
    pending: Vec<u8>,
}

impl Utf8Chunker {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    return out;
                }
                // An incomplete sequence at the end: keep it for the next chunk.
                Err(e) if e.error_len().is_none() => {
                    let rest = self.pending.split_off(e.valid_up_to());
                    out.push_str(&String::from_utf8_lossy(&self.pending));
                    self.pending = rest;
                    return out;
                }
                // Only the invalid bytes become U+FFFD; what follows (also a
                // character still incomplete at the end) is decoded normally.
                Err(e) => {
                    let bad_end = e.valid_up_to() + e.error_len().unwrap_or(1);
                    eprintln!("[Verba] Anthropic stream: invalid UTF-8 replaced with U+FFFD");
                    let rest = self.pending.split_off(bad_end);
                    out.push_str(&String::from_utf8_lossy(&self.pending));
                    self.pending = rest;
                }
            }
        }
    }

    /// What is left at the end of the body (only an incomplete sequence).
    fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_anthropic_url, FetchStreamEvent, Utf8Chunker};
    use std::collections::HashMap;

    #[test]
    fn chunker_passes_ascii_through() {
        let mut c = Utf8Chunker::default();
        assert_eq!(c.push(b"data: {}\n"), "data: {}\n");
        assert_eq!(c.finish(), "");
    }

    #[test]
    fn chunker_keeps_a_character_split_across_chunks() {
        let bytes = "Grüße".as_bytes();
        // "Gr" + first byte of "ü" | rest
        let mut c = Utf8Chunker::default();
        assert_eq!(c.push(&bytes[..3]), "Gr");
        assert_eq!(c.push(&bytes[3..]), "üße");
        assert_eq!(c.finish(), "");
    }

    #[test]
    fn chunker_replaces_invalid_bytes_instead_of_stalling() {
        let mut c = Utf8Chunker::default();
        assert_eq!(c.push(&[b'a', 0xff, b'b']), "a\u{fffd}b");
        assert_eq!(c.push(b"c"), "c");
    }

    #[test]
    fn chunker_keeps_a_split_character_after_an_invalid_byte() {
        let mut c = Utf8Chunker::default();
        // invalid byte, then the first byte of "ü"; the rest comes next
        assert_eq!(c.push(&[b'a', 0xff, 0xc3]), "a\u{fffd}");
        assert_eq!(c.push(&[0xbc, b'!']), "ü!");
    }

    #[test]
    fn chunker_flushes_an_incomplete_tail_at_the_end() {
        let mut c = Utf8Chunker::default();
        assert_eq!(c.push(&[b'x', 0xc3]), "x");
        assert_eq!(c.finish(), "\u{fffd}");
    }

    #[test]
    fn stream_events_serialize_as_the_js_adapter_expects() {
        let head = FetchStreamEvent::Head { status: 200, headers: HashMap::new() };
        assert_eq!(
            serde_json::to_value(head).unwrap(),
            serde_json::json!({ "event": "head", "data": { "status": 200, "headers": {} } })
        );
        assert_eq!(
            serde_json::to_value(FetchStreamEvent::Chunk { text: "x".into() }).unwrap(),
            serde_json::json!({ "event": "chunk", "data": { "text": "x" } })
        );
        assert_eq!(
            serde_json::to_value(FetchStreamEvent::End).unwrap(),
            serde_json::json!({ "event": "end" })
        );
    }

    #[test]
    fn allows_anthropic_api_urls() {
        assert!(is_allowed_anthropic_url(
            "https://api.anthropic.com/v1/messages"
        ));
    }

    #[test]
    fn rejects_other_hosts() {
        assert!(!is_allowed_anthropic_url("https://evil.com/v1/messages"));
        assert!(!is_allowed_anthropic_url("https://api.deepgram.com/v1/listen"));
    }

    #[test]
    fn rejects_prefix_lookalikes() {
        // The trailing slash in the prefix blocks suffix / userinfo bypasses.
        assert!(!is_allowed_anthropic_url(
            "https://api.anthropic.com.evil.com/v1/messages"
        ));
        assert!(!is_allowed_anthropic_url(
            "https://api.anthropic.com@evil.com/v1/messages"
        ));
    }

    #[test]
    fn rejects_non_https_scheme() {
        assert!(!is_allowed_anthropic_url("http://api.anthropic.com/v1/messages"));
    }
}
