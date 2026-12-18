//! Liveness check for the push-to-talk event tap (VERBA-38).
//!
//! After a macOS update, TCC can report Input Monitoring as granted
//! (`CGPreflightListenEventAccess` → true) while the `CGEventTap` in
//! `activation.rs` still receives no `flagsChanged` events — PTT is then dead
//! without the VERBA-36 notice firing. This module compares two signals:
//!
//! - **Proof of modifier activity** from the HID system:
//!   `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState,
//!   kCGEventFlagsChanged)` — seconds since the last *hardware* modifier change.
//!   It is the same event type the tap listens to, so a user who never presses
//!   a modifier produces no evidence and therefore never a warning. The HID
//!   state excludes synthetic events (Verba's own ⌘V). Apple documents no TCC
//!   requirement for it; third-party reports (idle trackers, IMU side-channel
//!   research) use it without Input Monitoring.
//! - **Tap activity**: the lock-free counters from `activation::tap_counters`.
//!
//! The tap is considered silent only if, within one uninterrupted observation
//! window, the HID system saw hardware modifier changes in at least
//! [`MIN_EVIDENCE`] separate poll intervals, the window lasted at least
//! [`MIN_WINDOW`], and the tap counted not a single event. Any tap event clears
//! the verdict immediately. The window restarts after a tap (re-)arm, after a
//! poll gap (system sleep / process suspension), and whenever the check is not
//! applicable (Input Monitoring missing or granted only after launch — those
//! cases already have their own VERBA-36 notice). Intervals during Secure Event
//! Input (password fields, Terminal's "Secure Keyboard Entry"), where macOS
//! legitimately withholds key events from taps, are never counted as evidence.
//!
//! [`LivenessTracker::observe`] is pure and unit-tested; [`probe`] (FFI) is
//! UAT-verified.

use std::time::Duration;

use crate::activation::TapCounters;

/// Separate poll intervals with hardware modifier activity needed before the
/// tap counts as silent. With the 3 s poll this needs at least four distinct
/// moments of modifier use.
pub(crate) const MIN_EVIDENCE: u32 = 4;

/// Minimum observation window, so a freshly started app or a just re-armed tap
/// is never judged on a few seconds of data.
pub(crate) const MIN_WINDOW: Duration = Duration::from_secs(20);

/// A modifier change younger than this is not counted (yet): the HID state is
/// updated before the tap callback runs, so a very fresh event may not have
/// reached the tap counter at sampling time.
pub(crate) const RACE_MARGIN_SECS: f64 = 1.0;

/// A wall-clock gap between two polls longer than this means the process was
/// suspended or the system slept; the window restarts.
pub(crate) const MAX_POLL_GAP: Duration = Duration::from_secs(8);

/// One poll's input to the decision.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Sample {
    /// Wall-clock time since the previous poll; `None` on the first poll or
    /// when the clock went backwards. Wall clock (not `Instant`) on purpose:
    /// it keeps running during system sleep, so a sleep shows up as a gap.
    pub since_prev_poll: Option<Duration>,
    /// Seconds since the last hardware `flagsChanged`, per the HID system.
    pub hid_secs_since_flags_changed: f64,
    /// Secure Event Input is on (macOS withholds key events from taps).
    pub secure_input: bool,
    pub tap: TapCounters,
    /// Input Monitoring is granted now *and* was at launch. Otherwise the
    /// VERBA-36 notice already covers the situation and this check stays off.
    pub applicable: bool,
}

#[derive(Debug, Clone, Copy)]
struct Window {
    tap_events: u64,
    tap_generation: u64,
    age: Duration,
    evidence: u32,
}

/// Stateful decision across polls. `observe` returns whether the PTT tap is
/// currently judged silent.
#[derive(Debug, Default)]
pub(crate) struct LivenessTracker {
    window: Option<Window>,
    silent: bool,
}

