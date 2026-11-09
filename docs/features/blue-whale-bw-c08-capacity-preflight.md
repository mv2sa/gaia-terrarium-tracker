# Blue Whale BW-C08 selective export capacity preflight and growing quotas

## Overview

Work package BW-C08 introduces non-destructive filesystem capacity assessment (`statfs`) and
preflight validation for the selective-v2 backup export pipeline, paired with regression
handling for growing size quotas.

This delivery slice is strictly bounded to selective-v2 export staging and archiving. Integration
with legacy v1 export, protected resident profiles, restore staging/apply pipelines, secondary
storage destinations (BW-C09), and storage health dashboard UX (BW-C11) is deferred to follow-up
milestones.

## Capacity preflight and advisory policy

The capacity preflight policy adheres strictly to Owner-selected principles:

1. **Advisory states for unverified or estimated metrics**: Unavailable `statfs` metrics, permission
   anomalies, unmodeled demand estimates, and provisional ancestor measurements are treated as
   explicit advisory states (`status: 'unknown'` or `status: 'advisory'`). They inform operators
   without preemptively halting exports.
2. **Demonstrable insufficiency gating**: Only demonstrable space exhaustion blocks an export phase
   with `BACKUP_EXPORT_DISK_FULL`. In this initial slice, preflight gating blocks only when verified
   available space is demonstrably insufficient for nonempty upcoming output (specifically, zero
   available bytes when output is non-empty). Broad metadata estimate shortfalls do not block
   execution.
3. **No arbitrary reserve floors**: No arbitrary safety margins, percentage buffers, reserve floors,
   or override bypass flags are introduced. Quota limits are never widened.
4. **Separation of estimates from gating**: Demand estimates derived from plan metadata (such as
   unfiltered observation file sizes or catalog metadata) reflect raw source bytes rather than
   exact compressed output. An estimate shortfall (`available_bytes < estimate_bytes`) remains
   advisory and is never promoted to exact blocking.
5. **No sufficiency or zero-residue guarantees**: Passing preflight provides no guarantee against
   runtime disk exhaustion during write operations. Reactive `ENOSPC` detection and best-effort owned
   artifact cleanup remain the runtime safeguards against unexpected storage exhaustion. The system
   does not guarantee zero file residue after unhandled runtime exhaustion or cascade cleanup faults.

## Filesystem probing and exact metrics

Filesystem metrics are gathered dynamically each time a check runs, without mount caching:

- **Exact decimal-string bytes**: Available bytes are calculated using BigInt arithmetic
  (`bsize * bavail`) from Node.js `fs.statfsSync(path, { bigint: true })` and formatted as an
  exact decimal string in JSON. This prevents truncation or floating-point rounding beyond
  `Number.MAX_SAFE_INTEGER`.
- **Configured staging path only**: Probing targets only the exact configured export staging
   path (`BACKUP_EXPORT_STAGING_DIR` or its default sibling), or only its ancestors for a
   provisional missing-path measurement. It never substitutes an unrelated notes, working or temporary root.
- **Provisional ancestor resolution for missing targets**: If the configured staging directory
  does not yet exist (`ENOENT`), the preflight utility inspects verified existing parent
  directories. The resulting measurement is marked provisional (`provisional: true`,
  `destination_ready: false`) with an explanatory reason.
- **Strict fault boundaries**: Missing targets are the only condition permitted to probe
  ancestors. Permission errors (`EACCES`, `EPERM`), path component faults (`ENOTDIR`), or
  symbolic link faults (`ELOOP`) are never converted to healthy parent fallbacks; they report
  explicit error states. Existing regular file targets and symlinks to files report `not_a_directory`.
  Broken symlinks encountered during ancestor traversal immediately halt traversal with `symlink_fault`.
- **Redaction**: Raw host filesystem paths and runtime error messages are never serialized or
  exposed over HTTP.

## Phase execution checks

Capacity validation executes in two distinct phases against established directories:

1. **Scratch phase (`phase: 'scratch'`)**: Evaluates capacity on the export staging directory
   (`path.dirname(scratchDir)`) before creating the per-job scratch directory. Preflight failures
   prevent scratch directory creation, ensuring uncreated directories are never subject to cleanup.
   Pre-existing unowned scratch directories (`EEXIST`) remain intact and are never cleaned up.
2. **Archive phase (`phase: 'archive'`)**: Re-reads capacity on the archive staging directory
   (`path.dirname(tmpPath)`) immediately prior to writing the final ZIP archive, accounting for
   changing mounts or dynamic disk usage by concurrent processes.

If demonstrable insufficiency is proven at either phase, `BackupExportDiskFullError` is thrown,
halting the job and triggering owned cleanup of scratch and temporary artifacts.

