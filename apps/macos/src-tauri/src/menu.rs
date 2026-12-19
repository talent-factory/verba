//! The tray settings menu. On any change it writes the config file, rebuilds
//! the menu (so checkmarks reflect the file), and emits `config:changed` so the
//! frontend re-applies the settings live. No menu-item handles are stored —
//! the menu is cheap to rebuild.

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::config::{
    config_path, config_write_blocked, ensure_config_exists_at, read_config_bool, read_config_value,
    read_template_choices, write_config_key,
};

/// Warning entry while tray changes cannot be saved (VERBA-43); a click opens
/// the file like "Konfiguration öffnen…".
const MENU_ID_CONFIG_BLOCKED: &str = "config:blocked";

/// The tray warning label, naming the file (`~` for `$HOME`), so the user sees
/// which file even when notifications are off.
fn config_blocked_label(path: &std::path::Path, home: Option<&std::path::Path>) -> String {
    let shown = match home.and_then(|h| path.strip_prefix(h).ok()) {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    };
    format!("⚠ {shown} fehlerhaft – Tray-Änderungen werden nicht gespeichert (öffnen…)")
}
use crate::permissions::{self, NoticeItem, PermissionState};

/// Opens the dictation history window (VERBA-13).
const MENU_ID_OPEN_HISTORY: &str = "history:open";
/// Toggles `history.saveAudio` (a JSON bool, unlike the string `set:` keys).
const MENU_ID_TOGGLE_SAVE_AUDIO: &str = "history:toggle-save-audio";
const SAVE_AUDIO_KEY: &str = "history.saveAudio";

// (label, value, enabled)
const TRANSCRIPTION_LANGS: &[(&str, &str, bool)] = &[
    ("Auto / Mehrsprachig", "multi", true),
    ("Deutsch", "de", true),
    ("English", "en", true),
    ("Français", "fr", true),
    ("Español", "es", true),
    ("Italiano", "it", true),
    ("Nederlands", "nl", true),
    ("Português", "pt", true),
];
const CLEANUP_LANGS: &[(&str, &str, bool)] = &[
    ("Automatisch", "auto", true),
    ("Deutsch", "de", true),
    ("English", "en", true),
    ("Français", "fr", true),
    ("Español", "es", true),
    ("Italiano", "it", true),
    ("Nederlands", "nl", true),
    ("Português", "pt", true),
];
// The `local` entry is intentionally disabled (`false`): local whisper.cpp
// transcription is not yet wired on macOS, so the option is shown for
// discoverability but cannot be selected. `wiring.ts` always builds the
// Deepgram provider regardless of this setting.
/// Activation mode (VERBA-11): how right-⌘ / right-⌥ start a dictation. The
/// values are `activation.mode` in `@verba/core`'s config schema.
const ACTIVATION_MODES: &[(&str, &str, bool)] = &[
    ("Push-to-Talk (halten)", "push-to-talk", true),
    ("Toggle (antippen)", "toggle", true),
    ("Beide (halten oder antippen)", "both", true),
];

const PROVIDERS: &[(&str, &str, bool)] = &[
    ("Deepgram", "deepgram", true),
    ("Lokal – whisper.cpp", "local", false),
];

fn check_items(
    app: &AppHandle,
    key: &str,
    default: &str,
    opts: &[(&str, &str, bool)],
) -> Result<Vec<CheckMenuItem<Wry>>, tauri::Error> {
    let current = read_config_value(key, default);
    opts.iter()
        .map(|(label, value, enabled)| {
            CheckMenuItem::with_id(
                app,
                format!("set:{key}:{value}"),
                *label,
                *enabled,
                *value == current,
                None::<&str>,
            )
        })
        .collect()
}

fn submenu(app: &AppHandle, title: &str, items: &[CheckMenuItem<Wry>]) -> Result<Submenu<Wry>, tauri::Error> {
    let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    Submenu::with_items(app, title, true, &refs)
}

