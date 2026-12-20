//! Opens the Verba tray menu from the keyboard (VERBA-46).
//!
//! Two ways in:
//! - A **modifier-only combination** (default ⌃⌥⌘), seen by the activation
//!   event tap (`activation.rs` feeds every [`TapInput`] into [`observe`]). The
//!   global-shortcut plugin cannot register a combination without a key.
//! - A **classic shortcut** (e.g. `Ctrl+Alt+M`), registered by the frontend
//!   through the global-shortcut plugin, which then calls [`open_tray_menu`].
//!
//! The combination fires on release, and only for a clean press: all required
//! modifiers were held together, and no other key, modifier, mouse button,
//! drag or scroll was involved and Secure Event Input was never on until every
//! modifier was up again. Otherwise shortcuts of other apps (⌃⌥⌘+X) would open
//! the menu. Left and right keys count the same.
//!
//! The frontend resolves `shortcuts.openMenu` (`@verba/core`) and hands the
//! modifiers over via [`set_menu_shortcut`]; until then the combination is off.

use core_graphics::event::CGEventFlags;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicU8, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};

use crate::activation::TapInput;

/// Tray icon id, as built in `lib.rs`.
const TRAY_ID: &str = "verba-tray";

/// The modifiers a combination may use (generic flags; left/right alike).
const TRACKED: u64 = CGEventFlags::CGEventFlagControl.bits()
    | CGEventFlags::CGEventFlagAlternate.bits()
    | CGEventFlags::CGEventFlagCommand.bits()
    | CGEventFlags::CGEventFlagShift.bits();
/// Fn / Globe: never part of a combination; held during a press it spoils it.
const FN: u64 = CGEventFlags::CGEventFlagSecondaryFn.bits();

/// Required modifiers as generic flag bits; 0 = combination off.
static COMBO: AtomicU64 = AtomicU64::new(0);
/// Tracker state, touched only by the event-tap thread (see [`observe`]).
static STATE: AtomicU8 = AtomicU8::new(0);
/// Push-to-talk hold threshold (ms) from `activation.holdThresholdMs`; see [`ptt_chorded`].
static HOLD_THRESHOLD_MS: AtomicU64 = AtomicU64::new(200);
/// Start (ms on [`clock_ms`]) of a clean right-⌘/⌥ press that is still held and
/// was not a chord before the hold threshold, so a push-to-talk hold recording
/// may run; [`NO_PRESS`] otherwise.
static PTT_DOWN_AT: AtomicU64 = AtomicU64::new(NO_PRESS);
/// A push-to-talk hold can record at all (`activation.mode` is not `toggle`).
static HOLD_CAN_RECORD: AtomicBool = AtomicBool::new(true);
/// pid of the app that was frontmost when Verba opened its menu (status-bar
/// menus do not activate Verba); [`NO_PID`] if unknown or Verba itself.
static MENU_TARGET_PID: AtomicI64 = AtomicI64::new(NO_PID);
const NO_PID: i64 = -1;
const NO_PRESS: u64 = u64::MAX;
/// A request to open the menu that the main thread could not run within this
/// time is dropped: the main thread was busy in another menu (e.g. one opened
/// by a click), and the menu would reopen right after the user closed it.
const MAX_OPEN_DELAY: Duration = Duration::from_millis(500);

/// A menu opened by Verba is open (or about to open). Blocks a second opening
/// and keeps Esc, which closes the menu, from discarding a recording.
static MENU_OPEN: AtomicBool = AtomicBool::new(false);

/// Any top-level menu of this process is being tracked (VERBA-47): above all
/// the tray menu opened by a *click* on the menu-bar icon, which [`MENU_OPEN`]
/// does not see. Set by the `NSMenu` tracking notifications, see
/// [`install_menu_tracking_observers`]. Keeps Esc from discarding a recording
/// and, since VERBA-59, holds back a paste like [`MENU_OPEN`].
static MENU_TRACKING: AtomicBool = AtomicBool::new(false);
/// [`clock_ms`] when a menu last closed (tracking ended or [`spawn_open`]
/// returned); [`NO_PRESS`] if never.
static MENU_CLOSED_AT: AtomicU64 = AtomicU64::new(NO_PRESS);
/// After a menu closed, Esc still counts as a menu Esc for this long. The tap
/// is passive (ListenOnly), so its callback may run only after the menu has
/// already handled the very Esc that closed it.
const ESC_GRACE_MS: u64 = 300;

