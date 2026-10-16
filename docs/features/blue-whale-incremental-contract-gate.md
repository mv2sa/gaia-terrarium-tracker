# Blue Whale Incremental Backup Contract Gate and Shared Package Specification

> **Contract Gate Specification:** Reviewed engineering requirements, codebase facts, recovery-point graph invariants,
> future evidence matrix, and dedicated shared package roadmap proposal for Project Blue Whale.
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent Owner daily incremental decisions,
> the delivered incremental contract gate specification (PR #871, commit `525ed396`, hosted CI run `37535002325`),
> the Owner decision approving shared package `BW-C20` under Option B with format marker bootstrap assigned to
> `BW-C04`/`BW-C17` and synthetic evaluation spike authorized (Section L), and the 2026-10-16 Owner decision
> authorizing redirection to snapshot-first Capture Strategy B and contract amendment (Section M; see execution tracker
> [`docs/projects/project-blue-whale.md`](../projects/project-blue-whale.md), synthetic evaluation brief
> [`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](blue-whale-bw-c20-synthetic-evaluation.md), coverage contract
> [`docs/features/blue-whale-bw-c01-coverage-recovery-contract.md`](blue-whale-bw-c01-coverage-recovery-contract.md), and recovery
> contract [`docs/features/blue-whale-bw07-recovery.md`](blue-whale-bw07-recovery.md)).
>
> **Baseline Runtime:** Gaia 3.11.0 deployed baseline last verified via the 2026-10-06 deployment receipt (source `60807391`, release
> reservation PR #864 / `983200f5`, host preflight `e63db0c9`), master `775de08e` (not a fresh production inspection). Recovery archive
> remains default-off (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` unset); recovery mount `./data/sensor-recovery` deployed mode `0700` empty.

---

## A. Governance and Gate Acceptance

This document establishes the formal contract gate specification, evidence plan, and architectural roadmap proposal for
introducing routine incremental backups across all durable categories in Gaia Terrarium Tracker.

1. **Specification Only:** This output delivers engineering requirements, source constraints, an evidence plan, and roadmap
   proposals only. It contains **no incremental runtime implementation, no archive flag activation, and no performance claims**.
2. **Owner Authorizations (2026-10-06):**
   - **Delivered Bounded Contract Gate:** This bounded documentation-only contract gate delivered reviewed requirements,
     a synthetic evidence plan, and a concrete roadmap proposal (merged in PR #871, commit `525ed396`, hosted CI run `37535002325`).
   - **Approved Dedicated Package BW-C20 (Option B):** The Owner subsequently approved all five core responsibilities under
     stable package ID `BW-C20`, selected roadmap sequencing Option B, resolved format marker bootstrap ownership to `BW-C04`
     (consumed by `BW-C17`), and authorized a bounded synthetic feasibility and evidence spike (see [Section L](#l-owner-decision-bw-c20-approval-option-b-dag-selection-and-synthetic-evaluation-brief-2026-10-06)).
     Sections I, J, and K are preserved as dated planning history.
   - **Evidence-Backed Gates for Downstream Choices:** All downstream decisions—storage engine, AES codec, key recovery UX, and
     raw media tooling—require evidence-backed approval gates following spike evaluation. RTO, hard maximum recovery-point age,
     and cloud/hardware infrastructure choices remain deferred.
3. **Required Publication Gate:** Acceptance requires documentation syntax and size checks (`check-project-docs.js`,
   `check-docs-size.js`), clean git diff (`git diff --check`), strict EV04 occurrence ratchet compliance (zero new literal legacy
   GitHub repository URLs; prior receipt PR numbers, SHAs, and CI run IDs are retained, with clickable links provided in the parent
   PR body), the standard release gate (`npm run ci:all` per [`docs/agent/gate-ladder.md`](../agent/gate-ladder.md)), independent general
   and security reviews, and hosted exact-SHA acceptance on publication.
4. **Source Facts and Requirements, Not Benchmarks:** Sizing limits and throughput considerations presented are architectural
   boundaries and engineering requirements; no current benchmark metrics or empirical runtime performance claims are asserted.

---

## B. Codebase Source Facts (Verified Against Current Baseline)

Grounding the incremental contract in verified codebase facts ensures requirements address real system constraints:

1. **Selective Export Planning and Staging Sequence:** In `lib/backup-selective-export.js`, traversal planning occurs before
   authority invocation (`prepareSelectiveExportPlan` at line 656). Lines 669–711 execute `stageSensorAuthorityExport` strictly before
   `stagePlanFiles`, enforcing sensor authority staging before notes file staging. Line 564 invokes `writeZipEntriesToFile`, writing
   a completely new ZIP archive to disk on every export.
2. **Bounded Observation Snapshot Descriptor:** `lib/backup-observation-snapshot.js:84–117, 245–299` opens observation logs with
   `O_RDONLY | O_NOFOLLOW`, records initial descriptor size $S$ under lock, and streams the bounded byte range $[0, S)$, protecting
   the captured prefix while deliberately excluding appends occurring after initial stat $S$. An end-of-read `fstatSync` verification
   guards against file shrinkage or truncation, but this guard does **not** prove absence of arbitrary same-size content mutations
   during the read window.
3. **Append-Only Store vs. Controlled Replace Helpers:** `lib/observation-log-store.js:137–156` appends records via `appendLocked` using
   `O_APPEND`, adding a separator newline when `needsSeparator` is true, and fsyncs the descriptor. Lines 183–209 provide `durableReplace`
   and `rewriteObservationEntries` helpers for controlled application-domain mutation (e.g. caretaker/feedback updates). These helpers
   are **not** permission for backup export to rewrite source JSONL or relax append-only repository invariants.
4. **Line Filter Buffering Bounds:** `lib/backup-export-line-filter.js:107–183` buffers up to `MAX_CLASSIFY_BYTES` (1 MiB), flushing
   any carry on EOF. Candidate classification is sensitive to line boundaries and EOF termination. Oversized or unclassifiable rows
   are retained bounded; only classified candidate rows and their terminators are dropped.
5. **Full SQLite Backup API Stepping:** `lib/sensor-authority-store-v10.js:186–193` copies the live authority database using
   `sourceDb.backup(copyPath, ...)`, transferring every database page before logical export begins.
6. **Full Positive DLA Iteration:** `lib/sensor-authority-dla/export.js:19–28, 48–65` performs a full positive iteration over all
   tables into projected NDJSON chunks and materializes an entire validation SQLite database before finalizing the DLA manifest.
7. **Typed Ordered Iteration:** `lib/sensor-authority-dla/source-spec.js:149–209` (`readSourceRows`) iterates source rows via prepared
   statements, validating storage classes and nullability per column.
8. **Framed Flat Hasher (Not Merkle Tree):** `lib/sensor-authority-dla/evidence.js:119–142` initializes table hashing by writing row
   count $C$ into SHA-256 before hashing sequential row hashes. Because table roots include the count prefix, full-current table roots
   require reprocessing all ordered row hash inputs even if individual row hashes are cached; an old final digest cannot be extended
   with an incremental delta (this does not mean all source row bytes must be rehashed from scratch).
9. **Ephemeral Export Context:** `lib/backup-sensor-authority-export.js:105–125` (`buildExportContext`) derives fingerprint and
   snapshot time from a transient operation UUID and started timestamp; it is **not** a durable database incarnation or persistent cursor.
10. **State Updates and Deletions in Authority:** `lib/sensor-logical-purpose-domain.js:123–148` executes an in-place `UPDATE` on
    `sensor_logical_series` alongside an appended `INSERT` into `sensor_logical_purpose_events`. `lib/sensor-assignment-domain.js:515–528`
    executes `UPDATE` on operations and generations, and row `DELETE`s on memberships, name reservations, and staged series upon cancellation. Sensor state is not
    purely append-only; capturing event sequence deltas alone misses mutable state transitions.
11. **Comprehensive 47-Table Specification:** `lib/sensor-authority-dla/spec.json` explicitly drops 6 tables and projects 41 tables,
    preserving original SQLite `rowid` where format requires; simple global timestamps or `max(sequence)` cursors are insufficient.
12. **Physical Disk Boundaries:** No "100% physical disk" guarantees exist without measuring underlying filesystem and block layouts.

---

## C. Technology-Neutral Recovery Point Graph

Every routine incremental backup must yield a verifiable, self-contained recovery point within a directed acyclic recovery graph:

1. **Intended Durable Payload vs. Excluded Roots:** Per coverage contract Section 3.1, required durable payload is `N`, `T`, `R`,
   and `A` ONLY. Public code assets (`P`), isolated recovery scratch (`S_rec`), and operational staging/demo directories are strictly
   EXCLUDED from backup payloads. Evergreen state `E_state` (`app-data-format.json`) is a fresh-destination bootstrap obligation,
   not transplanted archive contents. Full scope covers all registered terrariums including safe `N` sensor cache (`sensors/*.jsonl`)
   and unclassified safe data (`core-unclassified-data`) under required secret-exclusion policy. Source profile and continuity
   authorities have open integration gap assignments. Manifest coverage accounts for all roots as included, excluded, or bootstrap
   obligation without dumping excluded roots into archives. Managed media captures original embedded image bytes, date hierarchy,
   meaningful mtimes, and registry ownership context, not machine UIDs as identity; generated timelapse MP4 is excluded.
2. **Full-Point Manifest with Structural Sharing:** Recovery points consist of immutable content objects (blobs/chunks), base
   references, and an atomic recovery-point manifest. Unchanged data blocks from prior runs are referenced via content hashes without
   mandating specific engine wire formats. Every point manifest describes a complete installation state.
3. **Logical Replacement and Removal:** Deleting or replacing a source file (e.g. baseline update, photo removal) is recorded as a
   logical removal or replacement in the point manifest. Earlier recovery points retain references to historical objects; no base or
   chunk may be deleted or pruned while any active recovery point references it.
4. **Engine Independence and Mature Tooling:** Core capture requirements are technology-neutral. Deduplication engine selection is
   deferred to evidence-backed evaluation of mature, proven tools (e.g. restic, borg). Proprietary archivers or custom deduplication
   are strictly prohibited; altering this prohibition requires an explicit Owner amendment, not merely technical review. The raw-media
   restic-first path (`BW-C12`–`BW-C14`) remains intact under its existing fallback gate.
5. **Atomic Publication Barrier:** A recovery point is published **last**, only after all required destination objects are confirmed
   written, independent readbacks succeed, and cross-category metadata closure is verified.
6. **Declared Scope for Corruption Detection:** Graph verification checks missing or detected corrupt components within the
   DECLARED verification scope. Newly written objects require independent readback verification. Graph metadata and previously verified
   chunk reuse cannot prove arbitrary silent bitrot on unread destination blocks; old-object payload corruption testing occurs only
   under an explicitly authorized scrub scope or actual read, and no daily full read is mandated. Corrupt ancestors fail closed;
   source data is never modified, no automatic reseed/prune occurs, and unknown residues are retained.
7. **Authenticity vs. Self-Consistent Corruption:** Self-consistent unsigned wrong data is not proof of authenticity. Source data must
   match trusted oracle expectations. Class C opaque digests remain unauthenticated references without historical signer validation.
8. **Separately Recoverable Keys and Trust Domain Isolation:** Decryption keys and secrets must be recoverable independently of the
   source server, physical Pi, or source cache, using Owner-held recovery material or protected escrow. Decryption keys must NEVER be
   stored in plaintext alongside ciphertext or within the same protection trust domain. Key-wrapping headers or encrypted metadata
   envelopes must be useless without the separate secret. Portable backup keys and raw repository credentials must remain strictly
   isolated. Machine credentials and consent remain nonportable.
9. **Clean-Host Disaster Recovery:** Any verified recovery point must be fully restorable onto clean hardware using protected repo
   data, separately held keys, and fresh compatible tooling/auth, with zero dependency on the original server, physical Pi, or local cache.
10. **Threat Model Limits:** Consistent with coverage contract Section 8.6, backup encryption and integrity protect against single-host
    loss, drive failure, and transit corruption; they do not guarantee protection against facility-level physical destruction or
    compromised administrative environments unless separately qualified.

---

## D. Unchanged Witness and Threat Profile

To eliminate redundant daily source I/O without risking silent data corruption, the system must define a robust change witness model:

1. **Unreliable Naive Witnesses:** Filesystem `mtime`, file size, destination hashes, and inode numbers alone are insufficient. Inode
   numbers are reused on Linux ext4 upon file replacement; `mtime` can be preserved or manipulated across file rewrites; file sizes
   can remain identical across content mutations.
2. **Transient vs. Durable Identity:** In-memory file descriptor pins (`lib/backup-observation-snapshot.js:84–117`) provide operational
   containment during a live process, but provide zero durable identity across daemon restarts or system reboots.
3. **Testable Change Witness Model:** The system must establish a testable change witness under a declared writer model, verifying
   proven source incarnation and projection context. The exact mechanism remains an open engineering decision for later design (avoiding
   prescribing universal filesystem or hardware prerequisites). Naive timestamps and inode numbers must not be trusted blindly.
4. **Honesty Invariant on Historical Reads:** The system cannot promise zero historical reads and arbitrary metadata-invisible corruption
   detection simultaneously. If an external entity mutates file contents without updating timestamps or sizes, an incremental scanner
   that skips reading unchanged files cannot detect that mutation without an explicit readback scrub.
5. **Handling Lost Checkpoints and Witness Uncertainty:** If a change witness checkpoint is lost, corrupted, or invalid, capture must
   fail closed or initiate an authorized, measured resynchronization. It must never silently fall back to an unmeasured full rebuild.
6. **Separating Metadata and Bulk Content Costs:** Directory traversal and metadata inspection (e.g. `stat` calls across camera trees)
   must be measured and bounded separately from bulk file read/hashing I/O, rather than assuming metadata work is zero.
7. **Seeding and Bounded Exceptions:** Initial capture requires seeding full history once. Named mutable authority metadata (such as
   `terrariums.json` or active baseline JSON) may be captured fully on every cycle under declared necessity, byte, I/O, and memory
   envelopes, without turning routine capture of bulk historical ledgers into a full backup. Deeper integrity reads require explicit
   review triggers, not a routine periodic full cadence.

---

## E. JSONL Raw Prefix vs. Filtered Projection

Care logs and observation files persist as JSONL files. An incremental engine must handle raw bytes versus projected content:

1. **Care Logs vs. Observations Separation:** Observation projection candidate filtering applies ONLY to recognized daily observation
   logs (`N/<tid>/observations/YYYY-MM-DD-observations.jsonl`). Animal care JSONL (`care/resident-weights.jsonl`,
   `care/resident-lengths.jsonl`) is captured verbatim per the current archive contract.
2. **Source Incarnation and Line Boundaries:** Change tracking must bind the exact file incarnation and track offsets strictly at
   completed line boundaries (`\n`), isolating bounded unfinished tails.
3. **Line Syntax and Normalization Constraints:** Incremental processors must handle CRLF line endings, blank lines, malformed JSON,
   invalid UTF-8 byte sequences, oversize lines (>1 MiB `MAX_CLASSIFY_BYTES`), unterminated final lines, and append separators
   (`lib/observation-log-store.js:144–147`) safely.
4. **Prohibition on Blind Suffix Concatenation:** An incremental engine must **never** concatenate independently filtered line suffixes
   blindly. Because candidate row filtering (`dropped_rows`), classification state, and line terminators operate across stream boundaries,
   a newly appended line can alter the projection context of the tail.
5. **Preserving Format Semantics:** Frozen v1 semantics (blank line drops, newline normalization) and v2 semantics (verbatim byte
   retention of untouched, blank, and malformed lines) must be preserved without writing to source files.
6. **Invalidation on Mutation or Replacement:** Any file replacement, unexpected truncation, or out-of-order write invalidates the
   change witness, forcing fail-closed re-evaluation. Classified excluded candidates must never leak via operational tail state; no new
   candidate policy is introduced. Controlled replace helpers do not grant permission for backup rewrite or append-only relaxation.
7. **Registry and Filter Context Invalidation:** A change in candidate filter rules, schema version, or registered terrarium capabilities
   invalidates cached projections, requiring fresh evaluation of affected records.
8. **Growing Ledgers vs. Small Metadata:** Observation logs and animal care histories are growing historical ledgers, not small metadata.
   They must be processed incrementally without full-file rereading.

---

## F. Sensor Authority Requirements (All 47 Tables)

Canonical sensor history in SQLite schema V10 encompasses 47 tables. The incremental capture model must handle these tables according
to their structural mutability and lineage constraints:

1. **Classification Invariant (41 Included, 6 Dropped):** The 41 included tables and 6 dropped tables specified in
   `lib/sensor-authority-dla/spec.json` remain authoritative. Credentials, nonces, proofs, and writer coordinator state are strictly dropped.
   Unknown tables fail closed.
2. **Proof Matrix Requirement and Verified Observed Facts:** Rather than relying on guessed classifications across all tables, an
   exhaustive 47-row writer, mutation, change-selection, and closure proof matrix must be formulated in future work. Current observed facts
   from parent-verified source are:
   - Purpose updates execute an `INSERT` into `sensor_logical_purpose_events` alongside an in-place `UPDATE` on `sensor_logical_series`
     (`lib/sensor-logical-purpose-domain.js:123–148`).
   - Assignment cancellations execute `UPDATE` on operations and generations, and logical `DELETE` on staged series
     (`lib/sensor-assignment-domain.js:515–528`).
3. **Cursor and Format Selection Open:** No delta cursor, changelog wire format, or diff schema is selected today. Selection requires
   evidence-backed review.
4. **Reader Compatibility and Composable Commitments:** Existing selective v1/v2 reader compatibility AND current DLA logical
   version 1 must be preserved. Future version interoperability is an explicit approval gate, not a selected Merkle hash. The current
   flat framed hash (`lib/sensor-authority-dla/evidence.js:119–142`) cannot be extended incrementally; a composable commitment structure
   may be explored under future review. All typed bytes, original `rowid` where mandated, Class A legacy semantics, Class B hashes,
   and Class C opaque historical meaning must be preserved; no fake ACKs, dummy gap markers, or raw credential stores.
5. **Comparison of Three Unselected Source Strategies:**
   - *Strategy 1: Consistent Logical Read Transaction + Indexed Change Selection.* Requires a NEW proven witness (existing indexes and
     cursors do NOT provide change queries for all 47 tables). Requires bounded read-transaction / WAL backlog.
   - *Strategy 2: Transactional Credential-Free Projected Change Ledger.* Requires future all-writer, migration, and offline
     instrumentation; raw SQLite changesets cannot be used as a shortcut due to credential exclusion rules.
   - *Strategy 3: Hybrid Immutable History + Bounded Mutable Replacements.* Treats immutable history as append ranges, but captures
     mutable metadata tables only under named, measured, and reviewed envelopes. Growing purpose, assignment, and migration ledgers
     are NOT blanket full metadata every cycle.
6. **Preserved Safe Baseline and Export Guards:** Existing source eligibility, unresolved assignment, staged generation, companion
   closure, and fail-closed export guards remain binding until separate review; direct SQL transactions alone do not constitute boundary
   proof. Raw SQLite databases, WAL files, or page-copy snapshots are NOT portable backups. The current SQLite Backup API + DLA
   baseline is retained. No current read-ready claim is made.

---

## G. Cross-Root Closure

A complete daily backup must capture a referentially consistent cut across disparate roots (`N`, `T`, `R`, `A`) without multi-root skew:

1. **Comparison of Two Unselected Multi-Root Synchronization Options:**
   - *Option 1: Short Coordinated Writer Barrier.* Acquires a brief shared maintenance barrier across all domain writers (registry,
     care baselines, resident profiles, keeper continuity, uploaded photos, raw ingestion, and sensor maintenance), captures mutable
     metadata and pointers, pins immutable ranges, and releases the barrier before bulk data transfer. Mandatory constraints:
     lock-bounded failure, zero Raspberry Pi dependency, and zero interference with environmental/heater controls.
   - *Option 2: Versioned Publication Journals / Dependency-Closed Cut.* Writers record versioned publication journals. The backup
     orchestrator inspects journals across roots to assemble a causally closed cut without a global writer barrier (requires higher
     future instrumentation).
2. **Neither Option Selected Today:** Neither the writer barrier nor the versioned journal approach is selected today; both are
   unselected proposals requiring future evaluation.
3. **Insufficiency of Timestamps:** Neither `min(category_time)`, `max(record_timestamp)`, matching filesystem timestamps, nor mere
   reference existence proves point-in-time closure. Verification requires causal cut proof and exact version/ownership cross-root checks.
4. **Preserving Missing-Evidence Contracts:** Restoring references must never invent missing assets; missing photos or unacknowledged
   telemetry must be reported truthfully.
5. **Continuity and Auth Synchronization:** In-flight keeper continuity publications must be settled or boundedly disclosed under
   reviewed completion without weakening proven complete recovery points; no portable pending auth outbox or `NOTES_DIR/auth/` backup.
6. **Proposed Fresh-Install Format Marker Ownership:** Subject to final Owner scope approval, `BW-C04` would own the reviewed bootstrap
    procedure (`app-data-format.json`) and `BW-C17` would consume it. Never fabricate markers from unrelated operations or replay old journals.
7. **Status:** Multi-root atomic closure is **not implemented** in current software; it represents a mandatory future capability.

---

## H. Future Evidence Matrix and Measurement Plan

> **Contract Amendment Note (2026-10-16):** Per Owner decision on Capture Strategy B (see [Section M](#m-owner-decision-capture-strategy-b-redirection-and-contract-amendment-2026-10-16)), the prior strict requirement that routine capture must fail acceptance on full SQLite copying or full validation rematerialization is historical for the scope of Capture Strategy B, which explicitly permits measured full SQLite Backup API stepping and DLA projection while offloading deduplication to mature engines. Other invariants (data completeness, credential exclusion, independent readback, fail-closed corruption handling) remain fully binding.

Future implementation of the incremental contract must satisfy a comprehensive evidence plan before any efficiency claims are approved:

| Claim / Scenario | Synthetic Expected Oracle | Focused Seams / Precedent Tests | Measured Acceptance Criteria & Limits | Failure / Negative Oracle |
| --- | --- | --- | --- | --- |
| **Initial Seed Run** | Full baseline inventory from empty destination. | Synthetic seed harness across all approved roots (`N`, `T`, `R`, `A`). | Captures full history once; writes base objects, chunks, and manifest; establishes initial witness. | Missing root or unreadable source fails closed; no partial manifest published. |
| **Fixed Delta on Growing History** | Same bounded append/update applied to progressively larger independent fixture inventories. | Paired seed, no-change, and fixed-small-change runs per category. | Bulk source bytes read/hashed/encoded and staging/validation work scale with the change plus declared boundary costs, not accumulated history; measure metadata/graph work and named exceptions separately. | A hidden full scan, full SQLite copy, full ZIP rebuild, or full validation rematerialization on routine runs fails acceptance even with zero destination transfer. |
| **No-Change Idle Path** | Identical baseline with zero mutations. | Zero-mutation harness against verified destination. | Near-zero transfer bytes; zero new chunk writes (bounded manifest and identified mutable/verification metadata only); directory stat overhead measured separately. | Undetected source mutation under the declared writer model, per D.4, fails oracle check; missing destination base fails closed. |
| **Observation Append Preservation** | Appending rows to daily observation JSONL. | Candidate filter test seams (`backup-export-line-filter-v2.test.js`). | Source hash unchanged comparing AFTER-append baseline to POST-capture source; prefix preserved; candidate rows dropped. | Blind suffix concatenation fails; oversize line (>1 MiB) carry leak detected. |
| **Delayed Sensor Ingestion** | Injecting older-timestamp readings, late interior identities, and new generations after the prior cut. | Synthetic committed-set oracle independent of the eventual cursor design. | Preserve every expected committed identity/hash and historical interpretation; existing coverage gaps stay explicit. | Omitting an expected committed row fails; never invent gap markers or ACKs. Current R1 D1 and future C04 readiness remain separate. |
| **Same-Metadata & Inode Reuse** | Replaced file retaining identical mtime, size, or inode. | Synthetic ext4 inode-reuse and mtime-preservation harness. | Under the declared writer model, per D.4, the witness detects replaced or remounted source; fresh content captured into new chunk. | Trusting mtime/inode alone misses mutation; test oracle fails. |
| **Restart & Lost Witness** | Process restart or deleted witness checkpoint. | Daemon crash simulation clearing in-memory and staging state. | Resumption fails closed or triggers authorized resync; never silently falls back to unmeasured full read. | Silent fallback to unmeasured full rebuild violates contract. |
| **Projection Filter Change** | Modifying candidate filter rules or terrarium capabilities. | Filter version update fixture with existing JSONL. | Context change forces fresh evaluation; outdated cached projection invalidated. | Reusing stale projection leaks dropped candidate rows; test fails. |
| **Mutable State & Removals** | Purpose UPDATE + series UPDATE; assignment cancel DELETE. | Domain mutation seams (`sensor-logical-purpose-domain.js`). | Point manifest reflects updated state; historical points preserve deleted/superseded objects without corruption. | Historical recovery point loses referenced chunk; pruning blocks active point. |
| **External Timelapse Media** | Appending raw camera stills across date subfolders on external roots. | Synthetic camera frame generator simulating external mounts. | Captures new frames and provenance without re-reading existing JPEG content; directory stat overhead measured. | Re-reading existing historical media breaches I/O ceiling. |
| **Crash & Interruption Safety** | SIGKILL at staging, transfer, or manifest commit boundaries. | Process kill harness during active backup jobs. | Resumption cleans only owned partial artifacts; preserves unknown residue; fsync uncertainty handled cleanly. | Abandoned partial ZIP published as valid; test fails. |
| **Corrupt & Missing Base Detection** | Corrupting or unlinking a base chunk in destination. | Destination fault injector corrupting payload bytes and manifests. | Readback scrub or declared verification scope detects fault and fails closed; zero source modification; no auto-reseed. | Silent corruption undetected within scrub scope; test fails. |
| **Lost / Wrong Key Handling** | Supplying incorrect passphrase or missing recovery key. | Encryption test harness (`BW-C05`–`BW-C07` precursor seams). | Fails cleanly at authentication check without leaking plaintext, hanging memory, or corrupting state. | Plaintext leak or corrupted output violates security invariant. |
| **Cross-Root Causal Cut** | Independently frozen committed state with exact reference versions, media identities, and registry ownership. | Multi-root fixtures including inconsistent cuts whose references all exist. | Compare reconstruction with the expected coherent cut, not mere reference existence. Preserve explicitly declared pre-existing missing-evidence semantics. | Missing required captured content or a wrong-version/ownership hybrid fails closure validation. |
| **Partial Category Failure** | One category fails (e.g. raw media disk full) while others succeed. | Multi-pipeline failure injector. | Recovery point NOT published; partial progress retained for retry; old recovery point remains authoritative and its age increases. | Publishing partial point violates all-category completion rule. |
| **Profile & Continuity Bounds** | Continuity publication pending; fresh format marker needed. | Specialized export seams and evergreen bootstrap harness. | Reconciles or discloses pending continuity; bootstraps format marker without history fabrication; auth nonportable. | Archiving `NOTES_DIR/auth/` or fabricating journal markers fails gate. |
| **Missing Roots vs. Disabled Hardware** | Unregistered or missing roots vs. disabled capability flags. | Negative path policy and capability fixtures. | Fails closed on missing root or arbitrary unknown terrarium; preserves historical data for disabled camera/sensors with disclosure. | Missing root treated as empty dataset; test fails. |
| **Clean Scratch Reconstruction** | Reconstruction from destination repo on bare host. | Isolated scratch restore container with fresh credentials and keys. | 100% data recovery of intended categories without original server, physical Pi, or source cache; historical queries pass. | Missing base or original-host dependency blocks restore; test fails. |
| **Defensive Exclusions** | Injecting misplaced secrets (`.env`, `.key`) in terrarium paths. | Negative fixture suite with nested secrets. | Misplaced secrets excluded; unknown explicit terrarium IDs fail closed without falling back to default data. | Misplaced `.env` packaged into archive; test fails. |

### Measurement Methodology and Accounting Pitfalls

- **Separate Measurement Dimensions:** Measurements must record: (1) logical source bytes/rows/hashes; (2) full table scans;
  (3) staging validation reads/writes and materialization; (4) destination readback and graph verification I/O; (5) physical disk/WAL I/O;
  (6) peak RSS, memory, and lock hold times.
- **Cache and Progress Pitfalls:** Monitoring `/proc/[pid]/io` `read_bytes` hides warm OS page-cache reads; `backupProgress` page counts
  measure progress, not physical disk I/O. Deterministic injected I/O counters and cold/warm cache controls are required.
- **System Quotas:** System quotas remain strictly binding: 5,000 entries including manifests, 50 MiB per entry/chunk/row, 512 MiB
  aggregate uncompressed payload, AND an independent 512 MiB uploaded ZIP cap. Archive quota does NOT guarantee process RSS bounds;
  no sharding waiver is permitted.
- **Independent Expected Oracle:** Expected inventory models must be constructed independently from static contracts and synthetic
  generators, not derived from exporter manifests. A coherently rehashed unsigned wrong dataset is not authenticity.
- **Future Support Envelopes:** Environments, growth envelopes, and versioned limits require explicit Owner approval, not hidden omissions.

---

## I. Dedicated Shared Package Proposal (Owner Review)

> **Historical proposal record (2026-10-06; superseded by Section L):** The proposal below is preserved as dated planning history. The Owner subsequently approved all five core responsibilities under stable package identifier `BW-C20`, selected Option B roadmap dependencies, resolved format marker bootstrap ownership, and authorized a bounded synthetic evaluation spike. See [Section L](#l-owner-decision-bw-c20-approval-option-b-dag-selection-and-synthetic-evaluation-brief-2026-10-06) for the current approved decision record.

To implement incremental capture and repository management cleanly without fragmenting responsibilities across disparate packages,
a **single dedicated shared application/sensor package** is proposed for Owner review:

1. **Status:** Approved in principle by Owner decision (2026-10-06). Stable package ID, final scope, and dependency bindings remain
   held for Owner review. This proposal does **NOT** add an approved 20th package to the roadmap or authorize package execution.
2. **Internal Acceptance Slices (Not Extra Numbered Packages):**
   - **Slice F (Foundation):** Source witness contracts, change-aware positive capture, projection lineage, incremental validation,
     and reconstruction coordination. Includes explicit resident profile and keeper continuity adapters, misplaced secret exclusion
     hardening, and the multi-root synchronization coordinator.
   - **Slice I (Integrated Proof):** End-to-end multi-category integration, clean-host scratch reconstruction proof, cross-root closure
     verification, and failure drill evidence. Headless clean recovery, supported source and post-cut gaps disclosed, `BW-C04`
     historical read readiness (not current live ingest activation; no false R1 `READY`).
3. **Interaction with Existing Roadmap Packages:**
   - `BW-C02`: Consumes the safe operational profile; does not reinvent independent backup machinery.
   - `BW-C04`: Proposed owner of the reviewed fresh format marker bootstrap procedure, consumed by `BW-C17`, pending final Owner scope approval.
   - `BW-C05`–`BW-C07`: AES encryption codec, key management, and recovery UX remain distinct owned responsibilities.
   - `BW-C08`, `BW-C09`, `BW-C10`, `BW-C11`: Capacity preflight, verified destinations, scheduling, and storage UX remain owned roles.
   - `BW-C12`–`BW-C14`: Raw-media restic spike, incremental media backup, and scratch-merge restore remain distinct owned roles.
   - `BW-C18`–`BW-C19`: Disaster recovery drills exercise the combined architecture.

---

## J. Sequencing Alternatives and Dependency DAG Comparison

> **Historical DAG comparison (2026-10-06; Option B selected):** The comparison below evaluated Option A versus Option B. The Owner has officially selected **Option B (Decoupled Rehearsal)** as the approved roadmap dependency graph. Option A is retained as unselected planning history. See [Section L](#l-owner-decision-bw-c20-approval-option-b-dag-selection-and-synthetic-evaluation-brief-2026-10-06) for the active dependency graph and ledger.

Two additive dependency DAG options are modeled for Owner review, preserving all approved 19-package dependencies. In both options,
`G` represents this contract gate specification, `F` represents the shared package foundation slice, and `I` represents the shared
package integrated proof slice. Common predecessors for `I` are `F`, `BW-C02`, `BW-C03`, `BW-C04`, `BW-C09`, `BW-C13`, and `BW-C14`.

### Unambiguous Edge Lists

**Option A (Sequential Foundation):**

- Added edges:
  - `G -> F`
  - `F -> BW-C02`
  - `F -> BW-C09`
  - `F -> BW-C03`
  - `BW-C09 -> BW-C03`
  - `BW-C02, BW-C13, I -> BW-C10`
  - `I -> BW-C17`
- Invariant: `F` must NOT depend on `BW-C09` (avoids an `F <-> BW-C09` cyclic dependency).

**Option B (Recommended for Review — Decoupled Rehearsal):**

- Added edges:
  - `G -> F`
  - `G -> BW-C02`
  - `G -> BW-C09`
  - `F -> BW-C03`
  - *(NO `BW-C09 -> BW-C03` edge)*
  - `BW-C02, BW-C13, I -> BW-C10`
  - `I -> BW-C17`

### Comparison Table

| Dimension | Option A: Sequential Foundation | Option B: Decoupled Rehearsal (Recommended) |
| --- | --- | --- |
| **Added Upstream Edges** | `G -> F`; `F -> BW-C02, BW-C09, BW-C03`; `BW-C09 -> BW-C03` | `G -> F, BW-C02, BW-C09`; `F -> BW-C03` (NO `BW-C09 -> BW-C03`) |
| **Added Downstream Edges** | `BW-C02, BW-C13, I -> BW-C10`; `I -> BW-C17` | `BW-C02, BW-C13, I -> BW-C10`; `I -> BW-C17` |
| **Predecessors for Slice I** | `F, BW-C02, BW-C03, BW-C04, BW-C09, BW-C13, BW-C14` | `F, BW-C02, BW-C03, BW-C04, BW-C09, BW-C13, BW-C14` |
| **Impact on BW-C03 (Rehearsal)** | Blocked behind `BW-C09`, placing private rehearsal behind the `BW-C05`–`BW-C07` AES hard-pause chain. | `BW-C03` rehearses privately in scratch without waiting for AES or off-host destinations. |
| **Cycle Prevention** | `F` must NOT depend on `BW-C09` to avoid an `F <-> BW-C09` cyclic dependency. | `F` remains strictly upstream of `BW-C03`; `BW-C09` proceeds in parallel. |
| **Scheduling Prerequisite** | `BW-C10` requires `BW-C02`, `BW-C13`, and `I`, enforcing that scheduling requires all categories. | Identical: `BW-C10` requires `BW-C02`, `BW-C13`, and `I`. |
| **Rationale & Recommendation** | Valid but creates unnecessary serialization on private historical rehearsal. | **Recommended for review:** Unblocks private rehearsal while preserving strict integration gates. |

*Sequencing and tranche notes:* In both options, `BW-C10` waits for `BW-C13` and `I`; NO partial-category daily schedule is authorized.
Original Tranche 1 is a foundation-only milestone, not complete all-category policy execution. Slice F provides contract-driven
acceptance fixtures and ports, not an operational key or destination bypass. Option B retains private `BW-C03` rehearsal scope without
making premature off-host claims. Recommendation is for Owner review only; final DAG selection remains held for Owner decision.

---

## K. Later Approval Ledger and External Capability Survey

### 1. Concrete Later Approval Ledger

> **Historical ledger (superseded in part by Section L):** Package identifier `BW-C20`, all five core responsibilities, Option B roadmap dependencies, format marker bootstrap ownership (`BW-C04` owns, `BW-C17` consumes), and authorization for a bounded synthetic feasibility spike are now approved by Owner decision. Engine/format selection, AES library choice, key UX, and raw-media tooling remain discrete downstream gates.

The following discrete decisions remain for subsequent Owner authorization gates:

- Formal package scope, stable identifier, and dependency assignment for the shared package.
- Selection between sequencing Option A and Option B.
- Storage engine selection and future archive format interoperability.
- AES encryption library selection (hard pause following `BW-C05` spike).
- Key management and recovery UX approval (`BW-C07`).
- Raw-media backup tooling selection (following `BW-C12` restic spike).
- Sizing quota adjustments and support envelope definitions.
- *Owner Non-Re-Ask Boundary:* Daily 24-hour cadence, deferred RTO, and deferred infrastructure are decided; they will not be re-asked.
  Internal SQL indexes, cursors, buffers, and lock primitives are engineering implementation details owned under reviewed scope.

### 2. External Capability Survey (Evidence, Not Selection)

Surveyed capabilities provide context on mature tooling patterns without endorsing or selecting any provider:

| Tool / Technology | Version Surveyed | Documented Capability & Behavior | Structural Limit & Risk | External Citation |
| --- | --- | --- | --- | --- |
| **Restic** | 0.19.1 | Reuses file data when `mtime`, `ctime`, `size`, and `inode` match. Chunk-level deduplication with encrypted repository format. | `--ignore-inode` also ignores `ctime`, risking missed mutations. Renamed or stream inputs ingest full content. `check` verifies repo structures, not a `--read-data` bitrot scrub. Cannot detect arbitrary source-hidden mutations from destination checks alone. | [Restic Backup Docs](https://restic.readthedocs.io/en/stable/040_backup.html), [Working with Repos](https://restic.readthedocs.io/en/stable/045_working_with_repos.html) |
| **BorgBackup** | 1.4.5 | Deduplicated chunk-based archive with authenticated encryption. Supports append-only repository mode. | `keyfile` mode requires both keyfile and passphrase to be independently recoverable. Append-only physical repo segments still allow logical delete/prune; not an immutable DR retention qualification. | [Borg Init Docs](https://borgbackup.readthedocs.io/en/1.4.5/usage/init.html), [Borg Notes](https://borgbackup.readthedocs.io/en/1.4.5/usage/notes.html) |
| **SQLite Backup API** | 3.x | Online database page copying (`sqlite3_backup_*`) providing consistent transaction-safe snapshots. | Stepped page copying within a run is a full database copy, not a persistent delta capture mechanism. Copies all pages regardless of mutation volume. | [SQLite Backup API](https://www.sqlite.org/backup.html) |
| **SQLite WAL Mode** | 3.x | Concurrent readers alongside one writer; write transactions append to WAL file. | Long-running read transactions can delay WAL checkpointing and cause unbounded WAL file growth. | [SQLite WAL](https://www.sqlite.org/wal.html) |
| **SQLite Session Extension** | 3.x | Records binary row-level changesets for tables with explicit PRIMARY KEYs. | Captures raw SQLite changesets, not a credential-free positive projection. Does not enforce exclusion rules or portable typed codecs. No extension selected. | [SQLite Session Extension](https://www.sqlite.org/sessionintro.html) |

*Survey constraints:* No cryptographic implementation details or fabricated release dates are asserted; HTTP response dates are not
release stability proof. No S3 or cloud infrastructure is selected.
Restic links use the floating `stable` alias; 0.19.1 is the observed documentation version for this survey, not a pinned implementation.
Revalidate the selected version's capabilities at the later evidence-backed tool decision gate.

---

## L. Owner Decision: BW-C20 Approval, Option B DAG Selection, and Synthetic Evaluation Brief (2026-10-06)

On 2026-10-06, following delivery and merge of this incremental contract gate in PR #871 (commit `525ed396`, hosted CI run `37535002325`), the Owner established binding decisions approving all five core responsibilities for the shared incremental package, assigning stable package ID `BW-C20`, selecting roadmap delivery **Option B (Decoupled Rehearsal)**, resolving format-marker bootstrap responsibility, and authorizing a bounded synthetic feasibility and evidence spike.

> **Governance boundary:** This section records binding Owner decisions, roadmap dependency amendments, and synthetic spike authorization. It does **NOT** select a final storage engine, archive format, AES encryption library, or raw-media tool. It authorizes **NO** production code changes, **NO** archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off), **NO** production service restart or deployment, and **NO** execution of `BW-C02` operational export profiles. RTO, hard maximum recovery-point age, and cloud/hardware infrastructure choices remain deferred.

### 1. Approval of All Five Core Responsibilities (BW-C20)

The Owner approved all five proposed core responsibilities under stable package identifier **`BW-C20`** (*Shared application and sensor incremental capture, repository, and reconstruction coordinator*):

1. **Incremental capture, source witness, and projection:** Tracks proven file incarnations and completed line boundaries for JSONL care records and observation logs without blind suffix concatenation, preserving candidate-filtering projections. For sensor authority, integrates change detection across all 47 V10 tables without relying on full-history copying or naive timestamp queries.
2. **Recovery-point integrity, lineage validation, and reconstruction:** Assembles immutable content chunks, base references, and point-in-time manifests into a verifiable DAG. Enforces fail-closed graph integrity within declared verification scopes, ensures independent readback of newly written objects, and coordinates headless clean-host scratch reconstruction.
3. **Cross-root coordination:** Orchestrates referentially coherent cuts across disparate roots (`N`, `T`, `R`, `A`) under declared writer models, ensuring multi-root consistency without silent skew.
4. **Resident profile and keeper continuity authority integration:** Explicitly captures versioned resident profiles (`R/<tid>/<resident>.json`) and durable keeper continuity events (`N/keeper-continuity/events.json`) as intended durable records, while strictly excluding ephemeral authentication/role state, session secrets, and in-flight reservation outboxes (`N/keeper-continuity/reservations.json`).
5. **Secret exclusion matching restore admission:** Hardens negative path-filtering and admission checks to ensure misplaced secrets (`.env`, `.key`, `.pem`, `support.log`) within terrarium paths are strictly excluded from capture, matching restore admission rejection.

**Macro Container Alignment:** `BW-C20` aligns across existing approved macro containers: portable backup (`BW-03`), destination/repository (`BW-05`), sensor authority (`BW-07`), and disaster recovery proof (`BW-10`). No new macro milestone ID is created, and completed delivery claims for `BW-00`–`BW-03` are not reopened.

**Internal Acceptance Slices (Phase-Aware Dependencies):**

- **`BW-C20:F` (Foundation Slice):** Implements source witness contracts, change-aware positive capture, projection lineage, incremental validation, profile/continuity adapters, misplaced secret exclusion, and cross-root coordination. Prerequisite: delivered contract gate `G` (PR #871) plus separately held engine/format approval before production Slice F implementation (this authorization permits synthetic evaluation only, not production code).
- **`BW-C20:I` (Integrated Proof Slice):** Executes end-to-end multi-category integration, clean-host scratch reconstruction proof, cross-root closure verification, and failure drills. Prerequisites: `BW-C20:F`, `BW-C02`, `BW-C03`, `BW-C04`, `BW-C09`, `BW-C13`, and `BW-C14`.
- Full completion of `BW-C20` requires Slice I. Consumers requiring foundational capture contracts (such as `BW-C03`) depend strictly on `BW-C20:F`, avoiding false cyclic dependencies. `BW-C20` is **NOT** marked complete upon completion of the feasibility spike; implementation remains pending downstream engine/format approval and bounded implementation authorization.

### 2. Format Marker Bootstrap Ownership Resolved

The Owner resolved open gap ownership for the fresh-install format marker (`app-data-format.json`):

- **Owner:** `BW-C04` owns the reviewed fresh format marker bootstrap procedure during fresh-install authority restoration and readiness setup.
- **Consumer:** `BW-C17` consumes this bootstrap procedure during unified first-run onboarding restore.
- **Invariant:** Bootstrap responsibility governs clean initialization only; the system must **never** fabricate format markers from unrelated operations or replay old journal markers.

### 3. Selection of Roadmap Sequencing Option B (Decoupled Rehearsal)

The Owner evaluated the two proposed DAG structures (Section J) and formally selected **Option B (Decoupled Rehearsal)**. Old Option A is retained in Section J as unselected planning history.

**Exact Additive Edges of Approved Option B:**

- Prerequisite gate `G` (delivered incremental contract gate, PR #871) is satisfied.
- `G -> BW-C20:F` (Slice F depends on delivered gate G, plus separately held engine/format approval before production code).
- `G -> BW-C02` (adds reviewed contract prerequisite).
- `G -> BW-C09` (adds reviewed contract prerequisite).
- `BW-C20:F -> BW-C03` (unblocks private historical rehearsal in scratch; original `BW-C01` and `BW-C02` prerequisites kept; **NO** `BW-C09 -> BW-C03` edge added).
- `BW-C20:F, BW-C02, BW-C03, BW-C04, BW-C09, BW-C13, BW-C14 -> BW-C20:I` (Slice I prerequisite set).
- `BW-C02, BW-C13, BW-C20:I -> BW-C10` (adds all-category capture prerequisites to scheduler; original `BW-C09` kept).
- `BW-C20:I -> BW-C17` (adds integrated proof prerequisite to unified restore; original `BW-C04`, `BW-C07`, `BW-C14` kept).
- All other original edges are retained verbatim.
- `BW-C11` follows `BW-C08` and `BW-C10` normally; retention milestones `BW-C15` and `BW-C16` retain original edges.
- No cyclic dependencies: `BW-C20:F` does not depend on `BW-C09` or `BW-C03`, and `BW-C20:I` is downstream of both.

**Tranche and Cadence Invariants:**

- Original Tranche 1 remains a server/application foundation-only milestone; `BW-C10` scheduling requires `BW-C02`, `BW-C13`, and `BW-C20:I`. **No partial-category daily backup schedule is enabled.**
- `BW-C03` retains all original prerequisites (`BW-C01`, `BW-C02`) plus `BW-C20:F`, and requires separate Owner approval before private production-dataset rehearsal; NO operational `BW-C02` export profile permission is conferred by the synthetic prototype.
- The hard-pause chain `BW-C05` -> `BW-C06` -> `BW-C07` and prerequisites `BW-C07`/`BW-C08` for `BW-C09` remain binding.
- Raw-media progression `BW-C12` -> `BW-C13` -> `BW-C14` remains intact; synthetic small-media tests in the feasibility spike do **NOT** satisfy the `BW-C12` hardware/JPEG-year benchmark requirement.
- All Slice F (Foundation) and Slice I (Integrated Proof) actual implementation remains strictly **HELD** following this spike even if synthetic fixture tests pass; engine/format selection and bounded implementation authorization required.

### 4. Synthetic Feasibility and Evidence Spike Delivery (2026-10-07)

The bounded synthetic feasibility and evidence spike was executed independently by the parent integration lane across dataset scales 128, 512, and 2,048 events:

- **Delivered Evaluation Report & Receipt:** Detailed findings and all four mandatory disclosures are published in [`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](blue-whale-bw-c20-synthetic-evaluation.md), with curated numeric metadata recorded in companion receipt [`docs/features/blue-whale-bw-c20-synthetic-evaluation-receipt.json`](blue-whale-bw-c20-synthetic-evaluation-receipt.json).
- **Tooling Scope:** Evaluated candidate tools (Restic 0.19.1, BorgBackup 1.4.5) using privately provisioned, verified CLI binaries against baseline controls (SQLite Backup API + full DLA positive iteration, and projected ZIP compression). No custom deduplication or proprietary archivers were evaluated; neither tool is selected for production.
- **Core Findings:** While fixture procedures passed cleanly (`fixture_procedure_status: PASS`; all 18 targeted fault injection outcomes passed, application/authority files verified by size and SHA-256, media files additionally by mtime within 2,000 ms), **POLICY CONFORMANCE WAS NOT DEMONSTRATED**. For a constant 32-row committed sensor delta, source read work scaled upward with history ($O(N)$): 886,173 bytes at scale 128, 1,331,381 bytes at scale 512, and 3,114,165 bytes at scale 2048 due to full V10 validation (`PRAGMA integrity_check`, FK checks), growing metadata table rewrites, observation re-filtering, and Class A count prefix hash replaying.
- **Holdings:** All Slice F (Foundation) and Slice I (Integrated Proof) actual implementation remains strictly **HELD** pending Owner evidence-based review of source witness, validation, and commitment strategies.

---

## M. Owner Decision: Capture Strategy B Redirection and Contract Amendment (2026-10-16)

On 2026-10-16, the Owner authorized redirecting the incremental capture path to snapshot-first
**Capture Strategy B** ("log the decision, amend plans then adapt current implementation and validate").

> **Governance boundary:** This decision authorizes bounded adaptation and validation on existing
> generated fixtures using the existing component comparison harness. It does **NOT** authorize production
> adoption, archive flag activation, full Foundation or Integrated Proof (`BW-C20:I`) completion,
> `BW-C03` production-dataset rehearsal, service deployment, or cleanup of held operational environments.
> Capture Strategy B is **NOT** implemented until validated by empirical proof.

### 1. Distinction: Capture Strategy B vs. Option B Roadmap DAG

"Capture Strategy B" refers strictly to the architectural capture mechanism (snapshot-first staging
using full database copies and logical projection, delegating chunk deduplication to mature storage
engines), contrasting with Strategy A (per-writer incremental journal and stream-witness capture).
It is **NOT** the Option B roadmap DAG:

- The 20-workpackage roadmap graph selected in [Section L](#l-owner-decision-bw-c20-approval-option-b-dag-selection-and-synthetic-evaluation-brief-2026-10-06)
  remains intact.
- All 20-package dependency edges are preserved until specific future amendment; this redirection does
  not bypass `BW-C20:F -> BW-C03`, `BW-C20:I -> BW-C10`, or `BW-C20:I -> BW-C17`.
- No 21st workpackage is created; the implementation boundary is simplified within existing `BW-C20` roles.

### 2. Contract Amendment: Active vs. Historical Acceptance Criteria

For the declared scope of Capture Strategy B, active contract acceptance criteria are amended to reflect
snapshot-first architecture, marking earlier strict requirements as historical:

- **Historical Acceptance for Strategy B Scope:** The prior contract requirements in Sections D, F, and H
  mandating strict routine-history-read avoidance, universal per-writer durable incarnation tracking, and
  failing acceptance on routine full SQLite page copies or full validation rematerializations are
  retained as historical planning records.
- **Amended Strategy B Acceptance:** Capture Strategy B explicitly permits measured full SQLite Backup API
  stepping (`sourceDb.backup()`), positive DLA logical projection, and whole-file processing/rebuilds,
  relying on mature external chunking engines (e.g. Restic, Borg) to achieve destination incrementality.
  Universal per-writer durable incarnation witnesses, custom delta protocols, and lost-witness
  exceptional full-resync protocols are no longer default prerequisites for routine capture.

### 3. Preserved Non-Negotiable Invariants

All core data-integrity and security invariants remain strictly binding:

- **Comprehensive Data Inclusion:** Coherent captured data must include ALL supported legitimate writes
  across all declared categories (`N`, `T`, `R`, `A`). No data may be omitted to meet sizing targets.
- **Source Containment & Immutability:** Backup capture must never mutate source databases or JSONL files.
- **JSONL Semantics:** Byte-preserving JSONL handling, frozen v1 semantics, and v2 verbatim retention of
  untouched, blank, and unparseable lines must be preserved without in-place modification.
- **Strict Credential-Free Projection:** Raw SQLite databases contain session tokens, nonces, and
  credentials. Raw SQLite files must **NEVER** be copied wholesale as engine payload or exposed in
  engine-input staging roots. Private source snapshots remain separate from the payload; the
  41-included/6-dropped table positive projection remains strictly mandatory.
- **Security Boundaries:** Defensive exclusions (misplaced `.env`, `.key`), separately recoverable keys,
  and trust domain isolation remain strict. Engine metadata skip limits (such as Restic `--ignore-inode`)
  must not be overclaimed as bitrot or authenticity guarantees.

### 4. Explicit Corrections to Architectural Proposal Traps

To maintain rigorous safety and operational realism, the following boundary rules are explicitly confirmed:

1. **Routine Verification vs. Clean-Host Disaster Recovery:** Routine capture publication requires
   complete-success graph closure and independent readback verification of newly written objects within the
   declared verification scope. Full clean-host scratch reconstruction is an initial qualification,
   integrated proof (`BW-C20:I`), and disaster recovery drill (`BW-C18`/`BW-C19`) proof; it is **NOT** a
   mandatory daily full-restore requirement.
2. **Cadence, Coverage, and Separate Pipelines:** The all-category daily 24-hour start cadence (not a
   hard recovery-point-age bound), full historical ledger coverage, and separate raw-media pipeline policies (`BW-C12`–`BW-C14`) remain
   mandatory. Hypothetical discussions of Airflow or 2-year retention are non-binding context only, with zero
   change to coverage or retention policies.
3. **Overbudget Handling and No "Forever-Stale Success":** If a backup cycle exceeds time/capacity budgets
   or fails on any category, no complete recovery point may be published. The prior recovery point remains
   authoritative with an increasing age metric; capacity warnings and explicit growth requalification are
   triggered. Backups cannot report success when publication is blocked.
4. **Metric Accounting Separation:** Measurements must rigorously distinguish:
   - Logical processing volume vs. physical disk/network I/O;
   - Staging peak scratch space vs. cumulative write volume;
   - Process RSS vs. archive payload capacity caps;
   - Writer pause duration vs. overall backup cycle time.
   Unavailable metrics must be explicitly labelled null/unavailable, never represented as zero. Universal
   numeric performance thresholds are not established by this amendment.
5. **System Quotas:** Existing system quotas (5,000 entries, 50 MiB per entry/row chunk, 512 MiB aggregate
   uncompressed payload, 512 MiB uploaded ZIP cap) remain binding on applicable carriers unless explicitly
   reviewed and adjusted. They must not be silently extended or waived for deduplicated repositories.
6. **Writer Quiescence and Environmental Safety:** Quiescence across all writer roots requires careful,
   lock-bounded coordination. Claims of "brief pause" must never interfere with real-time heater or
   environmental control safety loops.
7. **Encryption and Carrier Composition:** Repository encryption is distinct from application-level AES-ZIP
   interoperability. Actual carrier composition must establish destination incrementality; freshly encrypted
   ZIP archives do not automatically deduplicate in naive backend engines.
8. **Selection Gates Held:** Dedicated tool selection gates (storage engine, archive format, key management)
   remain held; synthetic and comparative evaluation is feasibility evidence, not production adoption.