/// Builds the full tray menu, with checkmarks reflecting the current config.
pub fn build_settings_menu(app: &AppHandle) -> Result<Menu<Wry>, tauri::Error> {
    let t = check_items(app, "transcription.language", "multi", TRANSCRIPTION_LANGS)?;
    let c = check_items(app, "language", "auto", CLEANUP_LANGS)?;
    let p = check_items(app, "transcription.provider", "deepgram", PROVIDERS)?;

    let transcription = submenu(app, "Transkriptionssprache", &t)?;
    let cleanup = submenu(app, "Cleanup-Sprache (Claude)", &c)?;
    let provider = submenu(app, "Provider", &p)?;
    let a = check_items(app, "activation.mode", "push-to-talk", ACTIVATION_MODES)?;
    let activation = submenu(app, "Aktivierung", &a)?;

    let template_choices = read_template_choices();
    let default_active = template_choices
        .first()
        .map(|(_, name)| name.clone())
        .unwrap_or_default();
    let active = read_config_value("activeTemplate", &default_active);
    let template_items: Vec<CheckMenuItem<Wry>> = template_choices
        .iter()
        .map(|(label, name)| {
            CheckMenuItem::with_id(
                app,
                format!("settmpl:{name}"),
                label.as_str(),
                true,
                *name == active,
                None::<&str>,
            )
        })
        .collect::<Result<_, _>>()?;
    let template = submenu(app, "Vorlage", &template_items)?;

    let sep = PredefinedMenuItem::separator(app)?;
    let history_open = MenuItem::with_id(app, MENU_ID_OPEN_HISTORY, "Historie öffnen…", true, None::<&str>)?;
    let save_audio = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_SAVE_AUDIO,
        "Audio in Historie speichern",
        true,
        read_config_bool(SAVE_AUDIO_KEY, false),
        None::<&str>,
    )?;
    let history_sep = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, "open-config", "Konfiguration öffnen…", true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload-config", "Konfiguration neu laden", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Verba", true, None::<&str>)?;

    // Permission notice (VERBA-36): missing Input Monitoring / Accessibility is
    // shown as the topmost entries, independent of notification banners.
    let notice = match app.try_state::<PermissionState>() {
        Some(state) => permissions::notice_items(state.view()),
        None => Vec::new(),
    };
    let notice_items: Vec<MenuItem<Wry>> = notice
        .iter()
        .enumerate()
        .map(|(i, item)| match item {
            NoticeItem::Action { id, label } => MenuItem::with_id(app, *id, *label, true, None::<&str>),
            NoticeItem::Info(text) => {
                MenuItem::with_id(app, format!("perm:info:{i}"), *text, false, None::<&str>)
            }
        })
        .collect::<Result<_, _>>()?;
    let notice_sep = PredefinedMenuItem::separator(app)?;
    // VERBA-43: while the file is malformed/unreadable the checkmarks below show
    // defaults and every change is refused; say so where the user looks.
    let config_blocked = match (config_write_blocked(), config_path()) {
        (Some(_), Some(path)) => {
            let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
            let label = config_blocked_label(&path, home.as_deref());
            Some(MenuItem::with_id(app, MENU_ID_CONFIG_BLOCKED, label, true, None::<&str>)?)
        }
        _ => None,
    };

    let mut items: Vec<&dyn IsMenuItem<Wry>> = Vec::new();
    for item in &notice_items {
        items.push(item);
    }
    if let Some(item) = &config_blocked {
        items.push(item);
    }
    if !notice_items.is_empty() || config_blocked.is_some() {
        items.push(&notice_sep);
    }
    items.extend([
        &transcription as &dyn IsMenuItem<Wry>,
        &cleanup,
        &provider,
        &template,
        &activation,
        &sep,
        &history_open,
        &save_audio,
        &history_sep,
        &open,
        &reload,
        &quit,
    ]);
    Menu::with_items(app, &items)
}

/// A parsed tray-menu action. Menu IDs are app-generated (see
/// [`build_settings_menu`]), never user/WebView input.
#[derive(Debug, PartialEq, Eq)]
enum MenuAction {
    Quit,
    OpenConfig,
    ReloadConfig,
    SetActiveTemplate(String),
    SetConfigKey { key: String, value: String },
    /// Open the System Settings privacy pane for a missing grant (menu id kept).
    OpenPrivacyPane(String),
    /// Restart Verba so a newly granted Input Monitoring reaches the event tap.
    Restart,
    /// Show the dictation history window.
    OpenHistory,
    /// Flip the `history.saveAudio` bool.
    ToggleSaveAudio,
}

/// Parses a tray menu item id into a [`MenuAction`].
///
/// `set:<dotted.key>:<value>` is split with `rsplit_once(':')` so dotted keys
/// survive (`set:transcription.language:de` → key `transcription.language`,
/// value `de`). `settmpl:<name>` takes the whole remainder as the template name,
/// so a template name containing `:` is preserved. Returns `None` for unknown
/// ids or a malformed `set:` id with no value separator.
fn parse_menu_id(id: &str) -> Option<MenuAction> {
    match id {
        "quit" => Some(MenuAction::Quit),
        "open-config" | MENU_ID_CONFIG_BLOCKED => Some(MenuAction::OpenConfig),
        "reload-config" => Some(MenuAction::ReloadConfig),
        permissions::MENU_ID_RESTART => Some(MenuAction::Restart),
        MENU_ID_OPEN_HISTORY => Some(MenuAction::OpenHistory),
        MENU_ID_TOGGLE_SAVE_AUDIO => Some(MenuAction::ToggleSaveAudio),
        permissions::MENU_ID_OPEN_INPUT_MONITORING | permissions::MENU_ID_OPEN_ACCESSIBILITY => {
            Some(MenuAction::OpenPrivacyPane(id.to_string()))
        }
        _ => {
            if let Some(name) = id.strip_prefix("settmpl:") {
                Some(MenuAction::SetActiveTemplate(name.to_string()))
            } else if let Some(rest) = id.strip_prefix("set:") {
                let (key, value) = rest.rsplit_once(':')?;
                Some(MenuAction::SetConfigKey {
                    key: key.to_string(),
                    value: value.to_string(),
                })
            } else {
                None
            }
        }
    }
}

