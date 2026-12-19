//! Aktivierung über die rechten Modifier (Push-to-Talk und Toggle, VERBA-11):
//! ein passiver CGEventTap übersetzt Drücken/Loslassen von rechts-Cmd/
//! rechts-Option in `ptt:down`/`ptt:up`-Events und Esc in `verba:escape`.
//!
//! Rust kennt den Aktivierungsmodus nicht; es meldet nur Rohdaten. Ob ein Druck
//! eine Aufnahme hält, einrastet (Toggle) oder nichts tut, entscheidet der
//! Controller im Frontend. Damit er einen sauberen Tipp von einem Kürzel
//! (rechts-⌘ + C, rechts-⌥ in Ctrl+Alt+D, ⌘-Klick) unterscheiden kann, merkt
//! sich der Tracker, ob während des Haltens eine andere Taste, ein anderer
//! Modifier, eine Maustaste, ein Drag oder das Scrollrad im Spiel war (`chorded`). Andere Tastendrücke
//! verlassen Rust nie — nur Esc, ohne Keycode (kein Keylogger über IPC).
//!
//! Wird ein gehaltener Druck zum Kürzel, meldet der Tracker das sofort
//! (`ptt:chord`), damit ein noch nicht abgelaufener Push-to-Talk-Arm verworfen
//! wird (rechts-⌘ halten + C startet keine leere Aufnahme).
//!
//! Die Zustandslogik ([`step`]) ist rein und unit-getestet; der Tap-Thread ist
//! UAT-verifiziert.

use core_graphics::event::CGEventFlags;

/// Virtuelle Keycodes (Carbon Events.h).
const KEY_RIGHT_COMMAND: i64 = 0x36;
const KEY_RIGHT_OPTION: i64 = 0x3D;
const KEY_ESCAPE: i64 = 0x35;

/// Geräteabhängige Modifier-Bits in den rohen Event-Flags (IOKit
/// `NX_DEVICE{L,R}{CMD,ALT}KEYMASK`). Nur sie unterscheiden links von rechts:
/// das gemeinsame Command-/Alternate-Flag bleibt gesetzt, solange *eine* der
/// beiden Tasten gehalten wird.
const DEVICE_LEFT_COMMAND: u64 = 0x08;
const DEVICE_RIGHT_COMMAND: u64 = 0x10;
const DEVICE_LEFT_OPTION: u64 = 0x20;
const DEVICE_RIGHT_OPTION: u64 = 0x40;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Intent {
    Insert,
    Submit,
}

impl Intent {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Intent::Insert => "insert",
            Intent::Submit => "submit",
        }
    }

    fn of_keycode(keycode: i64) -> Option<Intent> {
        match keycode {
            KEY_RIGHT_COMMAND => Some(Intent::Insert),
            KEY_RIGHT_OPTION => Some(Intent::Submit),
            _ => None,
        }
    }

    /// (gemeinsames Flag, Geräte-Bit links, Geräte-Bit rechts) dieser Taste.
    fn masks(self) -> (CGEventFlags, u64, u64) {
        match self {
            Intent::Insert => (CGEventFlags::CGEventFlagCommand, DEVICE_LEFT_COMMAND, DEVICE_RIGHT_COMMAND),
            Intent::Submit => (CGEventFlags::CGEventFlagAlternate, DEVICE_LEFT_OPTION, DEVICE_RIGHT_OPTION),
        }
    }

    /// Ist die *rechte* Taste laut `flags` jetzt gedrückt? Massgebend ist das
    /// Geräte-Bit, damit das Loslassen von rechts erkannt wird, auch wenn die
    /// linke Taste noch gehalten wird. Liefert eine Tastatur (oder ein Remapper)
    /// gar keine Geräte-Bits für diesen Modifier, gilt das gemeinsame Flag.
    fn is_down(self, flags: CGEventFlags) -> bool {
        let (generic, left, right) = self.masks();
        if !flags.contains(generic) {
            return false;
        }
        let bits = flags.bits();
        if bits & (left | right) != 0 { bits & right != 0 } else { true }
    }

    /// Macht `flags` beim Drücken dieser Taste den Druck zum Kürzel? Fremde
    /// Modifier (z. B. Ctrl+rechts-⌥ für Ctrl+Alt+D) oder derselbe Modifier
    /// schon links gehalten (links-⌘ + rechts-⌘).
    fn chorded_at_down(self, flags: CGEventFlags) -> bool {
        let base = CGEventFlags::CGEventFlagControl | CGEventFlags::CGEventFlagShift;
        let others = match self {
            Intent::Insert => base | CGEventFlags::CGEventFlagAlternate,
            Intent::Submit => base | CGEventFlags::CGEventFlagCommand,
        };
        let (_, left, _) = self.masks();
        flags.intersects(others) || flags.bits() & left != 0
    }
}

