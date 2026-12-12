---
project: "Experimental Features"
description: "Default-off, install-wide visibility for unproven features."
status: active
availability: "current"
availability_note: "Independent Keeper AI, Backup & Restore, and hardware_cards switches plus default timelapse buffering are source-merged on master."
current: "Default-off hardware_cards switch landed in PR #36 (0efc16c); timelapse buffer graduation (#1135) also merged."
next: "Physical mobile-device timing acceptance for #1135 and Shelly bench qualification for hardware_cards pending; no live-flag change claimed."
updated: "2026-12-11"
---

# Project Experimental Features

## Post-3.22.0 reconciliation (2026-12-11)

The default-off experimental `hardware_cards` switch landed on master in PR #36 (`0efc16c`,
included in 3.22.0 at `ddc5e79`).

## Source-only UI follow-up (#1127 and #1128, 2026-11-24)

PR #1119 (`8e6b6237`) already merged the independent switches and initial archived-resident action
alignment. For this follow-up, independent source review and focused verification are complete, and
the Owner approved both synthetic screenshot previews. Archived cards show the reason and dates
before the equal-sized actions; the visible and accessible switch label is exactly **Backup & Restore**.

The Lead's split checks passed 27/27 browser cases and 41 Vitest cases. Browser evidence includes
visible focus, Tab order, Enter activation and focus return for all four archived-card actions at
desktop and narrow viewports, including 200% text. After the label amendment, 34 Vitest cases and
both targeted browser cases passed. Exact integrated CI and merge remain pending. This is source
delivery only: no deployment is planned, and all existing operational holds remain in force.

**#1088 disposition:** The existing merged implementation is sufficient for source closure, not
live-installation acceptance. In `public/app/features/experimental-features.js`, `renderSurfaces`
passes the independent `keeper_ai` decision to `paintSurface` for Keeper AI setup and Reports review.
Off hides new entry points while preserving already-started work; `ready` in
`public/app/features/residents/keeper-care.js` requires the same flag for new care actions.
`expectSurfaces` in `tests/smoke/experimental-features.spec.js` checks both Off and Keeper Off /
Backup On: setup and review are hidden, no Keeper AI requests are made, and deterministic Reports
remain visible. The Off case in `tests/frontend/keeper-ai-care-profiles.vitest.js` also verifies no
provider status read. No new gate was implemented and no remote issue state was changed.

## Independent switches follow-up (2026-11-19)

Replace the former master switch with separately saved Keeper AI and Backup & Restore (Blue Whale)
switches. The Owner chose to keep both visible on upgrade from legacy On; legacy Off and new installs
stay off. The [feature contract](../features/experimental-features.md) owns the keyed API and safe
transition behavior. This is a browser visibility change, not new API authorization, provider
enablement, job admission or authority for offline Blue Whale tooling.

The parent owns the contract and candidate. Separate backend, browser UI and fixture lanes own
non-overlapping source. The isolated base `24ebcb64` passed all 70 cases in the six focused backend,
authorization, auth-data exclusion and C20 source-descendant suites before implementation.

| Step | Evidence / next action |
| --- | --- |
| EXF-06 Independent decisions | Exercise legacy and fresh state, both mixed states, one-feature updates, request suppression, roles and exact-job recovery. |
| EXF-07 Visual checkpoint | Independently review actual desktop, narrow and enlarged-text captures; obtain Owner screenshot confirmation before `ci:all` or merge. |
| EXF-08 Source delivery | Qualify one exact integrated candidate and obtain independent exact-head review before delivery. No deploy, live flag change, provider call, C12 or C20 operation is admitted. |

The parent passes 75 focused backend cases and measures 100% in both changed modules. A synthetic
mixed state written by the new service is refused without modification by the pinned prior service.
The initial browser slice passes 78 focused frontend cases, build, bundle, design and five native
Chromium scenarios. Independent visual review approves the split controls and recovery capture;
actual desktop and phone screenshots are sent for Owner confirmation. Goldens remain unchanged.

Initial structural preflight still refuses two unused exports and the backup-key submit-function
size. Independent source review requires focused corrections for stale foreground admission, staged
restore on Back/Forward, managed-key lookup during exact-job recovery, settled destination-source
preparation, and Keeper key draft preservation. These are not accepted by green happy-path tests.
Affected paths need independent delta review and replay before a full gate. No receipt or merge is
claimed.

The first parent browser replay passes the five split-toggle cases and two Arcadia cases. Eight
dependent cases refuse: six fixture opt-in/identity mismatches and two managed exports with
`BACKUP_EXPORT_FAILED`. A pinned-source control reproduces `BACKUP_ENCRYPTION_UNAVAILABLE` with the
borrowed dependency tree; all 65 relevant tests pass with a matching lockfile install that includes
the required ZIP codec. This corrects the test input, not the exporter. The enclosing tool deadline
interrupts Evergreen; the parent verifies and drains its orphaned synthetic server without touching
other operations or deleting the failed evidence.

The integrated repair passes 76 backend and 288 frontend cases, build, bundle, design, complexity,
dead-code and test hygiene. Real foreground checks fence unverified actions, queued saves retain
their request, and Keeper key consent retains fields if visibility changed. Restore readback uses
the actual encrypted-status DTO and exact job/hash; the managed-key workflow stays hidden until
needed for fresh confirmation. Independent delta review and the new native replay are still owed.

With lockfile-matched dependencies the next native replay passes all six split journeys, both real
managed-backup journeys, two Arcadia, 15 Evergreen and 13 Evergreen visual cases. The three Owner
preview images are byte-identical to their fresh captures. Five remaining smoke failures trace to
test auth DTO shape or a route matcher missing its enclosure query; correct the fixtures, not the
authority proof. The style-guide-only comparison delta reproduces against a passing pinned control;
six inspected PNGs are synchronized without changing capture thresholds, and all seven focused
comparisons pass in normal mode. This is not a full visual or release receipt.

The final frontend correction separates verified foreground scope from flag readiness. Cached
pre-suspension replies cannot reopen actions, and a raw uploaded recovery job can load key choices
on explicit selection without any new encryption marker. Separate just-in-time recovery dispatch
checks do not cancel already authorized server work. The shared heavy-run lease is held by another
verified worktree; toolset preparation was not started. Owner screenshot confirmation and full
candidate evidence remain outstanding.

Independent review approves the recovery delta after exact staged-to-protected pointer handoff,
resumable cold status/preview and verified routing of a protected fallback away from ordinary
Cancel. If protected pointer storage is refused, the old pointer survives; the verified job scope
still leads to the protected rollback confirmation. The scoped candidate passes 217 frontend
cases, lint, hygiene, complexity, dead-code, build and bundle. The prior normal visual run passes
91 cases and all 237 comparisons with no update mode. The full frontend and affected Chromium
replay for the final delta remain in progress; no full-CI receipt is claimed.

