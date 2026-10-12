# Blue Whale BW-C20: Synthetic Feasibility and Evidence Spike Report

> **Specification & Evaluation Receipt:** Bounded synthetic feasibility, resource accounting, and
> engine capability spike evaluation report for Project Blue Whale workpackage `BW-C20`.
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent Owner daily incremental
> backup decisions, the delivered incremental contract gate specification ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md)),
> and the Owner decision approving `BW-C20` under Option B roadmap dependencies (see execution tracker
> [`docs/projects/project-blue-whale.md`](../projects/project-blue-whale.md)).
>
> **Status:** Bounded synthetic feasibility evidence delivered and recorded. Curated numeric metadata is
> published in the companion receipt [`docs/features/blue-whale-bw-c20-synthetic-evaluation-receipt.json`](blue-whale-bw-c20-synthetic-evaluation-receipt.json).
> While the fixture test harness passed all procedural and integrity assertions (`fixture_procedure_status: PASS`),
> **POLICY CONFORMANCE IS NOT DEMONSTRATED** for routine incremental I/O: total source work scales with accumulated
> history rather than remaining delta-bounded. Strictly **no production code modifications**, no dependency manifest
> additions, no archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off), no operational export
> profile execution (`BW-C02`), and no production service deployment. All Slice F (Foundation) and Slice I (Integrated
> Proof) actual implementation remains strictly **HELD** following this spike.

---

## 1. Executive Findings and Mandatory Disclosures

The parent integration lane executed the independent synthetic evaluation harness across three dataset scales
(128, 512, and 2,048 historical sensor events; scales 128/512/2048) comparing candidate engines (Restic 0.19.1 and
BorgBackup 1.4.5) against existing repository baseline controls (SQLite Backup API + full positive DLA iteration,
and full compression of already-projected application/sensor trees).

Execution was initiated at `2026-10-07T02:26:21.241Z` and completed at `2026-10-07T02:28:49.154Z` (raw report
SHA-256 `be7a4eda8fa196694a57fcb6d844c93281c4db7a793bcf9cfe8b14e0dd56018b`, harness aggregate SHA-256
`eb1b6b72936f0e64ff2173c579b81ac1f716bd4669f3b12b41e548e9d2016a1a`).

### 1.1 Four Mandatory Public Disclosures

In accordance with general and security review approvals, the following disclosures govern interpretation of
these findings:

#### Disclosure 1: Procedural Pass vs. Policy Conformance Failure

- **Fixture Procedure Status (`PASS`):** The test harness executed cleanly: all 18 targeted fault injection outcomes
  (3 fault types across 2 engines and 3 scales) passed; application/authority files matched source size and SHA-256,
  and media files additionally matched modification times within 2,000 ms tolerance. Independent SQL typed encoders verified
  data integrity.
- **Incremental Policy Conformance (`NOT DEMONSTRATED`):** Procedural success does **NOT** equal policy compliance.
  The current overall workflow does **NOT** meet the Owner's incremental I/O direction.
- **Source Adapter Limitations:** The `BW-C20` experimental witness adapter used in this harness was supplied
  with an artificial, complete fixture change list. Even if the downstream engine chunks efficiently, this does
  **NOT** prove that a production source adapter exists for all 47 live authority tables or that global coherent
  cross-root cuts can be captured without full scans. The baseline 47 tables in the fixture populated only 16
  tables (25 empty, 41 projected, 6 dropped); this does not constitute full source coverage of real authority.

#### Disclosure 2: Borg Cache Timestamps and Restic No-Change Boundaries

- **Borg No-Change / Delta Counts (`NOT_REPRESENTATIVE`):** Borg re-read source files during no-change phases
  (200,568 bytes at scale 128; 531,275 bytes at scale 512; 2,133,570 bytes at scale 2048) because fixture creation
  copied payload files in rapid bursts with identical/coarse timestamps. Borg's design deliberately excludes files
  with the newest timestamp from its files cache to protect against race conditions. This is a known cache-safety
  behavior under synthetic fixture bursts, **NOT an engine defect or engine ranking**. Steady-state cache efficacy
  was `NOT_EVALUATED`.
- **Restic Zero-Read Boundary:** Restic reported 0 source payload read bytes during no-change runs ONLY under the
  specific tested fixture conditions (matching mtime, size, and inode under standard metadata). This is **not an
  adversary-resistant guarantee**, does not account for complex source producers, and does not prove backup health
  without an independent readback scrub.

#### Disclosure 3: Delta Capture Scaling and Source Work Growth

- **Fixed Delta Input:** The evaluation applied an identical, fixed delta across all three scales: exactly 32
  committed sensor events (with older observed timestamps committed after the prior cut), actual Purpose and
  current series updates, and an observation append (care logs were unchanged).
- **Source Work Scales with History:** Despite the delta remaining constant at 32 rows plus fixed metadata changes
  and an observation append, measured source read work scaled upward with accumulated history:
  - Scale 128: **886,173** source read bytes
  - Scale 512: **1,331,381** source read bytes
  - Scale 2048: **3,114,165** source read bytes
