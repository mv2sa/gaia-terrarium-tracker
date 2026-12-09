---
project: "Gandalf"
description: "Intelligent, cohesive local testing, early failures, flake detection and isolated owner previews."
status: complete
availability: "not-applicable"
availability_note: "Contributor testing, gate and isolated-preview tooling, not a keeper-facing application capability."
current: "GD-00–GD-07 merged in #1005; its exact PR tree passed ci:all; isolated toolset prep is verified."
next: "None (complete; mirror launch stays fail-closed pending an immutable artifact and trusted verifier)."
updated: "2026-10-27"
---

# Project Gandalf — Intelligent Testing

## Execution brief

Owner approved complete implementation, focused and exact integrated local validation, independent
review, PRs/merges, milestone delivery and safe cleanup on 2026-10-25. This tracker is the canonical
execution record, not evidence that an unchecked deliverable is complete. Chronos owns version
retirement; do not consolidate tests that Chronos will retire. The parent session owns integration,
shared package/manifest contracts, verification and documentation; specialists own explicit disjoint
paths. Existing user edits in the primary checkout are excluded and must remain intact.

Observable outcome: a contributor can discover one documented command for preflight, a focused test,
a diagnostic gate stage, flake hunting, the complete local gate and a private owner preview; failures
appear before unnecessary expensive work. PUB-05 permits advisory public PR feedback.

## Owner decisions and fixed contracts

- Local validation is authoritative. Hosted CI is optional, manually invoked, receipt-verification
  only, except the fork-safe advisory public PR subset described below.
  Release rehearsal/building remains local. Existing protected checks must be inspected, not bypassed.
- Coverage is risk-based: 100% statements/branches/functions/lines for core safety, authorization,
  persistence, recovery and domain behavior; 98% statements/functions/lines and 95% branches only for
  explicitly reviewed composition glue. A route filename alone never makes authorization glue.
  Expanded floors must follow measured evidence rather than arbitrary optimistic figures.
- Explicit visual tolerances: 0.005 for style-guide surfaces and 0.02 for app surfaces, with local
  evidence and review ensuring required visual changes are still caught. Do not regenerate baselines
  merely to hide failures; preserve accessibility, tokens and meaningful visual assertions.
- User-facing slices require isolated mirror acceptance before production deployment. Local gates,
  independent review and merge remain required. Deployment is not owner acceptance. No preview may
  mount writable production roots, use live machine credentials, trigger notifications/AI/hardware,
  or enable previously held behavior. Keep preview network exposure private.
- Preserve append-only data, arbitrary terrariums, generic residents and MTU <=1280. Do not mutate
  OpenCode/OpenChamber, model configuration or unrelated projects.

## Corrections to preliminary estimates and implementation sketches

The conversation's file counts, possible deletions, speedups and completion times are audit estimates,
not acceptance evidence. Baseline and measure the final implementation; no target LOC deletion or
unmeasured latency promise is a quality gate.

Hash equality or an unsigned Git note establishes consistency, not who ran tests. A portable receipt
must name its trust model, bind the exact target tree, policy, command closure and toolset evidence,
and reject tampering/staleness. A trusted verifier must not execute arbitrary candidate code. Local
same-machine receipts retain their stricter boot/toolset binding. Do not recursively push notes from
the pre-push hook or create circular tree-bound receipt files.

Hash optimization must preserve source/dependency mutation detection across capture, copying and
execution. A gate lock does not prevent external edits. A single union walk is not automatically a
replacement for before/after observations. No stale-lock removal or broad scratch pruning.

Flake detection needs per-test outcomes and comparable candidate/toolset/environment/seed identity;
same-source fail/pass is a suspicion, not mathematical proof. Native repeats and seeded shuffles are
diagnostic, never retries that turn a failed release gate green. No silent browser skips. Prefer
runner facilities to new custom orchestration where possible. Hygiene rules need red/green fixtures
and narrow exemptions, not blanket bans on legitimate conditional tests.

Mirrors need coherent snapshots, not raw copies of open SQLite/WAL or a claim that symlinks are
read-only. Use proven snapshot/lock boundaries; fail closed if production cannot be isolated.
Never invent reset endpoints in production merely for test convenience.

