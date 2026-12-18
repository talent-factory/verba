//! Liveness check for the push-to-talk event tap (VERBA-38).
//!
//! After a macOS update, TCC can report Input Monitoring as granted
//! (`CGPreflightListenEventAccess` → true) while the `CGEventTap` in
//! `activation.rs` still receives no `flagsChanged` events — PTT is then dead
//! without the VERBA-36 notice firing. This module compares two signals:
//!
//! - **Proof of modifier activity** from the HID system:
//!   `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState,
//!   kCGEventFlagsChanged)` — seconds since the last hardware modifier change.
//!   It is the same event type the tap listens to, so a user who never presses
//!   a modifier produces no evidence and therefore never a warning (Verba's own
//!   synthetic ⌘V is a keyDown/keyUp, not a `flagsChanged`, so it touches
//!   neither signal). Apple documents no TCC requirement for this call and
//!   third-party reports (idle trackers, IMU side-channel research) use it
//!   without Input Monitoring — **not verified** on a machine without the grant,
//!   nor in the broken post-update TCC state this check targets. If the probe
//!   reports nothing usable there, the check simply never fires (no false
//!   alarm). The poller logs NaN/infinite/negative readings; a reading stuck at
//!   a plausible constant is not detected.
//! - **Tap activity**: the lock-free counters from `activation::tap_counters`.
//!
//! The tap is judged silent only if, within one uninterrupted observation
//! window, the HID system saw hardware modifier changes in at least
//! [`MIN_EVIDENCE`] separate poll intervals, the window lasted at least
//! [`MIN_WINDOW`], and the tap counted not a single event. Only a tap event
//! proves liveness: it resets the window and clears the verdict. The window
//! also restarts, keeping an existing verdict,
//! - after a tap re-arm (`TapDisabledBy*`) — at most once per
//!   [`REARM_RESET_COOLDOWN`], so a tap that keeps getting disabled can neither
//!   suppress the check forever nor make the notice flicker;
//! - after a poll gap (system sleep / process suspension).
//!
//! While the check is not applicable (Input Monitoring missing or granted only
//! after launch — those cases have their own VERBA-36 notice) or the tap is not
//! installed yet, the tracker is reset and reports alive.
//!
//! As a precaution, an interval is never counted as evidence while Secure
//! Event Input (password fields, Terminal's "Secure Keyboard Entry") is on *at
//! poll time*, since macOS withholds key events from taps then. The state is
//! only sampled at the poll, not over the whole interval.
//!
//! A tap that could not be installed, or whose run-loop thread ended, is
//! reported right away as [`TapVerdict::Failed`] (no evidence needed): PTT is
//! certainly dead, and the notice uses its own wording.
//!
//! [`LivenessTracker::observe`] is pure and unit-tested; [`probe`] (FFI) was
//! UAT-tested only on a machine with Input Monitoring granted.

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

/// After a re-arm has restarted the window, further re-arms within this time
/// keep the window (and its evidence) — otherwise a tap that macOS disables
/// more often than every [`MIN_WINDOW`] would never be judged.
pub(crate) const REARM_RESET_COOLDOWN: Duration = Duration::from_secs(60);

/// One poll's input to the decision.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Sample {
    /// Wall-clock time since the previous poll; `None` on the first poll or
    /// when the clock went backwards. Wall clock (not `Instant`) on purpose:
    /// it keeps running during system sleep, so a sleep shows up as a gap.
    pub since_prev_poll: Option<Duration>,
    /// Seconds since the last hardware `flagsChanged`, per the HID system.
    pub hid_secs_since_flags_changed: f64,
    /// Secure Event Input is on at poll time.
    pub secure_input: bool,
    pub tap: TapCounters,
    /// Input Monitoring is granted now *and* was at launch
    /// (`permissions::ptt_check_applicable`). Otherwise the VERBA-36 notice
    /// already covers the situation and this check stays off.
    pub applicable: bool,
}

#[derive(Debug, Clone, Copy)]
struct Window {
    tap_events: u64,
    tap_generation: u64,
    age: Duration,
    evidence: u32,
}

