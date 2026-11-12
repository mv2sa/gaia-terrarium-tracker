---
project: "Test Reliability"
description: "Deterministic contention and timeout proofs, with an explicit 95% backend coverage minimum."
status: complete
availability: "not-applicable"
availability_note: "Contributor-test and coverage-policy changes only; no application behavior or deployment is included."
current: "Test reliability, backend 95% policy, CI feedback and the authorized recovery-planner repair are reviewed, full-gated and merged in PR #1077."
next: "No implementation work remains; retain the separate CI-observability follow-up. Deployment and unrelated operational holds remain unchanged."
updated: "2026-11-12"
---

# Test Reliability

## Objective and authority

Replace scheduling guesses in two lifecycle-lock declarations and one report-executor escalation
declaration with observable synchronization. Preserve their safety assertions and production deadlines.
The Owner subsequently authorizes a backend-core/routes minimum of 95% for statements, branches,
functions and lines. Glue, expanded Node, frontend, sensors and vision minimums remain unchanged.
The closed coverage ticket #1050 is context, not authority to expand this backend-only amendment.

Complete implementation, focused verification and independent review, then **stop before committing
or running the complete CI gate**. Rebase, publication, PR merge and deployment are not part of this
checkpoint. No test deletion is justified by the inspected sample, so all existing cases remain.

## Steps

- [x] Establish an unchanged-source, bounded seeded baseline.
- [x] Stabilize lifecycle contention and executor deadline proofs without production behavior changes.
- [x] Implement the backend-only 95% minimum and per-metric policy boundary controls.
- [x] Verify focused repetitions, instrumentation-shaped execution and meaningful negative controls.
- [x] Resolve independent review findings and pause before commit/full CI.

## Ownership and verification boundary

One parent integration owner controls documentation, acceptance and evidence. Disjoint specialist
writers own `tests/demo-workspace-lifecycle-lock.test.js`, `tests/report-executor-capacity.test.js`,
and the canonical coverage policy/configuration plus its three existing policy/wrapper test files.
No specialist owns unrelated production changes, user configuration, other worktrees or delivery.

Focused dependencies are installed from the committed lockfile under Node 22.22.1. Hook installation
was explicitly disabled during that local install; no hook configuration or protected gate is bypassed.
These dependencies support diagnosis, not controlled-toolset or complete-gate acceptance. Private
run logs, reports and scratch live under the ignored task-owned `.local-ci-tmp/test-reliability/`.
Never commit raw reports or live/private records.

## Baseline evidence

Before implementation, the unchanged `a2cd4c1c` source ran the existing flake hunter on exactly
`demo-workspace-lifecycle-lock`, `report-executor-capacity` and `auth-audit-routes` with 10 repeats,
seed 42 and configured worker maximum four. All **21 cases per repeat / 210 case executions** pass,
exit 0, verdict `ALL_PASSED_DIAGNOSTIC_ONLY`. This does not reproduce a flake or establish a
repository-wide failure rate. Initial static declaration counts were approximate; runtime discovery
is authoritative for this selected inventory. Resource inspection reports SSD storage and sufficient
space/inodes, but quota remains unknown. The heavy-run lease is released by the existing coordinator.

The baseline command uses `scripts/detect-flaky-tests.js --runs=10 --seed=42 --workers=4` with the
three explicit test paths and a private task-specific ledger. Jest coverage is disabled by that
diagnostic, so later instrumented evidence must be reported separately rather than inferred.

## Implementation and focused evidence

The lifecycle cases now establish real holder entry, then observe an actual `EEXIST` from the exact
lock directory before releasing a deferred holder. The sweep begins with expired activity and
reactivates only after contention is observed; it therefore exercises the under-lock expiry recheck
rather than skipping the contender on fresh activity. Spies preserve real filesystem operations and
are restored after outstanding promises settle. Neither case uses a sleep as a coordination guess.

The executor case uses local fake timers at 49/50/149/150 ms, asserts no premature termination or
settlement, retains both scope and generation capacity through signaling, and proves reacquisition
only after actual child exit. It settles its fake children and restores timers in `finally`.

Parent acceptance passes the five lifecycle cases, six executor cases and **110 coverage-policy/
wrapper cases**, with focused hygiene clean on both synchronization files. The complete incremental
hygiene audit scans **1,458 files**, retaining **424 inherited findings versus 427 in the base**,
with zero new violations. Exactly 95% passes and 94.99% fails independently for every backend metric;
Jest compatibility and the canonical backend policy agree. Existing glue/expanded and malformed/
missing-source controls remain. Current policy documentation is synchronized; historical measured
coverage records are unchanged. Documentation-size, metadata, production-source lint and Markdown
checks pass after retaining the architecture document's existing line budget.

