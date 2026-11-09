# Pipeline diagnostics and measurement

## Owner-approved Jest VM performance setting

Jest receives `Object`, `Array`, `JSON` and `Math` through its documented
`sandboxInjectedGlobals` option. This avoids repeated sandbox-global proxy lookups; it does not
change the four-worker limit, existing test deadlines, assertions, source/hash freshness checks,
coverage requirements or native qualification. `Buffer` remains available through the normal Jest
global: injecting it as a CommonJS wrapper parameter conflicts with `readable-stream`'s own lexical
declaration. The Owner approved excluding `Buffer` after the first integrated run exposed this
incompatibility. The earlier five-name diagnostic comparison passed all 87 selected v2 unit cases,
but did not exercise archive imports. Exact integrated acceptance remains required; neither that
comparison nor the configuration correction alone is a full-run receipt.

The Owner approved an explicit 15-second framework deadline for the fixture-backed v2 core
integration class: non-native cases constructing `makeFixture` and exercising the production
validator or verifier. The class includes the paired-validation case, superseding its earlier
10-second approval. Use explicit per-test arguments, not a suite/global timeout or a new wrapper.
Real Git/index capture, private records, child settlement, both fresh validations, first-evidence
immutability and every safety assertion remain. The pure classifier stays at five seconds; both
actual native controls stay at 300 seconds. The Owner separately approved the same explicit 15-second budget
for 30 fixture-backed restore integration declarations using real temporary files, ZIP buffers,
in-process HTTP and lifecycle locks. Its phase-observer and two preference-validation unit
declarations remain at five seconds. No global timeout, wrapper or test-body change is introduced.

After later full-corpus failures, the Owner requests reasonable integration-test headroom rather
than flaky default deadlines. The explicit 15-second class also covers `delivery-admin-lineage`
(7 declarations / 10 cases) and `backup-recovery-capture-safety` (3 declarations / 4 cases).
The four `server-invitations` declarations use 30 seconds after the controlled cohort's cold
first-server case exhausts 15 seconds. These classes exercise real Git/private journals and child
settlement, SQLite snapshot/capture/cleanup, or full-server HTTP and authentication workflows.
Their original five-second limits were framework defaults, not asserted
product latency requirements. Preserve every body, table, assertion, setup, cleanup and existing
50 ms deferred-delivery wait; this approval does not authorize an unrelated lifecycle rewrite.

The eight declarations in `blue-whale-bw-c20-durable-native-evidence` also use the explicit
15-second fixture-backed class. They perform real temporary-file/native-database work, including
complete scale-16 multiprocess and SIGKILL evidence workflows even when the final assertion tests
a public summary. This is not the full qualification matrix, and its production operation budgets,
privacy assertions, blocked/held dispositions and source qualification rules remain unchanged.

All other suites and all production lifetime, token-expiry, boot, clock, ownership, lock and
execution budgets remain unchanged.

This classification is independent of host I/O pressure and does not establish that 15 seconds
is sufficient under contention. Exact affected validation, bounded repeats and integrated
acceptance remain mandatory; no failed or unfinished case is accepted by increasing a deadline.

This contract extends [existing delivery diagnostics](delivery-diagnostics.md), not its authority.
Execution history and acceptance belong in the [project tracker](../projects/project-pipeline-strengthening.md).

## Producer-attested failures

Diagnoses originate where a failure is known: local image inspection, final SQLite revalidation
inside the fixed child probe, or a trusted failing closeout command. Preserve the primary exception,
nonzero status, safety predicate, budget and cleanup ordering. A parent catch cannot reconstruct
a semantic cause that the child discarded.

Retain one small, closed record containing fixed domain/stage/cause fields, trusted current
run/operation provenance and independently established cleanup certainty. Manifest command identity
and bounded status/exit/signal fields may accompany a command failure. No raw message, stack,
environment, argv, private path, source excerpt, care record or credential is diagnostic evidence.

Unknown is the default. Generic Docker failure does not prove local image absence. A textual Node
fatal signature is an advisory runtime observation, not producer-attested cause, settlement proof
or mutation authority. Cleanup is confirmed only after the relevant owners/finalizers settle.

Worker and CLI projection validate the additive record strictly. Malformed, accessor-backed,
oversized, unsupported or contradictory input never leaks through as arbitrary metadata. Diagnostic
retention failure does not restore acceptance or obscure cleanup uncertainty. Existing public
failure codes and failed exit behavior remain valid compatibility boundaries.

## Execution-envelope preflight

Controlled reproducers must establish the exact entrypoint, source/candidate identity, qualified
runtime and verified root/origin routing before expensive execution. Coordinator-owned Python and
profile bindings are verified, not inherited or fabricated. Test admitted, absent and invalid
bindings through the actual native boundary.

`snapshotEnvironment()` alone does not establish parity with `runSnapshotProcess()`. Ordinary
readiness also does not prove a separately constructed diagnostic runner uses the same envelope.
Missing prerequisites must produce a bounded early refusal, not an expensive misleading replay.

The explicit programmatic preflight validates execution-path structure and source/binding consistency.
It expects a currently qualified candidate from the existing toolset capture; it does not requalify
tool contents or turn caller-supplied digests into acceptance. Supported npm/npx aliases retain their
exact prepared layout, protected target and identity checks. Its observation remains non-authorizing.

No transport redesign, second recovery controller, monitor, memory-limit adjustment or duplicated
main-thread fixture repair is part of this work.

## Measurement boundaries

Measure source-before/source-after inspection, tool discovery, preliminary fingerprinting, native
closure discovery, combined fingerprinting and administrative recapture. Report repeated inspections
separately from unique logical content accounting. Keep actual byte reads and both drift fences.

For native execution, separate observable startup, body completion/refusal, coverage handling and
reporting. Name the boundary actually observed. An aggregate post-body interval is not automatically
coverage transformation; unsupported interior phases remain explicitly unobserved.

Use bounded fixed labels, numeric units and monotonic duration observations. Measurements do not
enter candidate fingerprints, acceptance digests or receipt policy, while the instrumentation source
itself remains part of the verified execution closure. Measurement cannot change the primary failure,
extend a deadline, bypass a fence or turn uncertain cleanup into success.

## Reuse and guidance holds

No metadata-only cache is admitted: restored inode/mtime/size metadata cannot conceal changed bytes.
Future reuse needs a qualified, actually immutable generation with initial byte verification and
invalidation on replacement, retirement, seal or lifetime loss. Mutable source/config/environment,
availability, review and authorization remain freshly checked.

Inspect the final composed agent prompt before proposing any guidance edit. Retain the authoritative
external-worktree and native lifecycle/ownership rules; remove only demonstrated contradictory copies.
User-owned prompt/config edits require separate consent. Bundled packages, model/provider ordering,
budgets, cooldowns, permissions and safety pauses remain unchanged.