impl LivenessTracker {
    pub(crate) fn observe(&mut self, s: Sample) -> bool {
        if !s.applicable || !s.tap.installed {
            self.window = None;
            self.silent = false;
            return false;
        }
        let fresh = Window {
            tap_events: s.tap.events,
            tap_generation: s.tap.generation,
            age: Duration::ZERO,
            evidence: 0,
        };
        let Some(mut w) = self.window else {
            self.window = Some(fresh);
            return self.silent;
        };
        if s.tap.events != w.tap_events {
            // The tap received something → it is alive.
            self.silent = false;
            self.window = Some(fresh);
            return false;
        }
        if s.tap.generation != w.tap_generation {
            // Re-armed after TapDisabledBy*: start over with a full grace window.
            self.silent = false;
            self.window = Some(fresh);
            return false;
        }
        let elapsed = match s.since_prev_poll {
            Some(d) if d <= MAX_POLL_GAP => d,
            // Sleep / suspension / clock jump: restart the window, keep the
            // verdict (only a tap event or a re-arm proves liveness).
            _ => {
                self.window = Some(fresh);
                return self.silent;
            }
        };
        w.age += elapsed;
        // Counted interval: [prev poll − margin, now − margin). The intervals
        // tile without gaps, so a press just before one poll counts at the next.
        let hid = s.hid_secs_since_flags_changed;
        let modifier_changed_this_interval =
            hid.is_finite() && hid >= RACE_MARGIN_SECS && hid < elapsed.as_secs_f64() + RACE_MARGIN_SECS;
        if modifier_changed_this_interval && !s.secure_input {
            w.evidence += 1;
        }
        self.window = Some(w);
        if w.evidence >= MIN_EVIDENCE && w.age >= MIN_WINDOW {
            self.silent = true;
        }
        self.silent
    }
}

#[cfg(target_os = "macos")]
mod ffi {
    /// `CGEventSourceStateID` (int32_t) — `kCGEventSourceStateHIDSystemState`.
    pub const HID_SYSTEM_STATE: i32 = 1;
    /// `CGEventType` (uint32_t) — `kCGEventFlagsChanged` (= `NX_FLAGSCHANGED`).
    pub const FLAGS_CHANGED: u32 = 12;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        pub fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }
}

