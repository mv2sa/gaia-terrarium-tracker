---
name: code-review
description: Deep Gaia Terrarium Tracker code review applying the 7-item blocking contract checklist, path-scoped domain instructions, and single-pass sibling-defect sweeps across milestone PRs.
---

# Gaia Code Review Skill

Use this workflow whenever reviewing a Gaia Terrarium Tracker diff or pull request (cloud Copilot Code Review, local `copilot -p '/review ...'`, or local OpenCode review agents).

## 1. Load applicable contracts first

1. Apply every applicable item of the **7-item blocking contract checklist** in `docs/agent/review-planning-guide.md` and the non-negotiable invariants in `AGENTS.md`.
2. Load every matching path-scoped instruction file under `.github/instructions/`:
   - `backend.instructions.md` (`lib/**/*.js`, `routes/**/*.js`, `server.js`)
   - `frontend-design.instructions.md` (`public/**`, `DESIGN.md`, `tests/frontend/**`, `tests/visual/**`)
   - `python.instructions.md` (`vision/**/*.py`, `sensors/**/*.py`, `scripts/**/*.py`)
   - `tools-and-cli.instructions.md` (`tools/**/*.js`, `scripts/**/*.js`)
   - `backup-integrity.instructions.md` (`lib/backup-*.js`, `lib/services/backup-*.js`, `routes/backup-*.js`, `tools/blue-whale/**/*.js`)
   - `project-docs.instructions.md` (`docs/projects/**`)

## 2. Module-by-module deep audit (especially on large milestone PRs)

Audit every changed module systematically rather than sampling only the first few hunks:

- **Error, `catch`, `finally`, and cleanup paths:** Verify failures in secondary reads, logging, or report persistence never skip disarm/OFF commands, lock release, temp-file cleanup, or credential removal; verify cleanup failures fail verdicts rather than masking errors.
- **Cancellation, abort, timeout, and EOF paths:** Verify `AbortSignal`, `SIGINT`/`SIGTERM`, and stdin/TTY EOF propagate through waits, polls, fetches, and interactive prompts; verify mutating/energizing writes check cancellation immediately before dispatch.
- **Hardware actuation safety (`lib/smart-plug-sync/**`):** Verify verified-stop/disarm semantics, physical-shutoff fencing across saves/cancels/resumes, water-load caps and cooldowns, external-thermostat guards, and dedicated test-bulb-only pilot holds.
- **Cross-contract parity:** Compare proof/retention verifiers directly against the live restore path (`docs/backup-restore-semantics.md`), CLI harnesses against production services, and frontend/backend mirrors (`public/app/domain/**` vs `lib/**`).
- **Secret, PII, and path redaction:** Verify structured pre-serialization redaction and leak canaries (IPv4, scoped IPv6, MAC, serials, device IDs, local paths, Digest headers, passwords) and ensure CLI error messages never echo unknown or attached option tokens.
- **Boundary, DST, and decimal math:** Check wall-clock DST edges, leap/partial dates, decimal precision (`parseInt` truncation), and bounded async yielding on the HTTP event loop.

## 3. Single-pass sibling-defect sweep

Whenever you spot a concrete defect class (for example, missing abort guard, post-stringify regex redaction, fail-open flag parsing, unchecked scope mismatch, unescaped HTML, or design-token drift):

1. Search every sibling handler, writer, CLI subcommand, and helper across the PR diff in the **same review pass**.
2. Report **every** affected `file:line` upfront so sibling defects are fixed together rather than trickling across multiple review rounds.

## 4. Reporting discipline

- Report all concrete **high** and **medium** blocking defects with exact `file:line`, affected contract, failure path, and minimal fix. Never silently drop real blockers to meet an arbitrary line cap.
- Ground every blocker strictly in the diff: do not flag narrow pure helpers for capabilities they do not implement, and approve clean diffs with zero invented blockers.
- Separate must-fix blockers from lower-risk follow-up improvements; omit formatting trivia and stylistic nitpicks.
