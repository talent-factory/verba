//! Startup + periodic check of the two TCC grants Verba depends on, and the
//! tray notice shown while one is missing (VERBA-36).
//!
//! - **Input Monitoring** (`Privacy_ListenEvent`) — the passive push-to-talk
//!   `CGEventTap` in `activation.rs`. Without it, newer macOS versions often
//!   still *create* the tap but never deliver events, so PTT is silently dead.
//! - **Accessibility** (`Privacy_Accessibility`) — the synthetic ⌘V in
//!   `paste.rs`.
//!
//! Both checks are passive (`CGPreflightListenEventAccess`, `AXIsProcessTrusted`)
//! and never trigger the system's own permission prompt. The notice lives in
//! the tray (top menu entries + "⚠" title + tooltip suffix) because system
//! notification banners are often invisible for Verba (notification permission
//! off, dev binary). Nothing here shows or focuses a window, so the dictation
//! flow's ⌘V is unaffected.
//!
//! A third case (VERBA-38): the grant is reported but the push-to-talk tap
//! receives nothing (`tap_liveness.rs`); it feeds the same notice.
//!
//! The text/menu derivation is pure ([`notice_items`], [`decorate_tray`]) and
//! unit-tested; the FFI checks and the polling thread are UAT-verified on a
//! machine with the grants (the VERBA-38 part via the `tap-silent` simulation).

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Emitter, Manager};

use crate::paste::{has_accessibility_permission, open_settings_url, ACCESSIBILITY_SETTINGS_URL};
use crate::tap_liveness::{LivenessTracker, Sample, TapVerdict};

/// System Settings → Privacy & Security → Input Monitoring.
pub(crate) const INPUT_MONITORING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";

/// How often the grants are re-checked so the notice disappears (or turns into
/// a restart prompt) after the user grants access, without an app restart.
const POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Debug-only override to show the notice on a machine that has the grants
/// (a dev binary launched from a terminal inherits the terminal's TCC grants).
/// Values: `input`, `accessibility`, `all`, and `tap-silent` (freezes the PTT
/// tap's event counter so the VERBA-38 liveness notice appears after a few
/// real modifier presses). Ignored in release builds.
const SIMULATE_ENV: &str = "VERBA_SIMULATE_MISSING_PERMISSIONS";

// Menu item ids (handled in `menu.rs`).
pub(crate) const MENU_ID_OPEN_INPUT_MONITORING: &str = "perm:open:input-monitoring";
pub(crate) const MENU_ID_OPEN_ACCESSIBILITY: &str = "perm:open:accessibility";
pub(crate) const MENU_ID_RESTART: &str = "perm:restart";

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    /// Passive Input-Monitoring check (macOS 10.15+). Unlike
    /// `CGRequestListenEventAccess`, it never shows the system prompt.
    fn CGPreflightListenEventAccess() -> bool;
}

/// Current state of the two grants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PermissionStatus {
    pub input_monitoring: bool,
    pub accessibility: bool,
}

/// What the notice is derived from: the current grants plus whether Input
/// Monitoring was already granted when the event tap was installed at startup.
/// A tap installed without the grant may stay dead after a later grant, so in
/// that case the notice asks for a restart instead of disappearing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PermissionView {
    pub status: PermissionStatus,
    pub input_monitoring_at_start: bool,
    /// Raw liveness verdict (VERBA-38, see `tap_liveness.rs`): the PTT tap
    /// receives no `flagsChanged` events although the HID system saw modifier
    /// presses, or the tap could not be installed. Read it through
    /// [`PermissionView::ptt_tap`], which applies the applicability gate.
    pub ptt_tap_raw: TapVerdict,
}

impl PermissionView {
    fn restart_needed(self) -> bool {
        self.status.input_monitoring && !self.input_monitoring_at_start
    }

    /// Only meaningful while Input Monitoring is granted and was at launch;
    /// otherwise the missing-grant / restart notice already covers PTT.
    fn ptt_tap(self) -> TapVerdict {
        if ptt_check_applicable(self.status, self.input_monitoring_at_start) {
            self.ptt_tap_raw
        } else {
            TapVerdict::Ok
        }
    }

    fn needs_attention(self) -> bool {
        !self.status.input_monitoring
            || !self.status.accessibility
            || self.restart_needed()
            || self.ptt_tap() != TapVerdict::Ok
    }
}

/// The PTT liveness check (VERBA-38) only applies while Input Monitoring is
/// granted now *and* was at launch; otherwise the VERBA-36 missing-grant or
/// restart notice already covers push-to-talk. Single source for both the
/// sampler and [`PermissionView::ptt_tap`].
pub(crate) fn ptt_check_applicable(status: PermissionStatus, input_monitoring_at_start: bool) -> bool {
    status.input_monitoring && input_monitoring_at_start
}