Five disposable parent-run mutations are rejected for their intended assertions: bypassed lifecycle
serialization, pre-lock cached sweep expiry, missing escalation, premature escalation and premature
executor settlement. Each mutant run exits 1; its restored selected test immediately exits 0. Both
production files are restored byte-for-byte to their original hashes and have no final diff. The
first serialization mutation accidentally changed the async return shape; its rejection was not
accepted as the intended proof. After exact restoration and a green rerun, the corrected mutation
preserves the async return contract and both contention cases fail for missing real lock contention.
No mutation, canary runner, raw report, source backup or generated coverage is part of committed source.

## Final diagnostic verification and independent approval

The final candidate repeats the same three-file seeded selection **10 times / 210 passing case
executions**, exit 0, with no failures. Earlier post-change repeats also pass, but these final-source
results are the deciding repetition evidence; none establishes a repository-wide flake rate or
guarantees independence between repeated observations. The final integrated focused acceptance passes
**150 cases across seven files**, including all 19 ignore-guard cases. Test inventory is preserved.

Initial instrumented execution refuses before Jest because the OpenChamber-created worktree root is
group-writable. No safety guard, shared ancestor permission or session directory is changed. A private
SSD verification copy preserves **3,946 tracked/untracked source files, 75,730,727 bytes**, with a
before/after byte-and-mode manifest. Its first run executes all 150 cases but fails the inventory
case because the copy has no Git index; the exact pseudonymous failure identity matches that case.
All other 149 cases pass. A private index containing the same explicit source inventory resolves this
verification-setup defect, without creating a commit or changing candidate source. Both failed
diagnostic records are retained as failures, not accepted or erased.

Two subsequent invocations of the existing selected-Node diagnostic executor each pass **150/150**
cases under Babel instrumentation, seed 42 and configured maximum four workers. Both retain a complete
case inventory, zero omitted/unassigned cases and **763/763 coverage-map entries**, with identical
stable selected-source identity
`10f4e7f8a28e890634779bc1942055567f70a4ec7bec5133ddaf59ab99253bc1`.
Observed worker concurrency remains unknown. The parent independently matches that identity to the
original checkout and verifies the complete copied source manifest after execution. These are local
private-copy diagnostics, **not controlled-toolset snapshot qualification or whole-corpus coverage
acceptance**. Both report `fullRun:false` and `receiptPublished:false`; no receipt is published.

Independent review in session `ses_e31f21dc4ffeQGkSd50tQkoBNt` approves the actual cumulative diff and
new tracker with no must-fix findings. Its initial incomplete review is not used as the sole approval:
the reviewer subsequently reads the actual exported diff, configuration, wrapper fixture and current
policy documentation. Two stale 100% diagnostic messages are corrected to 95% and protected by the
existing ignore-guard failure case. The actual UTC clock reports **2026-11-12**, explaining the
tracker date despite the session's earlier static date. The final tracker/index update records only
this completed diagnostic checkpoint and explicit hold; source/test proof is not relabeled a receipt.

The disposable verification repository is source-verified, has no commits and is removed after all
owned diagnostic executions settle. Bounded summaries, failed-run evidence and the review diff remain
private in the original task evidence directory. Successful temporary test scratch is cleaned; user
work, original task source and unrelated worktrees are preserved.

## Remaining integration and holds

The complete local gate, fresh all-source coverage percentages, commit, push, PR/merge, deployment
and live-data operations are **not performed** at this checkpoint. Instrumented selected execution
is diagnostic only and does not publish an acceptance receipt or authorize release.

## Latest-master integration and CI-feedback scope (2026-11-12)

The Owner requests rebase onto latest master and the three bounded CI-feedback improvements below,
then explicitly authorizes **commit and merge once completed**. This supersedes the earlier
pre-commit/full-CI hold for this integrated source slice. Required gates, independent review and
safe source-delivery controls remain mandatory; no deployment, image publication, live-data or
unrelated operational authority is granted.

The branch cleanly rebases from `a2cd4c1c` onto `c4fceafb32b1d33e80c39bd45fad1508e613c0b0`,
including the reviewed dashboard feedback delivery. All 16 non-index owned files remain byte-identical;
the generated project index integrates automatically. A private binary patch, file preimages and an
exactly identified safety stash preserve the original 17-file checkpoint. No unrelated stash or
worktree is changed. The current seven-file selected baseline passes **150 cases** after integration.

