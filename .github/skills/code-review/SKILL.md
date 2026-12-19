---
name: code-review
description: Deep Gaia Terrarium Tracker code review applying the 7-item blocking contract checklist, path-scoped domain instructions, single-pass sibling-defect sweeps, and bounded convergence rules.
---

# Gaia Code Review Skill

Use this workflow whenever reviewing a Gaia Terrarium Tracker diff or pull request (cloud Copilot Code Review, hosted `/review`, local `copilot -p '/review ...'`, or local OpenCode review agents).

## 1. Load applicable contracts first

1. Apply every applicable item of the **7-item blocking contract checklist** in `docs/agent/review-planning-guide.md`, the convergence rules in `docs/agent/review-convergence.md`, and the non-negotiable invariants in `AGENTS.md`.
2. Load only the matching path-scoped instruction files under `.github/instructions/` and honor their explicit trust-boundary scopes:
   - `backend.instructions.md` (`lib/**/*.js`, `routes/**/*.js`, `server.js`)
   - `frontend-design.instructions.md` (`public/**`, `DESIGN.md`, `tests/frontend/**`, `tests/visual/**`)
   - `python.instructions.md` (`vision/**/*.py`, `sensors/**/*.py`, `scripts/**/*.py`)
   - `tools-and-cli.instructions.md` (`tools/**/*.js`, `scripts/check-compose-env.js`, delivery, release-CI, backup/recovery, migration, sensor, evergreen, mirror, and operational `scripts/local-ci` runners, status publishers, profiles, toolsets, snapshots, and `ae02`/`ae03`/`ae05`/`queue` scripts)
   - `repo-scripts.instructions.md` (pure `scripts/check-*.js` linters excluding `check-compose-env.js`, `scripts/build-*.{js,mjs}`, `scripts/verify-vendor-*.js`, `scripts/test-hygiene/**/*.js`, and pure local-CI lint/guard helpers)
   - `backup-integrity.instructions.md` (`lib/backup-*.js`, `lib/services/backup-*.js`, `routes/backup-*.js`, `tools/blue-whale/**/*.js`, `scripts/blue-whale-*.js`)
   - `project-docs.instructions.md` (`docs/projects/**`)

## 2. Module-by-module deep audit (no early exit on Round 1)

On a full pass (Round 1 or `/review full`), audit **every** changed module systematically rather than stopping at the first blocking defect or sampling only the first few hunks:

- **Error, `catch`, `finally`, and cleanup paths:** Verify failures in secondary reads, logging, or report persistence never skip disarm/OFF commands, lock release, temp-file cleanup, or credential removal; verify cleanup failures fail verdicts rather than masking errors.
- **Cancellation, abort, timeout, and EOF paths:** Verify `AbortSignal`, `SIGINT`/`SIGTERM`, and stdin/TTY EOF propagate through waits, polls, fetches, and interactive prompts; verify mutating/energizing writes check cancellation immediately before dispatch.
- **Hardware actuation safety (`lib/smart-plug-sync/**`):** Verify verified-stop/disarm semantics, physical-shutoff fencing across saves/cancels/resumes, water-load caps and cooldowns, external-thermostat guards, and dedicated test-bulb-only pilot holds.
- **Cross-contract parity:** Compare proof/retention verifiers directly against the live restore path (`docs/backup-restore-semantics.md`), CLI harnesses against production services, and frontend/backend mirrors (`public/app/domain/**` vs `lib/**`).
- **Proportional secret, PII, and path redaction:** For operational CLIs handling live devices, credentials, or private backups, verify pre-serialization structured redaction via `tools/shared/cli-redaction.js` (or `lib/diagnostics-redaction.js`) and ensure CLI errors never echo attached option tokens. Do **not** demand hardware/IPv6/MAC/Digest regex leak canaries on local repo-metadata linters or build scripts (`repo-scripts.instructions.md`), and never push iterative custom regex patching across rounds.
- **Boundary, DST, and decimal math:** Check wall-clock DST edges, leap/partial dates, decimal precision (`parseInt` truncation), and bounded async yielding on the HTTP event loop.

## 3. Single-pass sibling-defect sweep & delta convergence

- **Full pass (Round 1):** Whenever you spot a concrete defect class (for example, missing abort guard, fail-open flag parsing, unchecked scope mismatch, unescaped HTML, or design-token drift), search every sibling handler, writer, CLI subcommand, and helper across the PR diff in the **same review pass** and report **every** affected `file:line` upfront.
- **Delta pass (Round 2+):** Focus on (a) verifying prior findings, (b) auditing the new author delta plus direct callers/callees, and (c) when `baseAdvanced` is true (`base-sync-base.patch` non-empty), auditing all PR changed files for base-compatibility breakages, including untouched PR lines. Outside base-compatibility breakages, do not raise new Medium/Low issues on lines unchanged since the prior reviewed HEAD; report or escalate any genuinely discovered **Critical or High** security, silent data-loss, safety/welfare, or corruption blocker on an untouched line (`[Missed in earlier round — High/Critical]`) rather than approving over it.
- **Respect declared scope and verified dispositions:** Use the PR's `## Scope & Non-goals` to route genuinely unrelated improvements to non-blocking notes, and verify author `Declined` claims directly against the code, tests, and base policy. Never waive an unresolved in-scope blocking defect (especially security, safety/welfare, or data-integrity) based on a PR author's unilateral `Deferred` comment alone — require explicit owner/maintainer acceptance. Never oscillate against a recorded maintainer choice unless the code contradicts its stated rationale.

## 4. Reporting discipline

- Report all concrete in-scope **high** and **medium** blocking defects (Round 1) or delta regressions + Critical missed blockers (Round 2+) with exact `file:line`, affected contract, failure path, and minimal fix. Never silently drop real blockers on Round 1 or stop after reporting only one defect.
- Ground every blocker strictly in the diff and real trust boundary: do not flag narrow pure helpers or local repo linters for capabilities outside their scope, and approve clean diffs with zero invented blockers.
- Separate must-fix blockers from lower-risk follow-up improvements; omit formatting trivia and stylistic nitpicks.