- **Root Cause:** Full V10 source validation (`PRAGMA integrity_check`, foreign key validation), rewriting of
  growing metadata tables, and observation re-filtering force the source capture stage to do work proportional
  to total history size ($O(N)$), failing the intended incremental scaling. Furthermore, the current DLA Class A
  framed table root includes an ordered row count prefix, requiring sequential re-hashing of historical rows.
- **Engineering Implication:** Adopting a candidate deduplication tool (Restic or Borg) does not solve source-side
  I/O bottlenecks. Source witness tracking, incremental database validation, and composable commitments require
  dedicated design and research spikes before Slice F implementation can be authorized. No proposed format or cursor
  is chosen under this research protocol.
- **Data Boundaries:** Source `int64` rowids exceeding $2^{53}$ were evaluated in committed source rows. TEXT BOM,
  BLOB edge cases, and negative zero (`-0.0`) in SQLite V10 domain rows were `NOT_EVALUATED` (covered only by
  independent cell unit vectors). The ZIP control is strictly "Current Compression of ALREADY projected app/sensor
  tree" (source projection measured separately; no raw camera frames in ZIP). Per-control cloned database preparation
  was performed outside timed windows to isolate measurements, leaving original database hashes untouched.

#### Disclosure 4: Review, Gate, and Sandbox Boundaries

- **Separate Release Evidence:** At research capture time the final integrated gate (`npm run ci:all`) and hosted
  GitHub CI were still owed. Their independent release results belong to the milestone PR, not this numeric
  research receipt. Procedural success in this spike does not establish merged repository acceptance.
- **Parent Unit Evidence:** The parent harness includes 73 portable Jest tests across 6 suites passing cleanly
  without external vendor binary prerequisites.
- **Engine Sandbox Verification & Negative Drills:**
  - Restores ran with clean HOME and cache directories, consuming 0 source read bytes during extraction.
  - 18 targeted fault injection outcomes were evaluated (3 fault types across 2 engines and 3 scales).
  - `corruptedBase`: corrupting one byte at offset 0 verified integrity-check failure on a disposable repository
    copy, isolating source files by construction; Borg offset 0
    tests segment-header integrity, not full interior chunk corruption.
  - `wrongPassphrase`: tested against the application repository only (list/snapshots verifying exact authentication
    error); restore and media repositories were not tested with wrong passphrases; memory wiping and cross-repo key
    rejection were `NOT_EVALUATED`.
  - `killedProcess`: active backup worker terminated with `SIGKILL` under observed lock; stale locks were explicitly
    broken/unlocked on the owned disposable copy before integrity checking (locks are not automatically released
    cleanly on restart).
  - Media verification: `oracle.verifyPngStructure` checked structural chunk layout; exact media bytes were verified
    via SHA-256 equality to source. Restored frame CRC assertions were not independently evaluated. This does **NOT**
    qualify raw camera JPEG handling or satisfy `BW-C12`.
  - Physical I/O counters: reported as `NOT_MEASURED` because source-specific physical disk reads were not
    instrumented; warm page cache does not imply physical disk transfers never occur in production.

---

## 2. Empirical Benchmark Measurements

All measurements were obtained under **warm / uncleared OS page cache** conditions. Syscall-level source reads
were captured via calibrated strace probes (`-s0` buffer offset parsing, calibrated against 42 baseline probe bytes).
Source-specific physical block I/O was `NOT_MEASURED`: the harness did not instrument that dimension, and warm
cache conditions do not establish that no physical disk transfers occurred.

### 2.1 Table 1: Source Work and Baseline Controls vs. Growing History

Measurements compare source-side read work and staging disk writes for a **fixed 32-row delta** against full
baseline controls measured during the **no-change phase** (differing phases, not a same-state head-to-head):

| Scale (Events) | Fixed Delta Rows | Delta Source Read Bytes (Strace) | Delta Source-Capture Staging Write Bytes (Restic / Borg Lanes) | No-Change Full DLA Source Read Bytes (Control) | No-Change Full DLA Staging Write Bytes (Control) | No-Change Full DLA Hash Bytes (Control) | No-Change Projected ZIP Read Bytes (Control) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **128** | 32 | 886,173 | 88,079 / 88,061 | 791,355 | 5,774,106 | 519,122 | 201,385 |
| **512** | 32 | 1,331,381 | 288,161 / 288,143 | 975,675 | 6,320,367 | 1,821,225 | 798,065 |
| **2048** | 32 | 3,114,165 | 1,089,995 / 1,089,976 | 1,729,339 | 8,539,129 | 7,034,575 | 3,193,152 |

*Analysis:* Delta source read bytes scale from 886,173 bytes to 3,114,165 bytes as history grows from 128 to 2,048
events, despite the delta remaining a constant 32 sensor rows plus fixed metadata changes and an observation append. Full DLA and projected
ZIP controls reflect no-change baseline execution.