An initial pattern-selected diagnostic also discovered the parent's safety copies as extra test
files under ignored scratch. Those copies are relocated to owned worktree-private Git metadata,
outside test discovery; the explicit-path baseline then passes. This is a verification-artifact
placement error, not an application regression, and no test/configuration exclusion is added.

### Additional steps

- [x] Preserve the approved checkpoint, rebase onto latest master and establish focused baselines.
- [x] Add bounded advisory frontend-to-browser-journey mappings to the existing impact report.
- [x] Document the existing bounded visual-failure procedure without automatic alignment or baseline refresh.
- [x] Expose existing retained command timings through read-only gate status, without a new collector.
- [ ] Reconcile CLI integration, focused tests, applicable inventory contracts and independent review.
- [ ] Pass the exact integrated full gate and complete authorized source commit, PR and merge.
- [ ] Retain delivery evidence, update the canonical tracker and clean only provably merged owned work.

One integration owner retains shared CLI projection, documentation and source-delivery ownership.
Independent writers own the impact/advisory helper and gate-status/timing reader respectively;
their write scopes do not overlap. A later bounded shared-CLI lane integrates their closed projections.
The complete gate runs once for the integrated candidate, not once per advisory/reporting foundation.

Frontend mapping remains advisory: known source/test-contract families suggest existing focused
browser commands, while unmatched impact and mapping incompleteness stay explicit. No advisory
changes gate selection or waives the complete browser/visual corpus. The visual playbook lives in
`docs/operations/testing.md` and links the existing invariance-checked style-guide capture helper.
Timing reporting reads the existing two retained summary slots only, distinguishing command-duration
sums from elapsed wall time and different/unknown candidates from genuinely comparable observations.
Hash/cache policy, worker limits, global deadlines, interrupted-run recovery, prompts/configuration,
new skills/agents/MCP permissions and new telemetry collection remain outside this amendment.

Full acceptance preparation is explicit and worktree-private. Only the owned checkout, `.husky` and
private Git-directory group-write bits are removed to satisfy canonical hook readiness; shared
ancestors and user configuration remain untouched. The pinned Node archive is copied privately and
existing verified optional lint binaries are supplied through supported setup arguments. Preparation
is not acceptance and never repairs receipts, weakens resource checks or changes runtime policy.

### Integrated focused evidence before the complete gate

Parent independently verifies the completed CLI/reporting selection: **166 passing cases across five
suites**. It includes **18 browser-impact cases** and **25 gate-status/timing cases**. Valid CLI output
round-trips through the closed projectors; malformed, accessor-backed, over-budget and tampered
advisories/history stay incomplete or unknown without changing current liveness, receipt or required
gate fields. Timing tests include a real retention-producer summary, foreign-owner rejection on an
otherwise mode-0600 file, stable read fences and byte-for-byte read-only CLI observations. The read-race
fixture mutates once, not repeatedly until the byte ceiling.

The existing public impact CLI is also run against the actual `a2cd4c1c` to `c4fceafb` upstream diff:
**65 changed paths** identify the registered Overview camera/monitor/composed, first-paint, Reports,
Timelapse, Trends and two visual journeys. It emits separate smoke/four-worker and visual/one-worker
commands. `authority:false`, incomplete selection, unassessed impact and the required complete gate
remain explicit. The registry's spec/config existence canary catches stale advisory targets early.

Zero-finding dead-code, size, complexity, architecture, coverage-ignore, local/hosted parity,
observation-write and resident-consumer checks pass without changing their budgets. The qualified
Node 22.22.1 toolset and canonical hooks verify ready. Doctor's individual prerequisites are ready;
its overall result remains conditional/nonpassing because quota visibility is unknown, even though
SSD capacity, inodes and exclusive admission pass. That unknown is disclosed, not converted to an
unlimited-quota claim or bypassed. The later full coordinator must decide its own resource admission.

One integrated source review and the exact complete local gate remain required; passing focused
results above do not establish acceptance or source-publication authority by themselves.

### First complete-gate attempt and bounded repairs

Independent pre-CI review approves tree `0f86fcd58117a0b470b9063aeb46b056bd80d980`; the parent
verifies the frozen patch/tree and reruns all **382 cases across 13 suites** successfully. The exact
complete-gate attempt then fails its Node `test` command, with no input drift and certain cleanup.
All other started commands pass; eight browser/visual commands are not started. No acceptance receipt,
commit, source publication, merge or deployment is established by this failed attempt.