/// One tray-menu line of the notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NoticeItem {
    /// Clickable entry with a menu id handled by `menu.rs`.
    Action { id: &'static str, label: &'static str },
    /// Disabled (greyed) explanatory line.
    Info(&'static str),
}

/// The notice entries for the top of the tray menu; empty when all is well.
pub(crate) fn notice_items(view: PermissionView) -> Vec<NoticeItem> {
    let mut items = Vec::new();
    let s = view.status;
    if !s.input_monitoring {
        items.push(NoticeItem::Action {
            id: MENU_ID_OPEN_INPUT_MONITORING,
            label: "⚠ Eingabeüberwachung fehlt – Einstellungen öffnen…",
        });
    }
    if !s.accessibility {
        items.push(NoticeItem::Action {
            id: MENU_ID_OPEN_ACCESSIBILITY,
            label: "⚠ Bedienungshilfen fehlen – Einstellungen öffnen…",
        });
    }
    if !s.input_monitoring || !s.accessibility {
        items.push(NoticeItem::Info(
            "Nach macOS-Update: Verba in der Liste mit «–» entfernen,",
        ));
        // A restart is only needed for Input Monitoring (the event tap is
        // installed once at launch); Accessibility is re-checked on every paste.
        items.push(NoticeItem::Info(if s.input_monitoring {
            "mit «+» neu hinzufügen."
        } else {
            "mit «+» neu hinzufügen, dann Verba neu starten."
        }));
        // Launching the binary directly from a terminal makes macOS check the
        // terminal app's grants instead of Verba's.
        items.push(NoticeItem::Info(
            "Direkt aus dem Terminal gestartet? Dann zählt die Freigabe des Terminals –",
        ));
        items.push(NoticeItem::Info("Verba stattdessen mit «open -a Verba» starten."));
    }
    if !s.input_monitoring {
        items.push(NoticeItem::Info("Push-to-Talk ist aus – Ausweg: Ctrl+Alt+D (Start/Stopp)."));
    }
    if !s.accessibility {
        items.push(NoticeItem::Info("Ohne Bedienungshilfen kann Verba nicht einfügen."));
    }
    if view.restart_needed() {
        items.push(NoticeItem::Action {
            id: MENU_ID_RESTART,
            label: "⚠ Eingabeüberwachung erteilt – Verba neu starten",
        });
    }
    match view.ptt_tap() {
        TapVerdict::Ok => {}
        TapVerdict::Silent => {
            // TCC says "granted", yet the tap stays deaf (typically after a macOS
            // update): re-adding the grant and restarting is the expected remedy.
            items.push(NoticeItem::Action {
                id: MENU_ID_OPEN_INPUT_MONITORING,
                label: "⚠ Push-to-Talk empfängt keine Tastatur-Events – Einstellungen öffnen…",
            });
            items.push(NoticeItem::Info(
                "Eingabeüberwachung: Verba mit «–» entfernen, mit «+» neu hinzufügen,",
            ));
            items.push(NoticeItem::Info("dann Verba neu starten. Ausweg: Ctrl+Alt+D (Start/Stopp)."));
            items.push(NoticeItem::Action { id: MENU_ID_RESTART, label: "Verba neu starten" });
        }
        TapVerdict::Failed => {
            // The tap could not be created or its thread ended: a restart is the
            // first step; the grant is only a suspect if that does not help.
            items.push(NoticeItem::Action {
                id: MENU_ID_RESTART,
                label: "⚠ Push-to-Talk konnte nicht gestartet werden – Verba neu starten",
            });
            items.push(NoticeItem::Info(
                "Hilft das nicht: Verba in der Eingabeüberwachung mit «–» entfernen, «+» neu hinzufügen.",
            ));
            items.push(NoticeItem::Action {
                id: MENU_ID_OPEN_INPUT_MONITORING,
                label: "Eingabeüberwachung öffnen…",
            });
            items.push(NoticeItem::Info("Ausweg: Ctrl+Alt+D (Start/Stopp)."));
        }
    }
    items
}

/// Short warning appended to the tray tooltip; `None` when all is well.
pub(crate) fn tooltip_warning(view: PermissionView) -> Option<String> {
    let s = view.status;
    let mut parts: Vec<&str> = Vec::new();
    if !s.input_monitoring {
        parts.push("Eingabeüberwachung fehlt (Push-to-Talk aus, Ctrl+Alt+D geht)");
    }
    if !s.accessibility {
        parts.push("Bedienungshilfen fehlen (Einfügen geht nicht)");
    }
    if view.restart_needed() {
        parts.push("Verba neu starten, damit Push-to-Talk greift");
    }
    match view.ptt_tap() {
        TapVerdict::Ok => {}
        TapVerdict::Silent => parts.push("Push-to-Talk empfängt keine Tastatur-Events (Ctrl+Alt+D geht)"),
        TapVerdict::Failed => parts.push("Push-to-Talk konnte nicht gestartet werden (Ctrl+Alt+D geht)"),
    }
    if parts.is_empty() {
        None
    } else {
        Some(format!("⚠ {} – Details im Menü", parts.join("; ")))
    }
}

