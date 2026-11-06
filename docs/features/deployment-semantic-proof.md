# Versioned deployment compatibility proof

This contract belongs to [Delivery Safety and Closeout](../projects/project-delivery-top-five.md).
It changes the evidence predicate for image-only compatibility, not deployment authority. Existing
source/target identity, review, one-use approval, mount/runtime/envelope, preimage and journal fences
remain required. No live data operation or image rollout is authorized by this document.

## Semantic equality

Proof version 2 domain-binds a canonical installation semantic hash and retains image configuration
identity separately. Every source, target, backward and recovery probe still executes startup schema,
integrity, migration-free and pending-state checks. Validation is not replaced by a cached hash.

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
Use the older probe's existing private-copy destination, or an equivalently proven private-storage
mechanism, without doubling physical space beyond the existing fixed container scratch budget.
Private directories/files remain `0700`/`0600`. Unexpected database-copy sources or unsafe private
destinations refuse; they cannot fall through to a fresh live pathname read.

After all copies and validation, recheck every descriptor/path, expected absence and pinned directory
before emitting proof. Appearance, disappearance, append, truncate, checkpoint or replacement during
capture refuses. Checking each file independently around its own copy is insufficient: all initial
observations precede copying, and all final observations follow it, establishing one common unchanged
interval for main/WAL inputs under the existing trusted-host/no hostile mutate-and-restore model.

Never import live SHM content. Check sidecar path/type safety, then let SQLite rebuild SHM only in
writable private storage from the captured WAL. The live database is never opened through SQLite,
checkpointed, repaired or made immutable to bypass locking. Do not pause ingestion or delete a live
sidecar. A stable WAL with an open writer is eligible; a genuinely overlapping input change may
refuse. No automatic retry or guaranteed progress under continuous writes is implied.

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
  Controlled commit/checkpoint/truncate/replacement/appearance/disappearance cuts refuse.
- Corruption, incompatible schema, foreign-key failures, marker/provenance/baseline/migration and
  pending-state changes still refuse. Page-count-only growth preserves semantic equality.
- Actual fixed inline code works against the supported older probe seam and under the gate's
  instrumented parent environment, with bounded storage and no target-only import dependency.
- Old/unknown plans refuse before consumption; apply/recovery still probe both required images and
  retain mount, environment, approval, preimage and durable intent ordering.

Host-native fixtures are not ARM/container or live-deployment acceptance. The final implementation
requires independent data-integrity review and the unchanged complete tooling gate before use.