## Milestones and evidence

| Milestone | Deliverable | Status / acceptance |
| --- | --- | --- |
| GD-00 | Trackers, evidence path, ownership, inherited baseline | Complete; project-docs/docs-size checks pass |
| GD-01 | Focused loop, cheap preflight/barrier, safe hashing/snapshot and scratch efficiency | Complete; 2-pass grouped capture, trusted 4→3 capture reuse, focused diagnostic mode and owned scratch cleanup verified in `ci:all` |
| GD-02 | Browser isolation, deterministic waits/process lifetimes and visual policy | Complete; all 49 screenshot calls use config tolerances (0.005/0.02); 273 browser and 109 single-worker visual tests pass in `ci:all` |
| GD-03 | Comparable test-result history, bounded seeded flake hunting and hygiene | Complete; 1,210-file AST hygiene gate, disambiguated Jest native case ledger and changed-test flake hunter verified in `ci:all` |
| GD-04 | Explicit risk-based coverage and auditable ignore policy | Complete; positive glue allowlist (`lib/runtime-context.js` only) and 100.00% strict backend coverage across 953 suites / 17,076 tests |
| GD-05 | Behavioral corpus consolidation after Chronos retirement | Complete; email (46 tests), Keeper AI (794 tests, 100% coverage) and 55 report/composition/closure cases consolidated with zero assertion loss |
| GD-06 | Isolated mirror start/status/reset/stop and owner instructions | Complete (synthetic bwrap/UDS/loopback lifecycle approved, 39 tests); production launch intentionally remains fail-closed without prepared immutable artifact |
| GD-07 | Canonical local-only gate, optional authenticated/accurately scoped hosted receipts | Complete; recursive closed workflow schema and local-authority parity verified in `ci:all` |

## Work graph and invocation documentation

First integrate GD-01/GD-07 tooling with one owner of package.json and command-manifest.js. Independent
browser and flake-tool lanes may then run on disjoint files. Mirror safety and Chronos schema design
need an independent risk review before live operations. Chronos cleanup precedes GD-05; preserve all
tamper/data-integrity assertions until replacements are independently verified. Keep one integrated
vertical slice for dependent foundations rather than paying full release gates on disconnected pieces.

The implementation will provide a routed testing operations guide and update CLI help, gate ladder,
validation evidence, area guidance and stale hosted parity references together. Preserve useful aliases
as deprecation shims when removal would break an operator or external consumer. Each invocation must
state prerequisites, whether it mutates/install/provisions, what evidence it creates, and what it does
not certify. Focused or mirror results never stand in for the complete gate.

## Baseline and holds (2026-10-25)

- Clean external integration branch starts from upstream `9aff5c11ef6cfb3d29368b2cc20ebfdcfccaa59d`.
  The primary checkout has unrelated modified recovery/test files and untracked artwork/tests;
  do not stash, reset, carry, commit or delete them. Another release worktree is also retained.
- Initial `npm run ci:all` exited 1 before tests: the new worktree has no controlled gate toolset.
  Explicit preparation is required; do not claim an inherited green baseline. `HUSKY=0 npm ci`
  completed (872 packages); it reported dependency vulnerabilities, not introduced by these projects.
  Dependency upgrades are outside scope; do not run audit fix or mutate the lockfile incidentally.
- GitHub protection inspection returned HTTP 403 (plan limitation). This is not proof that no
  protections exist and is not authorization to bypass required checks.
- Oracle and reviewer dispatches could not start: configured Antigravity account pool unavailable.
  No review verdict exists; review remains owed. Do not change models/config or restart exhausted
  retry chains. Implementation/verification of independent low-risk tooling can proceed.
- Native background completion/status is available; no runtime five-minute wake timer is exposed.
  Inspect enrolled lanes when active coordination crosses five minutes; do not promise periodic
  coverage while the session is idle and do not create monitoring sessions/polling loops.
- Blue Whale production foundation/integration, new engine/format adoption, live capture/restore,
  sensor recovery activation/pruning, heater control, auth activation, hosted demo and participant
  distribution holds remain unchanged. User preview acceptance precedes any user-facing deployment.