/// What the liveness check concluded for one poll.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum TapVerdict {
    /// Alive, not applicable, or not enough evidence yet.
    #[default]
    Ok,
    /// Modifier presses seen by the HID system, none by the tap.
    Silent,
    /// The tap could not be installed or its thread ended.
    Failed,
}

/// Stateful decision across polls. `Debug` output is used for the
/// verdict-change log.
#[derive(Debug, Default)]
pub(crate) struct LivenessTracker {
    window: Option<Window>,
    silent: bool,
    /// Wall-clock time observed across applicable polls (sleep gaps included),
    /// the time base of the re-arm cooldown.
    clock: Duration,
    /// `clock` at the last re-arm that restarted the window.
    last_rearm_reset: Option<Duration>,
}

impl LivenessTracker {
    pub(crate) fn observe(&mut self, s: Sample) -> TapVerdict {
        if !s.applicable {
            *self = Self::default();
            return TapVerdict::Ok;
        }
        if s.tap.failed {
            // Grant reported, but the tap could not be created or has ended.
            self.window = None;
            self.silent = false;
            return TapVerdict::Failed;
        }
        if !s.tap.installed {
            *self = Self::default();
            return TapVerdict::Ok;
        }
        // Advance the cooldown clock on every applicable poll, before any early
        // return, so the cooldown really ends after REARM_RESET_COOLDOWN.
        self.clock += s.since_prev_poll.unwrap_or(Duration::ZERO);
        let fresh = Window {
            tap_events: s.tap.events,
            tap_generation: s.tap.generation,
            age: Duration::ZERO,
            evidence: 0,
        };
        let Some(mut w) = self.window else {
            // First applicable poll: nothing judged yet.
            self.window = Some(fresh);
            self.silent = false;
            return TapVerdict::Ok;
        };
        if s.tap.events != w.tap_events {
            // The tap received something → it is alive.
            self.silent = false;
            self.window = Some(fresh);
            return TapVerdict::Ok;
        }
        if s.tap.generation != w.tap_generation {
            let cooldown_over = self
                .last_rearm_reset
                .map_or(true, |at| self.clock.saturating_sub(at) >= REARM_RESET_COOLDOWN);
            if cooldown_over {
                // Re-armed after TapDisabledBy*: fresh grace window. The verdict
                // is kept — a re-arm does not prove the tap receives anything.
                self.window = Some(fresh);
                self.last_rearm_reset = Some(self.clock);
                return self.verdict();
            }
            // Repeated re-arm within the cooldown: keep counting.
            w.tap_generation = s.tap.generation;
        }
        let elapsed = match s.since_prev_poll {
            Some(d) if d <= MAX_POLL_GAP => d,
            // Sleep / suspension / clock jump: restart the window, keep the
            // verdict (only a tap event proves liveness).
            _ => {
                self.window = Some(fresh);
                return self.verdict();
            }
        };
        w.age += elapsed;
        // A change counts if it happened in (prev poll − margin, now − margin].
        // Consecutive intervals tile without gaps, so a press just before one
        // poll counts at the next one — unless a newer change masks it (the
        // probe only reports the most recent change).
        let hid = s.hid_secs_since_flags_changed;
        let modifier_changed_this_interval =
            hid.is_finite() && hid >= RACE_MARGIN_SECS && hid < elapsed.as_secs_f64() + RACE_MARGIN_SECS;
        if modifier_changed_this_interval && !s.secure_input {
            w.evidence += 1;
        }
        // Keep this write-back last: every update to `w` above must land.
        self.window = Some(w);
        if w.evidence >= MIN_EVIDENCE && w.age >= MIN_WINDOW {
            self.silent = true;
        }
        self.verdict()
    }