/// Eingabe des Trackers: ein Event aus dem Tap, auf das Nötige reduziert.
/// `secure`: Secure Event Input war beim Event an; `now_ms`: monotone Zeit.
#[derive(Debug, Clone, Copy)]
pub(crate) enum TapInput {
    Flags { keycode: i64, flags: CGEventFlags, secure: bool, now_ms: u64 },
    KeyDown { keycode: i64, autorepeat: bool },
    /// Pointer activity: a mouse button down/up, a drag or a scroll. Any of
    /// it during a press makes the press a chord (⌘-scroll zoom, ⌥ while
    /// dragging, ⌘-click).
    Pointer,
}

/// Was an das Frontend geht.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PttEvent {
    /// Eine unserer Tasten wurde gedrückt. `chorded`: schon beim Drücken waren
    /// fremde Modifier gehalten (z. B. Ctrl vor rechts-⌥ in Ctrl+Alt+D).
    Down { intent: Intent, chorded: bool },
    /// Der gehaltene, bisher saubere Druck ist eben zum Kürzel geworden.
    Chord,
    /// Die gehaltene Taste wurde losgelassen. `chorded`: während des Haltens
    /// (oder schon beim Drücken) war eine andere Taste, ein anderer Modifier
    /// oder eine Maustaste im Spiel — kein sauberer Tipp. `secure_input`:
    /// Secure Event Input war irgendwann zwischen Drücken und Loslassen an
    /// (dann sind Kürzel unsichtbar). `held_ms`: Haltedauer; `None`, wenn der
    /// Druck nicht bekannt ist.
    Up { intent: Intent, chorded: bool, secure_input: bool, held_ms: Option<u64> },
    Escape,
}

/// Zustand des Trackers: welche unserer Tasten gehalten wird, ob der Druck
/// schon zum Kürzel wurde, ob Secure Input dabei an war und wann gedrückt
/// wurde. Passt in ein `u64`, damit der Tap-Callback (`Fn`) ihn in einem
/// Atomic halten kann, ohne Mutex.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct TrackerState {
    held: Option<Intent>,
    chorded: bool,
    secure: bool,
    down_ms: u64,
}

impl TrackerState {
    /// Bits 0–1 `held`, Bit 2 `chorded`, Bit 3 `secure`, ab Bit 8 `down_ms`
    /// (56 Bit Millisekunden reichen für Millionen Jahre Laufzeit).
    fn encode(self) -> u64 {
        let held = match self.held {
            None => 0,
            Some(Intent::Insert) => 1,
            Some(Intent::Submit) => 2,
        };
        held | if self.chorded { 0b100 } else { 0 }
            | if self.secure { 0b1000 } else { 0 }
            | (self.down_ms & ((1 << 56) - 1)) << 8
    }

    fn decode(bits: u64) -> Self {
        let held = match bits & 0b11 {
            1 => Some(Intent::Insert),
            2 => Some(Intent::Submit),
            _ => None,
        };
        TrackerState {
            held,
            chorded: bits & 0b100 != 0,
            secure: bits & 0b1000 != 0,
            down_ms: bits >> 8,
        }
    }
}