## Completion

Close only after all owed milestones have actual artifacts, independently rerun acceptance checks,
review, exact integrated/merged-tree evidence, applicable mirror acceptance and authorized deployment
health/revision checks, updated related trackers and provably merged clean branch/worktree cleanup.
Record limitations/blockers explicitly; a commit or PR is not completion.

## Execution checkpoint — configured-model blocker (2026-10-25)

The implementation is **not complete or releasable**. All work is retained in the owned external
integration worktree, including interrupted edits. No commit, push, PR, merge, hosted workflow run,
application deployment, live data migration or destructive cleanup occurred. Primary-checkout status
and diff statistics remain the original seven modified files and unrelated untracked artwork/tests;
the live container remains healthy, non-root, zero restarts, release 3.16.11 / revision 2228db23.

The Owner subsequently requested retry after a runtime hotfix. Native continuations of all three
retained writer sessions still terminated with the same unavailable configured model. A fresh attempt
to admit the previously unstarted, disjoint grouped-fingerprint lane was also refused with the same
model ID before a session or edits were created. No override or configuration change was applied;
this confirms the retry remains blocked in the running runtime, not merely in retained-session state.

### Verified work, with limits

| Slice | Parent-executed evidence | State |
| --- | --- | --- |
| GD-00 | `check:project-docs`, `check:docs-size`, whitespace checks | Both project trackers and generated index valid |
| GD-01 focused loop/barrier | Runner/focused/wrapper suites: 76 tests; actual focused setup command: 11 tests; ESLint | Implemented, scoped independent source review approved; no full-candidate receipt |
| GD-03 diagnostics/hygiene | Three focused suites: 50 tests; real two-run seeded Jest diagnosis; smoke config listing; ESLint and complexity | Parent repaired initially missed status/identity/persistence cases; scoped independent source review approved; gate/normal-run history integration still owed |
| Invocation help | CLI/help suites: 62 tests; actual `ci:all -- --help`; routed operations guide | Verified diagnostic interface; broader command/guide migration still owed |
| GD-02 interrupted browser work | 11 Jest isolation tests; 17 smoke + 6 auth/recovery layout Playwright tests | Focused tests pass, but lane never completed; no independent browser review or complete visuals/stage evidence |
| GD-07 interrupted receipt correction | Initial 188-test implementation passed but parent found missing trust checks; latest run: 178 pass / 10 fail | **Not accepted**; interrupted source/test correction must finish; verifier has a 154-own-line complexity violation |

Explicit toolset preparation completed using the pinned Node archive and caller-owned lint binaries;
independent resolution returned 39,572 files / 2,167,100,338 bytes in 36.746 seconds. This measures
capture, not full-gate wall time or a performance improvement. No hashing optimization is implemented.
Do not use these diagnostic checks as full local acceptance, mirror acceptance or deployment proof.

Independent security pre-implementation review approved the corrected trust/snapshot contracts;
its later read-only source review approved only GD-01/GD-03/help/operations-guide files. The reviewer
could not execute shell commands in its sandbox, so runtime evidence is the parent's own commands.
Portable receipt, browser, mirror and Chronos implementation remain outside that approval.

### Exact external blocker and preserved lanes

Three writer executions ended with `Model unavailable: google/antigravity-gemini-3.8-flash` and
native status confirms terminal error. Model-catalog inspection for that exact provider/model
returned zero matches. A new grouped-fingerprint lane was refused before it could start. No model,
provider, retry/fallback policy or host/client configuration was changed and no exhausted chain was
restarted. Earlier oracle/reviewer account-pool failures and the prior-session location mismatch
remain recorded; the later security review did succeed and is not described as still running.

- `ses_e89befbc5ffe7TpTwjCQ4Owxfv`: GD-07 receipt/workflow correction interrupted. Preserve partial
  strict schema/raw-object checks. Finish real-Git negative tests, trusted-checkout/workflow allowlist,
  all-workflow scanning, export binding, source complexity and manifest cleanup before acceptance.
