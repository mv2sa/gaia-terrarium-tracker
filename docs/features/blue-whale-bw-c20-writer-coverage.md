# Blue Whale BW-C20: Static Source-Grounded Writer Coverage and Research Admission Design

The delivered research is described by the [durable admission design](blue-whale-bw-c20-durable-admission-design.md)
and [functional proof / Owner decision record](blue-whale-bw-c20-durable-admission-proof.md).

## Mirror Stone source-only update

The historical matrix below retains the original observations. For the
[Mirror Stone candidate](../projects/project-mirror-stone.md#w1--blue-whale-static-evidence--2026-12-18),
`saveConfig` uses a synced temporary file, atomic replacement and parent directory sync. A failure
after replacement is unconfirmed. Fresh occupied creation uses the existing publication journal
to recover the exact baseline pair, manifest and registration. Startup checks ownership of both
the registry lock and the nested baseline lock before resuming. Version 3 transfers the nested
lock to the journal before registration and retains it until journal removal is durable. Recovery
after unlink verifies the reservation and published files before committing a completion proof
under the lock. Once complete, recovery only removes lock artifacts; it cannot replay the seed
or require a later edit to match the original bytes. Uploads use a backup-excluded
private copy and an exclusive hard link, without claiming destination fsync or power-loss durability.
The [photo storage contract](uploads.md#photo-storage-requirement) requires link support. A link
failure with an absent destination is distinct from a visible or uninspectable destination.
All three remain functional-only evidence. The complete 32-file predecessor basis changes in five
places; the two new support modules `registry-occupied-creation.js` and `upload-file-identity.js` are
also pinned. The 21 writer classes, 334 contract inputs and all existing operational holds remain.

> **Contract & Research Design Specification:** Comprehensive source-grounded writer coverage matrix,
> primary-key and rowid projection inventory, transaction boundaries, trigger side-effects, non-fsync
> durability gaps, and research admission disposition for Project Blue Whale workpackage `BW-C20`.
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent daily backup decisions,
> the incremental contract gate ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md)),
> the server coverage and disaster recovery contract ([`docs/features/blue-whale-bw-c01-coverage-recovery-contract.md`](blue-whale-bw-c01-coverage-recovery-contract.md)),
> and the empirical source-side proof report ([`docs/features/blue-whale-bw-c20-source-proof.md`](blue-whale-bw-c20-source-proof.md)).
>
> **Status:** Static research coverage design only. Strictly **no production code modifications**, no
> new dependencies, no archive flag activation (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` remains default-off),
> and no production wire format or storage engine adoption. All production adapters remain strictly
> **HELD** and unimplemented. The original 19/20 package roadmap graph remains unchanged. No claims of
> literal $O(1)$ scaling, source authenticity, engine adoption, or scrub completion are made.

---

## 1. Scope, Operational Boundaries, and Research Baseline

Workpackage `BW-C20` formulates an evidence-backed incremental change admission model for Gaia Terrarium
Tracker. To eliminate redundant daily source I/O without risking silent data corruption or capturing
inconsistent database state, the capture system must map every legitimate writer across all authoritative
datastores.

This document establishes a complete, static, source-grounded writer inventory across:

1. **All 47 SQLite Authority Tables:** Grounded in schema specification V10 (`lib/sensor-authority-dla/spec.json`),
   mapping 41 included tables, 6 dropped tables, exact primary keys, explicit `rowid` preservation
   semantics, runtime authority writers (`lib/services/sensor-authority.js`), sensor assignment domain
   methods (`lib/sensor-assignment-domain.js`), purpose and name domain engines, and retired migration tables.
2. **All Non-Authority Filesystem Data Roots (`N`, `T`, `R`):** Grounded in the `BW-C01` inventory, covering
   registry manifests, baseline JSON/text generation and markers, configuration, care histories, observation
   append logs, retired reports, sensor cache, reference media, uploads, branding, safe unclassified data,
   keeper continuity events and reservations, resident profile authority records, and external raw timelapse frames.
3. **Verified Durability Commit Boundaries and Gaps:** Documenting exact commit boundaries, fsync guarantees,
   and verified non-fsync implementation gaps in existing services rather than assuming blanket durability.
4. **Research Admission Disposition:** Specifying the proposed transaction-coupled witness architecture alongside
   explicit fail-closed rules for uninstrumented, migration, external, unsafe, or unknown writers.

### 1.1 Source-Verified Authority Schema Invariants

Static inspection of `lib/sensor-authority-dla/spec.json` and in-memory schema derivation (`ensureCurrentSchema`
plus migration chain `migrateV7ToV8`, `migrateV8ToV9`, `migrateV9ToV10`) verifies the following invariants:

- **Total Tables (47):** Exactly 47 tables exist in the V10 sensor authority schema.
- **Included Tables (41):** 41 tables are projected as typed NDJSON stream chunks in Dormant Logical Authority (DLA) archives.
- **Dropped Tables (6):** Exactly 6 tables are dropped from DLA exports due to containing machine-specific
  node credentials, cryptographic challenges, or local writer coordination state:
  1. `sensor_assignment_credential_finalizations`
  2. `sensor_credential_nonces`
  3. `sensor_credential_proofs`
  4. `sensor_credential_terrariums`
  5. `sensor_node_credentials`
  6. `sensor_writer_coordinator`
  **Witness Epoch Inclusion:** Dropped tables remain in transaction coverage with payload-free table-touch
  markers; they are **NOT** excluded from the witness epoch. Any transaction modifying these tables advances
  witness state without exporting sensitive credential bytes or nonces.
- **Explicit Rowid Preservation (2 Tables Only):** In DLA specification V10, only two tables preserve physical
  SQLite `rowid` (`source_rowid_column !== null`):
  - `sensor_events`: projects `rowid` as `event_rowid`.
  - `sensor_migration_checkpoints`: projects `rowid` as `checkpoint_rowid`.
  All other 45 tables set `source_rowid_column: null` and are keyed strictly by their primary keys.
- **SQL Trigger Automation (98 Triggers):** Exactly 98 SQL triggers exist in the V10 SQLite schema across the
  47 tables. These enforce automated phase advances (`sensor_assignment_artifact_advance`,
  `sensor_assignment_publication_advance`, `sensor_assignment_receipt_advance`, `sensor_assignment_node_map_commit`),
  state event recording and terminal scope reservation cleanup (`sensor_assignment_operation_event`,
  `sensor_assignment_operation_requested_event`), credential pinning protections (`sensor_assignment_credential_guard`,
  `sensor_assignment_credential_delete_guard`), migration append-only guards, and logical series immutability.
- **Dropped Columns (8 Included Tables):** Eight included tables drop sensitive credentials, private keys, or
  raw signature blobs from portable export (`artifact`, `signature`, `signing_credential_id` in authorizations;
  `receipt`, `signature`, `signing_credential_id` in activation transitions; `authorization_blob`,
  `authorization_signature`, `grant_blob`, `grant_signature`, `signing_credential_id` in assignment artifacts;
  `map_blob` in node maps; `desired_blob`, `operation_set_blob`, `pinned_credential_id` in operations;
  `publication_blob`, `signature`, `signing_credential_id` in publications; `receipt_blob`,
  `accepted_transport_signer`, `signature` in receipts; `request_blob` in assignment requests). Dropped blobs
  are accompanied by immutable SHA-256 digest projections (`artifact_sha256`, `map_hash`, `desired_hash`, etc.).
  Never is any dropped payload, signing key, or ephemeral state needed in portable evidence.
- **Retired Migration Subsystem (7 Tables):** Seven tables (`sensor_migration_*`) have **no active V10 writer**.
  The historical migration train was fully retired at commit `be19fc69`. Historical code references
  (`lib/services/sensor-migration-import.js` methods `retirePremap`, `prepareImport`, `importResume`, `completeImport`
  and `lib/sensor-migration-gate3c.js` `record`) exist only as historical git records and are not reintroduced.
  Any modification to older-schema migration tables invalidates the witness epoch. Neither the DLA chunk reader
  nor R1 recovery staging/materialize/replay represents a live V10 writer.

---

## 2. Sensor Authority V10 Complete 47-Table Writer Coverage Matrix

The following table provides the exhaustive 47-row mapping of every table in the SQLite sensor authority schema.
It documents DLA inclusion/drop status, primary key columns, explicit `rowid` projection, legitimate runtime writers
and symbols, SQL trigger side-effects, commit and rollback boundaries, and research admission disposition.

| Table Name | Action | Primary Key (PK) | Projected Rowid | Legitimate Writer Symbols & File References | SQL Trigger Side Effects | Commit Boundary, Rollback & Restart | Research Design Disposition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `sensor_activation_authorizations` | include | `activation_id` | null | `stagedProvisioning()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` (`database.transaction().immediate()`). Rolled back on write error or signing fault. Restart re-evaluates staged assignments. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_activation_new_generations` | include | `activation_id`, `terrarium_id`, `label` | null | `executeTransitionEpochInTransaction()` in `lib/sensor-authority-transition.js` | 0 triggers (none in schema). | Synchronous immediate transaction. Atomic batch commit with epoch transition. Rollback restores previous generation pointers. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_activation_old_watermarks` | include | `activation_id`, `producer_id`, `generation_id` | null | `executeTransitionEpochInTransaction()` in `lib/sensor-authority-transition.js` | 0 triggers (none in schema). | Synchronous immediate transaction. Committed as immutable historical watermark cut. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_activation_transitions` | include | `activation_id` | null | `executeTransitionEpochInTransaction()` in `lib/sensor-authority-transition.js` | 0 triggers (none in schema). | Synchronous immediate transaction. Atomic with generation retirement and activation. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_artifacts` | include | `operation_id` | null | `acknowledgeTransition()` in `lib/sensor-assignment-domain.js` | 6 triggers: `sensor_assignment_artifact_advance` advances operations to phase='acknowledged' (acknowledged_at_ms, state_changed_at_ms); `artifact_validate` checks phase='published' and matching pinned credential; immutable/no_replace/integer guards. | Synchronous `transact()`. Conflicting acknowledgment aborts transaction; identical acknowledgment is replay-idempotent. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_closing_watermarks` | include | `producer_id`, `generation_id` | null | `commitAcceptedReceipt()` in `lib/sensor-assignment-domain.js` | 5 triggers: `sensor_assignment_watermark_lineage_guard` validates matching entry and sequence <= server_max_sequence; immutable/no_replace/integer guards. | Synchronous `transact()`. Watermark validated against server maximum sequence before commit. Rollback leaves generation active. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_credential_finalizations` | drop | `credential_id` | null | `finalizeCredential()` in `lib/services/sensor-authority.js` | 4 triggers: `sensor_assignment_credential_finalization_guard` blocks unless credential state='revoked' and unpinned; immutable/no_replace. | Distinct DB transaction after filesystem secret deletion (not atomic with filesystem). | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |
| `sensor_assignment_entries` | include | `operation_id`, `ordinal` | null | `insertEntry()` via `request()`, `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js` | 4 triggers: `sensor_assignment_entries_no_replace`, `entry_integer_guard`, immutable/delete guards. | Synchronous `transact()`. Staged atomically with assignment operation request. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_node_maps` | include | `node_id` | null | `commitAcceptedReceipt()` in `lib/sensor-assignment-domain.js` | 4 triggers: `sensor_assignment_node_map_commit` advances operations to phase='committed' (committed_at_ms, state_changed_at_ms); `node_map_commit_guard` enforces phase='switched' and matching hash/blob; durable/no_replace. | Synchronous `transact()`. Updated on successful receipt commit; rolled back on watermark or generation conflict. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_operations` | include | `operation_id` | null | `request()`, `assign()`, `reassign()`, `moveDestination()`, `cancel()`, `block()`, `clearBlock()`, `commitAcceptedReceipt()` in `lib/sensor-assignment-domain.js` | 12 triggers: `sensor_assignment_operation_event` inserts state event on phase/block change and deletes scope reservations on terminal 'committed'/'cancelled'; `operation_requested_event` inserts ordinal 1 'requested'; phase_guard, phase_prerequisites, terminal_guard enforce strict state machine; durable/no_replace. | Synchronous `transact()`. State machine transitions ('requested' -> 'published' -> 'acknowledged' -> 'switched' -> 'committed' / 'cancelled'). | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_publications` | include | `operation_id` | null | `fetchTransition()` in `lib/sensor-assignment-domain.js` | 5 triggers: `sensor_assignment_publication_advance` advances operations to phase='published', pins credential; `publication_validate` checks phase='requested' and active signer; immutable/no_replace. | Synchronous `transact()`. Inserted only when publication is authorized and signer active; rolled back on signer fault. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_receipts` | include | `operation_id` | null | `acceptReceipt()` in `lib/sensor-assignment-domain.js` | 5 triggers: `sensor_assignment_receipt_advance` advances operations to phase='switched', sets switched_at_ms; `receipt_validate` checks phase='acknowledged' and active/overlap transport signer; immutable/no_replace. | Synchronous `transact()`. Validates receipt signature and canonical hash; conflict aborts transaction. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_request_probes` | include | `operation_id`, `channel` | null | `insertRequest()` via `request()`, `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js` | 4 triggers: `request_probe_integer_guard`, `probes_no_replace`, immutable/delete guards. | Synchronous `transact()`. Staged atomically with assignment request. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_request_resets` | include | `operation_id`, `terrarium`, `label` | null | `insertRequest()` via `request()`, `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js` | 3 triggers: `resets_no_replace`, immutable/delete guards. | Synchronous `transact()`. Staged atomically with assignment request. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_requests` | include | `operation_id` | null | `insertRequest()` via `request()`, `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js` | 3 triggers: `requests_no_replace`, immutable/delete guards. | Synchronous `transact()`. Conflicting operation ID aborts with 409; identical request replays safely. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_scope_reservations` | include | `terrarium`, `label` | null | `request()`, `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js`; deleted by `sensor_assignment_operation_event` trigger | 3 triggers: `sensor_assignment_reservation_guard` prevents deletion until operation phase in ('committed','cancelled'); reservation_no_replace; reservation_no_update. | Synchronous `transact()`. Cleaned up via trigger upon terminal commit or cancellation. Conflict on reserved scope aborts request. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_assignment_state_events` | include | `operation_id`, `ordinal` | null | Populated automatically by triggers (`operation_requested_event` on insert, `operation_event` on update) | 4 triggers: `state_event_integer_guard`, `state_events_no_replace`, immutable/delete guards. | Synchronous transaction boundary. Generated automatically by operation state triggers. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_calibration_revisions` | include | `revision_id` | null | `strictRevision()` in `lib/sensor-assignment-domain.js`; `saveRevision()`, `saveAndIssueAssignmentRevisions()`, `stageGeneration()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` / `transact()`. Immutable revision: identical payload replays safely; payload/hash conflict aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_config_revisions` | include | `revision_id` | null | `strictRevision()` in `lib/sensor-assignment-domain.js`; `saveRevision()`, `saveAndIssueAssignmentRevisions()`, `stageGeneration()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` / `transact()`. Immutable revision: identical payload replays safely; conflict aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_credential_nonces` | drop | `credential_id`, `nonce` | null | `claimNonce()`, `claimAuthenticatedNonce()` via `insertNonceClaim()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Deletes expired nonces (`expires_at_ms < timestamp`) then inserts new nonce. PK/unique conflict aborts replay. | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |
| `sensor_credential_proofs` | drop | `proof_id` | null | `proof()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Inserted on `mode === 'prepare'`; updated (`consumed_at_ms`) on `mode === 'prove'`. Aborts on challenge mismatch. | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |
| `sensor_credential_terrariums` | drop | `credential_id`, `terrarium_id` | null | `registerCredentialMetadata()`, `enrollNode()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Inserted during node credential registration. Rolled back on credential creation failure. | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |
| `sensor_events` | include | `producer_id`, `generation_id`, `sequence` | `event_rowid` | `ingest()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Admitted under in-process lease (`admitIngest`). `INSERT OR IGNORE` ensures idempotence; conflict with existing payload hash aborts. Preserves physical `event_rowid`. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_gap_markers` | include | `producer_id`, `generation_id`, `sequence` | null | `ingest()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Atomic with `sensor_events` batch. Overlap with telemetry sequence aborts with `SENSOR_BATCH_GAP_CONFLICT`. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_generation_revisions` | include | `producer_id`, `generation_id` | null | `insertGeneration()` in `lib/sensor-assignment-domain.js`; `stageGeneration()`, `issueAssignmentRevisions()`, `saveAndIssueAssignmentRevisions()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` / `transact()`. Immutable binding of generation to config/calibration revisions. Conflict aborts transaction. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_generations` | include | `producer_id`, `generation_id` | null | `insertGeneration()`, `cancel()`, `commitAcceptedReceipt()` in `lib/sensor-assignment-domain.js`; `executeTransitionEpochInTransaction()` in `lib/sensor-authority-transition.js`; `registerProducer()`, `stageGeneration()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` / `transact()`. Monotonic fence check. State transitions ('staged' -> 'active' -> 'retired'). Rolled back on fence or state conflict. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_logical_import_applications` | include | `document_sha256` | null | `recordImportApplication()` in `lib/sensor-logical-series-import-recovery.js`; `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-v2-domain.js` | 2 triggers: `sensor_logical_import_applications_no_delete` and `no_update` enforce immutability. | Synchronous immediate transaction. Atomic record of companion metadata import application. Rollback leaves schema untouched. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_logical_intents` | include | `operation_id` | null | `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js` | 2 triggers: `sensor_logical_intents_no_delete` and `no_update` enforce immutability. | Synchronous `transact()`. Staged atomically with assignment operation and membership. Conflict on operation ID aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_logical_memberships` | include | `series_id`, `producer_id` | null | `assign()`, `reassign()`, `moveDestination()`, `cancel()` in `lib/sensor-assignment-domain.js`; `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-domain.js` | 2 triggers: `memberships_no_delete` blocks deletion if reason='v9_seed' or committed; `no_update` enforces immutability. | Synchronous `transact()`. Atomic insertion/deletion with assignment lifecycle. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_logical_name_events` | include | `event_id` | null | `renameLogicalSeries()`, `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-domain.js` | 2 triggers: `sensor_logical_name_events_no_delete` and `no_update` enforce immutability. | Synchronous `transact()`. Inserted alongside in-place `UPDATE` on `sensor_logical_series` and rename request ledger. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_logical_name_reservations` | include | `terrarium_id`, `name` | null | `assign()`, `reassign()`, `cancel()` in `lib/sensor-assignment-domain.js`; `renameLogicalSeries()`, `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-domain.js` | 2 triggers: `name_reservations_no_delete` blocks deletion if series status<>'staged'; `no_update` enforces immutability. | Synchronous `transact()`. Name reservation conflict aborts transaction with 409. Cleaned up on cancellation. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_logical_purpose_events` | include | `event_id` | null | `updatePurpose()` in `lib/sensor-logical-purpose-domain.js` | 3 triggers: `sensor_logical_purpose_events_insert_guard` validates matching purpose request (result='updated'), prior/new version increment; `no_delete` and `no_update` enforce immutability. | Synchronous `transact()`. Inserted alongside in-place `UPDATE` on `sensor_logical_series` and purpose request ledger. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_logical_purpose_requests` | include | `operation_id` | null | `updatePurpose()` in `lib/sensor-logical-purpose-domain.js` | 3 triggers: `sensor_logical_purpose_requests_insert_guard` validates non-staged series, base version, and result semantics ('no_change' vs 'updated'); `no_delete` and `no_update` enforce immutability. | Synchronous `transact()`. Replayed safely on matching request SHA-256; conflict aborts with 409. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_logical_rename_requests` | include | `operation_id` | null | `renameLogicalSeries()`, `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-domain.js` | 2 triggers: `sensor_logical_rename_requests_no_delete` and `no_update` enforce immutability. | Synchronous `transact()`. Replayed safely on matching request SHA-256; conflict aborts with 409. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_logical_series` | include | `series_id` | null | `assign()`, `reassign()`, `cancel()`, `commitAcceptedReceipt()` in `lib/sensor-assignment-domain.js`; `updatePurpose()` in `lib/sensor-logical-purpose-domain.js`; `renameLogicalSeries()`, `applyLogicalSeriesMetadata()` in `lib/sensor-logical-series-domain.js` | 2 triggers: `sensor_logical_series_immutable_fields` enforces scope, purpose and version increment with matching purpose event; `no_delete` blocks delete if status <> 'staged'. | Synchronous `transact()`. In-place `UPDATE` on name/purpose versions. Staged series deleted on cancel. Rollback restores previous state. | Proposed transaction-coupled witness (exercised in BW-C20 proof). Production adapter HELD. |
| `sensor_migration_allocations` | include | `operation_id`, `terrarium_id`, `label` | null | NO active V10 writer. Migration train retired at be19fc69. Historic: `prepareImport()` in `lib/services/sensor-migration-import.js`. | 2 triggers: `migration_allocations_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Any modification invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_checkpoint_watermarks` | include | `operation_id`, `phase`, `producer_id`, `generation_id` | null | NO active V10 writer. Migration train retired at be19fc69. Historic writer phases: retirePremap in `lib/services/sensor-migration-import.js`, transitionEpoch in `lib/sensor-authority-transition.js`, gate3c record() in `lib/sensor-migration-gate3c.js`. | 2 triggers: `migration_checkpoint_watermarks_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Read by `assertHistoryReadReady()` in `sensor-authority.js`. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_checkpoints` | include | `operation_id`, `phase` | `checkpoint_rowid` | NO active V10 writer. Migration train retired at be19fc69. Historic: retirePremap, prepareImport, importResume, completeImport in `lib/services/sensor-migration-import.js`; record() in `lib/sensor-migration-gate3c.js`. | 2 triggers: `migration_checkpoints_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Preserves physical `checkpoint_rowid`. Read by `assertHistoryReadReady()`. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_chunk_checkpoints` | include | `operation_id`, `chunk_ordinal` | null | NO active V10 writer. Migration train retired at be19fc69. Historic: `importResume()` in `lib/services/sensor-migration-import.js`. | 2 triggers: `migration_chunk_checkpoints_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Read by DLA chunk validation. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_lineage` | include | `legacy_id` | null | NO active V10 writer. Migration train retired at be19fc69. Historic: prepareImport, importResume in `lib/services/sensor-migration-import.js`. | 2 triggers: `migration_lineage_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Read by DLA validation. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_mapped_baseline` | include | `operation_id`, `legacy_id` | null | NO active V10 writer. Migration train retired at be19fc69. Historic: `prepareImport()` in `lib/services/sensor-migration-import.js`. | 2 triggers: `migration_mapped_baseline_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Read by DLA validation. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_migration_premap_exclusions` | include | `producer_id`, `generation_id`, `sequence` | null | NO active V10 writer. Migration train retired at be19fc69. Historic: `retirePremap()` in `lib/services/sensor-migration-import.js`. | 2 triggers: `migration_premap_exclusions_append_only_delete` and `append_only_update` abort with 'sensor migration tables are append-only'. | Historical static table. Read by recovery runtime. Any write invalidates witness epoch. | Explicit fail-closed / uninstrumented historical migration table. Production adapter HELD. |
| `sensor_node_credentials` | drop | `credential_id` | null | `registerCredentialMetadata()`, `enrollNode()`, `activatePendingCredential()`, `revokeCredential()`, `finalizeCredential()`, `abortPendingCredential()` in `lib/services/sensor-authority.js` | 2 triggers: `sensor_assignment_credential_delete_guard` and `sensor_assignment_credential_guard` block delete or state update if credential is pinned by operation in ('published','acknowledged','switched'). | Synchronous `tx()`. State transitions ('pending' -> 'active' -> 'overlap' -> 'revoked'). Aborted pending credentials deleted. | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |
| `sensor_producers` | include | `producer_id` | null | `stagePointer()` via `assign()`, `reassign()`, `moveDestination()` in `lib/sensor-assignment-domain.js`; `registerProducer()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()` / `transact()`. Producer scope binding is immutable; conflicting scope aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_provisioning_acknowledgments` | include | `producer_id`, `generation_id` | null | `recordProvisioningAcknowledgment()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Verifies active assignment and revisions before recording acknowledgment. Identical replays safely; conflict aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_staged_acknowledgments` | include | `producer_id`, `generation_id` | null | `recordStagedProvisioningAcknowledgment()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Verifies staged assignment before recording. Conflict aborts. | Proposed transaction-coupled witness. Production adapter HELD. |
| `sensor_writer_coordinator` | drop | `singleton` | null | `beginMaintenance()`, `holdMaintenance()`, `heartbeat()`, `releaseMaintenance()`, `recoverStale()` in `lib/services/sensor-authority.js` | 0 triggers (none in schema). | Synchronous `tx()`. Single-row lock (`singleton=1`). `recoverStale()` performs CAS-to-blocked (sets `phase='blocked'`, `recovery_metadata=...`), does NOT unlock. | Dropped from portable DLA export. Retained in transaction coverage with payload-free table-touch marker; included in witness epoch. Production adapter HELD. |

---

## 3. Non-Authority Application Roots (`N`, `T`, `R`) Reviewed Writer Classes and Bounded Source Coverage

Gaia Terrarium Tracker persists durable records across filesystem roots defined in `BW-C01`.
The following matrix covers the 21 reviewed N/R writer classes plus separate raw-media modality `T`,
establishing bounded source-grounded coverage rather than an exhaustive dynamic all-source proof.
Observation AST scanning provides positive pattern detection over approved production roots with
explicit scope limits (`tests/observation-writer-inventory.test.js:11–16, 280–285`) rather than a
whole-program data-flow proof; generic assertions of all runtime writers are rejected. The matrix
identifies legitimate writer symbols, durability primitives, verified non-fsync gaps, commit boundaries,
and research admission dispositions.

| Path Pattern / Datastore | Category & Root | Legitimate Writer Symbols & File References | Durability Mechanism & Existing Primitives | Verified Non-Fsync Durability Gaps | Commit Boundary, Rollback & Limits | Research Design Disposition |
| --- | --- | --- | --- | --- | --- | --- |
| `N/terrariums.json` | `core` (`N`) | `saveRegistry()` calling `publication.publishSync()` in `lib/services/registry.js:146` | Recoverable multi-file publication journal via `createRegistryPublication()` in `lib/registry-publication.js` on valid snapshot publication path; fallback path uses direct `writeFileAtomic()`. | Conditional publication durability: fully journaled and synced only when valid snapshot via `publication.publishSync()` (`lib/services/registry.js:146–156`); non-snapshot fallback path writes via `writeFileAtomic()` without publication journal. | On publication path, writes `.publication-journal`, fsyncs directory, applies to manifests and registry via `durableWrite`, syncs directory, unlinks journal, syncs directory. Recovers pending journal on startup. Recoverable protocol, not atomic multi-root transaction; direct fallback path lacks multi-file journal. | Proposed publication-journal witness (conditional on publication path). Production adapter HELD. |
| `N/<tid>/terrarium.json` | `core` (`N`) | `saveRegistry()` in `lib/services/registry.js` via `lib/registry-publication.js`; separate `writeTerrariumManifest()` in `lib/services/registry.js:226–230` | Recoverable multi-file publication journal with parent registry when published via `saveRegistry()`; separate `writeTerrariumManifest()` uses `writeFileAtomic()`. | Conditional publication path uses `writeFileAtomicDurable()` with directory sync; separate `writeTerrariumManifest()` path (`lib/services/registry.js:226–230`) writes directly via `writeFileAtomic()` without publication journal. | Coupled to `N/terrariums.json` publication cycle via recoverable multi-file protocol when published; separate manifest writer writes independently. | Proposed publication-journal witness (conditional on publication path). Production adapter HELD. |
| `N/<tid>/config.json` | `core` (`N`) | `saveConfig()` in `lib/services/config.js` | Direct file write via `fs.writeFileSync()`. | **Verified non-fsync gap:** `lib/services/config.js:49` writes directly via `fs.writeFileSync()` without temporary file, without `fsyncSync()`, and without parent directory sync. | In-process synchronous call. No lock held. Power loss during write can result in zero-length or truncated configuration. | No stat/mtime alone; requires coupled durable publication witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/<tid>/enclosure_baseline.json` | `core` (`N`) | `persist()` via `createAtomicBaselinePersistence()` in `lib/occupancy-persistence.js`; offline `scripts/migrate-environment-events.js` | Mutex lock (`.mutation-lock`), generation marker write, then atomic replace via `createDurableAtomicWriter()`. Offline script lacks lock/fsync. | **Verified script gap:** `scripts/migrate-environment-events.js:48–50` writes `${file}.tmp` and renames without `.mutation-lock`, without regeneration marker, and without `fsyncSync()`. | Lock held across mutation in service. Authoritative JSON written before derived text. Offline script execution bypasses lock/fsync and must block research admission. | Proposed transaction-coupled / lock-coupled witness; offline script blocks admission (fail-closed). Production adapter HELD. |
| `N/<tid>/enclosure_baseline.txt` & `.regeneration-required` | `core` (`N`) | `persist()` in `lib/occupancy-persistence.js` | Atomic replace via `createDurableAtomicWriter()`. Regeneration marker written first; unlinked after successful text write. | None on write path. | Two distinct facets in one class: plain consistent `enclosure_baseline.txt` is INCLUDED derived backup data when consistent with JSON baseline (`lib/backup-selective-baseline-capture.js:21–28`); `.regeneration-required` marker is operational and excluded. | Derived operational artifact (plain consistent text included; regeneration marker excluded). Tracked via JSON authority. Production adapter HELD. |
| `N/<tid>/care/resident-weights.jsonl` | `core` (`N`) | `record()` in `lib/services/resident-weights.js` via `lib/resident-care-anchor.js` (appends measurement records and existing `recordId` corrections; `preference()` and `target()` replace preferences, not JSONL history) | Anchored `O_APPEND` / `writeAll` + `fsyncSync` on descriptor then parent directory fsync (`lib/resident-care-anchor.js:240–326`), NOT temp+rename. | **Verified rollback limit:** Catch block in `lib/resident-care-anchor.js:297–317` unlinks only newly-created zero-byte files; partial bytes remain on disk, with no truncation or automatic rollback. | Appends via anchored descriptor with fsync and directory sync. Untouched lines preserved verbatim. Measurement corrections use existing record workflow token (`weight_record`) with `recordId` matching prior entry. Partial writes leave unrolled-back bytes requiring verification. | Proposed append-offset / line witness with partial-write recovery guard. Production adapter HELD. |
| `N/<tid>/care/resident-weight-preferences.json` | `core` (`N`) | `preference()`, `target()` in `lib/services/resident-weights.js` | Atomic replace via `writePreferenceAnchored` calling `createDurableAtomicWriter({ fs })` in `lib/occupancy-persistence.js`. | None. Fully fsynced atomic replace. | Synchronous replace under mutex lock. Preferences use atomic replace while histories use anchored append. | Proposed file hash / stat witness. Production adapter HELD. |
| `N/<tid>/care/resident-lengths.jsonl` | `core` (`N`) | `record()` in `lib/services/resident-lengths.js` via `lib/resident-care-anchor.js` (appends measurement records and existing `recordId` corrections; no `target()` API) | Anchored `O_APPEND` / `writeAll` + `fsyncSync` on descriptor then parent directory fsync (`lib/resident-care-anchor.js:240–326`), NOT temp+rename. | **Verified rollback limit:** Catch block in `lib/resident-care-anchor.js:297–317` unlinks only newly-created zero-byte files; partial bytes remain on disk, with no truncation or automatic rollback. | Appends via anchored descriptor with fsync and directory sync. Untouched lines preserved verbatim. Measurement corrections use existing record workflow token (`length_record`) with `recordId` matching prior entry; no `target()` workflow API. Partial writes leave unrolled-back bytes requiring verification. | Proposed append-offset / line witness with partial-write recovery guard. Production adapter HELD. |
| `N/<tid>/care/resident-length-preferences.json` | `core` (`N`) | `preference()` in `lib/services/resident-lengths.js` (no `target()` API exists in resident lengths; public service exports `record`, `preference`, `history`, `exportHistory`) | Atomic replace via `writePreferenceAnchored` calling `createDurableAtomicWriter({ fs })` in `lib/occupancy-persistence.js`. | None. Fully fsynced atomic replace. | Synchronous replace under mutex lock. Atomic replace of length preference object; lengths service has no `target()` method. | Proposed file hash / stat witness. Production adapter HELD. |
| `N/<tid>/observations/YYYY-MM-DD-observations.jsonl` | `observations` (`N`) | `appendObservationEntry()`, `conditionalAppendObservationEntry()`, `durableReplace()` in `lib/observation-log-store.js` (admitted fixture cohort is `observation_append`, not arbitrary replacement, feedback, or restore) | Shared cross-process mutex (`lib/observation-lock.js`). `O_APPEND` + `fsyncSync()` + `fsyncDirectory()` on appends; unique 0600 temp + `fsyncSync()` + atomic rename + directory sync on replacements. | None. Strictly fsynced and directory-synced on both append and replace paths. Python observation writer is retired and absent. | Lock held across operation. Appends repair missing trailing newline first. Replacements preserve untouched, blank, malformed, and non-UTF-8 lines verbatim. Admitted fixture cohort is `observation_append`; arbitrary `durableReplace`, feedback transactions, or restore apply are not admitted under `observation_append`. | Proposed append-offset / file witness with candidate projection guard. Production adapter HELD. |
| `N/<tid>/observations/*-report.json` | `reports` (`N`) | Historical automated report generators in `lib/services/registry.js` (retired under EX-01). | Static JSON reports saved historically. | None (static historical files). | Automated generation retired under EX-01. Existing files downloaded as historical reference. No active runtime writer; retired in selected review. | Static historical file witness (retired-in-selected-review). Production adapter HELD. |
| `N/<tid>/diagnostics/YYYY-MM-DDTHH-mm-ss-sssZ.json` | `reports` (`N`) | Historical seasonal diagnostic generator (retired under EX-01). | Static diagnostic snapshots saved historically. | None (static historical files). | Automated generation retired under EX-01. Downloadable historical aid; no runtime regeneration or current welfare certification; retired in selected review. | Static historical file witness (retired-in-selected-review). Production adapter HELD. |
| `N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl` | `sensor_cache` (`N`) | `writeSensorLogAtomicHelper()` in `lib/services/registry.js`; scheduled by `lib/schedulers.js:63–65` | Temporary file write then `fs.renameSync()`. Scheduled ONLY when `sensorHistorySource === 'pi'`. | **Verified non-fsync gap:** `lib/services/registry.js:11–15` writes to `${logFile}.tmp` via `fs.writeFileSync()` and calls `fs.renameSync()`, but omits `fsyncSync()` on file and omits directory sync. | Non-canonical telemetry cache. Scheduled sync registered only when sensorHistorySource is 'pi' (or defaulted to 'pi'). Crash before disk flush can lose recent cache lines. | Proposed cache file witness or fail-closed resync. Production adapter HELD. |
| `N/<tid>/residents/<residentId>/<slot>.jpg` | `core` (`N`) | Reference photo handler in `routes/residents.js` | Multipart staging, existing photo backup (`.prev.bak`), atomic rename (`fs.renameSync()`). | **Verified non-fsync gap:** `routes/residents.js:143–156` renames target and backups via `fs.renameSync()` without `fsyncSync()` or parent directory sync. | Backup file `.prev.bak` kept in safe directory. Reverted on caught upload error. Lacks OS-level fsync durability on power loss. | No stat/mtime/hash alone disposition or routine full-history rescan; requires coupled durable publication/version witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/<tid>/photos/**` | `uploads` (`N`) | `moveUploadWithoutOverwrite()` in `lib/services/uploads.js` | Sequential candidate check, `fs.copyFileSync(COPYFILE_EXCL)`, then `fs.unlinkSync()`. | **Verified non-fsync gap:** `lib/services/uploads.js:94–95` copies file and unlinks source without `fsyncSync()` on destination or directory sync. | Allocates unique `-1`, `-2` suffix. Unlinks temporary file on collision. Ordering governed by `image_time`/observation fallback chain. | No stat/mtime/hash alone disposition or routine full-history rescan; requires coupled durable publication/version witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/<tid>/icon.png` | `core` (`N`) | Classification inclusion only (`lib/backup-v2-categories.js:154`); no discovered managed writer in code; unmanaged in selected review. | External / unmanaged image file write. | **No managed writer:** Classification inclusion is not an implemented upload feature; no discovered managed writer in code. External writes unmonitored. | Binary image asset replacement. Unmanaged in selected review. | External/unmanaged asset (unmanaged-in-selected-review). No stat/mtime alone; BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/<tid>/brand/`, `branding/` | `core` (`N`) | Classification inclusion only (`lib/backup-v2-categories.js:160`); no discovered managed writer in code; unmanaged in selected review. | External / unmanaged binary or SVG file writes. | **No managed writer:** Classification inclusion is not an implemented upload feature; no discovered managed writer in code. Excludes prohibited repository brand SVG. | Binary image and SVG assets. Unmanaged in selected review. | External/unmanaged asset (unmanaged-in-selected-review). No stat/mtime alone; BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/<tid>/<unclassified_path>` | `core` (`N`) | Arbitrary safe user files or unclassified nested data within registered terrarium root. | External or safe unclassified filesystem writes. | Unknown / uninstrumented external writer. Never claim safe-unclassified data is absent or proven external. | Bundled into backup with disclosure `core-unclassified-data` (`lib/backup-v2-categories.js:164`). No application-level locking. Unknown/refused in selected review. | Safe unclassified data (unknown-refused). No stat/mtime alone; requires coupled durable publication witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `N/keeper-continuity/events.json` | `continuity` (`N`) | `writeAuthority()` via `publishReservedEvent()`, `applyMerge()` in `lib/services/keeper-continuity.js` | Mutex file lock (`keeper-continuity/lock`), `writeDurable()` mode 0600 (temp + fsync + rename + dir sync). | None. Fully fsynced and directory-synced. | In `publishReservedEvent()`, writes `events.json` first before removing entry from `reservations.json`. Specialized export route only (`routes/backup.js:483`). | Proposed lock-coupled witness. Production adapter HELD. |
| `N/keeper-continuity/reservations.json` | operational continuity (`N`) | `writeReservations()` via `reserveEvent()`, `publishReservedEvent()`, `cancelReservation()` in `lib/services/keeper-continuity.js` | Mutex file lock (`keeper-continuity/lock`), `writeDurable()` mode 0600. | None. Fully fsynced and directory-synced. | Checkpointed after authority event write. Excluded from standard portable backup; `regenerateMarkers` and `privateReservations` are excluded from portable export irrespective of continuity flags. | Excluded from portable archive (protected). Witness tracks outbox state. Production adapter HELD. |
| `R/<tid>/<resident>.json` | `profile_authority` (`R`) | `writeToSubject()` in `lib/services/resident-profile-authority.js` (bounded put and delete via `withArchivedProfile()`, not active/lifetime creation) | Baseline mutation lock (`withBaselineMutationLock()`), unique temp in `/proc/self/fd/${subjectDescriptor}/`, `fsyncSync()`, rename, `fsyncSync(subjectDescriptor)`. | None. Strict descriptor-based fsync and subject directory fsync. | Lock held across mutation. Authority baseline validated before write. Bounded to archived profile put/delete; active lifetime profile creation is excluded. Specialized export route only (`routes/backup.js:427`). | Proposed profile-authority witness. No stat/mtime alone; requires coupled durable publication/version witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |
| `T/YYYY/MM/DD/*.jpg` | separate raw-media modality (`T`) | External camera daemon / scripts writing raw JPEG frames to host/network mount. | External camera pipeline writing raw JPEG files. | **External writer:** No enforced application-writer lock. File writes governed by external processes. | Capture ordering governed by filename timestamp and filesystem mtime (`docs/hardware/camera.md:25–38`). External same-size in-place modifications cannot be detected by stat alone. Raw T media remains held in a separate pipeline, not assumed empty. | Separate raw-media pipeline (`BW-C13`). No stat/mtime/size alone disposition or routine full-history rescan; requires coupled durable publication/version witness OR BLOCKED with authorized explicitly-metered resync only. Production adapter HELD. |

---

## 4. Verified Durability Implementations and Non-Fsync Gaps

The codebase demonstrates a clear division between highly durable subsystems engineered for crash-resilience
and legacy convenience methods that omit OS-level flush operations (`fsync`). Documenting this distinction
prevents the capture system from making unfounded durability or point-in-time closure assumptions.

### 4.1 Verified Non-Fsync Durability Gaps

Five specific non-fsync implementation gaps and offline writer boundaries exist in production and route code:

1. **Terrarium Configuration (`lib/services/config.js:49`):**

   ```javascript
   // lib/services/config.js:49
   fs.writeFileSync(tPaths.configFile, JSON.stringify(withConfigDefaults(config), null, 2), 'utf8');
   ```

   `saveConfig()` writes JSON configuration directly via `fs.writeFileSync()` without writing to a temporary
   file, without calling `fs.fsyncSync()`, and without calling directory sync. An unexpected host power loss or
   kernel panic during write can truncate `config.json` to 0 bytes.

2. **Sensor Cache History (`lib/services/registry.js:11–15`):**

   ```javascript
   // lib/services/registry.js:11-15
   function writeSensorLogAtomicHelper(fs, logFile, records) {
     const tmp = `${logFile}.tmp`;
     fs.writeFileSync(tmp, records.map(r => JSON.stringify(r)).join('\n') + '\n');
     fs.renameSync(tmp, logFile);
   }
   ```

   `writeSensorLogAtomicHelper()` creates a temporary file and atomically renames it over the target cache file.
   While `renameSync()` ensures atomic directory entry replacement for live readers, it omits `fsyncSync()` on
   the file descriptor and omits directory fsync. Unflushed dirty pages can be lost on crash. Furthermore,
   routine scheduled sensor cache synchronization (`SENSOR_HISTORY_CRON`) is registered by `startSchedulers()`
   in `lib/schedulers.js:63–65` ONLY when `(deps.sensorHistorySource || 'pi') === 'pi'`. When `sensorHistorySource`
   is configured to any other authority (e.g. `'server'`), routine cache sync is NOT scheduled.

3. **Resident Reference Photo Replacement (`routes/residents.js:143–156`):**

   ```javascript
   // routes/residents.js:143, 154
   fs.renameSync(targetPath, backupPath);
   // ...
   fs.renameSync(tmpPath, targetPath);
   ```

   Resident photo upload stages a file and renames it over the destination while backing up the previous image
   to `.prev.bak`. Caught errors trigger an in-process rollback that restores `.prev.bak`. However, neither
   rename is followed by `fsyncSync()` or directory fsync.

4. **Enclosure Photo Uploads (`lib/services/uploads.js:94–95`):**

   ```javascript
   // lib/services/uploads.js:94-95
   fs.copyFileSync(sourcePath, candidatePath, fs.constants.COPYFILE_EXCL);
   fs.unlinkSync(sourcePath);
   ```

   `moveUploadWithoutOverwrite()` copies staged multipart images to the final destination with `COPYFILE_EXCL`
   and unlinks the staging file. Neither the copied file nor the destination directory is fsynced.

5. **Offline Baseline Environment Events Migration (`scripts/migrate-environment-events.js:48–50`):**

   ```javascript
   // scripts/migrate-environment-events.js:48-50
   const tmp = `${file}.tmp`;
   fs.writeFileSync(tmp, `${afterText}\n`, 'utf8');
   fs.renameSync(tmp, file);
   ```

   `scripts/migrate-environment-events.js` mutates authoritative `enclosure_baseline.json` directly via
   `fs.writeFileSync()` to a temporary file and `fs.renameSync()`. It completely bypasses the baseline
   mutation lock (`${file}.mutation-lock`), does not write the `enclosure_baseline.txt.regeneration-required`
   generation marker, and omits both `fsyncSync()` and directory sync. Because it mutates authoritative
   baseline data outside the application concurrency and durability protocol, execution of this offline
   migration script MUST strictly block research admission and invalidate witness state (explicit fail-closed).

### 4.2 Durable Subsystem Implementations

In contrast to the non-fsync gaps above, several critical subsystems implement strict crash-durable persistence:

1. **Registry Publication Journal (`lib/registry-publication.js`, `lib/services/registry.js:146`):**
   - Implements a recoverable multi-file protocol via write-ahead journal (`terrariums.json.publication-journal`),
     invoked by `saveRegistry()` when a valid snapshot is supplied (`publication.publishSync()`, `lib/services/registry.js:146–156`).
     This is a recoverable multi-file protocol, **NOT** an atomic multi-root transaction.
   - When `saveRegistry()` is called without a valid snapshot, it falls back to direct `writeFileAtomic()` without
     publication journaling (`lib/services/registry.js:155`).
   - `writeTerrariumManifest(terrarium)` (`lib/services/registry.js:226–230`) writes `N/<tid>/terrarium.json`
     directly via `writeFileAtomic()` without invoking the multi-file publication journal.
   - Journal payload is serialized, written via `durableWrite()` (temp file, `fsyncSync()`, atomic rename),
     and the parent directory is synced via `directorySync()`.
   - Manifests and parent registry are applied durably using `writeFileAtomicDurable()` with directory sync.
   - Upon completion, the journal is unlinked and the directory is synced again.
   - Pending journals are automatically recovered on service startup (`recoverPendingPublication()`).
2. **Occupancy Baseline Persistence & Generation Markers (`lib/occupancy-persistence.js`):**
   - Implements `createAtomicBaselinePersistence()` and `createDurableAtomicWriter()`.
   - Uses cross-process mutation lock (`.mutation-lock`).
   - Writes a persistent generation marker (`enclosure_baseline.txt.regeneration-required`) using `writeDurably()`.
   - Writes authoritative JSON using `writeDurably()` (mode 0600 temp file, `fsyncSync()`, rename, directory sync).
   - Writes derived text; upon successful completion, unlinks the regeneration marker and syncs the directory.
   - If derived write fails, the authoritative JSON remains committed and the marker ensures safe regeneration.
3. **Observation Log Store (`lib/observation-log-store.js`):**
   - Implements `appendObservationEntry()`, `conditionalAppendObservationEntry()`, and `durableReplace()`.
   - Admitted fixture cohort is strictly `observation_append`, not arbitrary replacement, feedback transactions
     (`lib/feedback-transaction-store.js`), or restore apply operations (`lib/restore-apply.js`).
   - Uses cross-process observation lock (`lib/observation-lock.js`).
   - Historical code comments in `lib/observation-log-store.js:6–8` refer to a Python CV analyzer writer holding
     the observation lock; that Python observation writer is retired and the file is absent from the repository.
     All current active observation writers are Node.js services executing under `withObservationLock()`.
   - Appends open the file with `a` (mode 0600), write the payload, call `fs.fsyncSync(fd)`, and close.
   - Missing trailing newlines on the existing file are detected and repaired before appending.
   - If the append creates a new file, the parent directory is explicitly synced (`fsyncDirectory()`).
   - Replacements use `durableReplace()`: unique 0600 temp file, `writeAll()`, `fsyncSync()`, atomic rename,
     and parent directory fsync. Untouched, blank, malformed, and non-UTF-8 lines survive verbatim.
4. **Animal Care Logs and Preferences (`lib/services/resident-weights.js`, `resident-lengths.js`, `lib/resident-care-anchor.js`):**
   - Care measurement histories (`resident-weights.jsonl`, `resident-lengths.jsonl`) utilize anchored append
     primitives: `O_APPEND` / `writeAll` + `fsyncSync` on descriptor then parent directory fsync (`lib/resident-care-anchor.js:240–326`),
     **NOT** temp+rename.
   - For weights, service methods are `record()`, `preference()`, and `target()`.
   - For lengths, service methods are `record()` and `preference()` (`lib/services/resident-lengths.js` exports
     `record`, `preference`, `history`, `exportHistory`; no `target()` method or workflow API exists for lengths).
   - Only preferences (`resident-weight-preferences.json`, `resident-length-preferences.json`) use atomic replace
     via `writePreferenceAnchored` calling `createDurableAtomicWriter({ fs })` from `occupancy-persistence.js`.
   - Measurement corrections in both services use existing record workflow tokens (`weight_record`, `length_record`)
     with prior `recordId` references, rather than invented correction tokens.
   - **Verified Rollback Limitation:** In `lib/resident-care-anchor.js:297–317`, the catch block handles append
     errors by unlinking the leaf file (`fs.unlinkSync(procLeaf)`) ONLY if the file was newly created
     (`created && !written`) AND its size is verified to be exactly 0 bytes on both descriptor (`stFd.size === 0`)
     and directory leaf (`stNamed.size === 0`). If any partial bytes were written before failure, the file is
     NOT unlinked, NOT truncated, and NO automatic rollback occurs—leaving partial bytes on disk. This
     interrupted-write state requires verification rather than assuming clean transactional rollback.
5. **Resident Profile Authority (`lib/services/resident-profile-authority.js`):**
   - Implements `writeToSubject()` operating under baseline mutation lock (`withBaselineMutationLock()`).
   - Opens temporary file descriptor directly in `/proc/self/fd/${subjectDescriptor}/`.
   - Writes buffer, flushes with `fs.fsyncSync(descriptor)`, closes, atomically renames to final destination,
     and explicitly calls `fs.fsyncSync(subjectDescriptor)` on the directory descriptor.
6. **Keeper Continuity Service (`lib/services/keeper-continuity.js`):**
   - Implements `reserveEvent()`, `publishReservedEvent()`, and `writeAuthority()`.
   - Runs under dedicated continuity lock (`withLock(lockPath, ...)`).
   - In `publishReservedEvent()`, writes `events.json` using `writeDurable()` (temp + fsync + rename + directory sync),
     and only then checkpoints `reservations.json` to remove the reservation.
7. **Restore Apply Global Job Lock (`lib/restore-jobs.js`):**
   - Restore operations acquire a global `restore.lock` (`RESTORE_LOCK_FILE`) in `BACKUP_RESTORE_STAGING_DIR`.
   - **Crucial Boundary Limitation:** `restore.lock` coordinates restore staging and apply jobs. It is
     **NOT** a universal live barrier that freezes decoupled writers, external camera scripts, or background daemons.

### 4.3 Physical Limitations of Naive File Witnesses

As established in Incremental Contract Gate Section D, capture mechanisms must adhere to strict physical honesty:

- **Stat Insufficiency:** Neither filesystem `mtime`, file size, nor inode number proves content immutability.
  Inode numbers are reused on Linux ext4 upon file deletion and replacement. `mtime` can be preserved or
  backdated across rewrites.
- **External Same-Size Edits:** If an external process or storage hardware modifies a file in place without
  changing its byte size (such as an in-place camera frame overwrite, bit-flip, or corruption), an incremental
  engine that checks only `mtime` and `size` cannot detect the modification without an explicit readback scrub.
- **Strict Prohibition on Stat/Mtime-Only Cursors:** No stat, mtime, or hash alone disposition is permitted
  for resident profiles (`R`), photos, timelapse media (`T`), or arbitrary unclassified data. Routine
  full-history rescans disguised as routine incremental backups are rejected. Capturing these datastores
  requires a coupled durable publication/version witness OR must be BLOCKED with authorized explicitly-metered
  resynchronization only.
- **Finalize Credential Non-Atomicity:** In `finalizeCredential()` (`lib/services/sensor-authority.js:471–494`),
  the database transaction is **NOT** atomic with filesystem secret deletion: first a synchronous SQLite transaction
  revokes credential state, then `deleteCredentialSecret()` unlinks secret key files on the filesystem, and then a
  distinct SQLite transaction records finalization in `sensor_assignment_credential_finalizations`. Interruption
  between steps leaves revoked credentials without finalization records.
- **Witness Coverage for Dropped Tables:** Machine-specific credential and coordination tables (`sensor_node_credentials`,
  `sensor_credential_nonces`, `sensor_credential_proofs`, `sensor_credential_terrariums`,
  `sensor_assignment_credential_finalizations`, `sensor_writer_coordinator`) are dropped from portable DLA
  archives, but remain within transactional coverage using payload-free table-touch markers and are **NOT** excluded
  from the witness epoch.
- **No 5-Minute Settling Window:** Capture design must **never use a 5-minute mtime settling window**
  (or any arbitrary quiescent duration) as causal proof of write completion, point-in-time closure, or
  cross-root consistency. Quiescent time windows do not prove dirty cache flushes, cannot detect external
  same-size edits, and cannot guarantee absence of out-of-order writes.
- **Never Claim Safe-Unclassified Absent:** The system must **never claim that arbitrary safe-unclassified data
  is absent**. Under `lib/backup-v2-categories.js:164–165`, any unrecognized file under a selected registered
  terrarium root is classified as `core` (`unclassified`) and included in the archive with disclosure
  `core-unclassified-data`. It cannot be assumed absent or frozen without explicit traversal and verification.
- **Misplaced Secrets Exclusion Pattern:** Path-based backup exclusion rules (`lib/auth-data-protection.js`)
  strictly exclude root security files and `NOTES_DIR/auth/**`. However, the walk-and-classify logic does not
  inspect nested terrarium folders. If an operator places `.env`, `.key`, `.pem`, or `support.log` inside
  `NOTES_DIR/<tid>/`, the classifier treats it as `core` (`unclassified`). No invented production blanket `*.log`
  exclusion exists in production; these exact patterns are held for future capture and admission hardening.

---

## 5. Domain Authority Writers and State Management

### 5.1 Sensor Assignment Domain (`lib/sensor-assignment-domain.js`)

The exported interface of `createSensorAssignmentDomain` exposes exact domain methods. No invented methods
(such as `requestAssignment` or `publishAssignment`) exist in the codebase:

- `request(input)`: Validates and stages an assignment transition request, composing operation sets and inserting
  into `sensor_assignment_requests`, `sensor_assignment_request_probes`, `sensor_assignment_request_resets`,
  `sensor_assignment_entries`, `sensor_assignment_scope_reservations`, and `sensor_assignment_operations`.
- `cancel(operationId)`: Cancels a requested operation, retires staged generations (`state='retired'`), marks
  operation `cancelled`, and deletes staged logical series, memberships, and reservations.
- `fetchTransition(options)`: Fetches pending transition operations. When `allowPublish` and `publicationEnabled`
  are true, generates and inserts signed publication into `sensor_assignment_publications`.
- `acknowledgeTransition(options)`: Validates and records node transition acknowledgment artifacts in
  `sensor_assignment_artifacts`. Replays cleanly if identical.
- `acceptReceipt(options)`: Validates transport signer and node receipt; inserts into `sensor_assignment_receipts`.
- `commitAcceptedReceipt(options)`: Validates closing watermarks against server maximums, inserts into
  `sensor_assignment_closing_watermarks`, retires replaced generations, activates new generations, updates
  `sensor_assignment_node_maps`, and marks operation `committed`.
- `block(operationId, code)` / `clearBlock(operationId)` / `blockReceiptCommit(operationId)`: Sets or clears
  blocked status on operations.
- `assign(input)` / `reassign(input)` / `moveDestination(input)`: Specialized logical assignment flows that compose
  staged series, reservations, memberships, and logical intents alongside physical assignment requests.
- `authorizeIngestInTransaction(input)`: Validates generation state, fence, revision lineage, and closing watermarks.
- `credentialPins(credentialId)` / `isCredentialPinned(credentialId)`: Checks whether credentials are bound by active operations.

### 5.2 Sensor Authority Service (`lib/services/sensor-authority.js`)

`createSensorAuthorityService` manages physical SQLite authority transactions, admissions, and maintenance coordination:

- `tx(database, fn)`: Wraps callback in synchronous `database.transaction(fn).immediate()`.
- `admitIngest()`: Acquires an in-process admission lease (`admitted += 1`). Maintenance draining waits for
  admitted requests to reach 0 before holding scope.
- `ingest(batch, lease)`: Validates batch envelope, generation fence, and revision lineage; inserts into
  `sensor_events` (`INSERT OR IGNORE`) and `sensor_gap_markers` in a single transaction.
- `saveRevision()` / `saveAndIssueAssignmentRevisions()` / `stageGeneration()`: Manages revision payloads and generation staging.
- `recordProvisioningAcknowledgment()` / `recordStagedProvisioningAcknowledgment()`: Records node provisioning state.
- `registerCredentialMetadata()` / `enrollNode()` / `activatePendingCredential()` / `revokeCredential()` / `finalizeCredential()` / `abortPendingCredential()`:
  Manages node credential lifecycles. Notice that `finalizeCredential()` (`lib/services/sensor-authority.js:471–494`)
  operates across two distinct database transactions separated by external filesystem secret deletion (`deleteCredentialSecret()`),
  not a single atomic transaction spanning database and filesystem.
- `beginMaintenance()` / `holdMaintenance()` / `heartbeat()` / `releaseMaintenance()`: Manages single-row
  `sensor_writer_coordinator`.
- **Stale Coordinator Recovery (`recoverStale`):** Executes compare-and-swap (CAS) to state `'blocked'`:

  ```sql
  -- lib/services/sensor-authority.js:570
  UPDATE sensor_writer_coordinator
  SET operation_id=?, owner=?, phase='blocked', heartbeat_at_ms=?, recovery_metadata=?
  WHERE singleton=1 AND operation_id=? AND owner=? AND heartbeat_at_ms=?
  ```

  `recoverStale()` **does NOT unlock** or delete the lock. It moves the lock to `blocked` so operators must
  explicitly intervene.

### 5.3 Logical Purpose, Name, and Import Domains

- **Logical Purpose Domain (`lib/sensor-logical-purpose-domain.js`):**
  `updatePurpose()` normalizes request, verifies `base_purpose_version`, and executes an immediate transaction:
  inserts into `sensor_logical_purpose_requests` and `sensor_logical_purpose_events`, while performing an in-place
  `UPDATE` on `sensor_logical_series` (`purpose`, `purpose_version`, `updated_at_ms`).
- **Logical Name Domain (`lib/sensor-logical-series-domain.js`):**
  `renameLogicalSeries()` normalizes request, verifies `base_name_version`, checks reservation conflicts, and
  executes an immediate transaction: inserts into `sensor_logical_name_reservations`, `sensor_logical_name_events`,
  and `sensor_logical_rename_requests`, while performing an in-place `UPDATE` on `sensor_logical_series`.
- **Logical Import Domain (`lib/sensor-logical-series-domain.js`, `lib/sensor-logical-series-import-recovery.js`):**
  `applyLogicalSeriesMetadata()` validates companion document closure, verifies existing immutable rows byte-for-byte,
  and in an immediate transaction inserts new series, name reservations, name events, rename requests, and memberships.

---

## 6. Research Design Disposition and Roadmap Holdings

### 6.1 Transaction-Coupled Witness vs. Fail-Closed Disposition

For research admission and delta capture under `BW-C20`, writers are classified into two strict categories:

1. **Transaction-Coupled Witness (Proposed Research Model):**
   - For instrumented SQLite authority tables and disciplined application writers, changes are witnessed within the
     commit transaction boundary (e.g. SQLite ephemeral `TEMP` triggers rolled back if the transaction aborts,
     or journal-coupled publication records).
   - This prevents false-positive delta claims from aborted transactions and captures exact primary keys without
     scanning unchanged tables.
   - **Dropped Tables Coverage:** Dropped tables (`sensor_node_credentials`, `sensor_credential_nonces`,
     `sensor_credential_proofs`, `sensor_credential_terrariums`, `sensor_assignment_credential_finalizations`,
     `sensor_writer_coordinator`) remain in transaction coverage with payload-free table-touch markers; they are
     **NOT** excluded from the witness epoch.
2. **Explicit Fail-Closed Rule:**
   - Any uninstrumented writer, external writer (such as camera scripts writing to `T`), execution of uninstrumented
     offline migration scripts (such as `scripts/migrate-environment-events.js`), retired migration table mutation,
     unknown table, unexpected file truncation, or unclassified data path (`<unclassified_path>`) **strictly fails closed**.
   - If an uninstrumented mutation or witness gap is detected, the system refuses incremental optimization and forces
     an authorized, metered baseline re-evaluation or explicit error disclosure. It never fabricates witness state.
   - **No Stat/Mtime-Only Cursors:** No stat, mtime, or hash alone disposition is permitted for resident profiles (`R`),
     photos, raw camera frames (`T`), or safe-unclassified files. Routine full-history rescans disguised as incremental
     backups are strictly rejected. Capturing these datastores requires a coupled durable publication/version witness
     OR must be BLOCKED with authorized explicitly-metered resynchronization only.
   - The capture architecture must **never use a 5-minute mtime settling window** (or any arbitrary quiescent duration)
     as causal proof of write completion, point-in-time closure, or cross-root consistency.
   - The system must **never claim that arbitrary safe-unclassified data is absent**; unclassified files under registered
     terrarium roots are always eligible for preservation under `core` (`unclassified`) and require explicit verification.

### 6.2 Distinction of Implementation Realities

To maintain complete architectural integrity, the following three implementation states are explicitly distinguished:

1. **Static Research Coverage Design (This Specification):**
   - Complete 47-table SQLite mapping and exhaustive N/T/R datastore classification.
   - Establishes the structural boundary requirements for any future change-tracking adapter.
2. **Exercised Real-Schema Domain Path (BW-C20 Proof):**
   - Exactly seven tables were exercised in the parent proof harness (`sensor_events`, `sensor_logical_series`,
     `sensor_logical_purpose_requests`, `sensor_logical_purpose_events`, `sensor_logical_rename_requests`,
     `sensor_logical_name_events`, `sensor_logical_name_reservations`).
   - Demonstrates that under a trusted seed and controlled single-publisher conditions, fixed committed deltas
     can avoid historical payload rebuilds.
3. **Simulated Generic Trace / Production Adapters Held:**
   - Universal writer coverage across all 47 live authority tables and all non-authority filesystem roots remains
     unexercised in production.
   - All production storage engine adapters (Restic, Borg), live changelog daemons, and wire format adapters
     remain strictly **HELD** and unimplemented.

### 6.3 Mandatory Disclaimers and Roadmap Integrity

- **Original Package Roadmap Unchanged:** The approved 19-workpackage roadmap (`BW-C01` through `BW-C19`) and
  shared package `BW-C20` remain intact. No new packages are created, and no tranche commitments are modified.
- **No $O(1)$ Scaling Claim:** Routine delta capture avoids historical payload rebuilds, but whole-workflow logical
  work, startup overhead, and flat admission indices still scale with history. Literal $O(1)$ scaling is rejected.
- **No Engine Adoption:** Neither Restic 0.19.1 nor BorgBackup 1.4.5 is adopted for production. Both remain retained
  research candidates.
- **No Automatic Scrub Completion:** Skipping unchanged historical files during incremental cycles does not prove
  the absence of unread bit-rot or offline tampering. Unread corruption detection requires an explicitly metered,
  periodic full readback scrub.
- **No Historical Signer Re-Authentication:** Class C opaque digests verify historical byte integrity against
  prior records, but cannot authenticate original signers once private credentials and raw signature blobs are dropped.

---

## 7. F-G01 Bounded Static-Source Disposition Audit Contract

Workpackage `BW-C20` milestone `BW-C20:F` lane `F-G01` establishes a finite static-source disposition audit for the
reviewed non-authority writer classes. This lane is an advisory verification mechanism within Option B's third harness,
not a new workpackage, capability issuer, public registry, compiler, or path authorizer.

### 7.1 Scope, Artifacts, and Execution Boundaries

The static-source disposition audit uses a public dev-only entry point, its tests, and private static metadata:

- `tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions.js`
- `tests/blue-whale-bw-c20-pilot-writer-dispositions.test.js`
- `tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data.js` (frozen reviewed pins and selectors)

This audit evaluates the exact reviewed source basis (`d51541525ffacb99e16b13dbe84ae42ea1b38dac`) and option selection
across all 21 live Section 3 N/R table class identities (rows 1–21 in Section 3; modality `T` remains held in a separate
pipeline). It exposes one primary export:

```javascript
auditWriterDispositions({ options = {}, claims, readText = fixedRepositoryReader } = {})
```

Status: **Implemented and approved by general and security recheck 2/3; integrated release acceptance pending**.
Initial 81/81 and repair 78/78 focused results did not establish contract closure. Parent counterexamples
found remaining input, claim, source-pin and citation defects; after two incomplete deliveries, the parent
completed the bounded tool/test repair. No new native workflow, signed enrollment or production authority follows.
The revised parent candidate passes the exact four-suite focused acceptance: **100/100**, zero skips,
failures or todos, plus scoped lint, size, architecture, complexity, dead-code and documentation gates.
These checks establish this static-source audit's behavior, not execution of its cited native workflows.

### 7.2 Structural Origin and Counterfactual Proofs

The audit does not merely check file hashes or string constants. Even if file hashes drift or comments vary, the auditor
verifies real AST structural declarations using finite Acorn checks:

- Resolves top-level `module.exports` -> exported factory function -> own final returned property -> actual
  implementation declaration. Finite reviewed semantic AST pins bind the factory's lexical context and the
  writer body, including receiver, arguments and executed callbacks; they are not general dataflow analysis.
- Detects and rejects nested decoys, renamed exports, unexecuted no-ops with fake append strings, and ambiguous or computed
  assignment patterns.
- Verifies exact existing test case citations (file/hash, describe ancestry, unique literal title, executable
  callback, range and semantic callback selector). Skipped, focused, todo, duplicate and borrowed cases refuse.
- Existing tools-generated labels (e.g. `native-*`) do not prove signed native or cooperative private qualification;
  `native-fixture-reference` requires verified source origin, selected cohort/careWorkflow, unchanged source/test pins,
  and exact existent AST test citations.
- References are selection-specific. For example, the v1 observation/profile case is not reused as v10 base-writer
  proof; the joint v10 case references its care and held-boundary continuity actors only. Uncited combinations
  remain explicitly partial rather than being called undelivered features.
- Native references are withheld when their own source, case or complete contract digest pins drift. Structural
  counterexamples still receive a specific shape/origin issue, not merely a whole-file hash refusal.
- The audit executes **NO runtime native code**, creates **NO signed enrollment**, provides **NO lock/engine proof**, and
  proves **NO absence of SQL side-effects**.

### 7.3 Status Facets and Lifecycle Rules

Each reviewed writer class and claimed operation is classified into one of seven explicit status facets:

1. `native-fixture-reference`: Verified source origin and selected cohort/careWorkflow backed by unchanged reviewed
   source/test pins and exact existent AST test case citations.
2. `generated-only`: Fixture generation or diagnostic utility without live production mutation authority.
3. `functional-only`: Functional or application-level write path without native fixture reference qualification (e.g.
   care preferences and targets).
4. `unmanaged-in-selected-review`: Discovered assets lacking active application writer management in code (e.g. icons
   and branding).
5. `retired-in-selected-review`: Historical artifacts with active code generation retired (e.g. reports and diagnostics).
6. `unknown-refused`: Arbitrary safe-unclassified data or unrecognized paths; refused from incremental optimization
   without assuming absence or proving external origin.
7. `protected`: Operational or outbox state excluded from portable archives (e.g. reservations, regeneration markers).

**Strict Status Invariant:** No status named `native-supported` or `native-admitted` exists.

`portable` means class-level eligibility under existing backup classification/export rules, never native
incremental qualification or permission to include unchecked live data. Weight preferences, historical reports,
diagnostics, cache, photos, branding and safe-unclassified data remain eligible even with unresolved writers.
Only operational exclusions such as reservations and regeneration markers are labelled protected/non-portable.
Claims are copied from bounded own plain data without getters or Proxy traps; every supplied assertion is
verified or refused and kept visible. The returned report is deeply immutable and does not freeze caller objects.

### 7.4 Version Selection, Cohorts, and Workflow Tokens

Explicit option selection derives supported cohorts and careWorkflows across contract versions v1 through v10:

- **Base Cohorts (v1):** `observation_append`, `profile_put`, `profile_delete`.
- **Continuity (v2):** `continuityEnabled: true` adds `continuity_merge` as an enabled **COHORT** (never a careWorkflow).
- **Optional Overlays (v3–v6):** In v3, `continuityEnabled` is optional, and `birthEnabled: true` adds `observation_birth`
  as a version-qualified workflow overlay (not a new file class or care workflow). In v4–v6, `continuity_reserved_publish`
  (v4), `recoveryEnabled` (v5), and `auth_outbox` (v6) advance versions with birth optional.
- **Animal Care Workflows (v7–v10):**
  - v7: `careEnabled: true` adds `care_append` cohort and `weight_record` careWorkflow.
  - v8: `lengthEnabled: true` adds `care_length_append` cohort and `length_record` careWorkflow.
  - v9: `lengthPreferenceEnabled: true` adds `care_preference_replace` cohort and `length_preference` careWorkflow.
  - v10: Joint five-flag tuple (`careEnabled`, `lengthEnabled`, `lengthPreferenceEnabled`, `continuityEnabled`,
    `careContinuityEnabled`) adds `continuity_merge` cohort; careWorkflows remain strictly `weight_record`,
    `length_record`, and `length_preference`.
- **Measurement Corrections:** Care measurement corrections (`recordId` updates) use the existing `weight_record` and
  `length_record` workflow tokens; no invented `weight_correction` or `length_correction` tokens exist.
- **Prior Deliveries:** Version 9 was already delivered in PR #934; version 10 was delivered in PR #935 and stabilized
  in corrective PR #939. Neither represents new remaining work.
- **Queue:** Tracks unresolved boundaries and unclassified/unknown claims only; it does not queue protected data,
  delivered v9/v10 features, or disabled selection capabilities.
- **Operational Holds:** All operational holds (production adoption, activation, deployment, Slice I, C03 readiness,
  login, promotion, general positive recovery, and reserved birth media) remain strictly in force.