/// Reads the HID modifier-activity signal and the Secure Event Input flag.
/// Neither call shows a prompt; Apple documents no TCC requirement for either.
#[cfg(target_os = "macos")]
pub(crate) fn probe() -> (f64, bool) {
    let secs = unsafe {
        ffi::CGEventSourceSecondsSinceLastEventType(ffi::HID_SYSTEM_STATE, ffi::FLAGS_CHANGED)
    };
    let secure = crate::paste::secure_event_input_enabled();
    (secs, secure)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn probe() -> (f64, bool) {
    (f64::INFINITY, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    const POLL: Duration = Duration::from_secs(3);

    fn tap(events: u64, generation: u64) -> TapCounters {
        TapCounters { installed: true, events, generation }
    }

    /// A poll 3 s after the previous one; `hid` = seconds since the last
    /// hardware modifier change.
    fn sample(hid: f64, tap: TapCounters) -> Sample {
        Sample {
            since_prev_poll: Some(POLL),
            hid_secs_since_flags_changed: hid,
            secure_input: false,
            tap,
            applicable: true,
        }
    }

    /// First poll plus `n` polls that each saw a modifier change 2 s ago.
    fn feed_activity(t: &mut LivenessTracker, n: usize, counters: TapCounters) -> bool {
        let mut first = sample(100.0, counters);
        first.since_prev_poll = None;
        let mut last = t.observe(first);
        for _ in 0..n {
            last = t.observe(sample(2.0, counters));
        }
        last
    }

    #[test]
    fn modifier_activity_without_any_tap_event_is_silent() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
    }

    #[test]
    fn user_who_never_presses_modifiers_never_gets_a_warning() {
        let mut t = LivenessTracker::default();
        let mut hid = 50.0;
        for _ in 0..200 {
            hid += 3.0; // last modifier change keeps getting older
            assert!(!t.observe(sample(hid, tap(0, 1))));
        }
    }

    #[test]
    fn a_working_tap_is_never_silent() {
        let mut t = LivenessTracker::default();
        let mut events = 0;
        let mut first = sample(100.0, tap(events, 1));
        first.since_prev_poll = None;
        t.observe(first);
        for _ in 0..50 {
            events += 2; // the tap sees the same presses the HID system sees
            assert!(!t.observe(sample(2.0, tap(events, 1))));
        }
    }

    #[test]
    fn just_started_app_is_not_judged_on_too_little_data() {
        // Three intervals of activity (9 s) — below both thresholds.
        let mut t = LivenessTracker::default();
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
    }

    #[test]
    fn evidence_alone_is_not_enough_before_the_minimum_window() {
        // Polls arriving faster than usual: 4 evidence intervals in 8 s.
        let mut t = LivenessTracker::default();
        let mut first = sample(100.0, tap(0, 1));
        first.since_prev_poll = None;
        t.observe(first);
        for _ in 0..4 {
            let mut s = sample(1.5, tap(0, 1));
            s.since_prev_poll = Some(Duration::from_secs(2));
            assert!(!t.observe(s));
        }
    }

    #[test]
    fn re_armed_tap_restarts_the_window_and_clears_the_verdict() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        // TapDisabledBy* → re-armed (generation 2): verdict cleared…
        assert!(!t.observe(sample(2.0, tap(0, 2))));
        // …and a fresh grace window applies before it can trip again.
        for _ in 0..3 {
            assert!(!t.observe(sample(2.0, tap(0, 2))));
        }
    }

    #[test]
    fn system_sleep_gap_restarts_the_window() {
        let mut t = LivenessTracker::default();
        // Three intervals of evidence, then the Mac sleeps for an hour.
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
        let mut after_sleep = sample(2.0, tap(0, 1));
        after_sleep.since_prev_poll = Some(Duration::from_secs(3600));
        assert!(!t.observe(after_sleep));
        // The pre-sleep evidence is gone: three more intervals are not enough.
        for _ in 0..3 {
            assert!(!t.observe(sample(2.0, tap(0, 1))));
        }
    }

    #[test]
    fn clock_going_backwards_restarts_the_window() {
        let mut t = LivenessTracker::default();
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
        let mut s = sample(2.0, tap(0, 1));
        s.since_prev_poll = None;
        assert!(!t.observe(s));
        for _ in 0..3 {
            assert!(!t.observe(sample(2.0, tap(0, 1))));
        }
    }

    #[test]
    fn secure_event_input_intervals_are_not_evidence() {
        let mut t = LivenessTracker::default();
        let mut first = sample(100.0, tap(0, 1));
        first.since_prev_poll = None;
        t.observe(first);
        for _ in 0..30 {
            let mut s = sample(2.0, tap(0, 1));
            s.secure_input = true; // typing into a password field
            assert!(!t.observe(s));
        }
    }

    #[test]
    fn a_tap_event_clears_the_verdict_immediately() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        assert!(!t.observe(sample(2.0, tap(1, 1))));
    }

    #[test]
    fn not_applicable_clears_and_suspends_the_check() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        let mut s = sample(2.0, tap(0, 1));
        s.applicable = false; // Input Monitoring revoked → VERBA-36 notice instead
        assert!(!t.observe(s));
    }

    #[test]
    fn uninstalled_tap_is_never_judged() {
        let mut t = LivenessTracker::default();
        let none = TapCounters { installed: false, events: 0, generation: 0 };
        assert!(!feed_activity(&mut t, 20, none));
    }

    #[test]
    fn fresh_or_bogus_hid_readings_are_not_evidence() {
        // A reading of 0 (event just now — or a probe that always reports 0)
        // is inside the race margin; NaN/inf and values older than the poll
        // interval are no evidence either.
        let mut t = LivenessTracker::default();
        let mut first = sample(100.0, tap(0, 1));
        first.since_prev_poll = None;
        t.observe(first);
        for hid in [0.0, 0.2, f64::NAN, f64::INFINITY, 3.5, 0.0, 0.0, 0.0, 0.0, 0.0] {
            assert!(!t.observe(sample(hid, tap(0, 1))));
        }
    }

    #[test]
    fn verdict_survives_a_sleep_gap_until_the_tap_proves_alive() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        let mut after_sleep = sample(2.0, tap(0, 1));
        after_sleep.since_prev_poll = Some(Duration::from_secs(3600));
        assert!(t.observe(after_sleep));
        assert!(!t.observe(sample(2.0, tap(3, 1))));
    }

    #[test]
    fn presses_just_before_a_poll_count_at_the_next_poll() {
        // Each press lands 0.5 s before a poll: inside the race margin at that
        // poll (not yet counted), 3.5 s old at the next one (counted then).
        let mut t = LivenessTracker::default();
        let mut first = sample(100.0, tap(0, 1));
        first.since_prev_poll = None;
        t.observe(first);
        let mut last = false;
        for i in 0..16 {
            let hid = if i % 2 == 0 { 0.5 } else { 3.5 };
            last = t.observe(sample(hid, tap(0, 1)));
        }
        assert!(last);
    }

    #[test]
    fn probe_does_not_panic() {
        let (secs, _secure) = probe();
        assert!(!secs.is_nan());
    }
}