- `ses_e89baad29ffecXgk8mZFK1gfLY`: browser lane interrupted. Preserve produced helpers/config/tests;
  assess duplicate server boots, PID/root ownership, inherited env, complete state-root isolation,
  remaining sleeps/visual policy and test quality before completing the full stages/review.
- `ses_e89baad30fferWurHWCLMK7LpJ`: direct-V10 proof could not start. No current-schema module or
  fixture changes exist. Earlier diagnostics ownership returned to parent and those corrections are
  independently source-reviewed; do not overwrite them when resuming this lane.

Smallest unblock: restore availability of the configured specialist model in the official runtime,
or obtain an explicit Owner-authorized available-model override. Do not silently substitute a model.
After restoration, inspect retained lane state and resume native sessions only if lifecycle/location
checks permit. Full exact local validation remains mandatory once the integrated candidate is ready;
it was not needlessly launched after known failing focused checks and an incomplete trust boundary.

Remaining owed scope: GD-01 hashing/preflight/scratch efficiency, remaining GD-02, GD-03 integration,
GD-04 risk coverage, GD-05 surviving corpus consolidation, GD-06 safe owner mirror, GD-07 correction,
canonical doc synchronization, exact gate, final independent review, PRs/merges, applicable mirror
acceptance and authorized delivery, and provably merged clean cleanup. No milestone is silently dropped.

## Resumed implementation checkpoint (2026-10-26)

This checkpoint supersedes the earlier outage state, not its historical evidence. Nothing has been
committed, merged or deployed. The candidate is not accepted as complete.

- GD-01 grouped fingerprints preserve the exact baseline toolchain/dependency digests with two
  traversals rather than four; parent reran 95 focused tests. Measured capture was 29.7s versus
  36.7s, not proof of full-gate or pre-push wall-time savings.
- GD-02 isolated fixtures and configured screenshot tolerances passed parent-focused Jest and
  Playwright checks; full browser/visual stages and independent review remain owed.
- GD-04 risk coverage and ignore/design guards passed 95 parent-run tests and live ignore checks.
  All routes and security wiring remain in the 100% tier. The expanded floor is 90/85/90/90;
  integrated measured coverage still needs validation.
- GD-05 behavioral brand/weight assertions and test-title cleanup passed 90 parent-run Jest tests
  and 8 Vitest tests. This is partial corpus improvement, not the promised complete consolidation.
- GD-06 mirror/reporter scripts passed 30 parent-run focused tests, lint and complexity checks;
  real private preview and independent safety review remain owed.
- GD-07 portable receipt/workflow slices passed 190 focused tests; hosted evidence asserts only
  owner-reported consistency. Final independent review and repository-setting checks remain owed.
- Command integration owns only package/manifest files in `ses_e895126b1ffe110JQ224AVANFv`.
  Preparing the controlled toolset again is required after package manifest changes.
- Vision qualification repair owns `vision/tests/**` in `ses_e894ee7f3ffe5UTjGKHrYGQiwH`.
  Interrupted changes sampled numeric qualification cases without equivalence proof; those
  reductions are not accepted. Parent Vision run reached execution but timed out at 120s, so
  there is no passing result from that attempt.

Independent tooling review `ses_e8950ff7effeggkYc42CtL5zDV` could not start because its configured
account pool is unavailable. Remaining-scope explorer `ses_e894eb928ffehWeoO25pV8dtEg` was refused
because all configured models are cooling. No model/configuration changes or exhausted-chain retries
are authorized by these failures. Independent implementation and local checks continue; review is
an external blocker for release, not permission to omit it.

Command integration is parent-verified: four suites / **79 tests**, parity guard and ESLint passed.
The new schema/hygiene checks are registered in the structure stage. Passive outcome history is
implemented but not yet accepted: parent reran 60 tests, then found runner `error` results could be
misclassified as failures. The same specialist is correcting infrastructure classification,
identity propagation, default bounds and sanitized persistence diagnostics.