/// State of one press of the combination, from the first tracked modifier down
/// to the last one up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct ComboState {
    /// At least one tracked modifier is held.
    active: bool,
    /// All required modifiers were held at the same time.
    reached: bool,
    /// Another key, modifier, Fn, pointer activity or Secure Input was involved.
    spoiled: bool,
}

impl ComboState {
    fn encode(self) -> u8 {
        self.active as u8 | (self.reached as u8) << 1 | (self.spoiled as u8) << 2
    }

    fn decode(bits: u8) -> Self {
        ComboState { active: bits & 1 != 0, reached: bits & 2 != 0, spoiled: bits & 4 != 0 }
    }
}

/// Pure transition: `combo` are the required generic flag bits (0 = off).
/// Returns the next state and whether the menu should open now.
pub(crate) fn combo_step(state: ComboState, input: TapInput, combo: u64) -> (ComboState, bool) {
    if combo == 0 {
        return (ComboState::default(), false);
    }
    match input {
        TapInput::Flags { flags, secure, .. } => {
            let bits = flags.bits();
            let held = bits & TRACKED;
            if held == 0 {
                // Everything released: the end of a press (or nothing at all).
                let fire = state.active && state.reached && !state.spoiled && !secure;
                return (ComboState::default(), fire);
            }
            let spoiled = state.spoiled || secure || held & !combo != 0 || bits & FN != 0;
            let reached = state.reached || held == combo;
            (ComboState { active: true, reached, spoiled }, false)
        }
        TapInput::KeyDown { .. } | TapInput::Pointer => {
            if state.active {
                (ComboState { spoiled: true, ..state }, false)
            } else {
                (state, false)
            }
        }
    }
}

/// Feeds one event-tap input; opens the menu when a clean press ends. Called
/// only from the tap thread, so the load/store pair cannot race. Must stay fast
/// and non-blocking (a slow tap callback gets disabled by macOS).
pub(crate) fn observe<R: Runtime>(app: &AppHandle<R>, input: TapInput) {
    let (next, fire) =
        combo_step(ComboState::decode(STATE.load(Ordering::Relaxed)), input, COMBO.load(Ordering::Relaxed));
    STATE.store(next.encode(), Ordering::Relaxed);
    if fire {
        spawn_open(app.clone());
    }
}

/// Forgets a press in progress (the tap was re-armed and may have missed a release).
pub(crate) fn reset() {
    STATE.store(0, Ordering::Relaxed);
    PTT_DOWN_AT.store(NO_PRESS, Ordering::Relaxed);
}

/// Monotonic milliseconds since first use.
fn clock_ms() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// Pure: a clean right-⌘/⌥ press held `held_ms` before it became part of the
/// combination spoils it when push-to-talk may already record (held at least
/// the hold threshold). The menu would otherwise open over a running hold
/// recording, and that recording's ⌘V would land in the menu.
pub(crate) fn ptt_spoils_combo(held_ms: u64, threshold_ms: u64) -> bool {
    held_ms >= threshold_ms
}

/// Pure: a push-to-talk hold recording may run — a clean press that started at
/// `down_at` is still held and has been held at least the threshold.
pub(crate) fn hold_may_record(down_at: u64, now: u64, threshold_ms: u64) -> bool {
    down_at != NO_PRESS && ptt_spoils_combo(now.saturating_sub(down_at), threshold_ms)
}

/// [`hold_may_record`] for the live press, only when a hold can record at all.
fn live_hold_may_record() -> bool {
    HOLD_CAN_RECORD.load(Ordering::Relaxed)
        && hold_may_record(
            PTT_DOWN_AT.load(Ordering::Relaxed),
            clock_ms(),
            HOLD_THRESHOLD_MS.load(Ordering::Relaxed),
        )
}

/// Called by the tap on a right-⌘/⌥ press (`clean`: no chord at down).
pub(crate) fn ptt_down(clean: bool) {
    PTT_DOWN_AT.store(if clean { clock_ms() } else { NO_PRESS }, Ordering::Relaxed);
}

/// Called by the tap when the push-to-talk key is released.
pub(crate) fn ptt_up() {
    PTT_DOWN_AT.store(NO_PRESS, Ordering::Relaxed);
}

