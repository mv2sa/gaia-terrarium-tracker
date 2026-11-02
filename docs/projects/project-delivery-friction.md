---
project: "Delivery Friction"
description: "Exact-candidate source handoff and verifiable pipeline diagnostics without weaker safeguards."
status: complete
availability: "current"
availability_note: "Receipt-aware handoff, assertion continuity and passive diagnostics are merged and verified; active installation remediation remains excluded."
current: "PR #1028 merged; all 42 exact gates and public source handoff verified, with merged tooling checked and the implementation branch retired."
next: "Use the diagnostic commands without treating unknowns or historical receipts as approval; trace-cause investigation and unrelated holds remain separate."
updated: "2026-11-01"
---

# Delivery Friction

## Objective and authority

Issue [#1022](https://github.com/mv2sa/terrarium-tracker/issues/1022) and the retained pipeline-friction
handoff motivate one observable outcome: the public delivery commands reuse exact acceptance through
source handoff without redundant validation, preserve historical receipts on interrupted verification,
and expose useful, truthful diagnostics before expensive or potentially mutating operations.

The Owner approved implementation, focused/full verification, independent review, necessary PRs and
merges, documentation, milestone delivery and safe cleanup. This is repository tooling: no application
restart, publication, migration, permission repair, archive operation, hardware activation or unrelated
held operation is required or authorized by this tracker. Deliver the merged tools in the checkout and
verify their public commands; deployment of the application is not evidence for development tooling.

Preserve the unrelated primary-checkout splash-test edit. Use one clean external integration lane and
one integration owner for shared CLI schemas, coordinator state, process composition and inventory.

## Settled decisions and fixed contracts

- Three minutes is a measured goal, not permission to weaken freshness or broaden hashing work.
- Keep complete post-bind source/dependency/toolchain/environment/policy freshness. Share explicit
  observations within an authorization phase, never across commands or supersession phases.
- Keep all three successor authorizations: before-guard, under-guard and before-intent.
- Source push requires verified participating hooks and refuses missing/disabled hooks. The actual
  outgoing contexts run once. Pin/receipt admission, authenticated binding and durable intent remain.
- Enforce hook failure before remote mutation. A descriptor constrains expected identity; it does not
  bypass checks. Keep acceptance separate from cleanup-only supervision capabilities.
- Normalize the admitted design-review assertion across CLI, worker, capture and hook without broad
  environment inheritance. An assertion is neither independent review nor full-gate acceptance.
- Interrupted receipt verification returns no acceptance but preserves receipt bytes. Detected drift,
  forced replacement and new-run preparation revoke acceptance before execution; never restore it.
- Version lock roles/phases. Unknown owners and surviving consumers block recovery. Status never
  repairs locks, writes state, publishes receipts or invents cleanup/termination evidence.
- All observational commands disclose unknown/dependency-blocked states and leak no raw environment,
  credentials, private paths or subprocess errors. Passive readiness never runs active probes.
- Scaffolding is private, explicit and no-overwrite. Never fabricate review, approval or recovery tokens.
- Impact diagnostics identify dependencies; they never waive gates or automatically refresh bindings.
- Preserve the landed mutable-mount/ACL contract, existing image identity verifier, exact manifest,
  coverage thresholds, visual gates and all operational holds.

## Steps

- [x] Establish the current-master baseline.
- [x] Establish public-boundary regressions.
- [x] Implement receipt phases, coordinated pre-push captures and durable read-only gate status.
- [x] Implement explicit source observations, post-bind fences and enforced hook participation.
- [x] Implement assertion continuity, early diagnostics and truthful setup reporting.
- [x] Implement private scaffolding, impact diagnostics and canonical identity output.
- [x] Implement and separately qualify passive installation readiness.
- [x] Improve care-test retry synchronization if existing seams permit test-only changes.
- [x] Reconcile integrated tests, inventory and independent security review.
- [x] Freeze documentation and pass the exact integrated full gate and measured handoff checks.
- [x] Deliver and verify merged tooling, preserve user work and clean the owned lane safely.

## Lane contracts

- Receipt owner: `scripts/local-ci/full-gate.js`, `gate-receipt.js`, `pre-push.js`,
  `snapshot-process.js`, `toolset-prepare.js`, new gate-status helper and matching tests.
  Internal `ensureFullGate({validateCandidate})` runs the callback after its own initial capture and
  before inspector/execution. Callback failure refuses; it cannot replace candidate or command policy.
  Pre-push uses this callback for actual outgoing tree/context checks; builtin verified-candidate reuse
  remains restricted. Gate-status exposes a non-creating observational API for later CLI wiring.
- Source owner: `scripts/delivery/source-operations.js`, `source-lifecycle.js`, `source-command.js`,
  new verified hook-launch/entry helpers and matching tests. It may extend the source factory with a
  typed review-assertion input; shared `cli-*` files remain integration-owned. The hook entry calls the
  existing pre-push API once, checks expected gate/pin identity and records its witness before exit zero.
- Diagnostic leaf owner: new readiness, artifact and impact helpers plus their new focused tests.
  Export programmatic APIs for later CLI wiring; do not edit shared CLI, coordinator or source files.
  Readiness is passive; artifact writes are caller-requested only; impact reads pinned Git/preimages.
- Integration owner: shared `scripts/delivery/cli-*`, early scratch checks, identity output, inventory,
  documentary contracts and final evidence. Parent owns trackers/docs; implementation delegated after
  leaf interfaces stabilize. Writers never overlap. Review is independent and read-only.

## Evidence and exclusions

Focused commands are diagnostic, not full acceptance. Native child-loss, PID/start/boot identities,
actual-worker/hook tests, private filesystem fixtures, simultaneous readiness blockers and sentinel
privacy tests establish the changed contracts. Use event barriers, not sleeps. Production-shaped
preflight exercises expanded instrumentation. Only the final staged candidate's `npm run ci:all`
receipt establishes full acceptance; retain run/tree/head and actual terminal independent review.

Unknown Playwright trace causes, unexplained gate termination, external agent/runtime changes,
per-command evidence caching, active installation probes, archive/remediation and generalized
supervisor recovery remain excluded. Test-only care synchronization does not prove the historical
timeout cause. Status makes lost execution queryable, not guaranteed proactively notified.

## Milestone evidence

- Baseline integration starts at `0330095cc5e6ff6970177e64140dbcffd84a0a69` on current upstream master.
  Upstream was fetched and the primary fast-forward check passed without altering the splash edit.
  The retained handoff and existing Turnkey Delivery/Delivery Hardening trackers informed the scope;
  their historical evidence is not acceptance for this candidate.
- The integration owner independently passed 555 tests across 11 source/coordinator/CLI/deployment/
  care-acquisition suites after installing unchanged checkout dependencies. This is focused evidence,
  not a full-gate receipt. Four disjoint writer lanes now implement the declared contracts; explicit
  private controlled-toolset preparation runs separately. Native completion hooks are available, but
  guaranteed periodic five-minute monitoring is not; no polling daemon or host customization is used.
- Initial diagnostic-leaf acceptance passed 76 tests independently, but artifact inspection rejected
  missing configured/runtime timezone comparison, marker-state discovery and actual inventory-based
  impact semantics. The retained lane is correcting those bounded requirements before acceptance.
  Explicit toolset preparation stopped on missing ShellCheck; the incomplete installation is retained
  through supported retirement before re-preparing with validated explicit prerequisite binaries.
- Controlled preparation completed with validated explicit ShellCheck/Hadolint inputs and pinned
  Node 22.22.1; the parent verified the private readiness manifest. The incomplete predecessor remains
  retained. Diagnostic correction tests passed, but the parent found unsupported real short-form
  Compose mounts and incorrect marker-root selection; parent-owned corrections now pass 25 tests
  across three leaf suites with lint/hygiene clean, pending independent scoped security review.
- Receipt/status focused acceptance passed 139 tests independently. A parent-owned stale verification
  reclaim reproduction nevertheless deleted the prior receipt, so the lane remains incomplete and is
  correcting revocation/ownership/status durability. Passing test counts alone did not grant acceptance.
- Independent scoped diagnostic security review approved the stabilized leaf modules without material
  findings; the parent reran their 25-test evidence path. Actual public command composition remains
  separately pending. Source focused acceptance passed 330 tests independently, but hook configuration,
  nested supervision and late complete-freshness gaps were found in artifacts; that retained lane is
  correcting those boundaries before integrated acceptance.
- Corrected receipt/status acceptance now passes 191 tests across seven suites independently. The
  parent reran the original stale-verification reproduction and verified prior receipt preservation.
  Independent receipt/process-boundary security review is in progress; full integrated acceptance is
  still pending and no focused evidence has been promoted to a full receipt.
- Shared CLI/care-fixture acceptance passed 429 tests across nine suites independently. The approved
  public diagnostic commands and stronger actual-factory assertion evidence remain in the retained
  integration lane's final composition. Operator contracts and documentation gates pass. OpenChamber's
  native status endpoint confirms the active source/CLI/review sessions are busy at checkpoints;
  guaranteed periodic five-minute coverage remains unavailable without prohibited recurring polling.
- Final shared CLI composition passed 485 tests across 13 suites independently. Independent source
  and receipt reviews found descriptor fallback, hook configuration, process-group cleanup, reclaim
  serialization and unsafe-status gaps despite passing focused tests. The integration owner took over
  those bounded safety corrections; nine new failing-before regressions establish the receipt defects.
  Narrow corrected receipt/status evidence passes 27 tests. Strict source-hook fixtures and direct
  corrections now pass 391 tests across seven suites, including native Git transport and failed-hook
  immutability. Final combined safety qualification and independent rereview remain required.
- Passive Docker research confirmed metadata execution in `info` and plugin commands, which remain
  excluded. Native metadata-sentinel tests on Docker 29.1.3 observed no plugin execution for the fixed
  version, context, filtered-container listing and TZ-only inspection commands; no container was
  started or entered. A bounded collector lane now adds actual passive observations to the public
  readiness command without exposing raw configuration or environment values.
- Independent receipt and source rereviews approved the corrected boundaries without material
  findings. Parent acceptance passes 208 tests across eight receipt/process suites and 409 tests
  across ten source/no-op/preflight suites. The hook tests were split without dropping their 391-test
  combined inventory; new files meet size limits and strict hygiene passes. Passive observation
  collector correction passes 118 tests across five suites under the declared normal `umask 022`.
- Exact inventory gates pass, while the changed catalog and exported existing atomic-write primitive
  correctly invalidate bound care/continuity declarations. Historical baselines were reproduced from
  the original commit; the final collector callsite and narrow independent binding-delta review must
  precede any literal refresh. Integrated qualification, exact full gate and source delivery remain
  pending; no focused pass or component review is final acceptance.
- The parent all-selection proof found broader hash effects from the proposed shared write-helper
  export. That export was removed: the existing durable atomic writer is reused without changing
  `lib/atomic-write.js`. All fifteen historical selections now reproduce exactly with only the
  catalog preimage overridden; only five care digests differ. Independent narrow review approved the
  five replacements and their five test canaries. Parent closure/canary acceptance passes 74 tests
  across four suites; all other digest fields, flags, memberships and stale-source canaries remain.
- Source/receipt rereview and functional evidence are reconciled, including the public observed-noop
  and caller-disabled-hook boundaries. Structural checking found five oversized functions. Disjoint
  behavior-preserving coordinator and diagnostic extraction lanes must pass the unchanged 120-line
  own-function cap before the integrated candidate is accepted. No complexity baseline or quality
  threshold is increased to make the implementation pass.
- Both behavior-preserving extractions are reconciled: 208 coordinator/process tests and 118
  diagnostic/public-boundary tests pass independently. Integrated size, complexity, dead-code, JS
  lint, architecture, observation-write, resident-consumer, local-CI parity, hygiene and documentation
  gates all pass without new baselines or waived thresholds. The intended candidate is staged and
  upstream remains at the original integration base. These results are not a full-gate receipt;
  frozen-head independent review, instrumented preflight and exact complete acceptance still follow.
- Frozen candidate `77d640778a9ae8fe431a3190d0c87ae717526b8c` reached controlled preflight but failed
  selected test execution, publishing no receipt. Visible expanded-instrumentation reproduction found
  three ordinary routing fixtures inheriting the outer design-review assertion; explicit fixture
  environments preserve the actual assertion-specific tests. The corrected 21-file profile passes
  all 641 tests under Babel instrumentation, not full-suite acceptance.
- Final integrated review requested three bounded public-boundary corrections: distinguish present
  malformed JSON from absent status records and validate nested owner identity; retain actual readiness
  reason codes; expose sanitized preimage availability and comparison requirements. Corrected public
  projection acceptance passes 207 tests across five suites, and status/fixture tests pass 88 tests
  across three suites. A corrected frozen head, independent rereview, controlled preflight and the
  exact complete gate remain required before source delivery.
- Controlled public preflight on `7f0feba49f35a5b3e99868c477970c19e5f6bd63` passed in approximately
  134.6 seconds with no receipt publication. Integrated rereview confirmed the public-boundary fixes
  and reproduced one final malformed-record gap: numeric run IDs were coerced by the regex. Explicit
  string guards and both run/receipt negatives now pass 27 focused tests. The corrected candidate's
  terminal independent approval and authoritative full gate remain required before source delivery.
- Final independent integrated review approved `b2e295733c85029c4f2b5d2a83292ecb70888b57` / tree
  `f76b3c9a1fc653aba40bf3a52aa37fe5736040a7` with no outstanding findings. Its exact full gate then
  failed the rename-inventory stage on two new occurrences: this tracker's authentic external issue
  URL and an unnecessary old-name test fixture. No acceptance receipt was published; read-only gate
  status reports the failed terminal run and confirmed cleanup. The retained URL needs precise
  classification, and the fixture will use a generic name; the unchanged full gate remains owed.
- The rename repair adds one path/literal/count-bounded retained-URL classification and replaces only
  the scaffold test's artificial project name. Parent rename validation and 108 focused scaffold,
  binding and rename tests pass, with all fifteen reviewed binding selections unchanged. The failed
  exact run is retained as evidence, not acceptance; the repaired candidate requires full validation.
- The repaired `8fd397237891a8b91477ad48beda8bc7ccfe5a15` candidate passed structural/lint,
  frontend build/coverage and Python/vision commands, then failed 19 exact-shape assertions in two
  lifecycle-routing suites inheriting the outer design assertion. The Node run recorded 18,412
  passing tests; its retained map independently satisfies the unchanged backend and expanded coverage
  policy, but failed tests still prevent acceptance. Both ordinary fixture environments and the
  instrumented diagnostic selection need correction. Visual-stage acceptance remains outstanding.
- The two routing fixtures now supply explicit empty environments for ordinary shape checks, while
  assertion-specific tests retain explicit caller values and malformed-input negatives. Parent
  acceptance passes 208 focused tests with the assertion present and 116 routing tests with it unset.
  Both suites join the now 23-file instrumented profile; production dispatch, canonical full commands,
  thresholds and timeouts are unchanged. Exact full acceptance is still required.

## Verified delivery and closure

PR #1028 was squash-merged to `e00fd708a7b956b348102bd88d8e1984006928d5`. Its tree
`b556f28102c912c8e706e27139ccac0382cd74af` exactly matches the independently reviewed and accepted
head `a7c5d138ee5738805387c954e85dd112a696f0f8`. Independent integrated approval and narrow rename/
routing delta approvals have no outstanding findings. The final full-gate run
`7f104868-7faa-496d-b88c-04fec9ad74c9` passed all 42 canonical commands, including all four visual
commands. The receipt fingerprint is
`e6228bfac5206f803705cb3899a3de8219df7bb4618af0df4d38bf7cd46ff5b4`.

The preceding unchanged-candidate run passed Node, frontend and Python/vision validation but failed
smoke trace teardown with a missing trace resource and truncated ZIP. The focused mobile case passed
three traced repetitions; a fresh complete run then passed smoke and every remaining browser/visual
command. This does not establish the historical teardown cause. No trace suppression, test skip,
threshold change or evidence caching was introduced to obtain acceptance. Failed attempts remain
retained privately and are not substituted for the successful receipt.

### Actual public source measurements

All measurements use the same accepted pin, source/dependency/toolchain/environment/policy identity
and receipt. They include the real worker and actual Git hook; no factory mocks or fallback push are
used. The original receipt bytes remain unchanged across the completed handoff.

| Public operation | Elapsed | Verified outcome |
| --- | ---: | --- |
| `source inspect` | 30.051 s | Exact pin saved; accepted fingerprint/run observed |
| `source push` | 121.828 s | Actual outgoing hook accepted; verified effect and released lock |
| `source pr` | 65.002 s | PR #1028 created; verified effect and released lock |
| `source merge` | 70.180 s | Expected-head squash merge, matching tree and unchanged base parent |
| Push → PR → merge | 257.010 s | 4 min 17 s; no full-gate rerun or receipt drift |
| Including inspect | 287.061 s | 4 min 47 s end-to-end |

The 2.5–3 minute handoff goal was **not reached** on this host. It remains a measured goal, not an
acceptance waiver or permission to remove complete freshness fences. Test capture budgets prove the
reduced duplicate captures; these timings do not claim a matched historical wall-time speedup.
The complete acceptance run took approximately 2,696 seconds; that cost is separate from handoff.

GitHub reports no check runs, commit-status contexts or reviews on this PR. The private repository's
branch-policy APIs return 403 because server enforcement is unavailable on its plan. Delivery therefore
truthfully uses the approved operator-only/local-independent policy with owner identity/admin checks,
fresh assurance and retained actual independent reports; it does not manufacture successful unknown
checks or cryptographic reviewer authentication. The merged result reports `releaseHandoffBlocked:false`.

### Merged-tool verification, preservation and limits

The primary checkout was fast-forwarded on `master` to the exact merged commit. Six focused public
worker/no-op/status/impact/passive-Docker/scaffolding suites passed 64 tests there, and the public help
and read-only gate-status commands succeeded. The primary checkout's unrelated splash-test edit was
preserved with SHA-256 `8af0844114b817930dba5bd1ece2503eb42a69ec1711548823a219bde4d917eb`.

The provably merged implementation branch was deleted locally and remotely without force. Its clean
worktree is reused only for this documentary closeout; after the closeout merges, the session returns
to the primary checkout and removes that worktree without force. Private receipts, bounded gate
artifacts, actual review reports, source operation records and measurements are retained outside it.

This is verified repository-tooling delivery, not an application deployment or Owner acceptance of a
visual/animal-care slice. No app restart, publication, hardware operation, active installation probe,
installation permission remediation, archive, data rewrite, host/client fork or host/agent configuration
or model change occurred.
Passive readiness retains its explicit unknown/unassessed ACL, container-root, startup and unsupported
Docker-version boundaries. All unrelated operational holds remain unchanged.

### Operator checks

- `npm run delivery -- gate status`: inspect historical run/receipt observations without creating or
  reclaiming state; a historical receipt is not a fresh acceptance decision.
- `npm run delivery -- change impact --base <commit> --commit HEAD`: inspect required checks and
  verified/unavailable preimage summaries without refreshing bindings or waiving gates.
- `npm run delivery -- artifact scaffold --workspace <new-private-absolute-directory>`: obtain inert
  templates with no overwrite or manufactured approval.
- `npm run delivery -- deploy readiness --request <private-request-file>`: inspect passive blockers
  and unknowns without running a deployment plan or repairing the installation.

### Closeout validation-fixture integrity correction

The independently approved documentary closeout candidate `9e3f071f` passed Node, frontend and
Python/vision validation but failed smoke on two startup-splash assertions and missing trace resources.
Read-only inspection identified a concrete nested-run namespace collision: the startup-failure
diagnostic test launched Playwright with the parent run's default output directory, which child
startup clears. A native parent/child probe demonstrated deletion of a parent-owned canary; assigning
the child a unique output subtree preserved it while retaining the child's expected failure.

This acceptance-prerequisite repair is confined to `tests/smoke/smoke-server-diagnostics.spec.js`:
the nested runner receives `--output` from `testInfo.outputPath('child-output')`, and a parent canary
must survive. Its prior conditional liveness assertion is now unconditional and requires a valid PID.
Tracing, expected child failure, sentinel assertions, four-worker execution, timeouts and all 42
canonical commands remain intact. No production or app-state behavior changes.

The four affected suites passed 46 tests together, then the complete smoke corpus passed 272 tests
with its existing fixture-only skip. This demonstrates corrected output ownership, not proof of the
two application startup failures' cause. They did not recur in these diagnostics; broader startup or
browser-engine investigation remains separate. The repaired closeout still requires independent
review and exact full-gate acceptance before merge; original implementation acceptance remains a
historical record, not acceptance for the changed closeout tree.

The repaired-output closeout run preserved readable failure traces and revealed a separate early
assertion in the real selective-restore smoke journey. One apply request succeeded with HTTP 200 in
5.018 seconds, just beyond the five-second UI assertion; the other test tore down while its request
was still pending. The test now registers an exact POST/apply response barrier before confirmation,
requires successful HTTP completion, then performs the unchanged UI, restored-byte, unselected-data,
job-count and checksum assertions. No production restore behavior, cancellation/confirmation flow,
timeout or canonical command changed. Twelve repeated selective-restore/presentation journeys passed.
This is test synchronization evidence, not a broader restore-performance or startup-cause conclusion.
