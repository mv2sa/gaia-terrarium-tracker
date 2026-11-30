---
project: "Logbook"
description: "Resident-linked keeper notes and an optional keeper-set resident weight target."
status: complete
availability: "current"
availability_note: "Resident-linked keeper notes, current-text and date filters, revision history and keeper-set weight targets are implemented."
current: "Complete: LB-10 adds a resident-scoped note finder in source. The last recorded Logbook deployment is 3.8.1 (LB-09)."
next: "None. Follow-ups: measure live resident-note scan cost; resident length records in #842."
updated: "2026-11-27"
---

# Project Logbook

Issue: #597. Project Ecdysis EX-04 (#628)
delivered resident weights, correction history, unit preference and export. Logbook delivers the
remainder of #597 only: explicit resident-associated caretaker notes and an optional keeper-set
resident weight target. Structured wellness events, medications, reminders, attachments,
correlations and veterinary summaries remain out of scope.

Contracts: [`docs/features/resident-notes.md`](../features/resident-notes.md) and the target
sections of [`resident-weights.md`](../features/resident-weights.md) and
[`resident-weights-ui.md`](../features/resident-weights-ui.md). Copy follows
[`docs/safety-confidence.md`](../safety-confidence.md); data rules follow
[`docs/backup-restore-semantics.md`](../backup-restore-semantics.md).

## Outcome

A keeper opens a resident's card in Residents & Care and, directly below **Weight history**, opens
that resident's notes: every note explicitly associated with the resident across all dates, with
its latest text and accessible revision history. They can add and edit notes there and from the
existing day editor; the Timeline shows them labeled with the resident. The weight graph shows an
optional keeper-set target band with readable bounds. No existing observation line is rewritten,
no note is attributed to a resident automatically, and nothing reads as a health verdict.

## Locked decisions

1. **Resident notes are a new line type in the existing day file.** `type: "resident_note"` lines
   are appended to `<date>-observations.jsonl`, the same store as the general caretaker note.
   Caretaker-note surfaces stay type-filtered, so earlier releases and existing surfaces never show
   a resident note as the day's general note. Raw readers and row counts do include resident-note
   rows; the per-consumer contract is in the feature document.
2. **Identity and revisions are append-only.** A note's root revision ID is its stable `note_id`;
   every edit appends a line with its own `revision_id` and a `revises` link to the current leaf. A
   note's date never changes, and every revision is written to that date's file. Nothing is deleted.
   Writes hold the enclosure baseline mutation lock, then append through the observation log store.
3. **Explicit association only.** The resident is always chosen by the keeper. There is no default
   from the primary resident, the only resident, or note text, and no automatic attribution of
   existing general notes.
4. **Strict scope.** Resident-scoped reads and all writes require explicit registered terrarium and
   resident identifiers. The read-only date view instead requires an explicit registered terrarium
   and strict date, and includes resident identifiers on both items and unavailable entries.
   Supplying both selectors is 400; an explicit unknown resident never falls back to the date view.
   Unknown, stale, cross-resident and cross-enclosure scope is rejected, never defaulted.
5. **Damage is contained, never guessed.** A chain that breaks the version 1 rules is reported as
   unavailable; an older revision is never shown as current and a fork never picks a winner.
6. **Target is configuration, not evidence.** The optional target lives beside the unit preference
   in `care/resident-weight-preferences.json`. It has no history; the UI labels it
   **Current keeper-set target** and never assesses older points against it. One shared validator
   covers runtime reads and every restore path.
7. **Rollback-compatible preference documents.** Writing a target always keeps a valid `unit` on
   the resident row, so releases that validate only `unit` continue to accept the file.
8. **Linking an existing general note is explicit and non-destructive** (LB-06): it appends an
   ordinary root revision with a verbatim copy of the text and server-built source provenance. The
   general note is never edited or relabeled. The `source` field is reserved in version 1.

## Milestone ledger