/// Called by the tap when a clean push-to-talk press became a chord. Before
/// the hold threshold no recording starts (the controller drops a pending
/// hold), so the press stops counting; at or after it a hold recording may
/// run, and an active combination is spoiled (see [`ptt_spoils_combo`]).
pub(crate) fn ptt_chorded() {
    let down_at = PTT_DOWN_AT.load(Ordering::Relaxed);
    if down_at == NO_PRESS {
        return;
    }
    if !live_hold_may_record() {
        PTT_DOWN_AT.store(NO_PRESS, Ordering::Relaxed);
        return;
    }
    let state = ComboState::decode(STATE.load(Ordering::Relaxed));
    if state.active {
        STATE.store(ComboState { spoiled: true, ..state }.encode(), Ordering::Relaxed);
    }
}

/// A menu opened by Verba is open: Esc then closes the menu and must not
/// discard a recording.
pub(crate) fn menu_open() -> bool {
    // Acquire pairs with the Release store in `spawn_open`, so a reader that
    // sees the menu closed also sees `MENU_CLOSED_AT` from that close.
    MENU_OPEN.load(Ordering::Acquire)
}

/// Pure: Esc belongs to a menu (closes it) and must not discard a recording —
/// a menu opened by the shortcut is open, a menu is being tracked (e.g. opened
/// by a click), or one closed less than `grace_ms` ago.
pub(crate) fn esc_closes_menu(
    shortcut_open: bool,
    tracking: bool,
    closed_at: u64,
    now: u64,
    grace_ms: u64,
) -> bool {
    shortcut_open || tracking || (closed_at != NO_PRESS && now.saturating_sub(closed_at) < grace_ms)
}

/// [`esc_closes_menu`] for the live state; called by the event tap on Esc.
pub(crate) fn esc_belongs_to_menu() -> bool {
    // Order matters: the flags are loaded (Acquire) *before* `MENU_CLOSED_AT`.
    // Each close stores `MENU_CLOSED_AT` first and clears its flag with Release,
    // so seeing a flag cleared guarantees seeing that close's timestamp — the
    // grace cannot be missed on a weakly ordered CPU (Apple Silicon).
    let shortcut_open = menu_open();
    let tracking = MENU_TRACKING.load(Ordering::Acquire);
    let closed_at = MENU_CLOSED_AT.load(Ordering::Relaxed);
    esc_closes_menu(shortcut_open, tracking, closed_at, clock_ms(), ESC_GRACE_MS)
}

/// Registers observers for `NSMenuDidBeginTrackingNotification` /
/// `NSMenuDidEndTrackingNotification` (all menus of the process, filtered to
/// top-level menus so a submenu closing does not end the tray menu). Not a
/// menu delegate: the tray menu's delegate belongs to muda/tray-icon. Call once,
/// on the main thread (Tauri `setup`).
#[cfg(target_os = "macos")]
pub(crate) fn install_menu_tracking_observers() {
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSMenu, NSMenuDidBeginTrackingNotification, NSMenuDidEndTrackingNotification};
    use objc2_foundation::{NSNotification, NSNotificationCenter};
    use std::ptr::NonNull;

    if MainThreadMarker::new().is_none() {
        eprintln!("[Verba] Menü-Tracking: nicht auf dem Main-Thread registriert, Esc im Tray-Menü nicht geschützt.");
        return;
    }
    /// The notification is about a top-level menu (no supermenu), or its
    /// object is not a menu at all (counted, to stay on the safe side).
    fn top_level(note: NonNull<NSNotification>) -> bool {
        // SAFETY: AppKit hands a valid notification to the block for its duration.
        let note = unsafe { note.as_ref() };
        match note.object().and_then(|o| o.downcast::<NSMenu>().ok()) {
            // SAFETY: plain getter; called on the main thread (posting thread).
            Some(menu) => unsafe { menu.supermenu() }.is_none(),
            None => true,
        }
    }
    let begin = RcBlock::new(|note: NonNull<NSNotification>| {
        if top_level(note) {
            // VERBA-59: a menu opened by a click records the app a paste during
            // it is meant for (status-bar menus do not activate Verba, so it is
            // still frontmost). `spawn_open` already recorded it for a menu
            // opened by the shortcut. NSWorkspace only, cheap on the main thread.
            if !MENU_OPEN.load(Ordering::Acquire) {
                let target = crate::focus::frontmost_app_pid().map_or(NO_PID, i64::from);
                MENU_TARGET_PID.store(target, Ordering::Relaxed);
            }
            // Release: a paste that sees the menu tracked also sees its target.
            MENU_TRACKING.store(true, Ordering::Release);
            #[cfg(debug_assertions)]
            eprintln!("[Verba] Menü-Tracking: Beginn");
        }
    });
    let end = RcBlock::new(|note: NonNull<NSNotification>| {
        if top_level(note) {
            // Timestamp first, then clear with Release (see `esc_belongs_to_menu`).
            MENU_CLOSED_AT.store(clock_ms(), Ordering::Relaxed);
            MENU_TRACKING.store(false, Ordering::Release);
            #[cfg(debug_assertions)]
            eprintln!("[Verba] Menü-Tracking: Ende");
        }
    });
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: names are AppKit's constants; `queue: None` runs the blocks
    // synchronously on the posting (main) thread; they only touch atomics.
    let tokens = unsafe {
        (
            center.addObserverForName_object_queue_usingBlock(
                Some(NSMenuDidBeginTrackingNotification),
                None,
                None,
                &begin,
            ),
            center.addObserverForName_object_queue_usingBlock(
                Some(NSMenuDidEndTrackingNotification),
                None,
                None,
                &end,
            ),
        )
    };
    // The observers live as long as the app; dropping the tokens would not
    // unregister them, but keep them alive explicitly anyway.
    std::mem::forget(tokens);
}