/// Reiner Zustandsübergang des Trackers.
///
/// - Druck einer unserer Tasten, während keine gehalten wird → `Down`; schon
///   gehaltene fremde Modifier oder derselbe Modifier links (siehe
///   [`Intent::chorded_at_down`]) machen ihn zum Kürzel.
/// - Loslassen der gehaltenen Taste → `Up` mit `chorded`, `secure_input`
///   (Secure Input bei irgendeinem Modifier-Event des Drucks) und Haltedauer.
/// - Die zweite unserer Tasten, während die erste gehalten wird, macht den Druck
///   zum Kürzel und wird selbst ignoriert (auch ihr Loslassen).
/// - Loslassen ohne bekannten Druck (Tap war deaktiviert) → `Up` als Kürzel, damit
///   eine gehaltene PTT-Aufnahme trotzdem endet, aber nie ein Toggle auslöst.
/// - Jede andere Taste, jeder andere Modifier, jede Mausaktion (Klick, Drag,
///   Scrollen) während des
///   Haltens → Kürzel. Esc (ohne Autorepeat) → immer `Escape`.
pub(crate) fn step(state: TrackerState, input: TapInput) -> (TrackerState, Option<PttEvent>) {
    // Marks a held press as chord; reports the transition (clean → chord) once.
    let mark_chorded = |s: TrackerState| -> (TrackerState, Option<PttEvent>) {
        if s.held.is_some() && !s.chorded {
            (TrackerState { chorded: true, ..s }, Some(PttEvent::Chord))
        } else {
            (s, None)
        }
    };
    match input {
        TapInput::Flags { keycode, flags, secure, now_ms } => {
            // Secure Input can end while the key is held (⌘+Return submits a
            // password field), so remember it was on at any point.
            let state = if state.held.is_some() {
                TrackerState { secure: state.secure || secure, ..state }
            } else {
                state
            };
            match Intent::of_keycode(keycode) {
                Some(intent) if intent.is_down(flags) => match state.held {
                    None => {
                        let chorded = intent.chorded_at_down(flags);
                        (
                            TrackerState { held: Some(intent), chorded, secure, down_ms: now_ms },
                            Some(PttEvent::Down { intent, chorded }),
                        )
                    }
                    Some(held) if held == intent => (state, None),
                    Some(_) => mark_chorded(state),
                },
                Some(intent) => match state.held {
                    Some(held) if held == intent => (
                        TrackerState::default(),
                        Some(PttEvent::Up {
                            intent,
                            chorded: state.chorded,
                            secure_input: state.secure,
                            held_ms: Some(now_ms.saturating_sub(state.down_ms)),
                        }),
                    ),
                    Some(_) => (state, None),
                    None => (
                        state,
                        Some(PttEvent::Up { intent, chorded: true, secure_input: secure, held_ms: None }),
                    ),
                },
                None => mark_chorded(state),
            }
        }
        TapInput::KeyDown { keycode, autorepeat } => {
            let (next, chord) = mark_chorded(state);
            // Esc wins over the chord report: it disarms a pending hold anyway.
            if keycode == KEY_ESCAPE && !autorepeat {
                (next, Some(PttEvent::Escape))
            } else {
                (next, chord)
            }
        }
        TapInput::Pointer => mark_chorded(state),
    }
}

use core_foundation_010::base::TCFType;
use core_foundation_010::runloop::{kCFRunLoopCommonModes, CFRunLoop};
use core_graphics::event::{
    CGEvent, CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventTapProxy,
    CGEventType, CallbackResult, EventField,
};
use core_graphics::sys::CGEventTapRef;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

/// `ptt:down` payload. `chorded`: the press is already a chord (see
/// [`PttEvent::Down`]), so it must never arm a push-to-talk hold.
#[derive(serde::Serialize, Clone)]
struct PttDownPayload {
    intent: &'static str,
    chorded: bool,
}

/// `ptt:up` payload. `chorded`: no clean tap (see [`PttEvent::Up`]);
/// `secureInput`: Secure Event Input was on at some point of the press, so a
/// chord may have gone unseen; `heldMs`: how long the key was down, measured
/// here (the hidden WebView's timers may be throttled), `null` if unknown.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PttUpPayload {
    intent: &'static str,
    chorded: bool,
    secure_input: bool,
    held_ms: Option<u64>,
}

/// Liveness counters for the PTT tap (VERBA-38), read by the permission poller
/// (`permissions.rs` → `tap_liveness.rs`). Lock-free atomics only, so the tap
/// callback stays as fast as before (a slow callback gets the tap disabled by
/// macOS via `TapDisabledByTimeout`).
///
/// - `TAP_EVENTS`: every `flagsChanged` event the callback received.
/// - `TAP_GENERATION`: bumped when the tap is installed and on every re-arm
///   after `TapDisabledBy*`, so the liveness window restarts afterwards.
/// - `TAP_INSTALLED`: the tap is created, enabled and its run loop is running.
/// - `TAP_FAILED`: creating the tap or its run-loop source failed, or the tap's
///   run loop ended. The one-shot `config:error` banner is often invisible, so
///   the liveness check turns this into the persistent tray notice as well.
///
/// `Relaxed` is enough: the poller only compares each value with its previous
/// snapshot for inequality, and a momentarily inconsistent snapshot can only
/// cause one extra window restart (never a false warning).
static TAP_EVENTS: AtomicU64 = AtomicU64::new(0);
static TAP_GENERATION: AtomicU64 = AtomicU64::new(0);
static TAP_INSTALLED: AtomicBool = AtomicBool::new(false);
static TAP_FAILED: AtomicBool = AtomicBool::new(false);

/// Snapshot of the tap counters for the liveness check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TapCounters {
    pub installed: bool,
    /// Install failed or the tap thread ended (see `TAP_FAILED`).
    pub failed: bool,
    pub events: u64,
    pub generation: u64,
}

pub(crate) fn tap_counters() -> TapCounters {
    TapCounters {
        installed: TAP_INSTALLED.load(Ordering::Relaxed),
        failed: TAP_FAILED.load(Ordering::Relaxed),
        events: TAP_EVENTS.load(Ordering::Relaxed),
        generation: TAP_GENERATION.load(Ordering::Relaxed),
    }
}

