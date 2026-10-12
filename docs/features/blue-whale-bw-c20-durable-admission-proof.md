# BW-C20 durable writer/admission proof and Owner decision record

## Decision

**Research acceptance does not authorize BW-C20:F/I.** Keep production integration,
engine/format adoption and interoperability **HELD**. This increment supplies a
source-referenced writer map, a generated-only durable witness/admission design and
an adversarial functional proof. It does not establish whole-workflow bounded source
I/O, source authenticity, literal O(1) work or a production backup policy.

References: [writer coverage](blue-whale-bw-c20-writer-coverage.md),
[design contract](blue-whale-bw-c20-durable-admission-design.md),
[incremental gate](blue-whale-incremental-contract-gate.md), and the
[canonical tracker](../projects/project-blue-whale.md).

The [curated receipt](blue-whale-bw-c20-durable-admission-receipt.json) records the final prepared-runtime capture: 256,014 ms,
three history scales, seed plus two cuts per scale, nine publications and both engines.
All 22 focused suites / 163 tests pass. Historical synthetic evaluation
and conditional source proof, receipts and harnesses remain unchanged. Their earlier
limitations are not retroactively removed by this experiment.

## What the experiment establishes

- All 47 native V10 tables have explicit dispositions: 34 active included tables
  record transaction-final positive postimages/tombstones; seven historical migration
  tables reject writes; six excluded tables contribute payload-free table touches.
  The 98 native triggers remain, alongside 270 experimental guards. These counts are
  **structural coverage**, not evidence that every production workflow was exercised.
- Authorized generated connections record immutable versions before COMMIT, including
  nested trigger effects, OLD/NEW identities and int64 values. Rollback/savepoints,
  exact/conflicting replay, unknown ordinary connections, schema/incarnation changes,
  lost/gapped evidence and unsupported keys fail closed as tested.
- Files use durable private preparation, intended-byte verification, retained versions
  and restart state. Partial append never causes truncation or blind replay. JSONL
  tests preserve care bytes and unrelated/blank/malformed observation bytes, distinguish
  complete versus EOF fragments and keep candidate carry private.
- The short generated barrier resolves registry, authority scope, baseline context,
  profile identity, continuity completion and exact media owner/version dependencies.
  Wrong-version/owner hybrids and missing/pending authorities cannot publish.
- The final point is one immutable ordinal record. CURRENT is subordinate. Independent
  review identified and fixed competing stale-owner recovery and overwriting installation;
  a dead-token exclusive claim and non-replacing ordinal installation now preserve the
  prior record. Unknown claims/locks/residues remain explicit blockers.
- The seed plus two successive changes reconstruct all 41 table projections and the
  complete sealed file inventory from native Restic/Borg artifacts. Cut 1 is restored
  again after Cut 2, including later profile replacement and file removal. Namespace
  extraction uses separately copied recovery material, fresh Borg key directories and
  pinned archive-ID checks, with the original source roots and journals inaccessible.

The independent expected oracle reads sealed source versions using separate SQL and
encoding, not capture manifests or recorder changes. Full source/restore comparisons
occur outside routine capture. Captured DLA production descriptors/codecs are distinct
from the independent source encoder.

## Exercised writers versus mapped writers

Actual unchanged library methods exercised include observation append, anchored care
storage append under the baseline lock, profile authority restore-target publication,
keeper continuity merge, registry journal publication and baseline persistence. Logical
purpose/rename domain methods run inside the generated database recorder. Sensor event
DML is a generated transaction fixture, not a complete machine-auth/ingest rehearsal.

Config, cache, generic notes and media use explicitly enhanced generated publishers.
Production non-fsynced writers, external camera ingestion, offline migration tooling and
unmanaged mutations remain adapter/disposition obligations. Fixtures may choose concrete
IDs; capture/admission accepts arbitrary registered IDs and rejects explicit unknown IDs.
Stored files survive disabled hardware capability flags. Historical report data and
safe unclassified data have inventory/disclosure dispositions, not active retired jobs.

The trusted native seed remains required. No raw credentials, protected auth authority,
private intent/reservation, observation candidate carry or recovery key enters the public
receipt or staged payload. No live data, real photos, hardware or deployment was used.

