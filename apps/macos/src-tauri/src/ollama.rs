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

impl Endpoint {
    /// The URL path, from the allow-list itself: the request URL is built from
    /// this, never from the path the WebView sent.
    fn path(self) -> &'static str {
        match self {
            Endpoint::Chat => "/api/chat",
            Endpoint::Tags => "/api/tags",
        }
    }

    fn timeout(self) -> Duration {
        match self {
            Endpoint::Chat => CHAT_TIMEOUT,
            Endpoint::Tags => TAGS_TIMEOUT,
        }
    }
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

/// True when a reqwest error means "Ollama is not there": the connection
/// could not be made (refused, or no connect within `CONNECT_TIMEOUT`). A
/// request that connected but got no answer in time is not this — Ollama runs
/// but is slow (a cold model, a long generation).
fn is_unreachable(e: &reqwest::Error) -> bool {
    e.is_connect()
}

/// The error text for a failed send.
fn send_error(e: &reqwest::Error, ep: Endpoint) -> String {
    if is_unreachable(e) {
        format!("{OLLAMA_UNREACHABLE}: {e}")
    } else if e.is_timeout() {
        format!(
            "Ollama did not answer within {} s (it runs, but the model may still be loading)",
            ep.timeout().as_secs()
        )
    } else {
        format!("Ollama request failed: {e}")
    }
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
        .timeout(ep.timeout())
        .redirect(reqwest::redirect::Policy::none())
        // Loopback only: a system proxy must not see the transcript.
        .no_proxy()
        .build()
        .map_err(|e| format!("failed to build the Ollama HTTP client: {e}"))?;
    let url = format!("{OLLAMA_BASE}{}", ep.path());
    let req = match ep {
        Endpoint::Chat => client
            .post(url)
            .header("content-type", "application/json")
            .body(request.body.unwrap_or_default()),
        Endpoint::Tags => client.get(url),
    };
    let work = async {
        let response = req.send().await.map_err(|e| send_error(&e, ep))?;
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
    fn the_base_is_loopback_and_urls_come_from_the_allow_list() {
        assert!(OLLAMA_BASE.starts_with("http://127.0.0.1:"));
        for (path, body) in [("/api/chat", true), ("/api/tags", false)] {
            let ep = endpoint(path, body).unwrap();
            assert_eq!(ep.path(), path);
        }
    }

    #[test]
    fn the_request_id_uses_the_frontends_field_name() {
        // `default` would hide a mismatch: the request would just be uncancellable.
        let r: OllamaRequest =
            serde_json::from_str(r#"{"path":"/api/tags","body":null,"requestId":"x"}"#).unwrap();
        assert_eq!(r.request_id.as_deref(), Some("x"));
        let ts = include_str!("../../src/ollamaTauriTransport.ts");
        assert!(ts.contains("{ request: { path, body, requestId } }"));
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
    async fn a_running_but_silent_ollama_is_slow_not_unreachable() {
        // Accepts the connection, never answers: Ollama loading a cold model.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let _hold = std::thread::spawn(move || {
            let conn = listener.accept();
            std::thread::sleep(Duration::from_secs(2));
            drop(conn);
        });
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(Duration::from_millis(200))
            .no_proxy()
            .build()
            .unwrap();
        let err = client
            .get(format!("http://{addr}/api/tags"))
            .send()
            .await
            .unwrap_err();
        assert!(!is_unreachable(&err), "{err}");
        let msg = send_error(&err, Endpoint::Tags);
        assert!(!msg.starts_with(OLLAMA_UNREACHABLE), "{msg}");
        assert!(msg.contains("did not answer"), "{msg}");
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