    fn verdict(&self) -> TapVerdict {
        if self.silent {
            TapVerdict::Silent
        } else {
            TapVerdict::Ok
        }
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
/// Not expected to prompt (Apple documents no TCC requirement for either);
/// unverified without Input Monitoring.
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

    impl LivenessTracker {
        /// Test shorthand: is the verdict `Silent`?
        fn obs(&mut self, s: Sample) -> bool {
            self.observe(s) == TapVerdict::Silent
        }
    }

    const POLL: Duration = Duration::from_secs(3);
    /// Modifier change 2 s before the poll: evidence for a 3 s interval.
    const PRESS: f64 = 2.0;
    /// Last modifier change long ago: no evidence.
    const QUIET: f64 = 50.0;

    fn tap(events: u64, generation: u64) -> TapCounters {
        TapCounters { installed: true, failed: false, events, generation }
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

    /// First applicable poll (opens the window, never silent).
    fn start(t: &mut LivenessTracker, counters: TapCounters) {
        let mut first = sample(QUIET, counters);
        first.since_prev_poll = None;
        assert!(!t.obs(first));
    }

    /// First poll plus `n` polls that each saw a modifier change 2 s ago.
    fn feed_activity(t: &mut LivenessTracker, n: usize, counters: TapCounters) -> bool {
        start(t, counters);
        let mut last = false;
        for _ in 0..n {
            last = t.obs(sample(PRESS, counters));
        }
        last
    }

    fn evidence(t: &LivenessTracker) -> u32 {
        t.window.expect("window open").evidence
    }

    fn age(t: &LivenessTracker) -> Duration {
        t.window.expect("window open").age
    }

    /// After a window restart (already observed), the full thresholds apply
    /// again: 3 evidence intervals past 20 s are not enough, the 4th trips.
    /// Proves the old evidence *and* age were discarded and that detection
    /// works again afterwards.
    fn assert_full_window_needed_again(t: &mut LivenessTracker, counters: TapCounters) {
        for _ in 0..3 {
            assert!(!t.obs(sample(PRESS, counters)));
        }
        for _ in 0..5 {
            assert!(!t.obs(sample(QUIET, counters))); // age 24 s, 3 evidence
        }
        assert!(age(t) >= MIN_WINDOW);
        assert!(t.obs(sample(PRESS, counters)), "detection must work again");
    }

    #[test]
    fn verdict_flips_exactly_when_both_thresholds_are_met() {
        // One press per 3 s poll: evidence k at age 3k s. MIN_EVIDENCE (4) is
        // met at poll 4, MIN_WINDOW (20 s) only at poll 7 (21 s).
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        for poll in 1..=6 {
            assert!(!t.obs(sample(PRESS, tap(0, 1))), "poll {poll} must not trip");
        }
        assert!(t.obs(sample(PRESS, tap(0, 1))), "poll 7 (21 s) must trip");
    }

    #[test]
    fn three_evidence_intervals_are_never_enough() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        assert_full_window_needed_again(&mut t, tap(0, 1));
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
            assert!(!t.obs(sample(hid, tap(0, 1))));
        }
    }

