---
project: "Gaia Logo Navigation"
description: "Reliable loading branding, a larger splash, and guarded header navigation to Overview."
status: complete
availability: "current"
availability_note: "Startup branding and guarded header-logo navigation to Overview remain implemented; no fresh live acceptance claim."
current: "Gaia 3.12.6 deployed healthy from b7b952d2; #908/#909 closed; exact local gates, image identity and protected mounts verified."
next: "Keeper refresh and read-only navigation checks; retain rollback backup and prevent lower-version rollout over 3.12.6."
updated: "2026-10-27"
---

# Gaia Logo Navigation

## Outcome and authorization

Deliver issues [#908](https://github.com/mv2sa/terrarium-tracker/issues/908) and
[#909](https://github.com/mv2sa/terrarium-tracker/issues/909), plus the owner's approved enlargement
of the startup splash mark to 160px. The owner authorized implementation, locally validated PRs,
independent review and approval, merge, and deployment with keeper test instructions. Local
`npm run ci:all` is the acceptance source of truth for this work; GitHub Actions is not required.
This authorization does not reopen repository rename, signing, hardware, or data-migration scope.

## Fixed acceptance decisions

- The Overview full mark remains 128px and appears while a foreground fleet load is genuinely pending.
- No artificial Overview loading delay or extra brand interstitial is authorized. Ready cards appear
  immediately; background polling and pagination do not replace existing cards with branding.
- The request-free startup compact mark grows from 108px to 160px, preserving the existing
  1.5-second successful splash handoff and immediate failure handling.
- The 48px header compact mark becomes an accessible native link to Overview without changing header
  height, enclosure identity, or the enclosure picker's independent interactive bounds.
- Header navigation shares existing tab guards, preserves date/enclosure and browser history,
  honors cancelled Settings discard, and does not reload or add history when already on Overview.
- Canonical logo geometry, auth policy, persisted care records, sensor runtime and mounts remain unchanged.

## Work graph and ownership

One integrated UI PR is independently useful. The designer owns frontend source, focused tests,
style-guide samples and feature/design contracts. A read-only exploration lane maps deployment,
immutable release policy and rollback. The orchestrator owns this tracker, candidate integration,
local acceptance, independent review, PR lifecycle, release/deployment and verified cleanup.
Release reservation may require a dependent metadata PR because immutable source identity is known
only after the UI PR merges; it is not a substitute for the user-visible outcome.

## Evidence path

Baseline the loading/navigation Vitest suites and brand/HTML drift before edits. Then use synthetic
browser fixtures with gated requests to distinguish fast data completed behind the startup splash
from an actual missing or undecoded Overview image. Assert decoded image dimensions and rendered
visibility, not only markup. Cover initial load, reload, tab return, failures, reduced motion,
320px/mobile/tablet/desktop and short landscape. Header journeys cover pointer/keyboard, focus,
native modified activation, history, same-tab no-op and dirty-Settings confirmation outcomes.
Review intentional screenshot changes. Run focused tests during iteration and exact-candidate
`npm run ci:all` before merge. Deployment must verify immutable image/source identity, health,
preserved app-only operational boundaries and delivered branding bytes.

## Progress, pivots and ledger

| Step | State | Evidence / next action |
| --- | --- | --- |
| Baseline | Complete | Base `2a1d03cd`; five focused Vitest files, 42 tests passed; generated brand and HTML drift checks passed. |
| Controlled toolset | Complete | Prepared Node 22.22.1, private Python/dependencies and browser inputs; readiness manifest published, preparation lock cleared. |
| Investigation and UI | Implemented | Parent verified 47 frontend and 24 brand/build tests plus build/bundle; Overview production loader unchanged. |
| Deployment route | Complete | Live 3.12.4, format 2, healthy, zero restarts; exact three-file internal recovery profile preflight passes. |
| Focused browser and visual acceptance | Complete | Parent independently passed 24 smoke tests and seven visuals; mobile hitbox and scroll reachability established. |
| Exact full gate and final review | Complete | All 39 commands passed on tree `6da36a6b`; independent UI/tool and final visual reviews approved. |
| UI merge | Complete | PR #912 merged at `b7b952d2`; merged tree equals the accepted tree. |
| Immutable release and deployment | Complete | PR #913 merged; 3.12.6 multi-arch images verified and app-only deployment healthy. |
| Issue closeout | Complete | #908 investigation and #909 navigation delivered, with deployment evidence posted to both issues. |

The primary checkout contains unrelated staged sensor-recovery changes, which are preserved and
excluded from this candidate. An initial temporary-filesystem checkout could not write its files;
Git removed the failed registration. A fresh disk-backed worktree succeeded without changing the
primary checkout. Controlled gate scratch is also disk-backed.

Both initial specialist sessions became idle without usable terminal results or frontend artifacts;
their background task identities could not be recovered. Read-only session inspection and two
worktree checks established that no UI writer remained. Fresh, scoped replacement lanes were
dispatched; no overlapping writer was started. This is an orchestration recovery, not completed UI.

The first controlled toolset preparation failed with `Errno 122` (disk quota) while installing
Python dependencies. Host free-space and bounded write probes did not show disk exhaustion.
The preparation's allowlisted child environment drops inherited `TMPDIR`; the incomplete toolset
was explicitly retired and retained. A retry uses the existing programmatic execution seam to
direct preparation subprocess temporary files to private disk-backed scratch, without modifying
repository policy or user configuration. Full-gate acceptance is still pending and is not waived.

The disk-backed preparation passed installation but then correctly refused group-writable npm
payload metadata. Inspection found the inherited host umask had produced group-writable files.
That incomplete toolset was explicitly retired; re-preparation now uses process-local umask `077`
with the same private temporary-file routing. No permission checker or security policy was weakened.
The third preparation succeeded and published the readiness manifest, with source-manifest digest
`bf0340ae721556453e8d7960c074e386176dffbbadae9292f44723049d766abe`; preparation locks are cleared.
Provisioning establishes prerequisites only, not candidate acceptance.

### Reconciled implementation and browser findings

The designer's implementation contains the native 48px header link outside the picker, shared tab
guards, state-aware native href, current-Overview no-op, focus handoff and the 160px scrollable splash.
The parent inspected the diff and independently reran the five Vitest files (47 passing tests),
three brand/HTML/CSS Jest contracts (24 passing tests), frontend build and bundle budgets.

The designer initially reported browser renderer crashes. With private disk-backed `TMPDIR`, the
parent independently passed the full-app pending Overview scenario: the full SVG responded 200,
decoded at natural width 1024 and rendered unobstructed at 128px across 1440/390/320 widths.
The fast-request scenario also passed: cards settled before splash handoff and no extra branding
screen was forced. Thus missing Overview branding on a fast load is consistent with the existing
successful handoff, not missing production markup. No artificial delay or unrelated loader rewrite
was added. The enlarged splash short-landscape/overflow scenario passed as well.

The header journey reached its native-new-tab assertion but timed out waiting for a popup from
Control-click in headless Chromium. Test correction uses a supported genuine native activation;
the requirement is retained, not removed. Browser/visual evidence and independent review are still
owed. The reviewer owns read-only production review while the designer owns only browser/visual
test and snapshot follow-up, avoiding concurrent production writers.

Read-only image review confirmed readable enlarged branding and responsive enclosure ellipsis.
The 280px-high screenshot showed only the top of overflowing content. Production intentionally
uses a scrollable splash rather than shrinking or hiding required copy; the follow-up browser test
must scroll to the bottom and prove copy/progress remain reachable. Screenshot pixels inside the
SVG do not equal its 160px box because approved artwork has internal whitespace; no geometry
change is authorized. Header focus/hitbox acceptance uses live computed bounds and focused captures,
not an unfocused component image. Architecture, file-size, complexity, docs-size, production JS,
CSS and HTML checks passed independently; integrated acceptance remains pending.

Independent review found a mobile pointer-target overlap: the later enclosure shell covers part of
the new link for long switchable names. The parent's initial corners-and-center hit-test passed,
but a denser fifteen-point render probe confirmed the right-middle edge hits shell padding at
320px and 390px. The initial narrow probe was insufficient and is not accepted as proof. This is
a must-fix introduced by making the decorative logo interactive; it remains blocked on scoped
stacking correction plus full-app edge-tap coverage before approval. Existing concurrent-confirm
behavior predates this change and is retained as a bounded non-blocking follow-up, not silently
expanded into this delivery.

The parent independently ran the new full-app touch regression before correction: the native
context/new-window/Settings-cancellation journey passed, while the long-name test failed at
320/390/700 widths on intercepted right-edge hits and real touch navigation. This establishes
that the new regression detects the fault rather than merely asserting a CSS value. A bounded
designer follow-up now owns stacking correction below the picker dropdown layer, generated CSS,
dense edge-hit coverage and final focused smoke/visual acceptance.

The correction raises the header link with existing `--z-raised`, below the picker dropdown layer,
without changing geometry or guard behavior. The final touch test checks fifteen points, real
right-edge taps, long names and switchable/no-switch states at 320/390/700/1280px, plus picker
overlap/option interaction. The parent independently passed all 24 focused Overview/first-paint
smoke tests on the corrected tree. Short splash overflow is scrolled to its bottom to establish
copy/progress reachability rather than assuming overflow metadata is enough.

All seven focused visual tests also passed without further baseline updates. Six intentional
baselines reflect the enlarged identity example and a new example of the unchanged 128px Overview
loader. The visual fixture fulfills the exact committed SVG and decodes it under the guide-only
auth bypass; production asset authorization was not changed. One combined parent command timed
out after smoke success while visuals were still running; its own orphaned visual-server process
was identified by checkout and PID and terminated, then the visual command passed separately.
No unrelated server was stopped. Final gate receipts and review disposition will be recorded
with the PR and release evidence; these focused checks alone do not authorize merging.

Final independent production review approved the corrected frozen candidate, conditional on
exact full-gate success. The final visual review found no material issue in fixed mobile/picker
captures or the intentional identity/evidence baselines.

### Full-gate attempt and correction

The first exact full-gate attempt on tree `d8a75b279fb4e90cb3e8cd55dc9271fbf8021d66`
failed: the rename inventory did not yet classify this tracker's two current-repository issue
URLs, and the unchanged backup sensor-authority composition test exceeded its 30-second limit.
Its phase evidence completed all export/preview/apply assertions successfully at about 44.7s,
but completion beyond the timeout is not a pass. No timeout or coverage threshold was weakened.

The current URL references were explicitly classified as retained external issue links in the
existing precise rename manifest; repository rename remains held. Both affected Jest suites
then passed independently (56 tests), and the live rename inventory passed. The full gate must
be rerun on the corrected tree; the focused rerun does not waive the composition timeout failure.

The corrected-tree gate invocation lost its shell result and left no full-gate owner or acceptance
receipt. The parent checked authoritative gate metadata and restarted using a retained external
log rather than claiming acceptance. Commit `aa108cc7` preserves the reviewed candidate (tree
`3216c096e9cd57da5c4324776f7e0f2a61c359bf`); its identical-tree commit does not alter the
candidate content.

The retained run failed 17 unchanged storage/test suites (100 assertions), including SQLite disk
I/O errors, write errors and timeouts. A focused four-suite reproduction failed private-copy and
recovery-CLI tests with the same SQLite I/O error, while backup composition and authority-store
suites passed. A bounded standalone disk-backed SQLite DELETE/WAL probe passed, so broad host
free-space or SQLite installation alone does not explain the failure. A read-only oracle lane is
investigating the precise validation path and safe recovery; no backend changes or gate waivers
have been made. Merge, release reservation and deployment remain pending.

Oracle analysis identified literal `/tmp/opencode` test allocations that ignore the gate's private
`TMPDIR`. The parent independently traced one CLI fixture with payload-suppressed `strace`:
`pwrite64` to its synthetic database journal returned `EDQUOT`. The relevant per-user temporary
filesystem quota has zero remaining bytes even though host-wide free-space reporting shows room.
The schema wrapper's message is not evidence of invalid schema SQL. A private user/mount namespace
probe was denied, and this session's own retained images are too small to restore useful headroom.
Other owners' allocations were inspected by size only, not removed.

The bounded must-fix is test isolation: temporary database, comparison and smoke-server fixtures
must honor `os.tmpdir()` so the existing gate-provided private scratch is authoritative. No database
schema, storage path policy, durability setting, assertion, timeout, coverage threshold or live
configuration is changed. A fixer lane owns those fixture allocation edits; the orchestrator owns
their verification and independent review. Earlier composition timeouts remain unaccepted until
the exact full gate passes under healthy fixture storage.

The direct allocation substitutions were independently reviewed as sound. Review identified one
remaining isolation gap in two comparison helpers: checkout-local `TMPDIR` is deliberately rejected
by their outside-checkout rule, then their legacy fallback chooses shared `/tmp`. Those two helpers
now receive a bounded follow-up to prefer a safe external disk-backed temporary parent without
relaxing ancestry checks. The parent passed five smoke-supervisor/collision checks and the unchanged
qualification-worker suite (17 tests) after the allocation correction. No claim is made from
combined checks interrupted before their final summaries; a retained focused acceptance run is
the evidence source for the remaining suites.

The retained combined fixture run passed 184 tests but failed the rehearsal's 30-second occupied-
report scenario and two newly added comparison checks observed during their in-progress correction.
The corrected comparison suites subsequently passed independently (26 tests) with checkout-local
scratch. The rehearsal timeout reproduced alone, establishing a separate operational-tool defect:
the CLI does a full retained rehearsal before attempting exclusive publication into an already
occupied report destination, then attempts a second failure report there.

Oracle review approved the final private-scratch correction and recommended a bounded read-only
report-target admission check before the CLI reporting block and before optional programmatic
rehearsal work. The fixer owns this one tool and its focused regression: reject every existing
entry, accept absence only on `ENOENT`, preserve the final exclusive no-follow writer, and prove
no workspace/source/report mutation on early refusal. Real round-trip and timeout limits remain
unchanged. This is a necessary fail-closed acceptance fix, not broad storage refactoring.

The parent independently passed the corrected comparison suites with checkout-local `TMPDIR`
(26 tests), five smoke-server isolation tests and the fail-fast rehearsal suite (six tests, including
the real round trip, early occupied/dangling/error refusal and an atomic publication race).
The tool retains the final exclusive no-follow write; the admission check adds no placeholder or
source mutation. Independent review of that bounded tool correction runs before landing.
The upstream advanced to `20749d55` during verification; integrate that base before the final gate
rather than accepting evidence for a stale merge candidate. Prior failed/dropped gate attempts
remain historical evidence, never successful acceptance.

The bounded report admission correction and final fixture isolation received independent approval.
The integrated candidate `fd1a25b3` (tree `77aeb00d341ae8ebbbf93d749bee16311671847a`)
eliminated the quota-driven failure cluster, but its full gate failed one five-second read-only
store test; 12,574 tests passed. That test passed separately with the prepared runtime. An unchanged
full-gate retry failed four timing limits in three storage suites (12,571 passed): snapshot cleanup,
backup composition, and two migration CLI scenarios. No successful full-gate receipt exists.
An oracle lane now investigates gate-shape timing and contention before another costly run;
deadlines, coverage, worker policy and gate inventory remain unchanged.

The three affected suites passed together in focused serial execution (45 tests), which does not
establish headroom under the gate's deliberate four-worker policy. Oracle recommends no further
code changes: use a non-overlapping host validation window, then a bounded four-worker covered
diagnostic with these suites and an independent export workload. Retain individual timing and
I/O evidence before one unchanged exact-gate retry. A competing session's full gate was observed
with substantial I/O wait; it is not stopped or reprioritized by this project.

The non-overlapping covered diagnostic still exceeded composition's deadline. A payload-free sync
trace measured 12,718 sync samples and 149 aggregate seconds, with individual calls exceeding
400ms. Its separate fixture-permission failure was caused by the diagnostic's private process
umask masking intentionally unsafe modes, not a production failure; that harness mismatch was
removed before comparison.

A fresh private shared-memory allocation with separate quota headroom passed native SQLite load,
write and a 64MiB allocation preflight. The same isolated prepared four-worker covered workload
then passed all 62 tests on tree `11684cfc0a415fcf74c196bb49d40264fc88d39c`: composition
completed in 947ms, and the read-only successful-open test in 1,212ms. This measured comparison
supports changing only the coordinator's scratch location for the next exact gate. No sync call,
durability mode, assertion, worker count, timeout, coverage policy or command inventory was changed.
Shared-memory test evidence is not a power-loss persistence claim. The immutable release build and
production mounts remain disk-backed and unchanged.

The first shared-memory full gate resolved every storage timeout but failed one unchanged trace
measurement; that six-test trace suite passed separately. The unchanged gate retry then passed all
724 Node suites, frontend/Python/structural checks and browser journeys, plus Arcadia and Evergreen
visual commands. Standard visuals still failed eleven backup/setup captures. The exact receipt is
therefore not successful and merging remains held.

Those adjacent screenshots reproduce in a focused run: narrow setup captures differ by one pixel
of height, and privacy/backup screenshots show small rendered-pixel differences. A designer lane
owns only those visual tests and baselines to compare the base/current rendering before accepting
any update. No screenshot threshold, design behavior or acceptance requirement is removed. The
added style-guide identity/loading examples may shift long-page section origins; this is an
investigation hypothesis, not justification for blind snapshot replacement.

Designer comparison against untouched upstream `49509348` established identical component sizes,
text and child-relative layout: added style-guide examples shift later fractional document origins,
which changes screenshot crop rounding and text rasterization. The two adjacent visual specs now
align only the capture origin to an integer pixel and restore original inline styles afterwards.
Dimensions, content, masks and screenshot thresholds are unchanged. Thirty-six adjacent baselines
were reviewed as old/new pairs under this stable capture convention. The parent independently
passed all eleven affected tests without snapshot updates; the designer also passed all sixty
standard visuals. Those checks cover the pre-integration page only.

Upstream PR #911 independently landed equivalent quota/report fixes with stronger fixture assertions,
DLA transaction setup, and instrumented-child scratch binding. Reconciliation prefers its shared
operational code and tests, retains this project's safe external comparison scratch fallback and
unique programmatic report admission coverage, and preserves both projects' UI/style-guide contracts.
The combined page and exact candidate must still be reviewed and fully validated.

Reconciliation with `49509348` is complete: shared fixture files match upstream; one upstream
report preflight helper remains with only the unique programmatic admission call and regression
added. The parent independently passed all fifty focused merge-resolution tests, rebuilt the
sixteen HTML partials, and verified bundle limits. Both projects' design and style-guide contracts
remain present. Independent review approved this resolved scope, conditional on final acceptance.

The designer reviewed the merged page without changing further baselines. The parent independently
passed all sixty standard visual tests; document heights remain within existing bounds. The
stabilization section appears after the captured targets, and the retained Gaia header/evidence
captures are pixel-identical. Final exact local acceptance is the remaining merge prerequisite.

### UI delivery acceptance and merge

Exact `npm run ci:all` passed all 39 commands on committed head `239a7da7`, accepted tree
`6da36a6ba82ed756b9c8eb654cb607df3dd6943e`, comparison base `49509348`, run
`2c671e7e-760b-4525-b68b-3bef223abd35`, in 1,122.8 seconds. Authoritative receipt reuse was
verified before push. The resumed successful run follows the earlier interrupted attempt; that
interruption produced no acceptance receipt and was never counted as success.

PR #912 records independent scoped approvals and the satisfied gate condition. The owner cannot
self-approve on GitHub, so its review comment records actual specialist approval rather than
impersonating another reviewer. The PR merged at
`b7b952d2356d35c03db980c0b36f5265fa9e4d02`; its tree equals the accepted tree. The merged UI
branch was deleted locally and remotely. The clean worktree is reused for bounded release metadata.

Release candidate `3.12.6` avoids the concurrent stabilization session's `3.12.5` release train.
Reservation dry-run and explicit apply confirmed neither namespace has an occupied 3.12.6 tag,
and bind the immutable image source to `b7b952d2`. No publication or deployment is claimed yet.

### 3.12.6 app-only delivery complete

Reservation PR #913 merged at `f4d8300e2c31c8e14ae0877df4dd9aaac88cec56`. Its exact
metadata tree `d1a98744b8c81ca49d8ca711fa77259a2a89ac15` passed all 39 local commands,
run `9e3c8cba-8a0a-4b88-992b-cd26305eb049`, with authoritative receipt reuse verified before
push. Independent security review approved the binding and explicit app-only operational path.
The immutable application payload remains `b7b952d2356d35c03db980c0b36f5265fa9e4d02`,
not the later reservation or evidence-documentation commit.

The non-publishing amd64/arm64 OCI rehearsal passed source/version/format metadata verification.
Publication then verified both old/Gaia registry namespaces at the same immutable index digest:

- Index: `sha256:c0b4a188c2fd7a2d05f1c4917ea3018686cc04d783e9fde555a9b651cacc8090`
- amd64: `sha256:f77113fe875cc397b50558599e8bc7609092b43af2480ccbcf0cc2e06623ffa3`
- arm64: `sha256:ffd33832361d138139195ff388bf60bda34d6c5cfb08e04c981ae649622fdf97`

The final rollback script review added a start boundary so pre-start failures cannot restart an
old container over another rollout, retained original and rollback errors, verified rollback
postconditions, cleaned only owned failed secret temporary files, and separated evidence-write
failure from an already healthy deployment. No rollback was necessary during the successful run.

The app-only rollout changed only `TERRARIUM_IMAGE_REF` and its required Compose environment
mirror, after an immutable pull and full-render comparison. A private mode-0600 environment backup
is retained outside the repository. All unrelated environment bytes, ten mount identities, restart
policy, sensor recovery/archive flags, non-root `10001:10001` identity and MTU 1280 were preserved.
The container reports version 3.12.6, exact revision `b7b952d2`, data format 2, healthy state and
zero restarts. Eight deployed shell, navigation and brand files were verified byte-identical to
the immutable source; the delivered shell contains the 160px splash, named Gaia link and cumulative
stabilization control.

This cumulative image also includes reviewed upstream timelapse stabilization and intervening
Blue Whale changes since live 3.12.4. Their local integration/browser gates are included in the
accepted candidate; no live care-record creation, restore apply, sensor activation or migration
was used as a deployment test. Authenticated dashboard access remains protected: unauthenticated
root requests still redirect to login. The browser-panel client was unavailable, so no claim of
an authenticated keeper-session visual check is made. Synthetic browser acceptance and deployed
byte/health verification establish the automated evidence boundary.

The two issues are closed with deployment notes. Coordination was posted on the stabilization PR:
the separately retained 3.12.5 train must not overwrite the newer live 3.12.6. That branch and its
unmerged metadata are not deleted or edited by this project.

#### Keeper verification instructions

1. Refresh the dashboard. The startup splash shows the larger mark; pending Overview data shows
   the 128px logo/spinner, while fast loads reveal ready cards without an extra branding delay.
2. From Timeline, Trends and Settings, click/tap Gaia to open Overview. Use Tab and Enter to verify
   visible keyboard focus. The chosen enclosure/date remain available for scoped navigation.
3. With an unsaved Settings edit, activate Gaia and cancel discard: the edit, page and URL remain.
   Do not save this temporary test edit. Confirmed discard should return to Overview.
4. On mobile with a long enclosure name, tap the logo's right edge and separately open the picker;
   both must work. Clicking Gaia while already on Overview must not force a reload/history entry.
5. In very short landscape, splash copy remains reachable by scrolling. Existing timelapse controls
   and backup preview remain accessible; do not apply a restore or enable recovery for this check.

Rollback remains the previously verified 3.12.4 immutable image
`sha256:acce00b4040be9f1e8e02cabc5170308d32781652d4ebbc33840dd8bfaa1d1ba` through the
same explicit app-only profile, retaining all mounts and the dormant recovery root.

### Deployment preflight and release boundary

Read-only operational checks established live version `3.12.4`, revision
`d697101b3fcf448fc258816ec7f07d4dfeebef38`, format 2, healthy state, zero restarts,
non-root `10001:10001` and ten mounts. Its immutable index digest is
`sha256:acce00b4040be9f1e8e02cabc5170308d32781652d4ebbc33840dd8bfaa1d1ba` and is the
rollback target for this delivery. The approved ordered profile is `docker-compose.yml`,
`docker-compose.internal.yml`, `docker-compose.sensor-recovery.yml`; its live preflight passes.
Never use the auto-loaded local override or the generic deploy shortcut.

After the UI PR merges, reserve the next available patch version (initial candidate `3.12.5`)
against its exact merge revision in the append-only release ledger, with a separately reviewed
metadata PR. Recheck version availability before applying. Run the existing non-publishing
multi-architecture rehearsal, publish and verify both image namespaces, and pin the verified index
digest. Retain a private rollback environment backup and change only `TERRARIUM_IMAGE_REF`.
Run the same profile preflight and app-only `--no-build --no-deps --pull never` start after pulling.
Verify version/revision/format, health/user/restarts, unchanged mounts/MTU and delivered branding
bytes. These are planned operations, not completed deployment evidence.

### Assumptions and bounded follow-ups

The initial report did not distinguish three logo placements. The owner clarified that #908 is
the Overview loading logo, not the header or startup splash. The splash enlargement is separately
approved polish, not evidence of the Overview defect. Existing code already requests the Overview
full mark. Browser evidence established that the startup splash can conceal a fast completed load;
the missing-mark hypothesis was not a missing-markup defect. No artificial delay was added.

Fresh dependency installation reported inherited audit findings. Dependency upgrades are not part of
this UI scope; no automatic audit fix or dependency-policy change is authorized by this project.
