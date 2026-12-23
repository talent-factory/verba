//! The tray settings menu. On any change it writes the config file, rebuilds
//! the menu (so checkmarks reflect the file), and emits `config:changed` so the
//! frontend re-applies the settings live. No menu-item handles are stored —
//! the menu is cheap to rebuild.

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Wry};

use std::path::Path;
use std::sync::Mutex;

use crate::config::{
    config_path, config_write_blocked, ensure_config_exists_at, read_config_bool,
    read_config_setting, read_config_value, read_template_choices, write_config_key,
    StringSetting, WriteRefusal,
};
use crate::i18n::{tr, tr_with};
use crate::permissions::{self, NoticeItem, PermissionState};

/// Warning entry while tray changes cannot be saved (VERBA-43); a click opens
/// the file like "Konfiguration öffnen…".
const MENU_ID_CONFIG_BLOCKED: &str = "config:blocked";

/// The last tray write that failed although the file passed every check
/// (folder not writable, disk full, rename failed). Such a failure cannot be
/// re-derived from the file, so it is remembered for the tray warning until a
/// write succeeds or the user reloads. Refusals that come from the file itself
/// (invalid JSON, read-only, …) are not stored: they are re-checked live.
static LAST_WRITE_FAILURE: Mutex<Option<WriteRefusal>> = Mutex::new(None);

/// The warning label the installed menu shows: `None` = unknown (no menu yet,
/// or the last rebuild failed), `Some(None)` = no warning. Lets the 3 s poll
/// rebuild the menu only when the warning would change.
static SHOWN_WARNING: Mutex<Option<Option<String>>> = Mutex::new(None);

fn last_write_failure() -> Option<WriteRefusal> {
    *LAST_WRITE_FAILURE.lock().unwrap_or_else(|e| e.into_inner())
}

fn set_last_write_failure(v: Option<WriteRefusal>) {
    *LAST_WRITE_FAILURE.lock().unwrap_or_else(|e| e.into_inner()) = v;
}

/// The reason the tray warns about: a refusal the file causes right now wins
/// over a remembered write failure.
fn warning_reason(blocked: Option<WriteRefusal>, last_failure: Option<WriteRefusal>) -> Option<WriteRefusal> {
    blocked.or(last_failure)
}

/// The tray warning label: the file (`~` for `$HOME`) and the reason, so the
/// user sees what to fix even when notifications are off.
fn config_blocked_label(path: &Path, home: Option<&Path>, reason: WriteRefusal) -> String {
    let shown = match home.and_then(|h| path.strip_prefix(h).ok()) {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    };
    tr_with("menu.configBlocked", &[("path", &shown), ("reason", &reason.label())])
}

/// The warning label for the current state, or `None` if tray changes are saved.
fn current_config_warning() -> Option<String> {
    let path = config_path()?;
    let reason = warning_reason(config_write_blocked().map(|e| e.reason), last_write_failure())?;
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    Some(config_blocked_label(&path, home.as_deref(), reason))
}

/// Whether the installed menu's config warning is out of date (the file was
/// broken or fixed outside Verba). Called by the 3 s permission poll.
pub(crate) fn config_warning_changed() -> bool {
    let shown = SHOWN_WARNING.lock().unwrap_or_else(|e| e.into_inner()).clone();
    shown.as_ref() != Some(&current_config_warning())
}

/// The menu title of a config key, for the "not saved" notification.
fn setting_title(key: &str) -> String {
    match key {
        "transcription.language" => tr("menu.transcriptionLanguage"),
        "language" => tr("menu.settingCleanupLanguage"),
        "transcription.provider" => tr("menu.provider"),
        LOCAL_MODEL_KEY => tr("menu.settingLocalModel"),
        CLEANUP_PROVIDER_KEY => tr("menu.cleanupProvider"),
        "activeTemplate" => tr("menu.template"),
        "activation.mode" => tr("menu.activation"),
        UI_LANGUAGE_KEY => tr("menu.uiLanguage"),
        SAVE_AUDIO_KEY => tr("menu.settingSaveAudio"),
        crate::audio::AUDIO_DEVICE_KEY => tr("menu.microphone"),
        other => other.to_string(),
    }
}

/// Starts or ends a continuous dictation (VERBA-65); the frontend owns the session.
const MENU_ID_CONTINUOUS: &str = "continuous:toggle";
/// Opens the dictation history window (VERBA-13).
const MENU_ID_OPEN_HISTORY: &str = "history:open";
/// Pastes the last dictation again (VERBA-69); the main WebView decides.
const MENU_ID_PASTE_LAST: &str = "history:paste-last";
/// Toggles `history.saveAudio` (a JSON bool, unlike the string `set:` keys).
const MENU_ID_TOGGLE_SAVE_AUDIO: &str = "history:toggle-save-audio";
const SAVE_AUDIO_KEY: &str = "history.saveAudio";
/// Interface language (VERBA-50); `@verba/core`'s `uiLanguage`.
const UI_LANGUAGE_KEY: &str = "uiLanguage";