/// Opens the tray menu without blocking the caller. `show_menu` runs on the
/// main thread and returns only once the menu is closed (macOS menu tracking
/// loop), and `with_inner_tray_icon` waits for it, so the call always happens
/// on its own short-lived thread: never on the tap thread, never on an IPC thread.
fn spawn_open<R: Runtime>(app: AppHandle<R>) {
    // Already open (or opening): a second performClick would reopen the menu
    // right after it closes.
    if MENU_OPEN.swap(true, Ordering::AcqRel) {
        return;
    }
    let requested = Instant::now();
    std::thread::spawn(move || {
        // Before the menu opens: the app a paste during the menu is meant for.
        let target = crate::focus::frontmost_app_pid().map_or(NO_PID, i64::from);
        MENU_TARGET_PID.store(target, Ordering::Relaxed);
        let Some(tray) = app.tray_by_id(TRAY_ID) else {
            eprintln!("[Verba] Tray-Menü: Tray-Icon nicht gefunden.");
            MENU_OPEN.store(false, Ordering::Release);
            return;
        };
        // `with_inner_tray_icon` exposes the `tray-icon` crate, which may change in
        // minor Tauri releases (see its docs); `show_menu` exists since tray-icon
        // 0.19 and on macOS sends `performClick` to the NSStatusItem — the same as
        // a click on the menu-bar icon.
        match tray.with_inner_tray_icon(move |inner| {
            // Runs on the main thread. Late = it was busy in another menu.
            if requested.elapsed() > MAX_OPEN_DELAY {
                return false;
            }
            inner.show_menu();
            true
        }) {
            Ok(true) => {}
            Ok(false) => eprintln!("[Verba] Tray-Menü: Anfrage verspätet (anderes Menü offen), verworfen."),
            Err(e) => eprintln!("[Verba] Tray-Menü konnte nicht geöffnet werden: {e}"),
        }
        // `show_menu` returns once the menu has closed.
        MENU_CLOSED_AT.store(clock_ms(), Ordering::Relaxed);
        MENU_OPEN.store(false, Ordering::Release);
    });
}

/// Generic flag bits of a modifier name as the frontend sends it.
fn modifier_bits(name: &str) -> Option<u64> {
    match name {
        "control" => Some(CGEventFlags::CGEventFlagControl.bits()),
        "option" => Some(CGEventFlags::CGEventFlagAlternate.bits()),
        "command" => Some(CGEventFlags::CGEventFlagCommand.bits()),
        "shift" => Some(CGEventFlags::CGEventFlagShift.bits()),
        _ => None,
    }
}

/// Mask for the modifier names; `None` for an unknown name or fewer than two
/// distinct modifiers (a single modifier would take over every tap of it, e.g.
/// the right-⌘ push-to-talk key).
pub(crate) fn combo_mask(modifiers: &[String]) -> Option<u64> {
    let mut mask = 0;
    for m in modifiers {
        mask |= modifier_bits(m)?;
    }
    (mask.count_ones() >= 2).then_some(mask)
}

