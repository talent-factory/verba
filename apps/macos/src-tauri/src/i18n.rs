//! Interface language of the macOS app (VERBA-50): tray menu, tray tooltip,
//! native notifications and window titles in German or English.
//!
//! The texts come from `src/locales/{de,en}.json`, the same files the
//! WebViews use (`src/i18n.ts`), so both sides can't drift apart. Which
//! language applies is decided here only: `uiLanguage` in config.json
//! (`de` / `en`), or for `auto` (the default, also for any invalid value) the
//! macOS system language — German if the first preferred language is German,
//! else English. The WebViews ask via the `ui_language` command instead of
//! reading `navigator.language`, which in a WKWebView without app
//! localizations need not match the system list. Logs stay English.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

/// A supported interface language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    De,
    En,
}

impl Lang {
    /// The code the frontend expects (`ui_language`).
    pub fn code(self) -> &'static str {
        match self {
            Lang::De => "de",
            Lang::En => "en",
        }
    }
}

type Table = HashMap<String, String>;

fn parse(json: &str) -> Table {
    serde_json::from_str(json).expect("src/locales/*.json is a flat JSON object of strings")
}

// `OnceLock`, not `LazyLock`: the crate's MSRV is 1.77.
fn de() -> &'static Table {
    static DE: OnceLock<Table> = OnceLock::new();
    DE.get_or_init(|| parse(include_str!("../../src/locales/de.json")))
}

fn en() -> &'static Table {
    static EN: OnceLock<Table> = OnceLock::new();
    EN.get_or_init(|| parse(include_str!("../../src/locales/en.json")))
}

/// The active language; German until [`refresh`] ran (it was the only tray
/// language before VERBA-50, and the unit tests rely on it).
static CURRENT: AtomicU8 = AtomicU8::new(0);

/// The active interface language.
pub fn current() -> Lang {
    if CURRENT.load(Ordering::Relaxed) == 1 {
        Lang::En
    } else {
        Lang::De
    }
}

/// Resolves the configured value against the system's preferred languages
/// (BCP 47, most preferred first). Pure, for tests.
pub fn resolve(configured: &str, preferred: &[String]) -> Lang {
    match configured.trim() {
        "de" => Lang::De,
        "en" => Lang::En,
        _ => match preferred.first() {
            Some(first) if first.split(['-', '_']).next() == Some("de") => Lang::De,
            _ => Lang::En,
        },
    }
}

/// The macOS preferred languages (System Settings → Language & Region).
#[cfg(target_os = "macos")]
fn system_languages() -> Vec<String> {
    objc2::rc::autoreleasepool(|_| {
        objc2_foundation::NSLocale::preferredLanguages()
            .iter()
            .map(|s| s.to_string())
            .collect()
    })
}

#[cfg(not(target_os = "macos"))]
fn system_languages() -> Vec<String> {
    Vec::new()
}

/// Re-reads `uiLanguage` from config.json (and the system language for
/// `auto`) and makes it the active language. Returns whether it changed.
/// Called at startup, on every tray menu rebuild (tray writes, "reload") and
/// by the `ui_language` command.
pub fn refresh() -> bool {
    let configured = crate::config::read_config_value("uiLanguage", "auto");
    let lang = resolve(&configured, &system_languages());
    let code = if lang == Lang::En { 1 } else { 0 };
    CURRENT.swap(code, Ordering::Relaxed) != code
}

/// The text for `key` in `lang`; the German text, then the key itself, if missing.
pub fn tr_in(lang: Lang, key: &str) -> String {
    let table = match lang {
        Lang::De => de(),
        Lang::En => en(),
    };
    table
        .get(key)
        .or_else(|| de().get(key))
        .cloned()
        .unwrap_or_else(|| key.to_string())
}

/// The text for `key` in the active language.
pub fn tr(key: &str) -> String {
    tr_in(current(), key)
}

/// [`tr`] with `{name}` placeholders filled from `params`.
pub fn tr_with(key: &str, params: &[(&str, &str)]) -> String {
    fill(tr(key), params)
}

fn fill(mut text: String, params: &[(&str, &str)]) -> String {
    for (name, value) in params {
        text = text.replace(&format!("{{{name}}}"), value);
    }
    text
}

