//! Update notice (VERBA-10): no auto-update, only a hint.
//!
//! A background thread asks GitHub for the repo's releases shortly after
//! launch and then once a day. The newest published (not draft, not
//! prerelease) release whose tag starts with `macos-v` and is newer than the
//! running version becomes a tray entry "Update available: x.y.z –
//! download…" that opens its release page in the browser, plus one native
//! notification per version and launch. Nothing is downloaded or installed.
//!
//! The repo also carries the VS Code extension's releases (release-please,
//! tags `verba-v…`/`v…`), so `/releases/latest` would name the wrong product:
//! the list is filtered by the tag prefix instead.
//!
//! Off with `updates.check: false` in `config.json` (macOS-only key, read per
//! check). The request carries no user data: a generic User-Agent with the
//! app version, nothing else. Any failure (offline, rate limit, bad JSON) is
//! logged once per check and ignored.
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::Deserialize;
use tauri::AppHandle;

/// Tray entry for an available update.
pub const MENU_ID: &str = "update:open";
/// Config key that switches the check off.
pub const CONFIG_KEY: &str = "updates.check";

const RELEASES_URL: &str = "https://api.github.com/repos/talent-factory/verba/releases?per_page=100";
/// Only pages under this prefix are ever opened (the API's `html_url`).
const RELEASE_PAGE_PREFIX: &str = "https://github.com/talent-factory/verba/releases/";
const TAG_PREFIX: &str = "macos-v";
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(30);
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// The thread wakes this often and compares wall-clock time: a plain 24 h
/// sleep does not advance while the Mac sleeps, so a laptop that sleeps every
/// night would check only every few days.
const WAKE_INTERVAL: Duration = Duration::from_secs(60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// One entry of GitHub's release list (only the fields used here).
#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// An update newer than the running version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Available {
    pub version: String,
    pub url: String,
}

static AVAILABLE: Mutex<Option<Available>> = Mutex::new(None);
/// Version already announced by notification in this launch.
static NOTIFIED: Mutex<Option<String>> = Mutex::new(None);