/// Sets the modifier-only combination (`null`/empty = off). An invalid list
/// switches it off and is reported; the frontend validates before, so this is
/// only a safety net.
///
/// `hold_threshold_ms`: `activation.holdThresholdMs`; `hold_can_record`: false in
/// `toggle` mode (no hold recording, so a long right-⌘/⌥ press blocks nothing).
#[tauri::command]
pub fn set_menu_shortcut(
    modifiers: Option<Vec<String>>,
    hold_threshold_ms: Option<u64>,
    hold_can_record: Option<bool>,
) -> Result<(), String> {
    if let Some(can) = hold_can_record {
        HOLD_CAN_RECORD.store(can, Ordering::Relaxed);
    }
    if let Some(ms) = hold_threshold_ms {
        HOLD_THRESHOLD_MS.store(ms, Ordering::Relaxed);
    }
    let modifiers = modifiers.unwrap_or_default();
    if modifiers.is_empty() {
        COMBO.store(0, Ordering::Relaxed);
        return Ok(());
    }
    match combo_mask(&modifiers) {
        Some(mask) => {
            COMBO.store(mask, Ordering::Relaxed);
            Ok(())
        }
        None => {
            COMBO.store(0, Ordering::Relaxed);
            Err(format!("invalid menu shortcut modifiers: {modifiers:?}"))
        }
    }
}

/// Opens the tray menu (classic shortcut path). Returns at once; the menu
/// stays open until the user closes it. Not while a push-to-talk hold may
/// record (right ⌘/⌥ held alone past the threshold, then the shortcut): its
/// ⌘V would land in the menu — the same rule as for the combination.
#[tauri::command]
pub fn open_tray_menu(app: AppHandle) {
    if live_hold_may_record() {
        eprintln!("[Verba] Tray-Menü: nicht geöffnet, Push-to-Talk-Aufnahme läuft evtl.");
        return;
    }
    spawn_open(app);
}

/// Result of [`wait_until_menu_closed`].
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MenuWait {
    /// No Verba menu was open: paste as usual.
    NotOpen,
    /// It was open and has closed; `focus_kept`: the app that was frontmost
    /// before it opened is frontmost again (not e.g. the history window or an
    /// editor that a menu entry opened).
    Closed { focus_kept: bool },
    /// Still open after `max`.
    StillOpen,
}

/// A Verba menu is open and would receive a synthetic ⌘V: one opened by the
/// shortcut ([`MENU_OPEN`]) or any top-level menu being tracked, above all the
/// tray menu opened by a click (VERBA-59, [`MENU_TRACKING`]).
fn any_menu_open() -> bool {
    // Acquire pairs with the Release stores that set the flags after the
    // target pid, so a reader that sees a menu open also sees its target.
    menu_holds_paste(menu_open(), MENU_TRACKING.load(Ordering::Acquire))
}

/// Pure: a paste must wait — a menu opened by the shortcut is open, or a
/// top-level menu is being tracked (e.g. the tray menu opened by a click).
fn menu_holds_paste(shortcut_open: bool, tracking: bool) -> bool {
    shortcut_open || tracking
}

/// Blocks until no Verba menu is open (opened by the shortcut or by a click),
/// at most `max`. A synthetic ⌘V while it is open would go to the menu; after
/// it closed, only into the app that was frontmost before (a menu entry may
/// have opened another window).
pub(crate) fn wait_until_menu_closed(max: Duration) -> MenuWait {
    let outcome = wait_for_menus(
        any_menu_open,
        || MENU_TARGET_PID.load(Ordering::Relaxed),
        || crate::focus::frontmost_app_pid().map_or(NO_PID, i64::from),
        max,
        std::thread::sleep,
    );
    if outcome == MenuWait::StillOpen {
        // Also the trace of a stuck flag (a missed end-tracking notification):
        // then every paste would end here, so make it visible in the log.
        eprintln!(
            "[Verba] Paste: a menu is still open after {}s (shortcut menu: {}, menu tracking: {}); text left on the clipboard.",
            max.as_secs(),
            menu_open(),
            MENU_TRACKING.load(Ordering::Acquire)
        );
    }
    outcome
}

/// Last check right before the synthetic ⌘V (VERBA-59): a menu opened after
/// [`wait_until_menu_closed`] returned (e.g. a click on the icon during the
/// pasteboard delay) would receive it.
pub(crate) fn menu_open_now() -> bool {
    any_menu_open()
}