/// Combines the frontend's state tooltip/title (from `statePresentation.ts`)
/// with the permission warning: "⚠" prefixed to the menu-bar title and the
/// warning appended to the tooltip. Unchanged when all is well.
pub(crate) fn decorate_tray(base_tooltip: &str, base_title: &str, view: PermissionView) -> (String, String) {
    if !view.needs_attention() {
        return (base_tooltip.to_string(), base_title.to_string());
    }
    let tooltip = match tooltip_warning(view) {
        Some(w) => format!("{base_tooltip}\n{w}"),
        None => base_tooltip.to_string(),
    };
    let title = if base_title.is_empty() {
        "⚠".to_string()
    } else {
        format!("⚠ {base_title}")
    };
    (tooltip, title)
}

/// Applies the debug simulation override to a real status.
fn apply_simulation(status: PermissionStatus, value: Option<&str>) -> PermissionStatus {
    match value.map(str::trim) {
        Some("input") => PermissionStatus { input_monitoring: false, ..status },
        Some("accessibility") => PermissionStatus { accessibility: false, ..status },
        Some("all") | Some("1") => PermissionStatus { input_monitoring: false, accessibility: false },
        _ => status,
    }
}

/// Reads both grants passively (never prompts).
pub(crate) fn check() -> PermissionStatus {
    let real = PermissionStatus {
        input_monitoring: unsafe { CGPreflightListenEventAccess() },
        accessibility: has_accessibility_permission(),
    };
    if cfg!(debug_assertions) {
        apply_simulation(real, std::env::var(SIMULATE_ENV).ok().as_deref())
    } else {
        real
    }
}

/// Opens the System Settings pane for a notice menu id. A failure is emitted as
/// `config:error` (relayed to a notification by `main.ts`), because `eprintln!`
/// is invisible in a bundled `.app` and the click would otherwise do nothing.
pub(crate) fn open_pane_for(app: &AppHandle, id: &str) {
    let url = match id {
        MENU_ID_OPEN_INPUT_MONITORING => INPUT_MONITORING_SETTINGS_URL,
        MENU_ID_OPEN_ACCESSIBILITY => ACCESSIBILITY_SETTINGS_URL,
        _ => return,
    };
    if let Err(e) = open_settings_url(url) {
        eprintln!("[Verba] Could not open System Settings ({url}): {e}");
        let _ = app.emit(
            "config:error",
            format!("Could not open System Settings: {e}. Open Privacy & Security manually."),
        );
    }
}

struct Inner {
    view: PermissionView,
    base_tooltip: String,
    base_title: String,
    /// The tray menu does not yet reflect `view` (a rebuild after a status
    /// change failed); the poller retries until a rebuild succeeds.
    menu_stale: bool,
}

/// Managed state: the last checked grants plus the frontend's latest
/// tooltip/title, so a permission change can re-decorate the tray without
/// waiting for the next dictation-state update.
pub(crate) struct PermissionState(Mutex<Inner>);

impl PermissionState {
    pub(crate) fn new(initial: PermissionStatus) -> Self {
        Self(Mutex::new(Inner {
            view: PermissionView {
                status: initial,
                input_monitoring_at_start: initial.input_monitoring,
                ptt_tap_raw: TapVerdict::Ok,
            },
            base_tooltip: "Verba".to_string(),
            base_title: String::new(),
            menu_stale: false,
        }))
    }

    /// Poison-tolerant lock: the data is plain values that stay consistent even
    /// if a holder panicked, and a panic in the poller thread must not take the
    /// main thread (`set_tray_state`, menu build) down with it.
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn view(&self) -> PermissionView {
        self.lock().view
    }

    /// Stores the frontend's latest tooltip/title (from `set_tray_state`).
    pub(crate) fn set_base(&self, tooltip: &str, title: &str) {
        let mut inner = self.lock();
        inner.base_tooltip = tooltip.to_string();
        inner.base_title = title.to_string();
    }

    /// The decorated tooltip/title for the *current* base and grants. Always
    /// read at write time (see [`apply_tray_text`]), never cached across a
    /// thread hop, so a write can't resurrect an outdated base or status.
    pub(crate) fn tray_text(&self) -> (String, String) {
        let inner = self.lock();
        decorate_tray(&inner.base_tooltip, &inner.base_title, inner.view)
    }

