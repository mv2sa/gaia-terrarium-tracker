# Blue Whale BW-C20 Foundation Native Witness: Owner Authorization Proposal

> **Owner Authorization Proposal:** Architectural proposal, strategy comparison, schema migration options,
> acceptance criteria, and governance authorization ledger for implementing the native witness mechanism within
> shared package `BW-C20` Foundation (`BW-C20:F`).
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent daily incremental decisions,
> the incremental contract gate ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md)),
> the writer coverage matrix ([`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md)),
> and the writer-boundary and routine-cost qualification report ([`docs/features/blue-whale-bw-c20-qualification.md`](blue-whale-bw-c20-qualification.md))
> with sanitized receipt ([`docs/features/blue-whale-bw-c20-qualification-receipt.json`](blue-whale-bw-c20-qualification-receipt.json)).
>
> **Status:** Documentation-only authorization proposal. Strictly **no production code modifications**, no schema
> mutations, no storage engine adoption, and no fourth harness. Production implementation of `BW-C20:F` (Foundation)
> and `BW-C20:I` (Integrated Proof) remains strictly **HELD**. Incremental native admission remains strictly
> **BLOCKED** (`UNMET/HELD`) for all roots (`A`, `N`, `T`, `R`).

---

## 1. Executive Summary & Pristine Native V10 Opener Fingerprint Incompatibility

Project Blue Whale establishes routine incremental backup across all durable datastores in Gaia Terrarium Tracker.
To eliminate redundant daily source I/O without risking silent data corruption or inconsistent cuts, changes must be
witnessed at the native writer level without full-history copying (`sourceDb.backup()` and positive DLA iterations).

The pristine native V10 authority datastore enforces strict integrity checks upon opening. In `lib/sensor-authority-store-v10.js`
(lines 235–252), `openSensorAuthorityRequestV10` validates `user_version === 10`, `expectedV10Fingerprint()`, `quick_check === 'ok'`,
`foreign_key_check` cleanliness, and mandatory pragmas (`foreign_keys=ON`, `busy_timeout=5000`, `journal_mode=WAL`,
`synchronous=FULL`). The fingerprint check (`lib/sensor-authority-schema-v10.js:38, 764–770`) inspects `actualObjects(db)` across
`sqlite_master` for all non-internal objects (`name NOT LIKE 'sqlite@_%' ESCAPE '@'`). Installing permanent recorder objects—such
as tables `_bw_meta`, `_bw_journal`, `_bw_tx_touches`, or witness triggers and indexes—mutates `sqlite_master`, causing
`openSensorAuthorityRequestV10` to immediately fail closed with `'Sensor authority V10 fingerprint is invalid.'`. Furthermore,
`validateSourceInventory` in `lib/sensor-authority-dla/source-spec.js` (lines 250–257, evaluating `lib/sensor-authority-dla/spec.json`)
throws `DLA_SOURCE_UNKNOWN_TABLE` for any unclassified table.

Alternative coupling mechanisms are not solved durable substitutes. Connection-local `TEMP` triggers are destroyed when a
connection closes and are invisible across independent Node.js processes, CLI tools, and crash restarts. Proxy wrappers are
bypassed whenever native processes open the database directly. Attached journal databases under SQLite WAL mode commit
independently per database file without atomic multi-database WAL crash-durability, altering native connection contracts.
Durable native witnessing therefore requires explicit Owner authorization of a formal migration or versioned opener path.

---

## 2. Strategy Comparison: Transactional Indexed Identities vs. Positive Ledger

Two primary unselected strategies from Incremental Contract Gate Section F.5 address change capture in SQLite authority:

| Dimension | Strategy 1: Transactional Indexed Identities with Consistent Reads | Strategy 2: Same-DB Credential-Free Positive Ledger |
| :--- | :--- | :--- |
| **Capture Mechanism** | Durably records changed identities/removals in the source transaction; capture pins one committed cut and stages its exact versions before releasing the read snapshot. A dirty-key list followed by unrestricted later reads is insufficient. | Records transaction-final credential-free postimages and tombstones in the source write transaction, including native trigger effects. |
| **Write Amplification & WAL** | Avoids duplicate row payload storage, but identity writes, snapshot duration and WAL backlog require measurement. | Stores projected payloads in addition to source rows; projection, hash, write-lock and WAL costs require measurement. |
| **Storage & Complexity** | Stores touched IDs without duplicate row history; requires queryable indexes on changed identities and read-transaction hold. | Duplicates history in-database; requires dedicated changelog tables, trigger maintenance, and ongoing storage obligations. |
| **Credential Safety** | Filtered during consistent read projection under `spec.json` rules before export staging. | Must enforce strict credential scrubbing inside triggers or hooks to prevent leaking dropped columns into the ledger. |

Both strategies introduce cost obligations. No retention policy or automated deletion/GC is authorized by this proposal.
Every canonical connection and direct/autocommit writer must participate; wrapping only the service transaction helper
misses request-specific connections, maintenance and startup/import operations. Dropped-table evidence must not retain
credential identities or secret-derived payloads. Neither strategy establishes bounded whole-workflow costs today.

---

## 3. Reviewed Schema and Opener Migration Options (Options, Not Selection)

Because the pristine V10 fingerprint rejects permanent objects, implementing a native witness requires selecting one of
the following reviewed options. These options are presented for Owner review and authorization, **not selection** in this document:

- **Option A: Explicit NEW Runtime Schema Version (e.g. V11) with Legacy V10 Opener Intact:** Formulate a canonical schema
  migration (`scripts/migrate-sensor-authority-v11.js`) that increments `user_version` to 11, incorporates canonical witness
  objects into `expectedV11Fingerprint()` and `spec.json`, updates request openers, and retains the legacy V10 opener intact
  for historical verification. Keeping that opener does not make a migrated database backward-compatible; rollback
  needs an independently approved preserved pre-migration database or lossless downgrade contract.
- **Option B: Explicitly Versioned Exact Witness-Enabled Extension and Openers:** Introduce versioned witness-aware openers
  and schema verification helpers that validate and couple the witness mechanism under explicit runtime versioning without
  altering the core authority data tables.

SQLite session extensions (`sqlite3session`) and companion witness databases are **NOT** qualified schema/migration alternatives.
They represent unproven and unsupported durability candidates: session extensions require unverified engine compilation flags
and lack proven credential-dropping guarantees; companion databases lack atomic cross-database WAL commits across power loss
under SQLite's WAL profile (multi-file commits are not atomic across crashes) and offer no solved external journal alternative.

**Recommendation for Owner review:** prefer an explicitly new runtime schema version over silently broadening V10,
and evaluate the same-database positive ledger first for retained exact postimages. The indexed-identity alternative remains
viable only with proven exact-cut staging and bounded snapshot/WAL behavior. Neither recommendation selects a production
engine, archive format or routine commitment. The existing engine/format prerequisites remain held before production F.

---

## 4. Non-Authority Roots (`N`, `T`, `R`), 47-Table Inventory & Durability Gaps

Non-database files rely on native filesystem locks and recoverable publication journals (`lib/registry-publication.js`),
**not** database atomicity. The canonical 47-table inventory in [`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md)
establishes the structural baseline: 34 active authority tables, 7 blocked historical migration tables (`sensor_migration_*`,
retired at `be19fc69`), and 6 dropped touch markers (`sensor_assignment_credential_finalizations`, `sensor_credential_nonces`,
`sensor_credential_proofs`, `sensor_credential_terrariums`, `sensor_node_credentials`, `sensor_writer_coordinator`), with
41 tables projected into DLA NDJSON chunks.

For each admitted file mutation, durably PREPARE under its native lock, verify the intended flushed publication,
retain the exact version/range, and durably record COMMITTED before unlocking. Interrupted completion must remain
unavailable to capture. Recovery may recognize an exact postimage or unchanged preimage, never blindly append again,
truncate JSONL or discard unknown residue. Existing registry/profile/baseline/continuity recovery owners remain authoritative.

Architectural accountability distinguishes four dimensions:

1. *Structural Accounting:* All 47 tables classified in `spec.json`.
2. *Final Native Runtime Functional Workflows:* Genuine service/domain methods executed in isolation (ingest, assignment machine,
   concurrency, `SIGKILL` survival, file cohort APIs).
3. *Supported Generated Recorder Cohorts:* Positive research proof demonstrating delta capture without full payload rebuilds
   (the earlier seven-table source proof remains historical background).
4. *Native Incremental Admission:* Strictly **`BLOCKED`** (`UNMET/HELD`) for all native roots (`A`, `N`, `T`, `R`).

Three unresolved non-database durability gaps remain:

1. `care-partial-append-uncertainty`: `lib/resident-care-anchor.js:297–317` handles append errors by unlinking leaf files only
   if newly created and 0 bytes. Partial writes leave unrolled-back bytes on disk without truncation.
2. `baseline-regeneration-marker`: baseline text regeneration is operational; offline scripts (`scripts/migrate-environment-events.js:48–50`)
   mutate JSON without `.mutation-lock`, without regeneration markers, and without `fsyncSync()`.
3. `pending-continuity-reservations`: keeper continuity reservation outboxes (`reservations.json`) cannot be safely archived or blindly deleted.

Furthermore, existing care services scan growing ledgers: `lib/services/resident-weights.js:31–42` and `resident-lengths.js`
read entire `*.jsonl` files into memory to compute full-file hashes and parse events. Legacy Class A table hashing
(`lib/sensor-authority-dla/evidence.js:119–142`) frames total row count $C$ before ordered row hashes, preventing incremental
delta extension. Native profile mutations acquire injected `withBaselineMutationLock` (default `withFileMutationLock`)
on `${tPaths.baselineJsonFile}.mutation-lock`
(`lib/fs-mutation-lock.js`, `lib/services/resident-profile-authority.js:223`).

---

## 5. Empirical Routine-Cost Qualification Evidence & Incompleteness

Qualification evidence ([`docs/features/blue-whale-bw-c20-qualification.md`](blue-whale-bw-c20-qualification.md),
[`docs/features/blue-whale-bw-c20-qualification-receipt.json`](blue-whale-bw-c20-qualification-receipt.json)) establishes key operational facts:

- **Calibration & Disjoint Roles:** Classic strace probe measured exactly 42 bytes (`CALIBRATION_PROBE_EXACT_42`). Syscall I/O
  is partitioned across disjoint roles (`source`, `fileWitness`, `sharedAuthorityDb`, `staging`, `metadata`). In-process logical
  hashed bytes are separated from syscall I/O. Added witness coupling overhead was `NOT_SEPARATELY_MEASURED`; bare native writer
  baselines document uninstrumented operational costs.
- **Cut 2 Marker Windows vs. Whole-Workflow Disjointness:** In fresh idle cuts, zero delta payload bytes were transferred, but
  staging writes and logical hash work scaled with accumulated history (manifest generation and reference checks). In Cut 2
  fixed-change windows, source and witness reads grew with history. Whole-workflow status is **`INCOMPLETE`** because execution
  subtrees detach from root node measurement.
- **Mandatory Disclosures:** Literal $O(1)$ scaling is **not claimed**; metadata and flat admission indices scale with history.
  Neither Restic 0.19.1 nor BorgBackup 1.4.5 is adopted for production; both remain retained research candidates.

Examples from the published fresh-process Cut 2 windows (scales 128 → 2,048, not whole-run totals): writer source
reads 131,044 → 1,873,012 bytes; writer witness reads 150,047 → 2,008,123 bytes; fixed-change staging writes
282,088 → 2,970,694 bytes and logical hashing 507,514 → 3,196,172 bytes. Idle staging writes remain
259,818–259,820 → 2,948,362 bytes despite zero delta payload. These tiny fixtures establish no asymptotic bound.
Isolated idle staging CPU excludes the other idle-cut phases. Physical/default-runtime I/O, namespace-child CPU/RSS
and the original parent-driver envelope remain unmeasured; coupled witness overhead is not separately isolated.

---

## 6. Narrowly Bounded Native Witness Pilot Inside Slice F

To establish empirical evidence without destabilizing production, this proposal outlines a narrowly bounded native witness
pilot located strictly inside `BW-C20:F` (Foundation slice):

1. **Governance Limits:** Strictly inside `BW-C20:F`; no 21st package, no fourth harness. Pilot execution does **not** complete
   `BW-C20:F` and does **not** unblock `BW-C03` (private historical rehearsal). It delivers component proof, not a complete recovery point,
   and cannot publish complete `A`/`N`/`T`/`R` cross-root points.
2. **Supported Datastores & Workflows:** Confined to named workflows: authority ingest (`sensor_events`, `sensor_gap_markers`),
   purpose updates (`sensor_logical_purpose_requests`, `sensor_logical_purpose_events`, in-place series update), rename
   (`sensor_logical_rename_requests`, `sensor_logical_name_events`, `sensor_logical_name_reservations`, in-place series update),
   and assignment lifecycle (`domain.assign`, `cancel`, `machine.fetch`, `acknowledge`, `receipt`, `commitAcceptedReceipt`);
   observation logs (`YYYY-MM-DD-observations.jsonl` under `withObservationLock`); and resident profiles (`R/<tid>/<resident>.json`
   under `withFileMutationLock`).
3. **Fail-Closed Boundary:** Terrarium configuration, uploads, reference photos, raw camera media (`T`), and arbitrary safe
   unclassified data remain uninstrumented; any mutation strictly blocks incremental admission.

---

## 7. Exact Acceptance Cases for Owner Authorization

Any future implementation of the native witness pilot must satisfy seven non-negotiable acceptance cases:

1. **Migration Compatibility & Int64 Precision:** Preserves all typed rows, 98 schema triggers, and `> 2^53` rowids (`safeIntegers(true)`).
   Unchanged pristine V10 opens; recorder-modified V10 still refuses; only the approved new variant opens after migration.
   Unknown/missing schema objects, unsafe pragmas/modes and epoch drift reject. Interrupted migration is atomic/idempotent,
   preserves source data and fabricates no format marker. Aborted transactions leave neither committed data nor witness advancement.
2. **Multi-Process Concurrency & Trigger Execution:** Two distinct Node.js processes concurrently access the database in WAL mode;
   triggers execute reliably across process boundaries without deadlocks.
3. **47-Table Structural Dispositions:** Comprehensive coverage across 34 active, 7 blocked, and 6 dropped tables across all `INSERT`,
   `UPDATE`, and `DELETE` operations. Handles writer finalization and savepoint failures; exact replay replays cleanly; conflicting
   replay aborts. Retained versions are protected against competing writes. Dropped credentials, proofs, and nonces are strictly excluded.
4. **Crash Recovery & Tail Preservation:** `SIGKILL` interruption during staging, transaction write, or commit. Resumption cleans owned
   temporary files while preserving unknown or partial bytes and failing closed; **never** ignore or roll back unfinished source
   tails automatically. Cover before publication, after flush/before COMMITTED and after COMMITTED/before checkpoint;
   exact recovery is idempotent and competing writers cannot bypass the native publication lock. Physical power loss is not qualified.
5. **JSONL Byte Preservation & Candidate Privacy:** Byte-for-byte preservation of untouched, blank, malformed lines and non-UTF-8 bytes;
   CRLF, repaired EOF newlines, candidate completion, oversized rows and unsupported tails; filtering applied only on export
   without blind suffix concatenation. Retained projected EOF replacement is exact; private carries/intents/reservations never enter payloads.
6. **Unknown Terrarium Rejection & Before-Cursor Refusal:** Immediate fail-closed rejection of unknown terrariums without fallback
   to default data; borrowed/forged context, unknown writer/root, missing witness, wrong version/owner hybrids and unsettled
   authorities refuse before drain, cursor, oracle pinning, seal or publication. Unsupported T blocks a complete native point.
7. **Disjoint Role Accounting & Workload Costs:** Paired bare and coupled fixed-delta and idle workloads across fresh and reused processes;
   disjoint syscall I/O attribution; hash, metadata, startup, and oracle costs separated; unknown metrics report `null`.

---

## 8. Owner Authorization Ledger & Governance Boundaries

The Owner authorized the six research directions below on 2026-10-09. See the
[fixture-only pilot contract](blue-whale-bw-c20-native-ledger-pilot.md) and the
[canonical decision record](../projects/project-blue-whale.md#owner-decision-bounded-fixture-only-native-ledger-pilot-2026-10-09).
Production authorization remains separate; these choices do not approve migration, activation or adoption.

| Item # | Decision Scope | Current Status | Description & Governance Invariant |
| :---: | :--- | :--- | :--- |
| **1** | **Routine Validation & Legacy Class A** | RESEARCH AUTHORIZED; PRODUCTION HELD | Compare incremental/composable candidates against independent reconstruction and legacy oracles; preserve count-prefixed Class A and selective-reader semantics. No validation policy or commitment format is adopted. |
| **2** | **Strategy Selection** | RESEARCH AUTHORIZED; PRODUCTION HELD | Evaluate Strategy 2: same-database transaction-final credential-free postimages/tombstones, including native trigger effects. Production instrumentation remains held. |
| **3** | **Schema & Opener Approval** | RESEARCH AUTHORIZED; LIVE MIGRATION HELD | Investigate an explicitly new research schema version and exact opener. Pristine production V10 validation remains unchanged; live migration/rollback compatibility needs later approval. |
| **4** | **Bounded Pilot & Writer Envelope** | GENERATED PILOT AUTHORIZED; NATIVE ADMISSION HELD | Extend the existing third harness with named database workflows and observation/profile shapes. No production-module edits, fourth harness, new workpackage or complete native recovery point. |
| **5** | **Measured Resource Limits** | MEASUREMENT AUTHORIZED; LIMITS UNSET | Measure paired bare/coupled, fresh/reused, fixed-delta/idle costs with writer, witness, capture, hash, metadata, startup and oracle work separated before proposing limits. Existing quotas remain binding. |
| **6** | **Held Engines & Formats** | BOTH RESEARCH CANDIDATES RETAINED; ADOPTION HELD | Retain Restic 0.19.1 and BorgBackup 1.4.5. Neither engine nor archive format is adopted or ranked by this pilot. |

*Governance Holdings:* Format marker bootstrap ownership (`BW-C04` owns `app-data-format.json`; `BW-C17` consumes it) was approved
by the 2026-10-06 Owner decision and is not re-asked. Existing quotas (5,000 entries, 50 MiB per-entry, 512 MiB aggregate payload,
1 MiB line filter buffer) remain binding and are not pending reaffirmation. `BW-C08` capacity assessment remains an independent,
engine-neutral contract. Strictly **no literal runtime production `BW-C20:F` implementation permission** is conferred by this proposal.