The parent evaluates retained coverage with the actual policy checker: backend and reviewed glue
report 100% in every metric; expanded coverage reports 94.78% statements, 92.64% branches, 97.40%
functions and 96.44% lines. Every threshold passes. This eliminates coverage as the observed cause,
not the failed-test obligation. Retained command summaries and coverage do not preserve the exact
Jest failure, so a separately captured Node-stage diagnostic is necessary. That diagnostic reports
**1,179 passing suites, five failing suites, nine skipped suites; 21,641 passing and 29 failing cases**.
Its two native-delivery setup failures are not assumed to identify the controlled gate's failures.

Three failing Blue Whale static-audit suites share one proven cause: the approved four coverage
threshold changes in `package.json` change its bytes in five existing care-source inventories. The
parent's counterfactual reader restores only the original package bytes and reproduces all 15 old
reviewed tuples. Current bytes change only the v7–v11 `careContractDigest` fields. A five-line refresh
in `pilot-writer-dispositions-data.js` passes all three owning suites and receives independent delta
approval. Historical fixtures, inventories, test assertions and drift-rejection controls are unchanged.
This is a source-binding repair, not Blue Whale milestone advancement or native care qualification.

The direct native diagnostics initially reject an owned hook's group-write mode and the system Node
path. Restricting that hook's permissions leaves its bytes unchanged, but invalidates the prepared
manifest fingerprint; explicit supported toolset retirement/repreparation preserves the old toolset.
A further copied-fixture dependency-resolution failure remains under investigation. No provenance
check, dependency boundary, deadline, coverage requirement or full-gate obligation is relaxed to
obtain a passing diagnostic. The candidate remains active until those boundaries and the complete
gate are verified, followed by exact-head review and authorized source delivery.

The controlled native reproduction resolves both setup failures without a source or fixture patch:
**17 cases across two suites pass** in 95.896 seconds. It uses the candidate's real snapshot and
copied qualified dependencies, prepared Node, four-worker Jest, seed 42 and the runner's snapshot-local
Node-lane `TMPDIR`. The copied fixture then resolves its existing `acorn` dependency through the
snapshot tree, rather than an unrelated external scratch parent. Both snapshot source/dependencies
and recaptured origin remain unchanged; the owned process group terminates and cleanup is certain.
This selected diagnostic explicitly reports `fullRun:false`, `receiptPublished:false`, `authority:false`.
The missing dependency and interpreter errors from the direct runs were diagnostic-layout/provenance
differences, not established production defects. No `NODE_PATH`, dependency link, import rewrite,
fixture relaxation or new production runner mode is introduced.

### Passing source candidate and authorized recovery-planner repair

The authoritative direct entrypoint, `npm run ci:all -- --scratch-parent /home/keeper/.cache/gate-tmp`,
passes every required stage, including the complete browser and visual commands, on tree
`d640f910f5e94289187193b7212b4d406e4341d9`. Acceptance run
`3678735f-3a7b-4d11-9ad8-b1408c9edb93` has fingerprint
`64ffc17c8346cb621de23e3cffa10e60939bef24be634c093de91e07a56104b2`.
Commit `717e8546d50771e1871ac7e3704cdb6097c1ba9c` preserves that tree exactly. Independent
exact-head review approves it with no material findings; supported source inspection verifies the
receipt and the actual terminal reviewer message is packaged without altering its text.

The additional repaired gate attempt had still failed Node without retained case-level detail;
the unchanged candidate subsequently passes via the direct authoritative entrypoint. Its precise
transient failure remains unexplained. A separate CI-observability/flakiness follow-up is retained;
the passing run is not an assertion that earlier failures never happened.

The parent's 120-second shell timeout interrupts the supported source push before confirmation.
Operation `45b8aa9cb49a63ffaf059ac54e0d8972` retains durable intent and uncertain outcome; the
observed remote branch is absent, but effect/attribution remain unknown/unproven. No journal,
reservation, native evidence or remote ref is cleared or replayed. The accepted commit is preserved
on both the original local branch and successor `test/deterministic-synchronization-delivery`.

Authentic same-boot verification proves the interrupted owner, supervisor, registered groups and
coordinators terminated. Inert planning nevertheless refuses: its final comparison canonicalizes
the entire candidate, including observational `captureMetrics`. Real fractional timing values are
invalid in the integer-only recovery codec, and timings differ naturally between captures even when
all acceptance identity matches. The parent independently reproduces this mismatch without writes.

