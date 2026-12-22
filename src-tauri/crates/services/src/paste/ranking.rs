use desktop_contracts::{
    DesktopSurfaceSettings, TargetLease, settings::normalize_executable, string_len, trim_js,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;

const HISTORY_LIMIT: usize = 64;
const SUGGESTION_LIMIT: usize = 8;

#[derive(Default)]
pub(crate) struct ContextualRanking(Mutex<Session>);

#[derive(Default)]
struct Session {
    enabled: bool,
    paused: bool,
    auto_paste: bool,
    locked: bool,
    ignored_apps: HashSet<String>,
    epoch: u64,
    sequence: u64,
    choices: VecDeque<Choice>,
}

struct Choice {
    app: String,
    window_id: String,
    process_id: f64,
    id: String,
    sequence: u64,
}

fn app_basename(executable: &str) -> String {
    normalize_executable(executable.rsplit(['/', '\\']).next().unwrap_or_default())
}

impl Session {
    fn active(&self) -> bool {
        self.enabled && !self.paused && self.auto_paste && !self.locked
    }

    fn accepts(&self, app: &str) -> bool {
        self.active() && !app.is_empty() && !self.ignored_apps.contains(app)
    }

    fn reset(&mut self) {
        self.epoch += 1;
        self.sequence = 0;
        self.choices.clear();
    }
}

impl ContextualRanking {
    pub(crate) fn configure(&self, settings: &DesktopSurfaceSettings) {
        let ignored_apps: HashSet<_> = settings
            .ignored_apps
            .iter()
            .map(|app| app_basename(app))
            .collect();
        let mut session = self.0.lock().expect("contextual ranking lock");
        if !settings.contextual_ranking {
            session.reset();
        } else if session.enabled != settings.contextual_ranking
            || session.paused != settings.watcher_paused
            || session.auto_paste != settings.auto_paste_enabled
            || session.ignored_apps != ignored_apps
        {
            session.epoch += 1;
            session
                .choices
                .retain(|choice| !ignored_apps.contains(&choice.app));
        }
        session.enabled = settings.contextual_ranking;
        session.paused = settings.watcher_paused;
        session.auto_paste = settings.auto_paste_enabled;
        session.ignored_apps = ignored_apps;
    }

    pub(crate) fn reset(&self) {
        self.0.lock().expect("contextual ranking lock").reset();
    }

    pub(crate) fn set_locked(&self, locked: bool) {
        let mut session = self.0.lock().expect("contextual ranking lock");
        if locked {
            session.reset();
        }
        session.locked = locked;
    }

    pub(crate) fn discard(&self, removed: impl Fn(&str) -> bool) {
        let mut session = self.0.lock().expect("contextual ranking lock");
        session.epoch += 1;
        session.choices.retain(|choice| !removed(&choice.id));
    }

    pub(crate) fn enabled(&self) -> bool {
        self.0.lock().expect("contextual ranking lock").enabled
    }

    pub(crate) fn epoch(&self) -> Option<u64> {
        let session = self.0.lock().expect("contextual ranking lock");
        session.active().then_some(session.epoch)
    }

    pub(crate) fn record(&self, epoch: u64, target: &TargetLease, id: &str) {
        let app = app_basename(target.executable_name.as_deref().unwrap_or_default());
        let mut session = self.0.lock().expect("contextual ranking lock");
        if epoch != session.epoch
            || !session.accepts(&app)
            || trim_js(id).is_empty()
            || string_len(id) > 256
        {
            return;
        }
        session.sequence += 1;
        let sequence = session.sequence;
        while session
            .choices
            .front()
            .is_some_and(|choice| sequence - choice.sequence >= HISTORY_LIMIT as u64)
        {
            session.choices.pop_front();
        }
        session.choices.push_back(Choice {
            app,
            window_id: target.window_id.clone(),
            process_id: target.process_id,
            id: id.into(),
            sequence,
        });
    }

    pub(crate) fn suggestions(&self, target: &TargetLease) -> Vec<String> {
        let mut suggestions = Vec::new();
        let session = self.0.lock().expect("contextual ranking lock");
        let Some(latest) = session.choices.back() else {
            return suggestions;
        };
        let app = app_basename(target.executable_name.as_deref().unwrap_or_default());
        if !session.accepts(&app) {
            return suggestions;
        }

        let mut scores = HashMap::<&str, (usize, f64, u64)>::new();
        let mut previous = None::<&Choice>;
        for choice in &session.choices {
            if choice.app == app {
                let same_window =
                    choice.process_id == target.process_id && choice.window_id == target.window_id;
                let follows_previous = latest.sequence == session.sequence
                    && previous.is_some_and(|previous| {
                        previous.sequence + 1 == choice.sequence
                            && previous.app == latest.app
                            && previous.id == latest.id
                    });
                let age = (session.sequence - choice.sequence) as f64;
                let score = (1.0
                    + 2.0 * f64::from(u8::from(same_window))
                    + 12.0 * f64::from(u8::from(follows_previous)))
                    / (3.0 + age);
                let candidate = scores.entry(&choice.id).or_default();
                candidate.0 += 1;
                candidate.1 += score;
                candidate.2 = choice.sequence;
            }
            previous = Some(choice);
        }
        let mut candidates: Vec<_> = scores
            .into_iter()
            .filter(|(_, (uses, _, _))| *uses >= 2)
            .collect();
        candidates.sort_unstable_by(|(_, (_, a, recent_a)), (_, (_, b, recent_b))| {
            b.total_cmp(a).then_with(|| recent_b.cmp(recent_a))
        });
        suggestions.extend(
            candidates
                .into_iter()
                .take(SUGGESTION_LIMIT)
                .map(|(id, _)| id.to_owned()),
        );
        suggestions
    }
}

#[cfg(test)]
mod tests;
