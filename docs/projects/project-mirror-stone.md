---
project: "Mirror Stone"
description: "Keeper experience, visual consistency and data-loss audit with an ordered remediation backlog."
status: active
current: "Wave 5 B: checking shared controls, keyboard focus and visual parity for PR #119 on merged PR #120 (e7b2a846)."
next: "Verify recovery and feedback with the shared controls. Complete visual and independent reviews and CI. Keep rollout on hold."
updated: "2027-01-01"
availability: "partial"
availability_note: "73 of 88 findings have merged fixes. Verification used isolated fixtures and does not establish deployment."
---

# Mirror Stone — keeper experience and data integrity

## Remediation ledger

The audit record below remains the reference for original reproductions. This ledger records the
implementation status; a planned fix or a passing pre-existing test does not close a finding.

### W0 · 2026-12-18 · Implementation base

- Verified `44890e313f778101575b43eb6cbc54677047d775` against the remote default branch. The intervening
  Trends download change did not modify any of the 55 reserved W1 paths. Preserve its anchored primary
  window, all-series export, Celsius units and comparison exclusions.
- Replayed the stale-tab, partial inventory, legacy-read, resident creation and note identity cases,
  competing archive, interrupted checkpoint, invalid-byte and overwrite probes in isolated fixtures.
  The observed pre-fix failures still applied. W1 uses disjoint worktrees and a single integration owner.
- Save the loaded identity and intended edits, validate the receipt before clearing a draft and keep
  pending work distinct from a confirmed operation. Check archive selection, encryption and checkpoint
  identity before acting. Never silently replace newer history, convert missing values to zero or
  attribute a write to the enclosure selected after a dialog opened.

### W1 · 2026-12-18 · Integrated candidate

- **A · MS-01, 05, 07, 09, 33, 37, 38, 80.** Browser saves submit intentional changes against the
  loaded revision. The original two-tab reproduction now returns 200 then 409. A fresh read retains
  Hinged, the 20.38–28.71 °C range and unknown fields. A scalar inventory item is visible; editing it
  preserves an unsupported plant list and a hidden half-minute mist event. An inaccessible baseline
  refuses a write. Config short-write and sync-failure cases distinguish lost acknowledgement from
  failure before publication. A late hardware preview could still enter an unrelated save; the
  additional regression now posts just the changed leaf litter. See `tests/mirror-stone-settings.test.js`,
  `tests/frontend/bioactive-settings.vitest.js` and `tests/smoke/hardware-cards.spec.js`.
- **MS-01 · Owner decision on PR #87.** All updates to an existing baseline require the revision
  from the client's own read. Older integrations must adopt the [same protocol](../features/form-submission-safety.md).
  Both API modes and canonical storage behind the flat API refused unversioned updates. Two competing
  initial seeds returned 200 and 428 with one alias publication. A versioned primary alias edit
  updates its roster row and preserves its siblings; a mismatched resident ID is a conflict.
- **MS-03 · Settings portion brought forward from D.** The delayed-save reproduction accepted
  further typing after the write reached disk. The shared editor now stays locked through receipt
  parsing and retry reconciliation. A browser check confirms the submitted dimensions, blocks
  further input and discard navigation until acknowledgement, saves the next draft and focuses a
  rejected field without clearing the draft. See `tests/smoke/setup-simplification.spec.js` and
  `tests/frontend/bioactive-settings.vitest.js`. The Caretaker Log and wider navigation cases remain
  with D.
- **PR #87 review.** Reassignment and direct detach preserve indentation and refuse divergent
  guidance. Invalid schedules and inconsistent primary aliases are rejected before publication.
  A browser saved an inferred profile and a range with a migrated numeric string, then verified
  both on fresh reads. Temperature Unit and Overview Reading check unconfirmed writes against the
  same enclosure before retry. Reattaching a preserved ID keeps case and punctuation. Both photo
  paths allow a configured notes-root link while refusing redirected enclosure and photo directories.
- **PR #87 follow-up.** Switching the primary between species without explicit links reproduced
  the old primary's guidance on the new resident. Five regressions in `tests/server/care-profiles.test.js`
  check absent, blank and populated destinations, reverse switches and ambiguous matches on either
  side. They verify the stored profile, visible alias and a fresh read. Additional cases distinguish
  clearing effective guidance from an unchanged legacy form and preserve an indented destination
  through reassignment in both directions. Separate Settings contexts now use shared application
  state to block both configuration writers until the pending check completes.