The final integrated source passes all **4,097 frontend tests**, all six split journeys, all eight
previously affected smoke scenarios, 15 Evergreen browser cases and 13 Evergreen visual cases
(all 12 comparisons). The 76 focused backend cases and unchanged authorization/C20 proofs pass.
All three independently reviewed Owner preview PNGs match the final Chromium captures byte for
byte. The isolated candidate remains uncommitted at `24ebcb64`, still the observed remote master
base. Source delivery is paused for Owner screenshot confirmation and the occupied shared validation
lease; the strict toolset and canonical hooks remain to be prepared when admission clears. No full
CI, commit, push, merge, production setting change or deployment has been performed for this slice.

During screenshot review, the Owner approves removing the dedicated check buttons from both rows.
An unconfirmed save now calls for one short inline message, “Couldn’t confirm the change. Reload to
check.” Reload reads rather than resends; unaffected work, verified-scope checks and unrelated
settings retain their prior behavior. The revised actual screenshots still require confirmation
before full CI or merge.

The simpler feedback passes 51 focused frontend cases, build, HTML drift, design, hygiene and
the targeted Chromium save-and-reload journey. Independent review approves the actual revised
screenshot, and the Owner confirms it before directing a pause before full CI and merge. All six
toggle browser cases in the already-launched replay pass; its failure-state PNG matches the
approved image byte for byte. The targeted Style Guide run passes five cases and reports five
snapshot mismatches. Captures are retained and no baselines were updated after the pause. No full
gate, commit, push, merge or deployment was started. Read-only preflight sees remote master at
`af3c6739`, ahead of the candidate's `24ebcb64` base. On resume, reconcile that base and review
the visual differences before preparing the final gate.

### Combined delivery with archived-resident actions (#1110)

The Owner supersedes the earlier source holds for one combined candidate, full CI, reviewed merge
and app-only deployment. The two approved, uncommitted source trees are retained. The receiving
worktree verifies their unchanged `24ebcb64` inputs, imports non-overlapping source on `af3c6739`
and regenerates shared HTML, CSS and project index. Neither the prior focused suites nor the
separate visual approvals constitute acceptance of the combined tree. Resolve affected snapshot
comparisons without changing thresholds, review the exact result, and run the complete local gate
once on the freeze. This does not admit live flag activation, provider qualification, migration,
hardware, key/data actions, C12 or C20. Deployment remains bound to its fresh reviewed image-only
plan, with verified rollback inputs and separate Owner acceptance of the deployed app.

The combined diagnostics pass 86 backend, 110 frontend and 21 Chromium cases, including archived
actions at 390, 768 and 1280 px and at 200% phone text. The experimental failure-state
capture still matches the approved screenshot byte for byte. Five existing Style Guide mismatches
reproduce the toggle-only captures exactly. A separate desktop case timed out during concurrent
toolset provisioning and passes its isolated replay in 22.5 seconds at the same deadline. The
controlled toolset and canonical hooks are provisioned; focused results do not authorize delivery.

Independent rendered review approves the five affected snapshots. Only those reviewed images are
replaced, with each source capture checked byte for byte; the reviewed mobile care baseline is
unchanged. The combined freeze requires a normal-mode focused replay, then the exact full gate. No
test case, comparison threshold, browser deadline or acceptance condition is weakened.

The first full run on `d22deeb4` failed in disk-dependent Node and Reports validation. After
Owner-approved verified archival of two unused retired toolsets, the unchanged tree passes all
23,686 executed Jest cases and all six Reports liveness cases, then fails two Keeper smoke cases
that assumed Backup & Restore remained visible while its own switch was Off. The bounded test
correction asserts retained Support & Diagnostics, hidden Backup & Restore, and no protected
requests; an unknown scope also keeps Keeper setup hidden. Both targeted cases pass. Product code
and reviewed captures are unchanged by this correction; exact full acceptance is still required.

A later unchanged full run passed Reports liveness but all three native closeout scenarios
refused at source preparation, before any child started. The delivery lane remained frozen until
PR #1118 fixed the shared test fixture:
disposed historical filesystem readers now delegate to the underlying reader instead of returning
historical bytes during source capture. With the Owner's approval, the combined change rebases onto
verified `origin/master` `ec0d5579`. All approved application, test and visual changes retain their
prior bytes; the tracker index regenerates from the new base. The pipeline fix's receipt does not
qualify this feature candidate, and the app-only rollout still requires its reviewed target plan.

The rebased gate passed native closeout, Reports, and browser behavior but reproduced one mobile
EX03 screenshot mismatch. The Settings example above the capture changed its fractional document
position; the captured section's HTML, computed styles, and relative geometry matched the base.
Replaying the measured base position with the existing test-only capture helper passed the unchanged
comparison. Retain the golden and threshold, and verify the adjusted capture in the complete gate.

The next run reached the final 390px toggle assertions, then exhausted the smoke test's 60-second
budget during browser cleanup. The toggle journey still exercises all four states and saved PUTs in
one session. A separate interrupted-restore journey starts with both controls and saved flags off;
it retains the original exact-job request and recovery assertions at every viewport. Both tests keep
the original deadline and require the complete gate; no product behavior or baseline changes.

## Objective and authority