/// Handles a tray menu click.
pub fn handle_menu_event(app: &AppHandle, id: &str) {
    match parse_menu_id(id) {
        Some(MenuAction::Quit) => app.exit(0),
        Some(MenuAction::OpenConfig) => open_config(app),
        Some(MenuAction::ReloadConfig) => rebuild_and_reload(app),
        Some(MenuAction::OpenPrivacyPane(id)) => permissions::open_pane_for(app, &id),
        Some(MenuAction::Restart) => app.restart(),
        Some(MenuAction::OpenHistory) => crate::history_cmd::open_window(app),
        Some(MenuAction::ToggleSaveAudio) => {
            let next = !read_config_bool(SAVE_AUDIO_KEY, false);
            write_or_notify(app, SAVE_AUDIO_KEY, serde_json::Value::Bool(next));
        }
        Some(MenuAction::SetActiveTemplate(name)) => {
            write_or_notify(app, "activeTemplate", serde_json::Value::String(name));
        }
        Some(MenuAction::SetConfigKey { key, value }) => {
            write_or_notify(app, &key, serde_json::Value::String(value));
        }
        None => {}
    }
}

/// Persists a config key, then rebuilds the menu and reloads the frontend.
///
/// On a write failure (VERBA-43: e.g. a malformed `config.json`, which is then
/// left untouched) the value is NOT persisted, so the rebuilt menu keeps the old
/// checkmark and shows the "config.json ungültig" entry. The failure is also
/// shown as a native notification sent from Rust: a bare `eprintln!` is
/// invisible in a bundled `.app`, and the hidden WebView may be throttled. No
/// `config:changed` then — nothing changed on disk, and a frontend reload would
/// only add a second "syntax error" warning.
fn write_or_notify(app: &AppHandle, key: &str, value: serde_json::Value) {
    match write_config_key(key, value) {
        Ok(()) => rebuild_and_reload(app),
        Err(e) => {
            eprintln!("[Verba] write_config_key failed for {key}: {e}");
            notify(app, &format!("Einstellung „{key}“ nicht gespeichert: {e}"));
            rebuild_menu(app);
        }
    }
}

/// A native notification; falls back to `config:error` (relayed by `main.ts`)
/// if the notification plugin refuses.
fn notify(app: &AppHandle, body: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title("Verba").body(body).show() {
        eprintln!("[Verba] notification failed: {e}");
        let _ = app.emit("config:error", body.to_string());
    }
}

/// Rebuilds the tray menu (updated checkmarks) and tells the frontend to reload.
fn rebuild_and_reload(app: &AppHandle) {
    rebuild_menu(app);
    let _ = app.emit("config:changed", ());
}

/// Rebuilds the tray menu in place (checkmarks, permission notice); returns
/// whether the new menu was installed. Safe from a background thread: Tauri
/// dispatches menu/tray calls to the main thread.
pub(crate) fn rebuild_menu(app: &AppHandle) -> bool {
    let Some(tray) = app.tray_by_id("verba-tray") else {
        return false;
    };
    match build_settings_menu(app).and_then(|menu| tray.set_menu(Some(menu))) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[Verba] Could not rebuild tray menu: {e}");
            false
        }
    }
}

