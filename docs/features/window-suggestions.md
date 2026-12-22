---
title: How Clipboar ranks window suggestions
lastUpdated: 2026-12-21
knowledge:
  - observed
verified_against_commit: 9b1bba7e9b59c60491e9dca52624c11bebe57653
sources:
  - "src-tauri/crates/services/src/paste/ranking.rs | f2920ce843a2e2a67b810eae6a091bbbee208eda | lines 7-184"
  - "src-tauri/crates/services/src/paste/ranking/tests.rs | 276e6b90794036d5ef67160d279061cd1a650aa8 | lines 17-118"
  - "src/pages/DesktopSettingsPage.tsx | f3c1fe43d818e92fabe58a60b9245fa73661dbc4 | lines 1038-1077"
  - "src/shared/paste-suggestions.ts | f8ba951ea2a612215f4b6c1ccf6c0528a086410d | lines 1-28"
---

# How Clipboar ranks window suggestions

With **Suggerisci clip per finestra** enabled, Clipboar can show a likely next clip ahead of a more recent one. Suggestions apply to unfiltered history and **Recenti** in Quick Armory. Pinned clips keep their positions.

## Which pastes count

Clipboar keeps the last 64 single-clip paste commands it sent across all apps. Sending a command does not prove that the target accepted it. A clip qualifies only after at least two recorded pastes into the current app, identified by executable name. They can come from different windows.

The ranker runs locally while automatic paste is on, capture is active, and the profile is unlocked. It skips ignored apps. It uses clip IDs, not clip contents or window titles. Locking the profile, quitting Clipboar, or disabling suggestions clears the session.

## Score per clip

For each eligible clip $c$, let $H(c)$ be its recorded pastes into the current app. Each paste $i$ contributes to the score:

$$
\operatorname{score}(c) = \sum_{i \in H(c)} \frac{1 + 2W_i + 12S_i}{3 + a_i}
$$

- $W_i$ is 1 if both the process ID and window ID match the current destination, otherwise 0.
- $S_i$ is 1 if the paste immediately before $i$ matches the latest paste by both clip ID and app, otherwise 0. A missing event breaks the sequence. The two pastes in a pair can span apps.
- $a_i$ counts subsequent recorded pastes across all apps, not elapsed time. The newest paste has age 0.

The ranker returns up to eight clip IDs in descending score order. The most recent use in the current app breaks a tie.

## Example

Paste `A, B, A, B, A` in one window. Both pastes of `B` followed `A`, the latest choice. Each gets the sequence bonus. Despite three uses of `A`, Clipboar suggests `B` first.

| Clip | Contributions | Score |
| --- | --- | ---: |
| `B` | `15/6 + 15/4` | 6.25 |
| `A` | `3/7 + 3/5 + 3/3` | 2.03 |