Toolset preparation initially rejected group-writable npm payloads under caller umask `0002`.
The incomplete toolset was explicitly retired; preparation under command-local `0077` succeeded.
Parent independently resolved the new toolchain digest
`45a1064f4ed580c18fe2e3d3bdc9a2770def5d3abc1db8065935002276229494` and unchanged dependency digest
`1e6d88b5a3492bd44e4c6cc95de1f420cd57ed32e8583c3bb1ff156c768b10de`
(39,572 files / 2,167,100,338 bytes). This verifies provisioning, not full-gate acceptance.

Passive-history correction is parent-verified: four suites / **66 tests**, ESLint and complexity
checks passed. Infrastructure errors/skips do not become comparable failures; incomplete or
caller-mismatched identities are marked incomparable. Command flips are labeled command-instability
suspicions, not per-test proof. Default history is capped at 200 outcomes / 64KiB (not a guaranteed
64 complete runs), and diagnostic persistence failure emits a sanitized warning without changing
the gate verdict. The structure stage is being exercised next; exact integrated full acceptance,
independent review and all other unfinished milestones remain owed.

Parent verified structure-integration repairs: 7 inventory/store suites / **217 tests**, size,
rename inventory and lint pass. Direct initialization tests now live in a cohesive separate file,
without dropping assertions or raising budgets; retired hosted-workflow inventory is removed while
the local dual-image release seam remains enforced. Incremental hygiene passes **24 tests**, lint,
complexity and a real-tree run (1,206 files, 276 unchanged legacy findings disclosed, zero new).
The former blanket loop exemption was removed. These focused results resolve the three observed
structure failures; a complete integrated structure/full-gate result is still required.

## Independent implementation review — must-fix findings (2026-10-26)

The resumed read-only reviewer found seven material defects despite passing focused tests. Parent
reran five scoped suites (86 tests passed); those tests did not refute the findings. Review shell
execution was denied, so its verdict is source-based, not independently executed runtime proof.

1. Mirror `HOST` did not reach the actual server listen contract; authentication-disabled private
   copies could listen beyond loopback. No preview exposure is authorized until real binding is tested.
2. Existing mirror descendant symlinks could redirect chmod/writes outside the owned root.
3. A one-time source-marker check did not establish coherent cross-file/SQLite snapshot isolation;
   incomplete reads and post-read source mutation also lacked verification.
4. Hosted checkout/step/environment schemas were not recursively closed; an alternate repository
   argument could substitute executable verifier code.
5. Directory-wide glue classification incorrectly relaxed authorization-bearing create-app/runtime
   code. A positive mechanical-glue allowlist is required; all security behavior stays at 100%.
6. Reset copied exclusively into populated snapshot directories and failed instead of replacing them.
7. The metadata reporter reflected arbitrary persisted version/scope values and could leak private
   content disguised as metadata. Values need bounded validation and sanitized unknown categories.

Workflow/coverage corrections and metadata sanitization have disjoint writers. Oracle analysis owns
the safe mirror snapshot/binding/reset contract before implementation. These findings block release
and supersede earlier scoped implementation confidence; no tests, review or gate are waived.

Corrections 4/5 passed parent acceptance (125 tests, parity, lint, complexity): hosted workflow
objects now use recursive exact schemas, and only source-reviewed `lib/runtime-context.js` is in
the relaxed glue tier; all application/security/wiring files otherwise require 100%. Independent
re-review is active. Correction 7 passed 28 parent-run reporter tests plus lint/complexity/rename
guards: arbitrary persisted version/scope values and raw diagnostic errors are sanitized. Its
independent re-review remains owed. Mirror findings 1/2/3/6 remain open pending the safe snapshot
and actual loopback-binding design; no private preview has been started.

Independent re-review approves workflow and coverage corrections at source level. It found a new
hygiene bypass: a recursively discovered conditional assertion-count declaration incorrectly
exempted the entire test; correction and negative fixtures are in progress. Reporter privacy is
source-approved, but a separate oracle finding identified the wrong ZIP manifest entry name and
silent omission of archives without that entry. Catalog accounting is being corrected separately.