## Verification semantics and limitations

**Class A:** actual legacy-framed table-root equality for all 41 included source/restored
table projections, including empty tables and the two required rowids. This is not
container/format interoperability or R1 READY qualification.

**Class B:** source equality and preservation of included projected digest/content bytes.
This does not claim independent recomputation of every content hash or historical signer
authentication. Digests, guards and coherent restoration do not authenticate complete
witness provenance. Compromised trusted publishers, forged SQL functions and hostile
same-UID raw edits remain outside the declared cooperative model.

SIGKILL tests establish process interruption/restart behavior, including the installation
window with a known candidate hardlink and stale pointer cleanup. They do not establish
physical power-loss, kernel-panic or storage-controller guarantees. Unread historical
corruption is not routinely scrubbed; full checks are explicitly outside capture timing.

## Resource accounting: do not infer a stronger result

Seed and delta **output bytes** are separate from source syscall reads and total staging
I/O. Metadata includes manifests, immutable shards, graph/inventory work and publication
records; history-growing metadata is not constant-time. Native care/continuity work can
read or rewrite growing documents. Named accounting is partial and does not include all
writer validation, filesystem traversal, allocation, CPU or RSS costs.

Fresh calibration observed exactly 42 bytes under controlled classic I/O. Native engine
trace attribution must be COMPLETE for the admitted measured phase. ENOSYS injection is
research-child-only; it is not the default runtime. Physical source I/O and default Node
I/O remain NOT_MEASURED. Routine capture syscall reads remain null/NOT_MEASURED. Unavailable
readback/setup values are null, not measured zero. Full oracle/scrub and namespace work
must not be interpreted as bounded routine capture.

The three history scales demonstrate exact reconstruction under this fixture, not
production scale, camera-year storage, engine ranking, Borg cache effectiveness or
hard maximum point-age/RTO support. Restic and Borg remain unselected candidates.

| History scale | Seed output bytes | Two-cut delta output bytes | Accounted metadata, including seed | Full-oracle logical read accounting | Oracle/scrub bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| 128 | 185,409 | 131,070 | 313,448 | 557,916 | 1,153,472 |
| 512 | 537,561 | 147,860 | 655,778 | 1,981,710 | 4,037,552 |
| 2,048 | 1,953,441 | 215,244 | 2,037,895 | 7,712,232 | 15,633,576 |

These are partial logical counters, **not bounded source syscall measurements**.
The increasing delta/metadata totals include descriptor/inventory costs and fixed
fixture change sets; full-oracle work grows with history. No O(1) or whole-workflow
efficiency acceptance follows. Native trace completeness applies to the recorded engine
phases, not the uninstrumented source adapter/CPU/RSS budget.

## Owner gate before F

The next decision is whether to authorize a bounded production foundation scope—not to
automatically promote this prototype. Require an enforced writer model and adapter plan
for every intended source category, durable source-version retention, crash/restart and
concurrent writer proofs, and routine syscall/metadata/writer cost evidence against the
Owner's policy. Keep full verification/scrub separate and specify exact support bounds.

Separate engine/format and interoperability decisions remain HELD. Fresh application
format-marker/bootstrap readiness belongs to BW-C04 and is consumed by BW-C17. No
deployment, activation, retention or GC follows. Deferred infrastructure, cadence/RTO
and provider choices are not re-opened by this research.

## Repeat the bounded verification

```sh
npx jest --coverage=false --runInBand tests/blue-whale-bw-c20-durable-*.test.js
node tools/blue-whale/bw-c20-durable-admission/run.js
```

The second command is dry-run. For a native experiment, supply verified vendor binaries,
a fresh private absolute scratch root, `--execute`, `--scales 128,512,2048`, `--cuts 2`,
`--engines restic,borg` and `--trace-mode classic`. Raw evidence and keys remain private.
Reduced-scope and simulated runs are non-qualifying. Namespace-only tests probe actual
user-namespace availability; hosts without it cannot claim native namespace evidence.

At research capture time the exact-tree full release gate and final merge/hosted-SHA
closeout remain owed. The canonical tracker appends delivery closeout without rewriting
this capture-time statement. No application deployment is applicable to research-only
tools/docs; production backup behavior remains unchanged.
