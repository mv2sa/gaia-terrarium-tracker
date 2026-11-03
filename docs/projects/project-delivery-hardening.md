---
project: "Delivery Lifecycle Hardening"
description: "Durable source reconciliation, supervised execution and production-shaped delivery diagnostics."
status: complete
availability: "current"
availability_note: "Durable source reconciliation, foreground supervision and controlled preflight are merged; exact historical delivery evidence is retained."
current: "PR 1020 merged at 2ec8189f; retained exact-gate and terminal-review bindings match its verified source and squash-merge tree."
next: "Use the merged tooling; delivery-reliability improvements are tracked separately and do not alter this historical acceptance."
updated: "2026-11-03"
---

# Delivery Lifecycle Hardening

## Objective and approved boundaries

After an interrupted source command, the repository-owned CLI can identify the intended operation,
report authoritative remote observations and disclose uncertainty without resubmitting a write.
The Owner approved executing the discussed plan through independent review, exact local acceptance,
PR, merge, merged-tree verification and clean task-lane cleanup.

The selected defaults are a private Git-common source-operation store with an explicit external
directory override, and foreground supervised/cancellable execution. No daemon or detached job
service is approved. Worktree-independent records must survive feature branch and worktree removal.
Preserve the unrelated primary-checkout splash edit and other sessions' worktrees.

This is source-delivery infrastructure only. No live deployment, image publication, data/schema
migration, care/sensor/hardware/provider change, billing/visibility/protection change, global agent
configuration or model-routing edit is authorized. Existing operational holds remain unchanged.

## Fixed contracts

- Persist an operation ID and durable intent before every potentially remote source effect.
- Bind repository, refs, head/tree/base, original receipt/run/fingerprint and review evidence.
- Distinguish verified, not-observed, unknown and conflicting remote outcomes. Absence is not proof
  that an effect never happened; cancellation is not a remote rollback.
- Status/reconciliation are observational: no remote writes, automatic replay, receipt publication,
  fresh authorization or silent journal/lock repair. Historical evidence is not reusable authority.
- Scope locks span worktrees and prevent a new operation ID bypassing unfinished intent. Validate
  ownership using boot/PID/start identity and tokens, not timestamps alone. Unsafe paths, malformed
  schemas, unsafe persistence and store exhaustion refuse effects; never prune unresolved records.
- An explicit fresh mutating command may supersede a pending merge via `--after-operation`, only
  with new authorization, exact positive historical merge proof and confirmed owner/group
  termination. Transfer one authoritative reservation atomically under the common guard; retain
  immutable handoff evidence and original unknown bytes. No implicit unlock, replay or force-clear;
  push/PR desired-state-only observations do not qualify. Reconciliation remains zero-write.
- Reconciliation works without the old feature checkout or a clean current candidate. Merge proofs
  retain exact immutable merged commit/tree/parent evidence even if the branch is deleted or the
  current base advances. Preserve the strict handoff guard and expose remote effects honestly.
- Worker protocol rejection is permanent, including three or more duplicate results. Wait for
  drained close and code/result agreement. Cleanup claims require observed termination.
- Cancellation must cover owned descendants and nested detached snapshot groups, including Git
  hook execution. Prove this boundary before choosing the implementation; no broad runner rewrite.
- Keep one terminal JSON stdout object. Progress uses bounded fixed-phase stderr events and
  monotonic timings, never raw arguments, errors, environment values, credentials or private paths.
- Keep caller deadlines, runtime budgets and the existing five-minute Owner assurance distinct.
  Choose conservative runtime limits from measurements, not the earlier external 120-second limit.
- Preflight uses controlled snapshot/toolset, real receipt tokens/verifiers, Babel instrumentation,
  checkout-local TMPDIR and deterministic capacity inputs. It never provisions or grants acceptance,
  and must leave an existing full-gate receipt unchanged on success, failure or cancellation.
- Reuse durable atomic writes and existing coordinator/snapshot cancellation. Preserve canonical
  command serialization, exact fingerprints, required approvals/checks and all blocking gates.
