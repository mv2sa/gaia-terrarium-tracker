---
project: "Trends Rolling Window"
description: "Show the trailing 24 hours for current-day sensor Trends without changing historical dates."
status: complete
availability: "current"
availability_note: "Owner-approved camera/header, rolling Trends and timelapse corrections are merged and deployed in verified 3.16.23; physical acceptance is separate."
current: "3.16.23 is deployed healthy at source 506f4b5c after exact full CI, independent reviews and native runtime/asset verification."
next: "Owner may perform the read-only UI checks below; physical Android Firefox acceptance and unrelated operational holds remain separate."
updated: "2026-11-12"
---

# Trends Rolling Window

## Objective and authority

[Issue #1063](https://github.com/mv2sa/terrarium-tracker/issues/1063) changes today's 1-day Trends view
to the trailing 24 hours. The Owner approved the detailed plan and requested a new worktree, with
an explicit pause **before the final commit CI gate**. Do not run `ci:all`, commit, push, create a PR,
merge or deploy under this checkpoint. Focused diagnostics and independent review remain authorized.

The [feature contract](../features/trends-window.md) owns behavior. Historical dates, other ranges,
legacy endpoints, Overview and Reports remain unchanged; no persisted records are rewritten.

## Execution brief

- Integration owner: parent session; owns shared contract, documentation and verification.
- Branch: `omos/trends-rolling-24h-1063`; base: `ce11572801b03f14f1369940fafda969a5e8332a`.
- Backend lane: `ses_e34d7df05ffeN374w8zdBZGDsZ`; owns resolver and focused backend regressions.
- Interface evidence lane: `ses_e34d79bddffeUkXM55HyrBW80O`; owns focused frontend/browser tests.
- Independent review: `ses_e34cce77bffe9bGubSa66cVCHI` approved the integrated diff and final test-only amendments, with no must-fix findings.
- Primary checkout's unrelated loading-splash test edit remains untouched.

## Milestone ledger

| Milestone | State | Evidence / next step |
| --- | --- | --- |
| TW-01 Isolated baseline | Complete | Fresh checkout dependencies; 4 backend suites / 92 tests and 3 frontend suites / 20 tests passed. |
| TW-02 Implementation and regressions | Complete | Shared resolver corrected; source, comparison, DST and interface regressions verified. |
| TW-03 Focused validation and independent review | Complete | Parent verified 318 backend, 63 frontend and 14 browser tests; independent review approved. |
| TW-04 Final CI and source delivery | Active | Owner approved the final appearance and resumed exact full CI through verified app delivery; no completed receipt/source/deployment claim yet. |

## Evidence and next actions

Baseline focused checks exited zero: Jest on `trend-window`, diagnostic `sensor-trends`,
`trend-backend-integration` and `environment-events-service`; Vitest on `trends-view-model`,
`trend-comparison` and `trends-authority-transport`.

Backend writer completed and its diff was inspected. Parent independently reran the declared
11-suite acceptance selection: **212 tests passed**, exit zero. A separate focused coverage run on
the four `trend-window` suites passed **66 tests**, with 100% statements, branches, functions and
lines for `lib/trend-window.js`. ESLint on all changed backend JavaScript and scoped whitespace
checks passed. The writer reported a tests-first failure against the old midnight-based bounds.

The rolling regressions were subsequently moved without assertion changes into
`tests/trend-window-rolling.test.js`: the original resolver test file is 740 lines and the new file
140, avoiding a newly introduced 800-line soft-cap warning. Parent repeated the five-file resolver
selection: **66 tests passed**, retaining 100% resolver coverage across all four metrics.

Broader focused history-source checks exposed three stale fixture failures: v8 compatibility used
readings after its anchor, and the restored-cache yield test assumed today covered one civil date.
Those identity/yield scenarios now explicitly select historical dates; no assertions were removed.
Cross-date rolling reads remain covered independently. Parent's final integrated backend selection
passed **19 suites / 318 tests**, exit zero.

Parent independently ran the five-file frontend selection: **63 tests passed**, exit zero. The
browser selection passed **14 tests**, exit zero, including all four real Chart.js charts, current
and comparison gaps, exact request/returned-window authority, environmental-track placement and
320/390/700/1280px geometry. Browser authority responses are mocked rendering evidence; backend
integration tests establish real resolver/source behavior. No runtime frontend, generated assets,
style-guide components or visual baselines changed.

### Reproduction commands

Run the final focused backend selection from the worktree:

```bash
npx jest --coverage=false --runInBand \
  tests/trend-window{,-rolling,-builtins,-cache,-offset-cache}.test.js \
  tests/diagnostics/sensor-trends.test.js tests/trend-backend-integration.test.js \
  tests/routes-sensors-trends.test.js tests/services-sensors-history-window-fallback.test.js \
  tests/environment-events-service.test.js tests/sensor-series-consumers.test.js \
  tests/sensor-report-telemetry.test.js tests/services-sensors-history-window.test.js \
  tests/services-sensors-history-provenance.test.js tests/services-sensors-v8-trends-compat.test.js \
  tests/services-sensors-trends.test.js tests/services-sensors-restored-cache-yield.test.js \
  tests/services-sensors-history-chunks.test.js tests/environment-events-route.test.js
```

Frontend and browser selections:

```sh
npx vitest run --config vitest.config.mjs --configLoader native \
  tests/frontend/trends-view-model.vitest.js tests/frontend/trend-comparison.vitest.js \
  tests/frontend/trends-authority-transport.vitest.js \
  tests/frontend/environmental-event-overlays.vitest.js tests/frontend/target-bands.vitest.js
npm run test:smoke -- tests/smoke/trends-rolling-window.spec.js \
  tests/smoke/trends-loading.spec.js tests/smoke/ui-trends-layout.spec.js \
  --workers=1 --output=/tmp/opencode/1063-parent-smoke
```

Focused resolver coverage used the five `trend-window` files above with `--coverage`,
`--collectCoverageFrom=lib/trend-window.js` and a unique ignored coverage directory. It does not
establish whole-repository coverage. All changed JavaScript received ESLint with `--no-ignore`;
explicit test hygiene, file size, complexity, architecture and whitespace checks passed. Existing
unrelated size warnings remain; no new warning or policy exception was added.

### Environmental recovery and limits

The first browser attempt failed before helper-based tests rendered: the full pinned Chromium
binary was missing, although the headless shell launched. Explicit browser preparation with
`PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install chromium` repaired the environment without
changing helper policy or removing other browser versions. Parent reran the complete focused
browser selection successfully. Evidence is retained under `/tmp/opencode/1063-parent-smoke`.

The initial reviewer stopped on provider quota with no usable review. A separate configured oracle
completed read-only backend and interface review, then approved the historical fixture corrections
and test-file split. No model policy or fallback configuration was changed.

## Paused handoff

All implementation lanes are terminal and reconciled. No focused result is a full local acceptance
receipt. `ci:all`, broad release validation, staging, commits, pushes, PRs, merges and deployment
have not been performed. Preserve this dirty worktree and its branch at the Owner-requested pause.
On explicit resume, inspect the exact candidate, run the repository's final gate, then obtain the
applicable source/deployment authority. Production and issue closure remain unchanged.

## Combined integration checkpoint (2026-11-11)

- The Owner authorized importing the frozen changes from sessions
  `ses_e3724a853ffeAxS7FpoTgGZQUn` (this feature), `ses_e34cdbf12ffeTr09NTpnilrsTL`
  (mobile header, #1062), and `ses_e34bc2d64ffe8SuR7Rjo9d2D35` (timelapse errors, #1068)
  into the camera-first Overview integration session `ses_e33fb86fcffeUZX80r7xqc6fd7`.
  This supersedes the earlier prohibition on local source integration only; full CI remains held
  until separate Owner authorization. Commit, publication and deployment have not occurred.
- All source sessions were idle at capture. Each source worktree is based on
  `ce11572801b03f14f1369940fafda969a5e8332a` with no additional commits. Private source manifests,
  patches and the original target diff retain byte-bound recovery evidence; source worktrees stay intact.
- Applied the three uncommitted source patches to primary `master` at
  `6a85ee2b5c596cb5b4a0188ffa4929169c8a1f83`, preserving camera-first changes and the unrelated
  loading-splash test edit. There were no patch conflicts. Generated HTML, CSS and project index
  were rebuilt from their combined sources rather than copied from older worktrees.
- Combined frontend build and unchanged bundle budgets pass: main JavaScript **664,979 bytes**,
  CSS **175,683 bytes**, generated HTML **194,078 bytes**. These are preparation diagnostics,
  not full-gate or deployment acceptance.
- Read-only readiness found group-writable hook inputs, a stale controlled-toolset manifest and
  a separate active heavy-CI reservation. No hooks, toolset, reservation, user edits or live services
  were altered to make those checks pass. The loading-splash edit still needs an Owner disposition.
- Combined source review by `ses_e33cc0904ffeA6J5DINl3zd0ry` approved the complete integration
  diff with no material must-fix findings. Parent verified source preservation, generated HTML
  parity, unchanged budgets, JavaScript/CSS/HTML/Markdown lint, design/docs/project rules, size,
  dead-code, architecture, complexity and whitespace checks. No full-gate receipt is claimed.
- Preparation hygiene caught a conditional assertion in the imported timelapse browser test. Its
  unconditional visibility assertion retains the positive rendering check and adds negative checks
  for the other outcomes. Strict hygiene for that file and all **6 browser cases** pass on the combined
  candidate. The unrelated loading-splash syntax error remains preserved and blocks overall hygiene.
- Existing individual lane results remain historical evidence, not combined full-suite acceptance.
  Broad combined browser/visual qualification is still outstanding. Another worktree's active heavy
  reservation was left intact; no broad gate, toolset retirement, staging, commit or deployment ran.
- Passive runtime inspection identified the existing `terrarium-tracker` app as **3.16.22**, revision
  `1ed4253ca15d4fb354f747424a58cfac750bad32`, image
  `ghcr.io/mv2sa/terrarium-tracker@sha256:01a64972f8526daa676a07f4b2d3239c148ac02ebe00596d1627621c6d6fd77b`,
  healthy with zero restarts. This is retained rollback-baseline evidence only; no target release
  version/digest has been allocated and no deployment authority is inferred.
- The Owner subsequently approved restoring only the damaged loading-splash test, removing
  group-write from the ten enumerated hook inputs, and refreshing the private toolset after the
  other heavy run finishes. The test is byte-identical to `HEAD` and its **10 focused tests** pass.
  Hook readiness is now green; no hook content, executable bits or Git/global configuration changed.
  Whole-repository hygiene passes **1,459 files**, retaining 427 unchanged legacy findings and
  introducing no baseline or exemption. The original damaged bytes remain privately recoverable.
- The remaining preparation blocker is the stale private toolset while the separate Blue Whale
  C20-Fb heavy run owns admission. Latest doctor confirms hooks, platform, prerequisites, scratch
  capacity and SSD classification pass, while toolset and shared admission remain blocked. No
  retirement, installation, lock cleanup or competing broad validation was attempted. Full CI,
  staging, commit, image publication and deployment still require their held authorization.

## Master refresh and restart checkpoint (2026-11-11)

- The Owner authorized refreshing the combined candidate with current `master` and preparing for
  commit/deployment gates, and warned of an upcoming server restart. This is not authorization
  for full CI, commit, publication, deployment or any service restart.
- Fetched and rebased primary `master` from `6a85ee2b5c596cb5b4a0188ffa4929169c8a1f83` to
  `a2cd4c1c06f9625cdef555e3085e29d65c1c5e27`, matching `origin/master`. The upstream C20-Fb
  qualification and closeout commits add no production application/dependency-manifest changes;
  their sole overlap with this candidate is the generated project index.
- A private pre-rebase snapshot and retained recovery stash preserve all 49 intended paths.
  Rebase and stash restoration completed without conflicts; 48 paths were byte-identical and the
  generated index correctly composed upstream tracker metadata with this candidate. No staged
  changes, source commits, source-worktree cleanup or operational actions were performed.
- Parent independently verified the pinned upstream delta, source preservation, unchanged code,
  project-index regeneration and whitespace. Existing focused code/UI evidence remains scoped
  evidence; no exact-candidate full-gate acceptance is inferred from this rebase.
- Shared heavy admission is now clear. The authorized stale toolset was retired through the
  supported CLI and retained as `ex02-toolset-retired-93b56627-cae1-4cad-9019-f9d18eee5ba7`.
  Preparation from the verified Node 22.22.1 archive is running as one native background execution.
  Private restart state records its command, log, process identity, retained stash and source hashes.
  After an interruption inspect actual execution/lock ownership; do not blindly repeat preparation
  or delete an unknown lock. Read-only readiness and the final held-gate handoff remain owed.
- The first preparation terminated with an explicit missing-system-ShellCheck refusal. Its process
  was confirmed stopped and preparation lock absent; the incomplete installation was retained as
  `ex02-toolset-retired-b188efdc-71e8-4a18-bdc0-6b5cfb2d8b3e` through supported retirement.
  Both missing trusted-system linters have caller-owned, non-writable Linux-x64 ELF alternatives;
  ShellCheck **0.10.0** and Hadolint **2.14.0** were checked and SHA-256-pinned. One corrected
  preparation is running with the supported explicit `--shellcheck` and `--hadolint` inputs.
  No dependency manifest, linter gate, tool policy or host/global configuration changed.
- The corrected preparation completed successfully. Parent reconciled real artifacts and the
  explicit linter hashes against their preflight pins. Read-only doctor reports prepared toolset,
  hooks, platform and prerequisites ready, shared admission clear and **26.7 GB** free SSD space.
  Its overall result remains conditional/nonzero because quota visibility is **unknown**; this is
  not a disk-capacity failure, unlimited-quota claim or full-CI acceptance. No gate was launched.
- All product code, test and visual-asset bytes still match the preserved pre-rebase candidate;
  only tracker/index checkpoint text changed. Private restart state now records preparation as
  completed, retains both retired toolsets and the recovery stash, and identifies the next explicit
  Owner authorization boundary. Full CI, staging, commit, image publication, deployment and service
  restart remain unperformed and held.

## Authorized integrated delivery (2026-11-11)

- The Owner explicitly authorized starting the full gate and taking the combined candidate to
  deployment completion. This supersedes the earlier full-CI/source/app-delivery hold for these
  four integrated corrections only; unrelated project, hardware, provider and data-operation holds
  remain unchanged. No OpenCode/OpenChamber server restart is authorized by this app delivery.
- Integration owner remains `ses_e33fb86fcffeUZX80r7xqc6fd7`. Freeze the complete intended source
  and required documentation, run the exact full local gate, reconcile independent exact-head
  review and source merge, then publish and deploy an immutable app-only image with rollback
  evidence and revision/health verification. Do not equate any intermediate action with completion.
- Existing independent combined review and per-lane focused evidence are retained above; full-gate,
  source, image and runtime outcomes will be recorded only after their actual terminal verification.
- First full-gate attempt stopped at namespace inventory: three retained tracker references needed
  explicit exact-count classifications. Added those records without removing historical evidence;
  the inventory and **97 checker tests** pass. No rename, scan exclusion or acceptance rule changed.
- The corrected full gate `ea04b375-9919-4bf9-bdba-400d2297827c` has no terminal result or
  acceptance receipt. Its coordinator is dead and the recorded consumer process/group are absent,
  independently verified with the native identity helpers. The cause of termination is unproven;
  the previously announced server restart is not assumed to be the cause. Logs and private journals
  remain retained unchanged, and no partial pass is promoted to full acceptance.
- Partial Node output exposed two stale smoke-inventory counts, one environment-calendar fixture
  that still relied on current-day calendar semantics, and a native closeout test assuming every
  prepared toolset belongs to a linked worktree. Bounded test-only corrections are underway; no
  production behavior, timeout, visual tolerance, coverage threshold or gate is being weakened.
- The stranded global heavy lease reports admission unknown despite confirmed termination of its
  recorded coordinator and test group. Worktree lock adoption exists, but global lease reclamation
  has no supported CLI. Independent safety assessment is required before any proposed exceptional
  recovery; no lock, run record or receipt has been removed, rewritten or force-cleared.
- Independent safety review `ses_e3289e1baffeOOC1vazNaLMJWi` approved a one-time operational
  quarantine boundary, followed by explicit Owner authorization. Immediately repeated native
  coordinator/consumer identity and group checks, verified exact original lease bytes, metadata,
  inode identities and its own token, then used same-filesystem no-replace atomic rename to a
  unique private quarantine. Original gate lock, run journal, receipts, snapshot and reports remain
  untouched; archived lease identity and bytes verified. Native admission now reports clear.
  This exceptional recovery grants no acceptance and introduces no automatic stale-lease reclaim.
- Parent independently verified **59 tests** and strict hygiene across the six repaired test/helper
  files. Smoke counts now require all 44 specs and explicitly retain the two added journeys;
  historical calendar assertions remain unchanged; prepared-toolset resolution supports canonical
  main and reciprocal linked-worktree metadata without a working-directory fallback. The real
  native failure test still requires execution in the forthcoming exact controlled full gate.
- The fresh gate `8724120a-7838-45b7-824a-d366d4da094f` terminated normally with confirmed
  cleanup, not another stranded execution. All 201 frontend suites and the real native closeout
  failure test pass. Node reported **21,625 passing tests and two failures**; browser/visual stages
  did not start because Node acceptance failed. No full receipt was issued.
- Corrected the remaining UTC fallback test to assert both current rolling and explicit historical
  calendar behavior. A real helpers-only server/password-auth/HTTP fixture exceeded Jest's default
  5-second budget under parallel instrumentation; its cold-start reproduction and repeated warm
  diagnostics establish bounded completion. It now uses the existing documented **cold-server
  30-second per-test class**, without changing any auth, mutation, scope, private-cache or HEAD
  assertions or product latency requirement. Parent independently verified **5 tests** and strict
  two-file hygiene; final independent review and complete acceptance remain required.
- Gate `c49f1dc5-36fe-4978-a483-6214dadbc181` passed Node, frontend, Python and the other
  browser suites, but smoke reported **366 passed, one failed and one skipped**. The remaining
  failure observed a deliberately held Reports manual check after an old passive fault/deadline
  raced it; no application regression was established. Visual commands were not started, so the
  failed aggregate cannot confer acceptance.
- The Reports test now drains its fault-route flights and pauses browser time only after its full
  passive-outage/privacy/geometry assertions, before arming the held manual-check phase. Existing
  pending/saved-result assertions and cleanup remain. Production request deadlines are unchanged
  and independently covered by deadline-specific tests. Parent independently verified all **19**
  Reports progress scenarios; the specialist also passed **12** focused repeated cases. Whole-repo
  incremental hygiene remains clean with unchanged legacy findings explicitly retained.
- Standalone standard visual diagnostics exposed nine failing calls to the same three Reports
  golden subjects, not nine changed product surfaces. Replaying the base's HTML/CSS reproduced
  those goldens exactly; measured Reports HTML, styles and relative geometry are unchanged. The
  added camera example only moves the fractional document capture origin. The test reuses the
  existing subject-invariance-checked capture-origin helper and restores flow immediately afterward;
  no production UI, tolerance, capture bounds or Reports baseline is changed. Parent verified all
  three Reports expected PNGs remain byte-identical to the base.
- Independent code review approved both final browser-harness corrections. The additional image
  reread hit an observer inference-safety pause and was not counted as approval; its budget and
  configured fallback chain remain untouched. The Owner explicitly authorized a five-image-only
  reread in the existing independent reviewer session, while all four visual command results remain
  owed before the next complete gate. Earlier independent source/visual evidence remains retained.
- The bounded five-image reread subsequently approved the final camera and Reports comparison
  images. On viewing the reviewed preview, the Owner requested removing the Overview Photo details
  disclosure and compacting LIVE/time/Stop further, while retaining unobstructed footage. This is
  an authorized visual amendment, not approval of the previously shown appearance.
- The Owner corrected the execution order: reviewed actual previews and explicit Owner visual
  approval must precede expensive CI/commit/deployment gates. Earlier full-gate runs were premature
  relative to that visual-approval boundary. No further CI/release gate may start until the revised
  appearance is implemented, independently reviewed and approved. Focused development checks and
  synthetic captures remain the evidence path for preparing that preview.
- Standard visual diagnostics completed **80 tests / 214 comparisons** successfully without any
  Reports golden updates; Arcadia passed **2 tests / 6 comparisons**, Evergreen **13 tests / 12
  comparisons**. Settings passed 13 tests but failed one 320px FFmpeg-link comparison; that separate
  capture issue remains to be resolved before subsequent full acceptance. These diagnostic results
  are not a complete receipt, and the newly requested camera appearance is not yet verified.
- The first compact revision passed **98 frontend tests and 16 focused browser cases** under
  parent verification and received independent four-image approval, but the Owner requested a
  further revision rather than approving that appearance: a bold red text-only Stop action to
  reduce scrolling before sensors. The Owner then explicitly chose sharing the existing Camera
  heading with LIVE/time, removing the separate controls band. This supersedes below-image control
  placement while preserving unobstructed footage, native button semantics and 44px touch targets.
  The new revision must follow the same development-check, independent-review and Owner-preview
  approval order; CI/release gates remain held until that decision.
- The final heading revision passed parent-run **98 frontend tests and 17 focused browser cases**,
  including keyboard/focus, long names, visible unavailable-source labels and Owner recovery at
  320/390/820/1280px. All controls retain 44px targets; media and heading geometry remain stable
  between idle/live. The removed controls band reduces page height by **22px**, moving mobile
  sensor readings 22px earlier. No Photo details disclosure remains in Overview.
- Independent four-image/source review approved the bold red text-only Stop and LIVE/time in the
  Camera heading. The Owner then approved those actual mobile/desktop previews and explicitly
  resumed the authorized CI-to-deployment work. This resolves the visual-approval hold for that
  exact appearance; it does not waive full acceptance or authorize unrelated service restarts.
  Final affected baseline synchronization and the separate Settings capture repair precede the
  next complete gate. No production deployment has occurred yet.
- After Owner approval, the affected three Overview component PNGs were synchronized to the exact
  approved heading/no-details appearance and independently reviewed. A separate 320px Timelapse
  FFmpeg-link raster mismatch was proven origin-only by an exact base replay; the existing local
  subject-invariance-checked capture helper preserves its reviewed fractional origin and restores
  flow afterward. Its golden and all Reports goldens remain byte-identical; no product UI, masks,
  tolerances, retry policy or capture bounds were changed to repair those comparisons.
- All four canonical visual diagnostics are now complete and green: standard **80 tests / 214
  comparisons**, Arcadia **2 / 6**, Evergreen **13 / 12**, Settings **14 / 48**, each with complete
  registered inventory. Parent independently verified the changed EX03 subjects (**3 tests**) and
  both 320px Timelapse modes (**2 tests / 8 comparisons**), inspected terminal logs, reviewed the
  capture invariant and confirmed exact Owner-approved product hashes. Entire frontend coverage
  independently passes **201 suites / 3,671 tests**. These focused/diagnostic results support the
  next complete gate but do not constitute its receipt.
- Gate `bae89f73-564c-49c5-aefb-8e0170314425` terminated with confirmed cleanup and no receipt.
  Node, frontend, Python and the other browser suites passed, but smoke reported **358 passed,
  ten failed and one skipped**: three older journey files still checked Overview Photo details
  or its hidden text. This was an integration-test dependency missed after the Owner amendment,
  not an approval to restore that removed UI. Their assertions are being updated to require no
  Overview disclosure and verify factual accessible/photo-lightbox provenance instead; real media,
  scope, pagination, themes, clock and navigation checks stay intact. The approved product bytes
  remain unchanged, and the complete smoke suite must pass before any further full-gate attempt.
- The three dependent journey files now assert absent Overview details and real photo-action
  accessible/data/lightbox provenance. Timeline's legitimate local-clock Time details disclosure
  remains explicitly required. Independent review approved the test delta; targeted ten cases and
  default hygiene passed, followed by parent-run complete canonical smoke: **368 passed, one
  pre-existing skipped case, no failures**. Owner-approved product source and preserved preview
  hashes remain unchanged. The final candidate can now proceed through exact complete acceptance.

## Verified integrated delivery closeout (2026-11-12)

The Owner-approved integrated outcome is delivered: camera-first Overview with centered idle Play,
bold red text-only Stop and LIVE/time in the Camera heading, no separate controls band or Photo
details disclosure; the corrected constrained header; current-day rolling 24-hour Trends; and
action-local Timelapse errors. Accessible source/lightbox provenance, visible source failures,
44px targets, focus continuity, historical calendar/DST behavior and existing media recovery remain.

| Delivery stage | Verified evidence |
| --- | --- |
| TW-04 Complete local acceptance | Run `a172698a-c571-478c-b873-f25c29056869`, all 43 exact commands passed; accepted tree `d6e9799e39d23d0dce060dd7db14bd2cd8fcb734`. Node 21,627 passed with existing exclusions unchanged; frontend 201 suites / 3,671 tests; smoke 368 passed / one pre-existing skip; all four visual inventories complete. |
| Independent review and Owner acceptance | Source/harness/baseline reviews found no material must-fix findings. The Owner approved the actual independently reviewed final mobile/desktop heading-control previews before the accepted gate. Physical device acceptance was not inferred. |
| Source delivery | PR #1073 squash `506f4b5cbdd3b71fa586b81205e656207af01de7` has the exact accepted tree and one parent equal to the accepted base. Exact-head independent review, required commit identity and native source-journal merge verification passed. |
| Release reservation | Ledger-only PR #1074 squash `a09803dc5c6b686a6390dbdfd528dfae8a1bb853` reserves 3.16.23 at the merged app revision. Eight `release-reservation-v1` checks and a fresh exact-head review passed; this was administrative evidence, not a second application receipt. |
| Immutable publication | Both supported namespaces resolve 3.16.23 to index `sha256:f907ac6517d74e4d0bb55d5e75676f5eadcf415e05d3a76a6439abfb85b2e739`, with verified amd64 and arm64 descriptors and metadata bound to the reserved revision. No repository/namespace cutover was activated. |
| App-only deployment | The exact native image-only plan received independent safety review and Owner-attested authorization. Apply and a separate native verify passed for version 3.16.23, revision `506f4b5cbdd3b71fa586b81205e656207af01de7`, format 2, the expected index/platform/config identities and the unchanged runtime envelope. |
| Runtime and asset checks | The app is healthy, runs as `10001:10001`, retains MTU 1280 and has Docker restart count zero after the authorized app recreation. Seven selected installed frontend/backend assets match the reviewed source hashes. Environment bytes match the bound target hash; only the image reference changed. |

The source-stability guard first refused overlapping SQLite capture before any deployment write.
Bounded stat-only observation found ordinary authority-WAL timestamp activity without identity,
permission or parent changes. One unchanged read-only plan attempt then passed. A later apply
precheck similarly refused before authorization consumption: the environment and old runtime were
unchanged and no journal existed. The Owner explicitly authorized at most two guarded attempts;
the first succeeded and consumed the one-use authorization exactly once. The second was discarded.
No database repair, migration, live-sidecar deletion, extra producer-quiescence operation, safety
guard change, hardware/provider activation or unrelated service restart was performed.

The prior 3.16.22 image, source identity, environment backup and native operation evidence remain
retained for reviewed rollback if ever needed; no rollback was executed. Detailed plans, source and
deployment journals, actual terminal reviews, approvals and screenshot identities remain private.
Hosted branch enforcement is unavailable on the current private-repository plan; the supported
operator-attested independent-review policy and exact local acceptance were used honestly, not a
fabricated GitHub approval or waived check.

Merged remote app/reservation branches were removed after exact-head PR verification. Plain local
branch deletion refused their squash-only heads, so those local heads were preserved without a
force fallback. The three original dirty source worktrees remain preserved; no unrelated work was
reset, deleted or committed merely to make cleanup appear complete.

### Owner read-only acceptance checks

1. Reload Overview in Android Firefox over the usual connection. Confirm camera-first ordering,
   no Photo details or empty controls band, the logo/name header row and no server-status badge.
2. In manual mode where live view is configured, check that Play starts only the chosen enclosure, LIVE/time and
   the red text-only Stop stay in its Camera heading, and Stop leaves the footage unobstructed.
   Photo activation and closing the lightbox should preserve keyboard focus and factual source time.
3. Check today's 24-hour Trends includes the previous date's history; an explicitly selected
   historical date should retain its civil-day boundaries. Missing data remains a visible gap.
4. Inspect the Timelapse controls without generating new media solely for acceptance. Any naturally
   occurring render error belongs immediately below Generate, with saved-video recovery unchanged.

Physical browser/hardware acceptance and broader project roadmap work are not claimed by deployment
health. Existing Blue Whale, operational-key, provider and repository-cutover holds remain unchanged.
