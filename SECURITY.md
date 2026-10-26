# Security policy

Clipboar stores clipboard history, which often contains passwords, tokens and personal data. Security reports are taken seriously.

## Reporting a vulnerability

**Do not open a public issue.** Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/lodebla/clipboar/security/advisories/new).

Please include the affected component (extension, desktop app, native host), the version, steps to reproduce and the impact. You should receive an acknowledgement within 7 days.

## Supported versions

Only the latest release receives security fixes.

## Scope

In scope, for example:

- reading clipboard history or keys without the passphrase from an encrypted profile;
- a web page or another extension reading history through the content script, messages or the native host;
- breaking the browser ↔ desktop pairing or key handoff;
- plaintext leaks to disk, logs or diagnostics exports.

Out of scope: attacks that need full control of the unlocked user session (malware running as the same user can read the live clipboard anyway), and plain profiles, which are unencrypted by design.
