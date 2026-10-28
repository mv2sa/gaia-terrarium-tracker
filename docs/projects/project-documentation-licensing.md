---
project: "Documentation and Licensing"
description: "Newcomer-friendly documentation, clearer validation guidance, and GPL-3.0-or-later licensing."
status: complete
availability: "not-applicable"
availability_note: "Documentation and license maintenance, not an application capability; earlier availability statements are historical."
current: "GPL baseline wording corrected per Owner clarification; GPL license and dependency notices unchanged; focused licensing and documentation checks passed."
next: "Run exact pre-merge validation before publishing this documentation-only correction; no Git history rewrite or deployment."
updated: "2026-10-28"
---

# Project Documentation and Licensing — Execution Tracker

**Owner clarification — 2026-10-28.** Documentation uses GPL-3.0-or-later as Gaia's licensing
baseline; no prior public-distribution history is asserted. Unsupported prior-license grant and
distribution claims have been removed. This is a wording correction, not relicensing: the
first-party license and all third-party notices remain unchanged, as does Git history.
The completed project status and unrelated delivery history are retained. The original completion
conditions below are not evidence that this bounded correction has passed pre-merge validation.

> **Historical scope clarification — 2026-10-27.** The original documentation scope below
> described Keeper AI as a proposal. Current source implements deterministic Reports and bounded,
> optional Gemini review/follow-ups; those delivered slices are no longer proposal-only. The old
> automated provider/report/care and resident-detection pipelines remain retired. Original scope
> and acceptance narration below remain historical, not current availability; licensing wording
> follows the Owner clarification above.

## Outcome

Make the repository understandable to a newcomer who does not know project codenames, state
accurately which AI features are retired or only proposed, and document the project's
GPL-3.0-or-later baseline while preserving third-party license terms. The original delivery framing
was: `complete` is the intended destination of this change set, **not** an acceptance claim;
acceptance is pending the conditions below. The dated clarification above distinguishes that
delivery history from acceptance of the current wording correction.

## Scope

Two lanes, with separate ownership so they cannot collide.

- **Documentation lane.** Descriptive capability-first wording with a codename in parentheses where
  useful, in `README.md`, `docs/README.md`, the source-navigation, validation-evidence, and
  gate-ladder guides, the backend and frontend architecture documents, the install guide, and the
  troubleshooting runbooks. `README.md` links to source navigation and validation evidence. The
  validation guide opens with an overview of the full gate, the receipt, focused versus complete
  checks, the current Linux x64 qualification, and local versus hosted versus deployed evidence.
  Stale optional-AI runtime wording is removed. Retired AI-generated care and report analysis and
  learned resident detection are not described as current; the Keeper AI proposal is described as
  a plan, not shipped code. Local image-quality checks and timelapse stabilization are described
  as image-processing tools that infer nothing about health. Diagnostics bundle guidance points to
  the existing redacted download rather than a planned feature.
- **License baseline lane.** GPL-3.0-or-later licensing, covering `LICENSE`,
  third-party notices, package metadata, and image labels. The license lane owns the exact license
  text and version; this tracker does not restate it. The README License section is written by that
  lane's owner. A focused test keeps the package, image, README, and license notices consistent.

## Decisions and constraints

- Use GPL-3.0-or-later as the first-party licensing baseline and preserve third-party license
  terms. First-party licensing does not relicense third-party code.
- Preserve file names, configuration keys, API paths, and other identifiers verbatim; no broad
  codename replacement. Existing project trackers and their histories are unchanged.
- Documentation budgets stay shrink-only and routing stays intact. Content is moved or tightened
  rather than deleted; the validation guide keeps all of its contracts and history.

## Exclusions

- No runtime, API, test, manifest, Dockerfile, `AGENTS.md`, or policy changes in the documentation
  lane, and no new application features.
- No screenshots, duplicate indexes, personal promotional text, CI or Raspberry Pi promises, or
  waived gates or thresholds.
- No application deployment or restart; this is documentation and licensing metadata only.

## Completion conditions

Delivery is accepted only when all of the following hold for the exact candidate:

1. The exact full local gate (`npm run ci:all`) succeeds on the candidate, with a matching receipt.
2. Independent review of both lanes is approved, including license and third-party-terms review.
3. The merged tree is verified after merge.

Final receipts and review outcomes are recorded in the pull request, not by editing this tracker.
Until they exist, nothing here claims the gate, review, or merge verification has passed.

## Milestone ledger

| Step | Status |
| --- | --- |
| Documentation lane edits | Done in this change set; focused docs checks run by the author |
| License baseline lane | Owned by the license writer; recorded in the same change set |
| Exact full gate, independent review, merged-tree verification | Pending; receipts go in the pull request |
