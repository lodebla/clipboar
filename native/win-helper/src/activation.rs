//! When to stop waiting for a window activation to show in `GetForegroundWindow`.
//!
//! Activating another thread's window completes only when that thread handles the activation.
//! Until then the foreground is null, not the window, and no window can take a keystroke. A target
//! whose UI thread is busy (Firefox finishing its startup was measured at several hundred
//! milliseconds) keeps the foreground null that long, so a foreground still null at the settle time
//! is waited for up to `PENDING`. Another window in front at the settle time gets one fallback
//! activation, as before; another window that takes the foreground during the extended wait is the
//! user moving on, and the paste is refused.

use std::time::Duration;

/// What `GetForegroundWindow` returned, relative to the window being activated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Foreground {
    Target,
    /// No foreground window: an activation is still queued to the target's thread.
    Pending,
    Other,
}

/// How a wait for an activation ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Activated,
    /// Another window kept the foreground through the settle time: one fallback activation may
    /// follow.
    Fallback,
    Refused,
}

/// How long another window may keep the foreground after an activation was requested.
pub const SETTLE: Duration = Duration::from_millis(300);
/// How long, from the start of the whole reactivation, a null foreground is waited for. The
/// reactivation runs on the target worker with a 3 s call timeout: two waits fit in it.
pub const PENDING: Duration = Duration::from_millis(2_000);

/// One wait for an activation request, fed one `GetForegroundWindow` sample at a time.
#[derive(Debug, Default)]
pub struct ActivationWait {
    /// The foreground was null at or after the settle time: the wait was extended.
    extended: bool,
    null_from: Option<Duration>,
    null_for: Duration,
}

impl ActivationWait {
    /// `Some(outcome)` once the wait is over, `None` to keep polling. `waited` counts from this
    /// activation request, `total` from the start of the reactivation.
    pub fn sample(&mut self, foreground: Foreground, waited: Duration, total: Duration) -> Option<Outcome> {
        if foreground == Foreground::Pending {
            let from = *self.null_from.get_or_insert(waited);
            self.null_for = self.null_for.max(waited.saturating_sub(from));
        } else {
            self.null_from = None;
        }
        match foreground {
            Foreground::Target => Some(Outcome::Activated),
            _ if waited < SETTLE => None,
            Foreground::Other if self.extended => Some(Outcome::Refused),
            Foreground::Other => Some(Outcome::Fallback),
            Foreground::Pending if total < PENDING => {
                self.extended = true;
                None
            }
            Foreground::Pending => Some(Outcome::Refused),
        }
    }

    /// The wait went past the settle time because the foreground was null.
    pub fn extended(&self) -> bool {
        self.extended
    }

    /// The longest stretch of samples that saw a null foreground.
    pub fn null_for(&self) -> Duration {
        self.null_for
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    /// Feeds `samples` (foreground, waited ms) with `total` equal to `waited` until the wait ends.
    fn run(samples: &[(Foreground, u64)]) -> (Option<Outcome>, ActivationWait) {
        let mut wait = ActivationWait::default();
        for &(foreground, at) in samples {
            if let Some(outcome) = wait.sample(foreground, ms(at), ms(at)) {
                return (Some(outcome), wait);
            }
        }
        (None, wait)
    }

    #[test]
    fn the_target_in_the_foreground_ends_the_wait() {
        assert_eq!(run(&[(Foreground::Target, 0)]).0, Some(Outcome::Activated));
        assert_eq!(run(&[(Foreground::Other, 0), (Foreground::Target, 100)]).0, Some(Outcome::Activated));
    }

    #[test]
    fn a_null_foreground_that_becomes_the_target_is_accepted() {
        let (outcome, wait) = run(&[
            (Foreground::Pending, 0),
            (Foreground::Pending, 300),
            (Foreground::Pending, 1_000),
            (Foreground::Target, 1_010),
        ]);
        assert_eq!(outcome, Some(Outcome::Activated));
        assert!(wait.extended());
        assert_eq!(wait.null_for(), ms(1_000));
    }

    #[test]
    fn another_window_after_an_extended_wait_is_refused_without_fallback() {
        let (outcome, wait) = run(&[(Foreground::Pending, 0), (Foreground::Pending, 300), (Foreground::Other, 600)]);
        assert_eq!(outcome, Some(Outcome::Refused));
        assert!(wait.extended());
    }

    #[test]
    fn another_window_within_the_settle_time_keeps_the_fallback() {
        assert_eq!(run(&[(Foreground::Other, 0), (Foreground::Other, 299)]).0, None);
        assert_eq!(run(&[(Foreground::Other, 0), (Foreground::Other, 300)]).0, Some(Outcome::Fallback));
        // Null early, another window by the settle time: the wait was never extended.
        let (outcome, wait) = run(&[(Foreground::Pending, 0), (Foreground::Other, 200), (Foreground::Other, 300)]);
        assert_eq!(outcome, Some(Outcome::Fallback));
        assert!(!wait.extended());
    }

    #[test]
    fn a_null_foreground_for_the_whole_budget_is_refused() {
        let (outcome, wait) = run(&[(Foreground::Pending, 0), (Foreground::Pending, 1_999), (Foreground::Pending, 2_000)]);
        assert_eq!(outcome, Some(Outcome::Refused));
        assert_eq!(wait.null_for(), ms(2_000));
    }

    #[test]
    fn the_pending_budget_counts_from_the_start_of_the_reactivation() {
        // A fallback activation that starts late gets its own settle time but not a new budget.
        let mut wait = ActivationWait::default();
        assert_eq!(wait.sample(Foreground::Other, ms(100), ms(1_900)), None);
        assert_eq!(wait.sample(Foreground::Pending, ms(300), ms(1_999)), None);
        assert_eq!(wait.sample(Foreground::Pending, ms(400), ms(2_000)), Some(Outcome::Refused));
    }

    #[test]
    fn the_null_stretch_restarts_after_another_foreground() {
        let (_, wait) = run(&[(Foreground::Pending, 0), (Foreground::Pending, 100), (Foreground::Other, 150), (Foreground::Pending, 200), (Foreground::Pending, 250)]);
        assert_eq!(wait.null_for(), ms(100));
    }
}
