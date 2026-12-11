---
project: "Resident Save Order"
description: "Restore resident-detail saves without changing canonical roster topology or historical records."
status: complete
availability: "current"
availability_note: "Fix merged in PR #1041 (79058a74); 3.16.19 reserved in PR #1042 (9bf19039). Live rollout not freshly verified here."
current: "PR #1041 (79058a74) merged the resident-detail save fix to master; PR #1042 (9bf19039) reserved release 3.16.19."
next: "Source delivery and release reservation are complete; physical acceptance and live deployment verification remain separate."
updated: "2026-12-10"
---

# Resident Save Order

## Objective and approved boundaries

After adding a resident, ordinary resident details must save immediately and after reopening
Settings, including when archived residents exist or the primary resident is not first in the
stored roster. Environmental Setup and Bioactive Inventory share this save path and must continue
to work. Preserve the existing primary-first display and separate archived section.

The Owner authorized implementation, focused and exact-candidate verification, independent review,
necessary PRs and merges, documentation, milestone app-only deployment and safe merged-lane cleanup.
Deployment is not physical Owner acceptance. Existing data, migration, hardware, provider,
credential, rename and other operational holds remain unchanged.

The isolated branch starts at `6a181a17` on the current integration base. The unrelated primary
checkout loading-splash edit and other sessions' worktrees remain untouched.

## Cause and fixed contract

Lifecycle creation appends a resident to the canonical authority array. The browser intentionally
renders active residents primary-first and archived residents separately. The old collector emits
active DOM order followed by archived entries, but the backend compares resident ID and active state
at each canonical array position. This presentation-to-wire reorder produces
`BASELINE_TOPOLOGY_CONFLICT` even after a fresh load.

The repair is confined to collection: merge editable fields by resident ID, preserve the supplied
baseline's canonical order for known residents and retain legacy behavior for genuinely new rows.
Do not silently remove unknown IDs, restore missing active rows, or replace primary selection from
the baseline. Real identity, membership, active-state and primary changes must remain visible to
the unchanged server guard. Preserve raw resident metadata and archived records. No schema/API
redesign, data migration, record rewrite, layout change or weakened conflict check is in scope.

## Ownership and steps at the source-candidate freeze

- [x] RS-01 Serializer and focused frontend regressions: implementation lane owns
  `public/app/features/residents/roster.js` and the existing roster Vitest file.
- [x] RS-02 Boundary regressions: separate test lane owns the existing baseline service test and
  Evergreen resident-context browser journey; no production backend edits.
- [ ] RS-03 Integration: parent owns documentation, independent artifact verification, read-only
  independent review and exact integrated full local acceptance.
- [ ] RS-04 Delivery: parent owns reviewed/gated source delivery, immutable release and app-only
  deployment verification, rollback evidence, Owner handoff and safe owned-lane cleanup.

## Evidence path

Frontend checks cover interleaved active/archived records, primary-not-first display, ID-bound
profile edits, archived-only and empty states, unchanged inputs and existing add/remove compatibility.
Backend assertions retain rejection of genuine ID/order/status/primary changes. A real isolated
browser journey uses lifecycle APIs, saves ordinary details, reloads and verifies persistence without
stubbing baseline or lifecycle responses. Profile saves must not change occupancy history.

Use the focused Vitest roster, care-profile, lifecycle-dialog and baseline-context files; the
baseline service Jest file; and the Evergreen resident-context browser regression. Inspect test
hygiene and structural checks before the exact full `npm run ci:all` gate. Full acceptance, independent
review, merged identity, release identity and deployed health remain separate evidence classes.

## Execution evidence

- Read-only investigation traced lifecycle append, display ordering, collection, positional server
  comparison and the exact conflict toast. The Owner confirmed that reloading does not clear it.
- Independent read-only frontend review supports the bounded collector repair. No runtime test or
  production-data inspection was claimed during planning.
- Implementation and test lanes have disjoint write ownership. Controlled validation-toolset
  preparation is parent-owned and separate from acceptance.
- Parent independently passed 79 tests across roster, care-profile, lifecycle-dialog and baseline
  context suites, plus focused test hygiene and whitespace checks. Independent source review found
  no must-fix defects; an explicit unchecked-primary fallback assertion was added as a test-only
  follow-up. Boundary and full-gate evidence remain pending.
- Controlled toolset preparation and delivery doctor pass. Fresh-worktree group-writable hook
  boundary modes were corrected only in the owned checkout and its worktree-private Git metadata;
  canonical hooks were then prepared successfully. No user hook configuration or primary edit changed.
- Parent independently passed all 15 Evergreen browser cases, including real create/archive,
  non-first-primary, post-reload second save, reactivation and succession flows. Responses, fresh
  API reads and reloads preserve resident order, primary identity, archive metadata and exact
  occupancy periods. Environmental targets persist as exactly 22–25 Celsius; inventory edits persist.
- The baseline service's seven tests pass independently. New multi-resident assertions retain
  rejection of reordered, missing, replaced, active-state-altered and primary-altered topology.
  Focused hygiene passes on all three changed test files; the old collector fails exactly three
  new ordering assertions in an isolated baseline source archive while the corrected roster passes.
- Initial diagnostic browser runs had passing cases but nonzero command exit because the visual
  reporter refused group-writable task scratch. Correcting only the owned scratch parent permissions
  makes the complete canonical command and its browser-role report pass; no reporter/gate changed.
- Independent integrated source/test review found no material findings. Frontend build and measured
  bundle checks pass without generated-asset changes. Exact integrated gate, final committed review
  binding, source delivery and deployment remain explicitly pending at this source-candidate freeze.

## Accepted source and delivery checkpoint