/// Ensures the config file exists (creating `{}` only if nothing is there —
/// never truncating an existing file, VERBA-43) and opens it.
fn open_config(app: &AppHandle) {
    let Some(path) = config_path() else { return };
    if let Err(e) = ensure_config_exists_at(&path) {
        eprintln!("[Verba] open-config: {e}");
        notify(app, &format!("Konfiguration konnte nicht angelegt werden: {e}"));
        return;
    }
    let _ = std::process::Command::new("open").arg(&path).status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dotted_set_keys_by_splitting_on_the_last_colon() {
        assert_eq!(
            parse_menu_id("set:transcription.language:de"),
            Some(MenuAction::SetConfigKey {
                key: "transcription.language".to_string(),
                value: "de".to_string(),
            })
        );
    }

    #[test]
    fn parses_the_activation_mode_ids() {
        for (_, value, _) in ACTIVATION_MODES {
            assert_eq!(
                parse_menu_id(&format!("set:activation.mode:{value}")),
                Some(MenuAction::SetConfigKey {
                    key: "activation.mode".to_string(),
                    value: value.to_string(),
                })
            );
        }
    }

    #[test]
    fn parses_flat_set_keys() {
        assert_eq!(
            parse_menu_id("set:language:de"),
            Some(MenuAction::SetConfigKey {
                key: "language".to_string(),
                value: "de".to_string(),
            })
        );
    }

    #[test]
    fn parses_template_ids_and_preserves_colons_in_the_name() {
        assert_eq!(
            parse_menu_id("settmpl:E-Mail"),
            Some(MenuAction::SetActiveTemplate("E-Mail".to_string()))
        );
        assert_eq!(
            parse_menu_id("settmpl:Weird:Name"),
            Some(MenuAction::SetActiveTemplate("Weird:Name".to_string()))
        );
    }

    #[test]
    fn parses_the_history_ids() {
        assert_eq!(parse_menu_id(MENU_ID_OPEN_HISTORY), Some(MenuAction::OpenHistory));
        assert_eq!(parse_menu_id(MENU_ID_TOGGLE_SAVE_AUDIO), Some(MenuAction::ToggleSaveAudio));
        // Must not be mistaken for a `set:` / `settmpl:` id.
        assert!(!MENU_ID_OPEN_HISTORY.starts_with("set"));
        assert!(!MENU_ID_TOGGLE_SAVE_AUDIO.starts_with("set"));
    }

    #[test]
    fn parses_the_fixed_command_ids() {
        assert_eq!(parse_menu_id("quit"), Some(MenuAction::Quit));
        assert_eq!(parse_menu_id("open-config"), Some(MenuAction::OpenConfig));
        assert_eq!(parse_menu_id("reload-config"), Some(MenuAction::ReloadConfig));
    }

    #[test]
    fn parses_the_permission_notice_ids() {
        assert_eq!(parse_menu_id("perm:restart"), Some(MenuAction::Restart));
        assert_eq!(
            parse_menu_id("perm:open:input-monitoring"),
            Some(MenuAction::OpenPrivacyPane("perm:open:input-monitoring".to_string()))
        );
        assert_eq!(
            parse_menu_id("perm:open:accessibility"),
            Some(MenuAction::OpenPrivacyPane("perm:open:accessibility".to_string()))
        );
        // Disabled info lines have ids too, but must never trigger an action.
        assert_eq!(parse_menu_id("perm:info:2"), None);
    }

    #[test]
    fn every_permission_notice_action_id_is_handled() {
        use crate::tap_liveness::TapVerdict;
        // Enumerate every grant combination so a new `NoticeItem::Action` can't
        // ship with an id that `parse_menu_id` drops (a dead menu entry).
        let mut seen = 0;
        for input_monitoring in [false, true] {
            for accessibility in [false, true] {
                for input_monitoring_at_start in [false, true] {
                    for ptt_tap_raw in [TapVerdict::Ok, TapVerdict::Silent, TapVerdict::Failed] {
                        let view = permissions::PermissionView {
                            status: permissions::PermissionStatus { input_monitoring, accessibility },
                            input_monitoring_at_start,
                            ptt_tap_raw,
                        };
                        let mut ids = Vec::new();
                        for item in permissions::notice_items(view) {
                            if let NoticeItem::Action { id, .. } = item {
                                seen += 1;
                                assert!(parse_menu_id(id).is_some(), "notice action id {id:?} is not handled");
                                // Tray menu ids must be unique within one menu.
                                assert!(!ids.contains(&id), "duplicate notice action id {id:?}");
                                ids.push(id);
                            }
                        }
                    }
                }
            }
        }
        assert!(seen > 0, "expected at least one notice action across all combinations");
    }

    #[test]
    fn the_config_warning_names_the_file() {
        use std::path::Path;
        let home = Path::new("/Users/me");
        assert_eq!(
            config_blocked_label(Path::new("/Users/me/.config/verba/config.json"), Some(home)),
            "⚠ ~/.config/verba/config.json fehlerhaft – Tray-Änderungen werden nicht gespeichert (öffnen…)"
        );
        assert!(config_blocked_label(Path::new("/xdg/verba/config.json"), Some(home)).contains("/xdg/verba/config.json"));
        assert!(config_blocked_label(Path::new("/xdg/verba/config.json"), None).contains("/xdg/verba/config.json"));
    }

    #[test]
    fn returns_none_for_unknown_or_malformed_ids() {
        assert_eq!(parse_menu_id("bogus"), None);
        // `set:` with no value separator is malformed and ignored.
        assert_eq!(parse_menu_id("set:novalue"), None);
        // The config warning entry opens the file.
        assert_eq!(parse_menu_id(MENU_ID_CONFIG_BLOCKED), Some(MenuAction::OpenConfig));
    }
}