/// A check item's label: a fixed text (language names are endonyms, the same
/// in every interface language) or a text key resolved per menu build.
#[derive(Clone, Copy)]
enum Label {
    Fixed(&'static str),
    Key(&'static str),
}

impl Label {
    fn text(self) -> String {
        match self {
            Label::Fixed(text) => text.to_string(),
            Label::Key(key) => tr(key),
        }
    }
}

// (label, value, enabled)
const TRANSCRIPTION_LANGS: &[(Label, &str, bool)] = &[
    (Label::Key("menu.langAutoMulti"), "multi", true),
    (Label::Fixed("Deutsch"), "de", true),
    (Label::Fixed("English"), "en", true),
    (Label::Fixed("Français"), "fr", true),
    (Label::Fixed("Español"), "es", true),
    (Label::Fixed("Italiano"), "it", true),
    (Label::Fixed("Nederlands"), "nl", true),
    (Label::Fixed("Português"), "pt", true),
];
const CLEANUP_LANGS: &[(Label, &str, bool)] = &[
    (Label::Key("menu.langAuto"), "auto", true),
    (Label::Fixed("Deutsch"), "de", true),
    (Label::Fixed("English"), "en", true),
    (Label::Fixed("Français"), "fr", true),
    (Label::Fixed("Español"), "es", true),
    (Label::Fixed("Italiano"), "it", true),
    (Label::Fixed("Nederlands"), "nl", true),
    (Label::Fixed("Português"), "pt", true),
];
/// Interface language (VERBA-50): `auto` follows the macOS system language.
const UI_LANGUAGES: &[(Label, &str, bool)] = &[
    (Label::Key("menu.uiLangSystem"), "auto", true),
    (Label::Fixed("Deutsch"), "de", true),
    (Label::Fixed("English"), "en", true),
];
/// Activation mode (VERBA-11): how right-⌘ / right-⌥ start a dictation. The
/// values are `activation.mode` in `@verba/core`'s config schema.
const ACTIVATION_MODES: &[(Label, &str, bool)] = &[
    (Label::Key("menu.modePtt"), "push-to-talk", true),
    (Label::Key("menu.modeToggle"), "toggle", true),
    (Label::Key("menu.modeBoth"), "both", true),
];

/// Transcription provider; `local` = whisper.cpp in the app (VERBA-17).
const PROVIDERS: &[(Label, &str, bool)] = &[
    (Label::Fixed("Deepgram"), "deepgram", true),
    (Label::Key("menu.providerLocal"), "local", true),
];

/// Cleanup provider (VERBA-15); `local` = Ollama on this Mac, simplified.
const CLEANUP_PROVIDERS: &[(Label, &str, bool)] = &[
    (Label::Fixed("Claude"), "claude", true),
    (Label::Key("menu.cleanupLocal"), "local", true),
];
/// `cleanup.provider` / `cleanup.localModel` in `@verba/core`'s config schema.
const CLEANUP_PROVIDER_KEY: &str = "cleanup.provider";
const CLEANUP_LOCAL_MODEL_KEY: &str = "cleanup.localModel";
/// Mirrors core's `DEFAULT_LOCAL_CLEANUP_MODEL` (a test checks `config.ts`).
const DEFAULT_CLEANUP_LOCAL_MODEL: &str = "qwen3:4b-instruct";

/// The "Bereinigung" submenu: Claude / local, plus the local model as an
/// info line (Ollama names contain `:`, which the `set:` ids cannot carry, so
/// the model is chosen in config.json). While the local cleanup is selected
/// the title itself says it is the simplified one — the persistent hint.
fn cleanup_provider_submenu(app: &AppHandle) -> Result<Submenu<Wry>, tauri::Error> {
    let current = provider_shown(&read_config_setting(CLEANUP_PROVIDER_KEY), "claude");
    let items = check_items_for(app, CLEANUP_PROVIDER_KEY, &current, CLEANUP_PROVIDERS)?;
    let model = read_config_value(CLEANUP_LOCAL_MODEL_KEY, DEFAULT_CLEANUP_LOCAL_MODEL);
    let sep = PredefinedMenuItem::separator(app)?;
    let info = MenuItem::with_id(
        app,
        "cleanup:model-info",
        tr_with("menu.cleanupLocalModel", &[("model", &model)]),
        false,
        None::<&str>,
    )?;
    let mut refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    refs.push(&sep);
    refs.push(&info);
    let title = match current.as_str() {
        "local" => tr("menu.cleanupProviderLocalActive"),
        "claude" => tr("menu.cleanupProvider"),
        // Refused by the frontend (cleanup skipped): no checkmark, say why.
        _ => tr("menu.cleanupProviderInvalid"),
    };
    Submenu::with_items(app, title, true, &refs)
}

/// A provider as the frontend resolves it (core `resolveConfig`): missing =
/// the cloud default, a string trimmed, anything else invalid (`""`, which
/// matches no entry). A malformed file reads as missing here, while the
/// frontend keeps its last choice; the config warning entry covers that case.
fn provider_shown(setting: &StringSetting, cloud_default: &str) -> String {
    match setting {
        StringSetting::Missing => cloud_default.to_string(),
        StringSetting::Str(s) => s.trim().to_string(),
        StringSetting::Invalid => String::new(),
    }
}

/// Microphone choice (VERBA-63): `setmic:<name>` takes the whole remainder as
/// the device name (names may contain `:`, which a `set:` id cannot carry);
/// the system default has its own id and writes `""`.
const MENU_ID_MIC_PREFIX: &str = "setmic:";
const MENU_ID_MIC_DEFAULT: &str = "mic:default";

/// The device list the installed menu shows, so the 3 s poll rebuilds the
/// menu only when a microphone was connected or removed. `None` = no menu yet;
/// `Some(Err(()))` = the menu showed a failed listing.
static SHOWN_DEVICES: Mutex<Option<Result<Vec<String>, ()>>> = Mutex::new(None);
/// Set when a rebuild failed after the device list was taken, so the poll
/// retries instead of trusting `SHOWN_DEVICES`.
static DEVICES_STALE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Whether the poll's last listing failed, to log a failure once, not every 3 s.
static LISTING_FAILED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether the poll should rebuild for the device list `now`. A failed listing
/// is never a change (a transient CoreAudio error must not flip the menu to
/// "unavailable" and back); no menu yet is none either. Pure for tests.
fn devices_changed(shown: Option<&Result<Vec<String>, ()>>, now: &Result<Vec<String>, String>, stale: bool) -> bool {
    match (shown, now) {
        (_, Err(_)) | (None, _) => false,
        (Some(_), Ok(_)) if stale => true,
        (Some(Ok(shown)), Ok(now)) => shown != now,
        (Some(Err(())), Ok(_)) => true,
    }
}

/// Whether the input devices changed since the installed menu was built.
/// Called by the 3 s permission poll. Also re-arms the fallback warning when
/// the configured device is back ([`crate::audio::rearm_warning`]).
pub(crate) fn input_devices_changed() -> bool {
    use std::sync::atomic::Ordering;
    let now = crate::audio::input_device_names();
    match &now {
        Ok(names) => {
            if LISTING_FAILED.swap(false, Ordering::Relaxed) {
                eprintln!("[Verba] input devices can be listed again");
            }
            crate::audio::rearm_warning(names);
        }
        Err(e) => {
            if !LISTING_FAILED.swap(true, Ordering::Relaxed) {
                eprintln!("[Verba] could not list input devices: {e}");
            }
        }
    }
    let shown = SHOWN_DEVICES.lock().unwrap_or_else(|e| e.into_inner()).clone();
    devices_changed(shown.as_ref(), &now, DEVICES_STALE.load(Ordering::Relaxed))
}

/// One entry of the "Mikrofon" submenu: (menu id, label, checked, enabled).
type MicEntry = (String, String, bool, bool);

/// The "Mikrofon" entries for the listed `devices` and the configured `raw`
/// value: system default first, then one per device; a configured device
/// that is not connected stays visible, checked and disabled, so the user
/// sees that the default is used instead. Matching is `audio`'s, so the
/// checkmark and the recording agree. If the listing failed, a disabled
/// "unavailable" line and nothing about connected or missing devices.
/// Returns the entries and whether the configured device is missing (the
/// submenu title then warns). Pure for tests.
fn microphone_entries(devices: &Result<Vec<String>, String>, raw: &str) -> (Vec<MicEntry>, bool) {
    let wanted = crate::audio::wanted_device(raw);
    let mut entries = vec![(
        MENU_ID_MIC_DEFAULT.to_string(),
        tr("menu.micSystemDefault"),
        wanted.is_none(),
        true,
    )];
    let devices = match devices {
        Ok(devices) => devices,
        Err(_) => {
            entries.push(("mic:failed".to_string(), tr("menu.micListFailed"), false, false));
            return (entries, false);
        }
    };
    let picked = wanted.and_then(|w| crate::audio::pick_device(devices, w));
    for (i, name) in devices.iter().enumerate() {
        entries.push((format!("{MENU_ID_MIC_PREFIX}{name}"), name.clone(), picked == Some(i), true));
    }
    let missing = wanted.is_some() && picked.is_none();
    if let (Some(wanted), true) = (wanted, missing) {
        entries.push((
            "mic:unavailable".to_string(),
            tr_with("menu.micUnavailable", &[("name", wanted)]),
            true,
            false,
        ));
    }
    if devices.is_empty() {
        entries.push(("mic:none".to_string(), tr("menu.micNone"), false, false));
    }
    (entries, missing)
}

/// The "Mikrofon" submenu (VERBA-63); its title reads "Mikrofon ⚠" while the
/// configured microphone is not connected.
fn microphone_submenu(app: &AppHandle) -> Result<Submenu<Wry>, tauri::Error> {
    let devices = crate::audio::input_device_names();
    let raw = read_config_value(crate::audio::AUDIO_DEVICE_KEY, "");
    let (entries, missing) = microphone_entries(&devices, &raw);
    let items: Vec<CheckMenuItem<Wry>> = entries
        .into_iter()
        .map(|(id, label, checked, enabled)| CheckMenuItem::with_id(app, id, label, enabled, checked, None::<&str>))
        .collect::<Result<_, _>>()?;
    *SHOWN_DEVICES.lock().unwrap_or_else(|e| e.into_inner()) = Some(devices.map_err(|_| ()));
    DEVICES_STALE.store(false, std::sync::atomic::Ordering::Relaxed);
    let title = if missing { tr("menu.microphoneMissing") } else { tr("menu.microphone") };
    submenu(app, &title, &items)
}

/// `transcription.localModel` in `@verba/core`'s config schema (VERBA-17).
const LOCAL_MODEL_KEY: &str = "transcription.localModel";
/// Downloads the selected local model.
const MENU_ID_MODEL_DOWNLOAD: &str = "model:download";
/// The progress line of a running download; a click cancels it.
const MENU_ID_MODEL_CANCEL: &str = "model:cancel";

/// The progress line of the installed menu while a download runs, so its
/// text can change without rebuilding the menu (which would close it).
static DOWNLOAD_ITEM: Mutex<Option<MenuItem<Wry>>> = Mutex::new(None);

/// Updates the download progress line (VERBA-17), if the menu shows one.
pub(crate) fn set_download_line(_app: &AppHandle, text: &str) {
    let item = DOWNLOAD_ITEM.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(item) = item {
        if let Err(e) = item.set_text(text) {
            eprintln!("[Verba] could not update the download line: {e}");
        }
    }
}

/// The "Lokales Modell" submenu: one entry per model (checkmark = configured,
/// label says whether it is downloaded), then download / progress.
fn local_model_submenu(app: &AppHandle) -> Result<Submenu<Wry>, tauri::Error> {
    let current = read_config_value(LOCAL_MODEL_KEY, crate::models::DEFAULT_MODEL);
    let models: Vec<CheckMenuItem<Wry>> = crate::models::MODELS
        .iter()
        .map(|spec| {
            let installed = crate::models::installed_path(spec.name).is_some();
            CheckMenuItem::with_id(
                app,
                format!("set:{LOCAL_MODEL_KEY}:{}", spec.name),
                crate::models::model_label(spec, installed),
                true,
                spec.name == current,
                None::<&str>,
            )
        })
        .collect::<Result<_, _>>()?;
    let sep = PredefinedMenuItem::separator(app)?;
    let action = match crate::models::download_status() {
        Some((model, pct)) => {
            let item = MenuItem::with_id(
                app,
                MENU_ID_MODEL_CANCEL,
                crate::models::download_line(model, pct),
                true,
                None::<&str>,
            )?;
            *DOWNLOAD_ITEM.lock().unwrap_or_else(|e| e.into_inner()) = Some(item.clone());
            Some(item)
        }
        None => {
            *DOWNLOAD_ITEM.lock().unwrap_or_else(|e| e.into_inner()) = None;
            match crate::models::spec(&current) {
                Some(spec) if crate::models::installed_path(spec.name).is_none() => Some(MenuItem::with_id(
                    app,
                    MENU_ID_MODEL_DOWNLOAD,
                    tr_with("menu.modelDownload", &[("model", spec.name), ("size", spec.size_label)]),
                    true,
                    None::<&str>,
                )?),
                _ => None,
            }
        }
    };
    let mut items: Vec<&dyn IsMenuItem<Wry>> = models.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    if let Some(item) = &action {
        items.push(&sep);
        items.push(item);
    }
    Submenu::with_items(app, tr_with("menu.localModel", &[("model", &current)]), true, &items)
}

fn check_items(
    app: &AppHandle,
    key: &str,
    default: &str,
    opts: &[(Label, &str, bool)],
) -> Result<Vec<CheckMenuItem<Wry>>, tauri::Error> {
    check_items_for(app, key, &read_config_value(key, default), opts)
}

/// Like [`check_items`], with the current value given (none matches → no checkmark).
fn check_items_for(
    app: &AppHandle,
    key: &str,
    current: &str,
    opts: &[(Label, &str, bool)],
) -> Result<Vec<CheckMenuItem<Wry>>, tauri::Error> {
    opts.iter()
        .map(|(label, value, enabled)| {
            CheckMenuItem::with_id(
                app,
                format!("set:{key}:{value}"),
                label.text(),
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
    // Every rebuild (startup, tray write, reload, permission/config poll, cost
    // publish) re-reads `uiLanguage`, so a change applies to the menu at once
    // (VERBA-50). Whichever rebuild notices it also tells the WebViews, so
    // tooltip, HUD, notifications and windows follow (else they'd keep the old
    // language: later rebuilds and `ui_language` see no change any more).
    if crate::i18n::refresh() {
        let _ = app.emit("config:changed", ());
    }
    let t = check_items(app, "transcription.language", "multi", TRANSCRIPTION_LANGS)?;
    let c = check_items(app, "language", "auto", CLEANUP_LANGS)?;
    let provider_now = provider_shown(&read_config_setting("transcription.provider"), "deepgram");
    let p = check_items_for(app, "transcription.provider", &provider_now, PROVIDERS)?;

    let transcription = submenu(app, &tr("menu.transcriptionLanguage"), &t)?;
    let cleanup = submenu(app, &tr("menu.cleanupLanguage"), &c)?;
    // An unknown value is refused by the frontend: no checkmark, say why.
    let provider_known = PROVIDERS.iter().any(|(_, v, _)| *v == provider_now);
    let provider_title = if provider_known { tr("menu.provider") } else { tr("menu.providerInvalid") };
    let provider = submenu(app, &provider_title, &p)?;
    let local_model = local_model_submenu(app)?;
    let cleanup_provider = cleanup_provider_submenu(app)?;
    let a = check_items(app, "activation.mode", "push-to-talk", ACTIVATION_MODES)?;
    let activation = submenu(app, &tr("menu.activation"), &a)?;
    let u = check_items(app, UI_LANGUAGE_KEY, "auto", UI_LANGUAGES)?;
    let ui_language = submenu(app, &tr("menu.uiLanguage"), &u)?;
    let microphone = microphone_submenu(app)?;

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
    let template = submenu(app, &tr("menu.template"), &template_items)?;

    // Continuous dictation (VERBA-65): the label follows the running session
    // (streaming.rs rebuilds the menu when one starts or ends).
    let continuous_label = if crate::streaming::session_running() { "menu.continuousStop" } else { "menu.continuousStart" };
    let continuous = MenuItem::with_id(app, MENU_ID_CONTINUOUS, tr(continuous_label), true, None::<&str>)?;
    let continuous_sep = PredefinedMenuItem::separator(app)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let history_open = MenuItem::with_id(app, MENU_ID_OPEN_HISTORY, tr("menu.openHistory"), true, None::<&str>)?;
    let paste_last = MenuItem::with_id(app, MENU_ID_PASTE_LAST, tr("menu.pasteLast"), true, None::<&str>)?;
    let save_audio = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_SAVE_AUDIO,
        tr("menu.saveAudio"),
        true,
        read_config_bool(SAVE_AUDIO_KEY, false),
        None::<&str>,
    )?;
    // Cost overview (VERBA-51): a disabled info line (once the main WebView
    // published a snapshot) and the window entry.
    let costs_info = match crate::costs::tray_line() {
        Some(line) => Some(MenuItem::with_id(app, crate::costs::MENU_ID_INFO, line, false, None::<&str>)?),
        None => None,
    };
    let costs_open = MenuItem::with_id(app, crate::costs::MENU_ID_OPEN, tr("menu.openCosts"), true, None::<&str>)?;
    let keys_open = MenuItem::with_id(app, crate::keys::MENU_ID_OPEN, tr("menu.openKeys"), true, None::<&str>)?;
    let history_sep = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, "open-config", tr("menu.openConfig"), true, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload-config", tr("menu.reloadConfig"), true, None::<&str>)?;
    let welcome = MenuItem::with_id(app, crate::welcome::MENU_ID, tr("menu.welcome"), true, None::<&str>)?;
    let about = MenuItem::with_id(app, crate::about::MENU_ID, tr("menu.about"), true, None::<&str>)?;
    // Update notice (VERBA-10): only while a newer macOS release exists.
    let update = match crate::updates::available() {
        Some(a) => Some(MenuItem::with_id(
            app,
            crate::updates::MENU_ID,
            crate::i18n::tr_with("menu.updateAvailable", &[("version", &a.version)]),
            true,
            None::<&str>,
        )?),
        None => None,
    };
    let quit = MenuItem::with_id(app, "quit", tr("menu.quit"), true, None::<&str>)?;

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
            NoticeItem::Action { id, label } => MenuItem::with_id(app, *id, label, true, None::<&str>),
            NoticeItem::Info(text) => {
                MenuItem::with_id(app, format!("perm:info:{i}"), text, false, None::<&str>)
            }
        })
        .collect::<Result<_, _>>()?;
    let notice_sep = PredefinedMenuItem::separator(app)?;
    // VERBA-43: while tray changes cannot be saved, say so (and why) where the
    // user looks — notifications may be off. For an invalid or unreadable file
    // the checkmarks below also show defaults, not the user's values.
    let warning = current_config_warning();
    let config_blocked = match &warning {
        Some(label) => Some(MenuItem::with_id(app, MENU_ID_CONFIG_BLOCKED, label, true, None::<&str>)?),
        None => None,
    };
    *SHOWN_WARNING.lock().unwrap_or_else(|e| e.into_inner()) = Some(warning);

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
        &continuous as &dyn IsMenuItem<Wry>,
        &continuous_sep,
        &microphone,
        &transcription,
        &cleanup,
        &provider,
        &local_model,
        &cleanup_provider,
        &template,
        &activation,
        &ui_language,
        &sep,
        &history_open,
        &paste_last,
        &save_audio,
    ]);
    if let Some(item) = &costs_info {
        items.push(item);
    }
    items.extend([
        &costs_open as &dyn IsMenuItem<Wry>,
        &keys_open,
        &history_sep,
        &open,
        &reload,
    ]);
    if let Some(item) = &update {
        items.push(item);
    }
    items.extend([&welcome as &dyn IsMenuItem<Wry>, &about, &quit]);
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
    /// Select an input device by name (VERBA-63); `""` = system default.
    SetMicrophone(String),
    SetConfigKey { key: String, value: String },
    /// Open the System Settings privacy pane for a missing grant (menu id kept).
    OpenPrivacyPane(String),
    /// Restart Verba so a newly granted Input Monitoring reaches the event tap.
    Restart,
    /// Start or end a continuous dictation (VERBA-65).
    ToggleContinuous,
    /// Show the dictation history window.
    OpenHistory,
    /// Paste the last dictation again (VERBA-69).
    PasteLast,
    /// Flip the `history.saveAudio` bool.
    ToggleSaveAudio,
    /// Show the About panel (VERBA-49).
    About,
    /// Show the cost overview window (VERBA-51).
    OpenCosts,
    /// Show the API key window (VERBA-64).
    OpenKeys,
    /// Download the selected local whisper model (VERBA-17).
    DownloadModel,
    /// Cancel the running model download.
    CancelModelDownload,
    /// Open the release page of an available update (VERBA-10).
    OpenUpdate,
    /// Show the "Getting started" window (VERBA-10).
    OpenWelcome,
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
        MENU_ID_CONTINUOUS => Some(MenuAction::ToggleContinuous),
        MENU_ID_OPEN_HISTORY => Some(MenuAction::OpenHistory),
        MENU_ID_PASTE_LAST => Some(MenuAction::PasteLast),
        MENU_ID_TOGGLE_SAVE_AUDIO => Some(MenuAction::ToggleSaveAudio),
        crate::about::MENU_ID => Some(MenuAction::About),
        crate::costs::MENU_ID_OPEN => Some(MenuAction::OpenCosts),
        crate::keys::MENU_ID_OPEN => Some(MenuAction::OpenKeys),
        MENU_ID_MODEL_DOWNLOAD => Some(MenuAction::DownloadModel),
        MENU_ID_MODEL_CANCEL => Some(MenuAction::CancelModelDownload),
        MENU_ID_MIC_DEFAULT => Some(MenuAction::SetMicrophone(String::new())),
        crate::updates::MENU_ID => Some(MenuAction::OpenUpdate),
        crate::welcome::MENU_ID => Some(MenuAction::OpenWelcome),
        permissions::MENU_ID_OPEN_INPUT_MONITORING | permissions::MENU_ID_OPEN_ACCESSIBILITY => {
            Some(MenuAction::OpenPrivacyPane(id.to_string()))
        }
        _ => {
            if let Some(name) = id.strip_prefix("settmpl:") {
                Some(MenuAction::SetActiveTemplate(name.to_string()))
            } else if let Some(name) = id.strip_prefix(MENU_ID_MIC_PREFIX) {
                Some(MenuAction::SetMicrophone(name.to_string()))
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
        Some(MenuAction::ReloadConfig) => {
            // The user asks to start over: forget a remembered write failure.
            set_last_write_failure(None);
            rebuild_and_reload(app);
        }
        Some(MenuAction::OpenPrivacyPane(id)) => permissions::open_pane_for(app, &id),
        Some(MenuAction::Restart) => app.restart(),
        // The main WebView decides (start, stop, refuse) like for the hotkey.
        Some(MenuAction::ToggleContinuous) => {
            let _ = app.emit_to("main", "continuous:toggle", ());
        }
        Some(MenuAction::OpenHistory) => crate::history_cmd::open_window(app),
        // Same path as the shortcut: the main WebView checks that no dictation
        // runs and that the history is on, then calls `history_paste_last`,
        // whose paste waits for this menu to close (VERBA-59).
        Some(MenuAction::PasteLast) => {
            let _ = app.emit_to("main", "history:paste-last", ());
        }
        Some(MenuAction::About) => crate::about::open(app),
        Some(MenuAction::OpenCosts) => crate::costs::open_window(app),
        Some(MenuAction::OpenKeys) => crate::keys::open_window(app),
        Some(MenuAction::DownloadModel) => {
            let model = read_config_value(LOCAL_MODEL_KEY, crate::models::DEFAULT_MODEL);
            crate::models::start_download(app, &model);
        }
        Some(MenuAction::CancelModelDownload) => crate::models::cancel_download(),
        Some(MenuAction::OpenUpdate) => crate::updates::open_release_page(app),
        Some(MenuAction::OpenWelcome) => {
            crate::welcome::open_window(app);
        }
        Some(MenuAction::ToggleSaveAudio) => {
            let next = !read_config_bool(SAVE_AUDIO_KEY, false);
            write_or_notify(app, SAVE_AUDIO_KEY, serde_json::Value::Bool(next));
        }
        Some(MenuAction::SetActiveTemplate(name)) => {
            write_or_notify(app, "activeTemplate", serde_json::Value::String(name));
        }
        Some(MenuAction::SetMicrophone(name)) => {
            write_or_notify(app, crate::audio::AUDIO_DEVICE_KEY, serde_json::Value::String(name));
        }
        Some(MenuAction::SetConfigKey { key, value }) => {
            write_or_notify(app, &key, serde_json::Value::String(value));
        }
        None => {}
    }
}

/// Persists a config key, then rebuilds the menu and reloads the frontend.
///
/// On a refused or failed write (VERBA-43) the value is NOT persisted and the
/// file is left unchanged. The rebuilt menu then restores the old checkmark
/// (macOS flips a clicked `CheckMenuItem` itself) and shows the
/// `MENU_ID_CONFIG_BLOCKED` warning with the reason — the signal the user
/// reliably sees. A native notification is sent as well, best effort. No
/// `config:changed`: nothing changed on disk, and a frontend reload would only
/// add a second "syntax error" warning.
fn write_or_notify(app: &AppHandle, key: &str, value: serde_json::Value) {
    match write_config_key(key, value) {
        Ok(()) => {
            set_last_write_failure(None);
            rebuild_and_reload(app);
        }
        Err(e) => {
            eprintln!("[Verba] write_config_key failed for {key}: {e}");
            if e.reason == WriteRefusal::WriteFailed {
                set_last_write_failure(Some(e.reason));
            }
            let mut body = tr_with("menu.notSaved", &[("setting", &setting_title(key)), ("error", &e.to_string())]);
            if !rebuild_menu(app) {
                body.push_str(&tr("menu.menuMayBeStale"));
            }
            notify(app, &body);
        }
    }
}

/// A native notification, best effort. On macOS the plugin queues the banner
/// and reports success even when the user has turned Verba's notifications
/// off, so callers must not rely on it: the tray menu is the reliable channel.
fn notify(app: &AppHandle, body: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title("Verba").body(body).show() {
        eprintln!("[Verba] notification failed: {e}");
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
            // The installed menu is unknown now; let the poll try again.
            *SHOWN_WARNING.lock().unwrap_or_else(|e| e.into_inner()) = None;
            DEVICES_STALE.store(true, std::sync::atomic::Ordering::Relaxed);
            false
        }
    }
}

