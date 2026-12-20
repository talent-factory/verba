//! Local cleanup transport (VERBA-15): HTTP to Ollama on the loopback address.
//!
//! The WebView does not `fetch` Ollama itself, for the same reason Claude goes
//! through `http.rs`: from the production build's `tauri://` origin a WebView
//! `fetch` is unreliable. This command is deliberately narrower than
//! `anthropic_fetch`: the host is fixed to `127.0.0.1:11434` (never configurable
//! from the WebView, so it cannot become a general HTTP proxy, and the local
//! cleanup never leaves the machine), only two paths are allowed, no headers
//! are forwarded and redirects are refused.

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::cancel::{run_cancellable, CancelRegistry, Cancelled};

/// Ollama's default loopback address; `127.0.0.1`, not `localhost`, so it can
/// never resolve to anything but this machine.
const OLLAMA_BASE: &str = "http://127.0.0.1:11434";

/// Error prefix when Ollama cannot be reached (not running). Keep in sync with
/// `OLLAMA_UNREACHABLE` in `../../src/ollamaTauriTransport.ts` (a test checks).
pub const OLLAMA_UNREACHABLE: &str = "ollama_unreachable";

/// A chat on a cold model includes loading it (several seconds for 4B); the
/// frontend's cleanup timeout is the outer, user-visible bound.
const CHAT_TIMEOUT: Duration = Duration::from_secs(60);
/// Listing installed models is instant when Ollama runs.
const TAGS_TIMEOUT: Duration = Duration::from_secs(3);
/// Refused at once when nothing listens on the port; bounded for a stuck one.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Endpoint {
    Chat,
    Tags,
}

/// Maps a request to an allowed endpoint: `POST /api/chat` with a body or
/// `GET /api/tags` without one. Everything else is refused.
fn endpoint(path: &str, has_body: bool) -> Option<Endpoint> {
    match (path, has_body) {
        ("/api/chat", true) => Some(Endpoint::Chat),
        ("/api/tags", false) => Some(Endpoint::Tags),
        _ => None,
    }
}

#[derive(Deserialize)]
pub struct OllamaRequest {
    path: String,
    body: Option<String>,
    /// Cancellation id (see `cancel.rs`), so a cleanup timeout stops the request.
    #[serde(default, rename = "requestId")]
    request_id: Option<String>,
}

#[derive(Serialize)]
pub struct OllamaResponse {
    status: u16,
    body: String,
}

/// True when a reqwest error means "Ollama is not there" (connect refused or
/// timed out), as opposed to a failure after it answered.
fn is_unreachable(e: &reqwest::Error) -> bool {
    e.is_connect() || (e.is_timeout() && !e.is_body())
}

#[tauri::command]
pub async fn ollama_request(
    request: OllamaRequest,
    registry: tauri::State<'_, CancelRegistry>,
) -> Result<OllamaResponse, String> {
    let Some(ep) = endpoint(&request.path, request.body.is_some()) else {
        return Err(format!("ollama_request refused path {}", request.path));
    };
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(if ep == Endpoint::Chat {
            CHAT_TIMEOUT
        } else {
            TAGS_TIMEOUT
        })
        .redirect(reqwest::redirect::Policy::none())
        // Loopback only: a system proxy must not see the transcript.
        .no_proxy()
        .build()
        .map_err(|e| format!("failed to build the Ollama HTTP client: {e}"))?;
    let url = format!("{OLLAMA_BASE}{}", request.path);
    let req = match ep {
        Endpoint::Chat => client
            .post(url)
            .header("content-type", "application/json")
            .body(request.body.unwrap_or_default()),
        Endpoint::Tags => client.get(url),
    };
    let work = async {
        let response = req.send().await.map_err(|e| {
            if is_unreachable(&e) {
                format!("{OLLAMA_UNREACHABLE}: {e}")
            } else {
                format!("Ollama request failed: {e}")
            }
        })?;
        let status = response.status().as_u16();
        let body = response
            .text()
            .await
            .map_err(|e| format!("failed to read the Ollama response: {e}"))?;
        Ok::<OllamaResponse, String>(OllamaResponse { status, body })
    };
    match run_cancellable(&registry, request.request_id.as_deref(), work).await {
        Ok(result) => result,
        Err(Cancelled) => Err("ollama_request cancelled".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_chat_with_body_and_tags_without() {
        assert_eq!(endpoint("/api/chat", true), Some(Endpoint::Chat));
        assert_eq!(endpoint("/api/tags", false), Some(Endpoint::Tags));
        assert_eq!(endpoint("/api/chat", false), None);
        assert_eq!(endpoint("/api/tags", true), None);
        assert_eq!(endpoint("/api/pull", true), None);
        assert_eq!(endpoint("/api/delete", true), None);
        assert_eq!(endpoint("@evil.com/api/chat", true), None);
        assert_eq!(endpoint("/api/chat?x=1", true), None);
    }

    #[test]
    fn the_base_is_loopback() {
        assert!(OLLAMA_BASE.starts_with("http://127.0.0.1:"));
    }

    #[test]
    fn the_frontend_mirrors_the_unreachable_prefix() {
        let ts = include_str!("../../src/ollamaTauriTransport.ts");
        assert!(
            ts.contains(&format!("OLLAMA_UNREACHABLE = '{OLLAMA_UNREACHABLE}'")),
            "ollamaTauriTransport.ts must mirror OLLAMA_UNREACHABLE"
        );
    }

    #[tokio::test]
    async fn a_closed_port_counts_as_unreachable() {
        // Port 9 (discard) is closed on a normal Mac; the connect is refused.
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .no_proxy()
            .build()
            .unwrap();
        let err = client.get("http://127.0.0.1:9/").send().await.unwrap_err();
        assert!(is_unreachable(&err), "{err}");
    }
}
