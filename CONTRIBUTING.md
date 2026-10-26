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
- Run `npx vitest run`. If you touched the extension UI, also run the Playwright suite (`npx quasar build -m bex -T chrome && npm run test:e2e`).
- If you change data flow, storage, crypto, sync or the module layout, update [ARCHITECTURE.md](ARCHITECTURE.md).
- Don't bump the version in a pull request. Maintainers run `npm run version:patch|minor|major` at release time. `package.json` is the single source of truth, synced to `src-bex/manifest.json` and `src/shared/version.ts`.

## Code conventions

- TypeScript everywhere. Pure, platform-independent logic goes in `src/shared/`.
- History UIs are Preact (`src-bex/history-panel/`, `src-bex/tooltip/`, `src-bex/quick-armory/`). Settings pages are Vue/Quasar.
- Every IPC/message boundary validates its input. Add hostile-input cases to `tests/security/` when you add a channel.
- Never log clipboard contents, passphrases or keys (`tests/security/log-audit.test.ts` enforces this).
- The UI copy is Italian. Keep new strings consistent with the existing wording.

## Releases

Maintainers push a tag `v<version>` that matches `package.json`. The [release workflow](.github/workflows/release.yml) builds the extension zips and the Windows installer and attaches them to a GitHub release.