/// The update to show in the tray, if any.
pub fn available() -> Option<Available> {
    AVAILABLE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// `major.minor.patch` (no pre-release or build suffix) → tuple.
fn parse_version(s: &str) -> Option<(u64, u64, u64)> {
    // Digits only: `u64::from_str` would also take a leading `+`.
    let number = |p: Option<&str>| -> Option<u64> {
        let p = p?;
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        p.parse().ok()
    };
    let mut parts = s.split('.');
    let major = number(parts.next())?;
    let minor = number(parts.next())?;
    let patch = number(parts.next())?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// The newest published macOS release newer than `current`, if any.
/// Drafts, prereleases, other tag prefixes, versions with a suffix and
/// pages outside the repo's release pages are skipped.
fn newest_update(releases: &[Release], current: &str) -> Option<Available> {
    let current = parse_version(current)?;
    releases
        .iter()
        .filter(|r| !r.draft && !r.prerelease && r.html_url.starts_with(RELEASE_PAGE_PREFIX))
        .filter_map(|r| {
            let version = r.tag_name.strip_prefix(TAG_PREFIX)?;
            Some((parse_version(version)?, version, r))
        })
        .filter(|(v, _, _)| *v > current)
        .max_by_key(|(v, _, _)| *v)
        .map(|(_, version, r)| Available { version: version.to_string(), url: r.html_url.clone() })
}

/// Whether a newly found update should also be announced by notification.
fn should_notify(found: &Option<Available>, notified: &Option<String>) -> bool {
    match found {
        Some(a) => notified.as_deref() != Some(a.version.as_str()),
        None => false,
    }
}

async fn fetch_releases() -> Result<Vec<Release>, String> {
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .user_agent(format!("Verba-macOS/{}", crate::about::VERSION))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(RELEASES_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if !status.is_success() {
        // A 403/429 is usually GitHub's rate limit (60 requests/h per IP).
        let header = |name: &str| {
            response.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or("?").to_string()
        };
        return Err(format!(
            "HTTP {status} (rate limit remaining {}, reset {})",
            header("x-ratelimit-remaining"),
            header("x-ratelimit-reset")
        ));
    }
    response.json::<Vec<Release>>().await.map_err(|e| e.to_string())
}

/// One check: updates the stored result, rebuilds the tray when it changed
/// and notifies once per new version.
fn check_once(app: &AppHandle) {
    if !crate::config::read_config_bool(CONFIG_KEY, true) {
        set_available(app, None);
        return;
    }
    let releases = match tauri::async_runtime::block_on(fetch_releases()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[Verba] update check failed: {e}");
            return;
        }
    };
    if !releases.iter().any(|r| r.tag_name.starts_with(TAG_PREFIX)) {
        // Either no macOS release yet, or more than a page of other releases
        // since the last one; the notice cannot appear then.
        eprintln!("[Verba] update check: no {TAG_PREFIX}* release among the {} newest releases", releases.len());
    }
    let found = newest_update(&releases, crate::about::VERSION);
    let notify = {
        let mut notified = NOTIFIED.lock().unwrap_or_else(|e| e.into_inner());
        let notify = should_notify(&found, &notified);
        if notify {
            *notified = found.as_ref().map(|a| a.version.clone());
        }
        notify
    };
    if let (true, Some(a)) = (notify, &found) {
        crate::models::notify(app, &crate::i18n::tr_with("update.notification", &[("version", &a.version)]));
    }
    set_available(app, found);
}

fn set_available(app: &AppHandle, found: Option<Available>) {
    let changed = {
        let mut current = AVAILABLE.lock().unwrap_or_else(|e| e.into_inner());
        let changed = *current != found;
        *current = found;
        changed
    };
    if changed {
        crate::menu::rebuild_menu(app);
    }
}

/// Whether a check is due: never ran, a day has passed, or the clock went
/// backwards (then a check is cheaper than waiting for the old time again).
fn check_due(last: Option<SystemTime>, now: SystemTime) -> bool {
    match last {
        None => true,
        Some(last) => now.duration_since(last).map_or(true, |elapsed| elapsed >= CHECK_INTERVAL),
    }
}

/// Starts the background check (first after a short delay, then daily).
pub fn start(app: AppHandle) {
    std::thread::Builder::new()
        .name("verba-update-check".into())
        .spawn(move || {
            std::thread::sleep(FIRST_CHECK_DELAY);
            let mut last: Option<SystemTime> = None;
            loop {
                let now = SystemTime::now();
                if check_due(last, now) {
                    last = Some(now);
                    // A panic (e.g. in the menu rebuild) must not end the checks for the session.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check_once(&app))).is_err() {
                        eprintln!("[Verba] update check panicked; trying again at the next check");
                    }
                }
                std::thread::sleep(WAKE_INTERVAL);
            }
        })
        .map(|_| ())
        .unwrap_or_else(|e| eprintln!("[Verba] could not start the update check: {e}"));
}

/// Tray click: opens the release page of the available update.
pub fn open_release_page(app: &AppHandle) {
    let Some(a) = available() else { return };
    // `available` only ever holds URLs under RELEASE_PAGE_PREFIX.
    if let Err(e) = crate::paste::open_settings_url(&a.url) {
        eprintln!("[Verba] could not open {}: {e}", a.url);
        crate::models::notify(app, &crate::i18n::tr_with("update.openFailed", &[("url", &a.url)]));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rel(tag: &str, draft: bool, prerelease: bool) -> Release {
        Release {
            tag_name: tag.into(),
            html_url: format!("{RELEASE_PAGE_PREFIX}tag/{tag}"),
            draft,
            prerelease,
        }
    }

    #[test]
    fn versions_parse_only_as_three_plain_numbers() {
        assert_eq!(parse_version("1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("10.0.12"), Some((10, 0, 12)));
        assert_eq!(parse_version("1.2"), None);
        assert_eq!(parse_version("1.2.3.4"), None);
        assert_eq!(parse_version("1.2.3-rc.1"), None);
        assert_eq!(parse_version("v1.2.3"), None);
        assert_eq!(parse_version("+1.2.3"), None);
        assert_eq!(parse_version("1.+2.3"), None);
        assert_eq!(parse_version("1..3"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn the_newest_macos_release_above_the_running_version_wins() {
        let releases = vec![
            rel("macos-v1.0.1", false, false),
            rel("macos-v1.2.0", false, false),
            rel("macos-v1.10.0", false, false),
            rel("macos-v1.9.9", false, false),
        ];
        let found = newest_update(&releases, "1.0.0").unwrap();
        assert_eq!(found.version, "1.10.0", "numeric, not lexicographic order");
        assert_eq!(found.url, format!("{RELEASE_PAGE_PREFIX}tag/macos-v1.10.0"));
    }

    #[test]
    fn vs_code_releases_drafts_and_prereleases_are_ignored() {
        let releases = vec![
            rel("verba-v9.0.0", false, false),
            rel("v9.0.0", false, false),
            rel("macos-v3.0.0", true, false),
            rel("macos-v2.0.0", false, true),
            rel("macos-v1.5.0-beta.1", false, false),
        ];
        assert_eq!(newest_update(&releases, "1.0.0"), None);
    }

    #[test]
    fn the_same_or_an_older_version_is_no_update() {
        let releases = vec![rel("macos-v1.0.0", false, false), rel("macos-v0.9.0", false, false)];
        assert_eq!(newest_update(&releases, "1.0.0"), None);
        assert_eq!(newest_update(&releases, "not-a-version"), None);
    }

    #[test]
    fn a_release_page_outside_the_repo_is_never_offered() {
        let mut r = rel("macos-v2.0.0", false, false);
        r.html_url = "https://evil.example/releases/macos-v2.0.0".into();
        assert_eq!(newest_update(&[r], "1.0.0"), None);
        let mut r = rel("macos-v2.0.0", false, false);
        r.html_url = "https://github.com/talent-factory/verba.evil/releases/x".into();
        assert_eq!(newest_update(&[r], "1.0.0"), None);
    }

    #[test]
    fn github_json_is_parsed_with_missing_flags_as_false() {
        let json = r#"[{"tag_name":"macos-v1.1.0","html_url":"https://github.com/talent-factory/verba/releases/tag/macos-v1.1.0","name":"x"}]"#;
        let releases: Vec<Release> = serde_json::from_str(json).unwrap();
        assert_eq!(newest_update(&releases, "1.0.0").unwrap().version, "1.1.0");
    }

    #[test]
    fn each_version_is_announced_once() {
        let a = Some(Available { version: "1.1.0".into(), url: String::new() });
        assert!(should_notify(&a, &None));
        assert!(!should_notify(&a, &Some("1.1.0".into())));
        assert!(should_notify(&a, &Some("1.0.5".into())));
        assert!(!should_notify(&None, &None));
    }

    #[test]
    fn a_check_is_due_after_a_day_of_wall_clock_time() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(check_due(None, t0), "first check");
        assert!(!check_due(Some(t0), t0 + Duration::from_secs(3600)));
        assert!(check_due(Some(t0), t0 + CHECK_INTERVAL), "a day later, also after sleep");
        assert!(check_due(Some(t0), t0 - Duration::from_secs(60)), "clock went backwards");
    }

    #[test]
    fn the_menu_id_is_not_a_config_action() {
        assert!(!MENU_ID.starts_with("set"));
    }
}