Mirror design now requires immutable, coherent offline inputs and enforced sandbox isolation, with
the application using a private Unix socket and an explicitly loopback-bound proxy. Direct live-root
copying is rejected: existing locks mutate source state and provide no whole-install read-only
snapshot boundary. Fresh exclusive generations and verified two-process shutdown/reset are required.
Implementation and real isolation evidence remain pending; a qualifying production-derived snapshot
requires a separately authorized preparation operation. This limitation is not mirror completion.

Settings visual integration now has parent execution evidence: 94 focused Jest tests, parity/lint,
and 14 real single-worker Playwright tests passed without regenerating the 44 golden snapshots.
Parent caught and corrected the missing fourth blocking visual manifest command before acceptance;
settings comparisons are excluded from browser execution and included in the local visual stage.
Mirror lifecycle corrections passed 39 parent tests, but independent re-review remains blocked by
specialist usage limits; synthetic isolation is not production snapshot qualification.

Configured fallback-chain resumption completed Keeper setup consolidation. Parent inspected the
shared DI harness and suite deltas, then verified **794 tests across 40 suites**, with all 25 Keeper
core modules at **100% statements, branches, functions and lines**. Focused hygiene, helper lint
and complexity checks pass. Shared service/activation/provider setup replaces real duplication;
test-specific mocks, clocks and cleanup remain isolated. This bounded slice does not close the
remaining report/corpus consolidation work. Independent review approves mirror lifecycle and
buffered-staging corrections; native Jest history still needs duplicate/missing case-ID correction.

Focused scratch cleanup is integrated and parent-verified: 85 helper/runner/native-history/gate
tests pass, and real `npm test -- tests/setup-checks.test.js` passes 11 tests with the diagnostic,
no-receipt banner. Successful focused runs remove only their own identity-verified run directory;
failure evidence, unrelated runs and conventional coverage remain untouched. This does not claim
global cross-process eviction of failed or full-run evidence. Duplicate/missing Jest identities
are corrected with 78 parent tests; independent approval is still blocked by provider capacity.

GD-05 report/closure consolidation now has parent evidence: 128 report/sensor tests pass after all
16 report-coverage cases moved into cohesive pipeline/trend suites using the existing telemetry
harness; the original 16 pipeline cases remain. Another 135 domain tests pass after retiring the
15-case closure aggregate, mapping unique lock/context/baseline/Arcadia cases into their owners and
retaining equivalent rollback assertions at explicit existing anchors. Parent requested deterministic
lock contention handshakes instead of two newly introduced sleep exemptions. Mixed composition
ownership consolidation is still active; final coverage and full-gate evidence remain required.

The final composition slice now passes **77 parent tests**: all eight mixed-composition cases are
mapped into report routes, app factory, runtime wiring and diagnostic API suites; only exact
duplicate assertions were removed with destination anchors. The lock-contention follow-up passes
the same **135 tests**, replacing fixed sleeps/exemptions with acquired/retry handshakes. All three
retired aggregate files have case ledgers against the 55-case pre-move baseline. Distinct routing
and restore-adversarial suites remain intact; there is no deletion-count target or unverifiable
claim that a historical “38 files” label is a precise completion manifest. Integrated structure,
lint and full release coverage are the remaining executable acceptance gates.

Integrated structure (19 commands) and all lint tools pass on the assembled candidate. The first
authoritative snapshot run stopped before tests on an unsafe temporary parent; retrying on a
verified private disk-backed parent reached Node but failed **21 suites / 75 tests** (932 suites
and 16,992 tests passed). Remaining failures are assigned to bounded backup/sensor caller ports,
BW citation bindings, source-ownership inventory, and gate/mirror fixture assumptions exposed only
Inside the snapshot. There is no full-gate receipt or claim that later stages passed. Repairs must
preserve domain assertions and production safety rather than grandfathering failures.

