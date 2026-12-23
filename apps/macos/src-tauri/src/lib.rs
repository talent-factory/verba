mod about;
mod activation;
mod audio;
// Used by build.rs (via #[path]); compiled here only for its tests.
#[cfg(test)]
mod build_stamp;
mod cancel;
mod config;
mod context_hints;
mod costs;
mod deliver;
mod detect;
mod env;
mod focus;
mod fsutil;
mod grepai;
mod heartbeat;
/// Public: the read-only `HistoryReader` is the contract for external readers
/// (VERBA-14 MCP server).
pub mod history;
mod history_cmd;
mod http;
mod i18n;
mod keys;
mod hud;
mod mcp_host;
mod menu;
mod menu_shortcut;
mod models;
mod ollama;
mod paste;
mod paste_last;
mod permissions;
mod project_glossary;
mod secret;
mod selection;
mod store;
mod streaming;
mod tap_liveness;
mod transcribe;
mod tray;
mod updates;
mod welcome;
mod whisper_local;

use tauri::tray::TrayIconBuilder;
use tauri::Manager;

use audio::CaptureState;

/// Disables macOS **App Nap** for the whole process lifetime.
///
/// Verba is an Accessory (menu-bar, no-Dock) app whose main WebView window stays
/// hidden. Once recording stops, the app is neither visible nor playing audio,
/// so macOS naps the process — throttling the hidden WebView's JS event loop and
/// timer/IPC delivery. The dictation flow (transcribe → cleanup → paste) runs in
/// that WebView, so a napped process stalls at "Transcribing…"/"Processing…":
/// the native Rust command returns, but its IPC response isn't delivered to JS
/// until some event (e.g. a hotkey press) wakes the run loop — which is why the
/// flow appears to need a second hotkey press to finish.
///
/// The exempting activity option is `UserInitiatedAllowingIdleSystemSleep`: it
/// tells the system this is user-initiated work, so App Nap and timer throttling
/// are disabled, while normal idle *system* sleep is still allowed (the Mac can
/// sleep per the user's Energy Saver settings). `NSActivityBackground`, used
/// before, does NOT prevent App Nap — per Apple it is the discretionary /
/// maintenance priority band that App Nap is explicitly *allowed* to defer; it
/// only disabled sudden/automatic termination, so the stall kept recurring
/// intermittently. The token must stay retained for the app lifetime (dropping
/// it re-enables App Nap), so it is intentionally leaked.
#[cfg(target_os = "macos")]
fn disable_app_nap() {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    let info = NSProcessInfo::processInfo();
    let reason = NSString::from_str("Verba keeps the hidden dictation WebView responsive");
    let token = info.beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
        &reason,
    );
    // Retain for the whole app lifetime — dropping the token re-enables App Nap.
    std::mem::forget(token);
}

