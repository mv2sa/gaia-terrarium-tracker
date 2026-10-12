# Blue Whale BW-C20: Source-Side Scaling Design and Conditional Proof Report

> **Specification & Empirical Proof Report:** Bounded conditional source-side delta capture, witness observation, and same-host clean-environment reconstruction proof report for Project Blue Whale workpackage `BW-C20`.
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent daily backup decisions, the incremental contract gate ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md)), the first feasibility spike report ([`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](blue-whale-bw-c20-synthetic-evaluation.md)), and Owner decisions of 2026-10-07 authorizing a second conditional design and proof.
>
> **Status:** Empirical measurements delivered and recorded. Procedure status **`PASS`**; production policy conformance **`NOT_DEMONSTRATED`**. The mechanism demonstrates avoidance of historical payload rebuilds under trusted seed and controlled publisher conditions, but whole-workflow resource totals and flat admission indices still grow with accumulated history. Strictly **no production code modifications**, no dependency manifest additions, no archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off), no wire format commitment, and no storage engine adoption (Restic 0.19.1 and BorgBackup 1.4.5 remain retained research candidates). All Slice F (Foundation) and Slice I (Integrated Proof) actual implementation remains strictly **HELD**.

---

## 1. Executive Findings, Scope, and Mandatory Disclosures

The parent integration lane executed the independent source-side proof harness across three dataset scales (128, 512, and 2,048 historical sensor events; scales 128/512/2048) comparing candidate engines (Restic 0.19.1 and BorgBackup 1.4.5) across two shared 32-event delta cuts per scale, each consumed by both engines. Execution began at `2026-10-07T10:11:37.974Z` and completed at `2026-10-07T10:16:27.684Z` (raw report SHA-256 `f92dd045fa9d1611cfbea2d77bc646a914ddae81d3466302b8ed284efc6fad8e`, harness aggregate SHA-256 `5c6acba0166d55079574e059d3c3d8441fb875a268577405c2804a33ee98c017`). Curated numeric metadata is recorded in companion receipt [`docs/features/blue-whale-bw-c20-source-proof-receipt.json`](blue-whale-bw-c20-source-proof-receipt.json).

### 1.1 Smallest Conditional Claim and Boundaries

The evaluation tested the Owner-authorized research hypothesis:
> *Under a fully validated seed and a controlled fixture writer, a fixed committed delta can avoid rebuilding historical payloads while reconstruction matches an independently observed source cut.*

1. **Trusted Seed Baseline:** Full authority database integrity, foreign keys, and DLA closure are validated once at seed time; routine cycles avoid repeating full historical table scans.
2. **Controlled Publisher & Transactional TEMP Observers:** A single coordinated fixture writer publishes discrete transaction units. Ephemeral SQLite `TEMP` triggers capture affected primary keys and roll back automatically if transactions abort; fixture coordinator derives witnesses from TEMP observer log; admission does not authenticate witness provenance.
3. **Seven Exercised Included Tables:** Exactly `sensor_events`, `sensor_logical_series`, `sensor_logical_purpose_requests`, `sensor_logical_purpose_events`, `sensor_logical_rename_requests`, `sensor_logical_name_events`, and `sensor_logical_name_reservations`. While all 41 included and 6 dropped tables are accounted for in seed and oracle checks, writer discovery across all 47 live authority tables remains unproven.
4. **Workload Recipe:** Purpose and rename histories grow with scale capped at 16 steps (`min(16, floor(scale / 64))`: 2 → 8 → 16 steps, not $N=2048$ event counts across all tables). Care logs and observation history grow with scale; current series and resident profiles remain fixed.
5. **Fixed Delta Profile:** Each cut applies 32 committed sensor rows (exactly 16 late rows with older observed timestamps and int64 rowids below earlier maximums, and 16 later rows with higher rowids; all rowids exceed $2^{53}$), real Purpose and rename API changes, valid resident profile API updates, keeper continuity schema events, appended care log bytes, observation tail increments, and new generated media. This is an actual-row prototype fixture, not universal client timestamp cursor proof. Exactly two consecutive shared cuts were executed per scale.

### 1.2 Mandatory Disclosures and Measurement Protocol

- **Trace Mode (`classic`):** Syscall-level source reads were measured under explicit `--trace-mode classic` (`CONTROLLED_CLASSIC_IO: io_uring_setup faulted ENOSYS per child; not default Node/runtime performance`). Calibration probe returned exactly 42 probe bytes (`strace -s0`). Default Node runtime traces with successful `io_uring` setup left attribution incomplete/`NOT_MEASURED`; no false default zero is claimed.
- **Cache Conditions & Physical I/O:** All runs were executed under warm / uncleared OS page cache conditions (no `drop_caches` or hardware flush). Physical block I/O was `NOT_MEASURED`.
- **Procedural Pass vs. Policy Conformance:** The procedure passed all procedural assertions (`procedure_status: PASS`). However, incremental policy conformance is **`NOT_DEMONSTRATED`**: while delta capture avoids payload rebuilds, whole-workflow logical work and flat admission indices still scale with accumulated history; this is not literal $O(1)$ and does not satisfy production policy.
- **Borg Timestamp Safety Exclusion:** Borg 1.4.5 deliberately excludes newest-ctime files from its files cache during rapid fixture bursts to avoid race conditions. Only Borg NO-CHANGE phases are labeled **`NOT_REPRESENTATIVE`**; delta ingestion reflects observed fixture behavior, not a default engine benchmark or ranking. Default cache flags were unchanged; no artificial timestamps or hidden markers were introduced. The Owner retains both candidates for research; no tool ranking or adoption is made.
- **Restic Zero-Read Boundary:** Restic reported 0 source payload read bytes on no-change runs only under declared fixture conditions (matching inode, size, mtime); this is not an adversarial guarantee.
- **Reconstruction Verification & Canaries:** Same-host clean-environment extraction executed with clean HOME, cache, and keys directories (not a fresh server or BW-C18 drill), consuming 0 source read bytes during extraction under measured classic I/O (`sourceRead0: COMPLETE`). Strict canary file scanning confirmed zero unexpected files. Application/authority files matched source byte size and SHA-256; media modification times matched within a 1 ms floating-point round-trip tolerance (all SHA-256 digests and byte lengths matched source exactly; app mtime was `NOT_EVALUATED`).
- **Data Boundaries:** Source int64 rowids exceeding $2^{53}$ were evaluated in committed rows. BLOB edge cases, UTF-8 BOM, and $-0.0$ in SQLite source domain were `NOT_EVALUATED` in this run. Restored Class A framed root comparison was `NOT_EVALUATED` (clean reconstruction verified against independent SQL typed oracle matching all 49–56 files). Unread historical corruption detection is not routinely monitored and requires a separately metered full scrub.
- **Disk Quota Recovery:** A prior 3-scale execution encountered `EDQUOT` (Borg self-extract exit code 255 at scale 512 due to scratch disk quota, not an engine bug). Seven completed, session-owned experiment directories were moved intact to private disk-backed storage after ownership and active-consumer checks. No experiment evidence was pruned and no unrelated scratch was deleted.

---

## 2. Empirical Benchmark Measurements

### 2.1 Table 1: Source-Side Delta Capture Scaling Across Scales and Cuts

Measurements record source read bytes, staging disk writes, hash bytes, peak RSS, and elapsed wall-clock time for the **delta source-capture worker** across Cut 1 and Cut 2 (38 database rows selected each cut: 32 committed sensor events plus six metadata DB rows; resident profile and keeper continuity file replacements are measured separately within the same worker). Source capture was SHARED: exactly 2 source cuts were performed per scale, each consumed by both downstream engines. The 12 rows in the receipt and benchmark tables duplicate the source capture metrics across engines for ease of side-by-side comparison; DO NOT sum duplicate source capture metrics across engines. Downstream engine ingest metrics are genuinely separate:

| Scale (Events) | Cut | Rows Read | Source Read Bytes (Strace) | Capture Staging Write Bytes | Capture Hash Bytes | Capture Worker Max RSS (KiB) | Capture Elapsed (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **128** | 1 | 38 | 205,557 | 61,948 | 377,330 | 81,756 | 365 |
| **128** | 2 | 38 | 205,956 | 62,522 | 395,960 | 81,564 | 370 |
| **512** | 1 | 38 | 209,653 | 62,020 | 382,170 | 81,492 | 366 |
| **512** | 2 | 38 | 210,052 | 62,616 | 396,096 | 82,004 | 365 |
| **2048** | 1 | 38 | 217,846 | 62,124 | 397,861 | 81,888 | 363 |
| **2048** | 2 | 38 | 218,245 | 62,714 | 396,363 | 81,180 | 414 |

*Analysis:* In this measured range, Cut 1 source reads grow from 205,557 to 217,846 bytes as sensor-event count grows 16-fold; Cut 2 reads grow from 205,956 to 218,245 bytes. Capture staging writes remain between 61,948 and 62,714 bytes. Peak RSS and elapsed times are the complete source-capture child process, including startup and tracing overhead, not isolated extraction timings or general production bounds. This supports avoidance of historical payload rebuilds under the declared fixture model. Indexed lookups, metadata and the flat admission index can still grow with history and cut count.

### 2.2 Table 2: Downstream Candidate Storage Ingestion, File Matches, and Repository Growth

Measurements record candidate engine delta ingestion read bytes, matched oracle verification files, and repository growth across Cut 1 and Cut 2:

| Scale (Events) | Engine | Cut | App Ingest Read Bytes | Media Ingest Read Bytes | Matched Oracle Files | App Repo Before → After Bytes (Files) | Media Repo Before → After Bytes (Files) |
| ---: | :--- | ---: | ---: | ---: | ---: | :--- | :--- |
| **128** | **Restic 0.19.1** | 1 | 41,155 | 121 | 49 | 32,859 (7) → 59,155 (12) | 3,756 (7) → 6,806 (12) |
| **128** | **Restic 0.19.1** | 2 | 41,483 | 121 | 50 | 59,155 (12) → 87,983 (17) | 6,806 (12) → 9,911 (17) |
| **128** | **BorgBackup 1.4.5** | 1 | 41,243 | 240 | 49 | 94,386 (16) → 129,044 (24) | 46,095 (16) → 49,952 (24) |
| **128** | **BorgBackup 1.4.5** | 2 | 41,998 | 242 | 50 | 129,044 (24) → 169,105 (32) | 49,952 (24) → 54,100 (32) |
| **512** | **Restic 0.19.1** | 1 | 41,193 | 121 | 51 | 91,917 (7) → 118,886 (12) | 4,352 (7) → 7,513 (12) |
| **512** | **Restic 0.19.1** | 2 | 41,532 | 121 | 52 | 118,886 (12) → 148,254 (17) | 7,513 (12) → 10,728 (17) |
| **512** | **BorgBackup 1.4.5** | 1 | 45,357 | 240 | 51 | 204,139 (16) → 240,031 (24) | 46,604 (16) → 50,558 (24) |
| **512** | **BorgBackup 1.4.5** | 2 | 42,090 | 242 | 52 | 240,031 (24) → 281,354 (32) | 50,558 (24) → 54,814 (32) |
| **2048** | **Restic 0.19.1** | 1 | 41,261 | 121 | 55 | 318,568 (7) → 347,509 (12) | 5,502 (7) → 8,847 (12) |
| **2048** | **Restic 0.19.1** | 2 | 41,597 | 121 | 56 | 347,509 (12) → 379,018 (17) | 8,847 (12) → 12,252 (17) |
| **2048** | **BorgBackup 1.4.5** | 1 | 41,349 | 240 | 55 | 627,290 (16) → 667,578 (24) | 47,626 (16) → 51,795 (24) |
| **2048** | **BorgBackup 1.4.5** | 2 | 42,113 | 242 | 56 | 667,578 (24) → 713,315 (32) | 51,795 (24) → 56,271 (32) |

*Analysis:* Both engines successfully ingested staged delta fragments across all scales. Repository growth reports metadata-only inventory bytes and file counts, not an inference of source read bytes. All reconstructed files matched independent SQL typed oracle expectations (49 to 56 files across scales).

---

## 3. Measured-Phase Totals and Explicit Accounting Gaps

Across all 76 measured execution phases per scale, the harness recorded cumulative logical I/O and process resource consumption:

| Scale (Events) | Measured Phases | Logical Read Bytes | Logical Write Bytes | Sum Source Read Bytes (76 Phases) | Staging Write Bytes (76 Phases) | Elapsed Time (ms) | User CPU (s) | System CPU (s) | Max RSS (KiB) | Physical Block I/O |
| ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **128** | 76 COMPLETE | 651,723,147 | 980,755,831 | 21,455,513 | 26,272,123 | 46,123 | 29.09 | 13.14 | 95,672 | NOT_MEASURED |
| **512** | 76 COMPLETE | 686,439,935 | 996,153,219 | 40,062,602 | 39,026,492 | 48,143 | 30.59 | 13.85 | 97,156 | NOT_MEASURED |
| **2048** | 76 COMPLETE | 824,014,773 | 1,056,781,316 | 114,044,863 | 89,340,742 | 54,089 | 34.46 | 16.30 | 137,628 | NOT_MEASURED |

*Scope Limitations:* Pipeline totals capture all straced execution phases, including runtime startup, V8 compilation, full DLA baseline controls, and same-host clean-environment reconstruction. They do **NOT** constitute an exhaustive whole-host total. Explicitly **unmeasured work** includes coordinator checkpoint transport, repository inventory, engine initialization, and fault-drill CPU/I/O. The sum of 76-phase source reads (21.46 MB → 40.06 MB → 114.04 MB) continues to scale with history due to baseline controls and full readback verification.

---

## 4. Isolated Clean Reconstruction and Targeted Fault Drills

Reconstruction operated strictly from restored archive files and native 64-hex repository identifiers on the same host (clean HOME, cache, and keys; not a fresh server or BW-C18 drill) without referencing live source files or caches:

- **Source Immutability:** After each deliberate writer commit, source database, app and media hashes were equal before and after capture (`source_immutability: true`); this measures stability across capture, not an unchanged source across writer commits.
- **Zero Source Reads During Restore:** Isolated clean-environment restores consumed 0 source read bytes during extraction under measured classic I/O (`sourceRead0: COMPLETE`).
- **Targeted Fault Drills (18 Cases PASS):** Across all 3 scales and both engines, 18 targeted negative drills passed (3 fault types $\times$ 2 engines $\times$ 3 scales = 18 outcomes):
  1. `corruptedBase`: A flipped byte at offset 0 was detected and rejected by repository integrity checks (testing pack/segment header detection only, with no data-interior corruption guarantee); source files were not rehashed during fault injection drills, avoiding an unverified immutability-by-construction claim.
  2. `wrongPassphrase`: An invalid passphrase on application repository list/snapshots operations produced the exact expected authentication error (tested on app repo list/snapshots only; restore, media repo, and memory wiping were NOT_EVALUATED).
  3. `killedProcess`: Active backup workers were terminated with `SIGKILL` under an observed lock; stale locks were explicitly unlocked on the owned disposable copy (not via automated recovery), and prior snapshots were preserved.

---

## 5. Architectural Conclusions and Production Holdings

1. **Conditional Hypothesis Supported in This Fixture:** Under a trusted seed baseline and single coordinated serial publisher using ephemeral SQLite `TEMP` triggers, routine delta capture avoids rebuilding historical payloads (~205 KB to ~218 KB across a 16x growth in sensor events: 128 to 2,048 events; Purpose/name history grows 2 → 8 → 16 steps, capped at 16; current series and profiles remain fixed; care and observation history growth is actual). Exactly 38 database rows were selected each cut (32 committed sensor events + 6 metadata DB rows), with resident profile and keeper continuity file replacements separately measured by the same worker. No literal $O(1)$ scaling or delta full-host conformance is established.
2. **Policy Conformance NOT Demonstrated:** Full workflow work, startup overhead, and flat admission index structures continue to scale with accumulated history. Routine delta capture is not literal $O(1)$.
3. **Storage Engine Adoption Held:** Both Restic 0.19.1 and BorgBackup 1.4.5 remain retained research candidates; neither is adopted for production.
4. **All Production Holdings Retained:**
   - The receipt's legacy `format_and_fault_injection: HELD` label denotes production format and F/I implementation decisions; it does not withhold the explicitly authorized synthetic fault drills reported above.
   - Production wire format and wire commitment remain **HELD**.
   - Writer coverage across all 47 live authority tables remains unproven (7 exercised).
   - Global change cursor and C04 bootstrap readiness remain **HELD**.
   - Raw fixed-camera JPEG 1-year retention qualification remains **HELD**.
   - Recovery Time Objective (RTO) remains **HELD**.
   - All Slice F (Foundation) and Slice I (Integrated Proof) implementation remains strictly **HELD**.
5. **Next Steps:** Submit these empirical results for Owner review to evaluate durable writer coverage and cross-root admission within `BW-C20`. Full release gate (`npm run ci:all`) and hosted GitHub CI remain owed.