All 21 failing Node suites, the 0.02% backend coverage gap across four files, and the two smoke
workspace-reset issues (`dashboard-smoke.spec.js` and `setup-simplification.spec.js`) were resolved
without weakening any threshold or safety check. The authoritative full snapshot gate (`npm run ci:all`
under `TMPDIR=/home/keeper/.cache/gaia-gate-trial`) then passed all **42 blocking commands** across
`structure` (19), `lint` (8), `node` (953 suites / 17,076 tests at **100.00% strict backend
statements, branches, functions and lines**), `frontend` (3), `python` (3, including 550 Vision
tests at 100.00% statement/branch coverage), `browser` (273 tests across 4 suites), and `visual`
(109 tests across 4 single-worker suites), publishing receipt `13f78a43-3734-47dc-8b98-41de378607f6`
(`candidateTree: 200a4442094cd96d5be1d2c7ff0914a0115cfa18`, `sourceDigest:
dc8c6095103a3670515febbcb588d5cb227400f2cf9fc554f7c5166185b8f9f7`). Production mirror launch
intentionally remains fail-closed until a separately prepared immutable offline snapshot artifact
and trusted acquisition verifier are supplied.

## Rebased integrated closeout — review corrections (2026-10-27)

The earlier successful receipt `13f78a43-3734-47dc-8b98-41de378607f6` is historical evidence for its
pre-rebase candidate, not the current branch. After rebase onto `22bd011f0c9c0bcc93562265a512462e0d174832`,
the exact `npm run ci:all` run for tree `8b6d0601ceb56b9cccc64cf0484f1d8c58d9368e` completed all 42
blocking commands but failed final identity comparison (`Candidate inputs changed during the full gate`);
run `bc966cae-5d4f-4f04-942a-50dfb4f02f3e` published no acceptance receipt and is not current-tree
acceptance.

Independent OpenAI Sol review identified two release-blocking corrections: (1) browser/smoke server
fixtures inherited backup staging roots and could sweep another installation's exports or restore
uploads; (2) candidate capture could reuse source identity captured before lengthy toolset resolution.
Both corrections are implemented. Fixture helpers now use private per-workspace staging roots and
reject outside, symlink, and noncanonical traversal paths; candidate capture revalidates source/index,
HEAD and comparison base after toolset resolution. Synthetic foreign export/restore sweep sentinels
and mutation-at-resolution regressions are retained.

Parent-run focused acceptance passes: candidate/pre-push suites **70/70** and browser isolation
**24/24**. OpenAI Sol independently approved both bounded corrections. The exact integrated gate on
the corrected, documented candidate remains required before PR/merge. No live data, deployment, or
production mirror preview was authorized; mirror launch remains fail-closed pending its immutable
artifact and trusted acquisition verifier.

## Follow-up gate and reporter review (2026-10-27)

The next exact gate attempt, `d45c4675-1d9b-470a-a084-a9dcc940ec72` (candidate tree
`9b932d1236d7103253575d605e25bd69fe404c47`), stopped at Node test validation and published no
receipt. **952 suites passed; one failed**: the new candidate-mutation regression called
`git commit-tree` without a command-scoped identity under the deliberately scrubbed gate environment.
The test now supplies fixture-only name/email, and its focused candidate/pre-push suites pass
**70/70**. This run is not full-gate acceptance.

OpenAI Sol's integrated review also found that CH-00's reporter opened a WAL-mode source with SQLite
and created `-shm`/`-wal` files. The correction and synthetic regression are recorded in the Chronos
tracker; no source DB or live data was opened or modified during remediation. Remaining acceptance is
the exact full gate on the final staged candidate, followed by PR/review/merge closeout.

## Integrated gate pass (2026-10-27)

The corrected implementation candidate passed all **42 blocking commands** in exact
`TMPDIR=/home/keeper/.cache/gaia-gate-trial npm run ci:all`, receipt
`63803f3e-a3f6-4c2e-947f-679b96ece031` (candidate tree
`2e97cf001049eb4e0401cccb87f8ad31bdddf6f5`, source digest
`dd7be3e981d81fc80adb478f5b89dcc9263782fcf41d9bf5dbf01bf2714c22b0`). The candidate included the
candidate identity recheck, isolated fixture staging roots, and reporter offline-snapshot correction.
The status/index refresh recording this pass is a later documentation-only candidate change; the
required pre-push gate must bind that exact final commit before it is sent upstream.

## Final gate toolset preparation — 2026-10-27

