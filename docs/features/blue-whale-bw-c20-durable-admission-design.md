# BW-C20 durable writer and cross-root admission research contract

## Status and scope

This is the third **generated-fixture research increment** within BW-C20, not a new
workpackage or an adopted production protocol. The [writer map](blue-whale-bw-c20-writer-coverage.md)
and focused recorder/publisher tests establish structural coverage and bounded component
behavior. Native multi-cut evidence is recorded in the proof and receipt. At capture
time the exact-tree full release gate and exact merged-SHA hosted closeout remain owed.

Production BW-C20:F/I, engine/format adoption, activation, scheduling, deployment,
retention and GC remain **HELD**. Both earlier evaluation harnesses, reports and receipts
remain unchanged. The original nineteen-package history and current twenty-package
Option B graph, strict D1/R1 history and Owner brief are preserved.

## 1. Declared writer and trust model

- Start from one independently validated native V10 seed: schema, integrity, foreign
  keys, positive projection and source closure. A seed is not made trustworthy merely
  by computing its digest.
- On generated databases only, permanent guards cover all 47 authority tables while
  retaining the 98 native triggers. The experimental recorder adds 270 guards across
  those tables and its private tables. Seven retired migration tables reject writes;
  six dropped tables contribute table-name-only touches, never credential keys,
  payloads or secret-derived hashes.
- Registered connections require an active writer transaction context. The integrated
  generated adapters additionally require a valid barrier lease before native locks
  or transactions. Ordinary unregistered SQL mutation fails closed.
- Forged functions, malicious same-UID raw edits and compromised trusted publishers
  are not prevented by these guards. Filesystem locks are cooperative protocols.
  External/unmanaged writers need an explicit supported publisher disposition or
  must block admission; a stat/hash check is not a substitute for that disposition.
- A hash chain, or a future authenticated digest, does **not** authenticate witness
  provenance, establish mutation completeness by itself, or recover historical signer
  authenticity. Unread corruption requires an explicitly measured verification scope.

## 2. Durable database witness

Source mutation, transaction-final positive DLA postimages/tombstones, witness record
and cursor update commit in one SQLite transaction. Indexed reads occur before COMMIT,
not later after another writer can overwrite the row. OLD and NEW primary-key identities
are tracked; unsupported NULL/noncanonical keys reject the transaction. Required rowids
and int64 values retain exact precision beyond the JavaScript safe-integer range.

Rollback, nested savepoint rollback and finalization failure contribute no backup input.
REPLACE and premature outer transaction control are unsupported. Exact operation/request
replay does not rerun a writer; conflicting replay rejects. Runtime schema, incarnation,
specification and required pragmas are rechecked, including replay paths.

Only authoritative persistent cursor commitments admit a range. Missing witnesses,
ordinal gaps, duplicate/conflicting replay, changed epochs and uncertain checkpoints
fail closed. No automatic reseed or unmeasured full rebuild repairs uncertainty.

## 3. Filesystem publication and projection

The private publisher durably records PREPARE before the native operation, then retains
the exact completed version/range before publishing COMMITTED evidence. Intended bytes,
versions, paths and ownership are explicit. Uncertain native completion or partial
append blocks a cut. Reconciliation may finalize an exact intended postimage or abort a
positively unchanged preimage under the declared writer model; it never blindly retries
an append, truncates JSONL, overwrites unexpected bytes or deletes unknown residues.

Observation projection uses the existing v2 classifier. Completed historical prefixes
are not reread on routine appends. Private bounded raw EOF carry joins the new range;
only the previous projected EOF may be superseded. The offset invariant is:

```text
completed LF offset = captured raw size − retained raw carry length
```

Care histories remain byte-verbatim. Blank, malformed, invalid-byte and unrelated
observation lines retain their bytes. Oversized complete lines use the declared bounded
passthrough; unsupported unfinished tails reject explicitly. Candidate carry, private
intents, reservations and auth outboxes are never transport inputs.

Registry/baseline aggregates and care preferences have named 1 MiB fixture envelopes;
profiles and generated config have 256 KiB envelopes. These are research bounds, not
production support policy. Care/continuity histories are growing ledgers, not blanket
small metadata. Continuity transports new immutable events; native full-document work
and private-state/validation costs must be reported separately and honestly.

Research incarnation markers are not application format markers. BW-C04 owns fresh
format/bootstrap readiness; BW-C17 consumes it. No old migration journal is replayed.