/// Builds and runs the Verba menu-bar app.
///
/// Tray (menu-bar) app with the global-shortcut + notification plugins. The
/// hotkey handler is registered from the frontend (`src/main.ts`). M2 adds the
/// capture/secret/store commands; M3 adds Accessibility onboarding and native
/// Deepgram transcription (`@deepgram/sdk` refuses to run in a browser
/// context; see `transcribe.rs`). Paste itself is a separate follow-up.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .manage(CaptureState::default())
        // Continuous dictation session (VERBA-65, see streaming.rs).
        .manage(streaming::ContinuousState::default())
        // Registry of in-flight cancellable native HTTP requests (TF-521):
        // `anthropic_fetch`(`_stream`)/`deepgram_transcribe` register a token here and
        // `cancel_request` cancels it when the frontend aborts. See cancel.rs.
        .manage(cancel::CancelRegistry::default())
        // Shared flag driving the run-loop heartbeat (see heartbeat.rs): the
        // frontend flips it around the transcribe/cleanup/deliver flow.
        .manage(heartbeat::DictationActive::default())
        // Input Monitoring / Accessibility grants, checked passively at startup
        // and re-polled; drives the tray permission notice (see permissions.rs).
        .manage(permissions::PermissionState::new(permissions::check()))
        // Target app of a re-insert from the history window (VERBA-13).
        .manage(history_cmd::HistoryWindowState::default())
        // The history window is created once (tauri.conf.json) and only ever
        // hidden: closing it hands focus back to the app it was opened from.
        .on_window_event(|window, event| {
            if window.label() == history_cmd::WINDOW {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(history_cmd::close_window(app));
                }
            }
            // Same for the "Getting started" window (VERBA-10).
            if window.label() == welcome::WINDOW {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(welcome::close_window(app));
                }
            }
            // Same for the cost overview window (VERBA-51).
            if window.label() == costs::WINDOW {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(costs::close_window(app));
                }
            }
            // Same for the API key window (VERBA-64).
            if window.label() == keys::WINDOW {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(keys::close_window(app));
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            i18n::ui_language,
            audio::start_capture,
            audio::stop_capture,
            cancel::cancel_request,
            config::read_config,
            costs::costs_publish,
            costs::costs_snapshot,
            costs::costs_reset,
            costs::costs_close,
            deliver::herdr_send,
            env::env_var,
            focus::frontmost_app_pid,
            focus::restore_focus,
            grepai::grepai_search,
            heartbeat::set_dictation_active,
            keys::keys_status,
            keys::keys_set,
            keys::keys_delete,
            keys::keys_close,
            history_cmd::frontmost_app_info,
            history_cmd::history_insert,
            history_cmd::history_search,
            history_cmd::history_delete,
            history_cmd::history_prune,
            history_cmd::history_clear,
            history_cmd::history_delete_audio,
            history_cmd::history_copy,
            history_cmd::history_reinsert,
            paste_last::history_paste_last,
            history_cmd::history_close,
            history_cmd::history_target_app,
            history_cmd::discard_capture,
            http::anthropic_fetch,
            http::anthropic_fetch_stream,
            ollama::ollama_request,
            hud::set_hud_state,
            hud::set_hud_message,
            menu_shortcut::open_tray_menu,
            menu_shortcut::set_menu_shortcut,
            paste::has_accessibility_permission,
            paste::open_accessibility_settings,
            paste::paste_text,
            paste::press_enter,
            detect::detect_surface,
            detect::detect_target,
            context_hints::context_hints,
            project_glossary::project_glossary,
            selection::selected_text,
            secret::secret_get,
            secret::secret_set,
            secret::secret_delete,
            store::kv_load,
            store::kv_set,
            streaming::continuous_start,
            streaming::continuous_stop,
            streaming::continuous_cancel,
            streaming::continuous_hold_text,
            streaming::continuous_frontmost_pid,
            transcribe::deepgram_transcribe,
            models::whisper_model_status,
            whisper_local::whisper_transcribe,
            whisper_local::whisper_preload,
            tray::set_tray_state,
            welcome::welcome_status,
            welcome::welcome_open_settings,
            welcome::welcome_restart,
            welcome::welcome_close,
        ])
        .setup(|app| {
            // Interface language first (VERBA-50): the event tap below may
            // already report an error in it.
            i18n::refresh();
            eprintln!("[Verba] {}", about::current_version_line());
            // Menu-bar-only app: no Dock icon (macOS "accessory" activation).
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Keep App Nap from throttling the hidden WebView (see fn docs) — the
            // dictation flow otherwise stalls at "Transcribing…"/"Processing…".
            #[cfg(target_os = "macos")]
            disable_app_nap();

            // Esc that closes an open tray menu (also one opened by a click) must
            // not discard a running recording (VERBA-47).
            #[cfg(target_os = "macos")]
            menu_shortcut::install_menu_tracking_observers();

            // Push-to-Talk-Event-Tap (rechts-Cmd → insert, rechts-Option → submit)
            // auf eigenem CFRunLoop-Thread; UAT-verifiziert (Task 8).
            #[cfg(target_os = "macos")]
            activation::start(app.handle().clone());

            // Run-loop heartbeat: keeps the hidden WebView's IPC responsive during
            // the transcribe/cleanup/deliver flow so it doesn't stall at
            // "Verarbeite mit Claude…" until a key press (see heartbeat.rs).
            let dictation_active = app.state::<heartbeat::DictationActive>().0.clone();
            heartbeat::start(app.handle().clone(), dictation_active);

            // Dictation history (VERBA-13): SQLite in the app data dir. A failure
            // to open it disables history only; the app still starts.
            app.manage(history::HistoryState::open(app.path().app_data_dir().ok()));
            // Whisper models for offline transcription (VERBA-17), in the app
            // data dir as well; needed before the tray lists them.
            models::init(app.path().app_data_dir().ok());

            let menu = menu::build_settings_menu(app.handle())?;

            let icon = app
                .default_window_icon()
                .cloned()
                .expect("a default window icon is configured in tauri.conf.json");

            let _tray = TrayIconBuilder::with_id("verba-tray")
                .icon(icon)
                .menu(&menu)
                .tooltip("Verba")
                .on_menu_event(|app, event| menu::handle_menu_event(app, event.id.as_ref()))
                .build(app)?;

            // Surface a missing Input Monitoring / Accessibility grant in the tray
            // ("⚠" title + tooltip; the menu already carries the notice entries)
            // and keep re-checking so it clears once the user grants access.
            permissions::report_startup(app.handle());
            permissions::start_polling(app.handle().clone());

            // MCP server (VERBA-14): with `mcp.autoStart: true` start verba-mcp
            // --http as a child on its own thread (keys over stdin; see mcp_host.rs).
            mcp_host::start(app.handle().clone());
            // Update notice (VERBA-10): background check for a newer macOS
            // release; tray entry only, never downloads anything.
            updates::start(app.handle().clone());
            // First launch (VERBA-10): explain the three macOS permissions once.
            welcome::show_on_first_launch(app.handle());

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Verba application");
}