Fresh private toolset preparation for closeout exposed two mismatches with the existing native
admission contract: npm's effective `umask=0` left a package member group-writable, and unconstrained
pip selected Adafruit-Blinka 10.0.0 while the native classifier explicitly validates 9.2.0 payloads.
`scripts/local-ci/toolset-prepare.js` now runs npm ci with `--umask=077` and pins Adafruit-Blinka
9.2.0 only in the generated private toolset constraints; production `sensors/requirements.txt` is
unchanged. The focused preparation suite passes **34/34**; a new isolated private toolset prepared
successfully with manifest digest `870a4726fd2b7ca1ceb9c5c1fc766e8eefc4574fe05c0892b4ef4da9cbd50f6b`.
OpenAI Sol approved the scoped fix. No live sensor data or production dependencies were changed.
Final closeout validation also exposed a held-scope interaction: `lib/source-ownership.js` is byte-pinned
by the Blue Whale care source contract, so changing its inventory string invalidated the reviewed digest.
To preserve all holds without editing Blue Whale files or digests, npm's `--umask=077` now follows the
`ci` subcommand, preserving the existing inventory prefix; an isolated package-extraction probe still
confirmed mode `0600`. The three affected Blue Whale audit suites then passed **74/74**, and the reviewed
care digest matched exactly. The focused source-ownership suite passed **14/14**. The owner-inode
substitution regression is deterministic by renaming a valid replacement allocated while the original
inode still exists (focused retention suite **33/33**, substitution case **10/10** repeat runs). The final
staged candidate subsequently passed exact `TMPDIR=/home/keeper/.cache/gaia-gate-trial npm run ci:all`:
receipt `c02cf4cf-2415-485a-b128-42f400a603a8`, all **42/42** commands passed, candidate tree
`87cc0b9bf611ec704b677742ef6eda2bc70137bf`, source digest
`8232954d8343dfc482e5d9d435f99e17fb75228cb9ff61616500205c13469273`. Recording that result created a
documentation-only tracker revision, which passed its own exact gate before publication; each receipt
applies only to its recorded tree, and PR #1005's receipt remains scoped to its original tree.

## Smoke collision retry closeout — 2026-10-27

The final gate twice exposed an intermittent smoke worker startup exit with `[runtime] shutdown failed`.
The listener error handler had hidden its error code, so the smoke fixture could miss a bind collision if
the conflicting port was released before its occupancy recheck. `lib/runtime-process.js` now logs only a
sanitized listener marker (`EADDRINUSE` or generic `error`), preserving fail-closed shutdown while letting
the fixture retry only positively identified collisions. Regression tests cover redaction and a real
occupied-port retry. Focused runtime/browser-isolation tests passed **48/48**; `lib/runtime-process.js`
coverage remained **100%** across all metrics; the implicated smoke tests passed **16/16** across four
workers. At that point, the exact final-tree `ci:all` was still required before publication. The first
closeout candidate passed all **42/42** commands (receipt and identity above); after recording that
result, the tracker-only final revision passed its own exact 42-command gate. Its receipt is retained in
the private local gate store; PR #1005's receipt remains scoped to its earlier tree.

## Project closeout — 2026-10-27

PR #1005 merged as
`a256d77cf96140c5517b62f47f72657f0466caed`. Final local full-gate run
`247af119-7b71-4bc7-8f23-33fe68aa56d1` passed all **42/42** commands for the exact PR tree
`6712253347049e27e7565596b7b6f44e480f5d3b` (source digest
`afaecb81677972acdfa356847643f3f69260124aa5212b978861682bdd0bc54`). The final receipt was directly
verified against the PR head tree. The PR #1005 feature branch and worktree were removed after verifying
its head was merged. No production mirror preview or deployment occurred; launch remains fail-closed until
the immutable artifact and trusted acquisition verifier are prepared.

### PUB-05 policy amendment

`public-pr.yml` provides advisory fork-safe canonical pure-Node structure/lint/frontend feedback on
ephemeral GitHub-hosted runners, with read-only permissions, pinned SHAs and no private access.
`npm run ci:all` remains the sole complete pre-merge gate; `ci.yml` remains manual receipt verification.
