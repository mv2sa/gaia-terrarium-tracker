---
applyTo: "scripts/check-architecture.js,scripts/check-baseline-frozen.js,scripts/check-bundle-size.js,scripts/check-complexity.js,scripts/check-coverage-ignores.js,scripts/check-deadcode.js,scripts/check-design-drift.js,scripts/check-docs-size.js,scripts/check-file-size.js,scripts/check-html-drift.js,scripts/check-local-ci-parity.js,scripts/check-observation-writes.js,scripts/check-pr-size.js,scripts/check-project-docs.js,scripts/check-resident-consumers.js,scripts/check-schema-versions.js,scripts/check-test-hygiene.js,scripts/build-*.js,scripts/build-*.mjs,scripts/verify-vendor-*.js,scripts/test-hygiene/**/*.js,scripts/local-ci/fast-push.js,scripts/local-ci/commit-checks.js,scripts/local-ci/public-pr-workflow-guard.js,scripts/local-ci/command-manifest.js,scripts/local-ci/lint.js,scripts/local-ci/test-source-lint*.js"
---

# Repository maintenance and lint-gate script instructions

These pure repository checkers (excluding deployment preflight `scripts/check-compose-env.js`, which is governed by `tools-and-cli.instructions.md`), asset builders, vendor verifiers, and fast-push/lint helpers run against repository files and Git metadata — they do **not** talk to live hardware, manage device/service credentials, or process private animal-care backups. Apply proportional hygiene rules only:

- **No shell interpolation:** Invoke subprocesses (`git`, `node`, linters) with `execFileSync` / `spawn` argument arrays rather than shell command strings.
- **Controlled subprocess diagnostics:** Pipe child `stderr` explicitly (`stdio: ['ignore', 'pipe', 'pipe']` or equivalent) when capturing subprocess output so raw tool errors or environment paths do not spill unmanaged onto `process.stderr`. Never echo `process.env` secrets in diagnostics.
- **Deterministic exit codes & clean exports:** Export testable helpers cleanly for Jest unit tests, avoid side effects on `require()`, and return deterministic non-zero exit codes on gate failure.
- **No ad-hoc hardware/PII regex redactors:** Do **not** demand RFC-complete IPv6, MAC, Digest-header, or quoted-filename regex leak canaries on these local repository linters or build scripts. When a script emits structured errors or paths that genuinely need sanitization, omit untrusted free-text fields structurally or reuse `lib/diagnostics-redaction.js` / `tools/shared/cli-redaction.js` rather than hand-rolling per-script regexes.
