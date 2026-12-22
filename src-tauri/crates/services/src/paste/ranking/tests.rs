use super::*;
use crate::testing::scripted_lease;

fn enabled() -> ContextualRanking {
    let ranking = ContextualRanking::default();
    ranking.configure(&DesktopSurfaceSettings {
        contextual_ranking: true,
        ..Default::default()
    });
    ranking
}

fn learn(ranking: &ContextualRanking, target: &TargetLease, id: &str) {
    ranking.record(ranking.epoch().unwrap(), target, id);
}

#[test]
fn paste_ranking_requires_repeated_choices_and_uses_the_previous_pair() {
    let ranking = enabled();
    let target = scripted_lease();
    assert!(ranking.suggestions(&target).is_empty());
    learn(&ranking, &target, "B");
    assert!(ranking.suggestions(&target).is_empty());
    for id in "BBABCABCAB".chars() {
        learn(&ranking, &target, &id.to_string());
    }
    assert_eq!(ranking.suggestions(&target)[0], "C");
    let other_app = TargetLease {
        executable_name: Some("other.exe".into()),
        ..target.clone()
    };
    assert!(ranking.suggestions(&other_app).is_empty());
    let unknown = TargetLease {
        executable_name: None,
        ..target
    };
    assert!(ranking.suggestions(&unknown).is_empty());
}

#[test]
fn paste_ranking_matches_basename_and_requires_both_window_identifiers() {
    let ranking = enabled();
    let target = scripted_lease();
    let other_process = TargetLease {
        process_id: target.process_id - 1.0,
        executable_name: Some(r"C:\Apps\NOTEPAD.EXE".into()),
        ..target.clone()
    };
    for _ in 0..2 {
        learn(&ranking, &target, "here");
        learn(&ranking, &other_process, "there");
    }
    let unrelated = TargetLease {
        executable_name: Some("other.exe".into()),
        ..target.clone()
    };
    learn(&ranking, &unrelated, "neutral");
    assert_eq!(ranking.suggestions(&target), ["here", "there"]);
    assert_eq!(ranking.suggestions(&other_process), ["there", "here"]);
    let other_window = TargetLease {
        window_id: "0x2".into(),
        ..target
    };
    assert_eq!(ranking.suggestions(&other_window), ["there", "here"]);
}

#[test]
fn paste_ranking_bounds_the_results_and_evicts_old_choices() {
    let ranking = enabled();
    let target = scripted_lease();
    learn(&ranking, &target, "old");
    learn(&ranking, &target, "old");
    for i in 0..10 {
        for _ in 0..2 {
            learn(&ranking, &target, &i.to_string());
        }
    }
    let other = TargetLease {
        executable_name: Some("other.exe".into()),
        ..target.clone()
    };
    for _ in 0..44 {
        learn(&ranking, &other, "other");
    }
    assert_eq!(
        ranking.suggestions(&target),
        ["9", "8", "7", "6", "5", "4", "3", "2"]
    );
    ranking.discard(|id| id == "9");
    assert_eq!(
        ranking.suggestions(&target),
        ["8", "7", "6", "5", "4", "3", "2", "1"]
    );
    assert!(!ranking.suggestions(&target).contains(&"old".into()));
}

#[test]
fn paste_ranking_lock_and_disable_invalidate_pending_pastes() {
    let ranking = enabled();
    let target = scripted_lease();
    learn(&ranking, &target, "clip");
    let before_lock = ranking.epoch().unwrap();
    ranking.set_locked(true);
    assert!(ranking.epoch().is_none());
    ranking.set_locked(false);
    ranking.record(before_lock, &target, "clip");
    learn(&ranking, &target, "clip");
    assert!(ranking.suggestions(&target).is_empty());
    let before_disable = ranking.epoch().unwrap();
    ranking.configure(&DesktopSurfaceSettings::default());
    ranking.configure(&DesktopSurfaceSettings {
        contextual_ranking: true,
        ..Default::default()
    });
    ranking.record(before_disable, &target, "clip");
    learn(&ranking, &target, "clip");
    assert!(ranking.suggestions(&target).is_empty());
}

#[test]
#[ignore = "run explicitly in release mode to time production paste ranking"]
fn paste_ranking_benchmark() {
    use std::{hint::black_box, time::Instant};

    let target = scripted_lease();
    let empty = enabled();
    let trained = enabled();
    for index in 0..30 {
        learn(&trained, &target, &(index % 15).to_string());
    }
    for _ in 0..34 {
        learn(&trained, &target, "top");
    }
    let cores = std::thread::available_parallelism().unwrap();
    let load = std::fs::read_to_string("/proc/loadavg").unwrap_or_else(|_| "unavailable".into());
    println!(
        "Available logical cores: {cores}, system load: {}",
        load.trim()
    );
    const ITERATIONS: u32 = 2000;
    for round in 0..5 {
        let cases = [("empty", &empty, None), ("trained", &trained, Some("top"))];
        for index in [round % 2, (round + 1) % 2] {
            let (label, ranking, expected) = cases[index];
            let start = Instant::now();
            for _ in 0..ITERATIONS {
                let ids = black_box(ranking.suggestions(black_box(&target)));
                assert_eq!(ids.first().map(String::as_str), expected);
            }
            println!(
                "Round {} {label}: {:.0} ns/op",
                round + 1,
                start.elapsed().as_nanos() as f64 / f64::from(ITERATIONS)
            );
        }
    }
}
