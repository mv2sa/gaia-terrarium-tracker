# Backup retention apply

BW-C15-b adds explicitly authorized, confirmed retention pruning for application archives
(`application_archives` in C09/C10 destinations) and raw camera media (`raw_camera_media` in C13
destinations), building directly on the read-only BW-C15-a preview contract in
[`blue-whale-bw-c15a-retention-preview.md`](blue-whale-bw-c15a-retention-preview.md).

There is no default retention period, keep count, or automatic background deletion. All deletion
remains explicit, preview-bound, and audited.

## Confirmation, authority, and active holds

Every apply request must supply both an explicit retention `policy` (`keep_last`, `keep_days`, or
`older_than_iso`, plus optional `resolved_cutoff_iso` when confirming a `keep_days` preview within
24 hours without widening deletion) and the exact 64-hex `confirm_preview_digest` produced by
preview. Caller-supplied `pinned_point_ids` and `active_restore_anchors` remain supported so
operators and future BW-C16 proof-bound workflows can pin proof archives while pruning older
eligible candidates.

HTTP apply (`POST /api/backup/retention/apply`) is classified as Owner-only in
`lib/application-authorization.js` (leaving frozen `lib/authorization.js` untouched) and listed as
an installation-wide path in `public/app/core/browser-compatibility.js`. It requires live Local Auth
Owner authority, refuses Demo Mode and restored-installation read-only mode
(`BACKUP_RETENTION_RESTORED_READ_ONLY`, HTTP 403), revalidates live Owner authority before, during
(before every archive and camera point deletion), and after execution, returns
`Cache-Control: private, no-store`, and maps errors to fixed safe copy with zero host-path leakage.

Camera restore scratch roots are configured via `BACKUP_CAMERA_RESTORE_SCRATCH_DIRS` (JSON array of
canonical absolute paths) and excluded from backup destinations. Destructive camera apply refuses
fail-closed unless C14 camera restore scratch inspection is established, and destructive archive
apply refuses fail-closed unless `restoreStagingDir` inspection is established.

## Full-content scrub, locking, and descriptor-pinned deletion

Under exclusive destination locks (kernel `flock` on verified private `0700` archive destination
root descriptors via `/usr/bin/flock`, and `.c13-backup.lock` in `raw_camera_backup`), apply:

1. Re-verifies destination root identity (`dev`, `ino`, `uid`, exact mode `0700`), ancestor trust,
   and mount placement witnesses (including `--mount-witness-file` forwarded to `raw_camera_backup`).
2. Re-inspects live restore staging (`restore.lock` and active restore jobs), active C14 camera
   restore kernel `flock` (`.c14-restore.lock` and `merge-journal.json`), and C09/C10
   delivery/schedule journals. Any active restore, pending delivery, active scheduled run, or
   unreadable journal fails closed with HTTP 409 (`BACKUP_RETENTION_ACTIVE_CONTENTION`) and zero
   deletions.
3. Recomputes the canonical preview through the already-locked descriptors and compares
   `preview_digest` in constant time; any drift fails closed with HTTP 409
   (`BACKUP_RETENTION_PREVIEW_STALE`). Any fail-closed scope fails closed with HTTP 409
   (`BACKUP_RETENTION_SCOPE_FAIL_CLOSED`).
4. Before unlinking any candidate in any scope, performs a full-content SHA-256 and exact-byte-length
   streaming readback scrub of every surviving protected application archive across all selected
   archive destinations against its verified `.receipt.json` (covering both plain and C06/C07
   encrypted archives without decryption keys; sensor-lineage proof verification remains in BW-C16),
   and runs `raw_camera_backup prune --verify-only` under `.c13-backup.lock` to scrub every
   surviving protected camera point before any archive or camera deletion begins. Any bit-rot,
   truncation, hardlink, symlink, or identity mismatch fails closed with HTTP 409
   (`BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT`) and zero deletions.
5. Revalidates destination configuration, live contention, `.retention-pins.json`, placement, and
   Owner authority immediately after scrubbing and before the first deletion.
6. Unlinks each candidate archive pair (`.receipt.json`, then `.zip`) cooperatively through
   `/proc/self/fd/<fd>` using `O_NOFOLLOW` descriptor pinning, `fstat`/`lstat` identity matching,
   post-unlink `nlink == 0` verification, immediate mutation accounting, and directory `fsync`.

