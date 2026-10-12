# Blue Whale BW-C20 Qualification: Writer-Boundary and Routine-Cost Feature Contract

## 1. Executive Summary & Governance Boundaries

This document specifies the technical feature contract and verification methodology for workpackage
`BW-C20`'s generated writer-boundary and routine-cost qualification. It records the approved boundaries
governing the three qualification tracks, the supported-model matrix, the functional runtime invariants,
and the empirical measurement design:

1. **Native qualification & boundary enforcement:** Validates pristine native database and file entrypoints
   under their exact operational constraints (modes `0700`/`0600`, strict pragmas, and schema fingerprints).
   Functional runtime methods are exercised, while incremental admission is strictly blocked before any
   cursor, barrier, seal, capture, or publication until separately authorized durable coupling.
2. **Measured routine-cost qualification matrix:** Evaluates scaling, CPU, RSS, and attributed syscall I/O
   across scales 128, 512, and 2,048 events under controlled classic I/O, fixed-change and idle workloads,
   and fresh versus reused processes.
3. **Origin hardening & namespace verification:** Enforces namespace containment under bubblewrap (`bwrap`),
   source path denial, and tamper rejection in a dedicated child environment within the cooperative same-UID model.

### Non-Negotiable Governance Holdings

- **Production implementation HELD:** Actual implementation of production `BW-C20:F` (Foundation) and
  `BW-C20:I` (Integrated Proof), storage engine selection (Restic vs. BorgBackup), archive wire format
  commitment, production activation, scheduling automation, retention policy, and automated deletion/GC
  remain strictly **HELD** pending Owner decision.
- **Incremental native admission BLOCKED:** Incremental admission for native database (Root `A`) and
  native file roots (`N`, `T`, `R`) is strictly **BLOCKED**. Functional methods are exercised in isolation,
  but native positive admission remains **`UNMET/HELD`**.
- **Roadmap preservation:** No fourth harness or 21st numbered workpackage is created. The 20-workpackage
  Option B dependency graph is preserved verbatim (`BW-C04` owns format marker bootstrap; `BW-C17` consumes it),
  governed by a single daily 24-hour start cadence across all intended categories.

## 2. Native Boundary Enforcement & Functional Invariants

### 2.1 Four-Dimensional Accounting & Supported-Model Matrix (47 Tables)

The qualification architecture enforces four distinct dimensions of model accountability:

1. **Structural Accounting:** All 47 tables defined in `lib/sensor-authority-dla/source-spec.js` and canonical
   writer inventory are accounted for with explicit, non-remapping classifications. The complete table-by-table
   schema mappings, primary keys, and trigger definitions are maintained in the canonical 47-row inventory in
   [`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md#11-source-verified-authority-schema-invariants).
2. **Functional Methods Exercised:** Genuine service and domain methods are invoked in isolation for supported
   functional workflows.
3. **Supported Research Recorded Cohort Only:** Only the designated research cohorts are instrumented with
   transaction-coupled witnessing; uninstrumented authority writers remain uncoupled.
4. **Native Incremental Admission Blocked:** Native roots `A`, `N`, `T`, and `R` have incremental admission
   strictly `BLOCKED`, and positive native admission is `UNMET/HELD` (no implicit `PASS`).

The 47 tables classify into three non-overlapping structural categories derived from `source-spec.js`:

| Disposition Category | Count | Scope & Operational Rule | Canonical Inventory Reference |
| :--- | :--- | :--- | :--- |
| **Active Authority** | 34 | Structural classification for transaction-coupled witnessing and tracking under active authority context. | Detailed in [`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md#2-sqlite-authority-table-writer-coverage-matrix) (34 active rows). |
| **Blocked Migration** | 7 | Historical migration tables (`sensor_migration_allocations`, `sensor_migration_checkpoint_watermarks`, `sensor_migration_checkpoints`, `sensor_migration_chunk_checkpoints`, `sensor_migration_lineage`, `sensor_migration_mapped_baseline`, `sensor_migration_premap_exclusions`); mutations strictly blocked by default. | Detailed in [`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md#2-sqlite-authority-table-writer-coverage-matrix) (7 migration rows). |
| **Dropped Touch Markers** | 6 | Payload-free table-touch markers only (`sensor_assignment_credential_finalizations`, `sensor_credential_nonces`, `sensor_credential_proofs`, `sensor_credential_terrariums`, `sensor_node_credentials`, `sensor_writer_coordinator`); advance witness state without exposing sensitive credential bytes. | Detailed in [`docs/features/blue-whale-bw-c20-writer-coverage.md`](blue-whale-bw-c20-writer-coverage.md#2-sqlite-authority-table-writer-coverage-matrix) (6 dropped rows). |

*Note:* These structural classifications represent accounting categories within the research model, not 47
functional positive admissions. Active authority tables are not claimed to be admitted under pristine native openers.

### 2.2 Pristine Native Database & Opener Incompatibility

Pristine native authority databases are instantiated without recorder tables, triggers, or TEMP witnesses:

- **Filesystem modes:** The database directory is strictly `0700` and the SQLite database file is strictly
  `0600`. Any `-wal` or `-shm` sidecars inherit `0600`.
- **Request opener validation:** Opened via unchanged `openSensorAuthorityRequestV10({ dbPath, Database, fs })`,
  verifying `user_version = 10`, `foreign_keys = ON`, `busy_timeout = 5000`, `journal_mode = WAL`,
  `synchronous = FULL`, and matching `expectedV10Fingerprint()`.
- **Opener fingerprint incompatibility:** Installing permanent recorder tables (`_bw_meta`, `_bw_journal`,
  `_bw_tx_touches`) or schema triggers mutates `sqlite_master`, causing `openSensorAuthorityRequestV10` to fail
  closed with `'Sensor authority V10 fingerprint is invalid.'`. Database contents remain unaltered after a
  failed opener.
- **Inadequacy of alternative coupling mechanisms:** Temporary triggers (`TEMP`) are strictly connection-local
  and are neither durable nor enforced across independent application processes. Proxy connections and attached
  journal databases do not provide atomic, durable cross-process transaction coupling without altering the
  canonical connection lifecycle.

### 2.3 Functional Runtime Methods (Exercised Only)

Native cohorts genuinely execute real runtime service and domain methods in isolation:

- **Ingest workflows:** `admitIngest` issues an admission lease; valid batch and gap marker ingestion succeeds;
  exact idempotent replay returns acknowledged status; conflicting payload hashes reject; draining maintenance
  accepts preadmitted work while rejecting new admissions; hold maintenance refuses until work is drained;
  heartbeat updates timestamps; and release maintenance restores normal admission.
- **Assignment transitions:** `domain.assign` creates staged logical series and name reservations; cancellation
  verifies non-zero pre-state and absent post-state; `machine.fetch` publishes transitions; premature commit
  and cancel after publish fail closed; `machine.acknowledge` and `machine.receipt` sign artifacts with canonical
  HMAC (`v3.hmac`) using disposable secrets; staged cleanup runs before ingest; closing watermark violations
  reject; and trigger-created state events persist across connection close and reopen.
- **Separate-process concurrency:** The cohort resolves the actual active generation; two distinct Node processes
  independently open the database and acquire admitted leases before either may ingest its distinct sequence.
- **Process interruption:** Committed data survives a child process receiving `SIGKILL` and subsequent reopening;
  native admission remains blocked. This qualifies process-interruption survival, not physical power-loss or
  storage-controller durability.
- **File cohort entrypoints:** Exercised through genuine service APIs:
  - *Weights:* `record` (valid, replay, conflict, correction), `preference`, `target` (set, archived reject, clear).
  - *Lengths:* `record`, `replay`, `preference`; `target` is explicitly blocked (`LENGTH_TARGET_WORKFLOW_UNAVAILABLE`).
  - *Profiles:* `get`, `put` and `delete` with strict `context_epoch` and revision conflict rejection.
  - *Continuity:* `reserveEvent`, conflict rejection, `publishReservedEvent`, and `cancelReservation`.
  - *Registry & Baseline:* `saveRegistry` CAS mismatch rejection and `createAtomicBaselinePersistence` expected JSON CAS checks.
  - *Observations:* Append newline repair at EOF, byte-for-byte preservation of malformed lines, blanks, and invalid
    UTF-8 bytes, and controlled replacement.
- **Admission disposition:** All native file roots (`N`, `T`, `R`) report `admissionDisposition: 'BLOCKED'`.
  Missing contracts are explicitly cataloged: `care-partial-append-uncertainty`, `pending-continuity-reservations`,
  `baseline-regeneration-marker`, `lengths-target`, and `unsupported-categories-nonfsync`.
- **Per-root refusal reporting:** Actual coordinator negative cut refusal counts for Roots `A`, `N`, `T`, and `R`
  are recorded directly from the qualified run (9 refusals per scale; positive native admission remains `UNMET/HELD`).

### 2.4 Coordinator Seam & Nonforgeable Source Context

- **Source context binding:** Native sources register an immutable `sourceContext` through a private `WeakMap`
  binding `db.name`, canonical `realpath`, and root identity.
  - **Pre-cursor refusal:** Candidate preparation and sealing evaluate `assertSourceContextEligible`. Any pristine
  native context is refused immediately with `UnsupportedNativeSourceError` before `barrier.drain()`,
  `dbRecorder.cursor()`, `filePublisher.cursor()`, oracle pinning, seal creation, transport, or publication.
- **Borrowing rejection:** Passing a recorder from another cohort with a native source context is rejected with
  `BORROWED_RECORDER_BINDING_MISMATCH`. Cloned, forged, or unauthenticated contexts reject with `FORGED_SOURCE_CONTEXT`.
- **Arbitrary terrarium injection:** `terrariumId` (e.g. `'forest-1'`) is dependency-injected into fixture
  construction, verifying explicit registration with zero fallback to default `'terra'`.
- **Cooperative security boundary:** Protection mechanisms operate within the cooperative same-UID model. Malicious
  same-UID processes or root-level modifications are outside the model; filesystem locks and in-process hashes
  do not guarantee containment against hostile local users.

## 3. Measured Routine-Cost Qualification Matrix Design

### 3.1 Test Scales and Workload Profiles

The qualification harness evaluates three scale tiers:

1. **Scale 128:** 128 seed sensor events.
2. **Scale 512:** 512 seed sensor events.
3. **Scale 2048:** 2,048 seed sensor events.

Each scale evaluates two workload profiles across two successive cuts, each consumed by both Restic and BorgBackup:

- **Fixed-change workload:** Identical 4 care measurements + 4 observation rows + committed database delta
  (32 rows: 16 late rows below earlier rowid maximums and 16 later rows above maximums; all rowids $> 2^{53}$)
  plus continuity, profile, and media mutations across Cut 1 and Cut 2. Cut 1 is re-verified after Cut 2.
- **Idle workload:** Replaces the final changed cut with a zero-change cut, asserting zero delta payload generation
  without claiming two changes in the idle case.
- **Process conditions:** Two repeats under fresh Node process versus reused Node process conditions. Kernel
  page cache coldness, physical hardware operations, and privileged commands are not assumed.

### 3.2 Measurement Instrumentation & Role Disjointness

- **Outer strace:** Traces root and non-exec child threads using `strace -f -b execve`.
- **Independent traces:** Native backup and readback phases run with independent strace sessions and GNU time.
- **Disjoint role buckets:** Syscall I/O is partitioned across mutually exclusive boundaries:
  - `source`: Application roots `N`, `T`, `R`.
  - `fileWitness`: Publication journals and change logs.
  - `sharedAuthorityDb`: `sensor-authority.db` and `-wal`.
  - `staging`: Dedicated scratch directories.
  - `metadata`: Seals and publication records. Manifests inside staging remain counted in staging I/O;
    their logical metadata sizes are additionally disclosed, not added again as physical reads.
- **Coordination SHM extent:** Extents mapped from `.db-shm` are accounted as coordination metadata extents,
  not payload read bytes.
- **Calibration probe:** Fresh strace probe must measure exactly 42 bytes under classic mode (`CALIBRATION_PROBE_EXACT_42`).
  Unknown source file descriptors, memory mappings, `io_uring` instances, or overlapping boundaries fail closed to `null`.
- **Syscall vs. logical separation:** In-process logical byte counters are strictly separated from syscall I/O.
  The added overhead of writer-with-witness coupling is `NOT_SEPARATELY_MEASURED`; bare native writer baselines
  are reported separately.
- **Reused-process group envelopes:** Startup and unassigned I/O belong to the overall group envelope and are
  explicitly **NON-ADDITIVE** with trial marker windows.
- **Distinct phase reporting:** Execution phases are separately measured and reported: seed, setup, capture hashes,
  staging, sync, locks, WAL, inventory, source oracle materialization, transport readback, namespace parent, oracle
  comparison, publication, resume, and close.

### 3.3 Mandatory Disclosures & Incompleteness

- **Child namespace metrics:** Namespace child CPU/RSS, physical source I/O, and default runtime I/O are `NOT_MEASURED`.
- **Workflow incompleteness:** Whole-workflow status is **`INCOMPLETE`** because execution subtrees detach from the
  root node measurement; this is an empirical characterization, not an efficiency `PASS`.
- **Witness overhead:** Witness overhead is `NOT_SEPARATELY_MEASURED`.
- **Scaling invariants:** Literal $O(1)$ scaling, engine rankings, and source/signer authenticity are `NOT_CLAIMED`.
- **Dataset context:** Disclosed as tiny generated event databases and fixture files, not multi-year hardware qualification.
- **Owner F recommendation:** Production permission remains **`HELD`**.
- **Numerical quotas:** Preserves existing quotas (1 MiB registry/baseline/prefs, 256 KiB profile/config, 5,000 entries /
  50 MiB per-entry / 512 MiB aggregate). Unmeasured quantitative ceilings are not invented.

### 3.4 Source Provenance Capture & Legacy Run Integrity

- **Versioned source provenance:** Provenance capture uses algorithm `sha256-root-relative-v2+scope`, hashing all
  `.js`, `.json`, and `.sql` source files across bounded roots: `lib`, `tests/helpers`,
  `tools/blue-whale/bw-c20-durable-admission`, `tools/blue-whale/bw-c20-source-proof`,
  `tools/blue-whale/bw-c20-synthetic-evaluation`, `package.json`, and `package-lock.json` (519 files).
  The frozen measurement source digest is `05301271c7d55d193d4617cbe019ecfe073bf409d4ed3bfe30f7ecec9e91f6f5`
  bound to base commit `c9398c2bb28aaaf4276db23378e2ad41062f74ff`.
  Earlier runs A and C executed without full outside-source measurement manifests and remain preserved as
  `PRELIMINARY_UNQUALIFIED`; no retroactive hash credit is assigned.
- **Two source-qualified measurement runs:** The final 24-case dataset combines two runs sharing the identical
  recorded source digest `05301271...`: the primary run (22 cases: 12 fresh trials and 5 reused groups [10 cases],
  plus 3 separate native writer cohorts) whose driver dropped before the missing reused 2048 idle group, and a
  separate completion run (2 cases: reused 2048 idle pair). Both runs have recorded source manifests validated via
  `readEvidenceContext` and `determineEvidenceQualification(context, context)`.
- **Postprocessing analyzer difference disclosure:** Postprocessing analysis was performed by harness digest D
  (`0e7497fb80b56579d6aacc83287887a8fc3516350ad65abe001faf0b116c469b`). The difference from capture digest
  `05301271...` is safely disclosed: it reflects a timing-log mode compatibility fix in the postprocessing recovery
  helper (`{ allowPrivateTimingLog0644: true }`), preserving raw timing log files with mode `0644` in `0700`
  directories without altering original measurements or requiring native reruns.
  The receipt's generic `metadata.harnessDigest` names this analyzer digest, not the measurement digest;
  `measurementSources[].measurementHarnessDigest` names the separately recorded capture source.
- **Analysis binding and post-analysis byte check:** Appended private analysis records bind artifact identity
  (output SHA, time log SHA, trace log SHA) with explicit post-analysis re-fingerprinting asserting byte-for-byte
  invariance.
- **Installed dependency binary attestation:** Attestation of installed third-party binaries is LIMITED; verified
  engine pins (`RESTIC_SHA256`, `BORG_SHA256`) and sandbox prerequisites are checked in a dedicated gate, not
  generalized as arbitrary binary attestation.

### 3.5 Measured Empirical Qualification Findings

The writer-boundary and routine-cost qualification matrix was executed across all 24 cases (12 fresh trials, 12 reused
trials across 6 groups) and three bare native writer baselines under controlled classic I/O (`--trace-mode classic`,
`io_uring_setup` faulted `ENOSYS` per child). All 24 cases and 3 native baselines achieved `measurementStatus: 'COMPLETE'`.
The original parent driver envelope is `null` (`NOT_MEASURED`); no fabricated whole-workflow completion time or
grand-total phase sum is asserted.

#### 3.5.1 Fresh-Process Qualification Matrix (12 Trials)

The 12 fresh-process trials evaluate scales 128, 512, and 2,048 under fixed-change and idle workloads across two repeats.
Metrics reflect observed ranges across Repeat 1 and Repeat 2:

| Scale | Workload | Repeat Range | Elapsed (s) | User CPU (s) | Sys CPU (s) | Max RSS (KB) | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Meta R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 128 | fixed-change | 1–2 | 90.06–90.12 | 45.12–45.22 | 10.69–10.71 | 210,280–213,816 | 878,456 / 165,070 | 3,487,056 / 1,608,352 | 1,218,674 / 1,426,548 | 4,384,861 / 1,120,589 | 32,342 / 270,418 |
| 128 | idle | 1–2 | 90.07–91.00 | 44.81–45.07 | 10.83–10.89 | 237,416–242,968 | 744,430 / 135,516 | 3,426,070 / 1,435,600 | 1,065,354–1,065,357 / 1,235,918–1,235,922 | 4,339,509–4,339,533 / 1,098,319–1,098,326 | 32,342 / 270,357–270,360 |
| 512 | fixed-change | 1–2 | 107.59–108.13 | 50.00–50.13 | 14.05–14.23 | 341,464–379,376 | 3,307,640 / 602,446 | 4,035,920 / 1,833,752 | 4,398,657 / 5,153,006 | 14,231,354 / 3,539,876 | 32,342 / 913,237 |
| 512 | idle | 1–2 | 108.06–108.65 | 50.27–50.28 | 14.13–14.22 | 308,636–314,400 | 2,826,478 / 498,780 | 3,962,646 / 1,636,352 | 3,874,770 / 4,498,492 | 14,185,996 / 3,517,603 | 32,342 / 913,176 |
| 2048 | fixed-change | 1–2 | 176.80–177.13 | 70.72–70.83 | 27.51–27.64 | 604,424–646,104 | 13,087,256 / 2,362,432 | 6,182,224 / 2,591,512 | 17,178,326 / 20,125,939 | 53,744,747 / 13,243,660 | 32,417 / 3,484,519 |
| 2048 | idle | 1–2 | 304.54–433.00 | 74.02–77.90 | 30.15–32.30 | 620,844–639,364 | 11,211,262 / 1,961,272 | 6,108,950 / 2,394,112 | 15,166,939 / 17,609,599 | 53,699,266 / 13,221,328 | 32,417 / 3,484,458 |

*Key finding on idle final cut:* In all idle trials, the final cut generated exactly zero delta payload bytes.
The non-zero CPU ranges above cover the whole workload, including seed and Cut 1; they are not the
cost of the idle cut alone. Its measured phase costs appear below. No zero-CPU claim is made.

##### Cut 2 writer and capture windows

These ranges use only the named Cut 2 marker windows in the two fresh-process repeats. CPU is
root-process user plus system CPU; logical hashed bytes are not added to syscall I/O. The writer
phase includes witness work but is not a separately isolated coupling-overhead estimate.

| Scale | Workload | Phase | Wall (ms) | Root CPU (ms) | Source read (bytes) | Witness read (bytes) | Shared DB read (bytes) | Staging write (bytes) | Logical hashed bytes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 128 | fixed-change | writer-with-witness | 315.43–502.10 | 40.86–45.69 | 131,044 | 150,047 | 7,738 | 0 | 673,871 |
| 128 | fixed-change | staging-io | 65.22–71.02 | 10.52–10.84 | 0 | 3,273 | 3,869 | 282,088 | 507,514 |
| 512 | fixed-change | writer-with-witness | 376.08–519.94 | 71.66–75.13 | 478,180 | 520,614 | 7,738 | 0 | 747,986 |
| 512 | fixed-change | staging-io | 69.23–98.36 | 12.53–19.48 | 0 | 3,273 | 3,869 | 818,943 | 1,044,372 |
| 2048 | fixed-change | writer-with-witness | 417.64–565.67 | 141.66–141.94 | 1,873,012 | 2,008,123 | 7,738 | 0 | 1,045,547 |
| 2048 | fixed-change | staging-io | 98.78–119.87 | 36.52–38.14 | 0 | 3,273 | 3,869 | 2,970,694 | 3,196,172 |
| 128 | idle | staging-io | 65.92–67.08 | 5.50–5.69 | 0 | 0 | 3,869 | 259,818–259,820 | 465,259–465,261 |
| 512 | idle | staging-io | 32.75–68.43 | 9.89–12.30 | 0 | 0 | 3,869 | 796,670 | 1,002,111 |
| 2048 | idle | staging-io | 83.64–113.54 | 44.07–60.14 | 0 | 0 | 3,869 | 2,948,362 | 3,153,803 |

Zero delta payload does not mean zero staged metadata. History-dependent manifests and references
still produce staging writes and hash work. Zero observed source reads in a capture window does not
erase the preceding writer's history-dependent reads or establish constant-cost whole-workflow behavior.

#### 3.5.2 Reused-Process Shared Group Envelopes (6 Groups)

Reused-process trials execute in pairs within long-lived Node worker processes. The process GNU time envelope covers
the entire group lifecycle and is **NON-ADDITIVE** with trial marker windows:

| Group ID | Scale | Workload | Process Scope | Elapsed (s) | User CPU (s) | Sys CPU (s) | Max RSS (KB) | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Meta R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `group-128-fixed-change` | 128 | fixed-change | Whole group | 215.99 | 95.61 | 24.80 | 227,636 | 1,756,912 / 330,212 | 6,974,112 / 3,216,704 | 2,437,678 / 2,853,212 | 8,769,770 / 2,241,192 | 64,684 / 540,842 |
| `group-128-idle` | 128 | idle | Whole group | 188.78 | 93.16 | 23.30 | 246,548 | 1,488,860 / 271,072 | 6,852,140 / 2,871,200 | 2,130,894 / 2,471,904 | 8,679,066 / 2,196,652 | 64,684 / 540,720 |
| `group-512-fixed-change` | 512 | fixed-change | Whole group | 217.71 | 100.28 | 28.98 | 343,808 | 6,615,280 / 1,204,964 | 8,071,840 / 3,667,504 | 8,797,638 / 10,306,120 | 28,462,708 / 7,079,752 | 64,684 / 1,826,474 |
| `group-512-idle` | 512 | idle | Whole group | 217.75 | 100.06 | 28.79 | 339,804 | 5,652,956 / 997,600 | 7,925,292 / 3,272,704 | 7,749,720 / 8,997,044 | 28,371,992 / 7,035,206 | 64,684 / 1,826,352 |
| `group-2048-fixed-change` | 2048 | fixed-change | Whole group | 353.32 | 140.61 | 55.44 | 599,248 | 26,174,512 / 4,724,940 | 12,364,448 / 5,183,024 | 34,356,994 / 40,251,992 | 107,489,494 / 26,487,320 | 64,834 / 6,969,038 |
| `group-2048-idle` | 2048 | idle | Whole group | 353.01 | 141.76 | 54.75 | 653,388 | 22,422,492 / 3,922,588 | 12,217,900 / 4,788,224 | 30,334,146 / 35,219,286 | 107,398,532 / 26,442,656 | 64,826 / 6,968,908 |

#### 3.5.3 Bare Native Writer Baselines

Three standalone native writer baselines were evaluated without witness instrumentation coupling. Added physically
coupled witness overhead is `NOT_SEPARATELY_MEASURED`; these baselines document uninstrumented operational costs:

| Scale | Status | Source R/W (bytes) | Shared DB R/W (bytes) | Witness R/W (bytes) | Staging R/W (bytes) | Metadata R/W (bytes) | Other R/W (bytes) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 128 | COMPLETE | 102,043 / 41,465 | 7,136,592 / 1,806,288 | 0 / 656 | 0 / 0 | 0 / 0 | 4,036,337 / 2,199,412 |
| 512 | COMPLETE | 254,107 / 117,497 | 8,635,728 / 2,027,544 | 0 / 656 | 0 / 0 | 0 / 0 | 4,036,042 / 2,199,150 |
| 2048 | COMPLETE | 868,651 / 424,769 | 14,685,520 / 2,760,656 | 0 / 659 | 0 / 0 | 0 / 0 | 4,036,051 / 2,199,200 |

*Auxiliary Fixture Note:* Low-watermark and incompatibility fixture I/O is included under `other`, not the principal authority bucket.

#### 3.5.4 Native Boundary Refusals & Model Matrix

The coordinator seam (`assertSourceContextEligible`) was evaluated under pristine native database context. In every case,
unauthorized incremental native admission was refused prior to cursor drain, barrier, or seal creation:

| Scale | Refusal Checks | Downstream Calls | Seals Created | Publications Created | Positive Native Admission | Refused Actions Catalog |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 128 | 9 PASSED | 0 | false | false | UNMET/HELD | `actual-prepare-pristine-refused`, `actual-prepare-recorded-cohort-refused`, `actual-seal-before-drain-cursor-oracle-refused`, `actual-prepare-N-refused`, `actual-seal-N-refused`, `actual-prepare-T-refused`, `actual-seal-T-refused`, `actual-prepare-R-refused`, `actual-seal-R-refused` |
| 512 | 9 PASSED | 0 | false | false | UNMET/HELD | Same 9 coordinator actions refused before cursor/drain/seal |
| 2048 | 9 PASSED | 0 | false | false | UNMET/HELD | Same 9 coordinator actions refused before cursor/drain/seal |

- **Supported Model Matrix:** All 47 authority tables defined in `source-spec.js` are accounted for:
  34 active authority tables, 7 blocked migration tables, and 6 dropped touch markers (see Section 2.1).
  Structural classification confirms accounting bounds; it does **not** grant positive native admission.
- **File Cohorts:** Roots `N`, `T`, and `R` have incremental admission strictly `BLOCKED` with 5 missing contracts noted:
  `care-partial-append-uncertainty`, `pending-continuity-reservations`, `baseline-regeneration-marker`, `lengths-target`,
  and `unsupported-categories-nonfsync`.

#### 3.5.5 Dual-Engine Verification & 41-Table Invariant

Snapshots were created and verified across both Restic 0.19.1 and BorgBackup 1.4.5:

- **Snapshot Points:** 3 point-in-time snapshots per trial (Cut 0 seed, Cut 1 delta, Cut 2 delta/idle) = 72 snapshot points per engine (144 total).
- **Source Verification:** In every trial, all 41 included authority tables matched independent SQL oracle expectations (`sourceCompared: true`).
- **Retention Invariant:** Both engines maintained verified retention across all cuts; Cut 1 was re-verified after Cut 2 commit without corruption.

#### 3.5.6 Disclosures, Scaling Caveats & Incompleteness

- **Work Scaling Caveat:** Source reads and staging work grow with accumulated history (fresh fixed-change source reads: 878 KB -> 3.31 MB -> 13.09 MB; staging reads: 4.38 MB -> 14.23 MB -> 53.74 MB). The isolated Cut 2 windows also show growing writer reads, staged metadata, and logical hash work. These three tiny scales do not establish an asymptotic bound; literal $O(1)$ scaling is **NOT CLAIMED**, no engine ranking is asserted, and no production adoption recommendation is made.
- **Root Node Overall Scope:** Root totals include seed setup, all cuts, readbacks, and audit verification; they do not represent routine capture alone. Fresh calibration is validated separately before worker execution and is not assigned to the worker trace totals.
- **Mandatory Disclosures:**
  - `defaultRuntime`: `NOT_MEASURED` (the controlled classic trace does not qualify default-runtime I/O).
  - `physicalSource`: `NOT_MEASURED` (hardware controller and physical flash caching outside model).
  - `namespaceChildCpuRss`: `NOT_MEASURED` (child namespace metrics not isolated).
  - `witnessOverhead`: `NOT_SEPARATELY_MEASURED` (physically coupled delta unmeasured).
  - `wholeWorkflowCompleteness`: `INCOMPLETE` (execution subtrees detach from root measurement).
  - `scalingInvariants`: `NOT_CLAIMED` (routine cost scales with history).
  - `datasetContext`: `TINY_GENERATED_DATAFRAMES` (synthetic test scale, not production data).
  - `ownerFRecommendation`: `HELD` (production implementation remains unauthorized).

#### 3.5.7 Explicit Evidence Ledger

| Category / Invariant | Status | Finding / Evidence Scope |
| :--- | :--- | :--- |
| Functional Service & Domain Methods | PASS | Exercised in isolation: ingest, assignments, concurrency, SIGKILL survival, file cohort APIs. |
| Generated Routine-Cost Matrix | PASS | 24 trials completed (12 fresh + 12 reused across 6 groups); `measurementStatus: 'COMPLETE'`. |
| Root Trace Calibration Probe | PASS | Classic strace probe measured exactly 42 bytes (`CALIBRATION_PROBE_EXACT_42`). |
| Native Archive Binding & Dual-Engine Readback | PASS | Restic and Borg snapshots verified across Cuts 0–2; Cut 1 verified after Cut 2; 41 tables equal. |
| Negative Cuts & Coordinator Seam Refusal | PASS | 9 coordinator refusals per scale; 0 downstream calls; 0 seals; 0 publications. |
| Source Code Provenance | QUALIFIED | Algorithm `sha256-root-relative-v2+scope`, base `c9398c2b`, 519 files; measurement digest `05301271...`. |
| Default Runtime & io_uring Attribution | NOT_MEASURED | No qualifying default-runtime evidence; controlled classic fallback evaluated. |
| Physical Source & Storage I/O | NOT_MEASURED | Hardware page cache, storage controller buffers outside cooperative model. |
| Namespace Child Process CPU & RSS | NOT_MEASURED | Child process cgroups and namespace-internal resource overhead not isolated. |
| Parent Driver Execution Envelope | NOT_MEASURED | Original parent driver dropped silently; envelope is `null` (reconciled honestly). |
| Coupled Witness Overhead | NOT_SEPARATELY_MEASURED | Bare native baselines reported separately; witness coupling delta not isolated. |
| Positive Native Incremental Admission (A, N, T, R) | BLOCKED / UNMET/HELD | Incremental native admission blocked; schema fingerprint immutable; positive admission UNMET. |
| Production Implementation (BW-C20:F / BW-C20:I) | HELD | Production engine, wire format, automated scheduling, and retention/GC remain strictly HELD. |

*Validation & Review Status:* 37 integration test suites (304 tests) passed prior to the timing repair; 26 focused repair
tests passed and received security approval; structural gates pass. Release acceptance requires exact full-gate, PR
reviews, and merged SHA checks; delivery PR records actual results.

## 4. Origin Hardening & Verification

### 4.1 Isolated Namespace Execution

- **Bubblewrap isolation:** Independent child reconstruction executes under `bwrap` with a dedicated read-only
  root filesystem, private `tmpfs` mounts, and dropped privileges within the cooperative same-UID model.
- **Source denial:** Positively existing outside paths and authority database files are verified inaccessible inside
  the container. Reconstructed targets must produce exact matches across all 41 included tables without accessing denied roots.
- **Origin registration:** Reconstruction origins are registered in a private `WeakMap` recording namespace type,
  denial paths, native engine receipts, archive identifiers, and table counts.
- **Anti-tamper checks:** Cloned, relabeled, rebounded, cross-cut, or simulated artifacts are rejected prior to
  candidate publication.

## 5. Reproducible Execution & Operational Commands

### 5.1 Verification Commands

All qualification suites are executed with Node 22.22.1, standard umask `022`, and disk-backed `TMPDIR`:

```bash
# Run focused native evidence and qualification suites
node node_modules/jest/bin/jest.js --coverage=false --runInBand \
  tests/blue-whale-bw-c20-durable-native-evidence.test.js \
  tests/blue-whale-bw-c20-durable-native-qualification.test.js \
  tests/blue-whale-bw-c20-durable-qualification-cli.test.js \
  tests/blue-whale-bw-c20-durable-qualification-source-provenance.test.js \
  tests/blue-whale-bw-c20-durable-qualification-receipt.test.js
```

*(Note: `.git/ex02-toolset/node/bin/node` is an incidental checkout-local toolset example and can be replaced
with any standard Node 22 binary).*

### 5.2 Dry-Run and Full Matrix CLI Invocations

```bash
# Dry-run qualification check
node tools/blue-whale/bw-c20-durable-admission/run.js --qualification

# Full matrix execution across scales 128, 512, and 2048 under classic trace mode
node tools/blue-whale/bw-c20-durable-admission/run.js --qualification --execute \
  --scratch-root "$FRESH_PRIVATE_ROOT" \
  --tools-dir "$VERIFIED_ENGINE_DIR" \
  --scales 128,512,2048 \
  --cuts 2 \
  --engines restic,borg \
  --trace-mode classic
```

### 5.3 Operational Security Rules

- **Fresh roots only:** Existing directories cannot be adopted; positive `lstat` requires `ENOENT` before exclusive
  creation with mode `0700`.
- **Zero credential leaks:** Private keys, authentication tokens, and secret canaries are never published into
  curated summaries.
- **Empirical companion receipt (pending final review):** Curated empirical results are recorded in companion
  receipt [`blue-whale-bw-c20-qualification-receipt.json`](blue-whale-bw-c20-qualification-receipt.json) (24 evaluated
  cases, three native writer baselines, versioned source provenance, and disjoint role attribution; empirical receipt
  pending final review and release gates).
- **Deployment policy:** No application deployment or live production mutation is warranted; this contract governs
  offline evaluation tooling and documentation only.