- **Photo storage · Owner decision on PR #87.** Require same-filesystem hard links for publishing
  originals. An unsupported or denied link with no published file produces a specific storage error
  and no bulk retry. A missing acknowledgement with a visible file remains unconfirmed. See the
  [storage requirement](../features/uploads.md#photo-storage-requirement).
- **PR #87 · Further recovery checks.** A canonical sheet-only edit now keeps the linked profile
  and its alias together through a fresh read and later detach. Interrupted creation tests exit a
  disposable writer immediately after the baseline, manifest or registry write. Startup recovers
  once with both original locks still unexpired, leaves a live or unverifiable owner alone and
  refuses a second creation under the same ID.
- **PR #87 · Sparse Markdown.** Saving dimensions dropped the primary resident and guidance from
  the generated text when only the roster and linked profile were stored. Regressions check the
  JSON and Markdown after the save and after deleting an unused profile in both storage modes.
  A secondary resident's sole profile stays separate from an unassigned primary.
- **PR #87 · Ambiguous submissions.** Returning the original alias and a blank profile during
  reassignment reproduced a lost sheet. Fresh reads and switching back now retain the original
  Markdown; a deliberate sparse clear still wins. Both configuration editors check the saved value
  after an unreadable 502 or 504. When the first check fails, the next attempt reads again and
  the other editor cannot repeat the write.
- **PR #87 · First care profile.** Removing the preassigned ID from the browser fixture reproduced
  conflicting guidance: the edited card used its own ID and the server looked for a species slug.
  The browser now sends the card's actual ID with the first edit. Tests cover missing and custom
  links, another Settings save, simultaneous reassignment or clearing, and ambiguous submissions.
  They compare the saved roster, profile, alias, fresh read and generated Markdown.
- **PR #87 · Legacy profile links.** The legacy reader generated a species ID in place of a saved
  profile link, causing a 409 on the first edit. Seven read/save/reload fixtures now cover the
  roster and singleton formats, an empty profile list, same-species and ID collisions, shared
  links and an archived resident listed before the primary. Each checks the stored ID and text
  and the resulting Markdown.
- **PR #87 · Partial resident edits.** A rename could drop diet and origin when the old record
  had no ID. The first edit now binds the ID from the original read; a foreign ID cannot replace
  the record. A health-note-only edit also erased other overrides in both storage modes. Regressions
  exercise the roster and single-resident requests, individual clears, nested extensions, saved
  JSON, Markdown, stale revisions and fresh reads.
- **PR #87 · Profile targets and replacement primary.** Reversed temperature ranges and invalid
  humidity edits now return 400 before either storage mode writes any part of the request. Tests
  cover both endpoints, units, bounds, omitted groups and clears. A synthetic Archive with a
  replacement reproduced 409 on a subsequent Settings save and detach. The reader now recognizes
  a stale alias only with a matching handoff and an exact retained copy. A gap in the periods or
  a distinct keeper note still blocks overwriting conflicting guidance.
- **PR #87 · Assignment destinations.** An unknown profile ID could clear the displayed sheet
  while leaving a dangling link. Both storage modes now check the merged roster before deriving
  display profiles. Tests cover primary, single-resident, secondary and archived edits, duplicate
  and malformed IDs, selecting a newly submitted profile, explicit None and legacy import.
- **PR #87 · Sharing an inferred profile.** Assigning an unchanged card to a second resident
  reproduced a 409 in the browser and on a legacy roster. The browser includes the displayed
  card on the first assignment; the legacy reader resolves only cards in its original projection.
  The two-resident regression checks the request, both links on disk, exact guidance including
  line endings, occupancy history and a fresh page load. Unknown destinations still fail.
- **PR #87 · Range clears and schedule identity.** Explicit `null` now clears an incomplete range
  on disk without turning an unchanged form into a clear. Six target groups exercise both cases,
  including one-sided humidity pairs. Renaming a saved timer and adding its former label and
  time reproduced duplicate IDs. Main Lights, UVB, fogger and mist now keep distinct IDs across
  collection, removal of another row, edits and recovery from a lost acknowledgement.
- **PR #87 · Clearing during reassignment.** A legacy card can display instructions stored only
  in the primary alias. Comparing a cleared card to the blank raw row restored the removed text.
  Four regressions exercise explicit and inferred owners, a different profile or None, and
  switching back. They check the submitted edit against the original display, saved JSON, response,
  Markdown and a fresh read while retaining the unchanged-echo cases above.
- **PR #87 · Species edits.** Renaming an earlier profile's species could make it the first
  match for an unlinked resident. Eight fixtures reproduced an unrequested switch, including
  resident-only and combined edits. They now refuse that save before publishing either file.
  Choosing the current profile, a different profile or None renders the selection on reload.
- **PR #87 · Guidance without a profile collection.** The next review exposed two gaps: a
  secondary could gain the primary's sheet by species, and changing a canonical primary's
  species could leave its sheet unassigned. Twenty fixtures reproduced those failures. The
  expanded checks include matching generated IDs, reordered residents, creating and clearing
  the first sheet, and the first card save. Five browser journeys exercised refusal, retained
  drafts, explicit sharing or None, and reload in both formats.
- **PR #87 · Reserved links and lighting receipts.** A new primary card could reuse an active or
  archived resident's missing profile ID. Reserve those IDs on input and allocation. A browser
  save and reload confirmed the second resident retained its link without receiving the sheet.
  Four Main Lights and UVB cases reproduced a saved percentage label returning as “Lights ON” or
  “UVB ON”. Settings now retains the explicit label for receipt and recovery checks.
- **PR #87 · Photo assessments.** A sparse removal hid the old assessment on read but retained
  it on disk. Removal and reattachment now invalidate the affected slot in both storage formats.
  Regression cases check all four slots, the singleton and primary aliases, other residents,
  orphaned assessments, same-path reattachment, and competing revisions. See
  `tests/server/residents-baseline-targets.test.js` and `tests/server/care-provenance-authority.test.js`.
- **PR #87 · Humidity metadata.** A night-only edit could replace the legacy range's source
  with the daytime source. Ten regressions reproduced metadata crossing between groups or a
  partial range becoming the alias. Both storage formats now derive only the numeric pair and
  retain each group's own metadata. Browser checks saved a night-only edit and cleared the day
  range, verifying the stored JSON, receipt and fresh read after each save.
- **PR #87 · Primary record preservation.** A secondary edit rebuilt the primary alias from a
  narrower roster row. A matching ID now retains alias-only overrides and extensions while
  synchronizing edits and clearing changed-photo assessments. Four browser saves with explicit
  and implicit primaries retained the original details on disk and confirmed edits after reload.
  Handoff tests verify that old details do not follow the new primary.
- **PR #87 · Historical roster IDs and range metadata.** A generated ID could replace an
  archived record with a sparse echo. Bind unchanged projected rows at the original revision,
  refuse ambiguous matches and preserve stored scores. Temperature and humidity edits now keep
  newly submitted sources and extensions. Combined profile edits also retain explicit humidity
  clears through the receipt and reload. See `tests/server/residents-baseline-targets.test.js`
  and `tests/server/care-profiles.test.js`.
- **PR #87 · Primary details in generated text.** A sparse save retained the JSON but omitted
  origin, diet or individual care overrides from Markdown. Both storage modes now project only
  missing details from the matching primary for Settings and Markdown. Tests cover partial
  overrides, explicit clears, text diets, a full-form echo and stale aliases.
- **PR #87 · Profile action identity.** Detaching a projected `fern` could clear a different
  resident's stored `fern` assignment. The locked mutation now checks the original row, profile
  and confirmation version. Six browser journeys covered both sides of a collision, retirement,
  a lone projection, a changed roster during confirmation and a valid detach. The five rejected
  actions left both files intact. A reload verified each result without a second DELETE.
- **PR #87 · Owner checkpoint after round 23.** Return to Draft for one correction. Bind an
  unambiguous primary by stored ID before display normalization; refuse ambiguous edits until
  the Owner repairs the IDs. A collision had selected the wrong resident for an enclosure save
  and copied the wrong sheet during a profile edit. The regression matrix checks both orders,
  stored fields, registry, manifest, Markdown, receipt and reload. Canonical profile usage now
  comes from the roster alone: a stale display alias cannot block deleting the previous profile,
  but each real active or retired sharer still counts. See `tests/server/care-profiles.test.js`
  and `tests/server/care-provenance-authority.test.js`.
- **C · MS-34–35.** Both baseline modes retain wizard details. Import cannot finish over newer typing
  or race Create. A fresh occupied seed, its derived text and the matching registration share one
  recovery record. Fault injection before the journal previously left an orphan directory. After
  the change the next wizard starts clean; after journal publication, recovery verifies the exact
  original artifacts and rejects changed bytes. With both look-alike IDs loaded, Notes for First
  returned 201 and only `rex--a` contained the new note. See `tests/mirror-stone-c-creation.test.js`,
  `tests/server/mirror-stone-c-residents.test.js` and the identity and wizard suites under `tests/frontend/`.
- **B · MS-02, 12, 14, 59–60.** Competing exports returned 202/409 with zero foreign job reads or
  downloads. The browser retained the selection. An explicit retry delivered exactly the requested
  categories, with the requested enclosure present and the competing one absent. Tested mismatched
  selections, encryption and download receipts, expired sources, changed risk, lost acknowledgements
  and separate reconciliation holds in `tests/frontend/backup-identity-w1b.vitest.js` and
  `tests/routes-backup-v2-export-jobs.test.js`.
- **MS-59–60 · Delayed destination responses.** Changing scope during a catalog read could leave
  Refresh disabled. Switching back during a delivery could reuse the earlier acknowledgement.
  Five cases reproduced these failures. Seven regression cases now cover late success, expiry,
  network loss, same-request reconciliation and mismatched encryption in replies and catalog reads.

- **MS-60, scheduled storage:** the mounted route initially returned the parent filesystem's free bytes
  when the registered directory was removed. Health now measures the pinned destination only after
  admission and rechecks placement before returning shared-pool results. Missing, replaced and moved
  destinations report unavailable, with no byte count. Restoring the original directory resumes
  measurement. Focused Jest (`routes-backup-health`, `services-backup-health`, `backup-health-storage`,
  `backup-destination-config`): 56 passed; `npm run check:architecture` passed.
- **R · MS-58, 78, 81–82, 85–86.** A changed checkpoint now returns 409 retaining the newer bytes;
  an unchanged one resumes with 200. Both modes block a divergent or extended JSONL log. Covered
  mixed fleets, unknown bytes, recovery after a lost response and the former additive dead end in
  `tests/mirror-stone-restore-safety.test.js` and `tests/frontend/backup-selective-restore.vitest.js`.
  `npm run test:backup-restore` passed 477 tests and 24 selected server cases.
- **P · MS-66, 79.** The JPEG batch accounts for every selection and retries only confirmed unsaved
  items in scope. A failed copy no longer deletes a same-name original. The private copy is excluded
  from both archive versions; Demo checks workspace identity inside the lifecycle lock. See
  `tests/upload-storage-fences.test.js`, `tests/routes-uploads-images.test.js` and
  `tests/frontend/uploads-feature.vitest.js`. The keyboard picker with JPEG → PNG → JPEG sent two
  requests, stored two byte-identical originals and named all three outcomes. At 320 and 390px with
  100% and 200% text, the long filename wrapped without clipping the list or covering it with a toast.
- **Integrated proof:** `npm run test:smoke -- tests/smoke/enclosure-records-roundtrip.spec.js --workers=1`
  exercises an uploaded care sheet, two concurrent tabs, real multipart JPEG upload, ZIP inspection,
  additive restore into a separate disposable installation and a fresh read. The photo, baseline and
  raw day log (CRLF, blank, malformed text and invalid UTF-8) matched byte for byte. A second case
  excluded uploads but retained the reference photo, named the affected log in preview, blocked both
  modes and cancelled with no Apply request. Both passed. See the [copy ledger](mirror-stone-copy.md#implementation-evidence).
- **Handoffs:** the form now advances its roster comparison point on a committed lifecycle change.
  L owns the open-dialog scope fence and must preserve that handoff. H owns explicit review
  of intentional schedule conversions. The delayed Settings write from MS-03 is covered above;
  D owns the remaining draft cases. W1 is not a release of the remaining workflows.

### W1 · Blue Whale static evidence · 2026-12-18

The Owner selected **Authorize a source-only descendant** for the five changed storage files, with
independent review and exact validation required. The original audit correctly refused the new bytes.
On clean `44890e3`, the 15 configurations each reported 21 writer classes. Comparing all 334 contract
inputs identified one change, `lib/occupancy-persistence.js`. Only `careContractDigest` changed for
`v7`, `v8`, `v9`, `v10` and `v11_weight_preference`. The other ten complete tuples matched.

`BW-C20-MIRROR-STONE-SOURCE-01` binds the five changed writer pins and the two new helper witnesses
to a separate static basis. The [writer coverage note](../features/blue-whale-bw-c20-writer-coverage.md#mirror-stone-source-only-update)
describes the changed guarantees. The new suite passed 31 tests, including mixed, missing, extra
and historical-substitution refusals. Fourteen historical suites passed 376 tests with independently
verified predecessor bytes. No operational qualification, new cohort or change to existing holds
follows from these source checks.

The PR #87 photo-storage decision changed the candidate upload writer's error classification.
Its source witness moved from blob `27dacb07deadf0b1e4a72c1a7440db6d3da29ad7` (11,205 bytes)
to `f06088860c84b68ff4471169e5c8c0a07d4924b4` (11,881 bytes). Only the latter is admitted by
the current Mirror Stone record. The contract input set, selection tuples and predecessor bases
are unchanged. The requirement adds no runtime or operational approval.

The interrupted-creation correction supersedes three candidate witnesses from `e7de59a`:
`lib/services/registry.js`, `lib/registry-publication.js` and the `lib/registry-occupied-creation.js`
helper. The same registry and baseline locks now cover the complete publication. The shared lock
protocol, 334 contract inputs and 15 selection tuples are unchanged by this correction.

PR #87 finalization supersedes the same three candidate witnesses from `7b788bb`. A journal-owned
baseline reservation closes the interval between registry publication and durable journal removal.
Tests interrupted six child processes at distinct boundaries, retried a second interrupted replay,
and verified that competing persistence, lifecycle and protected restore calls could not enter.
After recovery a newer edit survived another restart. The bounded registry reader is shared with
restore; the five-writer basis, helper inventory, contract inputs and selection tuples are unchanged.

The post-unlink directory check supersedes the occupied-creation helper witness from `ffd5835`.
Tests substituted files, directories via symlinks, the reservation, its owner and each published
artifact, including a directory change during sync. Recovery refused the substitutions and
released only after the original paths were restored. All writer pins and operational holds remain.

The release correction supersedes the registry publication and occupied-creation helper witnesses
from `c754d36`. Completion is synced under the canonical lock before cleanup. Eleven abrupt exits
cover the original six boundaries plus temporary creation, completion replacement, detachment and
both sides of proof removal. Tests exercise failed syncs, a newer baseline edit, a successor lock
and a later registry generation. This remains synthetic evidence on the same five-writer basis.

### W1 · Independent review corrections · 2026-12-18

The first review identified nine blocking cases. The second review and exact-candidate gate remain
required before the next wave.

- **Settings:** reassignment and None leave shared guidance alone. Sparse profile edits preserve
  sibling metadata, and look-alike lighting IDs stay distinct through sorting. Direct and recovered
  receipts accept inferred labels while rejecting changed timings, explicit labels or IDs. The
  integrated Settings and creation Jest selection passed 188 tests.
- **Restore:** a superseded destination review cannot authorize Apply. Interrupted v1 reviews
  classify logs without replacing their original checkpoints. Fault injection reproduced a published
  sensor log missing from the journal after link success and a sync or unlink failure. Buffered and
  encrypted streamed recovery now verify the published bytes without rewriting them. The nine-suite
  restore selection passed 271 tests, including `tests/restore-ledger-publication.test.js`.
- **Browser:** the original download offered a changed ZIP despite its unchanged checksum header.
  The synthetic browser replay rejected both a same-size mutation and a truncation, then opened the
  intact ZIP. A delayed baseline read previously left Settings editable. During an injected 503 the
  form now stays unavailable, retry restores editing and dirty tracking, and Apply is sent exactly
  once. Both checks run in `tests/smoke/enclosure-records-roundtrip.spec.js`.

### W1 · Second independent review · 2026-12-18

Both reviewers completed coverage of the 197-path candidate (`35bc87b8`). They raised six distinct
issues. Independent Python recomputation over Git blobs from both trees matched the complete static
source evidence; the code reviewer checked that calculation and the Git identities. The source-only
decision and operational holds stand.

- **Care-sheet ownership and implicit primary:** a synthetic browser replay of four legacy roster
  shapes, two profile representations and two assignment choices returned 200 but misplaced or lost
  guidance in all 16 cases. All 16 now retain the former profile's sheet on disk and on a fresh
  read. The selected profile supplies its own guidance; None leaves the alias empty. Ambiguous
  ownership blocks the save. Canonical storage, deliberate edits and intentional clearing are
  covered in `tests/mirror-stone-settings.test.js`.
- **Targets and lighting:** a humidity edit retains a raw 20.387–25.609 °C sibling range and a
  separate incomplete range. Editing an independent light interval preserves separate ON, OFF and
  intensity records, including their exact IDs and extensions, in both Main Lights and UVB. The
  browser identifies a blocked lighting or assignment edit and keeps the draft. The Settings Jest
  file passed 126 tests; five affected frontend suites passed 201 tests.
- **Interrupted confirmation:** both archive versions accepted a superseded review after restart
  (200). Each now refuses the stale confirmation (409), retains its lock, returns the frozen review
  on preview and resumes only with the matching confirmation. See `tests/restore-selective-v1-compatibility.test.js`.
- **Keeper Markdown:** without local JSON, both a text-only and a paired browser restore overwrote
  text changed during confirmation. Both now return `409 RESTORE_CONFLICT`, preserving the newer
  bytes and leaving JSON absent. The route tests cover changes before Apply, at the mutation lock,
  unavailable evidence and recovery of matching interrupted writes in `tests/mirror-stone-restore-safety.test.js`.

### W1 · First full validation · 2026-12-18

The full gate for `2fd4726` stopped at Jest (33 failures in ten suites). Browser and visual stages
had not run. Two regressions reproduced independently. A legacy client returning the same raw ON/OFF
records in a different order was refused; the existing multiset comparison now preserves their
stored order and still rejects missing steps. Offline recovery into empty installation roots lacked
the browser's Markdown snapshot. The shared apply path now requires absence for a planned new file
in that case. A missing staged review still cannot authorize replacement. All ten affected suites
passed in the two focused runs (208 and 77 tests including sibling cases). These diagnostics do not
replace the full gate on the corrected candidate.

### W1 · Browser recovery and delivery split · 2026-12-18

The next integrated gate (`3877883`) passed Node coverage and 28,324 executed Jest cases. Smoke
stopped at two failures (462 passed, one skipped). Both traces showed the receipt before the
workspace finished reloading. One test saw a recovery pointer after **Finish restore** and another
selected the next ZIP while the picker was still disabled. Delaying workspace reads reproduced the
early receipt on direct, recovered and completion-only paths. The UI now reports reload progress
and publishes the receipt with the release of the picker. The five focused frontend suites passed
158 tests. Full validation of the corrected tree is required.

The Owner chose three sequential PRs for this wave. Keep source-pinned writers together and batch
corrections after checking all feedback on a given head. Review and validate each final candidate
against its actual base. Size later waves separately.

| Order | Scope | Evidence boundary |
| --- | --- | --- |
| 1 | Keeper records and photos (A, C, P) | Includes the audit, occupied creation, Settings and uploads with the complete static source evidence. |
| 2 | Backup creation and storage (B) | Includes managed and plain exports, ZIP byte verification, storage, destinations and shared Data Protection copy. |
| 3 | Restore and recovery (R) | Includes review identity, publication, recovery, and the two-installation proof across all five batches. |

### W1 · Local gate and branch handoff · 2026-12-18

The three patches applied in order to `44890e3` produced the same 197-file change and exact Git tree
as `1f49e79` (`068518179c8f6654573fa07487723fe5977c770b`). The records branch (`9ae337a`) and
the combined tree each passed all 44 commands of a fresh local gate. The combined run passed 28,324
Jest cases, 464 smoke cases and all four visual suites. This covers the local integration base;
published heads require verification against their actual merge bases.

An earlier full run on that same tree passed both restore cases but failed a separate tab-navigation
check. At 390px the test sampled the picker with its previous 548px desktop measurement. The trace
showed the new 224px measurement only after the assertion. Five focused repeats passed unchanged.
The W2 harness follow-up starts that navigation case at the intended mobile viewport while retaining
the dedicated live-resize checks and the 1px alignment tolerance.

### W1 · Recovery checks after integration · 2026-12-19

The first two cuts merged as [#87](https://github.com/mv2sa/gaia-terrarium-tracker/pull/87) and
[#92](https://github.com/mv2sa/gaia-terrarium-tracker/pull/92). Both passed all 44 full-gate commands
on their respective reviewed heads. The restore cut starts at `330adf9`.

- **MS-82, MS-86.** After a lost Apply reply, reviewing the same upload could show a preview
  even though the restore had finished. Preview and status now return the same audit and
  cancellation requirement for ordinary jobs. Both paths preserve a deferred draft, keep the
  old forms unavailable until reload and avoid a second Apply. Two cancellation cases also
  reproduced editors staying locked after restart. The focused recovery checks passed 337 backend
  and 322 frontend tests, including plain and selective archives and the existing onboarding flow.
- **[Owner decision on #93](https://github.com/mv2sa/gaia-terrarium-tracker/pull/93#issuecomment-7873642571).**
  Both modes refuse to replace different local JSONL histories, including a longer archive.
  New unlocked logs require hard links. This preserves newer entries and protects files created
  during restore. Keepers may need separate reconciliation or a fresh installation on compatible
  storage. Earlier files can remain applied after a refusal.
- **Review corrections.** Buffered and streamed tests changed a destination at lock acquisition
  and again at publication. Each newer file survived. A revoked lock prevented publication, and
  an unsupported link left no destination. Restart tests covered missing review evidence, changed
  checkpoints, restored dates and correction counts. A repeated preview and a status read now
  agree on whether to resume, cancel or verify recovery evidence. Settings stays locked after an
  unanswered Apply and reloads after partial cancellation. A text-only baseline leaves its own
  editor unavailable while letting the rest of Settings recover.
- **Status and receipt checks.** A paused Apply returned `previewed` with zero files during
  validation. Status now reports `applying`, and the editors wait for a verified outcome.
  Interrupted and uninterrupted sensor-authority jobs report identical counts and dates for
  existing and newly restored logs. A kept Room Reference JSON retains its inode when restoring
  a missing text companion. Text-only readiness now checks a non-following open and read.
- **Room Reference restart.** After a successful companion write, Resume returned 409 because
  it compared generated Markdown with the archived text used by Apply. Both paths now derive the
  same text. The v1 and selective restart cases preserve both file identities and refuse edits
  to either sibling, including a JSON edit during lock acquisition.

### W1 · Final restore validation · 2026-12-19

The [restore PR](https://github.com/mv2sa/gaia-terrarium-tracker/pull/93) passed all 44 commands
on `c8202c2` against `330adf9`. The corrected interruption tests distinguish writing a temporary
file from publishing the destination. They verify that stale Timeline references are revoked and
that Resume detects an external edit which Abort preserves. The hosted reviewer confirmed both
cases. The post-push check matched the same full result.

### W2 · 2026-12-18 · In progress

The four batches start at `1f49e79` with 47 disjoint reserved paths. L owns resident lifecycle
identity and dates, S owns sensor assignments and freshness, Q owns report and assistance scope,
and T owns review captures. The integration check for MS-36 uses the same resident ID and revision
in two different enclosures so an ID or revision match alone cannot satisfy the test.

- **L · MS-36, 84.** Both original Archive mistakes returned 200: Back submitted to the wrong
  enclosure, and a blank historical date submitted as Now. A delayed then failed switch also left
  archived actions from the previous roster visible. All three browser regressions passed after
  the correction. The history-navigation test checks zero stale requests and unchanged file bytes,
  then a successful fresh action in the intended enclosure. The date test checks focus, zero writes
  on blank and exact persisted `2024-02-29` after correction. See `tests/smoke/enclosure-records-roundtrip.spec.js`.
- **History handoff:** Timeline can open a note without loading Settings. Roster actions check the
  opening revision against the returned history and block writes after a same-enclosure refresh,
  keeping the draft. Seven additional cases failed before integration and passed afterward. The two
  focused lifecycle suites passed 95 cases. The 23-case header suite passed at its original tolerances.
- **S · MS-43–46, 49 · Initial fixture.** The legacy label collision yielded four distinct probe identities through
  two save/load/capture cycles, with eight calibrated readings. A move needs an available destination
  before removal. Rechecks guard each step and retries do not repeat removal. Review locks stay in
  the editor. A delayed map read cannot undo a removal or replace another node's draft. The synthetic
  sensor Python run passed 1,148 tests (92.96%); 35 sensor and Overview browser cases passed. No
  physical equipment was exercised. Each probe carries its own reading status; the browser fixture
  displays a fresh Canopy reading alongside a two-hour-old Floor reading without lending it live status.
- **T · MS-27.** The former active-session mismatch, obsolete live button and default-off Backup
  readiness failures were reproduced. `npm run test:ui:review` then captured all 11 targets at both
  viewports, including current Reports. Separate tests exercise partial failure, omission, stale
  run identity, truncated images and a wrong viewport. This is review evidence, not a baseline gate.
- **Q · MS-67–70.** A rejected generation retains its original download. Weekly browsing preserves
  the selected revision, distinguishes missing and failed weeks, and keeps notes consent uncertain
  until reconciled. A reference-zone diagnostic link previously failed to reopen Weekly reports;
  the browser now returns to that reference without changing the header enclosure. The focused
  tests also exercise multiple references, evidence lookup retry and both queue-conflict paths.
  See the [wording and phone checks](mirror-stone-copy.md#implementation-evidence).

### W2 · Independent review corrections

- **Resident notes.** An independent client could replace the roster while leaving the enclosure
  and resident IDs unchanged. A stale draft originally appended with 201. A new create, revision
  or link now requires the history's baseline revision. Stale submissions return 409 without
  appending. The Settings, Timeline and day editors retain copyable text. Exact committed retries
  still return 200. The [Notes contract](../features/resident-notes.md) distinguishes recipient
  identity from the last-write-wins rule for concurrent text edits in Logbook LB-09.
- **Sensor identity.** Replaying a raw legacy map with `X`, `X`, `X (ch1)` changed which probe
  received the saved offsets. This first revision preserved the original allocation and extended
  unresolved collisions. The upgrade fixture checked calibrated history before and after without
  rewriting the map. All 1,149 synthetic sensor tests passed (92.97%).
- **Sensor recovery.** A move requires a valid source and complete destination. An interrupted
  removal keeps its operation and series identity until the fleet confirms the result. The editor
  keeps an empty draft, compares edits to the refreshed map and prevents old scans from restoring
  stale controls. Assign, Rename and Reassign can all retry after refusal.
- **Weekly consent and evidence.** Rebinding a scope with missing or changed consent metadata now
  clears the notes grant before an immediate sweep. Synthetic checks exclude notes from counting
  and generation. A failed or stalled shell no longer consumes later captures. The combined S/Q/T
  checks passed 153 backend, 466 frontend and 34 browser cases. The full capture matrix produced
  44 distinct images across 22 successful page/viewport pairs.
- **Follow-up checks.** A stale Timeline link previously opened the replacement recipient's
  history. It now requires a refresh even when reopened. The move assistant rechecks the registry
  before removal and destination confirmation, preserves custom reference IDs and checks the
  removed scope on the server. Stalled browser cleanup released the remaining captures and the
  partial failure report. The integrated Timeline and sensor runs passed 198 backend and 37 browser
  cases. The capture failure suite passed 22 backend and three browser cases.
- **TB-31 · Arcadia Residents, 2026-12-19.** The shorter five-resident limit moved the first
  mobile card up 41 px. Archive still prompts for a replacement when required. The Owner reviewed
  and approved the 390 × 844 and 1440 × 1000 Residents captures only. The other six Arcadia
  references and the comparison tolerances are unchanged. With snapshot updates disabled,
  `npm run test:arcadia:visual` passed both viewports and all six comparisons.

### W2 · Browser capture review · 2026-12-20

[PR #96](https://github.com/mv2sa/gaia-terrarium-tracker/pull/96) merged at `2a8b6a2` after all
44 checks passed. The first capture run on that base paired different Node and SQLite builds.
Timeline failed on both viewports, the command exited nonzero, and the other 20 pairs retained
42 images. With matching dependencies, all 22 pairs passed and produced 44 distinct images.

The [first review of #97](https://github.com/mv2sa/gaia-terrarium-tracker/pull/97#issuecomment-7882848850)
found that cleanup alone could stall without failing the run and a delayed Backup change could
outlive the step that started it. Tests now cover cleanup after successful capture, delayed flag
requests, separate restoration time, full setup time, Windows paths and damaged PNG data. All
feature changes in these tests use a disposable server or a simulated request.

### W2 · Report review · 2026-12-20

The [first review of #96](https://github.com/mv2sa/gaia-terrarium-tracker/pull/96#issuecomment-7881413632)
found that a delayed consent write could survive an apparently successful refresh. The Owner can
now close that specific revision without changing saved choices or requesting synthesis. Synthetic
checks exercise the preceding revision, an already committed update, scope and Azure recipient
mismatches, separate notes consent and retrying a different week from the one on screen.

The report service distinguishes a new same-scope refusal from active and saved ID replays.
Two 01:30 readings at the autumn clock change display different offsets. Diagnostics distinguish
the next check from the displayed results and retain two registered IDs even when their redacted
labels match. The report workflow also tests a numeric deployment name using a simulated provider.

The [owner decision on #96](https://github.com/mv2sa/gaia-terrarium-tracker/pull/96#issuecomment-7882232801)
keeps the existing revision lock. Stopping pending changes can also reject an opt-out in another
tab on the same scope and revision. The panel warns before the action and explains how to reapply
a rejected opt-out. The [second review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/96#issuecomment-7881991129)
also found a job could outlive its report. Tests cover both retryable job states, a different
revision of the same week, unreadable files, expiry, removal during confirmation and refusal after
the last check. A missing parent report cannot trigger a provider request.

### W2 · Sensor review · 2026-12-20

The [owner decision on #95](https://github.com/mv2sa/gaia-terrarium-tracker/pull/95#issuecomment-7879491215)
supersedes the initial automatic split of a shared historical label. Replaying the single-suffix
reader on four synthetic probes held channels 1 and 3 and retained 0 and 2. Ordinary save, purge,
partial confirmation and stale confirmation were refused. After explicit label and calibration
confirmation on the hub, two save/load cycles produced eight calibrated readings. The cache and
dry-down markers cannot establish recovery from a pre-confirmation reading. Historical records
stay in place. See [keeper reconciliation](../features/settings-and-demo.md#sensor-assignment-editor).

The [first review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/95#issuecomment-7879351291)
also exposed a race after move preflight. A second database connection could not take the writer
lock during admission, and a synthetic refusal rolled back the nested write. Recovery tests cover
both lost replies, another keeper removing the same probe, exact retries, Close and reload. The
editor retains unrelated channel changes, rechecks capabilities and follows detection by channel.
An all-null daemon reading now has no capture time. A successful sibling can still report zero.
All checks used synthetic inputs. No live hub, history rewrite or deployment was involved.

The [second review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/95#issuecomment-7879970681)
identified three gaps. Eighteen new cases reproduced them before correction. Both move steps now
show the matching request's phase and allow cancellation only before publication and while
unblocked. An uncertain cancellation rechecks the same operation. Removing or renaming the reviewed
probes before another sample cannot restore a shared reading or its aggregate. Both descriptor time
fields now prevent an undated sibling from borrowing the live or cycling feed's time. Legacy shared
clocks remain supported.

The [third review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/95#issuecomment-7880232438)
found that a failed status check could leave Cancel visible. Sixteen regressions reproduced this
across both steps. The editor now keeps the request but withdraws cancellation after a failed,
redirected or mismatched check. Close cannot revive a previous result. A published operation
remains read-only. Only fresh confirmation of an unblocked request restores Cancel. The mobile
capture also revealed validation marking **Check now** invalid on blur, shifting **Close** during
the click. Validation now applies only to fields. The browser checks that Close actually dismisses
the expanded view and leaves no invalid control.

### W2 · Resident note and measurement review · 2026-12-20

The [owner decision on #94](https://github.com/mv2sa/gaia-terrarium-tracker/pull/94#issuecomment-7878370558)
requires the full saved enclosure baseline revision on new resident notes, edits and links. An
unrelated baseline edit can interrupt a draft. Older clients must include `context_epoch` from
history. A committed operation still replays after a resident is removed. If the revision is
missing or changed, the reply contains only that operation's own revision.

The day editor checks the roster revision against date history. A removed recipient's draft stays
available under its original name for copying or explicit discard. A lost reply retains its original
request for exact retry. Successful lifecycle changes invalidate Timeline. The baseline portion of
MS-28 moved forward: a same-enclosure reload now checks for unsaved edits before clearing the form.
The later navigation batch retains the other Settings drafts.

The measurement dialog binds JSON and CSV downloads to its opening revision. A simulated change
during the locked request reproduced four stale downloads before the fix. The same requests now
return 409 with no attachment. The service checks the revision through the shared HTTP authority
loader. The 334 Blue Whale contract inputs and 34 source pins are unchanged.

The focused checks passed 522 backend tests and 88 browser tests. The frontend suite passed
5,274 tests. The day-log visual fixture now supplies a matching roster revision. The three
reviewed retry images at 320, 390 and 1,280 px show the new **Discard draft** action alongside
the existing retry and close controls. Comparison tolerances are unchanged.

The [next review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/94#issuecomment-7878731848)
identified a misleading result after a lost measurement reply. In the browser, the original POST
committed, Archive changed the baseline and the identical retry returned 409. Both weight and length
history contained exactly one matching record while the dialog said **Not saved**. The dialog now
keeps **Save unconfirmed** through that refusal and directs the keeper to check refreshed history
before re-entering the measurement. A first-attempt refusal remains distinguishable.

### W2 · Delivery checks · 2026-12-20

Each change was built on the preceding one, starting at `c8202c2`. These focused checks used
disposable fixtures. Each final PR still requires full validation against its actual base.

- Residents: 116 backend, 367 frontend and 56 smoke cases passed. Both Arcadia viewports passed all six comparisons with the approved references.
- Sensors: 57 backend, 205 frontend, 24 synthetic Python and 10 smoke cases passed. These checks used simulated probes only.
- Reports: 27 backend, 27 frontend and 31 smoke cases passed. The style guide passed 13 tests with 36 comparisons. Provider responses were simulated.
- Captures: 72 backend cases and three browser tests passed, including a stalled first target and the preservation of later captures.

### W2 · Merged and verified · 2026-12-20

Each of the four PRs passed independent review, public feedback and all 44 full CI commands.
Each merge has the tested tree and the preceding merge as its sole parent. The four changes
cover 12 findings, bringing the total to 35 of 88. No hardware, live provider or deployment
verification was performed.

| Change | Findings | Merge | Full CI run |
| --- | --- | --- | --- |
| [Residents #94](https://github.com/mv2sa/gaia-terrarium-tracker/pull/94) | MS-36, 84 | `bac0827` | `51bc17f2-b645-49c9-8831-a3219baa45e8` |
| [Sensors #95](https://github.com/mv2sa/gaia-terrarium-tracker/pull/95) | MS-43–46, 49 | `e2aab0f` | `abe0fff1-2f1a-411b-9249-7374b5a042c6` |
| [Reports #96](https://github.com/mv2sa/gaia-terrarium-tracker/pull/96) | MS-67–70 | `2a8b6a2` | `0e5cbb07-9ab2-4f54-980b-7578048ec486` |
| [Browser captures #97](https://github.com/mv2sa/gaia-terrarium-tracker/pull/97) | MS-27 | `d8f06e7` | `8a4c9bae-cdf5-4731-b348-e589b8d7f931` |

The final capture run `96b94bdc-3269-4a94-98cd-e6d15d1a62b7` passed all 22 page and viewport
combinations with 44 distinct PNGs. It covered Backup off and enabled on both viewports. The final
full gate passed 28,918 backend tests, 5,409 frontend tests, 1,160 sensor tests, 554 vision tests,
495 smoke tests and 343 visual comparisons. It reported 36 skipped backend cases and one skipped
smoke case.

### W3 · Starting checks · 2026-12-20

H, M, N and G started at `d8f06e7b1303caed59473ba141cf939bf950c0b4`. All 56 reserved paths exist,
with no overlap between writers or with the 334 Blue Whale contract inputs and 34 pins. Check the
actual changes again at handoff. Preserve the merged Settings revision checks and resident context
checks across these edits. The hardware work uses simulations and retention work uses synthetic
previews only.

### W3 · H · Hardware schedules and status · 2026-12-20

- **MS-47.** A half-minute mist at 23:59 displayed equal start and end times. The preview now
  shows 30 seconds, and an unrelated save preserves the original duration and chart visibility.
  Legacy import refuses partial plans, including 11 cycles, elapsed durations and zero intensity.
  Import requires an explicit review. A hidden trigger edit previously appeared in the request
  after Smart Plug Sync was turned off. The new browser test checks that no request is sent until
  the rule is visible again. It also checks an unchanged rule alongside a card rename.
  At 390px the mist table originally required 550px of horizontal scrolling. The editor now
  reflows the schedule cells and shows their column labels. The test checks the full interval
  and preview at 390px and at 320px with doubled text.
- **MS-48.** A baseline switch left the previous enclosure's plug status request active. Keeping
  the application context intact cancelled that request immediately. The Settings checks passed
  166 frontend and 11 simulated browser tests before integration. A test holding the plug response
  then reproduced obsolete **Synced** hours in the isolated feature branch. With the shared context,
  the changed binding shows **Pending**, a failed check leaves status unverified, and an unaffected
  sibling keeps its own status. A failed On request distinguishes the previous Off observation from
  current power. No device was contacted.
- **TB-38–39.** Applied the [probe help and safety wording](mirror-stone-copy.md#w3--environmental-setup).
  The style guide now separates the bench-bulb switch from the timer-only heat example. Its existing
  controls moved into a dedicated module to keep the guide below the file limit. The module stays
  behind normal Local Auth and is included in the existing isolated visual-test configuration.

The first focused checks passed 322 frontend tests, eight baseline tests and 54 related server and
delivery checks. The Settings visual run passed 48 comparisons, and the style guide and evidence
run passed 39. No screenshot references or comparison thresholds changed.

Review reproduced six further cases. A collapsed dimming step blocked import for both main and
UVB lights after the correction. Moving Start now updates the elapsed End, including across
midnight, and cannot create a new all-day wall-clock interval in any of the five tables. A sibling
rename keeps inactive timers, triggers and precedence with Smart Plug Sync on or off. The simulated
plug checks cover matching IDs across enclosures, replaced rows during confirmation and two failed
changes before a successful readback. A further ten submitted-patch cases cover elapsed rows
stored without an explicit timing mode. Six simulated transitions check that a schedule save,
Stop or cancellation suspends both automatic shutoff and resumption claims until fresh readback.

#### Hardware review · Round 1

Both reviews of [#98](https://github.com/mv2sa/gaia-terrarium-tracker/pull/98) covered the same
revision, `a8e7e05`. Follow-up tests used only temporary records and simulated plug responses.

- A committed schedule with a lost, malformed or server-error response left obsolete override
  verification visible. The browser now retires the earlier status request, keeps the draft and
  reconciles against the saved hours without posting twice. Each relay retains its own last
  observation. A successful operation on another plug or a cached read cannot verify a failed change.
- A 20-second mist appeared as 19.8 seconds. The flat baseline API, editor and saved record now
  preserve 20 and 80 seconds across a start change, including midnight. An explicitly stored numeric
  duration retains priority. Manual End edits stay wall-clock edits in all five schedule tables.
- Switching modes lost new and edited timers, triggers and precedence. New and existing card tests
  now cover mode changes, save and reload. An unchanged eligible binding may also survive a refresh
  during override confirmation; replacement plugs, scope changes and faults still prevent dispatch.
- The [Owner approved separate manual setup](https://github.com/mv2sa/gaia-terrarium-tracker/pull/98#issuecomment-7888449364)
  when a complete import is impossible. Confirmation opens an empty draft for the named enclosure.
  The keeper must review and save the new cards before card mode uses them. Browser tests cover
  cancellation, editing after review, reload and turning the feature off. The original schedules
  remain available and the setup sends no plug changes.

#### Hardware review · Round 2

The [second review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/98#issuecomment-7888867175)
identified two cases that the first corrections missed. A lost schedule request can leave the
original temporary override in effect. The editor and assignment list now keep its On or Off
direction visible as unverified, without a countdown. Browser tests cover both directions and
status reads after a simulated request that never committed.

Changing End from 08:30 to 08:45 and back preserved elapsed timing on disk even though the editor
showed clock time. Ten cases across all five tables now exercise that edit alone and alongside a
rename through the real API, save and reload. Four additional checks cover independent main and UVB
timers next to dimming steps. Only the selected interval changes; its original neighbors stay intact.

### W3 · Hardware merged · 2026-12-20

[Hardware #98](https://github.com/mv2sa/gaia-terrarium-tracker/pull/98) merged as `3c3b580`
after independent review and all 44 full CI commands (run `7d087cb9-ecf3-45dc-a119-86c6d927190d`). The merge preserved
the verified tree. MS-47 and MS-48 bring the merged count to 37 of 88. All plug checks used
simulated responses. The bench-only restriction remains in force.

### W3 · Records and history

- **MS-63, MS-88.** A delayed Timeline refresh could unlock a different resident's pending save.
  Each editor now releases its own write before refreshing the original day. The log shows the
  enclosure, date and recipient. An uncertain save keeps its exact payload and recovery controls
  after reopening or switching recipients; discarding it requires confirmation. A quarantined row
  with no recipient does not disable the other residents. The Timeline refresh preserves filters.
  A slow history request previously kept the original Timeline card stale if the keeper closed
  Notes after saving. The refresh now starts as soon as Gaia confirms the write. A failed reload
  keeps the pending recipient, read-only text, reload and discard actions together. Checks include
  a changed recipient, a second edit while Timeline prepares the list, and keyboard focus after
  the refreshed action appears. The isolated follow-up passed 201 frontend and three browser cases.
- **MS-64.** February 30 reached the general-note write path. The day picker, URL state, note
  services and Timeline index now use Gregorian calendar dates in years 0001–9999. A rejected date
  leaves the last valid day selected and visible. No old files are rewritten.
- **MS-65.** Retry after a failed snout-vent lookup could select Total Length. The retry retains
  the requested date, series and correction record. Graphs and accessible values clear together
  on a new history request. Skipped records stay visible as a warning. Unit preference recovery
  preserves the chosen unit, entry and target draft without submitting them automatically.
- **TB-08–09, TB-51–52.** Removed the repeated Timeline introduction and shortened the date and
  target help. Verified the visible instructions at narrow widths and 200% text. The original
  measurement and note references passed all 89 comparisons on the predecessor. Review covered
  33 changed images: 18 log examples, six Length and nine Weight. The integrated rerun passed
  128 comparisons with reference updates disabled. All six Arcadia comparisons passed unchanged.

#### Records · Independent review corrections

- Editing the enclosure text during a save left the next overwrite unconfirmed. The saved note
  now refreshes Timeline while the newer text remains open. Follow-up edits from a later page
  retain the verified roster revision even if the refreshed first page omits the resident.
- Cancelling a date change could redirect a failed measurement lookup. Both Weight and Length
  now retry the date and series of the actual failed request. Neither action posts a measurement.
- A verified account or Demo change retires private note and measurement editors. A current
  Timeline denial clears drafts before decoding the response. Tests also cover a superseded
  denial and a failed account check that must preserve the current keeper’s draft.
- A second foreground visit could reuse an earlier account check while Settings was still loading.
  The return now retires that read and requires fresh verification before a record write. Tests
  hold the first response across an account or Demo change. A stalled enclosure write releases
  its lock on access loss; its late rejection cannot unlock the next save or issue a stale error.

#### Records · PR #100 feedback

- A hidden tab could finish a note confirmation or measurement lookup after an account switch.
  Hiding now stops new writes immediately. A fresh check runs even if a Settings save is pending.
  Synthetic browser tests covered both a local Demo reset and a separate reset with the same
  account and enclosure. The previous workspace's unconfirmed weight could not be retried.
- A failed new-entry lookup survives reloading history. Retrying checks only the requested date
  and series. When a correction is open, a reload clears stale amendments, keeps the draft and
  verifies its original record against the latest revision. A different measurement on that date
  cannot become the edit target. Keyboard tests cover successful and failed unit retries.
- Timeline uses roster metadata to recognize a resident named “Unknown resident”. Tests exercise
  the real loader with changed dates, enclosures and revisions during preparation. Weight history
  with only skipped rows reports unreadable records even when a target exists and the graph is unavailable.

### W3 · Records and history merged · 2026-12-20

[Records and history #100](https://github.com/mv2sa/gaia-terrarium-tracker/pull/100) merged as `4592257`
after independent review and all 44 full CI commands (run `d640f2d1-3ceb-467d-9ff6-a4e17ceff0d1`). The squash preserved
the verified tree. MS-63–65 and MS-88 bring the merged count to 41 of 88.

### W3 · Enclosure removal, timelapse and notifications

- **MS-06.** Each removal starts with preservation selected. The confirmation names the enclosure
  and distinguishes removing it from the switcher from deleting its files. Escape, cancellation,
  a failed request, page return and changing enclosures all restore the safe default.
- **MS-08, MS-56.** Two synthetic selections on the same UTC day generated different, independently
  decoded clips. The source image hashes were unchanged. A dated render refuses a file created
  during encoding. The player confirms and verifies the selected enclosure and video version;
  Back retires the review. Removal stays blocked through cancellation and staging cleanup. A
  removed enclosure cannot borrow the default enclosure's video or render state.
- **MS-57.** Editing upcoming inputs leaves progress visible. Cancellation remains pending until
  cleanup completes. Errors identify failed cleanup. Another clip clears stale poster and resolution
  claims. The speed buttons reflect playback, and invalid date ranges open with the field focused.
- **MS-17.** Removing every browser from an account requires confirmation. The browser checks used
  intercepted requests: Escape sent none, confirmation sent one, and both surfaces reflected removal.

### W3 · Archive retention

- **MS-61.** A synthetic delivery covering East and West followed by a West-only point identified
  East and the missing Room Reference in the destination's coverage warning. Pinning the mixed
  point removed the loss. Another destination's copy cannot suppress the local warning. Focus
  revalidation retains the rule and pins for the same eligible Owner and requires a new preview.
- Changing either the receipt schema or delivery journal would affect recovery by older releases.
  A [bounded private index](../features/blue-whale-bw-c15a-retention-preview.md#enclosure-coverage)
  instead binds the selection from each new plain export to its verified receipt. Unavailable,
  encrypted and older evidence remains explicitly uncertain. The preview digest includes this
  evidence. No new deletion rights, historical rewrite, hardware action or sensor prune was tested
  or enabled. The retention browser checks intercepted all mutations.
- The previous 28 visual comparisons passed in a disposable checkout. Reviewed 26 intentional
  changes covering the shorter copy, coverage warning and confirmation. All 28 comparisons then
  passed with reference updates disabled at 320, 390, 768 and 1280 pixels, including enlarged text.

#### Removal · Independent review corrections

- A successful removal with a null default could leave the removed enclosure selected. Both
  preservation choices now select the first remaining animal enclosure, skipping reference zones.
- Reversed responses could restore a deleted enclosure or hide a newly created one. The browser
  test holds the first reply across a second removal and a new selection. A fresh registry read
  keeps that selection without repeating either deletion.
- At 240 pixels high, four confirmation dialogs showed zero pixels of their review text. Browser
  checks at normal and doubled text now exercise the review, Cancel and Confirm with the keyboard.
- A three-removal test reproduced an active ID left behind when a later registry read won. The
  winning list now reconciles a removed selection with the header, picker and URL. Tests also cover
  a valid new selection and an explicit unknown ID. All three registry write responses and new
  archive evidence now distinguish a legacy Room Reference without changing stored rows or archives.

#### Removal · Hosted review and storage decisions

- The [Owner decision for #101](https://github.com/mv2sa/gaia-terrarium-tracker/pull/101#issuecomment-7895477868)
  retains the bounded local coverage index and requires hard links for dated videos. A busy writer
  keeps its temporary file. After interruption, new verified deliveries can record evidence again.
  A damaged index leaves the earlier coverage unknown. Unsupported video storage reports the hard
  link requirement and preserves existing clips.
- Requests without the listed video version or the active render ID reproduced unconfirmed deletion
  and cancellation. Both operations now require matching identities. A pending account check holds
  writes. Leaving the Settings section, subpage or tab closes the review and resets preservation.
- Confirmed changes remain distinct from list refresh failures. A failed overlapping read gets one
  retry. If the list stays unavailable, further registry writes wait for a fresh list. Removal
  feedback identifies the original enclosure and whether the keeper kept or deleted its files.
- Cleanup failures stay visible after input edits and immediate cancellation. Progress announces
  phase changes separately from frame counts. Reversed ranges mark the start field on blur and
  clear when the keeper corrects either endpoint.

### W3 · Removal, timelapse and retention merged · 2026-12-21

[Removal, timelapse and retention #101](https://github.com/mv2sa/gaia-terrarium-tracker/pull/101) merged as `3d1809c`
after independent review and all 44 full CI commands (run `b9f76ba7-1193-41e0-bf55-690a52fb815e`). The squash preserved
the verified tree. MS-06, MS-08, MS-17, MS-56, MS-57 and MS-61 bring the merged count to 47 of 88.

### W3 · Sensor Trends

- **MS-10, MS-50.** Empty targets and missing readings contributed zeroes to statistics. The
  editor and charts now distinguish empty values from real zeroes. Target scores use unrounded
  Celsius in either display unit. Tests compare 25.25 °C with a 25 °C upper bound, change units
  during a request and preserve small deltas. A cleared humidity period also stays empty in Reports
  and after editing the other period through either baseline format.
- **MS-13, MS-52.** A shared outage has a single recovery action. A failed plot leaves the remaining
  plots available. Failure or timeout while loading the previous period keeps the current evidence
  and warns about the missing comparison. Restoration and partial coverage apply to the actual
  source. Live enclosure data can use a separately labelled restored Room Reference.
- A synthetic chart, previous period and download now use the same registered Room Reference
  without requesting live readings from a disabled reference. The original 30-day Reports fixture
  exposed a change to its cache inventory. Filtering unused cache counts at the Trends response
  keeps the shared history and the full Reports model intact.
- **MS-51, MS-53.** The server supplies calendar intervals in installation time. Tests include a
  spring clock change west of UTC, an empty day, gaps in both download formats, the one-year limit,
  a delayed response after leaving Trends, 12/24-hour labels and touch tooltip dismissal. Turning
  off event tracks changes the notice. The percentage summaries include their bucket counts.
- **TB-10–11.** The shorter help retains exclusions for heater cycles and faulty readings. Gradient
  & Spread says “between probes” because a series label alone cannot establish height.
- The first combined build measured 1,297,463 bytes for the main script against a 1,296,384-byte
  ceiling. Loading chart construction and paint readiness with the existing sensor renderer brought
  it to 1,296,122 bytes, compared with 1,295,914 on the predecessor. The Chart.js asset, dependency
  set, accessibility behavior and bundle ceilings stay unchanged.

#### Trends · Independent review corrections

- A cleared day or night humidity target could reappear in report Markdown, 30-day drift or Fleet
  Review. The server now shares one rule for reading a period. Only an absent field can inherit the
  old humidity range. Tests cover either period cleared, both cleared, a real zero and a missing
  schedule. The browser uses the same rule for older Overview responses.
- Subtracting equal decimal averages exposed floating-point noise in room comparisons. It also
  placed an average of 20.1 and 20.3 °C outside a saved upper bound of 20.2 °C. Trend summaries
  now tolerate numerical noise while preserving measured differences of 0.00001. The corrected
  build measured 1,296,100 bytes for the main script.

#### Trends · Hosted review and compatibility decision

- The [Owner decision for #102](https://github.com/mv2sa/gaia-terrarium-tracker/pull/102#issuecomment-7899547491)
  keeps the existing versions for empty calendar intervals and unrounded measurements. The
  [download contract](../features/trends-export.md) documents the effect on existing readers.
- The previous day's weekly comparison could repeat the current week. Tests now exercise shifted
  boundaries, the actual readings aggregated into each interval, clipped tooltip dates and a
  skipped civil day. A missing comparison leaves the current readings available.
- A synthetic reference with one day of readings in seven exposes its own coverage for both periods.
  A failed live reference can use its registered cache. A successful empty response or a damaged
  cache leaves the room differences unavailable across charts, CSV and JSON.
- Browser tests cover a focused Series switch through refresh success, failure and a deliberate
  move elsewhere. The shared chart state handling keeps the main script within its original budget.

#### Trends · Skipped dates and export compatibility

- In Pacific/Apia, two 90-day windows each contained 89 dates. Pairing by position shifted
  January 1, 2012 to December 24, 2011 for a previous-week comparison. Matching boundaries by
  civil-day offset puts the December 24 and 25 readings in separate intervals. Tests cover daily,
  weekly and monthly comparisons, including a missing boundary that leaves the main plot intact.
- The [Owner's CSV decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/102#issuecomment-7901664370)
  retains the original 39 columns in order and adds four Room Reference fields at the end.
  The [download guide](../features/trends-export.md) records the impact on fixed-width imports.

### W3 · Arcadia Trends reference decision · 2026-12-20

The Owner reviewed and authorized only the desktop (1440 × 1000) and mobile (390 × 844) Trends
reference updates. Both captures reproduced the reviewed images byte for byte on the integrated
source. The Series control grew from 12 to 44 pixels. The Room Reference notice no longer describes
Demo readings as restored history, and the temperature summary keeps decimal precision. Both views
retained 68 usable rows and the same gaps. The previous mobile reference differed by 9,368 pixels.
The desktop reference still passed within tolerance but showed the old wording and smaller control.
The other six Arcadia reference files and all comparison tolerances remain unchanged.

### W4 · Overview and alerts

- [Trends #102](https://github.com/mv2sa/gaia-terrarium-tracker/pull/102) completed Wave 3. All
  four Wave 3 changes passed the full 44-command gate on their merged trees.
- MS-54: A 30-enclosure fixture retained the last card, its expanded details and focus when the
  second page failed. Refresh follows new cursors to the loaded depth. Hiding the page cancels
  the background read. A late timer cannot replace a newer poll. The live count follows displayed
  frames, and a confirmed configuration change permits another attempt.
- MS-55: Synthetic notifications arrived both before and after focus. A same-account recheck
  retained the pending navigation while hiding incident details. Tests cover denial, changed
  account, unavailable receipts and recovery from a transient read failure. Opening the inbox
  issued no review write. Device and operating-system notification qualification remains separate.
- Independent review exposed a second set of timing cases. Tests now cover a truncated frame,
  a delayed decode after Stop, hidden summary reads, an account change with the camera editor
  open, and return from a permission prompt while verification is pending. A stale action cannot
  save a draft or open an incident for a different account.
- The [Owner's refresh decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/104#issuecomment-7904776194)
  keeps a complete grid during refresh. A slow page can delay earlier readings. Repeated failures
  retain timestamps with a warning and Retry. Tests cover eight four-second pages, a stalled page,
  a changed reading with focus on Trends, and a camera save acknowledged after switching enclosures.
- Notification navigation waits for initial routing. Two clicks during a Settings confirmation
  share the prompt while incident checks continue. An unrelated Fleet Review response previously
  dropped a waiting click. Browser tests now verify that the same-account check opens the inbox,
  denial keeps it closed and only the original review action writes to the server.
- Follow-up tests cover an added schedule row after a discard prompt, reopening Settings with
  an uncertain camera revision, and keyboard focus on
  All probes and History summary after a selection change. The changed selection starts closed.

- The [Owner's cancellation decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/104#issuecomment-7920844280)
  keeps the existing subscription controller. A held enrollment request now aborts when
  verification starts, independently of the inbox click. The previous release and the corrected
  caller both cancel one request and roll back only a newly created endpoint. Tests also cover
  expired clicks after failed startup and explicit camera testing after an interrupted pin change.

### W4 · Web Push work separated from Overview

- The [Owner's scope decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/104#issuecomment-7918944072)
  moved enrollment and deferred cleanup into a separate change. PR #104 keeps the existing
  subscription controller. The following tests describe the earlier prototype. A mixed-version
  replay showed that an older tab can take over the same endpoint without updating the marker.
  The separate change must cover that transfer and recovery when browser storage is unavailable.
- Two Chromium tabs exercised the same synthetic push address. After the second account opted
  in, denial in the first tab left the successor's subscription intact. The tests also cover
  unavailable browser storage, a lost transfer reply, a failed removal followed by retry and a
  status read held across a fresh account check. No real push service received a request.
- At the [fourth review checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/104#issuecomment-7907840214),
  the Owner kept the work together and returned #104 to Draft. The two-tab test reproduced a
  refused transfer that prevented cleanup. Tests also reproduced a verified replacement losing
  its delivery timestamp. The correction distinguishes a confirmed refusal from a lost reply and
  updates delivery status only when cleanup actually removes the current subscription.

### W4 · Settings and drafts

- [Overview and alerts #104](https://github.com/mv2sa/gaia-terrarium-tracker/pull/104) merged
  after all 44 checks passed on the delivered tree. Web Push enrollment remains separate.
- The guide and the editor share the enclosure Save label and its list of affected sections.
  In phone captures at 390px and at 320px with doubled text, the button and section list fit.
  The Keeper saved inventory with no Owner configuration read. Sixteen Bioactive guide images
  changed only in the Save area. Original Arcadia and Evergreen references still pass.
- An unavailable or ambiguous resident list keeps Retry visible while earlier fields stay
  unavailable. The shorter introduction moved the mobile roster on the page. Its comparison
  restores the measured fractional position and verifies unchanged relative geometry.

- MS-03, MS-04 and MS-87: A slow response must still belong to the active editor before it can
  change the form. The browser tests hold branding and care requests across later edits and
  enclosure changes. They also exercise a failed read, Retry and two competing saves.
- MS-15, MS-28 and MS-29: Switching sections, tapping Settings again and changing the date keep
  the draft. The shared Save names the enclosure and lists the sections it will update. A test
  saves door and litter edits together while leaving a dashboard change unsaved.
- MS-39 and MS-41: The tests reopen a closed day note after a round trip between enclosures,
  retry a lifecycle change after a lost reply and keep a legacy profile draft across a version
  conflict. Loss of access clears private edits.
- MS-40 and MS-42: A failed Demo start preserves the previous drafts. Back respects the trusted
  workspace. The tests also cover a missing fleet after exit, a Keeper saving inventory without
  the Owner configuration and an Owner retrying a settings read while the clock stays usable.
- `tests/smoke/mirror-stone-drafts.spec.js` exercises these cases on isolated records. The
  Settings, sensor assignment, smart plug and draft browser suites passed 58 cases together.
- Independent review found that discarding one editor could remove another editor's clean
  snapshot. Tests now cover re-entry, a cached temperature setting, a delayed rename followed by
  a theme change, schedule and care-profile edits, the protected export link and a timelapse-only
  draft. Ten synthetic browser cases reproduced the failures and passed after correction.
- The same review added tests for access checks during Demo changes, day notes after fleet
  changes, Back during a resident update, lock contention on an exact retry, and a legacy story
  reverted while an earlier save lost its reply. All four resident operations reuse their original
  request when a temporary lock or repair response cannot settle the outcome.
- Two further checks hold an enclosure removal and a legacy-profile save open. The first
  keeps the day log closed until refusal or completion. Only confirmed draft versions can be
  discarded. The second blocks export until the saved version is verified and checks the
  profile again when the keeper accepts the disclosure.
- [The Owner decision for #105](https://github.com/mv2sa/gaia-terrarium-tracker/pull/105#issuecomment-7925135820)
  keeps all three shared Owner sections on hold until the temperature unit loads. During an
  outage, the clock and permitted Keeper saves stay available. Retry reopens the Owner editor.
- The first hosted review added tests for a missing Demo reply, a replaced workspace, stale
  protected export consent, a rename with a lost reply, and two history moves during one prompt.
  A replacement timer with the same visible values still counts as an edit. Switching display
  units alone leaves temperature targets out of an inventory save. The first native check also
  identified two stale inventory counts: the new browser suite is the 58th active smoke spec.
- The [rollout decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/105#issuecomment-7926948514)
  requires a save-first window before any future upgrade. Keepers need time to save drafts and
  resolve pending work in every tab. No rollout is authorized by this milestone.
- The second review tested timeouts before a late commit, expired Demo workspaces before cleanup,
  and Dashboard updates that must preserve other fields under the registry lock. The second native
  run also exposed a hidden care-profile recovery action, an archived Notes button partly outside
  the viewport at 320px and doubled text, and two old section-switch prompt expectations. All five
  failing browser cases were reproduced and passed after correction, with no change to thresholds.
- The third review traced two writes to a replacement Demo workspace after a timeout and reload.
  Chromium reproduced both on isolated data. After the correction, late Provision and Reset both
  returned a conflict on the stale save, kept the typed note and left the replacement unchanged.
  The shared Settings save also checks the generation under lock when revisions happen to match.
  Desktop and mobile tests verify that Add cannot replace the only care-profile reload action.
- The fourth review found that a delayed Exit left the editor holding the old Demo enclosure ID.
  The server and browser tests reproduced a generic failure. A save from that editor now asks
  the keeper to copy the note before reloading. The deleted Demo stays absent and the real note
  stays unchanged. Reads and authentication errors keep their existing responses.
- The follow-up review found that the resident target in the day log and the Notes dialog still
  offered a retry after Exit. Both editors now keep the text available for copying and disable
  the rejected save. A refusal on retry preserves the warning about the earlier unconfirmed save.
- The date-switch regression covers a rejected resident draft after the Demo workspace is gone.
  The day log offers it for copying only for the matching account, enclosure and date. The
  browser checks compare every synthetic observation log before and after rejected writes and
  verify that a successful write changes the log snapshot.
- [Settings and drafts #105](https://github.com/mv2sa/gaia-terrarium-tracker/pull/105) merged at
  `0c99529c` after all 44 commands passed. Ten findings closed, bringing the merged total to 65.

### W4 · Web Push browser checks and opt-out

- [Draft #107](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107) stopped after four
  reviews with 3, 3, 1 and 1 blockers. The Owner separated ordering from recovery. The
  [ordering checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/108#issuecomment-7944985162)
  paused #108 after 2, 1 and 1 blockers. The replacements continue MS-55 without increasing
  the accepted count. Each requires independent verification.
- Four isolated cases reproduced the last finding: a fresh pending or read-only response
  followed by a failed subscription lookup or digest incorrectly enabled account removal.
  The controller now records the server decision before consulting the browser. A failed
  server refresh still permits a separately confirmed removal. The matrix injects restricted
  responses at the controller boundary. The existing HTTP requests and server remain unchanged.
- Browser reads and queued lock requests have deadlines. A stalled cleanup keeps its lock,
  while an explicit confirmation can remove the account's saved browsers. Tests cover late
  completions, changed endpoints, account and permission changes, and a missing signing key.
- The next change pairs the versioned writer with its browser transport and cross-version
  router tests. Preserve the [future save-first reload window](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7936811749),
  independent accounts and endpoints, and separate allowances of 64 pending enrollments and
  64 removals with one pending action per account. The following recovery work retains the
  warning and exact ticket across account changes. No rollout or real delivery is included.
- [The first browser review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/109#issuecomment-7945878259)
  found that local cleanup could release the lock ahead of a confirmed account removal. Two-tab
  tests now cover both completion orders. A restricted response blocks further changes before
  rollback, and missing hashing support or a missing signing key prevents unusable enrollment.
- The second review identified lost keyboard focus after confirmation while cleanup was still
  running. Synthetic Chromium checks in Settings and Reports reproduce the loss and verify
  that focus stays on the Web Push description through cleanup when both actions are unavailable.
- [Browser checks and opt-out #109](https://github.com/mv2sa/gaia-terrarium-tracker/pull/109)
  merged at `64c829bb` after the [third review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/109#issuecomment-7949254050)
  approved both keyboard paths. All 44 native commands passed on the delivered tree. The earlier
  filesystem-root test failure remains tracked separately. The accepted total stays at 65 of 88.

### W4 · Ordered Web Push changes and matching client

- The second replacement after the #108 split pairs the single writer with the browser
  transport. It retains #109's status, opt-out, cleanup and keyboard behavior. The
  [upgrade decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7936811749)
  preserves existing subscriptions and ordinary reads. Older tabs must reload before changes
  in the future save-first window. There is no deployment or real notification delivery.
- The [scope decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7938021876)
  keeps unrelated accounts and endpoints independent. The [capacity decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7939048877)
  reserves 64 pending removals alongside 64 enrollments, with one action per account. Synthetic
  tests cover shared browsers, stale changes, failed transfers, restart, expiry and key loss.
- An isolated replay with the actual previous client and writer reproduced a missed worker
  ownership check when another device had a pending change. Ordinary reads now preserve the
  committed delivery evidence. Strict receipt reads still require settlement. The previous
  writer rejects marked changes after rollback and the current writer rejects unticketed changes.
- MS-55 continues with browser recovery. The [warning and removal decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7936600934)
  and the [last #107 finding](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7940818675)
  require retaining the warning and exact uncertain ticket on return to the original account.
  A new session cannot settle that ticket. Never repeat a mutation or remove all browsers
  without a separate confirmation.
- [The first protocol review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7950070115)
  identified requests delayed before preparation and actions surviving suspension. The browser
  now pins a server observation before the gesture can wait. Two-device tests delay preparation
  itself in both directions. Removal covers the account's current endpoints, and a retained
  hash cannot cancel another keeper's enrollment. Freeze and resume tests cover all three writes.
- [The second review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7952405266)
  exposed two timing gaps. A held browser lookup must leave the controls paired with their
  displayed revision. A returning tab can refresh the account while local cleanup still holds
  the browser lock, then accept a fresh confirmation. Both histories reproduced before correction.
- [Supplemental review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#pullrequestreview-6461095006)
  found that an expired browser's replacement could adopt an observation made after another
  device turned alerts off. The replacement now keeps the original observation. A rejected
  signing key, expired target or full account cannot displace a competing enrollment at preparation.
  The two removal scopes still share their separate 64-ticket allowance.
- [The third review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7954790964)
  identified a lost opt-out observation after network failure and competing proposals with
  invalid browser keys or an ineligible prior owner. The button tests now cover both sides
  of suspension and the first failed read. Admission validates the effective eligible bindings
  and ties the ticket to the exact browser keys and reuse mode before displacing another request.
- The [fourth review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7956374207)
  found one remaining denial case. [The continuation decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7956444270)
  keeps this already-split work on the same PR for targeted verification. The writer now omits
  observations when Monitoring is disabled. The button tests cover status, preparation, a
  rejected change and a confirmation spanning disable and re-enable. A signing-key failure
  on an enabled account still permits a newly confirmed removal.
- [Round 5](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7957908537)
  reproduced a failed pause write hiding a known access denial. The evaluator retains its
  pause retry while the route reports disabled access. Browser-to-writer tests verify both a
  disabled and an unreadable feature flag, with no removal until a fresh authorized read.
- [Ordered Web Push #110](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110) merged as
  `20f01a39` after six signed rounds (2, 2, 2, 1, 1, 0 blockers). [Round 6](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7959313951)
  approved `b132dd95` with the failed-pause correction. All 44 native checks and public CI passed.
  The [Owner approved the intermediate merge](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#issuecomment-7962636369)
  with a possible wait of up to 30 seconds plus a successful refresh before another change,
  even for the original session. Deployment stayed on hold for recovery. No rollout is authorized.

### W4 · Web Push recovery on shared browsers

- This continues MS-55. The accepted count stays at 65 of 88. The
  [last #107 finding](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7940818675)
  concerned return to the original account. The
  [supplemental #110 review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/110#pullrequestreview-6463936789)
  also identified the wait for expiry when the same keeper stayed signed in.
- In matched Chromium checks against the merged `20f01a39` tree, the removal packet was held before it reached
  the writer. At 15 seconds on the test clock, both Settings and Reports showed Web Push as
  unavailable. The saved browsers could still receive alerts. With recovery, the original
  session settled the ticket immediately. Both views showed **On** with a warning and an
  explicit opt-out. At 30 seconds the lists still held one and two browsers, respectively.
- The real router and writer handled six lost replies: enrollment and each removal scope,
  before and after the change reached storage. Each action sent one change and checked its
  exact ticket under the lock. Both return paths kept another account isolated. A fresh
  session could not cancel the earlier ticket at 29,999 ms. The next check at 30,000 ms
  verified the saved binding and retained the warning.
- The [Owner's warning and removal decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7936600934)
  keeps account-wide removal separately confirmed. While a confirmed removal or its readback
  was held, a second tab could not enroll ahead of it, including after a lost reply. A queued
  timeout sent no removal. These checks used isolated synthetic data and no push provider,
  hardware or deployment. Device notification qualification remains separate.
- [Web Push recovery #111](https://github.com/mv2sa/gaia-terrarium-tracker/pull/111) merged as
  `d77edc1450bf3ec57c885a595f1cd774c789a2b3`. The [signed second review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/111#issuecomment-7965033433)
  approved `5d0a067b` after three first-round blockers. Public CI and all 44 native checks passed.
  The [Owner accepted recovery in the initiating tab](https://github.com/mv2sa/gaia-terrarium-tracker/pull/111#issuecomment-7965484812):
  suspension and account return preserve the warning and ticket. Reload or close loses both.
  A delayed request can still complete before expiry. A new choice can take up to 30 seconds
  plus a successful refresh. There is no browser persistence, automatic replay or rollout.
  This completes the already counted MS-55. The merged total before Accounts remains 65 of 88.
  [Draft #107](https://github.com/mv2sa/gaia-terrarium-tracker/pull/107#issuecomment-7966037618)
  and [Draft #108](https://github.com/mv2sa/gaia-terrarium-tracker/pull/108#issuecomment-7966037707)
  closed as superseded by #109–111. Their unmerged branches were retained.

### W4 · Account access and recovery

- **MS-71.** Failed status checks offer **Recheck sign-in status**. Setup marks every invalid
  field and focuses the first. A reset request confirms receipt without claiming email delivery;
  expired links offer another request. See the [copy evidence](mirror-stone-copy.md#w4--accounts-and-recovery).
- **MS-72.** Cancelling a pending confirmation leaves restore, promotion and demotion usable on
  reopen. The roster follows the verified Owner and Demo state. Passkey enrollment and sign-in
  follow separate settings. Invitation emails require activation to be available. No dormant
  capability was enabled.
- **MS-73, partial.** Paused startup with verified eligibility retires the removed account's enrollment
  while retaining the other account's browser. Unverified eligibility preserves both records.
  Disabling or removing an account invalidates its pending push change. Restoring access does
  not revive that change. Demo sessions cannot read real generated clips.
- Full server tests distinguish registered `demo-`
  defaults from an active Demo workspace and preserve saved browsers when Local Auth is missing
  or unconfigured. Tests cover stale roster and authenticator replies, passkey availability
  after setup, cancellation, delayed verification and concurrent roster refresh during disable.
- The combined [Accounts draft #112](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112)
  stopped at `907eca8c` after [four](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7967657753),
  [two](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7968924298) and
  [three](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7969515806) blocking findings.
  The [checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7969615168)
  separated account access from camera retirement. The [Owner's camera decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7968605686)
  and both registry replay cases belong to the second delivery. MS-73 remains open.
- At the first delivery boundary, Settings offers **Recheck account** after a failed identity
  check. A synthetic keyboard test holds a retry, attempts repeat activation, fails the check
  again and then succeeds. Focus stays on Retry until success and returns to Account Management.
  No account action is automatically repeated.
- A [late sign-in module](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#discussion_r5024664923)
  can finish loading while a password request is pending. After a failed attempt the page checks
  whether passkey sign-in is available without submitting the password again.
- Account access review found that a foreground check could discard a dispatched change.
  Tests now hold restore, promotion, demotion and removal across verification in both completion
  orders. They also cover repeated password and passkey activation while authority is loading.
  The camera removal notice stays with the separate implementation.
- The follow-up covered a verified sign-out during self-demotion or self-removal, including
  when the receipt is delayed. Synthetic timeouts at connection and body read release each
  dispatched account change and allow the same verified Owner to check the roster again.
- [Account access review 1](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7971063101)
  covered the first identity read, dispatched account actions and timeouts, reset feedback
  and keyboard focus. [The Owner chose **Wait for activation**](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7971708808).
  Email-configured installations decline new invitations until activation is available.
  The Owner can issue a fresh invitation then. Existing non-email verification hooks remain
  available. No feature was enabled and no real email was sent.
- Production-path tests cover a pending demotion during paused startup, delayed cleanup,
  focus returning from a device prompt, and storage failure on both reset pages. A pending
  demotion retains the browser for the eventual Keeper but suspends delivery. The first native
  run found two outdated counts after adding `account-signin.spec.js`. Both inventories now
  require 59 active smoke specs. Visual comparison exclusions and baselines are unchanged.
- [Account access review 2](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7972144837)
  found three timing issues. Tests now hold a cancelled or rejected confirmation across an
  identity check and replace a Disable button before a denial arrives. Restore, promotion,
  demotion and removal tests return HTTP 504. The Disable test lets the request deadline
  expire. A separate read confirms sign-out even when Settings refreshes the list concurrently.
- [Supplemental review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#pullrequestreview-6470667699)
  added denial-body timeouts, bounded Local Auth identifiers and pending alert cleanup after
  account removal. The synthetic paused monitor retries storage cleanup with fresh eligibility
  and no device contact. The Owner can distinguish account completion from alert cleanup.
- [Account access review 3](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7972945375)
  identified premature clearance of cleanup warnings and loss of explicit refusal guidance.
  Tests distinguish pending removal from demotion, hold a directory sync failure across a
  retry and compare operation-specific refusals with gateway timeouts and unreadable responses.
- [Account access review 4](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7973501405)
  narrowed the remaining finding to restart after a failed directory sync. A fresh store now
  confirms the directory before clearing cleanup or restoring access. Synthetic restart tests
  cover repair by paused retry and by a fresh restore request while the saved list is empty.
- [Account access review 5](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7973965868)
  covered a temporarily unavailable roster at restart. A paused server retries the local read,
  waits for verified retention rules and confirms storage without an access change or device
  contact. The tests also cover a thrown read, repeated failures and shutdown during retry.
  The [supplemental review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#pullrequestreview-6471306387)
  identified the same retry gap and clarified which tests exercise gateway timeouts.

### W4 · Account access accepted · 2026-12-23

[Account access #113](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113) merged as
`c3800218` on `d77edc14`, with the same tree `6f137dcb` as reviewed head `b59984f8`.
MS-71 and MS-72 bring the merged total to **67 of 88**. The alert and Demo portions of MS-73
landed with them. MS-73 remains open for the enclosure camera lifecycle.

- [Review 6](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7974557271)
  confirmed retry after an unavailable roster. Native smoke then exposed an incomplete
  synthetic Owner and Demo context. The [fixture correction](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7975321580)
  preserved the draft assertions and passed three serial and six concurrent repetitions.
- [Review 7](https://github.com/mv2sa/gaia-terrarium-tracker/pull/113#issuecomment-7975430890)
  approved the corrected fixture. All 59 final file versions were covered. [Public CI](https://github.com/mv2sa/gaia-terrarium-tracker/actions/runs/51221078825)
  and native run `b8f2d8b4-28b9-430f-bee6-d5018a79f61f` passed on the same head, including all
  44 native commands. All twelve discussions were resolved and ten public captures verified.

### W4 · Camera retirement and registry recovery · MS-73

This milestone starts from the accepted account tree. The separate camera projection matches
the 20 paths checked against #113, including the removal notice and regenerated page. Shared
server wiring retains the account alert cleanup hooks. The [combined draft](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7969615168)
provides historical feedback only.

- **Disconnect automatically.** The [Owner decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7968605686)
  applies to a committed removal with either data choice. A verified refusal preserves the
  prior connection and consent. An uncertain publication keeps the camera inactive.
- **Require cleanup before continuing.** Marcos selected this for the [restore question](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7968924298)
  repeated in [review 3](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-7969515806).
  A restore must remove the verified orphan credentials for a newly restored ID even if already
  inactive. Keep interrupted work resumable. This grants no authority to delete an unrelated
  configuration or let Keeper creation discard an Owner's camera settings.
- **Recovery evidence.** Six synthetic failures reproduced against the earlier projection,
  including already-written targets, missing or mismatched typed plans and ordinary numeric
  metadata. A separate staged restore reproduced a registry conflict after successful replay.
  Recovery now checks the original lock, job, immutable plan and published bytes. The interrupted
  job resumed after cleanup without rewriting the checkpointed file. The matrix covers both
  sides of publication, an interrupted receipt, changed targets and unproven ownership.
- **Removal evidence.** Paired 390px browser captures show the original and updated panel and
  both keyboard confirmations. Cancelling sent no writes or camera requests. The removal button
  and checkbox announce the same consequence. A storage refusal and a rejected journal write
  preserved the synthetic weekly consent, binding and camera. Committed removal disconnected
  both preservation choices and retired stale editors. The test did not contact a device.
- **[Allow offline recovery](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7978480383).**
  Marcos approved a temporary hold only on genuinely ambiguous feeds, including potentially
  unchanged enclosures. An operator can stop Gaia and verify each association locally with
  the Owner. Keep unresolved credentials private and offline. The synthetic check exercises
  two holds, a separately verified feed and release of exactly one hold. No in-app resolution
  flow or live intervention is part of this milestone.
- **Independent review corrections.** Both first-pass reviewers found the same two gaps:
  recovery with a canonical baseline and preservation of a later camera after a receipt was
  sealed. The correctness review also covered missing ordinary journals, unrelated concurrent
  edits and large metadata. Regression cases use production lifecycle hooks on direct and staged
  restore, retain the exact baseline and config files, reject changed repair intents and verify
  an expanded manifest journal above 32 MiB. The frozen publishers and lifecycle service remain
  unchanged.
- **Follow-up review.** Both reviewers confirmed their initial cases and identified further
  recovery paths. Nine synthetic failures reproduced across plan-only jobs, a later restore's
  new intent, an unchanged observation log and contradictory legacy publication evidence.
  Tests preserve the log's bytes and inode, reject a later append and keep ambiguous credentials
  intact. The final corrections require independent hosted coverage on the submitted commit.
- [Camera review 1](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7977914668)
  covered all 38 submitted files, including the ten later edits. The correction matrix interrupts
  removal on either side of journal unlink, substitutes a different file, refuses a restore
  journal after baseline writes and stops a synthetic camera client between requests. Earlier
  readers refuse a pending camera-dependent restore. Directory sync failures retain the cleanup
  obligation. No hardware, live backup or deployment was involved.
- **Rollback evidence.** The `c3800218` reader refused both incomplete restore cases before
  changing the registry, journal, manifests or either camera. Its earlier standalone preflight
  missed the hold. The updated read-only check refused both cases until compatible recovery
  completed. The earlier reader then loaded the result and refreshed manifests. Unrelated
  configuration bytes and file identity matched. The temporary hold does not change existing
  authority rollback floors or the archive format.
- **[Require recovery first](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7981564045).**
  Marcos confirmed the [Round 2 rollback question](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7981319905).
  While an ordinary restore adding any enclosure has a version 4 journal, finish recovery on a
  compatible build before rollback. This includes already-written targets and additions without
  orphan credentials. The four isolated predecessor cases verify the temporary boundary. Separate
  camera ownership and repair holds remain in force.
- **Round 2 corrections.** A mixed archive adding an enclosure baseline with an active, inactive
  or unverifiable camera now receives a pre-write 409 on direct apply. The fixture inventory stayed
  unchanged and each fresh job preview led to successful staged recovery. Safe direct and existing
  enclosure cases remain available. A later competing registration retained its camera and the
  response identified a partial conflict. Additional checks cover manifest recovery, unrelated
  registry edits without repair intents and removal after a failed ownership hold write.
- [Camera review 3](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7981964947)
  identified two legacy replay gaps. Tests exercise both sides of registry publication with an
  identical re-created row and an independent removal. The [supplemental review](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#pullrequestreview-6474304601)
  also prompted a pre-upgrade direct-interruption test and cancellation of a pending certificate
  probe. The pinned `c3800218` planner and real interrupted job checkpoints confirm that an ID
  expected to be absent is excluded from the original membership checkpoint.
- **[Require resumable restore](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7982227948).**
  Marcos accepted the narrow legacy compatibility exception. A conflicting or unverifiable
  camera for a new non-reference enclosure with a canonical baseline requires a fresh staged
  preview and resumable job. Direct apply refuses the entire archive with HTTP 409 before
  restore writes. Safe direct requests and the browser workflow remain unchanged.
- **[Camera convergence checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7982587584)**
  (5 → 4 → 2 → 1 blockers). Accounts already split into #113 and #114. Marcos directed continued
  corrections and independent review on the same PR after one split. No blocker was waived.
  Adding and then removing another enclosure recreated the original target and journal exactly.
  Both active and inactive camera files had disappeared on replay. The correction preserves
  their bytes and file identity through restart, keeps unverified feeds offline under the
  [Owner's individual recovery policy](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7978480383)
  and issues no new restore confirmation. Strict cleanup remains required for verified orphans.
- **[Camera review 5](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7983192410)**
  confirmed the deletion fix and identified one further startup case. The existing split-once
  direction keeps the correction here. Four isolated server starts cover a published legacy
  target with a canonical baseline, an interrupted confirmation write, another boot after
  journal removal and an older direct restore. The unrelated enclosure returned HTTP 200 and
  the held camera configuration returned 503. The repair remained pending without any new
  restore confirmation. The tests use valid schema-2 baselines and retain migration checks.
- **[Camera review 6](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7983879281)**
  confirmed startup and found two post-startup gaps (5 → 4 → 2 → 1 → 1 → 2 blockers). Seven
  synthetic scenarios each start the server three times. They check conflicting edits, independent
  edits and reads, individual camera verification, changed file and registry identity, and
  interrupted jobs with visible and absent additions. Without a publication acknowledgement or
  surviving confirmation, a visible addition can leave its baseline repair unresolved. A staged
  job can also block other restore applies. A separate confirmed job resumed, retained its new
  camera, released its lock and allowed the following restore. The offline camera decision covers
  feed access only.
- **[Owner scope decision](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7985011327).**
  A dedicated follow-up PR will provide offline recovery for both published legacy direct repairs
  without confirmation and stranded staged jobs, including mixed additions. This exception applies
  only to that split. #114 preserves the evidence and has no offline repair tool. The interim
  restrictions do not authorize permanent lockout. Keep #112 open until the follow-up lands.
  Independent technical approval and exact CI remain required. Rollout stays on hold.
- **[Camera review 7](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7985374685)**
  confirmed the edit and clearance regressions were addressed and reported three further
  blockers. Eight failures reproduced across confirmed job interruptions, unavailable clearance
  metadata and unattributable legacy journals. Recheck those paths together with intact and
  missing proof across repeated restarts. Keep the publication changes and regression tests
  together under a size exception: separating them would leave the shared registry writer or
  its recovery reader without the corresponding safeguards. The offline tool remains separate.
- **[Camera review 8](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7986179078)**
  verified the earlier storage and mismatch corrections. Two remaining blockers involved
  interrupted occupied creation, completed repair lists and identical legacy removal journals.
  [Supplemental feedback](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#pullrequestreview-6476141727)
  added immediate invalidation of reviewed registrations and typed cleanup proof. Eight cases
  failed before correction. A ninth check caught a second disposal attempt after failed sealing.
  The 424-test sweep verified both refusal and successful recovery on isolated fixtures. These
  protections belong in #114. Keep rollout on hold and the offline recovery tool separate.
- **[Camera review 9](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7986941216)**
  confirmed the occupied creation and legacy removal fixes. A paused synthetic snapshot still
  returned a frame when the configuration was deleted before changing a reviewed registration.
  The edit now cancels the old read even if the file is absent. Three typed publication paths
  also invoked a declared asynchronous receipt callback before rejecting it. Fresh publication
  and both replay states now reject it before any mutation. Neither change alters recovery files.
- **[Camera review 10](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7987420998)**
  approved `edc49f2f`. The subsequent native run `ba67a4e0-692c-4a34-a2ce-821e6759fc9f` failed
  three direct restore cases. Reproduced all three from their recorded identities and preserved
  the original tests. The correction restores the registry conflict diagnostic, refuses a missing
  authority writer before mutation and distinguishes validation before publication from an
  interruption after writes. The failed run grants no acceptance credit. Require fresh review
  and full validation for the correction; the separate offline recovery scope remains unchanged.
- **[Camera review 11](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7988253287)**
  confirmed the three direct-route corrections. Two injected directory sync failures after
  real renames exposed a remaining progress gap. The one-shot route now tracks the individual
  observation or registry journal destination through publication. Tests cover failed renames,
  unrelated writes, independent writers, visible contents, replay and repeat startup. This
  implements the [existing direct-route scope](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7982227948)
  without changing frozen writers or recovery formats. Rollout remains on hold.
- **[Camera review 12](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7989158710)**
  verified both directory sync corrections. Native run `2a87582d-9cd8-4938-a8ca-dc00a58bfe4a`
  passed the three earlier failure cases but failed the legacy overview mutation test. The
  first file had landed and the second writer refused. Keep the original HTTP 500 and scope
  revocation, report earlier changes, and distinguish that case from a failed durability check.
  Retain the failure evidence and require complete Node diagnostics, fresh independent review
  and exact CI for the correction. No offline recovery format or rollout decision changed.

### W4 · Camera retirement accepted · 2026-12-23

[Camera retirement #114](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114) merged at
`2026-12-23T11:58:12Z` as `fabcf236cb1990f7e268ee7a910c02b40b1ca16a`, with sole parent
`c3800218fbe1808cf278d365cb4bf9f6280ba948`. The squash and approved head
`5a25dbbc465ef8d6dcc111aea679ef2bf9437e14` share tree
`b8d54688b0bf43ef7e65e4e348ee48df7e11fa81`. The camera work completes **MS-73**
alongside the alert and Demo fixes in #113, bringing the merged total to **68 of 88**.

- [Signed camera review 13](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7990816404)
  via [run 51320812342](https://github.com/mv2sa/gaia-terrarium-tracker/actions/runs/51320812342),
  [public CI 51320249001](https://github.com/mv2sa/gaia-terrarium-tracker/actions/runs/51320249001)
  and fresh native run `db9cf152-0568-4d8c-897e-57c50186e1de` (44/44) cover the accepted head.
  Earlier failed runs remain recorded above. The direct route preserves HTTP 500 for a refused
  ordinary write, 409 for conflicts and 503 for a failed durability check after publication
  or a pending journal. Reported progress cannot substitute for a durable recovery checkpoint.

### W4 · Offline retirement follow-up · isolated candidate

- The [Owner's separate scope](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7985011327)
  covers retirement of unfinished work without completing the restore. The
  [operator runbook](../operations/offline-restore-retirement.md) covers direct requests and
  stranded ordinary staged jobs. A separate Owner decision binds every retained registration,
  baseline and file inventory. Evidence is private and absent intents move first; the exact
  staged lock moves last. Nine synthetic server cases add two restarts after retirement,
  including mixed target and preimage siblings, a held feed, an independently reviewed feed,
  and a direct case without a camera. Tests check that the old job is unavailable and another
  restore can proceed. The refusal and interruption matrix protects publication journals and
  confirmations, including registry-bound, occupied-creation and typed proof. Tests also exercise
  same-job Resume after refusal and native and internal Compose paths with a supervised marker,
  service-written files and an independently retained original archive. The tool checks the
  persisted staged review or separately authenticated direct request and complete additions.
  Measure identity and repair digests under incident custody. These measurements cannot prove
  original root continuity or request history. Verified isolated restores remain out of scope.
  Rescue facts and the translation from UID/GID 10001 to the test user are simulated.
  On temporary filesystems without a block-device major number, the test adapter models the
  rescue volume number while preserving actual file identities and device comparisons. Separate
  refusal cases cover zero-major, overlay and mixed devices. No real installation, rescue boot
  or deployment was tested. This candidate uses the merged #114 tree. Keep
  [#112](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112) open through acceptance and
  reconciliation. Rollout remains on hold.
- Integration review found five compatibility gaps. Synthetic service-written fixtures exposed
  rejected matching Room References, reference-only prior defaults, omitted absent retained
  care ledgers, direct resident alias fallbacks and unchanged Markdown beside identical baseline
  bytes. The reconstruction now follows the original writer and review evidence. Changed rows,
  files, defaults or checkpoints still stop retirement. The online restore paths are unchanged.
- [Offline review 1](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-7994031912)
  identified historical re-preview and Apply snapshot differences, disjoint completed jobs and
  Markdown regeneration state. [Copilot](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#pullrequestreview-6480116358)
  also identified the index container count. Synthetic tests reproduced eight failures. Preserve
  the original review and independent archive comparison. Count containers separately from
  literals and verify the landed baseline generation before moving evidence. Rollout stays held.
- The [Owner accepted rescue-only recovery](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-7997395982)
  under exclusive offline custody with the original persistent roots on one local ext4 or XFS
  filesystem. Each incident requires separate authorization. The [synthetic guest demonstration](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-7997492958)
  covers only Round 2 (`0d6dc0bb`), staged native ext4. [Offline review 2](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-7997707537)
  exposed two further gaps in seven synthetic cases. Reconstruct an unpublished fallback from
  a completed reference job and verify written baseline generations independently of repair
  journals. Retain unchanged files and disjoint job pairs. Rollout remains on hold.
- The [Round 3 guest report](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8001335345)
  covers only `b8efbf61064fd5cda9a23ebcac044ed2927c1e66` on synthetic staged native ext4.
  [Offline review 3](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8001531926)
  identified unpublished alias changes and unreviewed JSON beside a text-only write.
  [CodeRabbit](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#discussion_r5035956424)
  identified contradictory completed write lists. Eight synthetic cases failed on that head.
  Reconstruct the reviewed registry before computing proposed aliases, require absence or a
  verified archived JSON sibling and reconcile both write lists with the upload. These checks
  preserve the original job pair and reviewed data. Rollout remains on hold.
- [Round 4 checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8002760250)
  (2 → 2 → 2 → 2 signed blocker classes). Returned #115 to Draft under the existing split-once
  direction. [Review 4](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8002616248)
  traced both defects to completed-job checks added in `2d62911c`. The
  [synthetic guest report](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8002420924)
  applies only to that tree. Use the writer's effective file list and distinguish the frozen
  review from the persisted Apply preview. The [completed-job decision table](../operations/offline-restore-retirement.md#disjoint-completed-jobs)
  covers written, retained, ignored and resumed files. Synthetic route tests exercise direct
  and staged retirement beside multiple completed pairs. No operating condition changed;
  independent approval and exact CI remain mandatory. Rollout remains on hold.
- [Round 5 checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8004141310)
  (2 → 2 → 2 → 2 → 2 signed classes). [Review 5](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8004031553)
  confirmed the previous fixes and identified dependence on current care data, rejected
  historical ledger snapshots and contradictory actions paired with matching write lists.
  The [guest report](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8003820336)
  applies only to `441860b9`. The next Draft correction compares completed records without
  destination access. Synthetic histories cover later weight and length records, retained logs,
  joint mutations and interruptions before and after checkpointing. The active restore and
  online care checks are unchanged. Rollout remains on hold.
- [Round 6 checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8006338668).
  [Review 6](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8006185068)
  confirmed the prior corrections and identified missed observation histories and archived
  care checks. The [guest report](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8005948732)
  covers only `88d7ade2`. Returned to Draft. Reproduce a visible log before its checkpoint
  and compare first Apply, final preview and both lists independently. Verify included care
  against archived inputs, leaving omitted membership unverified. Additive and overwrite
  non-reference Resume both record the reconciled link; a matching reference can keep it
  without a checkpoint. Rollout remains on hold.
- [Round 7 checkpoint](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8007739266)
  (2 → 2 → 2 → 2 → 2 → 2 → 1 signed classes). [Review 7](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8007589478)
  confirmed the preceding fixes. The [guest report](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8007364332)
  covers only `13ba5d07`. Returned to Draft for the remaining observation comparison. In 14
  route-derived histories an exact append after the snapshot caused a valid completed job to
  block unrelated retirement. Compare the saved snapshots, later ledger classification and
  checkpoint eligibility separately. Preserve the completed pair and log through direct and
  staged retirement. No writer, operating condition or rollout authorization changed.

### W4 · Offline recovery accepted · 2026-12-23

[Review 8](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8008831287)
approved `b9ba9169`, including the [final synthetic guest evidence](https://github.com/mv2sa/gaia-terrarium-tracker/pull/115#issuecomment-8008623218).
[Public CI](https://github.com/mv2sa/gaia-terrarium-tracker/actions/runs/51436688614) and all 44
native commands passed. The squash `4162b739` on `fabcf236` retained tree `49b244f9`.
The [combined draft closed unmerged](https://github.com/mv2sa/gaia-terrarium-tracker/pull/112#issuecomment-8009902712)
after reconciliation. The rescue-only decision, separate incident authorization and rollout hold
remain in effect. [#116](https://github.com/mv2sa/gaia-terrarium-tracker/pull/116) changed CI
admission. The merged audit count remains **68 of 88**.

### W4 · V · Shared controls, themes and resident dialogs · 2026-12-23

The candidate starts from `d97c8999`. These five findings would bring the merged count to
**73 of 88** only after acceptance.

- **MS-20.** Camera Setup uses the existing card padding for a 66px hit area inside a 68px
  collapsed row. Expanded Enclosure and Door Style rise from about 29px and 33px to at least
  44px on touch layouts. Check real edge taps, adjacent inputs, wrapped labels, repeated
  keyboard activation and compact fine-pointer desktop fields.
- **MS-21 and MS-23.** Primary actions pair text and fill for each state. Check contrast after
  transitions in tropical, savannah, treebark and wetlands, including press without hover.
  Verify navigation, date focus, Add Terrarium, the picker and glass aliases across repeated
  enclosure switches. Mixed Overview cards keep their own colors. Alert and chart roles stay distinct.
- **MS-22.** Dark native date fields use scalable text. Check the header, report, measurement
  and note dates at 320px and 390px with doubled text, plus header reflow at 1025px.
- **MS-31.** In the 667 × 320 enlarged-text fixture, a rejected target had focus entirely
  outside the viewport. Only 17% of the focused Notes field was visible. The approved exception
  to the original CSS-only allocation covers two local `focusField` callbacks for Notes and
  Weight target validation, the Notes handoff and the resident dialog changes below. Check visibility before any
  test-assisted scrolling, then editing and Close with short and long names in both orientations.
- **MS-31 review correction.** Both reviewers found that disabling Save could focus Close
  below a long history. A delayed acknowledgement also pushed a deliberately focused footer
  out of view. At 667 × 320 and 390 × 844 with doubled text, the keyboard tests now check
  visible Close during the request, automatic focus on **Retry same note** after a lost reply,
  deliberate focus choices through retry and restored page position. The isolated server stored
  one revision after two explicit submissions of the identical request and preserved eight earlier
  records. The shared focus helper, validation, draft and save policies are unchanged.
- **MS-31 placement decision · 2026-12-24.** Marcos asked for Close at the top right. This
  supersedes the footer design. The archived Measurements rotation at 844 × 390 and delayed
  Notes reads at 390 × 844 had exposed offscreen dismissal controls. Keep a single named ×
  beside the status in both dialogs. The name, tabs, fields and history scroll below it. A delayed
  read no longer needs to scroll to the end of the history to keep Close visible. Check initial
  loading, Retry loading, unavailable-draft Reload, interrupted reads, replacement residents,
  tab order, keyboard focus and pointer hits after scrolling.
- **Earlier visual scope.** The Owner approved only the Arcadia Residents mobile reference at 390 × 844,
  SHA-256 `76fdcd519742634ce72ec8efae1d1dc275e8725b4f3132cebf822d43e51ed2cf`.
  The other five active Arcadia references, both historical Reports references and comparison
  tolerances are unchanged. Seventeen separately reviewed touch references cover Evergreen,
  backup destinations, retention, Keeper Settings and the style guide.
- **MS-31 visual approval · 2026-12-24.** Marcos approved the 95 indexed PNGs for source tree
  `b11442c8ab78349f4fdc087f3a99ecf5d67f94f3`: 92 resident dialog references and three Notes
  style-guide references. The index SHA-256 is
  `c7df608afa26db2e039e955e4a9f18e94b734c2f574ac2421968d8cf73a680e5`. The desktop Notes
  error reference is included because it still showed the old dismissal layout within tolerance.
  The approval excludes supplemental interaction captures. Independent technical review remains
  incomplete.
- **MS-31 history focus · 2026-12-24.** A delayed revision conflict on `ba51d45c` removed the
  focused **Earlier versions** disclosure deep in Notes. At 390 × 844 and 667 × 320 with doubled
  text, the heading received focus above the visible dialog. A successful save could also push
  a selected search field below the visible area. **Retry unit** left the entry heading out of
  view for both Weight and Length. Reveal a clipped target only within its current dialog body.
  Synthetic checks measure focus before driver scrolling, preserve the unavailable draft and
  verify the original records after refusal and the single new revision after success. The
  existing reference images and comparison tolerances remain unchanged.
- **MS-31 invalidation · 2026-12-24.** On `587ebe14`, a delayed epoch conflict, missing resident
  or changed workspace cleared the focused Notes disclosure. Focus fell to the page in both
  doubled-text layouts. Weight and Length lost focus when a retry button or export destination
  disappeared. A delayed read could also remove a discard prompt's return target. Transfer focus
  before removing a control and recover a lost return only in the surviving dialog. Use the existing
  bounded action review layout for discard prompts so focused buttons fit in landscape. Check keyboard
  containment, immediate redaction, retained copyable text, request counts and unchanged sibling
  records with synthetic data. Independent review of this correction is pending.
- **MS-31 discard warning · 2026-12-24.** Both specialists closed the prior focus findings on
  `f1db05a8` and reported one shared keyboard issue. After a lost acknowledgement, the warning
  scrolled separately from both focused buttons at 320 × 568 and 667 × 520 with doubled text.
  At 667 × 320 the outer card could scroll. Giving the warning focus alone still left nested
  clipping at 320px. Fit the named review region below the title, reset it when reopening and
  measure each readable line during native key scrolling. Check both sides of the 32rem height
  breakpoint, ordinary discard, explicit retry and retained history. The warning copy, button
  order and save rules stay unchanged. The new interaction captures await review.
- **MS-31 review outcome · 2026-12-24.** Both independent specialists cleared the 15-path
  correction on tree `74a955d5`. Marcos approved the warning focus, wrapping and action layout
  for Notes, Weight and Length. [PR #117](https://github.com/mv2sa/gaia-terrarium-tracker/pull/117)
  published this tree as `512072e4`. The [owner resolution](https://github.com/mv2sa/gaia-terrarium-tracker/pull/117#issuecomment-8032326436)
  retains one named icon-only × at the top right. It covers that choice only.
- **Round 1 corrections · 2026-12-24.** On `512072e4`, forward Tab could loop at the empty
  Length chart at 568 × 240 with doubled text. Both redacted notices could overflow outside the
  tab order. Accepting discard after access loss could leave focus on the page when a revoked
  editor action stopped. Check both directions, chart replacement and both consent outcomes,
  including true dismissal. Keeper AI retained a narrower hit area than adjacent disclosures;
  test all four edges as well as the first expanded control. A Length assertion compared empty
  metadata arrays. Require actual record IDs and contents from Total Length and the sibling series.
  Independent review of this batch and exact native acceptance remain outstanding.

### W4 · Shared controls, themes and resident dialogs merged

[PR #117](https://github.com/mv2sa/gaia-terrarium-tracker/pull/117) merged as `cede357f`,
bringing the count to **73 of 88** (MS-20 through MS-23 and MS-31). The preceding entries
record what was known at each review step.

### W5 · K · Restore protection and reliable feedback in progress · 2026-12-26

[PR #119](https://github.com/mv2sa/gaia-terrarium-tracker/pull/119) remains in Draft.
The response to its first review grew to include how the browser protects editors after
a restore may have written files. The work was split once. Keep the original `0cf8089d`
review history and the recovery decisions together. This first milestone adds no merged findings.

- **Restore.** Replacing the archive in another tab must retire both the open review and any
  question about discarding edits. Preserve the newer archive and the unsaved draft. Exercise
  acceptance, refusal, interrupted writes, pending completion and a controller replacement while
  the workspace reload is incomplete. If a job cannot be found after an uncertain write,
  the outcome is unknown. How to resolve a permanently missing job remains undecided.
- **MS-25 and MS-75.** Keep the Experimental markers on both backup actions through retry and
  reset. Check that preparing an archive never starts a copy. Verify one announcement per result,
  including at startup, and that a notice leaves the current keyboard target readable.
- **MS-74 and MS-76.** Check distinct resident field labels, roster failure and Retry, and
  the separate feedback for video playback and generation. The broader controls and accessibility
  work remains open.

The [restore contract](../features/blue-whale-selective-backup.md#restore-and-lifecycle) and
[feedback contract](../features/ui-feedback-refinements.md#transient-results) describe these
behaviors. Independent assessment, visual acceptance and exact CI remain outstanding.

### W5 · K · A: verified reload and feedback in progress · 2026-12-26

**Lineage.** The earlier #117 decision and merge are unchanged. The signed
[review record](https://github.com/mv2sa/gaia-terrarium-tracker/pull/117#issuecomment-8039909365)
on `9eafe377` accompanies run `51626931692`, status `62496362577` and native receipt
`15d72d68-8097-4e33-ae37-7b3609fd322c` (44 commands, 3,895 entries, 52 artifacts).
Squash `cede357f` preserved tree `64e86a82` on `d97c8999`. A builds on that squash and
revises the first proposed successor tree `d91da57e`. Preserve #119's original review history.

**Owner decision and §6 checkpoint.** The open question above was answered: allow editing
after verification, except for pending Finish. The same default expiry and 404 occurred after
both preview and completed Apply with different synthetic file contents. A fresh read alone
could succeed while a repair or corrupt lock remained. Compare affirmative server evidence
across the actual workspace reload. A completed intervening writer or restart invalidates it.
The original result stays unknown. Never turn loss of Finish evidence into success. Permanent
loss leaves affected editing unresolved; this known limitation was acknowledged. No change
to authority, retention or recovery storage.

**Checks and holds.** Exercise mounted routes and real files in `tests/restore-reload.test.js`
and interrupted selective persistence in `tests/restore-selective-terminal-state.test.js`.
Check the same archive after a lost reply, preserve newer edits through a second restart and
compare untouched siblings. In `backup-restore-reload.vitest.js` exercise fresh reads, changed
drafts, failed hydration, delayed replies and recovery with Backup off. Keep the two consent
steps, navigation and preview retirement, first-run handoff, independent key warning,
same-job Finish and pending cancellation controls under regression. A's nested Experimental
markers and status announcements still need native review. A measures 5,729 counted lines,
1,730 above 3,999. Keep the recovery protocol, both consumers and failure tests together:
separating them would leave different recovery guarantees for the same pointer.

No new findings counted. Independent review, exact native and visual evidence and CI remain
open. MS-11 and MS-62 stay separate later work. Rollout remains on hold.

**A3 notice checkpoint.** On A2 and B2, the authenticated Owner could see an unavailable
archive advertised after editing resumed or while Finish proof was missing. The actual result
followed the camera card. A later feature repaint could hide the released result altogether.
Use the original live output above the regular controls, preserve the current result separately
from job admission and retire it on exit or replacement. Keep the missing Finish pause.
Recheck first-run, permission changes, genuine protected work, repeated paints and the
read-only retry in the mounted controller tests and on both native revisions. The cumulative
A exception is 6,143 counted lines, 2,144 above 3,999. Counts and rollout remain unchanged.

**A4 protected result checkpoint (MS-75).** The signed interrupted Resume returned success,
but its own registry refresh retired the empty toast before publication. Start that refresh
before queuing the confirmed receipt. Keep rollback, stale results and independent errors
under the same account, enclosure and job checks. Repeat the unchanged serial Evergreen
workflow on both successors. The shared publisher, protected controller and regression
evidence stay together. A now counts 6,463 lines, 2,464 above 3,999 under the existing
exception. No additional split, acceptance or change to the merged count.

**A5 same-job recovery checkpoint (MS-74/75).** The author check found stale
Apply and Cancel decisions and an idle comparison during protected abort cleanup.
Recheck both controllers before dispatch and settlement, including a peer's
same-archive Finish, original mode and delayed replies. Withhold proof while
cleanup is outstanding, even if recording that failure also failed. Keep the
mounted retry, restart and sibling checks with both consumers. Under the existing
one-split exception A counts 7,224 lines, 3,225 above 3,999. Recheck both native
journeys on the exact revisions. Rollout and merged progress remain unchanged.

### W5 · K · A: focused restore checks completed · 2026-12-27

Retry used to return focus offscreen, and expanding recovery could push the focused
Owner password field out of view. In isolated browser checks, Refresh restore status
returned to view after Enter at 320 × 760 with 200% text. At the original size it kept
its position. Moving away with Tab prevented focus return. At 390 × 844 the password
field was visible after expansion. A late confirmation for a replaced job opened no
preview. A separate tab’s newer restore job was preserved and focus moved to guidance.

All five keyboard cases in `tests/smoke/restore-keyboard.spec.js` passed with automatic
failure attachments disabled. The 12 focused frontend files passed 597 tests. These
checks establish settled focus in the tested layouts. They do not establish continuous
visibility, touch target size or visual acceptance.

**Recovery review follow-up · 2026-12-27.** The next revision addresses four review
findings: a delayed decision could lose a peer’s Apply mode, Cancel could remove a
published job before Finish, dependent reads could fail during verified reload, and
denied browser storage could interrupt first-run recovery. Check the saved pointer
after expiry and remount, the lock and files after a failed completion write, and
the editor pause through a read-only retry. Earlier checks apply to their original
revisions. The corrected revision still needs independent review and verification.

**Recovery continuity follow-up · 2026-12-27.** A peer dispatch must retire the old
review without inventing a server restriction. Losing access to a saved reference
retires outstanding decisions on both surfaces. Preserve unresolved Finish evidence
when setup rebinds for the same Owner. Verify the current sensor assignment projection
and reject explicit read failures on any loaded fleet card before releasing the pause.
The parent reproduced all five failures in isolated tests. The new revisions still
need independent coverage; earlier clearance applies only to the reviewed revision.

**Feedback follow-up · 2026-12-28.** Keep one playback recovery beside the current
player, clear the quality cache controls on publication and separate Retry from the
roster warning. Check empty and populated retries separately. Recheck both layouts,
startup, saved clips, repeated failures and reflow on each successor. A cropped
capacity label does not establish the settled roster count.

**Roster Retry · 2026-12-28.** Trusted input established a hidden result below the fold on
phone and short landscape, plus an incomplete focus outline at doubled text size. Return
owned inline Retry focus to the roster result. Recheck actual input, announcement count,
sticky navigation and the complete outline on both successors before visual clearance.

**Peer cancellation and sensor reads · 2026-12-28.** Independent review found that
a tab could miss Apply and Cancel, and that a read-only V8 map could trigger a request
for an unavailable series. The same focused tests on both parents recorded 19 failures
and 188 passes each, including the new read-only comparison for an unknown mode.
Keep editing paused through recovery of possible writes. Recheck server write counts,
expiry, same-Owner setup recovery and Finish precedence. Require every advertised sensor
projection, including read-only V9 and V10. Recheck both revisions independently.

**Setup restore pickers · 2026-12-29.** At 320 CSS pixels and 200% text the native ZIP
input widened the whole selection grid, leaving 240 pixels of internal horizontal
overflow. At default phone size the input was 21 pixels high. Let the ZIP and recovery
file tracks shrink, keep both native buttons at least 44 pixels high and wrap the
material labels. Check the dialog scroll area itself, keyboard focus and Back after
a cancelled restore. The restore and consent rules are unchanged.

**Shared preview and editor recovery · 2026-12-29.** Both parent revisions reproduced
20 failed assertions across six findings alongside 564 passing controls each. Recheck
same-mode and unrecorded peer dispatch, cancellation evidence, shared expiry, and a
superseded review with a newer archive still staged. Keep earlier drafts paused until
the workspace is verified. Exercise overlapping editor holds, manual-only enclosures
and pending sensor moves. The [restore contract](../features/blue-whale-selective-backup.md#editing-during-recovery)
describes the recovery action. Reassess its wording, focus and layout on both revisions.

Verified reload can restore editing while the Apply outcome remains unknown. Pending
Finish still blocks editing if its evidence is lost. Final recovery and consent checks,
independent review, visual and owner acceptance, and exact CI remain open. The merged
count stays at **73 of 88**. Rollout remains on hold.

**Replacement recovery · 2026-12-29.** A newer archive awaiting Finish could leave
an enabled workspace check that did nothing. Both parents reproduced the mismatch
and loss of focus after a successful check. Use the existing recovery status for
the reason and next step. Recheck the saved reference before starting a read.
Keep drafts and editor holds until the original proof and consent checks succeed.
Mounted tests cover focus intent and delayed replies. Interaction and visual
acceptance, independent review and CI remain open.

**Late Cancel and shared uploads · 2026-12-29.** On each parent revision, the
same 24 cases failed and 277 controls passed. Retire the review before sending
Cancel and check the same job after a lost or refused request. Keep a shared
upload available for recovery even if only another tab previewed it. Check
both idle readings when replacing an interrupted restore. Setup can accept a
settled cancellation after material confirmation was declined in another mode.
Keep the warning about earlier writes and the original Resume and Finish modes.
The merged count remains **73 of 88**. Independent review, acceptance and CI
remain open. Rollout stays on hold.

### W5 · K · B: shared controls and accessibility in progress · 2026-12-26

The second successor carries A's recovery contract into the controls from proposed tree
`d90e240f`. The seven B design and feature documents apply alongside A's updated contract.
Confirm the actual A parent and record both final revisions at integration. The original
PR #119 stays in Draft. The following are acceptance criteria; no additional findings have merged.

- **MS-19.** Verify which switches save immediately and which need a separate save. Include
  denied storage and late responses after a newer edit.
- **MS-25.** Compare the shared Experimental heading with A's nested markers. Check the
  style guide, spacing, narrow screens and enlarged text through retry and reset.
- **MS-74.** Check acknowledgement, the top overlay, distinct labels and keyboard return,
  including loss of the original focus target.
- **MS-75.** Check a single current announcement under queue pressure, navigation and stale
  replies. Recheck loss of the Apply reply and the separate pending Finish warning.
- **MS-76.** Check touch targets, motion preferences and contrast in all four themes against
  current Reports, fleet and probe examples. The earlier Treebark comparison (3.98:1 to 5.27:1)
  describes that example only. Repeat measurements on the exact revision.

Recheck the retention focus outline at both sticky edges, immediately and after transitions.
Retain the earlier resize diagnostic: a changed document scroll offset needs separate comparison
with on-screen focus geometry. Prior synthetic observations do not establish acceptance of B.
Keep independent review, native, visual and CI gates open. Do not count A's findings again.

**B3 notice checkpoint.** Carry A3's current recovery result into B's control layout.
Repeat the authenticated Off checks with B's switch and heading changes and verify the
announcement, retry, reading order and wrapping at phone width and enlarged text.

**B4 protected result checkpoint (MS-75).** Carry the scoped publication checks through
B's toast layout. Recheck Apply, Resume and rollback alongside the A3/B3 recovery controls.
B counts 2,886 lines from A4. Native and integration gates remain open.

### W5 · K · B: archive picker focus checked · 2026-12-27

At 390 × 844 the keyboard focus outline on the archive picker extended 0.25px below
the viewport in B. With extra scroll margin it cleared the edge by 3.75px. The desktop
check also passed. B separately passed the five keyboard cases and 598 focused frontend
tests in isolated fixtures. Recheck the combined layout against the accepted A revision.
These results add no merged findings and leave visual acceptance and rollout on hold.

**Unconfirmed cancellation · 2026-12-29.** Both parent revisions reported
failure after a lost Cancel reply, even when a later read confirmed cancellation.
In each revision, 18 wording checks failed and 289 controls passed. Distinguish
uncertainty from a refusal. Keep the existing status action and the warning
about earlier writes. Check the matching job after a dropped reply without
repeating Cancel. The merged count stays at **73 of 88**. Independent review,
interaction and visual acceptance, and CI remain open. Rollout stays on hold.

**Peer restore mode · 2026-12-29.** On each parent revision, 31 checks
failed and 469 controls passed. A declined material prompt could leave
Setup and Settings expecting the wrong mode. Check the same archive's
verified result, keep Resume and Finish tied to their original mode and
require fresh consent. For a replaced archive with only a selection,
check both workspace proofs even when the server recorded cancellation
without a mode. The merged count stays at **73 of 88**. Independent review,
interaction and visual acceptance, and CI remain open. Rollout stays on hold.

**Restore recovery between steps · 2026-12-29.** On each parent revision,
38 cases reproduced three recovery failures. Two more Setup checks mistook
Preview for Apply. Verify that Preview checks the original archive again.
Retain Cancel for an ordinary interruption before the mode is recorded,
the original mode on a fresh review after failed preflight and explicit
Finish after contradictory status. Check both clients after reconnecting.
The merged count stays at **73 of 88**. Independent review, interaction and
visual acceptance, and CI remain open. Rollout stays on hold.

### W5 · K · B: integration on merged PR #120 · 2027-01-01

PR #120 landed at `e7b2a846`. PR #119 pairs the shared controls with its recovery
and feedback behavior. Check focus in the surviving dialog, deferred Forward after
Back, delayed resident actions, loss of Legacy access and stacked messages after
reflow. Verify that a local status was visible before and after publication and
that the guide shows a disabled destructive Apply Restore action for conflicts.
The original 36 screenshots include three already in PR #120: protected export
on mobile and the enlarged retention confirmations at 320 and 390 pixels.
Keep the merged count at **73 of 88** pending acceptance. Rollout stays on hold.

## Original audit

**Start with the writes.** Gaia can acknowledge a note under the wrong resident, archive the wrong
enclosure's resident, drop onboarding details, undo a newer save or deliver a ZIP that omits the
requested enclosure. Each was observed in an isolated test. Reproduction, the planned change and a
test that would prove it are grouped below.

Snapshot: `39fbe1fd832f8e4eaaa69e5a25a506d18af15ebd`, the [#82 merge](https://github.com/mv2sa/gaia-terrarium-tracker/pull/82)
on `master`. A subsequent Trends export change on `master` is outside this snapshot; source locations
refer to the pinned commit. All records, devices and browser sessions used
for reproduction were synthetic. No conclusion about loss on an actual installation follows.

## Decision summary

**Start here:** [parallel execution plan](#parallel-execution-plan) · [text-bloat audit](mirror-stone-copy.md) · [package acceptance](#execution-strategy)
· [evidence and limits](#coverage-and-evidence). Numbers are stable identifiers, not a fix order.

**88 grouped findings:** 10 release blockers, 43 high-risk issues, 30 workflow/accessibility issues
and 5 simplification groups. This count includes design and source findings, not just reproduced bugs.

**Release blockers:** stale or cross-enclosure writes (01, 37, 38), wrong or incomplete resident
records (34–36), wrong archive or destructive recovery (02, 78, 85), and loss of an existing photo (79).
Nine are in W1. The tenth, MS-36, is the first W2 integration check because it needs the new
baseline and resident identity behavior together. Do not release W1 alone as complete remediation.

| Order | Keeper question | Work to prioritize | Exit condition |
| --- | --- | --- | --- |
| 1 | Did I keep the right data? | Protect concurrent writes, archive selection, drafts and destructive choices. | An older view cannot overwrite a newer record or deliver the wrong archive. |
| 2 | Can I trust this reading? | Fix invalid and missing target handling, storage status and retry states. | Clearing, zero, incomplete, unavailable and stale each mean something distinct. |
| 3 | What will this action do? | Name save scope, replacement, alert delivery and recovery consequences before the action. | A keeper can predict what will change, for whom and when. |
| 4 | Can I use this comfortably? | Unify control sizes, hover contrast, theme accents, form hierarchy and recovery copy. | Equivalent controls behave alike in every theme and at narrow widths. |
| 5 | Will it stay fixed? | Turn the reproductions into regression tests; realign the style guide and capture tools. | Failures are reproducible before the fixes and covered afterward. |

**Interim keeper guidance:** Verify resident details after creation. Close dialogs before changing
enclosures. Use one editing tab per enclosure. Avoid reselecting Settings or changing
the header date mid-edit. Wait for a save to finish before entering more text. Avoid overlapping
exports; check the actual ZIP's scope before relying on it. Keep a separate current copy before
using Explicit overwrite: records added after the backup can disappear.
After switching enclosures, wait for the form to load and recheck the preserve-data choice. A
zero-width target or 0% result with no configured range is not evidence of an excursion.

## Execution strategy

Packages group outcomes. **Dispatch the smaller work batches below, not whole packages.** For example,
1A and 1C both need the baseline editor and Settings HTML. The second half of 1C waits for 1A.
Each package owns its copy, tests and visual evidence in the same change. MS numbers identify
defects and design work; TB numbers
refer to the [78 wording decisions](mirror-stone-copy.md#rewrites-by-task). Ranges are inclusive.
The [decision-critical messages](mirror-stone-copy.md#first-fix-what-a-keeper-could-misunderstand)
are also required, including cases where clarity takes more words.

| Package | Issues (MS) | Copy (TB) | Depends on | Implementation and acceptance |
| --- | --- | --- | --- | --- |
| **1A · Settings write contract** | 01, 05, 07, 09, 33, 37, 38, 80 | 34, 37 | None | Reject stale writes; preserve untouched fields, provenance and precision. Match the Bioactive preservation promise and target guidance to stored JSON after reload, including invalid and cleared values. |
| **1B · Backup identity** | 02, 12, 14, 58–60, 78, 81, 82, 85, 86 | 53–59, 62–78 | None | Match job, scope, encryption and receipt to actual ZIP contents. Keep resident-photo inclusion, exclusions, key custody, overwrite and interruption effects explicit. Require a change list before destructive recovery. Prove fresh restore, refusal and interrupted resume. |
| **1C · Resident identity and creation** | 34–36, 84 | 05, 29, 31–33 | Coordinate with 1A for lifecycle | Persist the full wizard payload and bind actions to immutable IDs and explicit dates. Remove the nonexistent Generate action from both hint and placeholder. Explain preserved-data reuse and primary succession at the decision. Test a saved sheet after restart and look-alike identities across enclosures. |
| **1D · Instrumentation** | 43–49 | 26–28, 38–39 | Coordinate with 1A | Prove edits and removals survive Rescan before simplifying its warning. State who sees the average, exclusions and air versus surface limits. Check simulated nodes, calibration and hardware intent; keep the bench-only hold. |
| **1E · Photo preservation** | 66, 79 | — | None | Protect existing bytes on failed copies. Disclose JPEG and size requirements, then report every outcome and retry only eligible failures. Test a mixed batch and verify stored originals. |
| **2A · Draft lifecycle** | 03, 04, 15, 28, 29, 39–42, 87 | 24–25, 30, 35–36 | 1A, 1C for shared forms | Gate hydration and retain later edits. Name the enclosure and changed sections beside Save. Align dirty, discard and success copy across pages. Test late replies, switching and actual cancellation, including camera and monitor settings. |
| **2B · Destructive choices** | 06, 08, 17, 56, 57, 61 | 40–46, 60–61 | Coordinate with 1B for retention | Put the effect in the switch label. Keep original-photo, replacement, remote removal and last-backup consequences visible. Test cancel, retry, two devices and two same-date renders. Leave sensor deletion unavailable. |
| **2C · Evidence and disclosures** | 10, 11, 13, 50–55, 62 | 06–07, 10–11, 19–23, 47–48 | Coordinate with 1A, 1B, 1D | Make storage, freshness, target and timing text match observed state. Use one actionable message per shared outage. Verify archived export contents, saved AI questions and verbatim diagnostics feedback against disclosures before release. |
| **2D · Records and history** | 63–65, 88 | 08–09, 51–52 | 1C | Keep record identity, capture time, date eligibility and history limits visible. Remove narration repeated by filters. Check the correct note, series and prior entries after correction, switch and retry. |
| **2E · Reports and assistance** | 67–70 | 12–18 | Coordinate with 2C | Simplify troubleshooting language and remove redundant introductions. Distinguish report scope, replacement and actual cancellation; retain consent, evidence limits and uncertain outcomes. Test weekly, manual and reference views. |
| **2F · Account workflows** | 71–73 | 01–04, 49–50 | None | Show creation rules only on setup. Name the sign-in action and explain demo access, sign-out and fresh confirmation at the right step. Test role, offline and recovery variants without activating held features. |
| **3A · Shared controls** | 19–23, 25, 27, 31, 74–76 | — | Start capture repair immediately | Standardize labels, status announcements and timing cues. Keep visible names and accessible descriptions aligned. Verify all four themes, keyboard, touch and enlarged text; synchronize the guide and baselines. |
| **3B · Journey simplification and sign-off** | 16, 18, 24, 26, 30, 32, 77, 83 | — | 2A, 2E, 3A and relevant feature packages | Provide direct Restore and Generate report paths, combine alert states, and improve resident entry. Recheck all TB decisions in the integrated app. Compare steps, first usable control and recovery, not word count alone. |

### Definition of done for wording and task flow

1. **Prove the promise.** Pair the before/after text with an observed result, including failure,
   cancellation and retry. A save, export or recovery message cannot close an issue if the underlying
   result is still wrong. Preserve consent, destructive effects, hardware limits and care uncertainty.
2. **Apply in context.** Include the assigned TB IDs and decision-critical messages in the package's
   acceptance notes. Check templates, runtime replacements, empty states, validation and recovery.
   Keep technical details reachable. Remove an explanation only in the state where it is redundant.
   Record each decision as applied, revised with rationale, or blocked with the remaining dependency.
3. **Test comprehension and reach.** Repeat the [paired phone journeys](mirror-stone-copy.md#where-shortening-helps)
   at 390 × 844 and check 320px, 200% text, keyboard and touch. From Data & Support or Reports,
   one clearly named action must reach Restore or the report form, with the right scope and focus.
   Keep active recovery and urgent faults visible. Compare the other five control positions and
   explain any regression. The sample's 50.4% word reduction is evidence, not a release quota.
4. **Close the register.** Package 3B reconciles all 78 IDs and the additional scope and safety
   messages. No unresolved misleading promise qualifies as polish. Capture the final journey and
   link its test or screenshot from the milestone ledger before marking it complete.

## Parallel execution plan

**Five independent jobs can start after preflight. Run four at a time:** A, B, R and C first, then P
in the first free slot. All five address demonstrated data loss or incorrect recovery artifacts.
One coordinator integrates the results. Four is the proposed limit for focused development work;
the full CI queue has one slot. This plan does not authorize changes to live data or deployment.

### W0 · Establish the base and agree on shared behavior

1. Record a clean current `origin/master` SHA. Reproduce assigned findings and compare with the
   `39fbe1f` snapshot. Preserve the newer [Trends export](../features/trends-export.md) contract:
   original time window, all series, Celsius, no comparison data. Close superseded items with evidence.
2. Agree on the read version, intended changes and verified receipt for saves; immutable identity for
   dialogs; exact archive selection, mode and checkpoint evidence; missing versus zero measurements;
   and pending, failed and saved states. Capture a failing case before changing each behavior.
3. Assign each active batch one writer, one external linked worktree and exclusive files including
   tests. Use the MS source locations and TB copy sources to draft the write sets. Compare exact paths
   before dispatch. Split or sequence any shared path, even if edits touch different lines. A source
   citation is evidence, not permission to change the whole module.

### Dispatch board

Rows in the same wave can run concurrently, subject to the four-writer cap. Integrate and verify a
wave before the next. A batch may use several small sequential PRs. A split package closes after all
its slices and shared checks pass. HTML numbers refer to the editable `public/html/` partials.

Plan subsequent PRs against the 4,000-line soft limit. PR #87 predates it: the Owner selected
three W1 slices and kept all five changed storage writers in one reviewed C20 source basis.
Splitting that first slice would require additional intermediate source bases. Ship the revision
protocol with its callers and the complete writer evidence; keep exports and restore separate.

| Wave | Batch | Package | Issues (MS) | Copy (TB) | Exclusive work and first proof |
| --- | --- | --- | --- | --- | --- |
| W1 | A | 1A | 01, 05, 07, 09, 33, 37, 38, 80 | 34, 37 | Baseline and config routes/services, Settings baseline and inventory editor, target math, HTML 12/13. Test two tabs, fan carryover, interrupted writes and untouched fields. |
| W1 | B | 1B | 02, 12, 14, 59, 60 | 53–59, 62–78 | Export jobs, destinations, health, key presentation, backup route and HTML 14. Test competing ZIPs, receipts and two holds. Sign off restore wording jointly with R. |
| W1 | R | 1B | 58, 78, 81, 82, 85, 86 | — | Restore engine, job conflict/apply, verifier and staged controller. Test newer entries, checkpoint edits, mixed fleets, partial publication, byte identity and lost responses. B owns shared backup route and markup. |
| W1 | C | 1C | 34, 35 | 05, 32–33 | Creation service, onboarding, resident model, roster, care profiles and HTML 16. Test full wizard and distinct IDs after reload. Hand any baseline serializer change to A. |
| W1 | P | 1E | 66, 79 | — | Upload service and batch controller. Test collision cleanup against existing originals before adding selective retry. |
| W2 | L | 1C | 36, 84 | 29, 31 | Lifecycle requests and dialogs, stale roster handling in the released baseline editor, HTML 12/14. Test Back with matching resident IDs and required dates. |
| W2 | S | 1D | 43–46, 49 | 26–28 | Sensor map, assignments, Overview channel freshness, HTML 09/11. Test collisions, 0/1/many nodes, retained drafts and mixed probe ages. |
| W2 | Q | 2E | 67–70 | 12–18 | Reports, weekly preferences, AI preparation, diagnostics scope and HTML 06. Test occupied workers, older weeks, wrong scope and ambiguous consent. |
| W2 | T | 3A | 27 | — | Targeted review fixtures and capture selection only. Test default-off and enabled targets, Demo isolation and current Reports. No baseline updates. |
| W3 | H | 1D | 47, 48 | 38–39 | Settings baseline, hardware cards, plug sync and HTML 13. Test short mist, missing threshold and failed simulated relay changes. |
| W3 | M | 2B | 06, 08, 17, 56, 57, 61 | 40–46, 60–61 | Removal, timelapse, retention, browser removal and HTML 09/11/14. Prove cancellation and identity, then cleanup and recovery. Serialize changes to these partials. |
| W3 | N | 2D | 63–65, 88 | 08–09, 51–52 | Day editor, Timeline, notes, measurements and HTML 07. Test stale completions, invalid dates and series-specific retry. Give W4 the dialog-close and retry contract. |
| W3 | G | 2C | 10, 13, 50–53 | 10–11 | Trends, sensor windows, chart target math, HTML 08 and Trends CSS. Test gaps, units, comparisons, failed views and CSV/JSON parity. |
| W4 | D | 2A | 03, 04, 15, 28, 29, 39–42, 87 | 24–25, 30, 35–36 | Settings, navigation, Demo transition, drafts and HTML 09/12. Test late replies, retap, discard, Back and both roles against L, H and N. D owns Settings section membership, U owns passkey presentation. |
| W4 | O | 2C | 54, 55 | 06–07 | Overview cards, live camera UI, notification focus, feature recheck and HTML 06. Test 30 cards, hidden tab and both alert/focus orders. |
| W4 | U | 2F | 71–73 | 01–04, 49–50 | Accounts, invitation and resource retirement, HTML 14/16. Test recovery, cancellation, availability and revocation. O owns browser notification handling. |
| W4 | V | 3A | 20–23, 31 | — | Shared tokens, themes, form, navigation and resident-dialog CSS only. Test four themes, actual hit areas, landscape and doubled text. |
| W5 | F | 2C | 11, 62 | 19–23, 47–48 | Setup status, export disclosure, AI save, diagnostics and HTML 09/14. Match every disclosure to the actual stored or exported content. |
| W5 | K | 3A | 19, 25, 74–76 | — | Common dialogs, feedback, switches and accessibility. Test focus, reduced motion, assistive status, button hierarchy and component parity. |
| W6 | J | 3B | 16, 18, 24, 83 | — | Navigation, alerts, fleet and reports, HTML 06/09/12. Test one Back step, report continuity, both alert channels and direct generation. |
| W6 | Z | 3B | 30 | — | Data & Support entry points and recovery focus, HTML 14. Test direct Restore, urgent alerts, interrupted recovery and Back. |
| W6 | Y | 3B | 32, 77 | — | Resident history, export eligibility and first measurement. Test first entry, correction, archived chronology and capacity. J owns HTML 12. |
| Close | I | 3B | 26 | — | Coordinator only. Reconcile all 78 copy IDs and 14 critical messages. Repeat seven phone journeys and check final integrated evidence. |

### Handoffs and conflict rules

- **W1 → W2:** accept A's version and receipt contract before L edits `settings/baseline.js`.
  Jointly test C's complete seed, B's manifest and R's restore against it. P's uploaded originals must
  survive the round trip. Fix an integration failure at its owning boundary before releasing dependents.
- **Stateful modules:** baseline moves A → L → H → D. Lifecycle moves L → D → Y. Sensor assignment
  stays with S. Day editor moves N → D → K. Enclosure services move C → M → U; the picker moves M → D. U owns retirement of
  access and resources after M. AI review moves Q → F. Never start a later writer on the same path early.
- **Markup:** HTML 06 moves Q → O → J; 07 moves P → N; 09 moves S → M → D → F → J; 11 moves S → M; 12 moves
  A → L → D → K → J; 13 moves A → H; 14 moves B → L → M → U → F → Z; 16 moves C → U.
- **Coordinator only:** composition roots, shared ports and fixtures, `DESIGN.md`, `public/style-guide.html`,
  generated `public/index.html` and `public/index.css`, shared visual baselines, tracker, copy register
  and project index. Integrate each feature's design intent, tests and evidence before its review.
  Regenerate bundles from integrated partials. Never hand-merge generated assets.
- **At handoff:** compare actual staged, unstaged and new paths against the declared write sets.
  Pause any contested path, assign it to one writer, then retest the integrated result. Apply the
  same check to later findings. Do not infer test-file ownership from a passing suite.

### Acceptance and delivery order

| Gate | Executable checks | Evidence required |
| --- | --- | --- |
| Writer | Use the [domain checks](../agent/source-navigation.md#domain-rows) or a named focused Vitest file. | Record the exact test at dispatch and the before/after result. Use separate fixtures, ports, scratch directories and outputs. |
| Persistence | `npm run test:backup-restore` and `npm run test:smoke -- tests/smoke/setup-simplification.spec.js tests/smoke/draft-ownership.spec.js --workers=1` | Inspect stored bytes, fresh reads, actual ZIPs and retry receipts. Add missing reproduction cases first. |
| Monitoring | `npm run test:coverage:python` and `npm run test:smoke -- tests/smoke/sensor-assignment-runtime.spec.js tests/smoke/hardware-cards.spec.js tests/smoke/smart-plug-sync.spec.js tests/smoke/trends-export.spec.js --workers=1` | Sensor identity, simulated hardware, missing values and export compatibility. No physical activation. |
| Integrated UI | `npm run build:frontend`, `npm run check:bundle`, `npm run check:design`, `npm run test:browser:pre-push` and `npx playwright test --config=playwright.settings-visual.config.js` | Review visual diffs and repaired targeted captures. The coordinator serializes shared capture tools. |
| Delivery | `npm run check:project-docs`, `npm run check:docs-size`, `npm run lint:md`, then the [gate ladder](../agent/gate-ladder.md) | Independent review and one exact-candidate full gate at a time on the primary queue. Rebase dependent work onto accepted prerequisites; revalidate changed candidates. |

Stop on a failed persistence or scope proof. If a delivered change needs reversal, revert its code
through the normal review path and verify readability of records written since. No automatic
historical repair, deployment, live flag change or hardware trial is part of the plan.

**Release checks:** apply the [review contract](../agent/review-planning-guide.md#pre-pr-deep-review--fix-round-sibling-sweep)
to each exact candidate. Review baselines before promotion. Recheck real-device zoom, native date
pickers, background/resume and notifications separately from emulation.

**Jump to:** [Records and unfinished work](#a-protect-records-exports-and-unfinished-work) ·
[Evidence and recovery](#b-make-evidence-and-recovery-messages-trustworthy) ·
[Action scope](#c-make-the-action-and-its-scope-predictable) ·
[Visual system](#d-fit-legibility-and-design-system-drift) ·
[Copy and review tools](#e-shorten-the-path-and-the-copy) · [Resident identity](#f-identity-scope-and-recovery-of-edits) ·
[Monitoring](#g-sensors-hardware-and-monitoring) · [Media and archives](#h-media-archives-and-recovery) ·
[History](#i-day-logs-resident-history-and-uploads) · [Assistance](#j-reports-account-flows-and-assistance) ·
[Interactions](#k-interaction-and-design-system-gaps) · [Interrupted writes](#l-interrupted-writes-and-reconciliation) ·
[Coverage](#coverage-and-evidence).

**Reading the register.** P0 = stop release for confirmed persisted loss, misattribution or a wrong recovery artifact;
P1 = material data, draft or care-evidence risk; P2 = workflow or accessibility blocker;
P3 = simplification or consistency. **Reproduced** means a browser or persistence observation;
**probe** means a synthetic module or fixture reproduction, not a full-stack proof;
**source** identifies a code path, not an observed incident; **design** is a recommendation.
IDs are stable for follow-up. Locations refer to the snapshot above. In paths below `features/`
means `public/app/features/`, `html/` means `public/html/`, and `css/` means `public/css/`.

## A. Protect records, exports and unfinished work

### MS-01 · P0 · A stale tab can overwrite an unrelated saved edit — reproduced

Open Environmental Setup and Bioactive Inventory in two tabs for the same enclosure. In A change Door
Style from **Sliding** to **Hinged** and save. Verify the stored JSON says **Hinged**. In B change
only Leaf Litter from **Oak** to **Maple** and save. Both responses were 200. The file now said
**Sliding / Maple**. A fresh page also showed **Sliding**. The second save silently undid the first.

The browser rebuilds an entire draft without the read version. The server checks protected keys
only when supplied, then replaces submitted sections under a lock. Serializing writes does not make
an old draft current. See `features/settings/baseline.js:485–608,641–645`, `routes/baseline.js:139–154`
and `lib/services/baseline.js:277–335`.

**Fix and prove:** bind each draft to the saved version it loaded; compare under the mutation lock.
Use versioned, intentional field changes. Preserve both edits when disjoint or stop with a reviewable
conflict. Never silently replay a full stale form. Test two tabs, two keepers, both save orders,
same-field conflicts, deletion versus edit and the legacy and current baseline modes.

### MS-02 · P0 · A competing backup can download the wrong enclosure — reproduced

Select **A only**, including observations and uploads. While a core-only export for **B** is running,
request the A export. The first POST returned 202 and the second 409. The browser followed B's job
and downloaded its ZIP without another decision. The manifest listed **B / core**; inspection of the
ZIP entries found B and no A. The page still showed A checked, B unchecked. The progress text warned
that selections may differ, but the file had already been handed to the browser. No source deletion
was observed. A keeper relying on this file would lack the requested recovery point.

`routes/backup.js:373–380` returns an active job ID. `features/backup-restore/selective-export.js:231–259`
rejects a conflict for a registered destination but follows it for a download. The destination flow
already checks scope and encryption at lines 29–46. `tests/frontend/backup-selective.vitest.js:189–194`
checks the number of POSTs, not correspondence between request and downloaded file.

**Fix and prove:** on conflict, preserve choices and say “Another backup is running. Try again when
it finishes.” Never download an unrequested job. Before download, match the accepted job, archive
type, enclosure set, categories and encryption choice. Repeat with two different scopes, protected
exports and managed/plain choices. Assert zero unexpected downloads, then verify the intended ZIP's
manifest, entries and a restore into a fresh workspace. The mixed-encryption collision is a source
risk; the reproduced collision used two plain jobs.

### MS-03 · P1 · A late save erases text typed after submission — reproduced

Delay the response after a real write. In Settings save **Before**, then enter **Newer edit** before
the response arrives. The field reset to **Before**, matching disk, and dirty protection cleared.
In Timeline → Caretaker Log, save **Original note** and type **Second thought** during the delay.
The dialog closed with “Caretaker note saved.” Reopening showed only **Original note**. This is
loss of the next draft, not loss of the acknowledged record. A 503 control retained the Settings
draft. Temperature Unit correctly prevented editing during its save.

**Fix and prove:** freeze just the submitted editor or retain an edit revision and only mark the
submitted revision clean. Leave a newer draft open and protected. Test typing, paste and composition
between request, headers and body; include retry and closing the dialog. During a pending write,
switching enclosures must not imply that Discard cancels the save. Preserve a scoped result or error
for the original enclosure (V03-03). See
`features/settings/baseline.js:634–675`, `features/observations/caretaker-controls.js:141–173` and
`features/observations/caretaker-resident-target.js:30–37`.

### MS-04 · P1 · Switching enclosures leaves the previous values editable — reproduced

Switch from A to B on Environmental Setup. Delay B's baseline read. The title changed to B while A's
door value remained editable. Typing a new value was possible; B's eventual response replaced it
and cleared dirty state. With a 503, A's value stayed under B's title and Save remained “Loading…”.
Retry existed only in the hidden resident roster. Save was disabled; this did not prove a write to
the wrong enclosure.

**Fix and prove:** clear or mask context-bound fields immediately, keep them inert until the new
scope is ready, and show loading/error/retry on every affected page. Test delayed, failed and
out-of-order A → B → A navigation, keyboard focus and retry. See `features/settings/state.js:288–313`,
`features/settings/baseline.js:103–179` and `features/terrarium-manager/index.js:453–475`.

### MS-05 · P1 · Saving inventory changes hidden schedule and target data — reproduced

Seed an existing light row with `chart_visible: false`, ID `day-lights`, a custom field and a valid
08:00–20:00 interval. Set day targets to 20.38–28.71 °C and add unrelated enclosure and soil fields.
Change only Leaf Litter. After save, the light was visible, its ID was `main-lights-daylights-0800`,
the row and enclosure extension fields were absent, and the targets were 20.4–28.7. Soil and root
extensions survived. The server accepts hundredths; display formatting was written back to storage.
The same inventory-only save promoted pre-existing `care_profile_applied` and `llm_generated`
target sources to `care_profile_reviewed` and `generated_reviewed` respectively, even though the
target panel was hidden. A manual source remained manual. Those probes seeded prior source values;
they do not establish how often such legacy records exist. See `features/settings/baseline.js:182–199,601`.

**Fix and prove:** preserve untouched nested data, identifiers, precision, visibility and provenance.
Send only intentional changes; distinguish explicit clear from omission. Compare full before/after
documents for inventory-only, resident-only and environment-only saves in °C and °F. Include inactive
hardware cards, legacy schedules and retained structured records. See `features/settings/baseline.js:273–278,485–521,569–607`,
`public/app/domain/environment-targets.js:41–48` and `lib/services/care.js:20–34`.

### MS-06 · P1 · The destructive removal choice follows the keeper to another enclosure — reproduced

Under Add / Remove Terrarium, uncheck **Preserve terrarium data** for A, cancel the dialog, then
switch to B without a reload. The box remained unchecked. B's confirmation proposed deleting its
data and generated videos. Both dialogs named the correct enclosure; cancelling issued zero DELETEs.
There is a real confirmation, but the destructive choice is inherited.

**Fix and prove:** default to preserving data for each new action, including after cancel, error,
success and scope change. Separate “Remove from list” from “Delete saved data for B”. Verify cancel,
Escape, double activation and keyboard interaction. See `html/14-tab-settings-data-protection-support-manage.html:497–505`
and `features/terrarium-manager/index.js:479–486,693–768`.

### MS-07 · P1 · An unreadable save receipt can look successful — reproduced with a simulated response

Return HTTP 200 with non-JSON content instead of a baseline receipt. The UI showed a success toast,
left the submitted value visible and cleared the dirty marker while the file retained the prior
value. `features/settings/baseline.js:647–675` falls back to the request as if it were saved data.

**Fix and prove:** validate both supported success envelopes. Keep the draft and show “Save status
unknown. Check saved settings.” Reconcile by reading the same enclosure before retrying. Cover empty,
truncated, malformed and valid legacy/current responses, including a write that did commit.

### MS-08 · P1 · Dated timelapses can replace a previous render — source

“Keep Dated Backup” resolves to one filename per UTC date. A second completed render for the same
enclosure on that date targets the same path. Publication uses rename. This affects derived videos,
not original camera frames. See `html/11-tab-settings-sensors-sighting-timelapse.html:30–35` and
`routes/timelapse.js:189–201,667–676`.

**Fix and prove:** give each kept render a unique identity, or show the exact replacement and ask
before overwriting. Render two different selections on one date and across local/UTC midnight;
verify both kept videos remain playable and cancellation preserves the last completed file.

### MS-28 · P1 · Tapping the active Settings tab silently resets drafts — reproduced

Edit a resident name, leaf litter, or door style and wait for the unsaved indicator. Tap the active
Settings tab again. All three trials triggered a new baseline GET, zero POSTs and zero confirmation
dialogs. The original value returned and the dirty indicator cleared. The normal leave guard applies
only when the target is a different tab. Re-entering Settings reloads data even when already there.
See `features/core/event-listeners.js:69–85,96–103`, `features/core/tab-url-controller.js:109–119` and
`features/settings/baseline.js:98–137`.

**Fix and prove:** treat reselecting the current tab as a no-op for form data. Make any explicit
refresh honor each editor's dirty and busy states. Test pointer, keyboard, rapid double tap and
nested editors with both untouched and changed inputs. No stale reload may replace a draft.

### MS-29 · P1 · Discarding on date change can save the discarded value later — reproduced

Change Door Style from **Sliding** to **Discarded**. Change the header date and confirm **Discard
changes**. The field still read **Discarded**; disk still said **Sliding**. Even after editing a
different field the unsaved indicator stayed off. Saving the new dimensions returned 200 and also
wrote **Discarded** to disk. This differs from MS-28: values survive against an explicit decision
to abandon them. `features/core/event-listeners.js:38–64` fetches dated evidence, while
`features/settings/state.js:145–149,187–196` drops the clean snapshots and
`public/app/domain/dirty-tracking.js:54–72` then treats further edits as clean.

**Fix and prove:** a view date must not discard undated configuration. If an operation explicitly
discards, restore the authoritative values and establish fresh tracking before allowing edits. Test
cancel, confirm, next edit, native unload and subsequent save against disk for every affected form.

### MS-33 · P1 · Legacy saves can replace an unreadable file — reproduced in legacy mode only

On an isolated legacy fixture (`EVERGREEN_CUTOVER=0`), load an existing form, change a door label
and simulate a damaged file by truncating the final JSON brace before Save. The server returned 200,
replaced the file and lost an unrelated top-level field. With the default current mode, the same
failure returned 503 and preserved the damaged bytes. Do not change the mode of an existing install
to test this. See `routes/baseline.js:157–167,177–183`, `lib/baseline-validation.js:179–188` and
`lib/evergreen-cutover.js:20–25`.

**Fix and prove:** refuse mutation when the previous authority cannot be read or validated. Reserve
empty initialization for explicit creation. Test malformed JSON, access errors and invalid shape in
both modes; compare pre/post bytes and ensure no derived file or registry alias was published.

## B. Make evidence and recovery messages trustworthy

### MS-09 · P1 · An invalid range clears a previous target with a success message — reproduced

In Environmental Setup change a valid day minimum to 32 °C while the maximum is 28.7 °C. Save.
The response was 200, both stored endpoints were null, the dirty marker cleared and the toast said
the configuration was saved. This changes evidence used in Trends without announcing that deletion.

**Fix and prove:** distinguish explicit clearing of both endpoints from incomplete, inverted or
rejected input. Have the server return a field-specific refusal or a reviewable reconciliation;
preserve the prior range until the keeper confirms. Do not invent client-side care policy. Cover
temperature, humidity, partial ranges, zero and °F conversion. See `lib/services/care.js:24–35`,
`routes/baseline.js:139–143` and `features/settings/baseline.js:623–629,647–675`.

### MS-10 · P1 · Missing targets become a zero target and misleading statistics — reproduced

Save empty temperature and humidity ranges. The server persisted null endpoints. With five synthetic
sensor buckets, Trends reported “0% temp buckets in range · 0% humidity buckets in range · basking
0-0 °C”. With target bands on, the temperature axis was 0–38 °C; turning them off restored 23–30 °C.
The missing range was treated as a real benchmark. `Number(null)` becomes zero in
`public/app/domain/environment-targets.js:6–35`; `features/trends/sensor-chart-builders.js:79–116,331–345`
uses those values for overlays and insights.

**Fix and prove:** reject missing, blank and nonnumeric inputs before conversion. Retain genuine
numeric zero. Render “No target set” and omit the associated band, percentage and axis influence.
Test absent, null, incomplete and real zero separately, including night, basking and legacy humidity.

### MS-11 · P1 · Setup can call inaccessible storage writable — reproduced for generated media

With a configured but absent generated-media directory, Setup Validation showed “Generated media
storage is writable” beside “Needs review”. The badge checks access; the sentence checks only that
a path is present. Notes storage uses the same faulty distinction. Retest uses a separate check.
See `lib/setup-checks.js:66–82`, `lib/services/setup.js:366–389` and `features/setup-validation.js:65–85`.

**Fix and prove:** derive status, sentence and action from one access result. Check absent, read-only,
unconfigured and writable directories on initial load and Retest. Say which storage needs attention
and what to do, without exposing local paths.

### MS-12 · P1 · Backup completion can contradict the encryption choice — reproduced in the formatter

The managed and plain download paths both reach `exportProgress(job, true)`. Its final sentence
always describes a private, **unencrypted** archive. The shipped formatter returned identical text
for synthetic ready jobs with and without managed encryption. The creation summary can simultaneously say
“Selected: encrypted ZIP”. This is a receipt defect; it is not proof that encryption failed.
See `features/backup-restore/selective-export.js:81–87,220–259` and `features/backup-restore/selective-view.js:84–90`.

**Fix and prove:** use the matched job's verified mode after MS-02. For managed archives, direct the
keeper to retain the separate recovery file. For plain ZIPs, keep the readable-by-anyone warning.
Assert the final visible receipt as well as archive content for both modes and conflict recovery.

### MS-13 · P2 · A single telemetry failure repeats raw technical details — reproduced

Use a sensor-enabled synthetic enclosure with no hub endpoint. The same URL parsing error appeared
in the workspace, toast and four plots, with query parameters. Each plot offered Retry for the same
request. See `features/trends/authority-transport.js:123–136,264–275` and `features/trends/chart-state.js:276`.

**Fix and prove:** show one actionable explanation and one retry for a shared outage. Keep stale
plots covered and label each affected chart unavailable. Keep diagnostic details in diagnostics.
Test offline, timeout and one-chart failure separately, with one announcement per shared failure.

### MS-14 · P2 · A fresh backup panel can suggest a nonexistent earlier attempt — reproduced

On a new isolated installation with Local Auth disabled, Backup & Restore visible and destination preparation unavailable,
the panel said “An earlier destination attempt is unresolved” before any destination copy existed.
The authenticated Owner control did not show this warning. Multiple conditions collapse to one boolean,
including inactive, busy and unavailable. See
`features/backup-restore/destinations.js:193–197` and `features/backup-restore/selective-export.js:90–98`.

**Fix and prove:** return a reason, not just disabled state. Offer reconciliation only for an actual
unresolved attempt; distinguish checking, unavailable and busy. Exercise a clean install, a running
copy and a real interrupted copy. Keep all current recovery safeguards.

## C. Make the action and its scope predictable

### MS-15 · P1 · A section-specific Save commits edits from other sections — reproduced

Edit Door Style in Environmental Setup, choose **Switch page** and edit Leaf Litter in Bioactive
Inventory. The warning says to save before switching; the dialog says switching keeps edits. **Save
Bioactive Inventory Settings** committed both changes in one request. This happens with one tab and a
current version, independently of MS-01. See `features/settings/state.js:234–257,277–298`,
`features/settings/constants.js:77–86` and `features/settings/baseline.js:558–608`.

**Fix and prove:** keep one shared transaction for related care settings. When multiple sections are
dirty, name them next to **Save changes to [enclosure]**. Link directly to invalid hidden fields.
Update the unsaved live region only when its message changes, not on every keystroke (V03-07).
Moving between sections that keep edits should not need a blocking dialog once that protection is
proven. Preserve an explicit discard gate on exits that really discard. Independent unit, reading,
camera and sensor operations must not be swept into that transaction.

### MS-16 · P2 · Alert delivery can look off while another channel is on — source

The Reports disclosure summarizes only the open-tab preference. With that preference off and Web
Push on, “Browser notifications · Off” hides an active subscription. The copy also implies push is
only delivered with all tabs closed, but the verified worker owns delivery even with a visible tab.
See `html/06-tab-report.html:58–83`, `features/buzz/render.js:27–68` and the
[delivery contract](../features/buzz-monitoring-incidents.md#experimental-access-and-delivery).

**Fix and prove:** summarize both channels, e.g. “Alerts · Open tab off · Push on”. Label options
“While Gaia is open” and “Web Push, even when closed”. Keep generic-content privacy and paused,
denied or unknown state explicit. Test all four preference combinations in Settings and Reports,
including an enrolled second browser. Do not conflate feature visibility with starting monitoring.

### MS-17 · P2 · A one-browser remedy leads to account-wide removal — source

At the subscription limit the message says to remove an unused browser. The remote action available
here is **Remove all my browsers**. It calls account-wide removal directly. A different computer may
silently lose future notifications if the keeper follows that advice. No live subscriptions were used.
See `features/buzz/push.js:333–335,349–372`, `features/buzz/index.js:172` and
`html/09-tab-settings-shell-setup-dashboard.html:63–75`.

**Fix and prove:** say “Turn off push on another browser, or remove all your browsers here.” Confirm
the account-wide action and show its impact, without conflating it with an ordinary local switch.
Cancel must send no removal; a successful removal must update both surfaces. Keep remote removal
available when the old browser cannot be reached.

### MS-18 · P2 · Reports mixes fleet triage, weekly history and a replaceable snapshot — reproduced / design

With one enclosure and two missing sources, the first 390 × 844 screen is headed **Reports** and
promises a report for this enclosure, but shows **All enclosures**, “2 source” and a disabled
**Mark reviewed** first. Weekly history began at y=1,159 and Generate report at y=1,612, almost two
screen heights down in that fixture. Manual reports use one latest slot, unlike
weekly history. The replacement warning in the form is tied to uncertain attempts, not normal use.
See `html/06-tab-report.html:38,92–135,244–285`, `features/fleet-review/render.js:353` and
[latest snapshot semantics](../features/reports-latest-snapshot.md).

**Fix and prove:** offer **Generate for [enclosure]**, **Weekly history** and **Review all enclosures
(2 source faults)** at the top. Keep urgent faults visible and retain direct incident links. If a
saved snapshot exists, say “Generating replaces this enclosure’s latest report. Download it first to
keep a copy.” Verify scope and replacement clarity with one enclosure, several and Room Reference.

### MS-19 · P2 · Switch appearance is consistent; persistence timing is not obvious — design

An inventory of the shipped HTML partials found **54 native checkbox inputs: 43 switches and 11
ordinary checkboxes**, with zero `switch-input` / `role="switch"` mismatches. Confirmations and
one-off choices are legitimate checkboxes. Timeline's independent filter buttons use `aria-pressed`;
chart legend switches have a documented exception to the On/Off caption. Dynamic controls still need
state and naming checks. Avoid a blanket conversion.

The same switch shape can mean immediate installation-wide change, a browser preference, a render
option or a draft awaiting Save. For example, stabilization persists per enclosure in this browser;
the adjacent cross-fade option goes into the render request. Bioactive requires Save. See
`features/core/timelapse-stabilization-controls.js:38–70`, `features/core/timelapse-controls.js:182–205`,
`html/12-tab-settings-residents-hardware-camera-soil.html:79–83` and `features/experimental-features.js:10–16`.
In a reload probe after accepting the leave warning, Downscale and Cross-fade reverted to their
defaults, while Stabilize retained the new choice.

**Fix and prove:** group by effect and give each group one short cue: “Saved in this browser”,
“Applies on Generate”, “Save to apply” or “Changes immediately for everyone”. Keep the present
state independent of pending/failed feedback. Verify reload, cancel and an enclosure change for each.

## D. Fit, legibility and design-system drift

### MS-20 · P2 · Controls that look like full rows have thin hit areas — reproduced

In 390px touch emulation with `pointer: coarse`, the Camera Setup disclosure measured **18px** high,
expanded Enclosure **29px** and Door Style **33px**, versus a 44px Save, 48px tab and 44px minimum
on Bioactive controls. All four themes gave the same dimensions. The margin around a disclosure is
not necessarily clickable. See `css/10-settings-layout-forms.css:1–23,163–181,203–207,721–737`.

**Fix and prove:** apply the 44px hit area to the control or its associated label. Rebalance padding
rather than stacking more empty space around it. Test taps near the row edges, actual hit testing,
keyboard focus and wrapped labels, not just the card's dimensions.

### MS-21 · P2 · Primary action text loses contrast on hover — reproduced

For the 14.4px, weight 600 Save button, computed white text on the hovered fill measured **2.78:1
tropical, 3.05:1 savannah, 3.99:1 treebark and 2.30:1 wetlands**. All fall below 4.5:1 for this text.
See `css/04-layout-sidebar-controls.css:137–145` and `css/13-reports-editing-themes.css:268–322`.

**Fix and prove:** pair foreground and background tokens for each action state. Check actual computed
contrast after transitions in all themes for enabled, hover and keyboard focus. Do not recolor alert
or chart-series meaning to repair button contrast.

### MS-22 · P2 · The date control looks unavailable on dark backgrounds — reproduced

The mobile header's calendar glyph is nearly black against a dark input in the tested Chromium
render. Form controls force a light native scheme; resident-note dates explicitly opt into dark.
The header input remained at browser-default 13.33px while adjacent token-based text scaled.
See `css/01-tokens-reset-base.css:235–239`, `css/03-cards-header.css:351–364` and
`css/26-resident-notes.css:16`.

**Fix and prove:** use a shared, dark-compatible date treatment and an inherited scalable text size.
Keep native picker behavior and accessible naming. Check header, report dates, measurement dates and
notes at 320/390px with enlarged text and keyboard activation.

### MS-23 · P3 · Theme switching leaves stray tropical accents — reproduced

The active tab's indicator changed with the enclosure, but its background remained
`rgba(76, 175, 80, 0.15)` in every theme. The green border and shadows are particularly visible
against savannah. The Add Terrarium panel and date focus glow also specify green directly. See
`css/05-tabs-report.css:45–55`, `css/10-settings-validation.css:33–42`, `css/03-cards-header.css:361–364`.

**Fix and prove:** derive chrome fills, borders and shadows from the active enclosure's theme. Keep
warning, danger, chart and camera semantics distinct. Test A → B → A without reloading, including the
picker and a fleet of cards with different themes.

### MS-24 · P3 · Repeated navigation pushes the task below the first phone screen — reproduced / design

At 390 × 844 in a non-demo fixture the first Residents & Care card began at y=621; the Name field
was at y=869 and Notes at y=1,835. In Demo the card began around y=720. At 320px with doubled
root text the main tabs alone extended past y=500. A
date picker, six section chips, another generic Care & Setup title and a paragraph precede the task.
The document did not overflow horizontally. Reachability and scan cost remain distinct problems.
See `features/core/tab-url-controller.js:92`, `html/09-tab-settings-shell-setup-dashboard.html:3–7`
and `html/12-tab-settings-residents-hardware-camera-soil.html:1–6`.

**Fix and prove:** retain the active enclosure and one clear section heading. On compact screens
offer a named section chooser with the current section visible. Move date context to the workflows
that actually use it, preserving selected date and deep links. Remove the generic repeated paragraph.
Compare the first usable field's position, taps to switch, focus return and 200% text reflow.

### MS-30 · P2 · Recovery is buried under unrelated storage controls — reproduced / design

On a 390 × 844 authenticated test Owner screen with Backup enabled, the panel started at y=496,
backup selection at y=3,997, download at y=5,377 and the restore file input at y=7,017. A keeper
looking for restore would pass more than eight screen heights of content. These are fixture-specific
positions, not timings. See `html/14-tab-settings-data-protection-support-manage.html:2–55,152–157`.

**Fix and prove:** keep active recovery and urgent storage alerts first. Provide visible **Back up**,
**Restore** and **Manage storage** entry points at the top, moving focus to the correct section with
one action. Keep preview, scope, conflict, exclusions and key custody visible at decision time. Test
keyboard and touch from a fresh page, a pending restore and a configured destination, including Back.

### MS-25 · P3 · The style guide is useful but not a reliable specification for every state — source

The color swatch describes neon as the primary role, while the primary example uses forest fill as
specified in [Buttons](../features/buttons.md). The experimental example still says “Backup & Restore
(Blue Whale)” while the app drops the internal name. Replacing an export button's `textContent`
also removes its nested Experimental marker after the operation. Header/card margins use adjacent
25/24px values, a validation panel has a raw 12px radius, and the mobile fleet cue uses a separate
0.8125rem size. These are candidates for intentional tokens, not a mandate to make every gap equal.

**Fix and prove:** reconcile `DESIGN.md`, `public/style-guide.html:36–70`, `css/10-settings-layout-forms.css:48–50,139–143`,
`css/10-settings-validation.css:33–36`, `css/33-fleet-review.css:633–638` and
`features/backup-restore/selective-export.js:214–217,270–274`. Document semantic spacing and type
roles, then show the same components in idle, busy, failed, restored and disabled states. Change only
the label span during work. Validate the live DOM against the guide and review baseline diffs.

### MS-31 · P2 · Resident dialogs can clip the editor and footer in landscape — reproduced

Give a resident a long name, reload, open Measurements or Notes, then switch to 667 × 320 with 200%
root text. After transitions settled the Measurements card had 286px available for 430px of content;
the footer ended at y=447 and the title and tabs consumed the visible panel. Notes required 358px
inside 286px. The upper close icon was still available. At 390 × 844 with standard text the controls
fit. See `css/23-resident-weights.css:7–21` and `css/26-resident-notes.css:9–10`.

**Fix and prove:** switch to one scrollable dialog when the fixed header, tabs and footer leave no
usable editing area. Keep identity, close, current tab and validation focus reachable. Test short and
long names, two text sizes and both orientations by reaching, editing and closing, not just opening.

### MS-32 · P3 · An empty Length history offers Edit and Export before Record — reproduced / design

Open Measurements → Length for a resident with no Total Length observations. At 390 × 844 the
first screen shows the empty chart, **Edit length**, JSON and CSV export, plus Close. Recording the
first length requires scrolling past all three actions. See `features/weights/measurements/view.js:40–51`.

**Fix and prove:** provide a **Record length** jump in the empty state. Keep history series selection
independent of entry classification; do not silently select another series or prefill length type.
Retain export and access to existing measurements in other series. Compare first entry and correction
with empty, partial and populated histories, using both touch and keyboard.

## E. Shorten the path and the copy

### MS-26 · P3 · Remove narration that repeats the control — design

The [full editorial register](mirror-stone-copy.md) covers **78 passages**, including 13 candidates
for omission in the tested state. The sample goes from 1,255 to 622 words. The copy-only trial moved
Restore from y=7,017 to y=6,726 at 390px width. Fix findability separately (MS-30). Prioritize the
incorrect promises about saved data before trimming surrounding copy. The entries below are examples;
the full register takes precedence where a wording trial refined the first proposal.

Keep information that changes the decision: enclosure, scope, source time, data gaps, reversibility,
consent, uncertainty, privacy, key custody and the consequences of a partial restore. Move technical
detail behind a disclosure only when the keeper can still make the right decision without it.

| Surface and evidence | Current friction | Proposed visible copy or change |
| --- | --- | --- |
| Login · `lib/services/auth.js:284,331–365` | Brand, Sign in, “Sign in to Gaia Terrarium Tracker”, then “Continue” | Keep the brand and heading. Label the action **Sign in**. Keep setup instructions on setup. |
| Overview · `features/overview/readings.js:28` | A missing probe repeats “Unavailable” and explains substitution in separate fragments | “Selected probe unavailable. No historical reading shown.” Keep the probe name and a retry when relevant. |
| First run · `html/16-onboarding-wizard-scripts-close.html:39–42` | Paragraph explaining an alternative to creating a new enclosure | **Restore from backup** — “Preview what will change before restoring.” |
| Timeline · `html/07-tab-observations-uploads.html:3–21` | The introduction lists the same sources as the filters | Omit it. Keep upload provenance and missing-time exceptions on each affected item. |
| Residents · `html/12-tab-settings-residents-hardware-camera-soil.html:24–35` | Care profile explanation points to targets “below”, on a different page | “Profiles can be shared. Set enclosure targets in Environmental Setup.” Link directly with draft protection. |
| Sensor assignment · `features/settings/sensors.js:736–750` | Blocking confirmation for a rescan that explicitly retains edits | **Refresh detection** with “Your edits are kept.” Remove the extra confirmation only after verifying add, rename and reassign drafts survive. |
| Timelapse · `html/11-tab-settings-sensors-sighting-timelapse.html:18–43` | “Downscale to HD” plus “Check to downscale to 1080p.” | **Downscale to 1080p**. Keep source preservation and file-list limitations next to the relevant actions. |
| Troubleshooter · `html/06-tab-report.html:230–237` | “Optional grounded synthesis … matched curated Gaia runbook steps” | “Keeper AI can prioritize the troubleshooting steps that match these checks.” Keep evidence, recipient and consent before sending. |
| Environmental hardware · `features/settings/hardware-cards.js:209–211` | Internal terms like `toggle_after` obscure operational limits | “Bench test only. Save changes before linking. Stale readings block activation.” Show the actual automatic shutoff limit and retain technical details. |
| Restore · `features/backup-restore/restore-copy.js:19–35` | Message and next-step text repeat the same instruction | “Restore interrupted. Some files may already be restored.” **Refresh status**. Retain the same-archive and no-whole-rollback explanation before resume. |

**Acceptance:** read each state aloud, verify that the next action is named once, and repeat with
keyboard and enlarged text. Reject shorter copy if it hides a consequence or implies an assurance.

### MS-27 · P2 · The review harness misses important surfaces — reproduced

The all-target run stopped at Overview. Its live-view stub changed Demo status without changing the
registry scope; the app correctly refused the mismatch. The test also expects the obsolete “Go live”
label. A separate run reached 14 captures, then treated the hidden, default-off Backup panel as the
readiness marker for Data & Support. Reports is not a supported target. These are coverage defects,
not evidence of a broken production camera, backup service or login.

**Fix and prove:** isolate Demo and non-demo fixtures, use a stable section or the active shell to
signal readiness, cover Backup off/on separately, add Reports, and preserve other targets' results
when one target fails. Require every requested target × viewport to have either its own fresh image
or a specific failure. See `tests/arcadia-browser/ui-review-targets.js:3–14` and
`tests/arcadia-browser/ui-review.spec.js:245–301,570–588`.

## F. Identity, scope and recovery of edits

### MS-34 · P0 · Onboarding drops entered resident details — reproduced

**B01-01.** Create an occupied enclosure through the default wizard. The POST included gender and
confirmation, origin, date of birth and confirmation, diet and a pasted care sheet. The response was
201. Disk and a fresh API read returned unknown gender, false confirmations, blank origin and birth
date, an empty diet and no care sheet. The default creation path seeds only name and species.
See `features/onboarding/index.js:483–504` and `lib/services/terrariums.js:95–126,260–265`.

**Fix and prove:** use one full seed for occupied creation; publish it together with the verified
registry change. Compare each submitted field after restart, including an uploaded sheet. Test a
late registry conflict for orphaned files and keep preserved or residentless data distinct.

### MS-35 · P0 · Two valid resident IDs can route a note to the wrong animal — reproduced

**C02-01.** The real server accepted `rex--a` and `rex-a`. The browser rebuilt them as `rex-a` and
`rex-a-2`. Adding a note from **Notes: First** returned 201. A fresh read found that note under the
second resident only. The measurement flow uses the same transformed ID; a reviewer reproduced its
request with a synthetic transport. See `features/residents/model.js:22–40,79–80`,
`features/residents/roster.js:117–130` and `lib/resident-profile-schema.js:7`.

**Fix and prove:** preserve stored IDs byte-for-byte. Only generate IDs for new unsaved entities.
Test notes, weight, length, archive, profiles and references against each exact ID, with both orders.
Flag ambiguous historical attribution for keeper review rather than rewriting logs by name.

### MS-36 · P0 · Back can change the recipient of an open Archive dialog — reproduced

**C01-1, C02-02.** Give A and B residents with the same ID. Open Archive for B, choose a reason,
press browser Back to A, then submit the still-open B dialog. The request returned 200 for A.
Stored state showed A inactive and B still active. Separately, a failed B roster load can retain A's
archived actions under B (probe). See `features/residents/lifecycle.js:76–103`,
`features/residents/lifecycle-dialogs.js:329–356` and `features/settings/baseline.js:150–179`.

**Fix and prove:** capture enclosure, resident, revision and dialog instance at open. Invalidate on
scope change, clear both rosters and reject a mismatched submission. Repeat for create, succession,
reactivation, archived notes and measurements with delayed loading, Back and Forward. Require zero
writes from the stale dialog. A late success must not repaint a different enclosure's roster (V04-02/03).

### MS-84 · P1 · A blank historical date becomes “now” — reproduced

**V02-1.** In Archive, clear **Leaving now** and submit with no date. The browser sent a null date,
the server returned 200 and the resident became inactive with an end timestamp. The helper also
serves creation, reactivation and succession. See `features/residents/lifecycle-dialogs.js:109–134,359–371`
and `lib/resident-lifecycle.js:66–101`.

**Fix and prove:** distinguish explicit Now from an empty date. Require a valid civil date when
Now is off, focus the error and send no mutation. Test all four flows, a cancelled choice, boundary
dates and the explicitly selected Now path. Preserve existing recorded periods.

### MS-37 · P0 · Existing inventory can look empty and be overwritten — reproduced

**B05-02, 07, 08.** With a stored string `cleanup_crew.other: "Snail"`, the editor appeared blank.
Typing “Worm” and saving returned 200 and left only “Worm”. With a legacy root list `plants: ["Fern"]`,
the same save accepted “Moss” visually but left only Fern. Padded strings can also be rewritten after
normalization (probe). See `features/settings/inventory-editor.js:24–45,55–78`.

**Fix and prove:** render supported scalar text, lock unsupported structures with a visible explanation,
and preserve untouched strings. Compare values and ordering for scalar, null, list, mixed and object
roots across all six list fields, explicit clears and reload.

### MS-38 · P0 · A successful switch can copy fan notes between enclosures — reproduced

**B04-04, B05-03.** A had “North fans” and “North flow”; B had no ventilation section. After a
successful switch, changing only B's leaf litter persisted both A values into B. Unlike MS-04 the
read succeeded. `features/settings/baseline.js:345–351,552–555` populates these controls conditionally
but always serializes them.

**Fix and prove:** reset absent fields on every hydrate. Compare B before and after switching from
fully populated A, including missing schedules, camera data, inventory and targets.

### MS-39 · P1 · Closing a note protects it only until the next enclosure switch — reproduced

**A02-03, A04-01, C02-03/04.** Close an unsaved day note and reopen it: the text survives. Close it,
switch A → B → A and reopen: it is blank. Independent probes also lost pending note/measurement
retry details on navigation. See `features/evidence/paging.js:6–11`, `features/observations/caretaker-note.js:14–18`
and `features/core/event-listeners.js:142–188`.

**Fix and prove:** preserve drafts by authenticated context, enclosure, date and resident, or explicitly
confirm their loss. Retain operation IDs for uncertain results. Verify ordinary navigation preserves
them while loss of access, account change and reset still clear private information.

### MS-40 · P1 · Entering or leaving Demo confuses draft and enclosure ownership — probe

**A02-05–07, B01-02/03/04.** Demo provisioning clears evidence before success, so a failure can
erase a real draft. Entry can lose Settings edits. Exit can keep the Demo ID in a real fleet; on
Back, a real URL can displace the trusted Demo selection. Demo validation can also show an empty
fleet and offer changes that the server rejects. See `features/backup-restore/index.js:394–421,498–513`,
`features/core/tab-url-controller.js:233–248` and `features/terrarium-manager/index.js:179–222`.

**Fix and prove:** confirm actual loss first, transition only after success and validate the next
selection against the new scope. Reject stale responses. Test provisioning failure, cancellation,
deep links and exit with a single real enclosure. Never carry real data into Demo or vice versa.

### MS-41 · P1 · Legacy profile and lifecycle recovery can lose drafts — probe

**C01-2–4, 8.** Escape closes an edited legacy profile without the normal confirmation. Refresh
after a version conflict can lose text while keeping the obsolete version. A lifecycle action can
rebaseline hidden, discarded target edits; a lost response can strand a busy dialog or issue a
different operation on retry. See `features/residents/legacy-profile.js:125–128,330,441`,
`features/residents/lifecycle-dialogs.js:250–258` and `features/residents/lifecycle.js:76–140`.

**Fix and prove:** use one close guard, preserve the draft across a fresh version read, rehydrate all
discarded fields and reuse the operation ID for an exact retry. Test Escape over nested lightboxes,
conflict → refresh → save and a committed request with a lost reply. Include edits typed during a
pending legacy save, clean reversion and loss of authorization while the editor is open (V02-2–4).

### MS-42 · P1 · Keeper settings invite editing but never enable Save — reproduced

**B05-06, A02-09, B01-02/03/05.** In a signed-in Keeper context the baseline read returned 200,
the configuration read returned 403 and Bioactive could be edited. The dirty marker appeared but
Save stayed disabled as “Loading…”. Reopening Settings did not reliably retry configuration (probe).
Owner preferences also omit Overview sensors from dirty labels; the browser-local clock is coupled
to loading. Late branding replies and incomplete reloads on add/remove can show stale controls.
See `features/settings/state.js:151–161,260–275,315–319`, `features/settings/system.js:123–211`
and `features/terrarium-manager/index.js:786–855`.

**Fix and prove:** determine editable scope before enabling inputs. Supply just the required display
context for permitted saves; otherwise render read-only with a reason. Unify reload and retry after
context changes, guard branding responses and label the correct dirty owner. Test both roles and a
delayed A save while editing B.

## G. Sensors, hardware and monitoring

### MS-43 · P1 · Automatic sensor suffixes can collide — probe

**B02-01.** A legacy Pi map with labels `X`, `X (ch3)`, `X (ch3) (ch3)`, `X` reloads with three
distinct identities for four channels. Two probes can share calibration and overwrite a reading.
See `sensors/sensor_config.py:59–65` and `sensors/sensor_daemon.py:807–824`.

**Fix and prove:** reject collisions or allocate a stable unique label before publication. Save,
reload and collect a reading for each pair twice. No historical series should be silently relabeled.

### MS-44 · P1 · Sensor moves can start without an available destination — probe and source

**B02-02, 04, 09.** On a single-node system the source removal can precede an empty destination
picker. With zero or several idle nodes, the assignment summary can assume unavailable arrays exist.
Unresolved actions elsewhere need a consistent guard. See `features/settings/sensors-cross-node.js:67–86,164–174`,
`public/app/domain/sensor-assignment.js:174`, `features/settings/sensors-summary.js:211–227` and
`lib/services/sensor-assignment-browser.js:158–213`.

**Fix and prove:** establish an eligible destination before removal, show no-node and select-node
states, and recheck pending operations at submission. Exercise 0/1/2 nodes, failed first and second
steps, and retry without merging histories. Keep the real two-step monitoring gap visible.

### MS-45 · P1 · Sensor edits and removals can be reset or shown against the wrong node — probe

**B02-03, 06–08.** Editing a second row or refreshing detection can undo a channel edit or restore a
removed row. A late reload for A can publish B's draft in A's view. Purpose conflict → failed reload
→ Retry can clear edits. Assign can bypass a guard that Rename and Reassign use. See
`features/settings/sensors/stale-cas.js:55–82`, `features/settings/sensors.js:736–780`,
`features/settings/sensors-purpose.js:84–119` and `features/settings/sensors/logical-action.js:69–87`.

**Fix and prove:** render from the current node's draft; overlay live detection without replacing it.
Bind reloads to node, generation and draft revision. Keep removals, Purpose and unrelated edits through
409 → 503 → 200 until explicitly reviewed. Do not yet remove the rescan confirmation.

### MS-46 · P2 · Confirming a sensor map disables unrelated inputs — source

**B02-05.** The selector at `features/settings/sensors.js:494` scopes buttons to the sensor card but
selects inputs document-wide. The exception handler at lines 527–532 re-enables only Confirm.

**Fix and prove:** disable only controls owned by this operation. On failure restore the prior enabled
state and focus. Verify Back, header date and Timeline upload after both a failure and a success.

### MS-47 · P1 · A hardware transition can silently change the effective schedule — probe

**B04-02, 08–10.** With a legacy 30-second mist, an unrelated save produced 08:00–08:00, removed
duration and switched chart visibility on; a module probe plotted 24 hours. In experimental card
mode, a projected 11-cycle plan published only 10 cycles and a zero-intensity schedule became
linkable. Rechecking visibility could turn a blank trigger threshold into zero or lose an uncommitted
rename. These are serialization, eligibility and display results, not observed hardware actuation.
See `features/settings/baseline.js:485–521,604–605` and `features/settings/hardware-cards.js:463–504,654`.

**Fix and prove:** do not persist a lossy conversion during an unrelated save. Require a complete
reviewable mapping; preserve the exact original until accepted. Reject blank thresholds, retain
zero as a distinct value, and test focus changes, experimental transitions, midnight and short pulses.

### MS-48 · P1 · Smart Plug Sync can show obsolete verification — simulated probe

**B04-11–14.** New hours can still read Synced while pending; failed On can show “Verified Off”.
Two enclosures sharing a projected card ID can display the other name. Removing and appending rows
can duplicate label targets. See `features/settings/index.js:65`, `features/settings/smart-plug-sync.js:614`,
`features/settings/smart-plug-sync-view.js:71,619` and `features/settings/hardware-cards.js:854–873`.

**Fix and prove:** use one controller, stable row IDs and an enclosure/card pair. Make pending,
unknown and last-verified observations distinct. Simulate a 503, scope change, fresh readback and
remove/add sequences. Keep the bench-only hold and avoid any assurance about habitat conditions.

### MS-49 · P1 · A stale sensor can be labeled live or cycling — probe

**A03-02.** A stale or undated cycling payload can bypass age checks. A fresh sibling can lend the
whole response's live label to a probe two hours old. See `lib/overview-channels.js:40–70` and
`features/overview/readings.js:8–14`.

**Fix and prove:** evaluate timestamp validity before cycling and publish each probe's own status.
Test mixed ages, missing timestamps and both sides of the freshness cutoffs. Keep the last known
reading and time distinguishable from current evidence.

### MS-50 · P1 · Unit choice can change the target verdict — probe

**A05-03.** A 25.25 °C bucket against a 20–25 °C band scored 0% in Celsius but 100% in Fahrenheit.
Integer display rounding also removed small differences. See `features/trends/sensor-chart-builders.js:41–53,235–246`.

**Fix and prove:** calculate against unrounded Celsius and snapshot the unit for presentation only.
Compare identical buckets at boundaries, small deltas and a unit change during an outstanding read.

### MS-51 · P1 · Long-range charts can conceal outages and shift days — probe

**A05-01.** Only populated buckets are emitted in affected non-24h ranges. Server-local grouping can
disagree with installation dates. This can join separated readings or lose comparisons for an empty
day. See `lib/sensor-trends.js:51–72,112–179,529–554`.

**Fix and prove:** produce a complete installation-time calendar with explicit null gaps. Use an
installation west of a UTC server and a seven-day interval spanning an outage and a clock change;
assert exact civil dates and no line joining missing buckets.

### MS-52 · P1 · A missing comparison can take down valid current charts — probe

**A05-02, 04.** Choose a prior period without cached data while the hub is offline. The comparison
failure can remove all four current plots. Conversely, an unused partial cache can tag good live
data partial. See `lib/services/sensors.js:424–433`, `lib/sensors-window-loader.js:431–446` and
`features/trends/sensor-charts.js:218–231`.

**Fix and prove:** display current evidence independently. Say “Comparison unavailable for this
period.” Scope coverage to the source actually used. Test current only, prior only, partial cache,
live with unused cache and timeout, with no silent substitution.

### MS-53 · P2 · Trend status and controls can outlive their data — probe and source

**A05-05–08.** Disabling event tracks can still describe visible tracks. Live or Demo data can be
described as restored; percentage insights lack counts. Selecting the capped 2y range or leaving
Trends may leave old metadata, charts or delayed errors. Touch tooltips, clock preference and small
series controls also require a device check. See `features/trends/authority-transport.js:264–289`,
`features/trends/sensor-chart-builders.js:282–321`, `features/trends/chart-style.js:80–84` and
`css/09-trends.css:188–204`.

**Fix and prove:** derive tracks, source, denominators and announcements from the active result only.
Cancel work on exit. Explain the range cap without silently dropping a documented preset. Exercise
loading → unsupported → exit, clock formats, plot gaps and tooltip dismissal on touch.

### MS-54 · P2 · Overview refresh can remove loaded cards and leave camera status stuck — probe

**A03-03/04/07.** After loading more than 24 enclosures, periodic refresh drops later cards and
feeds. Blur can stop feeds without updating the live count. A corrected camera can remain stuck in
fallback without Play or Troubleshoot, and Clear can leave focus on a hidden control. See
`features/overview/index.js:141–239`, `features/overview/live-poll.js:50–76`,
`features/overview/live-camera.js:492–523` and `features/settings/camera-live.js:244–247`.

**Fix and prove:** refresh the loaded set, retire old timers and reconcile visibility, status and
focus from actual streams. Test 30 cards, hide during a read, fix settings, return and retry.

### MS-55 · P1 · Opening an alert can lose the requested inbox — probe

**A03-01.** Focusing an existing tab rechecks feature access. The intermediate unknown state can
erase the pending open before the worker's message arrives, cancel an action or reset alert state.
See `public/buzz-notifications.js:40–41`, `features/experimental-features.js:214–217,332–349` and
`features/buzz/index.js:211–225,303`.

**Fix and prove:** retain navigation intent while rechecking the same account. Reveal only after
access is confirmed, and clear on denial, account change or feature closure. Test both focus/message
orders and ensure opening does not mark an incident reviewed.

## H. Media, archives and recovery

### MS-56 · P1 · Video deletion can change scope while confirmation is open — reproduced with intercepted delete

**B03-1, 6; V06-1; V07-02.** The UI captures the filename before confirmation but reads the enclosure
afterward. In Chromium the dialog opened in B, stayed open on Back to A and sent the delete request
for A. A local stub intercepted that request; no actual video deletion was exercised. After a normal
delete the player can still point at the removed file. Removing an enclosure mid-render may let the
job recreate output. See `features/core/render-status.js:88–120,305–322`,
`lib/services/terrariums.js:375–380` and `routes/timelapse.js:753`.

**Fix and prove:** name and bind the enclosure and artifact before asking. Refuse a changed scope;
settle active work before removal and clear player links after success. Test identical filenames,
Back during confirmation, one surviving clip and delayed worker completion.

### MS-57 · P2 · Render progress and player identity drift apart — probe

**B03-3–5, 7.** Editing controls can suppress a pending status read and hide Cancel. Cancel can look
complete before cleanup; a retry then conflicts. Old poster, HD and speed indicators can describe a
different clip. Invalid dates in a closed disclosure get only a toast. See
`features/core/render-status.js:168–181,333–370`, `features/core/timelapse-controls.js:172–179,276–289`,
`features/core/timelapse-player.js:93–146` and `routes/timelapse.js:493–556,852–876`.

**Fix and prove:** separate input and job revisions. Keep Cancelling until settled; bind metadata and
pressed speed to actual playback. Expand and focus invalid date fields. Test pending reads, failed
renders, cleanup failure, cancellation and replacement playback.

### MS-58 · P1 · A mixed-fleet ZIP can preview successfully but fail fresh restore — probe

**D01-01, V01-3.** An archive containing a baseline-free Room Reference passed preview but failed
fresh restore and survivor verification with `BASELINE_MISSING`. A matching existing reference can
also block otherwise additive animal-enclosure recovery. See `lib/restore-apply.js:765–766`,
`lib/restore-job/selective.js:157–163` and `lib/backup-retention-verify-worker.js:215`.

**Fix and prove:** use the same role-aware baseline requirement in preview, verification and apply.
Restore a mixed fixture on a clean installation. Preserve rejection of a missing animal baseline;
require explicit handling of reference-zone conflicts. Test matching and conflicting reference zones
separately; do not convert the reference into an animal enclosure.

### MS-59 · P1 · Prepared copies can outlive the selected scope or risk acknowledgement — probe

**D01-03/05.** Prepare and acknowledge East, then download West. The summary can say West while Copy
still sends East. Acknowledging an unknown filesystem relationship can remain accepted after it
changes. See `features/backup-restore/destinations.js:36,138,322,419` and
`features/backup-restore/selective-export.js:293–301`.

**Fix and prove:** name the frozen source on Copy, invalidate obsolete selections and re-confirm any
materially changed relationship. Test scope, category, encryption, source and risk changes independently.

### MS-60 · P2 · Destination recovery can show the previous receipt or strand a new attempt — probe

**D01-06–08, 11–12.** A prior verified receipt can overshadow a lost response. Two cleanup holds
sharing a source can block one another; an expired source can trap Refresh. Empty or unavailable
storage can show verified labels, 0% or replacement-directory capacity. See
`features/backup-restore/destinations.js:160–172,292,510–547`, `features/backup-restore/health-view.js:65,400,505`
and `lib/route-wiring/backup-diagnostics-routes.js:346`.

**Fix and prove:** keep receipts and actionable holds per attempt. Reconcile uncertain requests by
their original binding, release only definitively rejected preparations, and distinguish empty,
unavailable and unverified. Test lost acknowledgement, two holds, expiry and replaced destinations.

### MS-61 · P1 · Retention can remove the only backup covering a particular enclosure — design and probe

**D01-04/09.** A fleet-wide “keep latest 1” may leave a West-only point after selecting an older
East+West point for deletion. Returning from another window to look up pins can also reset rules and
pins. The preview may be following policy while failing to explain the coverage consequence. See
`lib/backup-retention-preview.js:254–278`, `features/backup-restore/retention-render.js:116` and
`features/backup-restore/retention-view.js:51–83`.

**Fix and prove:** show coverage that disappears before deletion; retain rules and pins but require
a fresh preview after revalidation. Prove with mixed scopes, a pinned point and focus changes. Use
synthetic previews only. Keep sensor-history deletion unavailable.

### MS-62 · P1 · Export and save disclosures omit what will be retained — source and probe

**D01-13, C01-6, D03-02/10.** Resident reference photos can travel with core even if uploads are
off. An unencrypted archived-resident export includes identity and period metadata in addition to the
story and media. Saved AI answers retain a question and source metadata too. A diagnostics feedback
note is included as entered apart from edge trimming. See `lib/backup-v2-categories.js:146–165`,
`features/data-protection.js:155–181`, `lib/resident-history-projection.js:8–10`,
`features/keeper-ai/review.js:447–448`, `lib/services/keeper-ai.js:463–476` and `lib/diagnostics-bundle.js:64–92`.

**Fix and prove:** use the [decision-specific copy](mirror-stone-copy.md#first-fix-what-a-keeper-could-misunderstand).
Compare the pre-action disclosure against actual archive entries, saved fields, readership, retention
and exclusions. These explanations should be more precise even where that adds words.

## I. Day logs, resident history and uploads

### MS-63 · P1 · Late refresh can acknowledge the wrong note editor — probe

**A04-03, 06; C02-07, 10.** Reopen the day editor for a second resident while the first save is
refreshing. The first completion can unlock the new save, misname its recipient and close the wrong
editor. An edit through View all notes can leave the originating Timeline card stale. A quarantined
row with no resident ID can also block choices for unaffected residents. See
`features/observations/caretaker-resident-target.js:146–158`, `features/resident-notes/controller.js:221–225`
and `features/resident-notes/values.js:39`.

**Fix and prove:** scope completion and cleanup to the original operation, resident and day. Refresh
only the same visible Timeline, retaining filters. Test overlapping saves, a revision, a quarantined
row and a stale reply. Display the actual enclosure and date inside the log, using species or another
unambiguous label for an unnamed resident. Test the success message with the page header obscured
(V02-7, V03-06). Distinguish feedback targeting from persisted identity (MS-35).

### MS-64 · P1 · Impossible dates can produce notes the Timeline omits — probe

**A04-04.** A February 30 deep link passes a shape check; the general note can be accepted while
Timeline excludes the date. See `features/core/tab-url-state.js:49–50`, `lib/services/caretaker-note.js:8`
and `lib/timeline-source-logs.js:36`.

**Fix and prove:** use one strict civil-date rule for navigation, writes and reads. Reject invalid
dates without writing or silently switching days. Test leap years, clearing the date field, valid
previous days and Back. Keep the last valid selection until the new date is valid.

### MS-65 · P1 · Measurement retry can switch the series being corrected — probe

**C02-06, 08, 09, 11.** Retry after a failed snout–vent length lookup can query Total Length instead.
After switching series a failed load can leave old values exposed to assistive technology. Unreadable
history can look empty. A preference conflict recommends reload without providing it. See
`features/weights/measurements/entry-controller.js:62,107,153,203` and `features/weights/measurements/history.js:34–71`.

**Fix and prove:** pin the date, requested series and record to retry. Clear stale visual and accessible
values together. Distinguish empty from skipped rows. Test both series on the same day, partial history
and a 409 followed by a successful reload that preserves the input.

### MS-66 · P2 · A rejected photo can silently skip later files — probe

**A04-05.** Select JPEG → PNG → JPEG. The middle rejection stops the batch, leaving the last file
unaccounted for. See `features/uploads/index.js:62,102–118` and `lib/upload-delete-manager.js:69`.

**Fix and prove:** state the supported type and size before selection. Account for every file, continue
eligible files and retry failed items only. Verify counts, capture times and no duplicate upload.
Keep a leave guard while the batch is active and name any unsent files (X04-08, V06-7).

## J. Reports, account flows and assistance

### MS-67 · P2 · A rejected report can leave Generate stuck — probe and source

**A06-1.** An overlapping generation rejection can create a terminal status the client does not
recognize. In separate server and browser probes, repeated status checks never settled. See
`lib/services/diagnostic.js:736–739`, `features/reports/view-model.js:148–156` and
`features/reports/recovery.js:221–247`.

**Fix and prove:** treat the refusal as “Another report is running. This one didn’t start.” Stop
polling the rejected attempt. Hold a weekly job, try a manual one and verify a bounded recovery path
with no automatic repeat POST and no loss of the saved snapshot.

### MS-68 · P2 · Weekly refresh can change the week being read — probe and source

**A06-2/3/6/7.** Completion of a different report can select the newest week instead of retaining
the reader's choice. Missing weeks lack an explanation. Run dates, date ranges, scope labels and
filenames are inconsistent. See `features/reports/weekly.js:138–176,213`, `lib/weekly-reports.js:66–108`,
`features/reports/render.js:59–61` and `features/reports/view-model.js:170–173`.

**Fix and prove:** keep the selected week if present. Mark newly available, missing and failed weeks
explicitly. Use installation dates and name weekly exports distinctly. Test refresh on an older week,
reference-zone history and a missed run. Do not promise a retry that is not scheduled.

### MS-69 · P1 · Weekly notes consent can display Off after being saved On — probe

**D03-01/07.** An older poll or a lost reply can show a weekly selection inconsistent with saved
state. Separately, Change question can erase the custom question and notes choice during preparation.
See `features/keeper-ai/weekly-panel.js:290,488` and `features/keeper-ai/review.js:161,509`.

**Fix and prove:** reject obsolete reads, show an unknown state until reconciled and never silently
retry a send. Retain the question and inclusion draft when returning to edit, but require new send
consent. Simulate reversed replies, network loss and a changed provider with synthetic responses.

### MS-70 · P2 · Diagnostics can switch the enclosure or report a failed refresh as successful — probe

**D03-03/04/08/09.** Troubleshoot a reference week, or open fleet item A with B in the header and
rerun. The result can target the header enclosure. A failed evidence lookup can stick for the session.
A conflict followed by a failed reload can still say “Queue refreshed.” See `features/reports/index.js:213`,
`features/troubleshooter/index.js:292,459,490`, `features/troubleshooter/render.js:213` and
`features/fleet-review/index.js:256,305`.

**Fix and prove:** carry and display the originating scope through reruns and links. Cache successful
facts only. Announce refresh only after success. Test a cross-scope launch, a 409 → 503 and recovery.

### MS-71 · P2 · Recovery and sign-in failures can show the wrong next step — probe

**A01-1/2/3/4/9/10.** A temporary status failure can show first-admin creation on a configured
installation. Invalid setup usernames can lead to a generic error and exhaust the setup attempt
allowance. A lost sign-in response lacks busy/retry guidance, and an offline reset can imply delivery.
See `lib/services/auth.js:137–159,287–313,440–443,756–768` and `routes/auth.js:35–64`.

**Fix and prove:** distinguish unavailable from unconfigured. Validate every local form field and
focus the first invalid one. Give a generic, non-enumerating error on connectivity loss and a clear
way to reopen an expired link. Check offline, timeout, double submit and valid setup after bad input.

### MS-72 · P2 · Account actions can get stuck after cancellation — probe and source

**D03-05/06, A01-5/6/8.** Cancelling during re-confirmation can leave both buttons disabled on
reopen. A real enclosure named with a `demo-` prefix can suppress account controls. Invitation and
passkey instructions need to follow actual installation capabilities and distinguish sign-out from
retained enrollment. See `features/settings/account-reenable.js:336–348`,
`features/settings/account-management.js:178`, `html/14-tab-settings-data-protection-support-manage.html:465`
and `lib/services/invitations.js:280,437`.

**Fix and prove:** initialize each dialog independently. Use authoritative Demo and capability states.
Check that the passkey card appears only in the appropriate Owner section when enabled. Coordinate
section membership with D and camera/monitor eligibility with O. Do not infer Demo from the spelling
of a real enclosure ID (`features/settings/passkeys.js:110–139`, V06-5).
Test cancel/reopen for restore, promotion and demotion, feature-off and feature-on wording and the
actual account-recovery outcome. This does not authorize enabling dormant invitation or passkey flows.

### MS-73 · P1 · Removal and Demo boundaries need consistent resource retirement — defensive review

**A03-05/06, B03-2.** Independent review flagged inconsistent cleanup of account notification delivery,
camera configuration on removal, and the separation of real generated media from Demo. Verify these
as lifecycle and privacy requirements before shipping. No live account, camera or private media was used.

**Fix and prove:** after removal and recovery, verify old accounts stop receiving alerts and the
removed enclosure no longer supplies a live feed. Ensure synthetic Demo journeys expose only Demo
media. Test lifecycle retry, paused monitoring and re-creation with synthetic data. Keep the detailed
review with the maintainers; no change to live access or subscriptions is part of this audit.

## K. Interaction and design-system gaps

### MS-74 · P2 · A disabled confirmation can leave keyboard focus behind the dialog — probe

**X01-01, A04-07.** A required acknowledgement starts with Confirm disabled. Trying to focus it can
leave focus in the underlying page. Closing nested dialogs can unlock scrolling prematurely. Forward
to a photo while in the day log can give both overlays keyboard ownership. See `public/components.js:293,404–422`,
`features/core/event-listeners.js:117` and `features/observations/caretaker-controls.js:70–94`.

**Fix and prove:** focus an enabled element or the dialog itself. Only the top layer handles Tab and
Escape. Restore focus and scroll locks by stack depth. Test the hardware acknowledgement, account
dialogs, day log, legacy profile and lightbox with keyboard only. Skip hidden legacy download links
in the focus loop. Verify every roster input has an associated, distinct label for residents 2–5
(`features/residents/roster.js:53–70`, V02-5).

### MS-75 · P2 · Toast errors can be clipped, silent or styled as information — probe

**X01-02, A05-04.** At 320px with enlarged text, a long Trends toast can extend off-screen. The
toast container lacks live semantics; the caller's `danger` differs from the expected `error`.
See `features/trends/authority-transport.js:272`, `public/app/core/ui-primitives.js:39–64` and
`css/08-overlays-toast-sighting.css:192–224`.

**Fix and prove:** constrain and wrap the notification; standardize warning/error roles, announce
once and respect reduced motion. Put the actionable recovery by the failed operation. Verify long
text and missing hub errors at narrow widths without duplicate announcements.

### MS-76 · P2 · Shared component gaps extend beyond the style examples — probe and source

**X01-03–06, A01-7, B01-06, C01-10, A06-4/8.** Auth controls measured 39–41px. Checkmarks, danger
pills and treebark text need contrast checks beyond MS-21. Other gaps include inherited tropical
glass, unresolved CSS aliases and icon names, contradictory Settings chip semantics, large roster
live regions, enabled motion and guide sections outside the main landmark. Some tracked report
examples depict retired screens. See `lib/services/auth.js:42–59`, `css/01-tokens-reset-base.css:15–16,269–279`,
`css/24-settings-support.css:267,375,481,500`, `features/settings/state.js:483,664` and
`public/style-guide.html:847–1153`.

**Fix and prove:** test runtime components in all themes for contrast, resolved aliases/icons, control
size, focus, one primary per active flow, contextual help and reduced motion. Replace full-form
announcements with local status. Add current Reports, fleet and probe examples and check screenshot
ownership and documentation links. Preserve historical evidence separately.

### MS-77 · P2 · Resident history and lifecycle actions can contradict the saved record — probe and source

**C01-5/7/9/11.** An arrival or departure recorded as “now” can be described as not recorded and
sorted last despite a timestamp. Export can reject legacy, unnamed or long-origin records without an
actionable reason. Add Resident can invite a blank name that the server rejects. Review same-species
defaults, full-roster Reactivate, departure limits and “Retired” versus “Archived”. See
`lib/resident-lifecycle.js:14,46–49`, `lib/resident-history-projection.js:26,67,97`,
`features/residents/model.js:114,188–193` and `features/residents/lifecycle-dialogs.js:308`.

**Fix and prove:** use recorded timestamps when exact dates are absent, preserving precision and
timezone. Explain ineligible actions before submission. Test explicit and inferred dates, legacy
records, empty names and roster capacity. Match Legacy profile eligibility to the user's role, check
highlight creation on supported local setups and retire the obsolete roster photo promise (V02-6/8).
Never silently truncate or invent historical fields.

## L. Interrupted writes and reconciliation

### MS-78 · P0 · Resume can overwrite a change made after a checkpoint — reproduced

**X03-02.** In a disposable ordinary overwrite restore, write configuration, then interrupt the next
file with a simulated disk-full error. The job listed the configuration as already written. Change
that file independently before Resume. The resume returned 200 and replaced the newer contents.
An untouched control also returned 200. This proves behavior if a checkpointed file changes; it does
not imply every app write is admitted during a restore lock. See `lib/restore-job/conflict-check.js:120–143`
and `lib/restore-job/apply-pipeline.js:148–153`.

**Fix and prove:** verify already-published bytes before resuming and refuse a changed checkpoint
without releasing recovery state. Cover ordinary and special record classes, missing files, permitted
appends and restart after partial publication. Never silently overwrite the new generation.

### MS-79 · P0 · A failed media copy can delete the existing original — reproduced in the storage service

**X03-03.** Seed a synthetic file and attempt a same-name copy. A normal collision preserved the
original. When the temporary source was absent, the copy failed and cleanup unlinked the original.
The helper treats an existing candidate path as proof the current operation owns it. See
`lib/services/uploads.js:87–101`. This was a file-service check, not an observed live upload incident.

**Fix and prove:** clean up only files created and still owned by this attempt. Test a missing source,
early copy failure, same capture timestamp and staging cleanup failure. Verify both the old bytes
and the expected new file count. Do not enable bulk retry first.

### MS-80 · P1 · An interrupted configuration save can leave no readable configuration — reproduced with fault injection

**X03-04.** Simulate a short write followed by disk exhaustion while updating a pre-existing
configuration. The write failed, and the next strict read could not parse the file. This input is
required for other Settings saves. See `lib/services/config.js:24–49` and `routes/config.js:10–26`.

**Fix and prove:** publish by durable atomic replacement. Preserve the prior bytes on failures before
publication and distinguish committed-but-unconfirmed outcomes. Test full disk, permissions and
restart with both named and averaged probe selections.

### MS-81 · P1 · A legacy path correction can alter untouched observation bytes — reproduced in the restore engine

**X03-05.** An unrelated path mapping and a synthetic JSONL fixture containing a malformed byte
returned zero corrections yet changed the buffer. UTF-8 re-encoding occurred even with no matching
path. This is a restore correction issue, distinct from the documented v1 export behavior. See
`lib/restore-apply.js:78–81,318–330`.

**Fix and prove:** pass through untouched raw lines, including separators and trailing bytes. Replace
only validated, intended fields. Test mixed CRLF, blank, malformed and valid rows plus no-op and
repeat runs. Do not rewrite historical records as part of the fix.

### MS-82 · P1 · Restore reconciliation can leave pre-restore forms in place — probe

**X03-10.** Lose an Apply response, then recover the applied status. The status branch can finish
without refreshing the surrounding workspace. A failed apply after discard can also leave subsequent
edits untracked. See `features/backup-restore/staged-restore.js:587–591,671–701`.

**Fix and prove:** run one completion path for a verified direct response and a recovered result.
Reacquire registry, form and draft state before editing again. Test lost replies, user cancellation,
failed material checks, completion-only recovery and a subsequent edit. No automatic repeat apply.

### MS-83 · P2 · Navigation describes cancellation that may not happen — source

**X02-06/09.** Leaving Reports says it will cancel the request, but a manual report can continue and
be reconciled later. Overview → another enclosure's Timeline or Trends can also create an intermediate
history entry. See `features/core/event-listeners.js:72–78`, `features/core/tab-url-controller.js:204–215`,
`features/reports/index.js:66–70` and `features/overview/index.js:125–137`.

**Fix and prove:** distinguish leaving a view from cancelling work. Say “The report may finish in
the background. Return to Reports to check.” Preserve the separate restored-history loading case.
Push one history entry per navigation; test Back, pending recovery and no request replay.

### MS-85 · P0 · Explicit overwrite can erase newer notes without naming the affected log — reproduced

**V01-1/6.** Download a selective v2 ZIP, append a second caretaker note to the same date, then
preview the ZIP. The interface reported `replace_conflict: 3` and warned generally about overwrite.
Neither the preview nor confirmation identified the affected day log or warned about newer entries.
Cancel preserved both notes. Confirming **Explicit overwrite** returned 200 and restored exactly the
older bytes; the newer entry was gone. This is a consequence of the selected replacement mode,
not a silent background restore. Unlike MS-78 the newer entry existed **before preview**.
See `features/data-protection.js:96–113`, `features/backup-restore/staged-restore.js:91–94,664–667`
and `lib/restore-apply.js:631–656`.

**Fix and prove:** distinguish identical, append-only additions and divergent records. Preserve
proven extra rows or refuse replacement until they can be reconciled. Show affected enclosures,
dates, categories and a list of replacements, with explicit loss and recovery consequences. Never
silently merge divergent histories. Test an extra note, measurement and sensor row, partial restores,
malformed bytes and Cancel; verify the stored files, not just the summary. B owns shared HTML and
the wording pass; R owns the conflict logic, preview model and apply decision.

### MS-86 · P2 · Known additive conflicts lead to an unusable review — reproduced

**V01-5/6.** The same preview left additive Apply enabled. The server returned 409 and retained the
newer note. The UI repeated two warnings that earlier files might already be restored. **Review
staged archive** remained available but did not re-enable Apply in this trial. See
`features/backup-restore/staged-restore.js:355–381`, `lib/restore-job/conflict-check.js:209–236`
and `lib/restore-job/apply-pipeline.js:57–70`.

**Fix and prove:** prevent a known-incompatible Apply, name the conflict and distinguish pre-write
refusal from uncertain partial recovery. Refresh the same staged preview when eligible; otherwise
give an explicit cancel/re-upload path. Exercise pre-write conflict, actual interruption and a change
after preview. Say “Nothing was written” only when the server confirms it.

### MS-87 · P1 · Branding and equipment drafts can cross an enclosure transition — probe and source

**B01-02/03, V06-1/4, V07-07/08.** A delayed branding response can repaint the next enclosure's
form and clear its sensor edits. The disable-sensors confirmation also awaits a choice before reading
the destination ID. A switch can retain earlier basking selections or render filters, and removal
does not follow every ordinary switch reset. See `features/settings/system.js:123–211`,
`features/settings/basking-probes.js:223–230`, `features/core/render-status.js:337–365` and
`features/terrarium-manager/index.js:422–475,741–757`.

**Fix and prove:** bind the original identity before opening the prompt; check it before submission
and on completion. Use one transition routine to settle editors, stop outgoing media, reset scoped
controls and reload current settings. Test switch-before-confirm, late replies, Demo entry, removal
and returning to an earlier enclosure. No stale PATCH or previous selection can affect the new scope.

### MS-88 · P2 · A pending resident day note can lose the instructions for recovery — source

**V06-3, X04-06.** After an uncertain save the text is intentionally read-only. Close and reopen the
log: a successful load can clear the explanation without clearing the pending operation. There is no
obvious way to abandon the submission and edit again. See
`features/observations/caretaker-resident-target.js:34–37,108–109,174` and
`features/resident-notes/controller.js:248–258`.

**Fix and prove:** keep “Gaia didn’t confirm this save. Retry sends the same note.” visible with
the retry action. Offer a confirmed discard of retry information, warning that the note may already
be saved. Reopen after a lost reply and verify Retry keeps its ID, Cancel preserves the draft and
only confirmed discard releases it.

## Coverage and evidence

### Journeys and checks

| Area | Evidence exercised | Issues to take forward |
| --- | --- | --- |
| A01 · Entry and recovery | Login captures; first-run, invites, recovery and Owner workflows | 20, 22, 26, 27, 71–73, 76 |
| A02 · Shell and Demo | Header, dates, history, enlarged text, switching and Arcadia | 04, 06, 22–24, 27–29, 39–42, 83, 87 |
| A03 · Overview and alerts | Cameras, freshness, incidents and push delivery | 11, 16, 17, 23, 27, 49, 54, 55 |
| A04 · Timeline and media | Delayed append, reopening, mixed batches and copy failure | 03, 26, 39, 63, 64, 66, 74, 79, 88 |
| A05 · Trends | Synthetic buckets, persisted empty ranges, units, outages and comparison | 09, 10, 13, 19, 50–53, 75 |
| A06 · Reports | Empty and populated reports, queue scope, history and recovery | 16, 18, 26, 27, 67, 68, 83 |
| B01 · Setup | Status, permissions, creation, unit preference and cancellation | 04, 06, 11, 19–25, 34, 40, 42, 80 |
| B02 · Sensors | Assignment, review, rescan, stale versions and identity collisions | 13, 26, 43–46, 49 |
| B03 · Timelapse | Output naming, preference scope, playback, generation and recovery | 08, 19, 26, 56, 57, 73 |
| B04 · Environment | Delayed reads, validation, schedule identity and simulated hardware | 01, 03–05, 07, 09, 15, 20–23, 33, 38, 47, 48 |
| B05 · Inventory | Cross-tab saves, unsupported shapes, hidden fields and extension data | 01, 05, 15, 19, 37, 38, 42 |
| C01 · Resident lifecycle | Roster, profiles, creation, archive, reactivation and succession | 03–05, 15, 24, 26, 34–36, 41, 62, 77, 84 |
| C02 · Resident records | Weight, length and notes; retry, identity, conflict and focus | 03, 20, 22, 31, 32, 35, 36, 39, 63–65, 74 |
| D01 · Backup | Concurrent exports, ZIP entries, receipts, destinations and retention | 02, 12, 14, 25, 58–62 |
| D02 · Restore | Staging, checkpoint mismatch, interrupted jobs and byte preservation | 02, 12, 26, 30, 58, 78, 81, 82, 85, 86 |
| D03 · Support and optional services | Accounts, diagnostics, mocked AI, troubleshooting and alerts | 16–19, 26, 62, 69, 70, 72, 73 |

### Coordinator verification ledger

- **Baseline.** Verified `merged: true`, base `master`, merge SHA, checkout HEAD and remote
  `master` matched. Reviewed the shipped shell, dynamically rendered controls and feature contracts.
- **Direct probes.** Disposable smoke-server workspaces, Chromium and local endpoints.
  Actual disk reads for the competing saves and schedule round trip; real ZIP download and contents
  for the competing exports. Response delays, malformed receipt and outage tests used controlled
  interposition. Unknown enclosure read and write returned 404 without changing the default baseline.
  Confirmation cancellation sent no deletes. The general day-log probe lost the delayed edit. The
  resident editor has separate busy and receipt handling. An authenticated Owner and Keeper edited
  one resident note from two isolated browser contexts: the latest edit became current, all three versions remained
  available and closing the dialog restored focus. This is documented last-write-wins history, not
  the silent overwrite in MS-01. The Keeper saw only Residents & Care and Bioactive Inventory.
- **Layout.** Checked Overview, Timeline, Trends, Reports, six Settings sections and the
  style guide at 1440×1000, 768×1024, 390×844, 667×320 and 320×640, plus doubled root text at
  320×640 and 390×844. All 77 cases fit at document level. That does not rule out clipping within a
  control. The non-demo Trends layout included a missing hub; populated charts were separately
  exercised. Measured four enclosure themes with touch emulation and mouse hover.
- **Existing checks.** `npm run check:design` passed. `npm run test:backup-restore` passed
  with the repository's 022 umask (473 tests, then 24 selected and 84 filtered). The first run with
  the inherited 002 mask was rejected by the private staging checks. `npm run test:visual` passed
  103 cases / 277 comparisons. Running the Arcadia and Evergreen browser configurations including
  their visual cases passed 4 and 28 tests respectively. `npm run test:evergreen-owner:browser`
  passed 7. The Settings visual configuration passed 16 tests / 48 comparisons. The two targeted
  capture failures are preserved as MS-27, rather than treated as successful captures.
- **Smoke diagnostics.** The first `npm run test:smoke -- --workers=3 --reporter=dot` had 451 passes,
  six failures and one conditional skip. Focused reruns separated environment-dependent report,
  notification, server-startup and managed-backup failures. The checkout's `public/` was group
  writable, and the managed-key path checks reject writable ancestors. Retested the unchanged merge
  from a private, mode-normalized Git archive with the checkout dependencies, disk-backed scratch,
  a minimal environment and umask 022. `npm run test:smoke -- --workers=4 --reporter=dot` then passed
  **457** tests with the one parent-only failure fixture skipped (`tests/smoke/smoke-startup-failure-fixture.spec.js:60`).
  This is diagnostic evidence, not a full CI receipt. No source permissions or assertions were changed.
- **Independent review.** Closed the audit with 26 of 27 assigned reports: 15 feature reviews, all
  four cross-app reviews and all seven blind challenges. D02 did not return a report. D01, X03 and
  the independent V01 restore challenge plus direct restore tests covered the missing area. No D02
  approval is claimed. Conflicting severity labels were resolved by observed outcome, separating
  lost drafts, wrong requests in a stub, and verified changes to stored files.
- **Challenge reconciliation.** V01 added MS-85/86 and confirmed 02, 58 and 81. V02 added 84 and
  extended 41, 65, 74 and 77. V03/04 independently confirmed draft, discard, stale-write and identity
  issues. V05 confirmed the date, toast, storage, alert and capture defects. V06/07 added 87/88 and
  corroborated 36, 38–42 and 56. Coordinator replays used the pinned archive for all four late
  additions tested directly (date, overwrite, additive refusal and intercepted media deletion).
- **Watch list, not counted as current failures.** V01-2 simulated a future category-classifier
  change. R should keep old archive fixtures readable under future changes without relaxing path or
  classification checks (`lib/backup-manifest-v2-validation.js:491–505`). A06-5 raised an unverified
  download timing concern; check actual saved files on WebKit before changing link lifetime.
- **Plan verification.** The dispatch board assigns every issue and each of the 78 TB decisions once.
  The working file matrix includes candidate source files, copy sources and focused tests. It excludes
  coordinator-only paths from parallel writing. Recheck the actual manifest against the current base
  before each wave; a plan cannot guarantee that future implementation diffs remain disjoint.

### Limits

No physical mobile browsers, live equipment, external notification delivery, real provider calls,
production records or deployment were used. Default-off features were exercised in isolated fixtures
or traced in source. An existing green test shows that its assertions passed, not that every state of
a feature is correct. Synthetic control labels are not proof of assistive-technology usability.
