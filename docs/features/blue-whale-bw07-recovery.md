# Blue Whale BW-07 logical recovery and Dormant Logical Authority contract

This document defines the technical feature contract for Blue Whale BW-07 PR6a (logical sensor
history backup and restore) and Gate6b (independent scratch recovery and replay proof). It establishes
the boundaries for extracting, packaging, and recovering server-canonical sensor history without
reconstructing obsolete authentication material or compromising production stability.

This capability is **default-off** and strictly isolated. Recovery operations target the dedicated
private host mount `./data/sensor-recovery` (mapped to `/data/sensor-recovery` in the opt-in app
overlay) and never touch live authority databases directly.

> **Operational boundary:** This contract specifies the approved Gate 0 technical architecture and
> protocol invariants. The foundation is delivered dormant in Gaia 3.11.0 (PR #863/#864/#865;
> mount root `./data/sensor-recovery` deployed mode `0700`, archive default-off).
> This contract authorizes no live Raspberry Pi rollout,
> no production authority activation, no live credential mutation, and no sensor-data deletion or
> garbage collection. Future encryption (BW-04), destinations and scheduling (BW-05), storage dashboard
> (BW-06), raw-media restic recovery (BW-08), first-run restore UX (BW-09), disaster recovery drills
> (BW-10), and retention policy/pruning (PR6c) are decomposed into 20 server-only completion workpackages
> (BW-C01 through BW-C20) governed by the 2026-10-06 Owner Plan Amendment, subsequent Owner daily incremental
> backup decisions ([Section 9](#9-owner-plan-amendment-server-only-disaster-recovery-and-backup-point-readiness-2026-10-06)),
> the delivered incremental contract gate specification ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md);
> shared package approved as `BW-C20` under Option B with format marker bootstrap assigned to `BW-C04`/`BW-C17` and synthetic evaluation spike authorized;
> see [`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](blue-whale-bw-c20-synthetic-evaluation.md); current strict isolated R1 D1 contract remains unchanged).

## 1. Outcome, phases, and architecture

The recovery architecture separates historical evidence extraction from active database operation:

```text
V10 live snapshot (read-only Backup API)
  │
  ▼
Credential-free logical projection (NDJSON chunks)
  │
  ▼
Portable ZIP archive (`sensor-authority/` subdocument)
  │
  ▼
Dormant Logical Authority (DLA) SQLite (inert evidence store)
  │
  ▼
Fresh isolated Recovery Runtime (R1) (dedicated application_id/user_version)
  │
  ▼
Owner-attested fresh node trust + strictly higher fences + Pi tail seals
  │
  ▼
Post-activation bounded old-tail replay + gap coverage verification
  │
  ▼
Recovery readiness (isolated scratch proof)
```

The recovery path transforms a coherent schema V10 snapshot into a typed, credential-free logical
archive, materializes it into an inert Dormant Logical Authority (DLA) SQLite database, and proves
recovery in a dedicated, isolated Recovery Runtime (R1). DLA is historical evidence and is never
directly opened as an active V10 database. R1 is a separate scratch environment with its own
application identifier and user version; it is **not** a production V11 schema, does not introduce
a V10-to-V11 production migrator, and leaves production V10 completely unchanged on an app-only release.

The implementation progresses through explicit gates:

- **Gate 1:** Exhaustive positive whitelist, typed NDJSON codecs, DLA schema and validation, and
  independent security contract review.
- **Gate 2:** Shared maintenance coordinator export lock, atomic metadata binding, Backup API
  snapshotting, and crash-safe startup dispatcher release.
- **Gate 3 / Gate 4:** Coherent archive packaging, selective v2 manifest integration, upload-once
  dormant restore job processing, and dormant preview UI.
- **Gate 5:** R1 runtime schemas, fresh credential enrollment, offline Owner CLI, and Python recovery
  capability.
- **Gate 6:** Independent Python verifier, adversarial coverage, two-server loopback test harness,
  actual Python outbox replay, and private production-shaped rehearsal.
- **Gate 7:** Integrated repository gates, multi-agent review, app-only deployment preserving V10
  and Docker MTU 1280, and clean worktree cleanup.

## 2. Positive projection and typed logical archive format

The logical archive extracts data through an exhaustive, code-owned positive specification
(`lib/sensor-authority-dla/spec.json` and `lib/sensor-authority-dla/source-spec.js`). Every table and column
across all 47 source tables in schema V10 is explicitly classified as `include` (with a declared codec),
`opaque_digest`, or `drop`. Unknown tables, unmapped columns, invalid UTF-8 byte sequences, missing
primary identities, or broken foreign-key closures fail closed.

### 2.1 Table classification and field boundaries

1. **Physical sensor events and lineage (Included):**
   - `sensor_events`: all physical envelope fields, sensor readings, and original `rowid` values.
   - `sensor_gap_markers`: explicit gap markers and sequence intervals.
   - `sensor_migration_premap_exclusions`: historical pre-map exclusion evidence.
   - `sensor_producers`, `sensor_generations`: producer identities, generation UUIDs, and lifecycle states.
   - `sensor_config_revisions`, `sensor_calibration_revisions`: exact config and calibration payload TEXT bytes and SHA-256 hashes.
   - `sensor_generation_revisions`: bindings connecting generations to configuration and calibration revision IDs.
   - `sensor_staged_acknowledgments`: staged acknowledgment evidence without secrets.
2. **Migration checkpoints and historical lineage (Included with auth dropped):**
   - `sensor_migration_checkpoints`, `sensor_migration_checkpoint_watermarks`, `sensor_migration_premap_exclusions`,
     `sensor_migration_allocations`, `sensor_migration_lineage`, `sensor_migration_chunk_checkpoints`,
     `sensor_migration_mapped_baseline`: retain original `rowid`, legacy identities, and canonical
     triples `(producer, generation, sequence)`.
   - Activation authorizations and transition records: retain non-auth metadata, watermarks, and opaque
     source digests; DROP all artifact blobs, receipt signatures, and signer keys. Source uses credential
     IDs and HMAC signatures (`sensor_node_credentials`), not public keys.
3. **Configuration and assignment operations (Included with auth dropped):**
   - V8 operation requests, phase timestamps, entries, state events, node maps, and closing watermarks:
     retained.
   - DROP signed assignment blobs, credential IDs, signer keys, and cryptographic signatures. Any
     retained digests of dropped blobs are treated strictly as opaque references.
   - Cancellation intents carry a legitimate source foreign key strictly on `operation_id` to
     `sensor_assignment_requests`; they carry no series foreign key because cancelled staged series
     are deleted while the intent remains durable.
4. **Logical sensor identity (Included):**
   - All V9/V10 logical raw rows: logical series, name reservations, name event ledgers, intents,
     memberships, Purpose request/event ledgers, and canonical Purpose BLOBs.
   - Companion memberships may legitimately reference producers absent from physical source tables
     due to retired or cancelled operations; valid source evidence is preserved rather than treated as
     an automatic orphan error. Unknown missing requests or contradictory bindings fail closed.
   - Includes exact output from the existing companion-v2 metadata export captured from the same
     snapshot.
5. **Machine credentials and security state (Dropped completely):**
   - Drop all credential tables (`sensor_node_credentials`), credential grants, nonces, challenge
     proofs, finalizations, and coordinator lease rows.
   - Drop every authentication signer, credential ID, secret, and signature column across all tables.
   - Archive safety scans must prove zero credential secrets, keys, or signatures exist in the final
     archive entries.

### 2.2 Companion metadata closure and snapshot stability

The archive guarantees consistency between physical sensor history and logical series metadata:

- Raw membership rows in DLA must equal companion-v2 memberships plus explicitly proven residue
  belonging strictly to cancelled assignment operations. Any unexplained difference aborts export.
- The snapshot must be **stable**: export immediately rejects any database containing unresolved
  assignment operations (`phase IN ('requested', 'published', 'acknowledged', 'switched', 'blocked')`),
  staged capture generations (`state = 'staged' AND purpose = 'capture'`), staged logical series
  (`status = 'staged'`), or active foreign coordinator locks.
- Historical Gate3c migration evidence is preserved as recorded; the exporter never fabricates or
  synthesizes missing historical records.

### 2.3 Three digest classes

To prevent false claims of cryptographic authenticity while ensuring tamper-evident recovery, the
archive partitions hashes into three disjoint classes:

| Class | Description | Scope and behavior |
| --- | --- | --- |
| **Class A: Recomputable projection roots** | Deterministic domain-separated framed SHA-256 roots computed over projected NDJSON rows for each table and overall DLA. | Verifies that the exported logical archive matches the exact projection specification. Independent verifiers recompute and assert these roots. |
| **Class B: Recomputable content hashes** | Canonical content hashes over physical event payloads, exact revision text bytes, and logical Purpose BLOBs. | Recomputed directly from row data. Ensures byte-for-byte fidelity of configurations and telemetry. |
| **Class C: Opaque source-artifact hashes** | Historical SHA-256 digests of dropped source blobs (e.g. signed requests, receipts, grants). | Opaque references only. Makes **no claim** of original signer authenticity or cryptographic validity; never authorizes R1 activation. Comparing against a trusted source DB detects divergence. |

Unsigned archives cannot authenticate original signers. Class C hashes allow structural cross-referencing
against retained production evidence without giving an unauthenticated archive the power to authorize
operations.

An internally consistent, rehashed unsigned dataset cannot be rejected as a different original solely
by the loader. Original-dataset divergence is detected against retained trusted archive SHA/source
evidence. Opaque-only digest changes must leave event selection, operational generations, admission
and readiness semantics unchanged; such references never authorize recovery.

### 2.4 Deterministic typed NDJSON streaming

Exported tables are serialized as newline-delimited JSON (NDJSON) ordered strictly by primary key
(or original `rowid`):

- **NULL:** Typed representation `["N"]`.
- **INTEGER:** Typed representation `["I", minimal_decimal_string]` for signed int64 data, preserving
  BigInt precision without decimal truncation (safe-integer bounds in control fields remain separate).
- **REAL:** Typed representation `["R", exact_16_lower_hex_binary64_bits]` (e.g. `3ff0000000000000`
  for `1.0`), preventing decimal rounding drift. Non-finite values fail closed.
- **TEXT:** Typed representation `["T", canonical_base64_string]` containing exact fatal UTF-8 bytes
  with BOM preserved. Revision text bytes are preserved without JSON re-serialization.
- **BLOB:** Typed representation `["B", standard_base64_string]`.

Roots are domain-separated framed SHA-256 digests (not Merkle trees). Files are chunked
deterministically at `<= 50 MiB`. Total ZIP entries must not exceed `5,000`, total uncompressed size
`<= 512 MiB`, and upload payload `<= 512 MiB`. Rows are streamed in bounded buffers without
materializing full table histories in memory via `.all()`. Context metadata and snapshot timestamps are
injected and deterministic so identical snapshots yield byte-for-byte identical archives.

## 3. Dormant Logical Authority (DLA) store and core interfaces

DLA is a dedicated SQLite database created during archive restore. It stores append-only projected
rows, validates foreign-key closures, and carries its own distinct application identifier and user version.

- **Isolation invariants:** V10 and R1 database openers strictly reject DLA files, and DLA openers
  reject V10 and R1 files. DLA operates under `query_only = ON` with no authentication, ingest, network,
  or hardware control facilities.
- **Evidence semantics:** Historical states in DLA are evidence of past operations, not current system
  readiness or active leases.
- **Immutability:** DDL, table columns, and prepared statements are fixed in code. DLA schemas define
  no triggers that bypass foreign keys or fabricate credentials.

### 3.1 Core public interfaces

The core lane exports its primary facilities from `lib/sensor-authority-dla/index.js`:

```javascript
// Export DLA subdocument and NDJSON tables from a coherent read-only snapshot
async function exportDla({ database, outputDir, context, companionBytes, fs, limits }) { ... }

// Validate DLA manifest structure, descriptors, paths, and entry quotas
function validateDlaManifest(manifest) { ... }

// Restore DLA database from archive chunks into exclusive scratch staging
async function restoreDla({ manifest, readChunk, targetPath, recoveryRoot, archiveSha256, jobId, fs, Database, step }) { ... }

// Open validated read-only DLA database handle for inspection or verification
function openDla({ dbPath, fs, Database }) { ... }
```

### 3.2 Recovery paths and file permissions

Recovery paths are managed centrally by `lib/sensor-recovery-paths.js`:

- **Dedicated recovery root:** The canonical root is `./data/sensor-recovery` on the host, mounted as
  `/data/sensor-recovery` in the container.
- **Permission hardening:** Directory permissions are enforced at `0700` and files at `0600`.
- **Path safety:** Rejects symlinks, hardlinks, path traversals, and aliases. Verifies complete
  separation from `NOTES_DIR`, auth directories, live authority paths, and media trees.
- **Target binding:** The restored DLA database file identity binds the restore job ID, archive
  SHA-256, and a server-generated opaque recovery ID. It is never derived from user-supplied paths.
  Public status reports omit host filesystem paths.

DLA publication uses a fresh exclusive owned partial, transactional validation and commit, file
fsync, **no-replace** atomic publication, then directory fsync. A divergent or foreign occupied target
blocks. Exact job/archive/target replay is idempotent. Commit, publication or fsync uncertainty resumes
by validating retained state; it never authorizes deletion, overwrite or source mutation.

### 3.3 Durable allocation ownership v2 (Owner-authorized strengthening)

The disk-backed release gate demonstrated that an unlinked/recreated file can reuse its numerical
inode. Device/inode equality alone therefore does not establish a partial's original incarnation
after process death. The Owner authorized the following implemented v2 contract; focused disk-backed
acceptance and changed-risk review conditions are verified, while full release gates remain required.
It does not change the archive format, DLA schema, store IDs,
projection specification or `sensor-recovery-target-binding-v1` published target ledger.

- New allocation metadata uses `sensor-recovery-partial-allocation-v2` in `partial-binding.json`.
  Its exact fields are `allocated_at_utc`, `allocation_token`, `anchor_filename`, `archive_sha256`,
  `contract_version`, `job_id`, `partial_dev`, `partial_ino`, and `recovery_id`.
- `anchor_filename` is exactly `dla.sqlite.partial.anchor`, derived from code and the canonical target
  directory, never an arbitrary metadata path. A persistent no-replace hardlink retains the original
  data inode across process death. Data/anchor are installed and fsynced before v2 metadata commits.
- Recognized v1 partial allocations and unknown versions require explicit manual resolution;
  they are never silently upgraded, re-anchored, adopted or deleted. Completed single-link DLA files
  with the existing target-binding v1 contract remain compatible.
- A committed partial plus anchor has two links. Publication temporarily has final/partial/anchor
  aliases to one inode, with three links. Positive validation and data fsync precede final linking;
  directory fsync precedes unlinking the partial, then anchor, then sidecar, with durability barriers.
  Success and ordinary read-only inspection require the final single-link state.
- Internal anchored-DLA validation is allowed only by an opaque, active factory-issued lease bound
  to the exact target/path/token and complete topology. Ordinary DLA/R1/provenance readers keep
  their single-link rule; there is no caller-supplied hardlink exemption.
- Replacing a partial while its original anchor remains preserves the foreign partial, original
  anchor and metadata, and blocks allocation/publication/cleanup. Missing-anchor or unrecorded
  precommit residue fails closed. Explicit cleanup removes only positively owned incomplete state
  and is blocked whenever any final exists; no retention or directory-wide orphan deletion is added.
- Descriptor leases remain necessary across callbacks and validation. The incarnation guarantee
  depends on the committed anchor surviving, not timestamps or resistance to a same-UID actor
  deliberately destroying the complete allocation namespace or overwriting data in place.

Crash-state acceptance includes every forward publication boundary, anchor-only repair, legacy and
unknown-version preservation, callback replacements, descriptor closure, fsync uncertainty,
new-process restart and real SQLite restore. The global restore-lock/trusted-single-writer boundary
still applies; the anchor is not a cross-process serialization lock.

## 4. Shared maintenance coordinator, snapshotting, and restart recovery

Logical export requires a point-in-time coherent snapshot without risking concurrency anomalies with
live sensor ingest or assignment mutations.

### 4.1 Maintenance lock and atomic metadata binding

Export integrates with the existing sensor writer coordinator:

- **Lock acquisition:** Acquires maintenance lock under coordinator type `import`,
  owner `v10-logical-authority-export`, and scope `all`.
- **Atomic metadata:** Stored in the same atomic `beginMaintenance` transaction as the initial
  `draining` coordinator row before any `await` or hold draining begins (no crash gap):

  ```json
  {
    "contract_version": "sensor-logical-authority-export-coordinator-v1",
    "operation_id": "<uuid-v4>",
    "job_id": "<uuid-v4>"
  }
  ```

- **Bounded drain:** Retries write draining with bounded timeouts and heartbeats, capping both
  elapsed time and attempt counts to protect against stalled or backward clocks. If draining times out
  or fails, export releases its exact owned lock cleanly and fails closed without leaving orphaned
  coordinator state.

### 4.2 SQLite Backup API snapshot

Once maintenance is held, `snapshotLogicalAuthorityForExport` captures a read-only snapshot:

- Uses the official SQLite Backup API (`db.backup()`) to capture into an explicit isolated, caller-owned
  private directory. It may take SQLite read locks. Logical export holds the shared source maintenance
  coordinator briefly; it does not change source event, revision or logical-metadata records.
- **Snapshot coordinator retention & logical projection omission:** The held snapshot must contain
  the exact own coordinator row including the original `started_at_ms` identity and remain unchanged.
  The terminal coordinator row is omitted only during the subsequent DLA logical projection step,
  never by clearing the snapshot row in place or mutating the immutable snapshot copy.
- The coordinator lock on the live authority is **released immediately** after snapshot verification
  completes, before NDJSON serialization and ZIP compression begin. Live ingest resumes without waiting
  for archive packaging.

### 4.3 Startup dispatcher and crash recovery

If the server crashes while an export holds or drains maintenance:

- The startup dispatcher inspects `sensor_writer_coordinator`.
- It positively releases **only** an exact matching export coordinator row (`owner = 'v10-logical-authority-export'`,
  `type = 'import'`, `scope = 'all'`, `phase IN ('draining', 'held')`) that matches the canonical
  metadata contract and original non-negative integer `started_at_ms`. The release DELETE CAS matches
  that entire inspected identity, and recovery runs before new admission.
- Unrecognized owners, blocked phases or malformed metadata fail closed. Exact held companion imports
  retain their existing proof-based committed-versus-rolled-back recovery and real commit boundary;
  absence of a proof is not automatically a failure. Recovery never manufactures archive success.

### 4.4 Private read-only rehearsal

Rehearsals on production-shaped data capture a read-only live Backup API copy into a private directory,
verify zero coordinator locks in that copy, and execute the export against that copy. Live production
services are not stopped; no application-maintenance hold or domain writes target production during
rehearsal. SQLite Backup API may take normal read locks.

## 5. Selective manifest v2, job staging, and UI integration

The logical sensor recovery archive integrates cleanly into the existing Blue Whale backup/restore
framework without altering core care records.

### 5.1 Manifest v2 reserved category

Selective manifest v2 defines a reserved category for authoritative sensor history:

- **Category name:** `sensor_authority`.
- **Top-level subdocument:** `manifest.sensor_authority` declaring explicit `version: 1`.
- **Scope rules:** The category is selectable only when the reviewed capability flag is enabled. When
  selected, it must be selected alongside all registered terrariums (full installation scope) and
  accompanied by `core` configuration. Incomplete terrarium subsets are rejected.
- **Archive namespace:** All sensor authority entries reside under `sensor-authority/`. Entry paths,
  uncompressed sizes, and checksums are verified during restore preview.

### 5.2 Upload-once restore and staging journal

Restore reuses the proven upload-once staging pipeline:

1. **Upload once:** The archive is uploaded once to a mode-`0700` private staging directory, hashed
   via streaming SHA-256, and recorded in a durable restore job record.
2. **Preview & Confirm:** Restore preview parses the archive, checks quotas and checksums, and reports
   planned actions. Apply requires exactly one confirmation echoing the immutable upload SHA-256.
3. **Execution order:** When applying a full restore, DLA restoration executes **before** ordinary notes
   and observation writes.
4. **Durable checkpoints:** DLA progress is tracked via durable per-file and per-phase journals. If
   interrupted, **Resume restore** validates the existing DLA checkpoint before resuming notes writes.
5. **Terminal state:** A job reaches `applied` only after both DLA and notes restorations succeed cleanly.

### 5.3 User interface and dormant status notice

Applying a backup containing `sensor_authority` restores the authority data into the dormant recovery
directory only. It does not activate the restored data or overwrite the live authority database.

- **Dormant notice:** The existing restore preview UI displays an explicit dormant target summary,
  reporting the count of historical sensor events and logical series recovered.
- **No activation CTA:** The UI provides no "Activate sensor authority" or "Cut over" button. The preview
  explicitly informs the operator that restored sensor history is dormant and requires offline Owner
  recovery tooling to inspect, re-pair, and activate.
- **Design governance:** All visible UI states reuse existing Picasso design tokens, empty/error
  states, and modal primitives. No custom styling or unreviewed layout is introduced.

## 6. Isolated Recovery Runtime (R1) and fresh trust protocol

The Recovery Runtime (R1) is an offline, default-off execution environment where restored DLA data is
prepared, paired with nodes, and brought to readiness.

### 6.1 Schema and isolation

R1 databases contain all schema V10 objects plus additive recovery tables:

- `sensor_recovery_epoch`: tracks progress across lifecycle phases (`materialized`, `prepared`,
  `staged`, `activated`, `ready`).
- `sensor_recovery_nodes`: records recovered node scopes. Fresh node credentials use the existing
  table within R1 (`sensor_node_credentials`); no invented `sensor_recovery_credentials` table is
  introduced.
- `sensor_recovery_attestations`, `sensor_recovery_authorizations`, `sensor_recovery_activations`:
  immutable records of fresh trust exchange.
- `sensor_recovery_tail_seals`: atomic sequence seals attested by the Raspberry Pi.
- `sensor_recovery_event_exclusions`: tracks historical premap event exclusions. Defined with a
  5-field foreign key referencing `sensor_events` (`producer_id`, `generation_id`, `sequence`,
  `payload_hash`, `event_type`), CHECK constraints enforcing `event_type = 'reading'` and
  `sequence BETWEEN 1 AND 62`, and an append-only lifecycle loaded strictly during the
  `materialized` phase.

The R1 canonical event view anti-joins both `sensor_recovery_event_exclusions` and the empty V10
migration-exclusion table, serving as the **sole deliberate V10 view difference** in R1.

R1 uses a unique SQLite `application_id` and `user_version`. V10 production openers reject R1 databases,
and R1 openers reject V10 databases. Production V10 is never migrated to R1.

Expected nodes and scopes are immutable Owner-approved input. An activation ACK means the individual
node activation committed. The aggregate epoch becomes `activated` only after every expected node
has a verified receipt; replay requires that aggregate phase and the exact node activation record.
READY additionally requires every expected node's prefix/tail and logical-metadata verification.
Partial failure never permits subset readiness or backward recovery.

### 6.2 Materialization and exclusion invariants

The materializer copies historical evidence from DLA into R1:

- Copies **ALL** physical sensor events, including every premap-excluded identity with its original
  `rowid`, gap markers, producer records, generation IDs, and revision history. The recorded production
  exclusion set contains 496 rows across eight old generations at sequences 1–62; those counts are
  historical evidence, not a universal recovery-dataset requirement.
- Populates `sensor_recovery_event_exclusions` strictly during the `materialized` phase. The R1 canonical
  event view anti-joins this table so canonical telemetry queries exclude the exact archived premap
  identities without rewriting source records.
- **Prefix replay invariant:** Retained historical prefix replay from the Raspberry Pi must add **zero
  physical rows** and **zero canonical rows** to R1 (strict idempotent deduplication; no resurrection of
  premap-excluded identities).
- **Historical seal resolution:** Resolve each seal from `sensor_activation_old_watermarks` (Gate3c)
  or `sensor_assignment_closing_watermarks` (V8). The Pi's final sequence must match exactly. If both
  records exist they must agree; if neither exists, recovery fails closed.
- **Historical revision fidelity:** Historical configuration and calibration revisions are preserved,
  transferred, and audited strictly as read-only payload bytes and SHA-256 hashes (`payload_hex`, `sha256`);
  they are **not** parsed or validated through current authoring profiles.
- **Current/new capture pointers:** Validate the existing stored strict-or-admitted-legacy revision
  pair, reject mixed profiles, and reuse exact approved IDs, bytes and hashes without relaxing normal
  new authoring. Pair scopes, attested active maps, authorized old/new maps and receipt new maps cover
  the complete approved node scope set. Recheck maps, historical seals and known issued fences
  immediately before switching; pointer drift after attestation blocks.
- Historical migration checkpoints and assignment evidence stay in DLA. Old authentication signatures
  and machine keys are not imported.
- Logical series metadata is imported from companion-v2 records via profile-injected defaults.
- DLA historical rows and R1 canonical event/revision bytes remain immutable. Forward R1 operational
  generation-state transitions are bound to new recovery events; they do not rewrite DLA evidence.

### 6.3 Offline Owner CLI and trust establishment

Recovery is orchestrated through the offline Owner CLI `scripts/sensor-recovery.js`:

- **Safety default:** Dry-run by default. Apply requires explicit confirmation binding the recovery ID,
  DLA root hash, and input archive SHA-256.
- **Fresh trust authority:** Restored DLA data is historical evidence, not physical or historical
  identity authentication proof. Re-pairing requires explicit Owner confirmation that pins a fresh
  pairing key and candidate credential.
- **Secret protection:** Fresh machine credentials and secrets are generated directly into mode-`0600`
  files in protected auth paths. They are never accepted via command-line arguments, emitted to stdout,
  or written to public logs.
- **Node evidence:** Re-pairing requires matching retained node/scope lineage and explicit Owner
  authorization of fresh trust. DLA metadata alone does not authenticate a physical node.

### 6.4 Sequence of recovery phases

```text
1. Materialize ──► 2. Prepare ──► 3. Attest ──► 4. Stage ──► 5. Pi Apply ──► 6. Activate ──► 7. Import Logical ──► 8. Ready
```

1. **Materialize:** Populate R1 scratch database from validated DLA evidence.
2. **Prepare:** Generate fresh candidate machine credentials and bind node scopes.
3. **Attest:** The Raspberry Pi authenticates the fresh recovery context, confirms current hardware
   state, reads coherent counters as informational evidence, and reports local sequence boundaries.
4. **Stage:** Server stages fresh capture generations with fences strictly higher than the maximum
   of all archive fences and Pi-known-issued fences.
5. **Pi Apply:** Pi executes a single atomic SQLite transaction committing counter seals, new capture
   pointers, receipt bytes, and trust-epoch switch using its internal `TransitionStore` semantics.
6. **Activate:** Server verifies the signed Pi activation receipt, confirms higher fences, and records
   the active epoch.
7. **Import Logical:** Logical names and memberships are restored.
8. **Replay & Ready:** The Pi replays retained old-generation tails. Once all retained and closing
   ranges are verified, R1 marks the recovery epoch `ready`.

### 6.5 Old-tail replay and readiness gating

- **Post-activation admission only:** Telemetry from old generations is admitted **only after**
  activation has succeeded and strictly within the attested tail seal boundaries.
- **Replay delivery:** The Pi replays all retained outbox rows—including rows that were previously
  acknowledged by the old server. The replay worker transmits rows without rewriting delivery states,
  using standard batch envelopes and ACK verification.
- **Old-generation replayability:** Superseded old-fence batches accompanied by valid fresh pairing trust
  and fitting within positively attested tail seals must be replayable post-activation. They are not
  blanket-rejected as superseded fences; only unauthenticated requests, mismatched trust, or sequences
  violating attested seals are rejected.
- **Readiness dependency:** Prior to `ready`, normal application reads and sensor ingest return
  HTTP `503`. The isolated recovery replay service runs under a dedicated, activated allowance phase,
  resolving the dependency between readiness and tail replay.

### 6.6 Missing-tail decision (D1: Fail closed)

If a gap exists between the highest archive sequence and the lowest Pi replayed sequence:

- **Strict fail-closed default:** R1 refuses to transition to `ready`. The recovery status remains
  not-ready and itemizes the missing sequence intervals.
- **No invented data:** The system never synthesizes fake ACK records, invents dummy gap markers, or
  performs sequence arithmetic that assumes gaps equal single rows.
- **Complete interval coverage:** Verification requires counting actual event row identities and
  verifying continuous, complete sequence interval coverage across both events and gap markers
  (never assuming a simple `seal - archive = event count` or simple last-lower first comparison).
- Any relaxation of this strict fail-closed default requires explicit, future Owner direction.
- **Current runtime vs future backup-point mode:** The deployed 3.11.0 R1 runtime enforces this strict
  fail-closed rule unconditionally. As established by the 2026-10-06 Owner Plan Amendment
  ([Section 9](#9-owner-plan-amendment-server-only-disaster-recovery-and-backup-point-readiness-2026-10-06)),
  a separate "backup-point historical/read readiness" mode is a future reviewed capability
  (workpackage `BW-C04`); the current runtime does not permit missing tails.

## 7. Independent verification and acceptance harness

Independent verification ensures that the recovery implementation is correct, reproducible, and
free of cross-language circularity.

> **Harness status:** The independent Python verifier and real Node/Python two-server loopback
> harness are implemented and pass focused acceptance. A separate test drives the real daemon
> acquisition/dry-down-heater loop with synthetic hardware during recovery apply and delayed replay.
> These establish software behavior, not physical-hardware qualification or authorization for rollout.
> Current evidence and remaining release work are recorded in the Blue Whale project tracker.

### 7.1 Python stdlib verifier

An independent verifier must be implemented in standard Python (`tools/gate6b/verify_dla.py`):

- **Data-only specification:** Shares `spec.json` for schema definitions but shares **zero** Node
  runtime or serialization code.
- **Parity verification:** Verifies logical parity across three points:
  $$\text{Source V10} \longrightarrow \text{Archive NDJSON} \longrightarrow \text{DLA / R1}$$
- **Digest auditing:** Verifies Class A projection roots and Class B content hashes. Explicitly flags
  Class C opaque hashes as unverified references with no claim of cryptographic authenticity.

### 7.2 Two-server loopback test harness

Comprehensive automated tests (`tests/gate6b/*.test.js` and `sensors/test_sensor_recovery_*.py`) must
prove resilience under adversarial conditions:

- **Two runtime instances:** Deploys old and new isolated loopback application runtimes.
- **Actual Python worker:** Executes the real Python outbox, sender, transition store, and recovery
  helper subprocesses (using synthetic hardware adapters and private copy evidence, without claiming
  physical heater hardware verification).
- **Required proof conditions:**
  1. Old credentials and superseded fences outside attested seals are rejected by R1.
  2. Bounded old-tail replay admits exact identity counts with zero whole-batch conflicts.
  3. Missing retained ranges reliably block `ready`.
  4. Local acquisition and heater control safety logic continue without blocking during outage,
     rehearsal, and replay.

## 8. Security contract and protocol freeze

Protocol parameters are governed by explicit review gates to ensure complete cross-language safety:

- **Protocol specification:** The technical security protocol, canonical wire encoding, common binding `B`,
  artifact definitions, and replay cursor semantics are specified in
  [`docs/features/blue-whale-bw07-recovery-protocol.md`](blue-whale-bw07-recovery-protocol.md).
- **Protocol freeze milestone:** Exact wire field names, HMAC signing bases, canonical binary
  structures, and numeric SQLite application IDs must be formally reviewed and frozen by security
  review before Gate 5 implementation begins. Approval remains conditional on actual implementation
  review.
- **Immediate binding invariants:** While wire formats await final freezing, all security invariants
  in this document (complete credential drop, strictly higher fences, fail-closed missing tails,
  SQLite-governed trust cutover, and mount isolation) are binding immediately on all writers.
- **Safe defaults:** Runtime flags and recovery roots default to off and unset. Loading a DLA database
  never automatically activates R1 or mutates live authority data.

## 9. Owner plan amendment: Server-only disaster recovery and backup-point readiness (2026-10-06)

On 2026-10-06, the Owner established a binding plan amendment governing disaster recovery scope and
completion criteria for Project Blue Whale (see execution tracker
[`docs/projects/project-blue-whale.md`](../projects/project-blue-whale.md) and coverage contract
[`docs/features/blue-whale-bw-c01-coverage-recovery-contract.md`](blue-whale-bw-c01-coverage-recovery-contract.md)). This amendment clarifies the
server-centric disaster recovery architecture and defines future exit criteria while preserving all
historical evidence, security guards, and runtime invariants.

### 9.1 Server as sole Source of Truth (Server SoT)

1. **Server-only completion boundary:** The server is the sole source of truth (Server SoT) for
   canonical sensor history and durable application data (care records, observations, notes, resident
   profiles, core branding, and uploaded media). Raw camera photos and image provenance stored on
   canonical `TIMELAPSE_DIR` roots (including external or dedicated mounts) remain part of the complete
   data inventory and are backed up separately through the raw-media pipeline. The Raspberry Pi local
   outbox is a delivery buffer, not a source of truth; Pi outbox preservation is an optional stronger
   RPO guarantee. No Raspberry Pi operating-system backup, hardware qualification, physical sensor
   node rollout, or hardware re-enrolment milestone/dependency is required for Blue Whale disaster
   recovery completion.
2. **Decoupled physical operations:** Physical Raspberry Pi reinstallation, hardware provisioning, and
   sensor trust re-enrolment are separate, optional, owner-gated operational procedures. They do not block
   or condition disaster recovery verification or Blue Whale project closure.
3. **Backup completion guarantee:** Disaster recovery backup completion means that all intended durable
   server and application data, canonical sensor history, and managed media are fully recoverable **as of
   the backup snapshot timestamp**, without requiring the original physical Raspberry Pi or any retained
   Pi-side cache. Achieving complete backup status guarantees historical data restorability; it does not
   claim live hardware or physical production sensors are already reconnected and active.
4. **Post-snapshot telemetry disclosures:** If the Raspberry Pi survives a disaster and its local outbox
   retains telemetry recorded after the backup snapshot, including readings previously acknowledged
   by the lost server, that post-snapshot tail may
   optionally be replayed to recover additional readings (an optional stronger guarantee). However, any
   telemetry gap or data loss occurring after the backup snapshot timestamp must be explicitly disclosed.
   The system must never invent missing data, synthesize dummy gap markers, or emit synthetic ACKs, and
   must never present a false `READY` state.

### 9.2 Current R1 strict full-tail D1 runtime remains untouched

1. **Current runtime validity:** The current Recovery Runtime (R1) implementation and its strict full-tail
   fail-closed contract ([Section 6.6](#66-missing-tail-decision-d1-fail-closed)) remain active, valid, and
   unchanged in Gaia 3.11.0. R1 remains isolated and default-off, not an activated production authority.
   When R1 is used, any missing sequence between archive and replay strictly blocks its readiness.
2. **Future backup-point readiness mode:** A proposed "backup-point historical/read readiness" mode—which
   decouples historical read-only query readiness from live hardware ingest readiness—is a **future,
   reviewed implementation** (tracked under workpackage `BW-C04`). The current runtime must not be
   described as already permitting missing tails or partial tail recovery. It must emit no false `READY`,
   no dummy ACKs, and no synthesized gap markers.
3. **Preserved live recovery guards:** No existing strict live recovery guards, exclusion invariants, or
   cross-node fencing checks are relaxed or weakened by this amendment.

### 9.3 Open Milestone BW-07 production recovery handover

The bounded [C02-a BACKUP posture](blue-whale-bw-c02a-backup-profile.md) defines explicit checker
selection and generated qualification; it does not lift the operational holds below.

1. **Isolated R1 and DLA status:** Gaia 3.11.0 delivers the BW-07 foundation as an isolated, dormant
   capability with the private recovery mount root `./data/sensor-recovery` deployed mode `0700` and
   `SENSOR_AUTHORITY_ARCHIVE_ENABLED` unset (default-off). The host profile enforces this off state;
   enabling export is not a simple flag flip. Restored Dormant Logical Authority (DLA) databases and
   R1 environments are separate isolated recovery runtimes; neither operates on live authority data.
2. **No rename or direct V10 activation:** An operator or script cannot simply rename a DLA SQLite database
   file to `sensor-authority.db` or mount it directly as an active schema V10 database. DLA and V10 have
   mutually incompatible application IDs, user versions, and schema constraints.
3. **Planned reviewed tooling:** Production recovery handover—transitioning restored historical sensor
   data to an active, queryable state on a newly installed server—is planned reviewed work tracked in
   workpackages `BW-C02` (operational backup profile) and `BW-C04` (backup-point authority restore and
   readiness handover).

### 9.4 Unchanged security and credential boundaries

1. **Zero credential restoration:** Restoring a backup archive never imports live credentials, never
   restores machine signing keys, and never replays heater or environmental control commands.
2. **Protected manual reprovisioning:** Fresh machine authentication, node pairings, API keys, and
   secrets must be manually reprovisioned on a fresh installation. Machine credentials remain strictly
   excluded by the frozen archive contract.

### 9.5 Daily incremental cadence and sensor preservation costs (2026-10-06 follow-up)

On 2026-10-06, the Owner established follow-up decisions unifying backup scheduling and capture mode
across all data categories:

1. **One Daily 24-Hour Cadence Across All Categories:** A single daily, 24-hour backup start cadence
   covers all intended durable application categories, server-canonical sensor history and evidence,
   and managed raw camera media/provenance on `TIMELAPSE_DIR` roots (including external mounts). Split
   schedules (e.g. hourly application vs. daily media) and separate periodic-full schedules are
   explicitly rejected. Automated schedules remain **default-off** until separate implementation and
   activation authorization.
2. **Incremental Routine Capture for Every Category:** Scheduled routines must be incremental across
   every category, capturing new or changed data and reusing verified unchanged content. True resource
   optimization requires bounding and measuring source reads, hashing/encoding overhead, staging and
   validation writes, memory, and recurring processing. Deduplicating a newly rebuilt full ZIP at the
   destination does not satisfy this policy.
3. **Current SQLite Full-Copy and DLA Validation Costs:** Under the current 3.11.0 foundation, the
   SQLite Backup API copies the entire database before DLA logical projection, and DLA iterates and
   hashes the entire history. These represent **current baseline operational costs, not an incremental
   capability**. The proven safe path is retained until a future reviewed design demonstrates efficient
   incremental sensor capture, preservation, and recovery.
4. **Sensor Delta Selection Requirements:** Sensor deltas cannot be selected using observation timestamps
   alone. Capture logic must account for delayed commits, multiple producers and generations, configuration
   and calibration revisions, logical series metadata, exclusions, and gap evidence while preserving
   exact event identity and cryptographic payload hashes.
5. **All-Category Success and Coherent Recovery Point:** Complete-cycle success is published only after
   all intended categories have been captured, independently copied, and verified as **one coherent,
   complete recovery point**. Separate physical pipelines (e.g. portable archives vs. incremental raw
   media) are permitted but must share common cadence and closure. Partial progress is retained for
   retry and disclosed, but does not constitute complete success; the old verified point remains current
   and its age increases. `min(category_time)` does not prove common closure.
6. **Restoration Time (RTO) and Timing Semantics:** When explicitly asked whether 24 hours also applied to
   restoration, the Owner selected **“Backup timing only.”** RTO remains undecided and open; no 24-hour
   restoration deadline is established. A daily start cadence does not prove a hard $\le$24h recovery point
   age: exact recovery point age is $t_{\text{current}} - t_{\text{cutoff}}$ (where $t_{\text{cutoff}}$ is
   the proven coherent cutoff timestamp of the latest verified independent complete point). Phase durations
   (interval, capture, transfer, verification, retries, and missed runs) form a conditional planning
   envelope, not a mathematical equality. A hard maximum recovery-point age remains explicitly **UNDECIDED**,
   and no additional or more frequent schedule may be silently inferred. Provider, local-cloud, and hardware
   decisions are deferred; existing destination boundaries (browser download and local/NAS filesystem mount)
   remain in effect.
7. **Lineage, Destination Contents, and Separately Recoverable Keys:**
   - The protected backup destination holds complete content, required bases, chunks, and recovery-point
     manifests.
   - Decryption keys and secrets must be separately recoverable without relying on the original server,
      physical Raspberry Pi, or Pi cache, using separately Owner-held recovery material or protected escrow
     consistent with `BW-C07` and `BW-C13`.
   - Decryption keys must never be stored in plaintext alongside encrypted data or within the same trust
     domain. Key-wrapping headers or encrypted metadata envelopes on destination artifacts are permitted
     only when cryptographically useless without the separately held secret. No new escrow provider is
     selected by this policy.
   - Machine and authentication credentials (`.env`, session secrets, machine keys, node credentials,
     database connection strings, pairing tokens) remain strictly nonportable; separately held backup key
     recovery does **not** authorize or imply embedding machine credentials into backups.
   - Logical replacement and removal must be supported without deletion or garbage collection. A retained
     recovery point must never lose referenced content through shared base or chunk pruning.
   - Protected bases, chunks, and manifests in the destination must remain recoverable without the original
     server, physical Raspberry Pi, or Pi cache.
   - Every recovery point requires fail-closed graph verification across all required components, failing
      closed on any missing or detected corrupt component within the declared verification scope.
   - Newly written objects require independent readback verification. Reused verified chunk hashes require
     documented evidence and limitations; hash reuse does not detect arbitrary silent bitrot on destination
     storage without a readback scrub.
   - Triggered resynchronizations, checkpoints, or deeper integrity reads require justified triggers (e.g.
     detected corruption), measured source/staging I/O budgets, and prior review; no periodic cadence is
     suggested.
   - Metadata full-capture exceptions require explicit necessity (bounded mutable authority replacement),
     a named measured byte/I/O envelope, and reviewed acceptance. Routine no-change paths must prove safe
     unchanged identity/incarnation/change-detection, not blindly trust mtime/size alone or destination hashes;
     bounded metadata enumeration is permitted and measured separately, while full content re-reading and
     rebuilding are banned.
   - System quotas remain strictly binding: 5,000 entries, 50 MiB per entry/chunk/row, and 512 MiB aggregate
     uncompressed payload and uploaded/archive cap.
