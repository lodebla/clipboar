//! When to stop waiting for a window activation to show in `GetForegroundWindow`.
//!
//! Activating another thread's window completes only when that thread handles the activation.
//! Until then the foreground is null, not the window, and no window can take a keystroke. A target
//! whose UI thread is busy (Firefox finishing its startup was measured at several hundred
//! milliseconds) keeps the foreground null that long, so a null foreground is waited for longer than
//! a foreground held by another window, which only a fallback activation can change.

use std::time::Duration;

/// What `GetForegroundWindow` returned, relative to the window being activated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Foreground {
    Target,
    /// No foreground window: an activation is still queued to the target's thread.
    Pending,
    Other,
}

/// How long another window may keep the foreground after an activation was requested.
pub const SETTLE: Duration = Duration::from_millis(300);
/// How long, from the start of the whole reactivation, a null foreground is waited for. The
/// reactivation runs on the target worker with a 3 s call timeout: two waits fit in it.
pub const PENDING: Duration = Duration::from_millis(2_000);

/// `Some(activated)` once a wait is over, `None` to keep polling. `waited` counts from the current
/// activation request, `total` from the start of the reactivation.
pub fn settled(foreground: Foreground, waited: Duration, total: Duration) -> Option<bool> {
    match foreground {
        Foreground::Target => Some(true),
        Foreground::Pending if total < PENDING => None,
        Foreground::Other if waited < SETTLE => None,
        Foreground::Pending | Foreground::Other => Some(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    #[test]
    fn the_target_in_the_foreground_ends_the_wait() {
        assert_eq!(settled(Foreground::Target, ms(0), ms(0)), Some(true));
        assert_eq!(settled(Foreground::Target, ms(5_000), ms(5_000)), Some(true));
    }

    #[test]
    fn another_foreground_window_is_waited_for_only_the_settle_time() {
        assert_eq!(settled(Foreground::Other, ms(0), ms(0)), None);
        assert_eq!(settled(Foreground::Other, ms(299), ms(299)), None);
        assert_eq!(settled(Foreground::Other, ms(300), ms(300)), Some(false));
    }

    #[test]
    fn a_null_foreground_is_waited_for_past_the_settle_time() {
        assert_eq!(settled(Foreground::Pending, ms(300), ms(300)), None);
        assert_eq!(settled(Foreground::Pending, ms(1_999), ms(1_999)), None);
        assert_eq!(settled(Foreground::Pending, ms(2_000), ms(2_000)), Some(false));
    }

    #[test]
    fn the_pending_budget_counts_from_the_start_of_the_reactivation() {
        // A fallback activation that starts late gets its own settle time but not a new budget.
        assert_eq!(settled(Foreground::Other, ms(100), ms(1_900)), None);
        assert_eq!(settled(Foreground::Pending, ms(100), ms(1_900)), None);
        assert_eq!(settled(Foreground::Pending, ms(100), ms(2_000)), Some(false));
    }
}