The Owner separately authorizes **only** the narrow planner repair and regression tests: exclude
`captureMetrics` from that final candidate comparison while preserving every other field and all
native, receipt, review, remote and approval checks. Canonical encoding is unchanged. The new source
requires fresh focused tests, independent review, the complete gate and exact-head review; the old
receipt must not be rebound to it. A valid plan will still require a **separate exact-operation Owner
approval** before any recovery push. No deployment, live-data or unrelated milestone hold is lifted.

The parent independently verifies the two-file repair: **40 operation-component tests** pass,
including varying fractional metrics and three final-capture authoritative-drift refusals. The
unchanged integer-only codec still refuses fractional authoritative values. Four focused operations,
policy, codec and review suites pass **209 cases**; hygiene, lint, complexity, size, dead-code and
project-documentation checks pass. A broader direct recovery-fixture selection aborts with an
unhandled recovery refusal outside the controlled snapshot; it is not counted as passing evidence
and is left for verification under the complete qualified gate. No production fixture or guard is
relaxed in response. New independent repair review and full-candidate acceptance remain required.

## Completed source delivery (2026-11-12)

The earlier unchecked steps and pending-review statements above describe historical checkpoints.
The following evidence closes the approved implementation and authorized repair without rewriting
those records:

- [x] Deterministic lifecycle contention and executor deadline proofs retain the original safety
  assertions and production deadlines. All existing tests are preserved.
- [x] Backend core/routes require 95% statements, branches, functions and lines. Glue, expanded Node,
  frontend, Python and vision policy tiers are unchanged.
- [x] Pinned-diff browser advisories, existing retained timing reporting and the bounded visual-failure
  playbook are delivered without collectors, gate-selection changes or screenshot-policy changes.
- [x] The five source-binding pins reflect only the proved package-policy byte transition; historical
  fixtures and rejection controls are retained. All 15 reviewed selection tuples remain valid.
- [x] The separately authorized planner repair excludes only top-level observational `captureMetrics`
  at the final candidate comparison. Every other field and all native, receipt, review, remote,
  approval and canonical-encoding checks remain enforced.
- [x] Fresh authoritative full CI passes on tree
  `27865f5cb0addccc0b69d076fbc6bc39d8a231d7`, including all Node, browser and visual commands.
  Run: `cbfc43cc-0c50-4dd7-b471-7a7ccc55c99d`.
  Fingerprint: `56bb9f9b9f86ff592d5515a39896582325b908740949d394a5b05c43b85b0654`.
- [x] Independent exact-head review approves commit
  `d3e2cb090b1538712439e3f69e1ee08e543e03f8` with no material findings. The actual terminal review
  message is preserved and packaged; supported source inspection verifies the acceptance binding.
- [x] Exact-operation Owner approval authorizes one successor push. Recovery operation
  `9a03f9768f102e08f8440a6187c1be9f` verifies the reviewed remote head, consumes its one-use approval
  and releases its reservation with certain cleanup. The predecessor's unknown outcome/attribution
  and original evidence remain unchanged; it is neither replayed nor relabeled successful.
- [x] PR #1077 merges as
  `ae2c52cdfed1043c792137fc3f96d0abb79c5f68`, whose tree exactly equals the accepted tree above.
  The supported merge verifies no base movement and no release-handoff block. Native qualification
  evidence is exported before advancing the originating comparison ref.

The repository's private GitHub plan reports branch protection unavailable (HTTP 403); no hosted
checks are returned for this PR. The established `local-independent-v1` policy is explicitly selected
with actual independent review and Owner assurance. This is operator-only enforcement, not a claim
of GitHub approval, CODEOWNERS enforcement or passing inaccessible checks.

One stale runtime lease from the interrupted push is archived only after explicit Owner approval,
inode/content checks and authentic same-boot proof that its coordinator and all registered processes
terminated. Source reservations, journals and native evidence are not cleared or edited. No automatic
reclamation policy is introduced. Cleanup preserves unrelated work and any unmerged/uncertain local
checkpoint; only clean worktrees and provably merged branch refs are eligible for removal.

The unexplained earlier Node failures and missing bounded Jest failure detail remain a separately
recorded CI-observability/flakiness follow-up, not unfinished feature scope or permission to relax a
gate. Documentation closeout uses its explicitly selected, independently reviewed administrative
acceptance class; that evidence is not a new application full-gate receipt.

No deployment, image publication, live-data operation, configuration change or Blue Whale milestone
advancement is performed or authorized. This project's source deliverables are complete; all unrelated
operational and Owner-acceptance holds remain in force.
