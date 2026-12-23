---
project: "Agent Enablement"
description: "Reliable agent worktrees, validation concurrency, continuation, and repository guidance."
status: active
availability: "not-applicable"
availability_note: "Agent worktree and validation-process engineering history, not an application capability."
current: "CI admission: verify complete long command lines before acquisition and after release. Stock Dagu v2.31.1 pin merged in #99."
next: "Verify the installed Dagu v2.31.1 pin before idle checkout sync and parity checks. Older pins still require separately authorized migration. Keep capacity one."
updated: "2026-12-23"
---

# Project Agent Enablement — Execution Tracker

## Outcome

Make Gaia Terrarium Tracker reliable for parallel agent sessions without weakening validation or
imposing agent-specific workflow requirements on external contributors. The approved destination
combines supported external worktrees, bounded validation admission, automatic continuation,
truthful developer commands, and concise authoritative guidance.

AE-01 is delivered. The 2026-11-26 authorization covered **AE-02 source and disposable
verification only**; it initially deferred live activation and AE-03–07. Later decisions follow.

## CI admission with long command lines (2026-12-23)

One diagnostic was refused before acquisition. Two others finished both Node commands but
could not confirm idle admission after releasing the lease. All three remained uncredited.
The scanner applied an 8 KiB limit to each same-UID process. Synthetic unrelated arguments
of 8,192 bytes passed, while 8,193, 12,288 and 15,360 bytes produced `unknown`.

