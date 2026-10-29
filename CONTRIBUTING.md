---
lastUpdated: 2026-10-28
---

# Contributing to Clipboar

Bug reports, fixes and features are welcome.

## Setup

```bash
npm ci
npx vitest run          # must pass before you open a pull request
```

See [README.md](README.md#build-from-source) for build commands and [AGENTS.md](AGENTS.md) for the full test map: which suite covers what and how to run E2E suites.

## Before opening a pull request

- Keep changes focused. Open an issue first for large features or architectural changes.
- Add or update tests for behavior you change. Unit tests live in `tests/unit/`, mirroring the source folders.
- Run `npx vitest run`. If you touched the extension UI, also run the Playwright suite (`npm run build:extension:chrome && npm run test:e2e`).
- If you change data flow, storage, crypto, sync or the module layout, update [ARCHITECTURE.md](ARCHITECTURE.md).
- Don't bump the version in a pull request. Maintainers run `npm run version:patch|minor|major` at release time. `package.json` is the single source of truth, synced to `src-bex/manifest.json` and `src/shared/version.ts`.

## Code conventions

- TypeScript everywhere. Pure, platform-independent logic goes in `src/shared/`.
- All UI uses Preact and TSX, built by Vite. Shared history UI lives in `src-bex/history-panel/`; Settings, onboarding, and pairing components live in `src/`. Reuse shared controls from `src-bex/ui/controls.tsx` and the existing Select/SegmentedControl components.
- Every IPC/message boundary validates its input. Add hostile-input cases to `tests/security/` when you add a channel.
- Never log clipboard contents, passphrases or keys (`tests/security/log-audit.test.ts` enforces this).
- The UI copy is Italian. Keep new strings consistent with the existing wording.

## Releases

Maintainers push a tag `v<version>` that matches `package.json`. The [release workflow](.github/workflows/release.yml) builds the extension zips and the Windows installer and attaches them to a GitHub release.