    /// Records a fresh status; returns whether it changed. A change marks the
    /// menu stale until [`Self::menu_rebuilt`] confirms a successful rebuild.
    fn update(&self, status: PermissionStatus) -> bool {
        let mut inner = self.lock();
        if inner.view.status == status {
            return false;
        }
        inner.view.status = status;
        inner.menu_stale = true;
        true
    }

    /// Records the PTT tap liveness verdict (VERBA-38); returns whether it
    /// changed. Like a status change, a change marks the menu stale.
    fn update_ptt_tap(&self, verdict: TapVerdict) -> bool {
        let mut inner = self.lock();
        if inner.view.ptt_tap_raw == verdict {
            return false;
        }
        inner.view.ptt_tap_raw = verdict;
        inner.menu_stale = true;
        true
    }

    /// Records a poll result; returns whether the tray must be redrawn — on a
    /// grant or tap-liveness change, or while an earlier rebuild is still
    /// outstanding.
    fn poll(&self, status: PermissionStatus, ptt_tap: TapVerdict) -> bool {
        self.update(status);
        self.update_ptt_tap(ptt_tap);
        self.lock().menu_stale
    }

    /// Marks the menu as up to date after a successful rebuild.
    fn menu_rebuilt(&self) {
        self.lock().menu_stale = false;
    }
}

/// Writes the decorated tooltip/title to the tray (best-effort; no tray yet →
/// no-op). **Must run on the main thread.** All tray-text writers (the
/// `set_tray_state` command, which Tauri runs on the main thread as a sync
/// command, and the poller via [`schedule_tray_text`]) go through here, so the
/// writes are serialized on the main thread and each one reads the latest state.
/// That rules out the stale-write race (poller writing an old "bereit" base
/// over a just-set "Aufnahme" one, or the other way round) without holding the
/// state lock across a tray call — which could deadlock, because tray setters
/// called off the main thread block until the main thread runs them.
pub(crate) fn apply_tray_text(app: &AppHandle) {
    let (tooltip, title) = app.state::<PermissionState>().tray_text(); // lock released here
    let Some(tray) = app.tray_by_id("verba-tray") else { return };
    let _ = tray.set_tooltip(Some(&tooltip));
    #[cfg(target_os = "macos")]
    let _ = tray.set_title(Some(&title));
    #[cfg(not(target_os = "macos"))]
    let _ = title;
}

/// Runs [`apply_tray_text`] on the main thread. Called *on* the main thread
/// (`set_tray_state`), Tauri executes it synchronously, inline; called from a
/// background thread (the poller), it is queued on the event loop and this
/// returns without waiting, so the poller never blocks on the main thread.
pub(crate) fn schedule_tray_text(app: &AppHandle) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || apply_tray_text(&handle)) {
        eprintln!("[Verba] Could not schedule tray text update: {e}");
    }
}

/// Logs the startup state and decorates the freshly built tray.
pub(crate) fn report_startup(app: &AppHandle) {
    let state = app.state::<PermissionState>();
    let view = state.view();
    if !view.status.input_monitoring {
        eprintln!("[Verba] Input Monitoring not granted — push-to-talk will not receive events.");
    }
    if !view.status.accessibility {
        eprintln!("[Verba] Accessibility not granted — pasting will not work.");
    }
    state.set_base("Verba", "");
    // `setup` runs on the main thread, so the direct write is safe here.
    apply_tray_text(app);
}