- Register exact subprocess inventory changes. Any byte-binding refresh needs a reviewed cause,
  exact old/new mapping and preserved negative canaries, never automatic evidence blessing.

## Steps

- [x] Freeze contracts and prove cancellation ownership with isolated real child processes.
- [x] Implement private operation records, bounded status and read-only reconciliation.
- [x] Implement foreground supervision, cancellation, permanent protocol failure and safe timings.
- [x] Integrate durable source mutations and shared authoritative postchecks.
- [x] Add controlled diagnostic preflight with real receipt and instrumentation boundaries.
- [x] Reconcile focused failure-injection evidence and independent security/integration review.
- [x] Deliver the frozen exact-gated candidate, verify the merge and clean the owned lane safely.

## Ownership and evidence

One integration owner owns source mutation wiring, shared CLI/coordinator composition, inventory,
documentation and final acceptance. Disjoint journal/reconciliation, supervisor and preflight lanes
may proceed only after shared contracts are frozen; no overlapping writers on composition files.

Use synthetic repositories, isolated processes and loopback transport for kill-point evidence. Test
before-intent, after-intent, lost-response, malformed/stale records, concurrent worktrees, remote
403/404 ambiguity, base/tree drift, deleted source refs and current receipt expiry. Reconciliation
must not replay a write or promote old acceptance. Test process descendants, delayed IPC, missing
and duplicate results, parent death, deadlines and cleanup failure without a real remote mutation.

Run focused checks during implementation, including coverage-enabled fixture checks before the
expensive final gate. Run the authoritative full gate on the final staged candidate with unchanged
thresholds and all visual commands. Retain final-head review, actual receipt/run/tree and independent
merged-SHA/tree/parent verification outside disposable worktree metadata. No focused result or
specialist summary substitutes for that acceptance.

## Execution evidence

- Baseline: isolated branch starts from the merged turnkey-delivery commit; the primary splash edit
  remains in its original checkout, with an external preservation fingerprint.
- Architecture and preflight research are read-only; implementation and acceptance are pending.
- Independent architecture decisions froze the read-only reconciliation boundary, explicit
  merge-only successor admission and nested process-group supervision requirements. The parent
  passed the 187-test baseline and verified prepared-toolset readiness plus stable Python startup
  fingerprints at optimization levels 0/1/2. An interrupted preparation was retained and recovered
  only after proving its recorded lifecycle owner was no longer alive.
- Journal revision-two focused acceptance passed 72 tests independently; explicit successor
  admission is still in progress. Preflight coordinator/profile and real instrumented-diagnostic
  acceptance passed 92 tests independently; CLI/runner integration and whole-profile evidence are
  still pending. These are bounded lane results, not final delivery or full-gate acceptance.
- Successor admission and handoff acceptance passed 186 tests independently, including atomic
  reservation-transfer faults and preserved predecessor bytes. The process lane passed 130 tests
  independently, including real temporary Git pre-push hooks and detached descendants. Fixed
  preflight runtime wiring subsequently passed 167 focused tests independently. Source mutation
  integration, trusted retained supervisor binding, actual whole-profile execution, integrated
  review and final full-gate acceptance remain outstanding.
- Trusted supervision storage and binding acceptance passed 202 tests independently. A bounded
  independent security review approved the stable journal, reconciliation, supervision and retained
  evidence sources with no material findings; the parent separately ran its selected 154-test
  path successfully. Active source/CLI composition was excluded from that approval, so integrated
  review and exact full-gate acceptance remain required.
- Execution ownership now registers seven exact new subprocess boundaries and five operational
  scan targets; 38 inventory tests pass independently. The ownership catalog is transitively
  byte-bound by five historical care selections. Independent review reproduced the old digests
  using HEAD's catalog, confirmed only the catalog changed in those closures, and approved only
  the following care-digest refresh. All other fields, selections, feature flags and rejection
  canaries remain unchanged; both focused positive/negative binding tests pass independently.
  Reviewed catalog SHA-256: `3d7c0ed7bcc683b482daf581f01497f193ce54d414ac2caf550c20ba1d44023d`.

