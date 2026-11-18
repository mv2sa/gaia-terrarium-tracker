# Versioned deployment compatibility proof

This contract belongs to [Delivery Safety and Closeout](../projects/project-delivery-top-five.md).
It changes the evidence predicate for image-only compatibility, not deployment authority. Existing
source/target identity, review, one-use approval, mount/runtime/envelope, preimage and journal fences
remain required. No live data operation or image rollout is authorized by this document.

## Semantic equality

Proof version 3 domain-binds the sealed-acquisition guarantee and canonical installation semantic hash;
image configuration identity remains separate. Every source, target, backward and recovery probe
executes startup schema, integrity, migration-free and pending-state checks, not a cached validation.

Retain the complete validated format marker and its provenance, startup migration/preimage/plan/
output hashes, file records, migration instant and renderer-derived guarantees; registry/default,
roots, auth/authority presence and versions also remain bound. Remove only physical `page_count`
observations from auth/authority semantic equality. Captured database bytes and snapshot metadata
establish consistent reading, not compatibility: normal row/allocation growth is not itself schema
or installation incompatibility.

Old or missing proof versions refuse at plan load before approval consumption or mutation. Do not
reinterpret a stored old plan/approval, change its hash or manufacture current authority from an
earlier implementation. Bind every helper's actual source bytes through implementation identity.

## Common-interval SQLite capture

The fixed trusted deployment probe supplies the existing filesystem seam to supported older source
and rollback images. It must not depend on a newly exported helper present only in the target image,
load plan-provided executable code, or change the shared general startup validator unnecessarily.

Before copying anything, discover all known auth/authority main and WAL inputs, preserve expected
optional absence, pin safe canonical parent directories and open regular source files through
read-only no-follow descriptors. Record all baseline device/inode, length, nanosecond mtime/ctime,
type/mode/ownership/link metadata and descriptor/path identity. Refuse orphan WAL, unsafe types and
unsupported active rollback-journal state. Bound files, bytes, buffers and elapsed work.

Stream exact baseline lengths from pinned descriptors into exclusively created private copies.
Preserve the older probe's sequential private-copy destinations and lifetimes: auth validation may
finish before authority copying. Do not retain both database groups eagerly or double the fixed
container scratch budget. No lower, undocumented capacity limit substitutes for that boundary.
Private directories/files remain `0700`/`0600`. Unexpected database-copy sources or unsafe private
destinations refuse; they cannot fall through to a fresh live pathname read.

Track successful completion for every expected main/WAL input. Missing, duplicate or unexpected copies
cannot manufacture a seal. After the last required physical copy, fully recheck every input,
descriptor/path, expected absence and pinned directory, then seal acquisition. Appearance,
disappearance, append, truncate, checkpoint or replacement before sealing refuses. All initial
observations precede copying and all seal observations follow it: per-file intervals are insufficient.
This is one common unchanged acquisition interval under the trusted-host/no hostile
mutate-and-restore model. No further live content read or copy is allowed after sealing.

Validate the private copies fully. After sealing, live content size/mtime/ctime changes alone no longer
refuse; integrity and schema results describe the sealed capture, not continuously frozen live
contents through validation completion. Final structural/path/descriptor identity, ownership, mode,
link, namespace/expected-absence, elapsed and owned-cleanup checks remain. No proof escapes without
a completed seal, successful validators and cleanup. This earlier physical-stability/freshness
boundary replaces v2's through-validation requirement; it is not old evidence with a new label.

Never import live SHM content. Check sidecar path/type safety, then let SQLite rebuild SHM only in
writable private storage from the captured WAL. The live database is never opened through SQLite,
checkpointed, repaired or made immutable to bypass locking. Do not pause ingestion or delete a live
sidecar. An open writer is eligible, but a change overlapping acquisition still refuses. Sequential
auth validation may remain inside acquisition. No automatic retry or guaranteed progress under
continuous writes is implied.

SQLite's recovery/checksums select the valid committed WAL prefix, and ordinary schema,
`quick_check` and foreign-key validation remain mandatory. These checks do not replace the
common-interval observations. Nor is this a global-transaction guarantee across unrelated JSON
files and databases. Failure/interruption cannot issue successful evidence; clean only owned private
copies/descriptors, never operator data or uncertain foreign resources.

## Required evidence

- The pinned SQLite binding reconstructs private SHM on a read-only private open, with committed
  rows held only in WAL and the original writer still open. Source bytes and write-relevant
  metadata remain unchanged by the probe; read-access timestamps are not claimed immutable.
- Native committed/uncommitted-tail, clean rollback-journal and stable-WAL controls succeed.
  A real committed post-seal write preserves the earlier coherent private result; the same write
  before sealing, including auth changes while authority is being copied, refuses.
- Acquisition commit/checkpoint/truncate/replacement/appearance/disappearance cuts and missing or
  duplicate copies refuse. Post-seal structural/namespace/permission drift and uncertain cleanup refuse.
- Corruption, incompatible schema, foreign-key failures, marker/provenance/baseline/migration and
  pending-state changes still refuse. Page-count-only growth preserves semantic equality.
- Actual fixed inline code works against the supported older probe seam and under the gate's
  instrumented parent environment, with bounded storage and no target-only import dependency.
- Old/unknown plans refuse before consumption; apply/recovery still probe both required images and
  retain mount, environment, approval, preimage and durable intent ordering.

Host-native fixtures are not ARM/container or live-deployment acceptance. The final implementation
requires independent data-integrity review and the unchanged complete tooling gate before use.