/// The interface language for the WebViews (`de` / `en`), freshly resolved.
/// If that changes it (config.json edited by hand, no "reload" yet), the tray
/// menu is rebuilt and `config:changed` tells every WebView, so the app never
/// ends up half in one language and half in the other.
/// `async`: off the main thread, which it would otherwise block reading config.json.
#[tauri::command(async)]
pub fn ui_language(app: tauri::AppHandle) -> &'static str {
    if refresh() {
        crate::menu::rebuild_menu(&app);
        use tauri::Emitter;
        let _ = app.emit("config:changed", ());
    }
    // (A menu rebuild that notices the change first emits `config:changed`
    // itself, see `menu::build_settings_menu`.)
    current().code()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn langs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn an_explicit_language_wins_over_the_system() {
        assert_eq!(resolve("de", &langs(&["en-US"])), Lang::De);
        assert_eq!(resolve(" en ", &langs(&["de-CH"])), Lang::En);
    }

    #[test]
    fn auto_follows_the_first_preferred_system_language() {
        assert_eq!(resolve("auto", &langs(&["de-CH", "en-US"])), Lang::De);
        assert_eq!(resolve("auto", &langs(&["de"])), Lang::De);
        assert_eq!(resolve("auto", &langs(&["en-GB", "de-CH"])), Lang::En);
        // Anything but German falls back to English.
        assert_eq!(resolve("auto", &langs(&["fr-CH", "de-CH"])), Lang::En);
        assert_eq!(resolve("auto", &[]), Lang::En);
        // "dex" is not German.
        assert_eq!(resolve("auto", &langs(&["dex"])), Lang::En);
    }

    #[test]
    fn an_invalid_value_counts_as_auto() {
        assert_eq!(resolve("fr", &langs(&["de-DE"])), Lang::De);
        assert_eq!(resolve("", &langs(&["en-US"])), Lang::En);
        assert_eq!(resolve("DE", &langs(&["en-US"])), Lang::En);
    }

    #[test]
    fn both_tables_have_the_same_keys() {
        let mut de_keys: Vec<_> = de().keys().collect();
        let mut en_keys: Vec<_> = en().keys().collect();
        de_keys.sort();
        en_keys.sort();
        assert_eq!(de_keys, en_keys);
    }

    #[test]
    fn every_key_rust_uses_exists() {
        // Scans the Rust sources for `tr("…")` / `tr_with("…"`
        // so a typo in a key can't ship as a raw key in the tray.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        // `tr(`/`tr_with(` calls plus every literal with a table prefix, which
        // also covers keys picked by `match`/`if` and `Label::Key(…)`. (`history.` and `store.`
        // are left to the calls: they also name config keys and files, e.g. `store.json`.)
        let re_calls = [
            "tr(\"", "tr_with(\"", "\"menu.", "\"perm.", "\"refusal.", "\"window.", "\"about.",
        ];
        let mut checked = 0;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let src = std::fs::read_to_string(&path).unwrap();
            for call in re_calls {
                for (i, _) in src.match_indices(call) {
                    // A whole identifier only (`from_str("…")` is not `tr("…")`).
                    let before = src[..i].chars().next_back();
                    if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
                        continue;
                    }
                    // A prefix pattern keeps its prefix as part of the key.
                    let start = if call.starts_with('"') { i + 1 } else { i + call.len() };
                    let rest = &src[start..];
                    let key = &rest[..rest.find('"').unwrap()];
                    // Only literal keys (`menu.quit`); comments like `tr("…")` are skipped.
                    if key.is_empty() || key.ends_with('.') || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '.') {
                        continue;
                    }
                    assert!(de().contains_key(key), "{}: unknown text key {key:?}", path.display());
                    checked += 1;
                }
            }
        }
        assert!(checked > 50, "expected to find the tray's text keys, found {checked}");
    }

    #[test]
    fn placeholders_are_filled_and_languages_differ() {
        assert_eq!(
            fill(tr_in(Lang::En, "cost.trayLine"), &[("session", "$1"), ("month", "$2")]),
            "Costs: session $1 · month $2"
        );
        assert_eq!(tr_in(Lang::De, "menu.quit"), "Verba beenden");
        assert_eq!(tr_in(Lang::En, "menu.quit"), "Quit Verba");
        assert_eq!(tr_in(Lang::En, "no.such.key"), "no.such.key");
    }
}