### 2.2 Table 2: Candidate Engine Performance (Restic vs. BorgBackup)

Measurements record application and media repository reads during no-change runs, engine-level delta read work,
and peak Resident Set Size (RSS) of the **delta source-capture worker**:

| Scale (Events) | Engine Candidate | No-Change App Read Bytes | No-Change Media Read Bytes | Delta Engine App Read Bytes | Delta Source-Capture Worker Max RSS (KiB) | Matched Files (App + Media) |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: |
| **128** | **Restic 0.19.1** | 0 | 0 | 151,906 | 78,152 | 49 (46 app + 3 media) |
| **128** | **BorgBackup 1.4.5** | 200,568 | 238 | 219,815 | 77,452 | 49 (46 app + 3 media) |
| **512** | **Restic 0.19.1** | 0 | 0 | 550,084 | 79,360 | 51 (46 app + 5 media) |
| **512** | **BorgBackup 1.4.5** | 531,275 | 476 | 814,514 | 79,428 | 51 (46 app + 5 media) |
| **2048** | **Restic 0.19.1** | 0 | 0 | 2,145,257 | 85,848 | 55 (46 app + 9 media) |
| **2048** | **BorgBackup 1.4.5** | 2,133,570 | 952 | 3,210,190 | 85,884 | 55 (46 app + 9 media) |

*Analysis:* The reported Max RSS reflects the Node.js source-capture worker process during delta staging. While vendor
engine CPU and memory were observed in private harness logs, these small synthetic runs do not prove that production
engines are bounded to ~85 MiB in full-scale production. Restic read 0 bytes during no-change runs under tested fixture
conditions. Borg re-read source files due to synthetic fixture timestamp bursts (Disclosure 2).

### 2.3 Table 3: Targeted Negative Fault Drills (18 Verified Outcomes)

Across all three scales (128, 512, 2,048) and both engines (Restic, Borg), 18 targeted outcomes were verified
(3 fault types $\times$ 2 engines $\times$ 3 scales = 18 outcomes):

| Drill Category | Target & Fault Injected | Verification Assertion & Scope Limits | Restic (Scales 128 / 512 / 2048) | Borg (Scales 128 / 512 / 2048) |
| :--- | :--- | :--- | :---: | :---: |
| **corruptedBase** | Single byte flipped at offset 0 of repository segment/pack file | Integrity check rejects corruption on a disposable copy; source isolation is by construction. Borg offset 0 tests segment-header integrity only. | PASS / PASS / PASS | PASS / PASS / PASS |
| **wrongPassphrase** | Invalid passphrase supplied on application repo list/snapshots | Decryption fails with exact auth error. Tested on app repo only; media repo and restore NOT tested; memory wiping NOT_EVALUATED. | PASS / PASS / PASS | PASS / PASS / PASS |
| **killedProcess** | `SIGKILL` delivered to active backup worker under lock | Lock observed; stale lock explicitly unlocked on disposable copy; prior snapshot IDs preserved. Not automatically released. | PASS / PASS / PASS | PASS / PASS / PASS |

---

## 3. Harness Architecture and Reproducibility

The evaluation harness operates strictly as an isolated, offline research runner:

```bash
node tools/blue-whale/bw-c20-synthetic-evaluation/run.js \
  --tools-dir <PRIVATELY_VERIFIED_CLI_DIR> \
  --scratch-root <FRESH_OWNED_PRIVATE_ROOT> \
  --engines restic,borg \
  --scales 128,512,2048 \
  --execute
```

- **CLI-Only Execution:** Uses privately verified binaries downloaded via TLS with pinned checksums
  (Restic `20d41426...`, Borg `1410e286...`).
- **Safety Flags:** Strictly no `--live-source` or production configuration flags. No root permissions or system-wide
  package installations.
- **Sanitized Metadata:** The companion receipt [`docs/features/blue-whale-bw-c20-synthetic-evaluation-receipt.json`](blue-whale-bw-c20-synthetic-evaluation-receipt.json)
  contains curated numeric metadata only; all raw file paths, environment variables, traces, and keys are omitted.

---

## 4. Architectural Conclusions and Next Steps

1. **Storage Engine Adoption Held:** The synthetic feasibility spike demonstrates candidate engine file ingestion
   and fault handling under specific fixture conditions. However, it does not prove general memory bounds or
   fail-closed guarantees under arbitrary corruption. Neither engine is adopted for production.
2. **Source Capture Bottleneck Identified:** The critical architectural finding is that **source-side capture work
   scales with total history** under current validation and table-rewrite primitives. Downstream repository
   deduplication cannot compensate for unoptimized source extraction.
3. **Slice F Implementation Held:** Production Slice F (Foundation) and Slice I (Integrated Proof) implementation
   remains strictly **HELD**.
4. **Next Step:** Present these empirical measurements for Owner review to guide downstream decisions on source
   witness strategy, incremental database validation, composable table commitments, and storage engine selection.