### Reviewed catalog-only binding refresh

- `v7`, old: `7a1bb7883c2ff5cb08b981949d1876c84d5e114e4e18ac3a22707a28c579fc39`
  new: `143cc201a0f8506b815274a6abd84e9cbd85977dce1d0688763ef48d0432e246`.
- `v8`, old: `7e33df9b488aa10f6f0ae50674d445c9f8d63a7888f71d0d03ace82814373075`
  new: `5ba7e5f3411b506bc8cfb0740568685f7ae408a9a0edebe95c1be6da0dc6a6c1`.
- `v9`, old: `07071765366b7f37203d2d0bdb0d5ff0d3d05f32a8566e5ff5c28c4288a7715b`
  new: `3aa0bfce029a47034574d6c7e3d94cee9a90db3b05d7115726e955585fa135e2`.
- `v10`, old: `96ab6ae5ae0a8b797218b055e3a0f45cb95b9dc64527be0dc673b729a0b9656d`
  new: `8a21dcdbd2aefba19b87b3dbe028c3b0ecaaec9409b99ac66b4086a5f06a9baa`.
- `v11_weight_preference`, old: `e92fb909c6cc371b1b2dca8d1cfe46bdc9230e6cc3eeb98979b30539be1e0395`
  new: `a182a0a32b0142b31c9a36179f1a71b5f50773441c5436f180d99c4d8fd37477`.

### Integrated security corrections

The integrated review required private API values to leave subprocess argv and public historical
commands to stop allocating even ephemeral supervision sockets. API writes now use bounded JSON
stdin; native tests cover a full 1 MiB worst-escaped body. Status/reconcile use the non-creating
source path, tested through the actual public entrypoint with filesystem mutation and socket
creation forbidden. The parent independently passed 188 transport/source tests and 86 public
observation/process tests. The final integrated re-review and staged diagnostic are pending.

### Production-shaped qualification

The integrated re-review approved both security corrections with no remaining material findings.
Controlled preflight initially exposed Unix socket path-length limits under checkout-local scratch;
the reviewed correction confines only tiny control sockets to a validated short private location.
The parent independently passed the 82-test correction path and the actual supervised preflight
in 116.15 seconds, with snapshot/origin verification and owned cleanup complete. No full-run receipt
was published. Test-only event-driven waits subsequently removed six new hygiene findings while
preserving all 246 inherited findings; the parent independently passed hygiene and 163 focused
native-process/handoff tests. Production code is frozen for final authoritative acceptance.

## Reconciled delivery evidence (2026-11-03)

The earlier pending frontmatter was stale. GitHub confirms PR 1020 merged on 2026-10-31 as
`2ec8189fb8d3a51a59efb44689001d70d0b740ef`. Local immutable objects independently confirm that
its one parent is `ce6d8a4099fd235d3f5d9714567dcb4590cd258e` and its tree
`b537838880a883273233dbc9a5647eba6b269ff2` equals reviewed source head
`2f07bf27a029894b2adc678c41885e0824da09af` exactly.

The retained private delivery summary and terminal independent-review artifact agree on full-gate
run `d4bf0122-c598-4c3f-8897-268cdaac885a`, fingerprint
`cb3e60f5bee5eb2d85e1bd936689cd5d7756c3906632392a99f441551553b3c0`, that exact head/tree/base,
and terminal approval. Rehashing the actual artifact reproduces descriptor digest
`a4dff2e7122b08f058f6724d5bfa5499300aa2429f3ff452ddc53c5332a7acd0`. The PR's retained
verification record reports all 42 then-current commands passed; this is historical acceptance,
not a receipt for later source changes or a statement that the current manifest still has 42 commands.

The owned feature worktree and branch are absent from the current worktree/branch inventory.
The primary checkout's unrelated splash-test bytes still match the preserved delivery fingerprint.
No old operation was replayed, no acceptance receipt was edited or republished, and no application
deployment was performed to reconcile this documentation.