/// Re-checks the grants every [`POLL_INTERVAL`]; on a change it rebuilds the
/// tray menu and re-decorates tooltip/title. A failed rebuild leaves the menu
/// marked stale, so the next poll retries it even without a further change.
/// Tray/menu calls are dispatched to the main thread by Tauri, so this thread
/// is safe.
pub(crate) fn start_polling(app: AppHandle) {
    std::thread::spawn(move || {
        let simulate_silent_tap = cfg!(debug_assertions)
            && simulates_silent_tap(std::env::var(SIMULATE_ENV).ok().as_deref());
        let mut liveness = LivenessTracker::default();
        let mut prev_poll: Option<SystemTime> = None;
        let mut prev_verdict = TapVerdict::Ok;
        let mut consecutive_panics: u32 = 0;
        let mut bad_probe_logged = false;
        loop {
            std::thread::sleep(POLL_INTERVAL);
            // A panic here would silently end both the VERBA-36 and the
            // VERBA-38 checks for the rest of the session; log and go on.
            let tick = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let state = app.state::<PermissionState>();
                let status = check();
                let now = SystemTime::now();
                let (hid_secs, secure_input) = crate::tap_liveness::probe();
                if !bad_probe_logged && !(hid_secs.is_finite() && hid_secs >= 0.0) {
                    // The liveness check can never fire on such readings.
                    eprintln!("[Verba] PTT liveness: implausible HID probe value {hid_secs}; check inactive.");
                    bad_probe_logged = true;
                }
                let sample = build_sample(
                    status,
                    state.view().input_monitoring_at_start,
                    prev_poll.and_then(|p| now.duration_since(p).ok()),
                    hid_secs,
                    secure_input,
                    crate::activation::tap_counters(),
                    simulate_silent_tap,
                );
                let verdict = liveness.observe(sample);
                if verdict != prev_verdict {
                    eprintln!("[Verba] PTT liveness verdict: {verdict:?} ({sample:?}; {liveness:?})");
                    prev_verdict = verdict;
                }
                prev_poll = Some(now);
                if state.poll(status, verdict) {
                    if crate::menu::rebuild_menu(&app) {
                        state.menu_rebuilt();
                    }
                    schedule_tray_text(&app);
                } else if crate::menu::config_warning_changed() {
                    // VERBA-43: config.json was broken or fixed outside Verba;
                    // keep the tray warning current (one stat + one read).
                    crate::menu::rebuild_menu(&app);
                }
            }));
            consecutive_panics = next_panic_count(consecutive_panics, tick.is_err());
            if should_log_panic(consecutive_panics) {
                eprintln!(
                    "[Verba] Permission poll panicked ({consecutive_panics} in a row); continuing."
                );
            }
        }
    });
}

/// Assembles one PTT-tap liveness sample (VERBA-38) from the probe readings
/// and the tap's lock-free counters. Pure, so the applicability gate and the
/// debug simulation are unit-tested. With the simulation the tap's event
/// counter is frozen at 0, so the real heuristic trips after a few real
/// modifier presses (UAT on a healthy machine).
fn build_sample(
    status: PermissionStatus,
    input_monitoring_at_start: bool,
    since_prev_poll: Option<Duration>,
    hid_secs: f64,
    secure_input: bool,
    mut tap: crate::activation::TapCounters,
    simulate_silent_tap: bool,
) -> Sample {
    if simulate_silent_tap {
        tap.events = 0;
    }
    Sample {
        since_prev_poll,
        hid_secs_since_flags_changed: hid_secs,
        secure_input,
        tap,
        applicable: ptt_check_applicable(status, input_monitoring_at_start),
    }
}

/// Consecutive-panic counter of the poller: +1 on a panicked tick, 0 otherwise.
fn next_panic_count(previous: u32, panicked: bool) -> u32 {
    if panicked {
        previous.saturating_add(1)
    } else {
        0
    }
}

/// Logs the first panic of a streak and then every 100th (~5 min at 3 s), so a
/// panic that repeats every tick cannot flood the log.
fn should_log_panic(consecutive: u32) -> bool {
    consecutive == 1 || (consecutive > 0 && consecutive % 100 == 0)
}