/// Ensures the config file exists (creating `{}` only if nothing is there —
/// never truncating an existing file, VERBA-43) and opens it. If it cannot be
/// opened (e.g. a symlink whose target is missing), says why and reveals it in
/// the Finder instead, so a click on the tray warning never does nothing.
fn open_config(app: &AppHandle) {
    let Some(path) = config_path() else { return };
    if let Err(e) = ensure_config_exists_at(&path) {
        eprintln!("[Verba] open-config: {e}");
        notify(app, &tr_with("menu.configCreateFailed", &[("error", &e.to_string())]));
        let _ = std::process::Command::new("open").arg("-R").arg(&path).status();
        return;
    }
    let opened = std::process::Command::new("open").arg(&path).status();
    if matches!(opened, Ok(status) if status.success()) {
        return;
    }
    let why = match (config_write_blocked(), opened) {
        (Some(e), _) => e.message,
        (None, Ok(status)) => format!("open beendet mit {status}"),
        (None, Err(e)) => e.to_string(),
    };
    eprintln!("[Verba] open-config: {} could not be opened: {why}", path.display());
    notify(app, &tr_with("menu.configOpenFailed", &[("path", &path.display().to_string()), ("error", &why)]));
    // Reveal the entry itself (also works for a dangling symlink), else its folder.
    let revealed = std::process::Command::new("open").arg("-R").arg(&path).status();
    if !matches!(revealed, Ok(status) if status.success()) {
        if let Some(dir) = path.parent() {
            let _ = std::process::Command::new("open").arg(dir).status();
        }
    }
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
    fn parses_the_continuous_id() {
        assert_eq!(parse_menu_id(MENU_ID_CONTINUOUS), Some(MenuAction::ToggleContinuous));
        assert_eq!(parse_menu_id(MENU_ID_PASTE_LAST), Some(MenuAction::PasteLast));
        assert!(!MENU_ID_CONTINUOUS.starts_with("set"));
        // Both labels exist in both languages (they are not literal `tr("…")` calls).
        for lang in [crate::i18n::Lang::De, crate::i18n::Lang::En] {
            for key in ["menu.continuousStart", "menu.continuousStop"] {
                assert_ne!(crate::i18n::tr_in(lang, key), key, "{key} missing");
            }
        }
    }

    #[test]
    fn parses_the_cost_ids() {
        assert_eq!(parse_menu_id(crate::costs::MENU_ID_OPEN), Some(MenuAction::OpenCosts));
        assert_eq!(parse_menu_id(crate::keys::MENU_ID_OPEN), Some(MenuAction::OpenKeys));
        // The disabled info line never triggers an action.
        assert_eq!(parse_menu_id(crate::costs::MENU_ID_INFO), None);
    }

    #[test]
    fn the_tray_shows_the_providers_like_the_frontend_resolves_them() {
        assert_eq!(provider_shown(&StringSetting::Missing, "claude"), "claude");
        assert_eq!(provider_shown(&StringSetting::Str(" local ".into()), "claude"), "local");
        assert_eq!(provider_shown(&StringSetting::Str("lokal".into()), "claude"), "lokal");
        // Invalid matches no entry: no checkmark on Claude for a value the frontend refuses.
        let shown = provider_shown(&StringSetting::Invalid, "claude");
        assert!(CLEANUP_PROVIDERS.iter().all(|(_, v, _)| *v != shown));
        // The same for the transcription (VERBA-96).
        assert_eq!(provider_shown(&StringSetting::Missing, "deepgram"), "deepgram");
        let shown = provider_shown(&StringSetting::Invalid, "deepgram");
        assert!(PROVIDERS.iter().all(|(_, v, _)| *v != shown));
    }

    #[test]
    fn the_cleanup_provider_can_be_selected() {
        assert_eq!(
            parse_menu_id("set:cleanup.provider:local"),
            Some(MenuAction::SetConfigKey { key: "cleanup.provider".to_string(), value: "local".to_string() })
        );
        assert!(CLEANUP_PROVIDERS.iter().any(|(_, v, _)| *v == "claude"));
        assert!(CLEANUP_PROVIDERS.iter().any(|(_, v, _)| *v == "local"));
    }

    #[test]
    fn the_default_cleanup_model_mirrors_core() {
        let core = include_str!("../../../../packages/core/src/config.ts");
        assert!(
            core.contains(&format!("DEFAULT_LOCAL_CLEANUP_MODEL = '{DEFAULT_CLEANUP_LOCAL_MODEL}'")),
            "menu.rs must mirror core's DEFAULT_LOCAL_CLEANUP_MODEL"
        );
    }

    #[test]
    fn parses_the_local_model_ids() {
        assert_eq!(parse_menu_id(MENU_ID_MODEL_DOWNLOAD), Some(MenuAction::DownloadModel));
        assert_eq!(parse_menu_id(MENU_ID_MODEL_CANCEL), Some(MenuAction::CancelModelDownload));
        assert_eq!(
            parse_menu_id("set:transcription.localModel:large-v3-turbo"),
            Some(MenuAction::SetConfigKey {
                key: "transcription.localModel".to_string(),
                value: "large-v3-turbo".to_string(),
            })
        );
        assert_eq!(
            parse_menu_id("set:transcription.provider:local"),
            Some(MenuAction::SetConfigKey { key: "transcription.provider".to_string(), value: "local".to_string() })
        );
    }

    #[test]
    fn the_local_provider_can_be_selected() {
        assert!(PROVIDERS.iter().any(|(_, value, enabled)| *value == "local" && *enabled));
    }

    #[test]
    fn parses_the_fixed_command_ids() {
        assert_eq!(parse_menu_id("quit"), Some(MenuAction::Quit));
        assert_eq!(parse_menu_id("open-config"), Some(MenuAction::OpenConfig));
        assert_eq!(parse_menu_id("reload-config"), Some(MenuAction::ReloadConfig));
        assert_eq!(parse_menu_id("about"), Some(MenuAction::About));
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
    fn the_config_warning_names_the_file_and_the_reason() {
        let home = Path::new("/Users/me");
        assert_eq!(
            config_blocked_label(Path::new("/Users/me/.config/verba/config.json"), Some(home), WriteRefusal::InvalidJson),
            "⚠ ~/.config/verba/config.json: ungültiges JSON – Tray-Änderungen werden nicht gespeichert (öffnen…)"
        );
        let other = config_blocked_label(Path::new("/xdg/verba/config.json"), Some(home), WriteRefusal::ReadOnly);
        assert!(other.contains("/xdg/verba/config.json: schreibgeschützt"), "{other}");
        let no_home = config_blocked_label(Path::new("/xdg/verba/config.json"), None, WriteRefusal::DanglingSymlink);
        assert!(no_home.contains("/xdg/verba/config.json: Symlink-Ziel fehlt"), "{no_home}");
    }

    #[test]
    fn a_live_refusal_wins_over_a_remembered_write_failure() {
        assert_eq!(warning_reason(None, None), None);
        assert_eq!(warning_reason(None, Some(WriteRefusal::WriteFailed)), Some(WriteRefusal::WriteFailed));
        assert_eq!(
            warning_reason(Some(WriteRefusal::InvalidJson), Some(WriteRefusal::WriteFailed)),
            Some(WriteRefusal::InvalidJson)
        );
        assert_eq!(warning_reason(Some(WriteRefusal::ReadOnly), None), Some(WriteRefusal::ReadOnly));
    }

    #[test]
    fn notifications_name_settings_by_their_menu_title() {
        assert_eq!(setting_title("language"), "Cleanup-Sprache");
        assert_eq!(setting_title("transcription.language"), "Transkriptionssprache");
        assert_eq!(setting_title(SAVE_AUDIO_KEY), "Audio in Historie speichern");
        assert_eq!(setting_title("unknown.key"), "unknown.key");
    }

    #[test]
    fn parses_the_microphone_ids_and_keeps_colons_in_device_names() {
        assert_eq!(parse_menu_id("setmic:MacBook Pro Microphone"), Some(MenuAction::SetMicrophone("MacBook Pro Microphone".into())));
        assert_eq!(parse_menu_id("setmic:USB: Mic 2"), Some(MenuAction::SetMicrophone("USB: Mic 2".into())));
        assert_eq!(parse_menu_id(MENU_ID_MIC_DEFAULT), Some(MenuAction::SetMicrophone(String::new())));
        // Info lines never trigger an action.
        assert_eq!(parse_menu_id("mic:unavailable"), None);
        assert_eq!(parse_menu_id("mic:none"), None);
        assert!(!MENU_ID_MIC_DEFAULT.starts_with("set"));
        assert_eq!(setting_title(crate::audio::AUDIO_DEVICE_KEY), "Mikrofon");
    }

    fn ok(names: &[&str]) -> Result<Vec<String>, String> {
        Ok(names.iter().map(|n| n.to_string()).collect())
    }

    #[test]
    fn the_microphone_menu_checks_the_configured_device() {
        let devices = ok(&["MacBook Pro Microphone", "USB: Mic"]);
        let checked = |(entries, _): (Vec<MicEntry>, bool)| -> Vec<String> {
            entries.iter().filter(|e| e.2).map(|e| e.0.clone()).collect()
        };
        assert_eq!(checked(microphone_entries(&devices, "")), vec![MENU_ID_MIC_DEFAULT]);
        assert_eq!(checked(microphone_entries(&devices, "  ")), vec![MENU_ID_MIC_DEFAULT]);
        assert_eq!(checked(microphone_entries(&devices, " USB: Mic ")), vec!["setmic:USB: Mic"]);
        // Every id is parsed back to the device it names.
        for (id, label, _, enabled) in microphone_entries(&devices, "").0 {
            if id.starts_with(MENU_ID_MIC_PREFIX) {
                assert!(enabled);
                assert_eq!(parse_menu_id(&id), Some(MenuAction::SetMicrophone(label)));
            }
        }
        // Names equal after trimming: only the one the recording takes is checked.
        assert_eq!(checked(microphone_entries(&ok(&["Mic", "Mic "]), "Mic")), vec!["setmic:Mic"]);
    }

    #[test]
    fn the_checkmark_and_the_recording_use_the_same_rule() {
        for (names, raw) in [(ok(&["USB: Mic"]), " USB: Mic "), (ok(&["Mic "]), "Mic"), (ok(&["Mac"]), "AirPods")] {
            let (entries, missing) = microphone_entries(&names, raw);
            let list = names.as_ref().unwrap();
            let found = crate::audio::pick_device(list, crate::audio::wanted_device(raw).unwrap()).is_some();
            assert_eq!(missing, !found, "{raw:?}");
            assert_eq!(entries.iter().any(|e| e.0 == "mic:unavailable"), !found, "{raw:?}");
        }
    }

    #[test]
    fn a_missing_configured_microphone_stays_visible() {
        let (entries, missing) = microphone_entries(&ok(&["MacBook Pro Microphone"]), "AirPods Pro");
        assert!(missing, "the submenu title warns");
        let last = entries.last().unwrap();
        assert_eq!(last.1, "AirPods Pro (nicht verbunden)");
        assert!(last.2 && !last.3, "checked and disabled");
        assert_eq!(parse_menu_id(&last.0), None);
        // The default is not checked: the user chose a device, Verba falls back.
        assert!(!entries[0].2);
        // No devices at all: a disabled hint.
        let (none, _) = microphone_entries(&ok(&[]), "");
        assert!(none.iter().any(|e| e.0 == "mic:none" && !e.3));
        assert_ne!(tr("menu.microphoneMissing"), tr("menu.microphone"));
    }

    #[test]
    fn a_failed_listing_blames_no_device() {
        let (entries, missing) = microphone_entries(&Err("CoreAudio".into()), "AirPods");
        assert!(!missing);
        let ids: Vec<&str> = entries.iter().map(|e| e.0.as_str()).collect();
        assert_eq!(ids, vec![MENU_ID_MIC_DEFAULT, "mic:failed"]);
        assert!(!entries[1].3);
        assert_eq!(parse_menu_id("mic:failed"), None);
    }

    #[test]
    fn the_poll_rebuilds_only_for_a_real_device_change() {
        let shown: Result<Vec<String>, ()> = Ok(vec!["Mac".into()]);
        let failed: Result<Vec<String>, String> = Err("CoreAudio".into());
        // No menu yet, or a failed listing: never a change.
        assert!(!devices_changed(None, &ok(&["Mac"]), false));
        assert!(!devices_changed(Some(&shown), &failed, false));
        assert!(!devices_changed(Some(&shown), &failed, true));
        assert!(!devices_changed(Some(&shown), &ok(&["Mac"]), false));
        assert!(devices_changed(Some(&shown), &ok(&["Mac", "USB"]), false));
        assert!(devices_changed(Some(&shown), &ok(&[]), false));
        // A failed rebuild or a menu that showed a failed listing: retry.
        assert!(devices_changed(Some(&shown), &ok(&["Mac"]), true));
        assert!(devices_changed(Some(&Err(())), &ok(&["Mac"]), false));
    }

    #[test]
    fn returns_none_for_unknown_or_malformed_ids() {
        assert_eq!(parse_menu_id(crate::updates::MENU_ID), Some(MenuAction::OpenUpdate));
        assert_eq!(parse_menu_id(crate::welcome::MENU_ID), Some(MenuAction::OpenWelcome));
        assert_eq!(parse_menu_id("bogus"), None);
        // `set:` with no value separator is malformed and ignored.
        assert_eq!(parse_menu_id("set:novalue"), None);
        // The config warning entry opens the file.
        assert_eq!(parse_menu_id(MENU_ID_CONFIG_BLOCKED), Some(MenuAction::OpenConfig));
    }
}