## Crash-safe raw camera pruning

`raw_camera_backup/prune.py` (invoked via `raw_camera_backup prune` and included in `bundle`
zipapps) provides explicit, bounded, dry-run-default pruning for raw camera backup points:

- Protects `latest_verified`, `.retention-pins.json`, caller `--pin`, and caller `--active-anchor`
  points, holds shared `fcntl.flock` locks (`LOCK_SH`) on configured C14 `.c14-restore.lock` files
  across scrub and deletion, requires `--apply --confirm-plan <sha256>` plus `--camera-scratch-dir`
  (or explicit `--allow-no-scratch`), rejects `--now` clock overrides on `--apply`, validates exact
  candidate manifest tree membership (refusing unmanifested extra files), and scrubs every surviving
  protected point before retiring any candidate.
- Respects shared hardlinks (`st_nlink > 1`): unlinking decrements link counts without mutating
  shared inodes, and reclaimed bytes count only inodes whose link count reaches zero.
- Retires each candidate atomically by writing a private `0600` `.c15-prune-journal.json` with exact
  inodes and `manifest_sha256`, renaming `point-<id>` to `retiring-point-<id>` and
  `receipt-<id>.json` to `retiring-receipt-<id>.json` via `renameat2(RENAME_NOREPLACE)` with
  `expected_obj_key`, recursively unlinking `retiring-point-<id>` pinned to the journaled root inode
  with `O_NOFOLLOW`, removing `retiring-receipt-<id>.json`, and clearing the journal.
- A mid-delete crash never leaves a half-deleted `point-*` directory that marks `corrupt_points` in
  `raw_camera_backup status` or latches BW-C10 preflight shut. Interrupted retirements require a
  valid matching journal and exact inode/manifest verification during explicit recovery
  (`raw_camera_backup prune --recover-retiring --apply`), refusing stray unjournaled `retiring-*`
  entries and aborting pre-rename journals without deleting live points.

## Durable audit and partial-failure preservation

Before the first deletion, `lib/backup-retention-audit.js` acquires a cross-process exclusive kernel
`flock` on the private `0700` audit directory and writes an atomic, bounded, mode-`0600`
`in_progress` intent record into `retention-audit.json` (default sibling `backup-retention-audit` or
`BACKUP_RETENTION_AUDIT_DIR`, excluded from backup destinations). Trimming preserves active
`in_progress` intents. After execution, the record is atomically updated with final status
(`applied`, `noop`, `partial_failure`, or `failed`), exact policy, `preview_digest`, deleted point
IDs and digests, reclaimed bytes, preserved/failed points, and outcomes without storing host paths
or secrets.

On mid-apply error, timeout, cancellation, or `ENOSPC` (`BACKUP_RETENTION_DISK_FULL`, HTTP 507),
deletion stops immediately, remaining points stay intact, exact incremental partial progress is
persisted to the audit ledger, and the caller receives a fail-closed response with a sanitized
`partial_apply` summary.

## Interfaces and remaining holds

- **HTTP:** `POST /api/backup/retention/apply` (`routes/backup-retention.js`,
  `lib/services/backup-retention.js`).
- **Operator CLI:** `tools/blue-whale/retention-apply.js` (dry-run by default; `--apply` requires
  `--confirm-preview-digest <sha256>`, `--audit-dir <path>`, `--restore-staging-dir` /
  `--camera-scratch-dir`, and `--export-staging-dir` / `--schedule-state-dir` or explicit
  `--no-export-staging` / `--no-schedule-state`; rejects `--now` on `--apply` and inline values on
  presence-only flags such as `--apply=false`; propagates `SIGINT`/`SIGTERM` cancellation to child
  processes). `tools/blue-whale/retention-preview.js` remains strictly read-only.
- **Unchanged holds:** BW-C16-b/c live `sensor-authority.db` pruning, BW-C10 live scheduling
  activation, live camera merges, and live deployment remain held. Frozen `package.json`,
  `package-lock.json`, `lib/authorization.js`, `lib/services/sensor-authority.js`,
  `lib/source-ownership.js`, and BW-C20 pins remain untouched.