The immutable, reviewed implementation is local commit
`56e969223548f9a12a9220deca3917c77c9c9afc` on `fix/resident-save-order`, tree
`70618f9df89ca87c852879300f0349639d1e597a`, based on `6a181a17`. The complete local gate passed
all 43 commands in run `85e21f9d-5ea1-4c3c-880c-5399461b25a4`, fingerprint
`0a38f566623489cdc348168cb2cf550bc267fcf818abddac414c98b54f9e2a70`. The final independent
exact-source review approved that head, tree, base and receipt; retained review artifact SHA-256 is
`446e144643bc98d6a7336c4dcb7ffdba367092a99457c87271747f5c4191675c`.

An earlier same-tree full run failed one inherited Auth v2 default-five-second timeout; eight browser
and visual commands were not started in that failed run. The failed evidence remains retained.
Focused startup initially timed out once, then three bounded runs and a Babel-coverage diagnostic
passed at the original deadline, followed by the successful complete gate. No auth code, deadline,
threshold or gate changed. The intermittent auth deadline is a separate reliability follow-up.

Source push operation `86afce0363d256acd2c3bfce05a4f866` was interrupted by the parent's short
outer command deadline. It retains `created`, `authorized` and `intent`, with a current reservation
and no response, verification or terminal outcome. Independent diagnosis and parent verification
confirm the original supervisor, worker and registered groups ended and native supervision sealed
terminal-confirmed. The absent remote branch does not prove that no remote effect ever occurred.

The existing supported successor recovery is merge-only; no safe mutating command can recover this
unresolved push. Never retry around its reservation, clear locks, modify journal records or bypass
source admission. The Owner selected **Preserve checkpoint for tooling owner** rather than authorize
new recovery implementation. No PR, merge, release or deployment was completed for this correction.
The live app was rechecked at 3.16.18 / `fbf2af6a`, format 2, without this fix.

This append-only evidence and paused metadata are a separate, local documentation checkpoint, not
part of the implementation's accepted tree and not a new full-gate claim. The accepted source branch,
private receipt/review/supervision evidence, current reservation and owned worktree remain preserved.
PR/merge, immutable publication, app-only deployment and rollback verification, final delivery
closeout and safe merged-lane cleanup remain blocked pending approved tooling recovery. Unrelated
primary-checkout edits and other sessions' worktrees remain untouched.

## Delivery resumed after upstream recovery tooling

The Owner explicitly resumed integration, PR, independent review and deployment on 2026-11-05.
`origin/master` at `a29c3a74` includes the supported interrupted-push recovery implementation from
PR #1039 (`c782db4b`). The paused documentation checkpoint was retained, then that upstream state
was merged into `fix/resident-save-order` at `82f8f4ef` without conflicts. Upstream changed neither
the four resident source/test paths nor the qualified toolset's package/requirements inputs.

The earlier implementation acceptance remains historical evidence only. The new comparison base,
delivery policy and documentation require fresh exact-candidate local acceptance and final review.
Use the supported recovery procedure against the retained operation and its sealed supervision
evidence; do not clear journals or bypass source admission. All existing data, hardware, provider,
credential and other holds remain unchanged. Production verification and Owner acceptance remain
separate from source delivery.

Recovery requires a successor branch distinct from the original predecessor, so delivery continues
on `fix/resident-save-order-recovered`. The old operation's remote ref is not replayed or rewritten.
Fresh focused acceptance passes all 79 frontend tests, seven baseline-service tests and strict
changed-test hygiene. Delivery doctor confirms the existing qualified toolset and hooks are ready.
The system disk has little remaining space; the initial resumed validation used private scratch on the
established disk-backed media volume rather than deleting unrelated data, caches or worktrees.

That complete attempt failed run `c7e32abf-b129-46c0-89bf-6fa971743ebe`: the Node corpus had
18 failures in 12 suites, while 19,548 tests passed; the eight browser/visual commands were not started.
It is failed evidence, not acceptance. Bounded durable-write measurements found the media volume's
median atomic transaction approximately thirteen times slower than fast scratch. Independent
diagnosis also found an inherited backup-test classifier that treats any repository path containing
`media` as the media fixture, explaining its missing application manifest at that scratch location.

All 12 affected suites subsequently pass in focused fast-scratch checks at their original deadlines.
Native recovery's setup initially refused exposed hook/dependency modes in ordinary diagnostic inputs;
the owned hook source was secured and only this worktree's dependency link changed to its already
qualified private dependencies. No direct repair of shared dependencies or prepared payloads was made. The
recovery cut refusal did not reproduce under those focused conditions; no production fix is claimed.

Only two completed, exclusively owned diagnostic directories were archived to private media storage,
compared byte-for-byte with their originals and hashed before removing the fast-disk copies. Unrelated
caches, data and worktrees were left alone. Fresh complete acceptance now returns to the original
fast scratch with admission checks intact. No deadline, concurrency, durability, assertion, coverage,
capacity policy or gate was weakened; the path-sensitive inherited fixture remains a follow-up.

The fast-gate preflight then correctly refused the earlier prepared toolset: its source-manifest
identity captured the hook installer at mode `664`, while the secured source is mode `644`.
Independent single-mode fingerprint comparison identifies that metadata change exactly; no source
content change or dependency corruption is inferred. Supported retirement and fresh preparation must
bind the corrected manifest state while preserving the retired payload separately. Ordinary diagnostics
must use their own mutable dependency copy rather than a direct link to qualified prepared inputs.

## Source merge and release reservation reconciled (2026-12-10)

PR #1041 (`79058a74`) merged the resident-detail save fix to master on 2026-11-05. PR #1042
(`9bf19039`) reserved release `3.16.19` on the same date. Live rollout was not freshly verified here;
physical acceptance remains separate.