## 4. One coherent cut and final publication

The generated barrier stops new leases and boundedly drains existing ones. While held,
the coordinator checks source eligibility and settled publications, freezes all A/N/T/R
cursors and exact registry/baseline/profile/continuity/media versions, resolves causal
dependencies and durably persists the seal. Bulk capture and full oracle reads occur
after reopening, using pinned snapshots or immutable versions.

Matching timestamps, reference existence or a category-time minimum/maximum do not
prove closure. All-present wrong-version/owner hybrids, missing roots, stale basis,
pending continuity and partial category completion reject. Explicit pre-existing missing
evidence cannot excuse a newly missing required captured object. Arbitrary registered
terrariums are supported; unknown explicit identifiers never fall back to real defaults.

Final publication occurs only after required native transport/readback, strict artifact
validation, closure and independent source comparisons succeed. Process-private verified
outcomes bind the exact seal, manifest and native selections; self-shaped or simulated
results cannot issue a qualifying receipt.

One immutable ordinal record is the commit authority. CURRENT and local checkpoints
are subordinate. Exact retry identity follows the seal; conflicting or ahead state
rejects. Known-owner token/start-time recovery preserves unknown locks/residues. A
post-commit pointer/cleanup error does not demote a committed record; fsync uncertainty
is not reported as durable success. SIGKILL qualifies process interruption, not physical
power-loss or kernel-crash durability.

Interrupted recovery claims and unknown/truncated candidate residues require explicit
operator resolution from retained evidence; they are not automatically deleted or
treated as successful points. A known candidate's second hardlink may be removed only
under the owner lease after exact inode/content/commit validation.

## 5. Reconstruction and evidence boundaries

Stable engine views retain the seed and immutable delta shards without copying/rebuilding
historical payloads each cut. Fragments/manifests are research coordination artifacts,
not a custom deduplication engine or proprietary production archiver. Restic and Borg
remain mature, unranked research candidates.

Artifact-only reconstruction requires all 41 included seed tables, exact typed cells,
primary-key agreement, witness chains/terminal cursors, fragment hashes/sizes, EOF identity,
continuity conflict handling and source version/ownership closure. Unknown, missing,
unsafe or unmanifested artifacts reject before target writes. The unchanged ceilings are
5,000 entries, 50 MiB per object and 512 MiB aggregate; a fresh private target is required.
Original media bytes, hierarchy, meaningful mtime and provenance are separately checked.

Expected source inventory uses independent SQL/encoding and source enumeration, not
capture manifests or recorder changes. Actual framed Class A comparisons require real
source/restored root equality; ordinary file SHA equality is not labelled Class A proof.
Both successive cuts must reconstruct after later replacement/removal, through both
declared native engines in source-inaccessible namespaces with recovered repositories
and separately held recovery material. Tiny fixtures do not qualify JPEG-year storage,
physical hardware, fresh-host readiness, R1 READY or format interoperability.

## 6. Measurement and Owner decision gate

Report seed, routine capture, writer work, metadata traversal/index work, native ingest,
new-object readback, full reconstruction/oracle/scrub and namespace/input-copy costs
separately. No hidden historical copying, validation or full-tree hashing belongs in a
claimed bounded path. Unavailable measurements remain null/NOT_MEASURED, never zero.

Fresh 42-byte calibration must be observed, not asserted as a constant. Controlled
classic I/O injects ENOSYS into research-child `io_uring_setup` only; successful rings,
source mmap or unattributed calls invalidate qualifying measurement evidence. Default
Node/runtime and physical source I/O remain NOT_MEASURED unless independently established.
No literal O(1), whole-workflow production conformance or engine ranking follows here.

Before BW-C20:F authorization, the Owner needs:

1. Complete source-referenced writer dispositions and verified supported adapter coverage.
2. Crash/rollback/replay/concurrent-cohort evidence and dependency-closed, all-category admission.
3. Two successive exact independent-source reconstructions, with both native paths and honest costs.
4. Explicit source/runtime/support limits, general/security reviews, exact-tree full local gate and
   exact merged-SHA hosted acceptance.
5. Separate engine/format/interoperability and bounded production-instrumentation decisions.

**Recommended decision remains HELD pending that evidence and explicit Owner authorization.**
Research success alone does not authorize F/I. RTO, hard maximum point age, hardware and
local/cloud provider choices remain deferred and are not re-asked by this milestone.
