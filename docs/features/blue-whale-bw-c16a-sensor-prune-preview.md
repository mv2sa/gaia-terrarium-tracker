# Sensor authority retention preview

BW-C16-a is a strictly read-only, proof-bound preview of prunable canonical sensor-authority
event prefixes in V10 SQLite (`sensor-authority.db`). It performs zero deletion, zero SQLite
`DELETE` or `VACUUM`, zero writes to live database or sidecar files, and exposes no apply path
(`read_only: true`, `apply_supported: false`, `automatic_deletion_enabled: false`). It does not
modify `lib/services/sensor-authority.js`, `lib/authorization.js`, `package.json`, or any frozen
BW-C20 pin, and leaves BW-C15-b/C16-b destructive apply, C10 scheduler activation, live camera,
and deployment holds intact.

## Explicit policy bounds and mandatory tail floor

The caller must supply an explicit `policy` containing exactly one of `keep_days` (positive safe
integer `1..36500`) or `older_than_iso` (strict canonical UTC ISO-8601 instant at or before
preview time). There is no default retention duration and no automatic pruning.

Callers may optionally raise, but never lower, the mandatory protected tail floor:

- `protected_tail_hours`: integer `24..8760` (default and minimum `24`).
- `protected_tail_events`: integer `1..100000` (default and minimum `1`).

Optional filters (`terrarium_ids`, `destination_ids`, `pinned_series`, `active_restore_anchors`)
support arbitrary registered terrariums keyed strictly by `(terrarium_id, label)` rather than mux
channels or hardcoded enclosures. Any unknown explicit terrarium identifier fails closed with
`BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM` (HTTP 400) and never falls back to a default enclosure.

## Cryptographic backup proof binding

Sensor events older than the resolved cutoff are eligible only when covered by a verified,
readable, non-corrupt backup proof from a selective-v2 archive containing Dormant Logical
Authority (`sensor_authority`) evidence:

- Archive bytes are read descriptor-pinned and hashed against the verified C09/C10 `.receipt.json`
  (`archive_sha256` and exact byte length). Encrypted archives (`managed`) are not decrypted and
  provide zero sensor proof coverage (`proof_encrypted_uninspectable`).
- Outer `backup-manifest.json`, inner `sensor-authority/manifest.json`, `companion-v2.json`,
  every DLA NDJSON chunk digest, canonical typed row encoding, strict row order, table Merkle
  roots, aggregate `dla_root`, and recomputable `sensor_events` / `sensor_calibration_revisions`
  `payload_hash` values are verified read-only.
- Proof binding matches the exact `(terrarium_id, label)` logical series (`series_id`), authority
  lineage (`producer_id`, `generation_id`, `fence`, `purpose`), inclusive sequence and UTC
  timestamp bounds, per-event `payload_hash` and revision IDs, gap marker fields, and calibration
  revision `payload_hash`.
- Missing, unreadable, tampered, unverified, or lineage-mismatched proofs fail closed with
  `fail_closed_unproven`, `proof_unverified`, or `proof_lineage_mismatch` and emit zero candidates
  for the affected series (retracting any partial prefix candidates in that series while keeping
  unaffected series intact). Live `sensor_events` canonical `payload_hash` values are recomputed
  before accepting backup coverage, failing closed on any live content mismatch.

## Mandatory protection fences

Every preview enforces these fail-closed protection fences:

- **Protected recent tail:** events within `protected_tail_hours` (`protected_tail_window`) and
  trailing `protected_tail_events` of any active generation (`active_tail_protected`) are never
  candidates.
- **Latest reading per series:** the latest `reading` event of every `(terrarium_id, label)`
  series is always protected (`latest_series_reading`), regardless of age.
- **Contiguous prefix invariant:** candidate bounds per `(producer_id, generation_id)` are strictly
  a contiguous prefix starting at the earliest sequence; pruning never punches a hole in sequence
  history (`contiguous_prefix_fence`).
- **Calibration revision retention:** every `sensor_calibration_revisions` entry referenced by any
  retained event or by generation, assignment, watermark, or migration metadata is reported in
  `calibration_revisions.protected_ids` (`calibration_referenced_by_retained_rows`). Calibration
  revisions are never marked prune-eligible (`prune_eligible: false`).
- **Active restore, migration, and maintenance anchors:** an active `sensor_writer_coordinator`
  lock (`maintenance_lock_active`), incomplete `sensor_migration_checkpoints` graph
  (`migration_incomplete`), immutable migration FK-pinned events (`migration_lineage_pinned`),
  active or unreadable restore staging state (`active_restore_anchor` /
  `active_restore_state_unreadable`), caller-supplied `active_restore_anchors`, or unavailable /
  in-progress C09/C10 journals fail closed with zero candidates.
- **Unresolved gap and transition windows:** unrecorded sequence holes, overlapping or orphan gap
  markers, trailing gap markers on active generations, closing/activation watermark shortfalls
  (`unresolved_gap_window`), staged generations/series, scope reservations, or unresolved/blocked
  assignment operations (`unresolved_transition_window`) fail closed with zero candidates.

## Read-only execution, budgets, and digest

SQLite inspection copies the live database and optional `-wal`/`-shm` sidecars descriptor-pinned
into a private `0700` temporary snapshot, verifies unchanged source identity before and after
copying, validates V10 integrity, serializes to an in-memory `readonly: true` / `query_only=ON`
handle, and deletes the temporary copy. Live database and sidecar bytes remain unchanged.

Inspection enforces bounded row, archive, byte, and shared wall-clock budgets (failing closed with
`inventory_budget_exceeded`) and yields cooperatively to the Node event loop during HTTP previews.
Each preview emits a deterministic canonical `preview_digest` (SHA-256 over canonical JSON binding
policy, authority fences, proof inventory, totals, and exact candidate sequence/row bounds and
`events_digest`). It is an input for a future separately authorized BW-C16-b workflow, never
authority to delete data.

## Interfaces and boundaries

- **HTTP endpoint:** `POST /api/backup/retention/sensor-preview`, classified as Owner-only in
  `lib/application-authorization.js`, enforcing live Local Auth Owner revalidation before and after
  single-flight execution, Demo refusal, and `Cache-Control: private, no-store` responses without
  path disclosure.
- **Operator CLI:** `tools/blue-whale/sensor-retention-preview.js`, strictly preview-only,
  rejecting destructive flags (`--apply`, `--delete`, `--prune`, `--force`, `--vacuum`) with
  `APPLY_NOT_SUPPORTED` and operating on read-only (`0500`/`0400`) trees.

BW-C16-b and BW-C16-c separately own any future explicitly authorized bounded apply and
interruption/retry verification.