/// Debug simulation value that freezes the tap's event counter (VERBA-38).
fn simulates_silent_tap(value: Option<&str>) -> bool {
    value.map(str::trim) == Some("tap-silent")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(input: bool, ax: bool, input_at_start: bool) -> PermissionView {
        PermissionView {
            status: PermissionStatus { input_monitoring: input, accessibility: ax },
            input_monitoring_at_start: input_at_start,
            ptt_tap_raw: TapVerdict::Ok,
        }
    }

    fn silent_tap_view() -> PermissionView {
        PermissionView { ptt_tap_raw: TapVerdict::Silent, ..view(true, true, true) }
    }

    fn labels(items: &[NoticeItem]) -> String {
        items
            .iter()
            .map(|i| match i {
                NoticeItem::Action { label, .. } => *label,
                NoticeItem::Info(text) => *text,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn action_ids(items: &[NoticeItem]) -> Vec<&'static str> {
        items
            .iter()
            .filter_map(|i| match i {
                NoticeItem::Action { id, .. } => Some(*id),
                NoticeItem::Info(_) => None,
            })
            .collect()
    }

    #[test]
    fn all_granted_shows_nothing() {
        let v = view(true, true, true);
        assert!(notice_items(v).is_empty());
        assert_eq!(tooltip_warning(v), None);
        assert_eq!(
            decorate_tray("Verba — bereit", "", v),
            ("Verba — bereit".to_string(), String::new())
        );
    }

    #[test]
    fn missing_input_monitoring_offers_settings_remedy_and_toggle_fallback() {
        let items = notice_items(view(false, true, false));
        assert_eq!(action_ids(&items), vec![MENU_ID_OPEN_INPUT_MONITORING]);
        let text = labels(&items);
        assert!(text.contains("Eingabeüberwachung fehlt"));
        assert!(text.contains("«–» entfernen"));
        assert!(text.contains("neu hinzufügen"));
        assert!(text.contains("neu starten"));
        assert!(text.contains("Ctrl+Alt+D"));
        assert!(text.contains("Terminal"));
        assert!(text.contains("open -a Verba"));
    }

    #[test]
    fn missing_accessibility_offers_settings_and_remedy() {
        let items = notice_items(view(true, false, true));
        assert_eq!(action_ids(&items), vec![MENU_ID_OPEN_ACCESSIBILITY]);
        let text = labels(&items);
        assert!(text.contains("Bedienungshilfen fehlen"));
        assert!(text.contains("«–» entfernen"));
        assert!(!text.contains("Push-to-Talk ist aus"));
        assert!(text.contains("open -a Verba"));
        // Accessibility is re-checked on every paste — no restart needed.
        assert!(!text.contains("neu starten"));
    }

    #[test]
    fn both_missing_lists_both_actions_and_the_remedy_once() {
        let items = notice_items(view(false, false, false));
        assert_eq!(
            action_ids(&items),
            vec![MENU_ID_OPEN_INPUT_MONITORING, MENU_ID_OPEN_ACCESSIBILITY]
        );
        assert_eq!(labels(&items).matches("«–» entfernen").count(), 1);
        assert_eq!(labels(&items).matches("open -a Verba").count(), 1);
        assert!(labels(&items).contains("neu starten"));
        let tip = tooltip_warning(view(false, false, false)).unwrap();
        assert!(tip.contains("Eingabeüberwachung"));
        assert!(tip.contains("Bedienungshilfen"));
    }

    #[test]
    fn granting_input_monitoring_later_asks_for_a_restart() {
        let v = view(true, true, false);
        let items = notice_items(v);
        assert_eq!(action_ids(&items), vec![MENU_ID_RESTART]);
        assert!(!labels(&items).contains("fehlt"));
        assert!(!labels(&items).contains("open -a Verba"));
        assert!(tooltip_warning(v).unwrap().contains("neu starten"));
        assert_eq!(decorate_tray("Verba — bereit", "", v).1, "⚠");
    }

    #[test]
    fn decorate_prefixes_title_and_appends_tooltip_warning() {
        let v = view(false, true, false);
        let (tooltip, title) = decorate_tray("Verba — Aufnahme", "●", v);
        assert_eq!(title, "⚠ ●");
        assert!(tooltip.starts_with("Verba — Aufnahme\n⚠ "));
        assert!(tooltip.contains("Ctrl+Alt+D"));
        assert_eq!(decorate_tray("Verba — bereit", "", v).1, "⚠");
    }

    #[test]
    fn state_reports_changes_only_and_keeps_the_frontend_base() {
        let state = PermissionState::new(PermissionStatus { input_monitoring: false, accessibility: true });
        state.set_base("Verba — bereit", "");
        assert_eq!(state.tray_text().1, "⚠");
        // Same status again → nothing to redraw.
        assert!(!state.update(PermissionStatus { input_monitoring: false, accessibility: true }));
        // Granted later → still flagged (restart needed), base tooltip kept.
        assert!(state.update(PermissionStatus { input_monitoring: true, accessibility: true }));
        let (tooltip, title) = state.tray_text();
        assert!(tooltip.starts_with("Verba — bereit\n"));
        assert_eq!(title, "⚠");
    }

    #[test]
    fn state_with_grants_at_start_is_clean() {
        let state = PermissionState::new(PermissionStatus { input_monitoring: true, accessibility: true });
        state.set_base("Verba — bereit", "");
        assert_eq!(state.tray_text(), ("Verba — bereit".to_string(), String::new()));
    }

    #[test]
    fn tray_text_uses_the_latest_base_and_status_regardless_of_order() {
        // Regression for the stale-write race: a poll result arriving after the
        // frontend switched to "Aufnahme" must not bring back the old "bereit"
        // base, and a later base update must not drop a newer status.
        let state = PermissionState::new(PermissionStatus { input_monitoring: true, accessibility: true });
        state.set_base("Verba — bereit", "");
        // Poller detects a revoked grant…
        assert!(state.update(PermissionStatus { input_monitoring: true, accessibility: false }));
        // …while the frontend has meanwhile moved on to recording.
        state.set_base("Verba — Aufnahme", "●");
        let (tooltip, title) = state.tray_text();
        assert!(tooltip.starts_with("Verba — Aufnahme\n⚠ "));
        assert!(tooltip.contains("Bedienungshilfen"));
        assert_eq!(title, "⚠ ●");

        // Other order: base first, then the grant comes back → clean, new base.
        state.set_base("Verba — Transkribiere", "…");
        assert!(state.update(PermissionStatus { input_monitoring: true, accessibility: true }));
        assert_eq!(state.tray_text(), ("Verba — Transkribiere".to_string(), "…".to_string()));
    }

    #[test]
    fn a_failed_menu_rebuild_is_retried_on_the_next_poll() {
        let granted = PermissionStatus { input_monitoring: true, accessibility: true };
        let revoked = PermissionStatus { input_monitoring: true, accessibility: false };
        let state = PermissionState::new(granted);
        // Steady state: nothing to redraw.
        assert!(!state.poll(granted, TapVerdict::Ok));
        // Change detected → redraw; the rebuild fails (no `menu_rebuilt`).
        assert!(state.poll(revoked, TapVerdict::Ok));
        // Same status again, but the menu is still stale → retry.
        assert!(state.poll(revoked, TapVerdict::Ok));
        // Rebuild succeeds → back to steady state.
        state.menu_rebuilt();
        assert!(!state.poll(revoked, TapVerdict::Ok));
    }

    #[test]
    fn a_poisoned_lock_does_not_propagate_the_panic() {
        let state = std::sync::Arc::new(PermissionState::new(PermissionStatus {
            input_monitoring: true,
            accessibility: true,
        }));
        let poisoner = std::sync::Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.0.lock().unwrap();
            panic!("poison the permission state");
        })
        .join();
        assert!(state.0.is_poisoned());
        state.set_base("Verba — bereit", "");
        assert_eq!(state.tray_text(), ("Verba — bereit".to_string(), String::new()));
    }

    #[test]
    fn silent_tap_shows_remedy_with_settings_restart_and_fallback() {
        let v = silent_tap_view();
        let items = notice_items(v);
        assert_eq!(action_ids(&items), vec![MENU_ID_OPEN_INPUT_MONITORING, MENU_ID_RESTART]);
        let text = labels(&items);
        assert!(text.contains("Push-to-Talk empfängt keine Tastatur-Events"));
        assert!(text.contains("«–» entfernen"));
        assert!(text.contains("«+» neu hinzufügen"));
        assert!(text.contains("neu starten"));
        assert!(text.contains("Ctrl+Alt+D"));
        // Not the missing-grant wording — the grant *is* reported.
        assert!(!text.contains("fehlt"));
        let tip = tooltip_warning(v).unwrap();
        assert!(tip.contains("keine Tastatur-Events"));
        assert_eq!(decorate_tray("Verba — bereit", "", v).1, "⚠");
    }

    #[test]
    fn silent_tap_flag_is_ignored_while_a_grant_notice_covers_ptt() {
        // Missing grant: only the VERBA-36 wording, no second PTT notice.
        let missing = PermissionView { ptt_tap_raw: TapVerdict::Silent, ..view(false, true, false) };
        assert!(!labels(&notice_items(missing)).contains("keine Tastatur-Events"));
        // Granted after launch: the restart notice wins.
        let late = PermissionView { ptt_tap_raw: TapVerdict::Silent, ..view(true, true, false) };
        assert_eq!(action_ids(&notice_items(late)), vec![MENU_ID_RESTART]);
        assert!(!tooltip_warning(late).unwrap().contains("keine Tastatur-Events"));
    }

    #[test]
    fn tap_liveness_change_triggers_a_redraw_and_clears_again() {
        let granted = PermissionStatus { input_monitoring: true, accessibility: true };
        let state = PermissionState::new(granted);
        state.set_base("Verba — bereit", "");
        assert!(!state.poll(granted, TapVerdict::Ok));
        // Verdict flips to silent with an unchanged grant status → redraw.
        assert!(state.poll(granted, TapVerdict::Silent));
        state.menu_rebuilt();
        assert!(!state.poll(granted, TapVerdict::Silent));
        assert_eq!(state.tray_text().1, "⚠");
        // Tap proves alive → notice disappears.
        assert!(state.poll(granted, TapVerdict::Ok));
        state.menu_rebuilt();
        assert_eq!(state.tray_text(), ("Verba — bereit".to_string(), String::new()));
    }

    #[test]
    fn failed_tap_has_its_own_wording_and_restart_first() {
        let v = PermissionView { ptt_tap_raw: TapVerdict::Failed, ..view(true, true, true) };
        let items = notice_items(v);
        assert_eq!(action_ids(&items), vec![MENU_ID_RESTART, MENU_ID_OPEN_INPUT_MONITORING]);
        let text = labels(&items);
        assert!(text.contains("konnte nicht gestartet werden"));
        assert!(!text.contains("keine Tastatur-Events"));
        assert!(text.contains("Ctrl+Alt+D"));
        assert!(tooltip_warning(v).unwrap().contains("konnte nicht gestartet werden"));
        // Gated like the silent case.
        let missing = PermissionView { ptt_tap_raw: TapVerdict::Failed, ..view(false, true, false) };
        assert!(!labels(&notice_items(missing)).contains("konnte nicht gestartet"));
    }

    #[test]
    fn poller_panic_log_is_rate_limited() {
        let mut n = 0;
        let mut logged = 0;
        for _ in 0..250 {
            n = next_panic_count(n, true);
            if should_log_panic(n) {
                logged += 1;
            }
        }
        assert_eq!(n, 250);
        assert_eq!(logged, 3, "first, 100th and 200th of a streak");
        // A healthy tick ends the streak; the next panic is logged again.
        n = next_panic_count(n, false);
        assert_eq!(n, 0);
        assert!(!should_log_panic(n));
        assert!(should_log_panic(next_panic_count(n, true)));
    }

    #[test]
    fn silent_tap_and_missing_accessibility_show_both_notices() {
        let v = PermissionView { ptt_tap_raw: TapVerdict::Silent, ..view(true, false, true) };
        let items = notice_items(v);
        assert_eq!(
            action_ids(&items),
            vec![MENU_ID_OPEN_ACCESSIBILITY, MENU_ID_OPEN_INPUT_MONITORING, MENU_ID_RESTART]
        );
        let text = labels(&items);
        assert!(text.contains("Bedienungshilfen fehlen"));
        assert!(text.contains("keine Tastatur-Events"));
        let tip = tooltip_warning(v).unwrap();
        assert!(tip.contains("Bedienungshilfen"));
        assert!(tip.contains("keine Tastatur-Events"));
    }

    fn counters(events: u64) -> crate::activation::TapCounters {
        crate::activation::TapCounters { installed: true, failed: false, events, generation: 1 }
    }

    #[test]
    fn build_sample_applies_the_shared_applicability_gate() {
        let granted = PermissionStatus { input_monitoring: true, accessibility: true };
        let missing = PermissionStatus { input_monitoring: false, accessibility: true };
        let gap = Some(Duration::from_secs(3));
        assert!(build_sample(granted, true, gap, 2.0, false, counters(5), false).applicable);
        assert!(!build_sample(granted, false, gap, 2.0, false, counters(5), false).applicable);
        assert!(!build_sample(missing, true, gap, 2.0, false, counters(5), false).applicable);
        // Accessibility does not matter for PTT.
        let no_ax = PermissionStatus { input_monitoring: true, accessibility: false };
        assert!(build_sample(no_ax, true, gap, 2.0, false, counters(5), false).applicable);
    }

    #[test]
    fn build_sample_passes_readings_through_and_simulation_freezes_only_events() {
        let granted = PermissionStatus { input_monitoring: true, accessibility: true };
        let s = build_sample(granted, true, None, 2.5, true, counters(7), false);
        assert_eq!(s.tap.events, 7);
        assert_eq!(s.hid_secs_since_flags_changed, 2.5);
        assert!(s.secure_input);
        assert_eq!(s.since_prev_poll, None);
        let sim = build_sample(granted, true, None, 2.5, false, counters(7), true);
        assert_eq!(sim.tap.events, 0);
        assert_eq!(sim.tap.generation, 1);
        assert!(sim.tap.installed);
    }

    #[test]
    fn silent_tap_simulation_value_is_recognised() {
        assert!(simulates_silent_tap(Some("tap-silent")));
        assert!(simulates_silent_tap(Some(" tap-silent ")));
        assert!(!simulates_silent_tap(Some("input")));
        assert!(!simulates_silent_tap(None));
        // It does not fake a missing grant.
        let ok = PermissionStatus { input_monitoring: true, accessibility: true };
        assert_eq!(apply_simulation(ok, Some("tap-silent")), ok);
    }

    #[test]
    fn simulation_override_parses_known_values_only() {
        let ok = PermissionStatus { input_monitoring: true, accessibility: true };
        assert!(!apply_simulation(ok, Some("input")).input_monitoring);
        assert!(apply_simulation(ok, Some("input")).accessibility);
        assert!(!apply_simulation(ok, Some("accessibility")).accessibility);
        assert_eq!(
            apply_simulation(ok, Some("all")),
            PermissionStatus { input_monitoring: false, accessibility: false }
        );
        assert_eq!(apply_simulation(ok, Some("bogus")), ok);
        assert_eq!(apply_simulation(ok, None), ok);
    }

    #[test]
    fn input_monitoring_url_targets_the_listen_event_pane() {
        assert_eq!(
            INPUT_MONITORING_SETTINGS_URL,
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
        );
    }

    #[test]
    fn preflight_check_does_not_panic() {
        // Real grants depend on the machine; the FFI call must complete cleanly.
        let _ = check();
    }
}