    #[test]
    fn one_press_counts_exactly_once() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        // A single press, then it only ages: 2 s, 5 s, 8 s, …
        let mut hid = PRESS;
        for _ in 0..30 {
            assert!(!t.obs(sample(hid, tap(0, 1))));
            hid += 3.0;
        }
        assert_eq!(evidence(&t), 1);
    }

    #[test]
    fn race_margin_boundaries() {
        // Counted: change at exactly the margin (1.0 s) …
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        t.obs(sample(RACE_MARGIN_SECS, tap(0, 1)));
        assert_eq!(evidence(&t), 1);
        // … not counted: younger than the margin, or at/after poll + margin (4.0 s).
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        t.obs(sample(0.99, tap(0, 1)));
        t.obs(sample(4.0, tap(0, 1)));
        assert_eq!(evidence(&t), 0);
    }

    #[test]
    fn presses_just_before_a_poll_count_at_the_next_poll() {
        // Each press lands 0.5 s before a poll: inside the race margin at that
        // poll (not yet counted), 3.5 s old at the next one (counted then).
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        for i in 0..8 {
            let hid = if i % 2 == 0 { 0.5 } else { 3.5 };
            t.obs(sample(hid, tap(0, 1)));
        }
        assert_eq!(evidence(&t), 4);
    }

    #[test]
    fn a_working_tap_is_never_silent() {
        let mut t = LivenessTracker::default();
        let mut events = 0;
        start(&mut t, tap(events, 1));
        for i in 0..60 {
            if i % 5 == 0 {
                events += 1; // the tap sees a press now and then
            }
            assert!(!t.obs(sample(PRESS, tap(events, 1))));
        }
    }

    #[test]
    fn a_tap_event_clears_the_verdict_and_restarts_the_window() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        assert!(!t.obs(sample(PRESS, tap(1, 1))));
        assert_eq!(age(&t), Duration::ZERO);
        assert_eq!(evidence(&t), 0);
        assert_full_window_needed_again(&mut t, tap(1, 1));
    }

    #[test]
    fn re_armed_tap_restarts_the_window_but_keeps_the_verdict() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        // TapDisabledBy* → re-armed (generation 2): a re-arm is no proof of
        // liveness, so the notice stays (no flicker) …
        assert!(t.obs(sample(PRESS, tap(0, 2))));
        // … while the window restarts.
        assert_eq!(age(&t), Duration::ZERO);
        assert_eq!(evidence(&t), 0);
        // Only a tap event clears it.
        assert!(!t.obs(sample(PRESS, tap(1, 2))));
    }

    #[test]
    fn re_arm_before_a_verdict_needs_the_full_window_again() {
        let mut t = LivenessTracker::default();
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
        assert!(!t.obs(sample(PRESS, tap(0, 2))));
        assert_eq!(age(&t), Duration::ZERO);
        assert_eq!(evidence(&t), 0);
        assert_full_window_needed_again(&mut t, tap(0, 2));
    }

    #[test]
    fn re_arm_within_the_cooldown_keeps_window_and_verdict() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        assert!(!t.obs(sample(PRESS, tap(0, 2)))); // first re-arm: restart
        for _ in 0..7 {
            t.obs(sample(PRESS, tap(0, 2)));
        }
        assert!(t.obs(sample(PRESS, tap(0, 2)))); // 24 s after the reset
        let before = evidence(&t);
        assert!(t.obs(sample(PRESS, tap(0, 3)))); // 27 s < cooldown
        assert_eq!(evidence(&t), before + 1, "window kept, still counting");
    }

    #[test]
    fn re_arm_cooldown_runs_down_across_gaps_and_tap_events() {
        // The cooldown is wall time: polls that return early (a sleep gap, tap
        // events) must count towards it too.
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        t.obs(sample(PRESS, tap(0, 2))); // re-arm reset at 3 s
        let mut gap = sample(PRESS, tap(0, 2));
        gap.since_prev_poll = Some(REARM_RESET_COOLDOWN);
        t.obs(gap); // sleep gap of 60 s
        t.obs(sample(PRESS, tap(5, 2))); // tap events
        assert!(!t.obs(sample(PRESS, tap(5, 3)))); // re-arm after the cooldown
        assert_eq!(age(&t), Duration::ZERO, "cooldown over → window restarted");
    }

    #[test]
    fn a_tap_that_keeps_getting_re_armed_is_still_judged() {
        // macOS disables the tap every poll; only the first re-arm within the
        // cooldown restarts the window, so detection is not suppressed forever.
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        let mut verdict = false;
        for generation in 2..12 {
            verdict = t.obs(sample(PRESS, tap(0, generation)));
        }
        assert!(verdict);
    }

    #[test]
    fn a_re_arm_after_the_cooldown_restarts_the_window_again() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        assert!(!t.obs(sample(PRESS, tap(0, 2)))); // first re-arm: restart
        for _ in 0..21 {
            t.obs(sample(PRESS, tap(0, 2))); // 63 s > cooldown
        }
        assert!(t.obs(sample(PRESS, tap(0, 2))));
        // Next re-arm after the cooldown restarts the window, verdict kept.
        assert!(t.obs(sample(PRESS, tap(0, 3))));
        assert_eq!(age(&t), Duration::ZERO);
    }

    #[test]
    fn system_sleep_gap_restarts_the_window() {
        let mut t = LivenessTracker::default();
        // Three intervals of evidence, then the Mac sleeps for an hour.
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
        let mut after_sleep = sample(PRESS, tap(0, 1));
        after_sleep.since_prev_poll = Some(Duration::from_secs(3600));
        assert!(!t.obs(after_sleep));
        // The pre-sleep evidence and age are gone.
        assert_full_window_needed_again(&mut t, tap(0, 1));
    }

    #[test]
    fn poll_gap_boundary() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        let mut s = sample(QUIET, tap(0, 1));
        s.since_prev_poll = Some(MAX_POLL_GAP);
        t.obs(s);
        assert_eq!(age(&t), MAX_POLL_GAP, "exactly the max gap still counts");
        s.since_prev_poll = Some(MAX_POLL_GAP + Duration::from_millis(1));
        t.obs(s);
        assert_eq!(age(&t), Duration::ZERO, "a longer gap restarts the window");
    }

    #[test]
    fn clock_going_backwards_restarts_the_window() {
        let mut t = LivenessTracker::default();
        assert!(!feed_activity(&mut t, 3, tap(0, 1)));
        let mut s = sample(PRESS, tap(0, 1));
        s.since_prev_poll = None;
        assert!(!t.obs(s));
        assert_full_window_needed_again(&mut t, tap(0, 1));
    }

    #[test]
    fn verdict_survives_a_sleep_gap_until_the_tap_proves_alive() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        let mut after_sleep = sample(PRESS, tap(0, 1));
        after_sleep.since_prev_poll = Some(Duration::from_secs(3600));
        assert!(t.obs(after_sleep));
        assert!(!t.obs(sample(PRESS, tap(3, 1))));
    }

    #[test]
    fn secure_event_input_intervals_are_not_evidence() {
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        for _ in 0..30 {
            let mut s = sample(PRESS, tap(0, 1));
            s.secure_input = true; // typing into a password field
            assert!(!t.obs(s));
        }
        assert_eq!(evidence(&t), 0);
    }

    #[test]
    fn not_applicable_clears_and_suspends_the_check() {
        let mut t = LivenessTracker::default();
        assert!(feed_activity(&mut t, 7, tap(0, 1)));
        let mut s = sample(PRESS, tap(0, 1));
        s.applicable = false; // Input Monitoring revoked → VERBA-36 notice instead
        assert!(!t.obs(s));
        // Applicable again: a fresh window with full thresholds.
        start(&mut t, tap(0, 1));
        assert_full_window_needed_again(&mut t, tap(0, 1));
    }

    #[test]
    fn uninstalled_tap_is_never_judged() {
        let mut t = LivenessTracker::default();
        let none = TapCounters { installed: false, failed: false, events: 0, generation: 0 };
        assert!(!feed_activity(&mut t, 20, none));
    }

    #[test]
    fn failed_or_ended_tap_is_reported_immediately_when_applicable() {
        let failed = TapCounters { installed: false, failed: true, events: 0, generation: 0 };
        let mut t = LivenessTracker::default();
        let mut s = sample(QUIET, failed);
        s.since_prev_poll = None;
        assert_eq!(t.observe(s), TapVerdict::Failed, "no evidence needed: PTT is certainly dead");
        // A tap whose thread ended (installed went back to false) is the same.
        let ended = TapCounters { installed: false, failed: true, events: 9, generation: 1 };
        assert_eq!(t.observe(sample(QUIET, ended)), TapVerdict::Failed);
        // Missing grant: the VERBA-36 notice covers it instead.
        s.applicable = false;
        assert_eq!(t.observe(s), TapVerdict::Ok);
    }

    #[test]
    fn bogus_hid_readings_are_not_evidence() {
        // NaN/inf, negative, a constant 0 (inside the race margin) and values
        // older than poll interval + margin (≥ 4.0 s) never count.
        let mut t = LivenessTracker::default();
        start(&mut t, tap(0, 1));
        for hid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0, 4.5, 0.0, 0.0, 0.0, 0.0, 0.0] {
            assert!(!t.obs(sample(hid, tap(0, 1))));
        }
        assert_eq!(evidence(&t), 0);
    }

    #[test]
    fn probe_does_not_panic() {
        // Smoke test only: proves the FFI call links and returns a number. It
        // cannot verify that the HID signal reflects real key presses.
        let (secs, _secure) = probe();
        assert!(!secs.is_nan());
    }
}