| Milestone | Scope | Depends on | Status |
| --- | --- | --- | --- |
| LB-00 | Tracker, feature contracts, copy review. Docs only. | — | Done (#838) |
| LB-01 | Weight target backend: set/clear endpoint, history DTO field, shared validator for runtime and restore, rollback compatibility. | LB-00 | Done (#839) |
| LB-02 | Weight target UI: set/clear form, labeled graph band or equal-bounds line, readable bounds, unit conversion, style guide and visual baselines. | LB-01 | Done (#839) |
| LB-03 | Resident notes backend: list, date view, create and revise endpoints; version 1 schema; locks, idempotency, quarantine, bounded scan; backup/restore round trips; authorization and Arcadia declarations; demo fixtures. | LB-00 | Done (#840) |
| LB-04 | Day editor and Timeline (`/api/timeline`): show, add with explicit resident choice, and edit resident notes; refresh after save. | LB-03 | Done (#840) |
| LB-05 | Resident notes dialog from the Residents & Care card. | LB-03 | Done (#840) |
| LB-06 | Explicitly link an existing general note to a resident. | LB-04, LB-05 | Done (#840) |
| LB-07 | Keeper feedback: rounded converted weights, `Notes: <name>` title, no separate Add note button or helper text, character counter, caretaker log reverted to its original UI plus a "Note for" resident dropdown, linking UI removed (API kept). | LB-06 | Done |
| LB-08 | Follow-ups: 400 with `{code,error,retryable}` for malformed `terrarium` on every scoped route; synthetic Arcadia resident notes. | LB-06 | Done |
| LB-09 | Owner follow-up: resident-note edits save last-write-wins (no epoch or stale-version conflict; every version kept); conflict review UI removed; Notes dialog form behind an **Add note** button above the history; log option renamed **Enclosure**. | LB-07 | Done |
| LB-10 | Notes dialog: find a remembered phrase or calendar day in the current text of one resident's loaded notes, without searching revisions or making a new request. | LB-09 | Source only |

Issue #597 closes only after every milestone, including LB-02, is merged and deployed.

The weight target (LB-01 → LB-02) and notes (LB-03 → LB-05) lanes are independent. One
integration owner holds shared composition: the resident card, route wiring and service wiring.

## Acceptance checks (from #597)

1. Add a resident-linked note from its card, reopen, edit, and see the current text with accessible
   revision history; earlier observation lines are byte-identical.
2. General notes, legacy notes and other residents' notes never appear as this resident's notes;
   separate notes on the same date remain distinct.
3. Resident notes appear through the day and Timeline paths without changing other residents' or
   general notes. No automatic attribution.
4. A configured target shows exact bounds and a labeled band in the selected unit; clearing removes
   it. Unit changes and targets never alter measurements; older points are not assessed against it.
5. Multiple and archived residents, arbitrary terrariums, demo isolation, authorization,
   backup/restore and existing observation readers are covered by focused tests. No verdicts.

## Evidence commands

- Docs: `node scripts/check-project-docs.js`, `npm run check:docs-size`, `npm run lint:md`.
- Backend: `npm test` with behavior tests for scope, idempotency, revision conflicts, byte
  preservation of existing lines, backup line retention and rollback-compatible preferences.
- Frontend: focused Vitest, `test:smoke`, `test:visual`, `check:bundle`, `check:design`, 320/390.
- Pre-merge: `npm run ci:all`.

## Delivery evidence

- **Weight target (#839):** LB-01 and LB-02 merged together after an @oracle review (FIX-FIRST on
  preference-only restores, fixed) and reviewer-agent reviews (focus after target saves and epoch
  conflicts, fixed and approved). Full gate passed on the pushed tree.
- **Resident notes (LB-03 to LB-06):** one integrated PR. Backend reviews: LB-03 FIX-FIRST twice (9
  then 5 items), LB-04 Timeline FIX-FIRST (5 items), all fixed with proving tests. Frontend reviews:
  LB-05 focus, LB-04 authority loss and Back/Forward, all fixed and approved; LB-06 approved.
- **Rollback rehearsal (3.6.1, `bbae1c0a`):** the unchanged 3.6.1 caretaker-note service, observations
  list and range reader, diagnostics markdown, Timeline note source, v1 backup line filter, resident
  weight preference read/write, and backup export → restore preview → apply ran against mixed day
  files with resident-note revisions after the last general note, plus an unterminated line. 8/8
  checks passed on 2026-10-01: the general note stays the day's note, a 3.6.1 save preserves every
  prior byte, caretaker surfaces exclude resident notes, backup and restore keep them (with the v1
  blank-line and trailing-newline normalization), and a preferences document with a target is read
  and preserved by 3.6.1.
- **Scope errors:** first shipped with the shared middleware's 404 for malformed `terrarium`
  identifiers; LB-08 changed every scoped route to 400 `TERRARIUM_INVALID` (malformed) and 404
  `TERRARIUM_NOT_FOUND` (unknown), with `{code,error,retryable}` and `no-store`.

- **Keeper feedback (LB-07) and follow-ups (LB-08):** one PR. Reviews: rounding, character limits
  and the Notes/log redesign by the reviewer agent (REQUEST CHANGES on conflict review, focus and
  picker height, then APPROVE); 400 validation and Arcadia notes by @oracle (FIX-FIRST on the
  shared id pattern, the active-demo bypass and the archived resident's occupancy, then SHIP).
  Owner decisions: remove the linking UI (API kept), and the log edits the resident's latest note.
  Character limits replace byte limits; a rollback to 3.7.0 shows a longer non-ASCII note as
  unavailable until rolled forward, with no data change.

- **Last write wins (LB-09):** owner decision after asking why log conflicts were possible. Edits
  now attach to the current version under the day lock (no epoch or stale-version 409; 3.8.0 tabs
  still accepted). @oracle FIX-FIRST three times on append-time integrity (target-day-only
  projection, newly appearing day files, then create and link): all three writers now re-validate
  day-file membership and identity, rebuild the enclosure ledger and re-check operation IDs (and
  linked sources) before appending. Reviewer agent: Reload recovery and focus fixes, then APPROVE.

## Release

- **3.7.0** reserved at `0bd424f0` (merge of #840; tree identical to the gated candidate `2c8c56c1`).
  Published to both GHCR names with index digest
  `sha256:adaf71f02b1258cef83274cf985f4178560622d3677de7302809c3394d62a62b` (amd64 and arm64
  children identical); `verify-dual-image` and the published-metadata check passed.
- Deployed to the homelab on 2026-10-01 by pinning that digest in `TERRARIUM_IMAGE_REF` and running
  the internal Compose commands. `/api/version` reports 3.7.0, revision `0bd424f0`, app-data
  format 2; the container is healthy with zero restarts as UID 10001. New routes return 401 without
  a session. Rollback target: the 3.6.1 digest `sha256:4bf28b3b…ec81ef`.
- The integration gate surfaced two regressions that were fixed before merge (silent general-note
  close restored; closing the log during the lazy resident-section load). The release push gate hit
  one transient `socket hang up` in an unrelated Evergreen browser test; the unchanged retry passed.

- **3.8.0** (LB-07 and LB-08, #843) reserved at `366aef00`, whose tree is identical to the gated
  candidate `12a43bb9`. Index digest
  `sha256:678109c0ef14bdd47ec0aeb59984ff399fe06f7170c14790482ec9d6e3d7fd02` in both GHCR names
  (amd64 and arm64 children identical); `verify-dual-image` and the metadata check passed.
  Deployed 2026-10-02: `/api/version` reports 3.8.0, revision `366aef00`, app-data format 2; healthy,
  zero restarts, UID 10001. Rollback target: the 3.7.0 digest `sha256:adaf71f0…a62a62b`.

- **3.8.1** (LB-09, #845) reserved at `9cf4c28e`, the merge of #845, whose tree is identical to the
  gated candidate `c5c67a10`. Index digest
  `sha256:a13afd6dd1480fb75f1943aa351cc85bb00a0aeda8e8a3f190c51a01553b2ee1` in both GHCR names; the
  published-metadata check passed. Deployed 2026-10-02: `/api/version` reports 3.8.1, revision
  `9cf4c28e`, app-data format 2; healthy, zero restarts, UID 10001. Rollback target: the 3.8.0
  digest `sha256:678109c0…d7fd02`; 3.8.0 reads rows written by 3.8.1 unchanged.
- The first gate run failed only because the checkout moved to a newer commit mid-run; the pre-push
  gate then passed on the exact candidate.

## Follow-ups

- LB-10 acceptance distinguishes no matches from incomplete or failed history and keeps real note
  drafts and retry behavior intact. Synthetic checks cover scoped filtering, focus, and unchanged
  observation bytes. The stock exact-candidate full gate still governs source delivery;
  this slice authorizes no deployment.
- Measure the resident-note scan (time and bytes) on the live enclosures after LB-03 deploys; add
  an index or cache only if the measurement justifies it, keeping the same semantics.
- Resident body length alongside weight, possibly as two collapsible sections: #842.