[Issue #1089](https://github.com/mv2sa/terrarium-tracker/issues/1089) owns this work. The Owner
selected **Settings → Setup & Hardware**, a default-off global switch and gating **all** Backup &
Restore because the feature remains unproven. Keeper AI Settings and the Reports review entry point
are also experimental. The switch itself remains discoverable while off. Smart power plugs,
notifications and other new capabilities should initially adopt the same facility when implemented;
this issue does not implement those capabilities.

On 2026-11-15 the Owner authorized one **combined** full CI and source commit after receiving #1090
and C12 handoffs; no separate lane gate is wanted. The implementation and source worktrees remain
uncommitted and must be preserved through integration. Existing live provider, flag-activation,
hardware, private-data, C08-a rollout and other operational holds remain unchanged; deployment/restart
requires its separate target-bound, just-in-time authorization.

## Contracts and ownership

- The [feature contract](../features/experimental-features.md) owns product behavior and the narrow
  persistence/API boundary. Parent owns integration, documentation and verification.
- Backend lane owns the protected store/service, thin route, authorization classification,
  composition mount and focused backend tests.
- Designer owns browser composition, visibility/transition lifecycle, markup/style-guide/badges,
  generated assets, focused frontend/browser tests and private visual previews.
- Independent reviewers are read-only and do not implement their own findings. Parent verifies
  actual artifacts and reruns acceptance before accepting lane summaries.
- Proposed Keeper redesign capabilities remain paused. This issue supplies only the visibility
  switch for existing entry points, not report enrichment, care assistance, chat or a mascot.

## Observable outcome and evidence path

A fresh or upgraded install without saved flag state hides experimental settings/actions without
issuing their normal feature requests. An Owner can explicitly enable the flag under Setup &
Hardware; eligible Backup/Keeper entry points appear with Experimental labels, without enabling or
executing either feature. Disabling preserves records, configuration and recoverable operations.

Focused store/route/auth tests establish default-off persistence, strict input, authorization and
protected backup exclusion. Frontend lifecycle tests establish off/unknown/on, stale responses,
alternate entry points, auth/demo composition and safe disabling. A native synthetic browser journey
establishes actual off/on/persistence and unaffected deterministic Reports/archive access; desktop,
phone and enlarged-text previews receive independent visual review before Owner presentation.

Borrowed dependencies are permitted only for focused diagnostics; they cannot establish a full-gate
receipt. Full exact-candidate acceptance remains a later, separately authorized requirement.

## Milestone ledger

| Step | State | Evidence / next action |
| --- | --- | --- |
| EXF-00 Scope and baseline | Complete | Issue read back; clean isolated base `334e6d13`; five existing backend suites / 70 tests pass. Primary-checkout unrelated edits are not carried. |
| EXF-01 Global persistence/API | Focused verified; independently approved | Parent rerun passes five suites / 62 tests, endpoint-only 100% S/B/F/L coverage and architecture. Oracle approves actual auth/demo mounting and protected storage. |
| EXF-02 UI and transition lifecycle | Complete for pre-CI scope | Gate/recovery lifecycle approved; CSS split and settled 200%-text measurements verified without changing budgets. |
| EXF-03 Integrated focused acceptance | Complete for pre-CI scope | 62 backend, 3,927 frontend, 28 focused smoke, 15 Evergreen and 21 HTML/CSS drift cases pass; scoped lint and structural checks pass. |
| EXF-04 Independent approval | Approved | Independent backend/code/lifecycle and final rendered-layout reviews approve; physical-device and screen-reader acceptance remain separate. |
| EXF-05 Owner checkpoint | Combined delivery authorized | Owner directs one integrated full CI and source commit after the handoffs; C08-a rollout, live restart and all unrelated operational holds remain separate. |

## Limitations and holds

UI hiding is not server access control. Existing Backup/Keeper API authorization, consent, model
validation, safety, quotas, archive formats and recovery contracts remain binding. The future Keeper
server consumer must implement its own reviewed dispatch/publication checks against the shared trusted
decision; that future integration is not delivered by a visibility-only issue.

No live data, credentials, private records or provider are needed for this work. Native Chromium
viewport evidence does not establish physical Android Firefox, screen-reader or real-provider
acceptance. Preserve all unrelated working trees, source checkpoints and operational holds.

## Focused evidence and review recovery

- Parent independently verifies backend artifacts against the writer's four SHA-256 values before
  acceptance. The five-suite command covers new service/routes, central authorization, route inventory
  and server-wiring contracts; the separate two-file coverage command collects both new modules.
- `tests/auth-data-protection.test.js` passes. The documented `npm run test:backup-restore` initially
  refuses staging with `BACKUP_EXPORT_STAGING_UNSAFE` under inherited scratch/umask. A fresh private
  scratch parent with command-scoped `umask 022` passes 466 cases plus 24 selected server cases;
  the script reports 84 filtered/skipped cases. No production safety guard is changed.
- The first independent security-review lane terminates with an account-level provider refusal and
  supplies no review. Native status confirms the error; a separate read-only Oracle review takes the
  stable backend scope. No model configuration, retry policy or account setting is changed.
- Independent Oracle backend review returns **APPROVE**, with no material findings or required
  follow-ups. Its own five-suite replay passes 62 tests. Parent then confirms all four backend hashes
  remain unchanged and independently replays the same passing acceptance command. UI and composed
  native-browser behavior remain outside that backend-only approval.
- The first UI handoff passes parent-run 25-case gate/seam/fetch-scope Vitest selection and
  build/bundle (775,148 JS bytes, 196,881 CSS bytes). Size and complexity checks pass; dead-code
  fails on seven newly exported but unused gate symbols. Parent also rejects production-only
  test accommodations that open missing gate state; fixtures must explicitly opt in instead.
  Independent full frontend lifecycle/code review and rendered preview review are in progress.
- Integrated independent review returns **CHANGES REQUESTED** with seven material findings:
  missing-state enablement; dropped gate ports in selective export/restore; missing ordinary restore
  off-reload recovery; unusable recovery-only controls and discarded Keeper drafts; stale demo/auth
  transitions; optional-setting fetch blocking shell readiness and binding before lifecycle ownership;
  and suppressed stable reference-image viewing. Parent rerun confirms the existing four-suite
  feature selection still passes 112 cases, demonstrating that green legacy tests do not cover these
  transitions. All seven findings, the dead-code failure and missing preview states are assigned to
  the same retained designer session, with explicit behavioral regressions required.
- Independent observer approves the actual desktop/phone On layouts and visible enlarged-text
  Backup/Keeper badges. It does **not** approve nonexistent evidence: files labelled toggle-off
  contain Reports, and the 200%-text capture does not show the new control. Correct off-state and
  enlarged-text Setup & Hardware captures and renewed visual review remain owed before presentation.
- The designer's first correction adds explicit gate ports, protected **and** staged restore recovery,
  independent current-work authority, official auth subscription/demo invalidation and nonblocking
  shell initialization. Shared admission/pointer helpers move to the browser core. Parent catches one
  leftover Keeper setup missing-state unhide after the same requirement was missed twice and removes
  that five-line test-only accommodation directly. Parent then independently passes 427 affected
  frontend tests, build/bundle (778,371 JS bytes; 197,207 CSS bytes) and all four native experimental
  browser cases. The native rerun captures genuine toggle-off, enlarged-text and same-job recovery
  states. Independent code and visual re-review remain required; this is not full-CI acceptance.
- Correction re-review verifies the missing-state, port, ordinary completion, Keeper in-flight,
  reference-viewer and nonblocking-shell fixes, but returns **CHANGES REQUESTED** for production
  action context binding, repeated recovery-controller replacement/encrypted recovery confirmation,
  terminal-job new-upload admission, CSS-hidden active destination/export controls, bfcache return
  and the test-wide loader opt-in. Parent's focused replay passes 129 existing cases but does not
  discharge those reproduced failures. Observer also identifies a duplicated recovery warning.
- Parent takes over the bounded composition fixes: context-bound actions and preserved lifecycle on
  persisted pagehide in `public/app.js`, plus one reusable recovery notice and accurate Keeper copy.
  A separate mechanical fixer lane owns backup recovery/admission, exact new-control-only hiding and
  native regression/fixture corrections. It must preserve the designer's visual structure. Neither
  backend source nor held CI/commit/deployment authority changes.
- Parent reconciles the mechanical recovery lane against its six hashes and independently passes
  the exact ten-file integration selection: **243 tests**, including generated-HTML/native callback,
  bfcache, encrypted recovery/refusal and terminal-job regressions. Build/bundle and dead-code,
  architecture, complexity, size, HTML drift, docs-size and project-doc checks pass. Final measured
  assets are 779,008 JS bytes / 198,340 CSS bytes, within unchanged ceilings. The full frontend
  coverage command and focused experimental/Keeper/selective-backup browser corpus run serially
  as diagnostics; no complete CI coordinator or commit is launched. Independent final code approval
  and refreshed visual review remain owed before Owner presentation.
- The broader frontend diagnostic fails: **63 failed / 3,863 passed** across ten failing files,
  plus one rejected synthetic promise left unconsumed by an Off fixture. Its downstream browser
  and drift commands do not run. Legacy positive fixtures still omit the new explicit opt-in, and
  exact heading assertions still expect text without Experimental badges; these are being adapted
  without weakening focus, privacy, dirty, call-count, glyph or accessibility assertions.
- Final code re-review independently verifies all six preceding integration corrections but finds
  cold pointer recovery constructing its controller before the actual controls lifecycle exists.
  Parent defers gate-driven construction until binding, synchronizes once at bind and registers the
  independent leave guard regardless of flag state. A new generated-HTML/native bootstrap test
  holds a bound same-job status request, aborts the shell owner and verifies that request aborts.
  Parent's five-file native/recovery/control selection passes **36 tests**, with no unhandled errors.
- Existing Evergreen positive fixtures now opt in through the actual isolated API; the static
  Keeper accordion fixture declares its own visible experimental surface. Parent executes three
  protected-export/restore/recovery journeys successfully, but the partial selection exits 1 on
  incomplete reporter inventory. That is not accepted complete command evidence. The complete
  Evergreen browser command is queued with the experimental/Keeper/selective-backup smoke corpus,
  retaining all reporter and comparison policy. Visual baseline updates/full CI remain held.
- Parent's browser diagnostic exposes six selective-backup failures (zero rendered choices): the
  recovery-promotion rewrite omitted the selective controller's normal bind call. Parent restores
  that one owning-signal bind without altering recovery admission. Three affected frontend suites
  pass 69 tests and all six real selective export/restore/completion browser journeys pass. Independent
  delta review **APPROVES** the restored binding; parent matches its index hash and passes all 27
  selective frontend cases. The cold-lifecycle review separately **APPROVES** its native regression.
  Previous backend and other frontend approvals remain valid. The final source candidate is undergoing
  frontend coverage, browser and structural diagnostics; no full CI or commit is authorized.
- Final parent frontend coverage passes **215 files / 3,927 tests** with no failures/unhandled
  errors: 94.60% statements, 88.23% branches, 96.75% functions and 97.68% lines, under unchanged
  declared frontend policy. The complete focused smoke set passes **28 cases**; Evergreen passes
  **15 cases**. Its reporter initially cannot write under the caller-created mode-0775 scratch
  parent, reporting an all-zero generic inventory failure. Parent verifies the owned nonsymlink
  directory, makes only that diagnostic output parent private and reruns the full domain command:
  exit 0, all 15 cases pass. Reporter/security policy is unchanged.
- Dead-code, architecture, complexity, size, design, documentation and scoped JS/CSS/Markdown lint
  pass. The narrower CSS drift suite still correctly fails its independent 800-line partial guard:
  `24-settings-support.css` grew to 905 lines. Separately, parent PNG metrology finds the nominal
  390px/200%-text On/Off captures are 444px wide, so the immediate-font-change assertion is not
  sufficient visual evidence. Designer owns a bounded stylesheet split and settled-layout diagnosis;
  no logic, budget or assertion weakening is authorized. Renewed visual approval remains owed.
- The stylesheet correction moves the experimental block into ordered partial 28, leaving partial 24
  at **796 lines** and partial 28 at **116**. The settled-width probe identifies the existing hosting
  Setup Validation grid/copy rather than the new control as the 200%-text overflow source; narrow
  hosting-panel/grid wrapping keeps the whole page at **390px**. Parent independently passes the
  21 HTML/CSS drift tests, scoped stylelint, build/bundle and all four experimental browser cases.
  Final assets are **779,163 JS bytes / 198,641 CSS bytes**, within unchanged ceilings.
- Independent observer approves the final settled 390px On/Off, normal and recovery screenshots.
  Parent confirms both enlarged-text PNGs are exactly 390px wide, with one recovery warning and
  visible Finish/Refresh. Previous code approvals remain valid; parent confirms approved JS/backend
  hashes are unchanged. This is complete pre-CI evidence, not a release receipt or deployment claim.
- New source files are normalized from editor-created group-write modes to **0644**, without changing
  content or Git configuration. Required coverage maps, bundle hashes and screenshots are retained
  privately; generated build, Vitest cache and HTML coverage output are reclaimed. Synthetic test
  scratch remains conservatively retained because all possible same-user consumers cannot be
  inspected; uncertain fixture data is not force-deleted. Dirty source worktree/branch are preserved.
- The earlier generic/incomplete-inventory diagnosis is superseded by the verified unsafe scratch
  parent refusal. After correcting only the owned directory mode, the unchanged full Evergreen
  browser command exits 0. No reporter, comparison, coverage or gate policy is bypassed.

## Combined delivery checkpoint

The approved compact-marker preview is complete and does not authorize or block this new combined
source-delivery phase. The receiver integrates #1089, #1090 and BW-C12-a on a clean candidate at the
latest `origin/master`, preserving all three uncommitted donor checkouts. PR #1091 and the current
C08-a/Daily Timelapse/test-artifact source delivery are independently verified before C12 admission;
C12 stays metadata-only and does not launch a benchmark or reopen its target/safety holds.

Run the repository's exact `npm run ci:all` once on the final frozen combined candidate using the
qualified private toolset. Obtain independent exact-candidate review, then commit/deliver only if all
required gates pass. Earlier focused tests/receipts from donor candidates do not prove this combined
tree. The deployed source, app image and production environment remain distinct. Although the Owner
authorizes combined CI/commit delivery, the C08-a target refusal and other operational holds remain;
do not restart or apply an image without fresh target-specific review and just-in-time approval.

## Owner preview amendment

The Owner reviews the approved synthetic preview and requests a smaller, more discreet Experimental
tag. The label remains required and readable; it should not resemble a full-height control. This
authorizes a bounded marker-only CSS refinement and refreshed preview, not any logic, policy, full-CI,
commit, publication or deployment change. Prior logic/tests remain valid and will not be repeated
unnecessarily; affected stylesheet/drift/browser checks and independent visual approval remain owed.

The compact refinement reduces markers from 36px minimum height / 4×8px padding / 700 weight to
20px / 2×6px / 600, using native muted text and quiet card-border/background tokens. Interactive
buttons and switches are unchanged. Parent corrects the distinction between host preview tokens
and Gaia source tokens, independently passes build/bundle, 21 drift cases, stylelint and all four
experimental browser journeys, and retains new actual Backup/Keeper and Reports captures. The
observer **APPROVES** the smaller, legible markers across those views and enlarged text. Previous
logic/backend/coverage evidence remains valid; no broad gate was repeated for this CSS-only change.
Final CSS is 198,501 bytes; JS remains 779,163 bytes, within unchanged ceilings.

The Owner approves the refreshed compact-marker preview and confirms the requested pause before
full CI or commit. No further implementation or delivery action is taken. The reviewed source,
documentation and private evidence remain available in the retained isolated checkout; this approval
does not authorize live flag activation, source publication, deployment or any unrelated held operation.

## Follow-up diagnostics outside issue scope

The diagnostic reporter currently masks a refused report write as generic inventory failure even
when every anomaly count is zero. Consider a bounded static refusal reason in a separate issue;
the fail-closed directory checks should remain. Native tools also delivered duplicate stale child
completion notices and one retained-session location mismatch; parent reconciled revisions once and
completed the affected read-only scan directly. No host, plugin, model or client customization is made.

## Combined delivery handoff (2026-11-15)

This integrated candidate is based on current `origin/master` `02fee1bc`, which includes PR #1098.
That base contains the verified C08-a/Daily Timelapse/test-artifact source delivery: PR #1091 merge
`7699060a` and tree `e2c92824` have an exact 43/43 gate plus independent review recorded in the
Blue Whale and Timelapse trackers; PRs #1092/#1093/#1096/#1097/#1098 record the related release and
documentation closeouts. C08-a's live rollout remains separately blocked and is not authorized here.

The receiver preserves the #1089, #1090 and C12 donor worktrees unchanged. It integrates only their
reviewed uncommitted deltas, reconciles project documentation with current master and regenerates
generated HTML/CSS/index from sources. C12 remains a metadata-only `PREPARATION_ONLY` profile, not a
benchmark, target decision, C12 completion or permission for C13/C14.

Owner authorization now supersedes the older source-parent pause: run exactly one qualified
`npm run ci:all` on the frozen combined candidate, obtain independent exact-candidate review, then
commit/deliver only if green. Donor focused receipts are diagnostics, not the combined gate receipt.
No live flag activation, native C12 run or target operation is included. Source/app deployment and
live restart remain separately governed by the existing C08-a hold and fresh target-bound/JIT approval.

The integrated candidate's commit identity must use the command-scoped identity recorded in the
global agent instructions; do not change Git configuration. Source parents have stopped writing and
no donor branch or dirty worktree may be cleaned until safe delivery is independently verified.

## Combined candidate integration (2026-11-15)

The Owner's later authorization supersedes the earlier preview pause for **one** integrated source
candidate and full gate. The receiving branch starts at `origin/master` `02fee1bc`, which includes
PR #1098's documentation closeout on top of the verified C08-a/Daily Timelapse/test-artifact source
delivery. #1089, #1090 and the C12-a preparation deltas are reconciled without rewriting or cleaning
their donor worktrees. Generated HTML, CSS and project index are rebuilt from current source/tracker
state, not copied from stale candidate snapshots.

The C12 addition is only the reviewed metadata-preparation profile. Its handoff test evidence and
100% module counters remain focused diagnostics, not the combined receipt. No native benchmark,
target selection, C13/C14, private/live data, destination/key/scheduling/retention action or C08-a
rollout is introduced. One qualified `npm run ci:all` on the frozen integrated tree, followed by
independent exact-candidate review, decides source acceptance; commit/delivery happens only if it
passes. Any live deployment/restart remains a separate JIT gate under the recorded C08-a refusal and
other operational holds.

The independent integration review found that `tests/frontend/experimental-production-seams.vitest.js`
still loaded only CSS partial 24 after the recovery-only selectors moved to partial 28. The old focused
run reproduced the missing-hide failure. The fixture now loads generated `public/index.css`, tolerates
Lightning CSS's equivalent quoted/unquoted attribute-selector serialization, and directly asserts the
recovery action is hidden. The affected six-test Vitest file passes after the correction; this focused
result is not the combined full-gate receipt.

## Latest-master documentation reconciliation (2026-11-15)

While shared heavy-run admission blocked the full gate, PRs #1099 and #1100 advanced master from
`02fee1bc` to `33869e91`. They change only the Timelapse and Blue Whale trackers and generated project
index. Their accepted rollout history is preserved verbatim; current Blue Whale metadata retains the
combined C12-a preparation checkpoint as well as the verified 3.16.25 deployment. The preparation
contract now reflects that separately completed rollout rather than treating its earlier refusal as
a current blocker.

These upstream records supersede this tracker's earlier C08-a rollout-hold statements, not its
history. They do not deploy Experimental Features or the picker, authorize another rollout/restart,
or permit a C12 benchmark/target selection. C08-b, live data/keys/destinations/adoption, scheduling,
destructive retention and C20 holds remain. All application/test/generated frontend bytes are
unchanged from reviewed tree `079e485a`; only this documentation reconciliation precedes the single
integrated full gate. The original three donor worktrees remain untouched.

## First integrated gate: structural refusal and bounded repairs (2026-11-15)

Exact run `a05b425f-4ab9-4e44-b6d8-3ad40742d71a` tests tree `5c7c6f6f` against base `33869e91`.
It fails the structural barrier before heavy test execution: EV-04 reports the two new issue links as
unclassified external repository-name occurrences, and test hygiene reports three fixed sleeps plus
five conditional-assertion hazards. The failed run and its clean cleanup state remain retained; there
is no passing full-gate receipt. The two issue links use the real, unchanged external repository URL
and receive exact-count `retained_internal` entries consistent with the existing issue-link inventory.
The bounded test-only repair replaces timing guesses with observable completion and makes scenario
assertions unconditional. No gate, deadline, assertion, visual behavior or operational hold is weakened.
After focused checks and independent repair review, the changed candidate needs fresh exact full-gate
acceptance; the earlier failed run cannot certify it.

## Full-cascade sticky-header integration defect (2026-11-15)

The focused hygiene repair passes all five strict source checks and 17 frontend cases, but both the
specialist and parent two-file smoke runs report 25 passes and one sticky-scroll failure. At 320×692
and normal text, the header remains computed `position: sticky` with no picker reflow while root
scrolling by 320px moves the header to −320px and the menu top to about −249px. The menu retains its
8px trigger anchor but becomes unreachable; this is not accepted as a timing-only failure.

The combined stylesheet adds root horizontal clipping above an already horizontally clipped body.
That combination can create a separate body scroll-container ancestor and defeat viewport sticky
positioning. The bounded integration correction must establish the causal overflow/scroll ownership,
retain horizontal containment and modal scroll locking, and preserve every sticky/reachability,
enlarged-text and constrained-header assertion. Its focused checks and independent review remain
required before staging and fresh exact full-gate acceptance. No operational authority is expanded.

A private full-stylesheet causal probe reproduces root/body overflow `hidden/auto`, root scroll 320
and body scroll 0 with the header at −320px. Changing only body horizontal overflow to `clip` yields
body overflow `clip/visible` at the same scroll offsets, header top 0, menu top about 71px, the exact
8px trigger gap and no horizontal overflow. The probe passes its single case; this counterfactual is
not yet acceptance of the pending production declaration and modal-lock regression coverage.

Independent rendered comparison approves the probe's before/after screenshots: the corrected header
and menu remain visible and reachable, with readable wrapped options and no material new overlap.
That visual check is limited to the captured viewport/scroll state, not physical-device, screen-reader
or broader responsive acceptance; production and full-gate checks remain separate.

## Owner-authorized lightbox lifecycle correction (2026-11-15)

The new modal regression reveals a separate browser-history reset. A seven-case private diagnostic,
independently rerun by the parent, observes the same 320px-to-zero reset under upstream, pre-fix
combined and corrected CSS, with matching instrumented/passive controls and unchanged lightbox code.
Unlock restores 320px and focus retains it; native automatic history restoration resets it by the
next animation frame. A private manual-restoration counterfactual prevents that reset, but is not a
shipped fix or product acceptance.

The Owner explicitly selects **Include the lightbox fix**, extending this combined candidate only to
a narrow history/scroll-restoration correction. Close-button, native Back/Forward, focus return and
nested-lock behavior require focused browser/unit evidence and independent review. Global manual
scroll restoration, delayed restoration guesses, weaker assertions and unrelated lightbox redesign
are excluded. The meaningful failing test remains until the correction passes; all prior failure
evidence is preserved. No new deployment/restart, private-media or C12 operational authority follows.

## Integrated repairs: focused acceptance and review (2026-11-15)

The lightbox now records its history entry before body fixing or modal focus, keeping the previous
entry's scroll position. Failed preparation/opening cannot create the new entry. Small shared focus
helpers preserve close-button and native Back/Forward behavior with `preventScroll`, without new
history entries on Forward, delayed restoration or a global manual-restoration setting. Existing
evidence-epoch/media cleanup and nested parent-modal locks remain binding.

Parent independently passes strict hygiene for all seven affected test files, **54/54 Vitest cases**
across seven frontend files, runtime ESLint, touched-CSS stylelint, build/bundle and the complete
two-file affected smoke selection: **28/28 cases**, no skips. The browser cases include a visible
synthetic content-image opener; close, native Back and close-after-Forward return to scroll 320 and
the opener, while Forward restores the same payload without growing history. Native restoration
remains `auto`. The original sticky/anchor/enlarged-text assertions remain intact. Final measured
main JS is **779,936 / 782,336 bytes**, CSS **198,863 / 210,944 bytes**; budgets are unchanged.

Independent cumulative repair review **approves with no material findings**, including the exact-count
repository-link inventory, deterministic waits, complete-cascade CSS correction and authorized
lightbox lifecycle. This is focused acceptance and pre-gate review, not a full-gate receipt or final
exact-head delivery attestation. The failed structural run and subsequent red browser diagnostics
remain retained; fresh exact full-gate success is still required on the repaired frozen candidate.

## Full-gate Node integration refusal (2026-11-15)

Run `484c7f97-2fac-4167-be0a-4ffb7bf340dd` tests frozen tree `20372cf4` against `33869e91` and fails
26 Node cases across seven suites, with clean terminal cleanup. It passes 22,540 Node cases, all
3,935 frontend cases, 1,087 Python cases and six report-liveness cases; no final full-gate receipt or
late browser/visual acceptance is claimed. The candidate and donor worktrees remain preserved.

Four failing suites share the missing exact C20 authorization-source descendant, not four separate
writer defects. The Owner separately authorizes that narrowly bounded proof update, recorded in the
Blue Whale tracker. The other failures are two stale smoke-inventory counts and a Python-only
dependency-preflight unit case that observes ambient heavy-run admission rather than injecting the
existing resource-observer seam. Their fixes must retain exact smoke membership, visual exclusion
and real admission refusal. No production resource guard or test deadline is weakened.

Parent verifies the source-proof and fixture repairs together: 309/309 cases across 13 suites pass
with four Jest workers and seed 42. All 15 pure audits pass, historical C07/C09 records remain
unchanged, both smoke inventories explicitly include Experimental Features, and the isolated
Python-only fixture also proves that active admission still refuses. Independent review approves
the exact static qualification and separate test repairs with no material findings. No application
UI bytes changed in this phase; earlier frontend/browser evidence is retained as focused evidence,
not used to bypass the next complete exact-candidate gate.

## Closeout proof integration budget (2026-11-15)

Run `fdd3d2c0-bb7a-4f27-b998-8f994afcfd81` on tree `c33272c3` resolves the earlier 26 failures but
fails one unchanged documentation-closeout acceptance case at the file's 30-second harness limit;
22,596 Node cases pass. The failure and clean cleanup remain retained, without full-gate acceptance.
The focused shared-anchor group passes, the complete unchanged 16-case file passes in 138 seconds,
and a separate Babel-instrumented four-worker/seed-42 diagnostic measures its two cases at 8.2 and
13.0 seconds. These isolated results do not prove the full-run contention cause or replace acceptance.

Independent review confirms the composite test exercises evidence identity/expiry/refreshed source
proof, not a 30-second product latency requirement. Following the Owner's explicit preference for
bounded integration-test headroom, only that case receives the named 60-second scheduling budget.
The file-wide 30-second default, every assertion and fresh capture, injected expiry checks, production
one-hour evidence lifetime and independent 10s/5s owned-child teardown limits remain unchanged.
No checker caching, reduced source verification, skipped tests or operational permission is added.
Focused validation and fresh exact full-gate success remain required on this final test-only change.

## Independent visual-stage reconciliation (2026-11-15)

Before another expensive complete run, the separate visual-stage diagnostic exposes unsynchronized
snapshot/fixture behavior. Standard visuals report 72 passes and 13 failures: three Backup destination
comparisons, four Keeper-header geometry checks and six isolated login/recovery server startups.
Evergreen reports nine passes and four restore comparisons; Settings reports 14 startup failures.
Arcadia's two tests pass but its command result is not accepted. These diagnostic results are neither
full-gate acceptance nor evidence that a failing comparison should be rebased automatically.

Private expected/actual captures preserve the old goldens. A heading-badge counterfactual identifies
a real Keeper layout regression: collapsed cards no longer match their peers, and the 320px expanded
toggle exceeds its intended geometry. The peer/header and 44px checks remain fixed acceptance
criteria. Independent visual classification of Backup/restore differences and separate startup/
diagnostic-environment investigation precede any source or golden update. No threshold is relaxed.

Independent image review confirms the restore comparisons retain their content and add the intended
Experimental marker, but share a roughly 2px title-row shift that must be corrected before refreshing
those baselines. It also confirms Keeper heading/control crowding at narrow width. Backup's 390px
capture appears to be a 1px crop shift with no material change; tablet/320 text rendering remains
visually uncertain and requires recapture/investigation, not blanket golden acceptance. Parent checks
all 33 review PNG hashes against the retained 11-case manifest; none is silently substituted.

The startup cause is subsequently identified without exposing messages, raw stacks or environment
values: a private allowlisted probe reports `BACKUP_EXPORT_STAGING_UNSAFE` and public source-frame
locations. The owned generated `.local-ci-tmp` ancestor is mode 0775, so the existing staging guard
correctly refuses it despite private leaf directories. Making only that ignored, session-owned
scratch ancestor 0700 resolves the reproduction. No application guard or source is changed.
Parent then passes all six login/recovery cases, 14 Settings cases and two Arcadia cases; Settings
and Arcadia comparison inventories are complete. Remaining UI differences require their own fixes.

The public startup diagnostic intentionally reports this unclassified code as `UNKNOWN`. A separate
follow-up may add that exact safe enum to its diagnostic classification; the successful scratch
correction does not justify weakening the staging-root protection or expanding error disclosure.

## Marker geometry and approved baseline synchronization (2026-11-15)

A CSS-only correction keeps the full 11.52px marker text while sharing the retained heading line box:
compact heading spacing and natural text-top alignment restore 68px peer cards and 44px heading
toggles without clipping or fixed heights. Action labels/markers wrap intact when needed, retaining
at least 44px targets. Parent passes 16 focused Vitest cases, strict changed-test hygiene, stylelint
and build/bundle; JS remains 779,936 bytes and CSS is 199,428 bytes, within unchanged budgets.

Independent rendered review approves all six Keeper states and four protected-restore states. The
unwanted heading shift is gone, required markers remain legible, and restore warnings/actions remain
intact. A separate review of all 36 unfiltered 2× Backup text crops clears the earlier uncertainty:
tablet/390/320 text is complete and legible, with raster/crop-phase rather than content degradation.
Parent verifies all 78 supplied PNG hashes and confirms that no repository golden changed beforehand.

Only those 13 existing goldens are authorized for native regeneration: six Keeper, four protected
restore and three Backup widths. The desktop Backup and unrelated goldens remain unchanged. Baseline
generation, subsequent normal-mode comparisons and the final exact full gate are distinct steps;
reviewed captures or snapshot-update mode never constitute full-gate acceptance.

Actual code review approves the scoped CSS/contract/test delta with no material findings: original
peer/heading/focus/overflow checks remain, new font/caret/full-label assertions strengthen coverage,
and runtime/gate/HTML behavior is unchanged. Native regeneration then updates exactly the 13 approved
existing PNGs. Parent verifies each new hash equals its independently reviewed capture byte-for-byte,
each old hash matches base, and all 303 other tracked PNGs remain unchanged. The refresh lane passes
13 standard and four protected-restore cases with snapshot updates explicitly disabled; parent-wide
canonical visual verification and fresh full-gate acceptance still follow.

## Parent normal-mode visual verification

On staged tree `c9f7e57c7fc7c995d12901c54499fcb68d3147a2`, parent independently passes all five
Experimental Features smoke cases and every canonical visual command with snapshot updates off:
88 standard, two Arcadia, 13 Evergreen and 14 Settings cases. All 50 declared visual cases and
300 comparisons execute with complete inventories. The source tree and all 13 approved golden
hashes remain unchanged after the run; the temporary dependency link is removed.

This establishes normal-mode visual acceptance for the repaired application and synchronized
baselines, not the repository's full-gate receipt. The final candidate requires the complete exact
`npm run ci:all`, then identical-tree commit and final exact-head review before source delivery.

## Full-gate browser opt-in integration

Run `c25f7f28-3929-40bb-bb2c-805cbbdac9eb` tests tree `508d42e8` and passes all 22,597 Node
cases across 1,236 executed suites before reaching browser validation. The smoke command reports
391 passes, one existing skip and three failures: the resident-weight restore journey and both
EX05 restore viewports attempt to use `#restore-mode` while Experimental Features correctly defaults
off. Their fixture setup needs an explicit Owner opt-in before initial page boot; neither default-off
behavior nor the 45s/120s test budgets may change to resolve hidden controls.

The failed run remains failed with clean terminal cleanup and no receipt. Its outer error also
reports evidence-retention failure after the browser failures; that secondary reporting path is
investigated independently rather than obscuring or relabeling the three known failures.

## Explicit restore opt-ins and complete browser diagnostic

The two affected test files now enable Experimental Features through the real Owner API, asserting
HTTP 200 and exact response JSON before first page boot in only the three restore journeys. Normal
visibility assertions precede restore-mode selection. Helper defaults, original upload/hash/preview
invalidation and restored-inventory assertions, and the 45s/120s budgets remain unchanged. Parent
independently passes the complete 21-case selection and default test hygiene with zero new violations;
the 421 unchanged legacy findings include the untouched conditional at resident-weight line 245.
Independent review approves this exact test-only patch with no material findings.

The following complete browser-stage diagnostic passes all 394 smoke cases with one existing skip,
15 Evergreen cases and seven Evergreen Owner cases. Arcadia passes its retained-layout case but
fails its critical journey at the old expectation that the demo Backup panel is visible while the
experimental flag is off. This is a separate integration mismatch to resolve before the next full
gate; neither the successful commands nor this partial stage establish full acceptance.

The diagnostic also exercises existing browser-evidence capture after every canonical command with
unchanged limits. All four captures succeed, totaling 760 traversed entries and 7,111,018 bytes; the
source/index state remains unchanged and the temporary dependency link is removed. This does not
recover or establish the retention category from the earlier deleted full-gate snapshot.

The reporting-attribution defect is a scoped follow-up, not a change to this candidate: an abnormal
snapshot-runner termination can discard command results and leave fallback diagnostics reporting all
commands as not started despite execution visible in the raw log. The lost run's specific artifact
failure remains unknown. Preserve the existing entry/byte/summary limits, fail-closed acceptance and
privacy rules; a future bounded synthetic progress/capture-failure test should establish safe category
reporting and preservation of known command outcomes before any reporting implementation change.

## Arcadia Demo contract reconciliation (2026-11-16)

The remaining Arcadia failure is a stale test expectation, not a production regression: Demo must
neither read nor mutate the real installation's experimental setting, and intentionally hides the
experimental Backup group and setting card. The test now asserts those hidden states, the unchecked
switch and zero requests to the experimental-setting endpoint through boot, dashboard use, writes
and reset. Ordinary Support/Diagnostics restrictions and every original populated-dashboard,
writability, persistence, reset, no-outbound and browser-error assertion remain intact.

Parent independently passes both Arcadia browser cases with zero visual comparisons as required,
and default test hygiene again reports zero new violations. The other three canonical browser
commands and all four canonical visual commands retain their valid diagnostic evidence because this
repair changes only the Arcadia test. Independent delta approval, final staging and the complete
exact-candidate full gate precede commit; no focused or partial-stage run publishes acceptance.

Independent review approves the Arcadia delta with no material findings, confirms the Demo
request-suppression listener covers the entire journey, and retains the preceding restore-test
approval. Parent confirms the reviewed bytes match its passing rerun. All 27 structural/lint
preflight commands pass; source delivery still requires fresh exact full-gate acceptance and final
exact-head review rather than rebinding any earlier approval.

## Native startup investigation and controlled diagnostic (2026-11-16)

The next invocation refuses before tests because the parent's ad-hoc browser diagnostic created a
Chromium/NSS store inside fingerprinted toolset HOME. Only those proven generated directories/files
are moved to private quarantine, preserving metadata without reading contents. Read-only native
qualification then restores the exact earlier toolchain digest; guards, manifests, caches and source
remain unchanged. Subsequent execution uses the coordinator's per-snapshot runtime HOME instead.

Full run `023d2690-7659-4bea-9149-a43da9b4a07e` on tree `79224fae` then passes 22,596 Node cases
but fails one unchanged native closeout-isolation case. Evidence retention succeeds and outer cleanup
is clean. Independent investigation finds a roughly 702ms startup/admission failure before scenario
entry, not a watchdog, umask assertion or product latency failure. No scenario fixture or owned
profile/snapshot/hook consumer was launched. The original child-group incarnation is not retained,
so its separate unknown-cleanup record and private root remain preserved rather than being relabeled
or deleted. The exact startup exception remains unknown; no timeout or production change is justified.

A single controlled `delivery ready --cohort native` diagnostic on the same tree passes all 35
selected cases across four files, including all three native closeout cases and the critical public
CLI/worker/hook positive. Babel instrumentation, seed 42, maximum four workers, complete case inventory
and all 793 eligible coverage entries are confirmed; all 29 selected commands pass and cleanup is
certain. The command still exits nonzero with `DIAGNOSTIC_IMPACT_UNASSESSED` because the native-only
profile does not assess this mixed UI/delivery candidate. This is selected-test success, not general
readiness, full coverage, a reproduced fix or gate acceptance. The initial public diagnostic's missing
checkout-local dependency is resolved only with a temporary qualified dependency link, removed after
execution; toolset HOME config/data remain empty and the earlier full-gate failure record is intact.

Classify the native startup failure as unreproduced and fail-closed. Preserve its evidence, make no
speculative source/policy repair, and require a fresh exact full run before source delivery. A repeated
early failure would instead require bounded, privacy-safe startup/child-incarnation diagnostics before
another full retry; unknown cleanup never becomes permission for destructive cleanup.

## Source delivery completion (#1101, 2026-11-16)

The exact integrated tree `59c88966` is committed at `8f2fcdfd` and merged by PR #1101 as
`424490a0`. The accepted local full-gate run `fccfac59-be17-4bf0-9bb6-d1d01cd9991c` passes all 43
commands; its receipt binds the merged tree and pre-merge base. An independent exact-head review
approves the 122-path candidate with no material findings. The PR reports no hosted status checks;
its merge used the documented operator-only local-independent review policy because the GitHub
protection query was unavailable (403). This is not a claim of hosted CI or server-side review.

This closes the authorized source-delivery scope. Experimental Features remains off by default, and
the production installation is unchanged. Deployment/restart, physical-device and screen-reader
acceptance, any C12 target selection/benchmark/execution, and C20 operational activity remain held
pending their separate authorization; no live data or key was used.

## Documentation-closeout qualification outcome (2026-11-16)

The optional `project-closeout-v2` command returns only `DELIVERY_OPERATION_REFUSED` for this
tracker candidate and issues no evidence. No v2 classification or authority is claimed, and no
guard or record was changed to force admission. Use a fresh ordinary exact full-gate run for the
post-merge lifecycle/index update instead.

## Timelapse playback buffer trial (#1135)

The Owner chose one independent, default-off switch. When it is on, normal Play buffers up to
three seconds of video before starting, with a seven-second wait limit. There is no separate
player setting or Play action. The existing camera, encoding and saved-video contracts stay intact.
The setting is stored under the protected auth tree without rewriting either older switch.

With identical 1080p synthetic media and interrupted delivery, the paired preview reduced a
1.12-second playback stall to zero and increased usable startup by 0.49 seconds. The 4K desktop
pair did not reduce stalls. This supports a bounded experiment, not a broader performance guarantee
or a claim about the deployed path. The earlier keyframe change is excluded.

Acceptance for this slice requires the real Owner toggle, normal-playback and fallback checks,
independent review and Owner approval of desktop/mobile previews before the exact full gate. No
live flag activation or deployment is included.

Focused source and browser checks passed, including Owner switching at desktop and 390px. The
desktop, tablet, and mobile Style Guide comparisons passed without replacing baselines. The Owner
approved independently reviewed desktop and mobile previews. Exact full-gate and source delivery
evidence remain separate.

The first full gate failed only the narrow Backup Destinations screenshot comparisons. A base
control reproduced the candidate’s crop shift with unchanged content and relative layout. The
owning visual test now aligns those two crops to their measured base origins and passes all four
viewports without replacing baselines or changing tolerances. A new exact full gate is required.

Pre-gate review found that a deferred Play could outlive disabling the experiment, and Reload
could trigger buffering again. A native Firefox control reproduced late playback on the old
candidate and confirmed that the corrected player stays paused after media arrives. Focused tests
also cover programmatic Reload at both zero and nonzero positions and delayed Pause notifications.
These corrections do not change the approved visuals.

## Timelapse playback buffer graduation to default (#1135, 2026-12-05)

The Owner approved elevating the timelapse playback buffer from an experimental switch to the
default saved-video player implementation with four explicit boundaries:

- **Always-on default, no switch:** Normal Play buffers up to 3 continuous seconds ahead (or the
  rest of a shorter clip) with a 7-second wait limit wherever the saved-video player is available
  under existing role and Settings navigation rules (including an Owner viewing Demo Mode), without
  querying `/api/experimental-features`. Existing Owner-only Settings visibility for Timelapse &
  Capture is unchanged. Idle videos keep `preload="metadata"`. Zero-remaining positions
  (`duration === 0` or `currentTime >= duration`) pass directly to native Play, and a pending
  `Ready. Press Play again.` fallback clears if the panel is hidden or the source changes.
- **Zero-footprint resting player UI:** The `Experimental` badge and permanent helper line are
  removed. `#timelapse-playback-buffer-status` remains mounted as a polite live region
  (`role="status"`, `aria-live="polite"`, `aria-atomic="true"`) with `.visually-hidden` while idle
  and displays inline beneath player metadata only when active (`Buffering video…` or
  `Ready. Press Play again.`), preserving resting card geometry and downstream visual baselines.
- **Clean API retirement with rollback safety:** `timelapse_buffer` is removed from
  `OPTIONAL_LEAVES` in `lib/services/experimental-features.js` and the frontend flag plane.
  `GET /api/experimental-features` omits `timelapse_buffer`, `PUT /api/experimental-features`
  returns `400 EXPERIMENTAL_FEATURES_INVALID`, and any leftover
  `notes/auth/experimental-timelapse-buffer.json` file on disk is ignored untouched. During
  mixed-version/rollback transitions, the frontend decoder discards a valid legacy
  `timelapse_buffer` boolean/null response key without affecting unrelated switches while still
  rejecting invalid types or unknown keys. `lib/authorization.js` is unchanged.
- **Scope boundary:** Physical mobile-device timing acceptance remains separate; keep #1135 open.
- **2026-12-06 source merge:** PR #1186 (`631780b0`) merged the graduation to master; physical
  mobile-device timing acceptance remains separate and #1135 stays open.