## Additive export options metadata

The Owner-only `GET /api/backup/export/options` endpoint exposes additive capacity metadata:

- `capacity.status`: `'unknown'` when no plan is selected or metrics are unverified.
- `capacity.available_bytes`: Exact decimal string of available bytes, or `null`.
- `capacity.target_state`: Typed state (`ready`, `missing_target`, `not_a_directory`, `permission_denied`, `symlink_fault`, `unsupported`, `malformed_stats`).
- `capacity.provisional`: Boolean indicating whether metrics derive from an ancestor directory.
- `capacity.destination_ready`: Boolean indicating if the target staging directory exists and is a valid directory.
- `capacity.demand`: Reports `{ kind: 'unknown', estimate_bytes: null, proven_minimum_bytes: null, source: 'none' }`
  until a selection plan is submitted.
- `limits`: Existing archive limits remain unchanged (5,000 entries, 50 MiB per entry, 512 MiB total).

## Growing-quota handling

Existing quota boundaries in `lib/backup-selective-quota.js` and streaming assertions are
preserved without duplication:

- **Streaming quota asserters**: Files that grow between initial plan scanning and staging are
  asserted chunk-by-chunk during staging. Overrunning `maxFileBytes` (50 MiB) or aggregate
  `maxTotalBytes` (512 MiB) immediately interrupts the stream with `BACKUP_V2_LIMIT_EXCEEDED`.
- **Selected-only breakdown**: Quota failure error details strictly filter category and
  terrarium totals to the selected scope. Unselected identifiers and private file paths remain
  redacted.
- **Post-write archive upload cap**: Completed archives exceeding `maxArchiveBytes` (512 MiB)
  are rejected immediately upon archive finalization, and the owned ready file is unlinked.
- **Zero default fallback**: Submitting an unrecognized explicit terrarium identifier fails
   closed with `BACKUP_SELECTION_UNKNOWN_TERRARIUM` (HTTP 400).

## Generated-fixture verification

Run these checks from a prepared checkout, never against live care records or mounts:

```sh
npx jest --coverage=false --runInBand \
  tests/backup-capacity-preflight.test.js \
  tests/backup-capacity-preflight-identity.test.js \
  tests/routes-backup-capacity-preflight.test.js \
  tests/routes-backup-v2-real-limit-errors.test.js
```

The growth cases mutate a generated observation only after planning, immediately before its staging
read. The streamed rejection occurs before the trailing retained row is fully staged, preserves the
source, exposes only selected quota totals and leaves no owned ready/temp/scratch artifacts in the
tested cleanup-success case. Root-reserve, unverified identity and provisional measurements never
claim proven insufficiency. These mocks do not qualify physical storage failure, NAS behavior or quotas.

Manual post-deployment inspection is read-only: in an existing Owner session, inspect the response
to `GET /api/backup/export/options` for additive `capacity` metadata and unchanged limits. Do not create
an export or restore merely to inspect capacity. Availability is a point-in-time observation, not a
reservation, destination activation, complete size estimate or write-permission guarantee.

## C08-a manual Strategy B restore admission

This separately authorized card extends the advisory policy above to the existing manual native-point
preview/apply workflow. The original selective-export contract remains unchanged. Legacy synchronous,
ordinary upload-job and protected-profile restore paths are not silently included in this rollout.
The reusable destination capacity contract is C08-b; actual local/NAS destination adapters and
fault-domain qualification remain C09 work.

### Admission boundaries

- Probe the actual operation scratch filesystem after validating the selected native point and before
  invoking engine payload extraction, for both preview and apply.
- Recheck additional staging/output allocations before publishing restored roots, evidence or payload.
  A preview is not a reservation and cannot substitute for apply-time measurements.
- Treat scratch, staged upload and destination roots sharing a verified filesystem as one capacity
  pool for concurrent future allocations. Already allocated scratch/upload/output bytes are reflected
  in current free space, not added to future demand again. Distinct filesystems are assessed separately.
  Use the maximum of justified phase totals, not the sum of allocations that never coexist: the
  continuity ZIP is removed before profile/media copying and format bootstrap, while the staged
  upload persists through both phases.
- Keep exact decimal-string byte metrics. Missing, malformed, provisional, root/unverified and
  estimated measurements remain visibly unknown/advisory; they never become invented sufficiency.
- Only a justified additional-output lower bound can establish insufficiency. Plan estimates, DLA
  NDJSON sizes, SQLite page assumptions and quota maxima are not exact final filesystem demand.
  There is no new reserve margin, override bypass or quota increase.

### Refusal and recovery