The [process checks](../features/agent-validation-admission.md#heavy-run-process-checks) now
carry argument boundaries and existing heavy-command matches through bounded reads. Synthetic
fixtures cover acquisition, concurrent work, partial reads, interruption and retry, witnessed
peers and the queue worker's persisted cleanup outcome. The lease, capacity and host resource
requirements are unchanged. A second bounded read checks that the command stayed consistent.
Synthetic Linux children read only their own command lines through procfs. The scanner
accepts a terminated empty argument and requires separate evidence for zero bytes.

Merging the v2.31.1 pin does not confirm installation. A code-only service checkout update
requires an idle queue and a verified matching installed profile and binary. Otherwise the
[Dagu migration and restart procedure](../features/agent-validation-admission.md#crash-recovery-reboot-fencing-and-host-service-boundaries)
remains pending under separate operator authorization.

## Stock Dagu v2.31.1 pin bump (2026-12-20)

Updated the pinned Linux x86-64 stock Dagu binary from v2.28.1 (`b8524bf3…`) to v2.31.1
(`07e58727492f9dbd74d545fd5091642c1ba3fd1067bdb5fb33bee015ec0f16a6`), verified against official
release `checksums.txt` (`883c77a5…`) and GitHub Sigstore build provenance attestation for
`dagu_2.31.1_linux_amd64.tar.gz`. Stock v2.31.1 includes
[Dagu PR #5311](https://github.com/dagucloud/dagu/pull/5311) fixing
[Dagu #5310](https://github.com/dagucloud/dagu/issues/5310) (stale SSE dashboards and inflated
elapsed duration on tab resume and server restart) as well as earlier v2.29+ run-refresh fixes
([Dagu #4388](https://github.com/dagucloud/dagu/issues/4388)).

- **Pin upgrade path preserved:** Shifted `PREVIOUS_PIN` to v2.28.1 (`b8524bf3…`) and `PIN` to
  v2.31.1 (`07e58727…`) in `scripts/local-ci/ae02/profile.js` so `profile-migrate` upgrades
  existing `builtin` v2.28.1 profiles atomically without altering credentials or `users/`.
- **Off-slot qualification:** Disposable read-only Chromium smoke against `/queues/ae-pilot`
  confirmed running/queued items visible with zero selection or dequeue controls (`run_dags: false`,
  `write_dags: false`). All three persistent queue `bwrap` modes (`fifo` including real-binary
  v2.28.1 → v2.31.1 `profile-migrate` pin upgrade and HTTP 401/403 checks, `cancel-stop`, and
  `crash-reboot`) and all three AE-03 `bwrap` modes (`success`, `stop`, and `cancel`) passed
  against verified stock v2.31.1.
- **Cutover sequence:** Live `gaia-ci-queue.service` stays untouched until the pin-bump PR passes
  `npm run ci:all` and merges, after which `serviceCheckout` advances to `master` and
  `profile-migrate --apply` + `profile-verify` perform the verified v2.31.1 cutover.

## Stock Dagu v2.28.1 pin bump (2026-12-10)

Updated the pinned Linux x86-64 stock Dagu binary from v2.27.0 (`d8e319e1…`) to v2.28.1
(`b8524bf3e428d87f265da9303038d4de3b3ad544223e905cf49025d4a5b2ddbc`), verified against official
release `checksums.txt` and GitHub build provenance attestation for `dagu_2.28.1_linux_amd64.tar.gz`.
Stock v2.28.1 includes [Dagu PR #4242](https://github.com/dagucloud/dagu/pull/4242) fixing
[Dagu #4241](https://github.com/dagucloud/dagu/issues/4241).

- **Safe existing-profile cutover (`profile-migrate`):** Added `scripts/local-ci/queue/pin-upgrade.js`
  so `profile-migrate` upgrades an existing `builtin` v2.27.0 profile's pinned `sha256` to v2.28.1
  under the same idle-store, stopped-daemon, `/proc`-clear, port-guard, checkout-parity, and
  `loadProfile` checks without modifying credentials or `users/`.
- **Off-slot qualification:** Disposable Chromium smokes in `bwrap` passed Basic Auth read-only and
  operator modes plus the persistent `auth.mode: builtin` viewer profile (`/login` → `/queues`:
  running and queued `ci-all` items visible, zero selection or dequeue controls, authenticated
  per-run dequeue HTTP 403) against stock v2.28.1. All three persistent queue `bwrap` modes
  (`fifo` including v2.27.0-pinned Basic → Builtin migration, real-binary `profile-migrate` pin
  upgrade with Dekker startup-inhibition race, and unmapped-UID-adjusted `bwrap` toolset preflight;
  `cancel-stop`; `crash-reboot`) and all three AE-03 `bwrap` modes (`success`, `stop`, `cancel`)
  passed against stock v2.28.1.
- **Live hold preserved:** No live `gaia-ci-queue.service` binary replacement or service restart
  ran during preparation; host binary cutover requires separate just-in-time Owner approval after
  merge.
- **2026-12-10 source merge:** PR #33 (`57a8c61`) merged to master; full-gate run `ea3b299e`,
  native run `6dc08adf-9326-41d0-b0bb-b10cc04806c9`, passed all 44 commands. Live host cutover
  and restart remain held for separate just-in-time Owner approval; capacity stays one.
- **2026-12-11 live host verification and service checkout sync:** Verified `gaia-ci-queue.service`
  is active on stock Dagu v2.28.1 (`b8524bf3e428d87f265da9303038d4de3b3ad544223e905cf49025d4a5b2ddbc`,
  started 2026-12-10 with `dagu.v2.27.0.bak` rollback retained, `profile-verify` green, and
  `profile-migrate` reporting `alreadyMigrated: true`). With the queue idle and admission clear,
  advanced the dedicated `serviceCheckout` from `57a8c61` to `febec17` (activating PR #37's
  `reconcile.js` hardening and updated Oxc musl pins in `toolset-native.js`) without restarting
  `gaia-ci-queue.service`; `profile-verify` and `checkCoordinatorParity` both passed (`ok: true`).
  Live capacity remains strictly one.

## Persistent capacity-1 Dagu queue (2026-12-06)

PR #1183 merged the off-slot AE-05 capacity-two qualification harness (`1260e76d`); live capacity-two
trials remain paused pending primary CI host RAM upgrade and secondary runner review.

To eliminate manual LLM slot traffic-copping while keeping live capacity strictly at one, the Owner
signed off on a minimal persistent capacity-1 stock Dagu v2.27.0 queue (`scripts/local-ci/queue/`)
using Gaia's private `<git-common>/gaia-ci-queue-v1/` store as sole authority:

- **Locked design choices:** Full queued operation scope (`validate`, `toolset-prepare`, and
  single-ticket `prepare-and-validate`); crash-block holds queued FIFO successors intact until
  explicit `reconcile --apply [--quarantine-lease]`; fresh native runs by default (`force: true`,
  opt-in `--allow-reuse`); planned post-merge host layout uses a dedicated clean `master` service
  worktree, operator-copied verified stock Dagu v2.27.0 in a private operator binary directory,
  private NVMe scratch, a loopback port, and an optional tailnet-only HTTPS serve endpoint
  (activated only on separate just-in-time Owner approval after merge; keep host-specific paths and
  tailnet addresses in private operator configuration).
- **Invariants preserved:** Zero edits to `lib/source-ownership.js` or `package.json` (frozen
  `careContractDigest` intact), zero edits to `ae02/`, `ae03/`, `ae05/`, and `<git-common>/ae03-dagu-v1`
  untouched. In-process `ensureFullGate()` and `prepareToolset()` (under `acquireHeavyRunLease()`
  and scoped `umask 077`) preserve 180s graceful `SIGTERM` teardown, worktree `node_modules`
  compatibility, and exact lease PID ownership.
- **Off-slot verification:** 16 focused Jest suites (368 tests, including all 6 queue suites,
  `source-ownership`, `blue-whale-bw-c20-babylon-source-descendant`, AE-02/AE-03, and doc gates),
  ESLint, `check:test-hygiene`, `check:file-size`, `check:complexity`, `check:architecture`,
  `check:evergreen-rename`, `check:docs-size`, `check:project-docs`, and `markdownlint-cli2` all
  passed. Isolated `bwrap` disposable qualification against pinned stock Dagu v2.27.0 passed all
  three modes (`fifo`, `cancel-stop`, `crash-reboot`), including HTTP 401 enforcement on
  unauthenticated/wrong-password requests, HTTP 403 refusal of authenticated dequeue, create, start,
  and enqueue API mutations, non-overlapping cap-1 execution across linked worktrees, `umask 077`
  toolset preparation, `wait` stale-base auto-cancel, clean `stop` lease release, crash-block hold +
  serialized `reconcile --apply --quarantine-lease`, and reboot fencing without replay. No real
  `ci:all`, host service installation, or `tailscale serve` change ran off-slot.
  See the [persistent queue contract](../features/agent-validation-admission.md#persistent-capacity-1-validation-queue).

## Live AE-03 proof and AE-05 implementation

The capacity-one AE-03 run for PR #1177
passed all 43 native commands in 72.93 minutes. Request `16f743f1…` produced native receipt
`1c5c678f-10b3-412c-abed-6b82e1464d24`; the coordinator confirmed dispatcher, lease and scratch
settlement. The candidate merged as `941619787414e149a8d8e54f661c9c352a5a24fe`.
This proves the one-shot dispatch, not sustained enrollment or capacity two.

The Owner approved the AE-05 qualification work; this phase owns only off-slot implementation and
disposable checks. Keep the ordinary default at one. Pairing must use one runner: a run per host is
not a same-host capacity test. Reported primary CI host headroom dropped from 20.5 GiB idle to
6.9 GiB available RAM and zero free of 10 GiB swap in one gate. Do not admit overlap based on that
observation. Measure comparable serial runs first, qualify actual disk quota and cgroup custody,
and use a secondary runner host only if independently qualified under the same gates. No capacity change,
system configuration change, source operation or deployment follows from the off-slot phase.

For three matched comparisons, use two different reviewed, eligible workloads with the same slot
assignments in serial and paired arms. Count only fresh, first-attempt gates, measured overlap,
unchanged candidate and live base, clean resources and confirmed settlement. Each paired makespan
must be at most 85% of the matched serial result. Keep the failed attempts visible and drain to
capacity one. See the [AE-05 contract](../features/agent-validation-admission.md#ae-05-qualification-window).

## AE-03 standalone pilot (2026-11-27)

AE-02 source merged via [#1138](https://github.com/mv2sa/terrarium-tracker/pull/1138) at
`3eeeb6692a2ec4d1069313a73c5b3d82e0d0c3d3`. The Owner authorized local implementation of the
first AE-03 slice. Its single observable result is one fresh native full gate dispatched by
stock Dagu for a coordinator-approved, exact ready candidate. The existing managed queue is
manual and remains the coordinator's responsibility. The native gate and lease remain unchanged.

| Slice | State | Acceptance |
| --- | --- | --- |
| AE-03 standalone pilot | Focused and disposable qualification; independent review approved; no live authorization | Exact full gate for the implementation still needs a coordinator slot. The later one-shot activation needs a separate grant and exact native receipt, cleanup, and manual rollback proof. |

Read-only independent re-review accepted the namespace binding, monotonic confirmation wait,
preclaim cancellation, and graceful stop changes. Stock Dagu v2.27.0 was checksum- and
attestation-verified. The disposable success, stop, and cancel scenarios passed with one inert
effect on success, confirmed inert worker settlement on stop, and API 403 plus exact local
dequeue on cancel. No real gate, host lease, or fresh History UI rendering was exercised.

The first ordinary AE-03 gate (`e5873b48`) stopped at the EV-04 structure check: 18 commands
passed, one failed, and 24 did not start. It settled cleanly without a receipt. The correction
inventories the four retained name references without changing the checker or the trusted
repository identity. A fresh exact gate must qualify the corrected tree on the current base.

Pre-push, standalone coverage, toolset lifecycle, broader enrollment, retries, source operations,
deployment, and AE-04–07 remain out of this slice. C12, Keeper, and unrelated holds are unchanged.
See the [pilot contract](../features/agent-validation-admission.md#one-shot-standalone-gate-pilot)
for evidence and the handoff boundary.

## AE-02 delivery follow-up (2026-11-27)

[Dagu PR #4242](https://github.com/dagucloud/dagu/pull/4242) passed hosted frontend CI and
merged upstream. The fix is not in v2.27.0. Continue using stock Workflow History for disposable
monitoring until a release with the fix passes the Queues smoke.

The first exact Gaia gate failed in a native project-closeout fixture after its six nested
commands passed; the failure did not reproduce in isolation. The separately authorized full
gate passed all 43 commands on the original AE-02 tree. Exact independent delivery review then
found test fixtures that required an OpenCode temporary directory, an expired-predecessor
case that could strand a detached request, and insufficient validation of the worker checkout's
parent directories. Correcting these requires a fresh exact-candidate receipt. The prior receipt
does not cover the corrections. No live operation is authorized.

## AE-02 execution brief (2026-11-26)

The stock Dagu v2.27.0 disposable pilot passed 11 checks at capacity one after independent review
and correction, including normal FIFO/no overlap, exact-ID cancellation without disturbing another
waiter, watcher reattachment after a clean service restart, authenticated read and refusal of eight
mutations, and existing native lease behavior on a private fixture path. It did not run a full gate,
exercise the live lease, prove strict ordering under damaged scheduler state, or test browser
rendering.

The Chromium smoke verified one running and one queued probe on stock Community Queues.
Queue detail still displays **Dequeue selected** and enables it after selecting a queued row,
despite both run and write permissions being off. The button was not clicked. The tagged
[batch action](https://github.com/dagucloud/dagu/blob/v2.27.0/ui/src/features/queues/hooks/useQueueBatchDequeue.ts)
calls exact-ID dequeue for each selection; the authenticated request returned HTTP 403 and
left the synthetic target queued. This is an unmet browser usability criterion, not an
observed mutation bypass. No Dagu patch or alternate UI is approved.

The follow-up confirmed that v2.27.0 is still the latest stable release and reproduced the failure
in Chromium with a fresh download matching the previously attested archive. Queue detail has no
supported setting to hide the controls, and the upstream default branch still renders them.
Tracked in [Dagu #4241](https://github.com/dagucloud/dagu/issues/4241). Retest a stock release
with the fix before returning to the Queues view.

Downgrading to v2.3.11 is not a workaround: its queue card exposes **Clear**, which dequeues jobs.
Stock v2.27.0 Workflow → History is the owner-approved interim monitor. Two disposable Chromium
runs showed the running and queued probe together, with no named job controls visible before or
after selecting either run. History abbreviates IDs to eight characters, so use the exact-ID CLI for
reattachment and FIFO position. It is not a queue overview. The owner approved History for
the interim probe-monitor criterion and a separate upstream fix for Queues. This does not
authorize full-gate execution, repository delivery, or live queue activation.

The owner authorized one stock Gaia full-gate invocation on the exact AE-02 candidate. Send the
coordinator that candidate's identity and wait for explicit handoff before starting. This
does not authorize a push, merge, live queue, or deployment. The separate upstream Dagu UI work
uses only disposable fixtures and does not take the Gaia lease.

[Dagu PR #4242](https://github.com/dagucloud/dagu/pull/4242) proposes hiding select and dequeue
controls when `run_dags` is off while keeping the run lists visible. Independent review,
the focused red/green regressions, UTC frontend suite (10,129 passes and six expected
failures), typecheck, build, and read-only/operator Chromium checks passed locally.
CodeRabbit reported no actionable comments. GitHub's upstream CI and Frontend CI runs
require maintainer action and did not run jobs. The candidate build is not a stock release
and is not used by AE-02.

AE-02 uses opt-in stock Dagu dispatch and its mutation-disabled local dashboard rather than building a
second scheduler or UI. Private Gaia Git-common records enforce the earliest unresolved request,
one confirmed admission, bounded wait, cancellation before start, and conservative recovery.
Gaia's existing native lease remains authoritative. Dagu can launch only a fixed, non-authorizing
probe; Dagu job status is never a gate receipt. The probe watcher can detach and reattach by
exact ID without resubmitting; that does not change the policy for later real validation.

The disposable adapter trial used the attested, SHA-256-pinned Dagu binary, two linked worktrees,
and private process, loopback, and `/tmp` namespaces. It observed shared FIFO positions,
targeted cancellation, exact-ID reattachment across a clean Dagu restart, and a probe completing
after the real readiness interval. A duplicate worker returned nonzero. In a synthetic fault,
the later unconfirmed dispatch refused without clearing the older ticket. No receipt was written.
Stock local `status` accepted the present exact ID and rejected a missing exact ID. An independent
clone had empty admission state and rejected the other repository's ID. A separate native process
held the isolated default lease and blocked a contender before releasing it; the worker's brief
lease itself was not directly observed. Independent re-review closed four findings covering FIFO
on lost confirmation, removal of HTTP from run confirmation, historical completion replay, and
invalid-profile reservation.
All 272 focused tests passed, including native admission, pre-push and gate fixture tests,
source ownership, and adapter regressions. This is not an exact-candidate full gate.

Normal `npm run ci:all` and pre-push remain available without Dagu. There is no deployment, live
queue enrollment, capacity increase, automatic retry, or OpenCode/OpenChamber change in AE-02.
The next separately authorized result is an opt-in standalone full gate with an exact receipt;
pre-push and other entrypoints are not part of the first real pilot.

## AE-01 execution brief (2026-10-12)

This delivery implements only **AE-01**. The remaining roadmap is durable but deferred; this
tracker does not authorize AE-02 or later work.

**Status:** AE-00 decisions are frozen and AE-01 is implemented in the intended destination state,
subject to focused checks, exact integrated full-gate acceptance, independent review, PR merge,
merged-tree verification, and safe cleanup. The project is paused after that delivery. No
application deployment or release is required because AE-01 changes repository tooling, tests,
documentation, and private user-level OMOS workflow only.

**Observable AE-01 outcome:** future agent lanes use a configured private, disk-backed external
worktree root. The parent checkout no longer crawls nested `.slim` package metadata, and a checkout
whose ancestor path contains `.slim/worktrees/` is not self-excluded by Jest. Existing nested lanes
remain with their owners and are not migrated automatically.

**Ownership:** one integration owner controls shared contracts, tracker/index updates, validation,
review, PR delivery, and cleanup. The repository candidate owns only the root-relative Jest defense,
focused regression, and routed documentation. Private host configuration owns the future external
worktree root. OpenCode and OpenChamber remain official and unmodified; no OMOS source fork is made.

## Approved decisions

- Project name: **Agent Enablement**.
- First-release coordination boundary: linked worktrees sharing one Git common directory.
- Required concurrency destination: two active heavy validations with a third queued.
- Repository default capacity: one; private host capacity two only after qualification.
- Strict FIFO; ordinary queue deadline two hours; five-minute waiting heartbeat.
- Attached commands wait for terminal results and wake their originating OpenChamber session.
- First admitted operations: full gate (including pre-push), standalone full Node coverage, and
  toolset preparation/retirement.
- Qualified platform: Linux x86_64. Capacity three, independent clones, unrelated host jobs, and
  arbitrary command scheduling are excluded from the first release.
- Running work is never paused. New admission waits for sixty seconds of acceptable measured
  pressure. Existing gate commands, workers, thresholds, timeouts, and visuals remain unchanged.
- One evidence-preserving retry is allowed only for objectively measured, allowlisted contention;
  it returns to the back of FIFO with a new two-hour deadline. Assertions, coverage shortfalls,
  visual diffs, candidate changes, and policy failures are never retried. Retried runs do not count
  toward capacity qualification.
- Capacity two requires three clean first-attempt paired full-gate trials and at least 15% lower
  paired makespan than matched sequential execution.
- Agent guidance has one authority with thin Copilot/OpenCode projections. Agent-only guidance
  checks are invoked by our flow, not imposed as blocking contributor CI.
- Public pull-request CI remains at the status quo; its decision belongs to public-release work.
  Privacy/license/history audits may proceed in parallel, but public cutover waits for AE stability.
- Incidental personal paths are prohibited; explicitly documented deployment defaults may remain
  until a separate migration parameterizes them.

## Milestone ledger

| Milestone | State | Deliverable and acceptance |
| --- | --- | --- |
| AE-00 Contract and evidence plan | Complete | Interview decisions, evidence path, exclusions, ownership, and estimates frozen in this tracker. |
| AE-01 External worktree and discovery hygiene | Complete in this delivery milestone; PR acceptance required | Private external root for future lanes; root-relative Jest test/module exclusions; real parent/lane discovery regression; corrected validation guidance. |
| AE-02 Admission core | Probe verified; interim History approved | Private Git-common FIFO guard with stock Dagu dispatch, capacity one, two-hour waits, cancellation, bounded history, CLI/JSON status, and fixed probe. Exact-candidate gate and live use remain on hold. |
| AE-03 Runner and candidate integration | One live standalone gate passed | #1177 proved the standalone one-shot path only. Pre-push, coverage, and toolset enrollment remain deferred. |
| AE-04 Continuation and recovery | Persistent cap-1 queue implemented off-slot; live activation held | Minimal persistent capacity-1 stock Dagu queue (`scripts/local-ci/queue/`), disposable `bwrap` qualification (`fifo`/`cancel-stop`/`crash-reboot`), crash-block hold + `reconcile`, and reboot fencing. Exact `ci:all`, PR merge, and separate post-merge host service activation remain pending. |
| AE-04 process admission follow-up | Synthetic checks; full acceptance pending | Verify long command lines without losing competing-run detection. Keep capacity one and verify coordinator parity after authorized synchronization. |
| AE-05 Capacity-two qualification | Harness merged (#1183); live trial paused | Slot-specific scratch/ports, pressure guard, descendant settlement, and three clean matched comparisons. Capacity-two trials remain paused until host RAM upgrade / runner review. |
| AE-06 Guidance and command ergonomics | Deferred; not authorized | Agent-invoked guidance check, verified source navigation, truthful aggregate lint, read-only doctor, and clarified path policy. |
| AE-07 Integrated closeout | Deferred; not authorized | Independent security/architecture review, exact gate, continuation trial, capacity-one rollback, public-project handoff, and cleanup. |

## AE-01 implementation contract

### Supported layout

- Future agent worktrees live under a private configured disk-backed root outside the repository.
- The root is canonical, caller-owned, mode `0700`, and has task-appropriate free space.
- Host paths and capacity settings remain private configuration, never committed examples.
- `/tmp/opencode` is usable only when verified disk-backed with sufficient capacity; a tmpfs is not
  authoritative validation storage.
- Existing `.slim` worktrees and stale local manifests remain user/session-owned.

### Jest discovery defense

- `testPathIgnorePatterns` excludes only `<rootDir>/.slim/`.
- `modulePathIgnorePatterns` excludes only `<rootDir>/.slim/` from module/package discovery.
- Parent discovery cannot index nested lane tests or duplicate package metadata.
- A checkout whose path contains `.slim/worktrees/` can still discover and run its own tests.
- The frozen package identity is read from `package.json` and remains unchanged.

### Focused evidence

```sh
npx jest --coverage=false --runInBand \
  tests/jest-worktree-discovery.test.js \
  tests/node-tests-wrapper.test.js \
  tests/check-project-docs.test.js \
  tests/check-docs-size.test.js
npm run check:docs-size
npm run check:project-docs
git diff --check
```

Focused evidence is diagnostic only. The exact integrated candidate still requires
`npm run ci:all`, independent review, delivery PR acceptance, and merged-tree verification.

## Deferred runner and continuation architecture

The original design below is retained for the runner and continuation contracts. AE-02 replaces
its custom scheduler with the stock Dagu dispatcher and private Gaia start guard above.

The deferred scheduler is an on-demand, file-backed coordinator under the canonical Git common
directory. It retains existing per-worktree receipts and locks beneath admission. Requests progress
through queued, pressure-waiting, candidate-checking, running, and explicit terminal states. Status
is human-readable plus stable JSON, redacts absolute paths by default, and retains bounded metadata
for seven days. The requester owns its worker process group; requester loss cancels the operation
and cannot publish success. A private capability lets full-gate child Node coverage consume the
parent lease without a generic environment bypass.

Candidate identity is captured lightly at submission and authoritatively at admission. A changed
candidate is rejected and deliberately resubmitted; duplicates queue normally and may reuse the
existing exact receipt when admitted. Toolset lifecycle consumes all capacity. External pressure
can delay admission but cannot stop backups or production services.

## Parallel work and public dependency

AE milestone PRs keep one integration owner for shared contracts, package scripts, tracker/index,
and final validation. Disjoint lanes may own tests, status rendering, pressure probes, or docs only
after interfaces freeze. Public privacy, history, asset, and licensing audits may run independently;
public contributor workflows and visibility cutover remain blocked until AE commands and guidance
stabilize.

## Exclusions and holds

- AE-02 live activation and AE-03 through AE-07 require new Owner authorization.
- Do not coordinate independent clones, unrelated repositories, backups, or arbitrary commands.
- Do not migrate current nested worktrees automatically.
- Do not modify OpenCode or OpenChamber, fork OMOS, change models, or pin host updates.
- Do not change application runtime, data, schema, UI, visual baselines, test thresholds, workers,
  or timeouts.
- Do not create an application release or deployment for AE-01.
- Public repository conversion, hosted PR CI, community policy, and capacity three are separate.

## Estimate retained for deferred work

Historical AE-01 estimate; current authorization follows the AE-02 execution brief.

The complete AE roadmap is estimated at 48–74 active agent hours plus 8–18 machine hours, with
7–12 days expected elapsed delivery under one integration owner. AE-01 is the only authorized
slice in this delivery; the estimate does not authorize the deferred milestones.