/// Raw event-tap mach port, shared with the tap callback so it can re-enable
/// the tap from inside itself on `TapDisabledByTimeout`/`TapDisabledByUserInput`.
/// `CGEventTapRef` is a raw pointer (not `Send`), and `CGEventTap::new` requires
/// its callback to be `Send` — so the handle is wrapped in a newtype with a
/// manual `Send` impl. Safe because the tap only ever runs on this function's
/// single dedicated run-loop thread; it is never touched concurrently.
struct TapHandle(CGEventTapRef);
unsafe impl Send for TapHandle {}

// `CGEventTapEnable` is not exposed as a public function by the `core-graphics`
// crate (it's a private FFI declaration internal to `event.rs`), so it is
// re-declared here to re-enable the tap from the callback. `CoreGraphics` is
// already linked in transitively via the `core-graphics` crate, so no explicit
// `#[link(...)]` attribute is needed here.
extern "C" {
    fn CGEventTapEnable(tap: CGEventTapRef, enable: bool);
}

/// Startet den Push-to-Talk-Event-Tap auf einem dedizierten Thread. Fehler beim
/// Installieren werden geloggt; die App bleibt über den Toggle-Alias nutzbar.
pub(crate) fn start(app: AppHandle) {
    std::thread::spawn(move || {
        // Der Handler braucht einen eigenen `AppHandle`-Klon, weil `app` unten in
        // den Fehlerzweigen (Tap-/Runloop-Erstellung) noch für `config:error`
        // gebraucht wird, nachdem der (Fn-fähige) Handler seine Kopie moved hat.
        let handler_app = app.clone();
        // Filled in after `CGEventTap::new` returns below — the tap doesn't exist
        // yet while the callback closure is being built (chicken-and-egg), so the
        // handler receives a shared, initially-empty slot and the tap handle is
        // written into it once `CGEventTap::new`/`.mach_port()` are available.
        let tap_handle: Arc<Mutex<Option<TapHandle>>> = Arc::new(Mutex::new(None));
        let tap_handle_for_callback = tap_handle.clone();
        let tracker = AtomicU64::new(TrackerState::default().encode());
        // Monotonic clock for the hold duration (`now_ms` of `TapInput::Flags`).
        let started = std::time::Instant::now();
        let handler =
            move |_proxy: CGEventTapProxy, etype: CGEventType, event: &CGEvent| -> CallbackResult {
                if matches!(
                    etype,
                    CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
                ) {
                    // macOS auto-disabled the tap (slow handler, or the user toggled
                    // the Accessibility/Input-Monitoring grant at runtime) — re-arm it
                    // so PTT doesn't go silently dead until app restart.
                    // The `MutexGuard` from `.lock()` is held across the `CGEventTapEnable`
                    // FFI call below; that's safe because the call doesn't synchronously
                    // re-enter this callback, and `std::sync::Mutex` is non-reentrant.
                    if let Some(handle) = tap_handle_for_callback.lock().unwrap().as_ref() {
                        eprintln!("[Verba] Event-Tap wurde deaktiviert; reaktiviere.");
                        unsafe { CGEventTapEnable(handle.0, true) };
                    }
                    // Restart the liveness window (VERBA-38): events missed while
                    // the tap was disabled must not count against it.
                    TAP_GENERATION.fetch_add(1, Ordering::Relaxed);
                    // A release missed while disabled would leave a stale `held`
                    // that swallows the next press; start over. A release of a
                    // press made before the reset still ends a held recording
                    // (chorded `Up`, see `step`).
                    tracker.store(TrackerState::default().encode(), Ordering::Relaxed);
                    crate::menu_shortcut::reset();
                    return CallbackResult::Keep;
                }
                let input = match etype {
                    CGEventType::FlagsChanged => {
                        // Liveness proof for VERBA-38 — one relaxed atomic add.
                        // Only flagsChanged counts: the liveness check compares
                        // it with hardware *modifier* activity.
                        TAP_EVENTS.fetch_add(1, Ordering::Relaxed);
                        TapInput::Flags {
                            keycode: event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE),
                            flags: event.get_flags(),
                            // Sampled on every modifier change, so a press
                            // that began under Secure Input stays marked
                            // even if it ends before the release.
                            secure: crate::paste::secure_event_input_enabled(),
                            now_ms: started.elapsed().as_millis() as u64,
                        }
                    }
                    CGEventType::KeyDown => TapInput::KeyDown {
                        keycode: event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE),
                        autorepeat: event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT) != 0,
                    },
                    CGEventType::LeftMouseDown
                    | CGEventType::RightMouseDown
                    | CGEventType::OtherMouseDown
                    | CGEventType::LeftMouseUp
                    | CGEventType::RightMouseUp
                    | CGEventType::OtherMouseUp
                    | CGEventType::LeftMouseDragged
                    | CGEventType::RightMouseDragged
                    | CGEventType::OtherMouseDragged
                    | CGEventType::ScrollWheel => TapInput::Pointer,
                    _ => return CallbackResult::Keep,
                };
                // Modifier-only menu shortcut (VERBA-46): its own tracker on the
                // same inputs; independent of the push-to-talk state below.
                crate::menu_shortcut::observe(&handler_app, input);
                // The callback only ever runs on this tap thread, so a plain
                // load/store pair cannot race; the atomic just makes the state
                // usable from an `Fn` closure without a lock.
                let prev = TrackerState::decode(tracker.load(Ordering::Relaxed));
                let (next, ev) = step(prev, input);
                tracker.store(next.encode(), Ordering::Relaxed);
                // A clean right-⌘/⌥ press that turns into ⌃⌥⌘ only after the
                // hold threshold may already record: no menu then (VERBA-46).
                if let (Some(PttEvent::Chord), TapInput::Flags { now_ms, .. }) = (&ev, input) {
                    crate::menu_shortcut::ptt_chorded_after_ms(now_ms.saturating_sub(prev.down_ms));
                }
                match ev {
                    Some(PttEvent::Down { intent, chorded }) => {
                        let _ = handler_app.emit("ptt:down", PttDownPayload { intent: intent.as_str(), chorded });
                    }
                    Some(PttEvent::Chord) => {
                        let _ = handler_app.emit("ptt:chord", ());
                    }
                    Some(PttEvent::Up { intent, chorded, secure_input, held_ms }) => {
                        // Under Secure Event Input the tap gets no keyDown
                        // events, so a chord (e.g. ⌘V in a password field)
                        // would look clean; the frontend never *starts* a
                        // toggle recording from such a release.
                        let _ = handler_app.emit(
                            "ptt:up",
                            PttUpPayload { intent: intent.as_str(), chorded, secure_input, held_ms },
                        );
                    }
                    // Esc that closes a menu Verba opened is not a cancel.
                    Some(PttEvent::Escape) if crate::menu_shortcut::menu_open() => {}
                    Some(PttEvent::Escape) => {
                        let _ = handler_app.emit("verba:escape", ());
                    }
                    None => {}
                }
                CallbackResult::Keep // Event unverändert weiterreichen (passiver Tap).
            };

        let tap = match CGEventTap::new(
            CGEventTapLocation::Session,
            CGEventTapPlacement::HeadInsertEventTap,
            CGEventTapOptions::ListenOnly,
            // keyDown/pointer events only to tell a clean tap from a chord and for
            // Esc; nothing but Esc leaves Rust (see the module docs).
            vec![
                CGEventType::FlagsChanged,
                CGEventType::KeyDown,
                CGEventType::LeftMouseDown,
                CGEventType::RightMouseDown,
                CGEventType::OtherMouseDown,
                CGEventType::LeftMouseUp,
                CGEventType::RightMouseUp,
                CGEventType::OtherMouseUp,
                CGEventType::LeftMouseDragged,
                CGEventType::RightMouseDragged,
                CGEventType::OtherMouseDragged,
                // ⌘-scroll zoom. Trackpad gestures (pinch) have no
                // `CGEventType` in core-graphics and stay unseen.
                CGEventType::ScrollWheel,
            ],
            handler,
        ) {
            Ok(t) => t,
            Err(e) => {
                eprintln!(
                    "[Verba] Konnte Push-to-Talk-Event-Tap nicht erstellen ({e:?}); nutze Toggle-Alias."
                );
                TAP_FAILED.store(true, Ordering::Relaxed);
                let _ = app.emit(
                    "config:error",
                    format!(
                        "Push-to-Talk konnte nicht aktiviert werden ({e:?}) — nutze Ctrl+Alt+D."
                    ),
                );
                return;
            }
        };

        let loop_source = match tap.mach_port().create_runloop_source(0) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[Verba] Konnte Runloop-Source für Event-Tap nicht erstellen ({e:?}).");
                TAP_FAILED.store(true, Ordering::Relaxed);
                let _ = app.emit(
                    "config:error",
                    format!(
                        "Push-to-Talk konnte nicht aktiviert werden ({e:?}) — nutze Ctrl+Alt+D."
                    ),
                );
                return;
            }
        };
        // Make the tap reachable from inside the callback (see `tap_handle` above)
        // so it can re-enable itself on TapDisabledByTimeout/TapDisabledByUserInput.
        *tap_handle.lock().unwrap() = Some(TapHandle(tap.mach_port().as_concrete_TypeRef()));
        unsafe {
            CFRunLoop::get_current().add_source(&loop_source, kCFRunLoopCommonModes);
        }
        tap.enable();
        TAP_GENERATION.fetch_add(1, Ordering::Relaxed);
        TAP_INSTALLED.store(true, Ordering::Relaxed);
        CFRunLoop::run_current();
        // The run loop only returns if the tap thread is ending; the tap is gone
        // and PTT is dead — report it like a failed install.
        eprintln!("[Verba] Push-to-Talk-Event-Tap-Runloop beendet; Push-to-Talk ist aus.");
        TAP_INSTALLED.store(false, Ordering::Relaxed);
        TAP_FAILED.store(true, Ordering::Relaxed);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: CGEventFlags = CGEventFlags::CGEventFlagCommand;
    const ALT: CGEventFlags = CGEventFlags::CGEventFlagAlternate;
    const CTRL: CGEventFlags = CGEventFlags::CGEventFlagControl;
    const NONE: CGEventFlags = CGEventFlags::CGEventFlagNull;
    const KEY_C: i64 = 0x08;
    const KEY_LEFT_CONTROL: i64 = 0x3B;

    fn flags(keycode: i64, flags: CGEventFlags) -> TapInput {
        TapInput::Flags { keycode, flags, secure: false, now_ms: 0 }
    }

    /// Modifier event with raw (device-dependent) flag bits, Secure Input
    /// state and time.
    fn raw(keycode: i64, bits: u64, secure: bool, now_ms: u64) -> TapInput {
        TapInput::Flags { keycode, flags: CGEventFlags::from_bits_retain(bits), secure, now_ms }
    }

    /// Release of a known press in the plain helpers (time 0, no Secure Input).
    fn up(intent: Intent, chorded: bool) -> PttEvent {
        PttEvent::Up { intent, chorded, secure_input: false, held_ms: Some(0) }
    }

    fn key(keycode: i64) -> TapInput {
        TapInput::KeyDown { keycode, autorepeat: false }
    }

    /// Runs the inputs from the idle state; returns every emitted event.
    fn run(inputs: &[TapInput]) -> Vec<PttEvent> {
        let mut state = TrackerState::default();
        let mut out = Vec::new();
        for input in inputs {
            let (next, ev) = step(state, *input);
            // Every state survives the atomic round trip.
            assert_eq!(TrackerState::decode(next.encode()), next);
            state = next;
            out.extend(ev);
        }
        out
    }

    #[test]
    fn clean_right_command_tap_is_down_then_clean_up() {
        assert_eq!(
            run(&[flags(KEY_RIGHT_COMMAND, CMD), flags(KEY_RIGHT_COMMAND, NONE)]),
            vec![
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                up(Intent::Insert, false),
            ]
        );
    }

    #[test]
    fn clean_right_option_tap_carries_submit() {
        assert_eq!(
            run(&[flags(KEY_RIGHT_OPTION, ALT), flags(KEY_RIGHT_OPTION, NONE)]),
            vec![
                PttEvent::Down { intent: Intent::Submit, chorded: false },
                up(Intent::Submit, false),
            ]
        );
    }

    #[test]
    fn key_press_while_held_makes_a_chord() {
        // right-⌘ + C (copy) must never count as a tap.
        assert_eq!(
            run(&[flags(KEY_RIGHT_COMMAND, CMD), key(KEY_C), flags(KEY_RIGHT_COMMAND, NONE)]),
            vec![
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                PttEvent::Chord,
                up(Intent::Insert, true),
            ]
        );
    }

    #[test]
    fn mouse_click_while_held_makes_a_chord() {
        let events = run(&[flags(KEY_RIGHT_COMMAND, CMD), TapInput::Pointer, flags(KEY_RIGHT_COMMAND, NONE)]);
        assert_eq!(events[1..], [PttEvent::Chord, up(Intent::Insert, true)]);
    }

    #[test]
    fn control_alt_d_with_right_option_is_a_chord_in_either_order() {
        // ⌥ first, then Ctrl (reported as a chord at once), then D.
        let a = run(&[
            flags(KEY_RIGHT_OPTION, ALT),
            flags(KEY_LEFT_CONTROL, ALT | CTRL),
            key(0x02),
            flags(KEY_LEFT_CONTROL, ALT),
            flags(KEY_RIGHT_OPTION, NONE),
        ]);
        assert_eq!(a.last(), Some(&up(Intent::Submit, true)));
        // Ctrl already held when ⌥ goes down.
        let b = run(&[flags(KEY_RIGHT_OPTION, ALT | CTRL), flags(KEY_RIGHT_OPTION, CTRL)]);
        assert_eq!(b.last(), Some(&up(Intent::Submit, true)));
    }

    #[test]
    fn second_own_key_while_held_is_ignored_and_chords_the_first() {
        assert_eq!(
            run(&[
                flags(KEY_RIGHT_COMMAND, CMD),
                flags(KEY_RIGHT_OPTION, CMD | ALT),
                flags(KEY_RIGHT_OPTION, CMD),
                flags(KEY_RIGHT_COMMAND, NONE),
            ]),
            vec![
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                PttEvent::Chord,
                up(Intent::Insert, true),
            ]
        );
    }

    #[test]
    fn chord_is_reported_once_per_press() {
        let events = run(&[
            flags(KEY_RIGHT_COMMAND, CMD),
            key(KEY_C),
            key(KEY_C),
            TapInput::Pointer,
            flags(KEY_RIGHT_COMMAND, NONE),
        ]);
        assert_eq!(events.iter().filter(|e| **e == PttEvent::Chord).count(), 1);
    }

    #[test]
    fn press_with_control_already_held_is_a_chorded_down() {
        // Ctrl first, then right-⌥ (Ctrl+Alt+D): must never arm a hold.
        assert_eq!(
            run(&[flags(KEY_RIGHT_OPTION, ALT | CTRL)]),
            vec![PttEvent::Down { intent: Intent::Submit, chorded: true }]
        );
    }

    #[test]
    fn ipc_payloads_match_the_frontend_contract() {
        // main.ts treats a missing/renamed field as a chord, so a serde drift
        // would silently disable toggling — pin the exact shapes.
        assert_eq!(
            serde_json::to_value(PttDownPayload { intent: "submit", chorded: true }).unwrap(),
            serde_json::json!({ "intent": "submit", "chorded": true })
        );
        assert_eq!(
            serde_json::to_value(PttUpPayload {
                intent: "insert",
                chorded: false,
                secure_input: true,
                held_ms: Some(150),
            })
            .unwrap(),
            serde_json::json!({ "intent": "insert", "chorded": false, "secureInput": true, "heldMs": 150 })
        );
        assert_eq!(
            serde_json::to_value(PttUpPayload { intent: "insert", chorded: true, secure_input: false, held_ms: None })
                .unwrap(),
            serde_json::json!({ "intent": "insert", "chorded": true, "secureInput": false, "heldMs": null })
        );
    }

    #[test]
    fn release_without_known_press_is_a_chorded_up() {
        // Tap was disabled during the press: still ends a held PTT recording,
        // but can never trigger a toggle.
        assert_eq!(
            run(&[flags(KEY_RIGHT_COMMAND, NONE)]),
            vec![PttEvent::Up { intent: Intent::Insert, chorded: true, secure_input: false, held_ms: None }]
        );
    }

    #[test]
    fn chord_state_resets_after_release() {
        let events = run(&[
            flags(KEY_RIGHT_COMMAND, CMD),
            key(KEY_C),
            flags(KEY_RIGHT_COMMAND, NONE),
            flags(KEY_RIGHT_COMMAND, CMD),
            flags(KEY_RIGHT_COMMAND, NONE),
        ]);
        assert_eq!(events.last(), Some(&up(Intent::Insert, false)));
    }

    #[test]
    fn escape_is_reported_idle_and_while_held_but_not_on_autorepeat() {
        assert_eq!(run(&[key(KEY_ESCAPE)]), vec![PttEvent::Escape]);
        assert_eq!(
            run(&[TapInput::KeyDown { keycode: KEY_ESCAPE, autorepeat: true }]),
            vec![]
        );
        let held = run(&[flags(KEY_RIGHT_COMMAND, CMD), key(KEY_ESCAPE), flags(KEY_RIGHT_COMMAND, NONE)]);
        assert_eq!(
            held,
            vec![
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                PttEvent::Escape,
                up(Intent::Insert, true),
            ]
        );
    }

    #[test]
    fn other_keys_and_modifiers_while_idle_emit_nothing() {
        assert_eq!(run(&[key(KEY_C), flags(KEY_LEFT_CONTROL, CTRL), TapInput::Pointer]), vec![]);
    }

    // Raw flag words as macOS reports them: generic flag | device bit(s).
    const RAW_CMD: u64 = 0x0010_0000;
    const RAW_ALT: u64 = 0x0008_0000;
    const KEY_LEFT_COMMAND: i64 = 0x37;

    #[test]
    fn right_command_release_is_seen_while_left_command_is_still_held() {
        // Left ⌘ down, right ⌘ down, right ⌘ up (left still held), left up,
        // then a fresh right-⌘ tap: the release must end the press and the
        // next press must not be swallowed.
        let events = run(&[
            raw(KEY_LEFT_COMMAND, RAW_CMD | DEVICE_LEFT_COMMAND, false, 0),
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_LEFT_COMMAND | DEVICE_RIGHT_COMMAND, false, 10),
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_LEFT_COMMAND, false, 400),
            raw(KEY_LEFT_COMMAND, 0, false, 500),
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, false, 600),
            raw(KEY_RIGHT_COMMAND, 0, false, 700),
        ]);
        assert_eq!(
            events,
            vec![
                // Left ⌘ already held: the right press is a chord, never a tap.
                PttEvent::Down { intent: Intent::Insert, chorded: true },
                PttEvent::Up { intent: Intent::Insert, chorded: true, secure_input: false, held_ms: Some(390) },
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                PttEvent::Up { intent: Intent::Insert, chorded: false, secure_input: false, held_ms: Some(100) },
            ]
        );
    }

    #[test]
    fn left_command_pressed_during_a_right_hold_does_not_end_it() {
        let events = run(&[
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, false, 0),
            raw(KEY_LEFT_COMMAND, RAW_CMD | DEVICE_LEFT_COMMAND | DEVICE_RIGHT_COMMAND, false, 100),
            raw(KEY_LEFT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, false, 200),
            raw(KEY_RIGHT_COMMAND, 0, false, 300),
        ]);
        assert_eq!(
            events,
            vec![
                PttEvent::Down { intent: Intent::Insert, chorded: false },
                PttEvent::Chord,
                PttEvent::Up { intent: Intent::Insert, chorded: true, secure_input: false, held_ms: Some(300) },
            ]
        );
    }

    #[test]
    fn right_option_release_is_seen_while_left_option_is_still_held() {
        let events = run(&[
            raw(KEY_RIGHT_OPTION, RAW_ALT | DEVICE_RIGHT_OPTION, false, 0),
            raw(0x3A, RAW_ALT | DEVICE_LEFT_OPTION | DEVICE_RIGHT_OPTION, false, 50),
            raw(KEY_RIGHT_OPTION, RAW_ALT | DEVICE_LEFT_OPTION, false, 90),
        ]);
        assert_eq!(
            events.last(),
            Some(&PttEvent::Up { intent: Intent::Submit, chorded: true, secure_input: false, held_ms: Some(90) })
        );
    }

    #[test]
    fn secure_input_during_the_press_is_reported_even_if_off_at_release() {
        // ⌘+Return in a password field: Secure Input on at the press, off at
        // the release (the field submitted), Return itself invisible.
        let events = run(&[
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, true, 0),
            raw(KEY_RIGHT_COMMAND, 0, false, 120),
        ]);
        assert_eq!(
            events.last(),
            Some(&PttEvent::Up { intent: Intent::Insert, chorded: false, secure_input: true, held_ms: Some(120) })
        );
        // The flag does not leak into the next press.
        let next = run(&[
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, true, 0),
            raw(KEY_RIGHT_COMMAND, 0, false, 120),
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, false, 200),
            raw(KEY_RIGHT_COMMAND, 0, false, 260),
        ]);
        assert_eq!(
            next.last(),
            Some(&PttEvent::Up { intent: Intent::Insert, chorded: false, secure_input: false, held_ms: Some(60) })
        );
    }

    #[test]
    fn secure_input_starting_mid_press_is_reported() {
        let events = run(&[
            raw(KEY_RIGHT_COMMAND, RAW_CMD | DEVICE_RIGHT_COMMAND, false, 0),
            // Another modifier event (e.g. Shift) seen while Secure Input is on.
            raw(0x38, RAW_CMD | DEVICE_RIGHT_COMMAND | 0x0002_0000 | 0x02, true, 30),
            raw(0x38, RAW_CMD | DEVICE_RIGHT_COMMAND, true, 40),
            raw(KEY_RIGHT_COMMAND, 0, false, 80),
        ]);
        assert!(matches!(events.last(), Some(PttEvent::Up { secure_input: true, .. })));
    }

    #[test]
    fn tracker_state_with_large_timestamp_survives_the_atomic_round_trip() {
        let state = TrackerState { held: Some(Intent::Submit), chorded: true, secure: true, down_ms: 1 << 40 };
        assert_eq!(TrackerState::decode(state.encode()), state);
    }

    #[test]
    fn scrolling_or_dragging_while_held_makes_a_chord() {
        // ⌘-scroll zoom, ⌥ pressed during a running drag and released after the drop.
        let events = run(&[flags(KEY_RIGHT_COMMAND, CMD), TapInput::Pointer, flags(KEY_RIGHT_COMMAND, NONE)]);
        assert_eq!(events.last(), Some(&up(Intent::Insert, true)));
    }
}