Demonstrable insufficiency is reported as a restore-specific disk-full failure, not an export error.
Admission refusal before destination publication leaves its payload/evidence unchanged. Owned scratch
and control records may exist; the contract does not claim request-wide rollback or zero residue after
arbitrary runtime/cleanup faults. Raw host paths and filesystem error details are not public metadata.

An interrupted restore retains its existing job identity, verified checkpoints and required lock. A
capacity refusal must not discard the journal, unlock earlier partial output or count completed work
as new allocation. An explicit same-job retry remeasures capacity; ordinary checkpoint validation
still decides what may safely be reused. Runtime `ENOSPC`, cancellation and owned cleanup protections
remain necessary because other writers can consume space immediately after admission.

### Evidence boundary

Generated-fixture tests must independently control insufficient/adequate/unknown capacity, device
identity and capacity changes. They assert extraction is not invoked on scratch refusal, destination
and source/sentinel bytes remain unchanged on output refusal, shared-volume accounting is not doubled,
and existing cancellation/resume behavior survives. Strict changed-module coverage and the exact
integrated release gate remain required. Native generated-data proof is distinct from live-data,
physical disk-full, NAS, target-hardware, production activation and full F/I qualification.

## C08-b reusable destination/shared-filesystem assessment

`assessFutureAllocations(allocations, { fs, path, clock, effectiveUid })` in
`lib/backup-capacity-preflight.js` provides a non-throwing, engine-neutral assessment. Each allocation
supplies a non-sensitive unique `id`, `targetPath`, and `phases` keyed by coexisting phase IDs. Phase
demands are `{ kind: 'exact', bytes }`, `{ kind: 'lower_bound', bytes, estimate_bytes }`, or
`{ kind: 'estimate', bytes }`. Lossless nonnegative integers become canonical decimal strings in
output; malformed demands remain unknown/advisory. Exact demand establishes its own lower bound.

The result contains redacted `members` and `pools`, plus overall `status`, `checked_at` and
`process_identity`. Member evidence distinguishes directory identity, readiness, provisional or
changed measurements, minimum/estimate bytes and demand completeness. Pools report their member IDs,
per-phase totals and peak demand. No host paths, raw filesystem errors, credentials or BigInts are
serialized. Callers must supply non-sensitive IDs and complete future-demand descriptions; the
assessor does not discover payloads, write files, reserve capacity or enforce a second set of quotas.

### Measurement and proof boundaries

- Inspect and sample each participating root, then re-resolve all sampled roots before interpreting
  the result. Lossless device/inode identity is compared against that same measured directory.
  A changed device, inode, directory type, readiness or selected ancestor invalidates stale proof.
- Established, consistently measured roots sharing a verified device form one pool. Unknown,
  provisional and faulted members retain their own evidence, cannot inflate a blocking pool and
  cannot erase a qualified independent shortage. An optional estimate fault cannot erase a valid
  independently supplied lower bound.
- Divergent same-device availability readings leave pooled comparisons advisory. Individual
  justified shortages remain usable; the minimum path reading is not compared with pooled demand
  as an invented quota proof. Comparable readings qualify only reported filesystem availability,
  not hidden per-user/project quotas, independent fault domains or physical NAS behavior.
- Pool demand is the maximum of per-phase sums, not the sum of mutually exclusive phases or of
  each member's individual peak. Already allocated bytes are reflected in current free space.
  Meeting a lower bound is advisory; only a fully exact, verified declared envelope can report
  instantaneous sufficiency. Unknown, provisional or root/unverified observations never do so.

Existing manual restore admission passes its destination, upload and continuity-scratch future
phase demands to this assessor. `lib/backup-recovery/capacity.js` retains the restore-specific
`RESTORE_DISK_FULL` conversion and managed lock/checkpoint semantics. Pre-upload and fresh post-upload
checks remain at their existing materializer callsites. Selective export's existing public helper
signatures, metadata and export disk-full error are unchanged.

### Verification and retained limits

`tests/backup-capacity-pools.test.js` owns public-assessor proof for shared/distinct filesystems,
phase peaks, exact/lower-bound/estimated demand, input-order equivalence, malformed observations,
provisional roots, identity changes and redaction. Existing restore-capacity suites prove unchanged
refusal/publication, same-job recovery, partial-allocation accounting and late disk-full behavior.
Delivery and current review/qualification status belong in the Blue Whale tracker.

All existing entry, file, upload, private-copy, scratch and duration limits remain at their existing
owners. No reserve floor, quota increase, bypass flag, source-data rewrite or automatic cleanup is
introduced. Capacity remains a point-in-time observation, not an apply reservation or guarantee
against runtime `ENOSPC`. C09 destination writing/atomic publication/readback/fault-domain qualification,
capture operating-envelope work and production activation remain separate.