/// Poll interval of [`wait_for_menus`].
const MENU_POLL: Duration = Duration::from_millis(50);
/// After the menu closed: time for a window opened by the chosen entry to come
/// to the front before the frontmost app is compared.
const MENU_SETTLE: Duration = Duration::from_millis(150);

/// [`wait_until_menu_closed`] with its probes injected (testable without AppKit):
/// `is_open` = a menu is open, `target` = pid recorded when it opened,
/// `frontmost` = pid frontmost now, `sleep` advances time (the wait is measured
/// in slept time, not wall time, so a test needs no real clock).
fn wait_for_menus(
    is_open: impl Fn() -> bool,
    target: impl Fn() -> i64,
    frontmost: impl Fn() -> i64,
    max: Duration,
    sleep: impl Fn(Duration),
) -> MenuWait {
    if !is_open() {
        return MenuWait::NotOpen;
    }
    let mut waited = Duration::ZERO;
    loop {
        while is_open() {
            if waited >= max {
                return MenuWait::StillOpen;
            }
            sleep(MENU_POLL);
            waited += MENU_POLL;
        }
        sleep(MENU_SETTLE);
        waited += MENU_SETTLE;
        // A menu reopened during the settle (e.g. a second click on the icon
        // right after Esc) would get the ⌘V: wait for it as well.
        if !is_open() {
            break;
        }
    }
    let target = target();
    MenuWait::Closed { focus_kept: target != NO_PID && frontmost() == target }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTRL: u64 = 0x0004_0000;
    const ALT: u64 = 0x0008_0000;
    const CMD: u64 = 0x0010_0000;
    const SHIFT: u64 = 0x0002_0000;
    const CAPS: u64 = 0x0001_0000;
    const COMBO_DEFAULT: u64 = CTRL | ALT | CMD;

    fn f(bits: u64) -> TapInput {
        TapInput::Flags { keycode: 0, flags: CGEventFlags::from_bits_retain(bits), secure: false, now_ms: 0 }
    }

    fn fs(bits: u64) -> TapInput {
        TapInput::Flags { keycode: 0, flags: CGEventFlags::from_bits_retain(bits), secure: true, now_ms: 0 }
    }

    fn key() -> TapInput {
        TapInput::KeyDown { keycode: 0x08, autorepeat: false }
    }

    /// Number of menu openings for the inputs, starting idle.
    fn fires(inputs: &[TapInput], combo: u64) -> usize {
        let mut state = ComboState::default();
        let mut n = 0;
        for input in inputs {
            let (next, fire) = combo_step(state, *input, combo);
            assert_eq!(ComboState::decode(next.encode()), next);
            state = next;
            n += fire as usize;
        }
        n
    }

    #[test]
    fn clean_press_fires_once_on_release() {
        let inputs = [f(CTRL), f(CTRL | ALT), f(CTRL | ALT | CMD), f(ALT | CMD), f(CMD), f(0)];
        assert_eq!(fires(&inputs, COMBO_DEFAULT), 1);
        // Nothing fires before the last modifier is up.
        assert_eq!(fires(&inputs[..5], COMBO_DEFAULT), 0);
    }

    #[test]
    fn order_of_press_and_release_does_not_matter() {
        assert_eq!(fires(&[f(CMD), f(CMD | ALT), f(CMD | ALT | CTRL), f(CTRL), f(0)], COMBO_DEFAULT), 1);
    }

    #[test]
    fn device_bits_left_or_right_are_ignored() {
        // Right ⌘ (0x10) and right ⌥ (0x40) device bits alongside the generic flags.
        assert_eq!(fires(&[f(CTRL | 0x01), f(CTRL | ALT | CMD | 0x01 | 0x10 | 0x40), f(0)], COMBO_DEFAULT), 1);
    }

    #[test]
    fn subset_alone_does_not_fire() {
        assert_eq!(fires(&[f(CTRL), f(CTRL | ALT), f(CTRL), f(0)], COMBO_DEFAULT), 0);
    }

    #[test]
    fn a_key_during_the_press_spoils_it() {
        // ⌃⌥⌘+X of another app.
        assert_eq!(fires(&[f(COMBO_DEFAULT), key(), f(0)], COMBO_DEFAULT), 0);
        // Even a key pressed after a partial release, before all are up.
        assert_eq!(fires(&[f(COMBO_DEFAULT), f(CMD), key(), f(0)], COMBO_DEFAULT), 0);
    }

    #[test]
    fn pointer_activity_during_the_press_spoils_it() {
        assert_eq!(fires(&[f(COMBO_DEFAULT), TapInput::Pointer, f(0)], COMBO_DEFAULT), 0);
        assert_eq!(fires(&[f(CTRL), TapInput::Pointer, f(COMBO_DEFAULT), f(0)], COMBO_DEFAULT), 0);
    }

    #[test]
    fn an_extra_modifier_spoils_it() {
        assert_eq!(fires(&[f(COMBO_DEFAULT), f(COMBO_DEFAULT | SHIFT), f(COMBO_DEFAULT), f(0)], COMBO_DEFAULT), 0);
        assert_eq!(fires(&[f(COMBO_DEFAULT | FN), f(0)], COMBO_DEFAULT), 0);
    }

    #[test]
    fn secure_input_at_any_point_spoils_it() {
        assert_eq!(fires(&[fs(CTRL), f(COMBO_DEFAULT), f(0)], COMBO_DEFAULT), 0);
        assert_eq!(fires(&[f(COMBO_DEFAULT), fs(CMD), f(0)], COMBO_DEFAULT), 0);
        // On only at the final release.
        let last = TapInput::Flags { keycode: 0, flags: CGEventFlags::from_bits_retain(0), secure: true, now_ms: 0 };
        assert_eq!(fires(&[f(COMBO_DEFAULT), last], COMBO_DEFAULT), 0);
    }

    #[test]
    fn caps_lock_is_ignored() {
        assert_eq!(fires(&[f(CAPS | CTRL), f(CAPS | COMBO_DEFAULT), f(CAPS)], COMBO_DEFAULT), 1);
    }

    #[test]
    fn spoiled_state_resets_for_the_next_press() {
        assert_eq!(fires(&[f(COMBO_DEFAULT), key(), f(0), f(COMBO_DEFAULT), f(0)], COMBO_DEFAULT), 1);
    }

    #[test]
    fn keys_and_pointer_while_idle_do_nothing() {
        assert_eq!(fires(&[key(), TapInput::Pointer, f(COMBO_DEFAULT), f(0)], COMBO_DEFAULT), 1);
    }

    #[test]
    fn off_never_fires() {
        assert_eq!(fires(&[f(COMBO_DEFAULT), f(0)], 0), 0);
    }

    #[test]
    fn other_combination_with_shift() {
        let combo = CTRL | SHIFT;
        assert_eq!(fires(&[f(SHIFT), f(CTRL | SHIFT), f(0)], combo), 1);
        assert_eq!(fires(&[f(COMBO_DEFAULT), f(0)], combo), 0);
    }

    #[test]
    fn hold_may_record_only_for_a_clean_press_held_past_the_threshold() {
        assert!(!hold_may_record(NO_PRESS, 10_000, 200));
        assert!(!hold_may_record(1_000, 1_199, 200));
        assert!(hold_may_record(1_000, 1_200, 200));
        assert!(hold_may_record(1_000, 5_000, 200));
    }

    #[test]
    fn a_push_to_talk_press_held_past_the_threshold_spoils_the_combination() {
        assert!(ptt_spoils_combo(200, 200));
        assert!(ptt_spoils_combo(900, 200));
        assert!(!ptt_spoils_combo(120, 200));
    }

    #[test]
    fn esc_discards_only_when_no_menu_is_or_was_just_open() {
        let grace = 300;
        // Nothing open, never closed: Esc cancels.
        assert!(!esc_closes_menu(false, false, NO_PRESS, 10_000, grace));
        // Menu opened by the shortcut.
        assert!(esc_closes_menu(true, false, NO_PRESS, 10_000, grace));
        // Menu opened by a click (only the tracking notification sees it).
        assert!(esc_closes_menu(false, true, NO_PRESS, 10_000, grace));
        // Closed just now (the tap saw the closing Esc late) and within the grace.
        assert!(esc_closes_menu(false, false, 10_000, 10_000, grace));
        assert!(esc_closes_menu(false, false, 10_000, 10_299, grace));
        // After the grace: Esc cancels again.
        assert!(!esc_closes_menu(false, false, 10_000, 10_300, grace));
        assert!(!esc_closes_menu(false, false, 10_000, 60_000, grace));
    }

    /// Runs [`wait_for_menus`] with a menu that is open for the first `open_polls`
    /// checks; returns the outcome and the total slept time.
    fn wait(open_polls: usize, target: i64, front: i64, max: Duration) -> (MenuWait, Duration) {
        use std::cell::Cell;
        let checks = Cell::new(0usize);
        let slept = Cell::new(Duration::ZERO);
        let outcome = wait_for_menus(
            || {
                let n = checks.get();
                checks.set(n + 1);
                n < open_polls
            },
            || target,
            || front,
            max,
            |d| slept.set(slept.get() + d),
        );
        (outcome, slept.get())
    }

    #[test]
    fn paste_goes_ahead_at_once_when_no_menu_is_open() {
        let (outcome, slept) = wait(0, 42, 42, Duration::from_secs(60));
        assert_eq!(outcome, MenuWait::NotOpen);
        assert_eq!(slept, Duration::ZERO);
    }

    #[test]
    fn paste_waits_for_the_menu_and_pastes_when_the_target_is_frontmost_again() {
        // Open for the first check and three polls, then closed.
        let (outcome, slept) = wait(4, 42, 42, Duration::from_secs(60));
        assert_eq!(outcome, MenuWait::Closed { focus_kept: true });
        assert_eq!(slept, MENU_POLL * 3 + MENU_SETTLE);
    }

    #[test]
    fn paste_is_held_back_when_another_app_or_window_is_frontmost_after_the_menu() {
        // A menu entry opened e.g. the history window.
        assert_eq!(wait(2, 42, 7, Duration::from_secs(60)).0, MenuWait::Closed { focus_kept: false });
        // No target recorded (Verba itself was frontmost when the menu opened).
        assert_eq!(wait(2, NO_PID, NO_PID, Duration::from_secs(60)).0, MenuWait::Closed { focus_kept: false });
    }

    #[test]
    fn a_menu_opened_by_a_click_holds_back_the_paste_like_the_shortcut_menu() {
        assert!(!menu_holds_paste(false, false));
        assert!(menu_holds_paste(true, false));
        // VERBA-59: only the tracking notification sees a click-opened menu.
        assert!(menu_holds_paste(false, true));
        assert!(menu_holds_paste(true, true));
    }

    #[test]
    fn a_menu_reopened_during_the_settle_is_waited_for_too() {
        use std::cell::Cell;
        // Checks: initial (open), loop (open → poll), loop (closed), after the
        // settle (reopened), loop (open → poll), loop (closed), after the settle (closed).
        let script = [true, true, false, true, true, false, false];
        let i = Cell::new(0usize);
        let slept = Cell::new(Duration::ZERO);
        let outcome = wait_for_menus(
            || {
                let n = i.get();
                i.set(n + 1);
                script.get(n).copied().unwrap_or(false)
            },
            || 42,
            || 42,
            Duration::from_secs(60),
            |d| slept.set(slept.get() + d),
        );
        assert_eq!(outcome, MenuWait::Closed { focus_kept: true });
        // poll, settle, poll, settle: the reopened menu was waited for.
        assert_eq!(slept.get(), (MENU_POLL + MENU_SETTLE) * 2);
    }

    #[test]
    fn a_menu_closing_at_the_deadline_still_counts_as_closed() {
        // Open for the first check and three polls; the budget is exactly those polls.
        let (outcome, _) = wait(4, 42, 42, MENU_POLL * 3);
        assert_eq!(outcome, MenuWait::Closed { focus_kept: true });
    }

    #[test]
    fn paste_gives_up_when_the_menu_stays_open() {
        let max = Duration::from_millis(500);
        let (outcome, slept) = wait(usize::MAX, 42, 42, max);
        assert_eq!(outcome, MenuWait::StillOpen);
        assert_eq!(slept, max);
    }

    #[test]
    fn combo_mask_needs_two_known_modifiers() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(combo_mask(&s(&["control", "option", "command"])), Some(COMBO_DEFAULT));
        assert_eq!(combo_mask(&s(&["command"])), None);
        assert_eq!(combo_mask(&s(&["command", "command"])), None);
        assert_eq!(combo_mask(&s(&["control", "hyper"])), None);
        assert_eq!(combo_mask(&s(&["shift", "control"])), Some(SHIFT | CTRL));
    }
}
