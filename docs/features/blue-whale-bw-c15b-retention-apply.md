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
(after every awaited contention scan and immediately before every archive unlink or camera point
retirement), and after execution, returns `Cache-Control: private, no-store`, and maps errors to
fixed safe copy with zero host-path leakage. If Owner authority is revoked mid-apply or after
completion, the HTTP 403 response omits detailed point lists and returns only a minimal
`audit_reference` (`apply_id`, `status`, `audit_persisted`).

Camera restore scratch roots are configured via `BACKUP_CAMERA_RESTORE_SCRATCH_DIRS` (JSON array of
canonical absolute paths) and excluded from backup destinations. Destructive apply refuses
fail-closed unless required restore/scratch inspection is established, and requires camera survivor
verification whenever any selected scope has deletion candidates and the selected camera scope has
protected or candidate points.

## Shared admission fences, restore-equivalent scrub, and pinned deletion

Apply coordinates shared kernel `flock` admission fences (`lib/backup-retention-fences.js`) across
destructive operations for the entire destructive interval:

- Archive destination root descriptors take `LOCK_EX` during retention apply while C09 delivery
  (`lib/services/backup-destinations.js`) and C10 Track 1 publication
  (`lib/backup-schedule-publication.js`) take `LOCK_SH`.
- App restore staging (`restoreStagingDir`) takes `LOCK_EX` during archive retention apply while
  restore job upload and apply admission (`lib/restore-job-routes.js`) take `LOCK_SH`.
- C10 schedule state (`scheduleStateDir`) takes `LOCK_SH` during retention apply, mutually excluding
  C10 scheduled runs (`LOCK_EX` in `lib/backup-schedule-journal.js`).
- C13 camera destination (`.c13-backup.lock`, `LOCK_EX`) and every configured C14 camera scratch
  root (`.c14-restore.lock`, `LOCK_SH`, failing closed if a configured scratch root is missing) are
  held continuously by a single locked `raw_camera_backup prune --apply --authorize-each-point`
  session from preflight through the final point or abort.

Under those fences, apply:

1. Re-verifies destination root identity (`dev`, `ino`, `uid`, exact mode `0700`), ancestor trust,
   and mount placement witnesses (including `--mount-witness-file` forwarded to `raw_camera_backup`).
2. Re-inspects live restore staging (`restore.lock` and active restore jobs), active C14 camera
   restore state, and C09/C10 delivery/schedule journals. Any active restore, pending delivery, active
   scheduled run, or unreadable journal fails closed with HTTP 409
   (`BACKUP_RETENTION_ACTIVE_CONTENTION`) and zero deletions.
3. Recomputes the canonical preview through the already-locked descriptors and compares
   `preview_digest` in constant time; any drift fails closed with HTTP 409
   (`BACKUP_RETENTION_PREVIEW_STALE`). Any fail-closed scope fails closed with HTTP 409
   (`BACKUP_RETENTION_SCOPE_FAIL_CLOSED`).
4. Before unlinking any candidate in any scope, performs full-content SHA-256 and exact-byte-length
   readback PLUS restore-equivalent validation (`lib/backup-retention-archive-verify.js` and
   `lib/backup-retention-verify-worker.js`) of every surviving protected application archive across
   all selected archive destinations under a separate configurable scrub budget
   (`BACKUP_RETENTION_SCRUB_TIMEOUT_MS` / `--scrub-timeout-seconds`, default 10 minutes): ZIP entry
   safety, `backup-manifest.json` strict schema and entry closure, terrarium IDs, allowed paths,
   per-file SHA-256 checksums, live `enclosure_baseline.json` bioactive and occupancy schema
   classification (`classifyBaseline`), and off-thread memory-bounded, `SIGKILL`-cancellable
   child-process verification of resident-care ledgers and full `sensor_authority` DLA SQLite
   reconstruction, integrity, foreign-key, and closure checks directly over the pinned archive file
   descriptor at live restore's 50 MiB per-entry limit. Encrypted surviving archives that cannot be
   inspected without decryption keys fail closed with HTTP 409
   (`BACKUP_RETENTION_SCOPE_FAIL_CLOSED`). Any corrupt survivor fails closed with HTTP 409
   (`BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT`) and zero deletions.
5. Opens the single locked camera prune session (`lib/backup-retention-camera-session.js`) to scrub
   all surviving camera points once (shared inode cache) while retaining C13/C14 locks, recording
   exact `surviving_verified` counts even when only archives have candidates.
6. Before every archive unlink (including the first candidate in every destination), re-checks
   contention, then synchronously revalidates cancellation, Owner authority, destination config
   revision, root placement, and `.retention-pins.json`, then unlinks `.receipt.json` and `.zip`
   through `/proc/self/fd/<fd>` with `O_NOFOLLOW`, `fstat`/`lstat` identity checks, post-unlink
   `nlink == 0` verification, per-file mutation tracking, and directory `fsync`.

## Crash-safe raw camera pruning

`raw_camera_backup/prune.py` and `raw_camera_backup/prune_scratch.py` (bundled into `bundle` `.pyz`
zipapps) provide explicit, bounded, dry-run-default pruning for raw camera backup points:

- Protects `latest_verified`, `.retention-pins.json` (rechecked before every point retirement),
  caller `--pin`, and caller `--active-anchor` points; holds shared `.c14-restore.lock` locks
  across all configured scratch roots (cleaning up empty prune-created lock files on normal exit);
  requires `--apply --confirm-plan <sha256>` plus `--camera-scratch-dir` (or `--allow-no-scratch`);
  rejects `--now` on `--apply`; handles both `SIGTERM` and `SIGINT` with structured partial JSON;
  validates and retains exact candidate identities and `allowed_paths` before scrubbing; and scrubs
  every surviving protected point once before retiring any candidate.
- Supports `--authorize-each-point` so the parent process performs a live contention and Owner
  reauthorization handshake immediately before each point retirement without releasing C13/C14 locks
  or repeating survivor scrubs. If a child terminates abnormally without a final JSON event, the
  parent reconciles durable on-disk destination state and records `mutation_uncertain: true`.
- Respects shared hardlinks (`st_nlink > 1`) and retires candidates atomically via a private `0600`
  `.c15-prune-journal.json` recording exact inodes, `manifest_sha256`, and `allowed_paths`, renaming
  via `renameat2(RENAME_NOREPLACE)` with `expected_obj_key`, removing only journal-authorized paths
  under the pinned root inode, and clearing the journal.
- `raw_camera_backup status` excludes retiring entries from `corrupt_points` only when backed by a
  valid matching `.c15-prune-journal.json` and verified inode/receipt identities; unmatched retiring
  entries or invalid journals are reported as corrupt. Explicit recovery (`--recover-retiring
  --apply`) enforces scratch fencing, performs a full-frame scrub of surviving verified points,
  restricts deletion to the journal's `allowed_paths` subset, and emits structured partial results
  on mid-recovery faults.

## Durable audit and partial-failure preservation

`lib/backup-retention-audit.js` serializes atomic, bounded, mode-`0600` `retention-audit.json`
updates under a non-blocking asynchronous `/usr/bin/flock` lock on the private `0700` audit
directory (provisioned persistently at `/data/backup-retention-audit` in `Dockerfile`,
`docker-compose.yml` with `create_host_path: false`, and `docker-compose.internal.yml`, validated
for `10001:10001` ownership, mode `0700`, and no ACLs in Compose/deployment preflight, or overridden
via `BACKUP_RETENTION_AUDIT_DIR`, excluded from backup destinations). Before the first deletion,
`recordIntent` atomically verifies worst-case completed/partial byte capacity across all active
`in_progress` records and records an `in_progress` intent including exact `planned_candidates`,
updates per-point progress after each archive or camera mutation, preserves active `in_progress`
records during trimming (readable via `listInterrupted()` for interrupted-apply reconciliation),
omits user-configured `destination_label` to avoid host-path leakage, and preserves exact per-file
mutation evidence (`sync_uncertain`, `receipt_unlinked`, `archive_unlinked`, `retired`,
`files_unlinked`, `mutation_uncertain`).

On mid-apply error, timeout, cancellation, or `ENOSPC` (`BACKUP_RETENTION_DISK_FULL`, HTTP 507),
deletion stops immediately, remaining points stay intact, exact incremental partial progress is
persisted to the audit ledger, and an authorized Owner receives a fail-closed response with a
sanitized `partial_apply` summary.

## Interfaces and remaining holds

- **HTTP:** `POST /api/backup/retention/apply` (`routes/backup-retention.js`,
  `lib/services/backup-retention.js`).
- **Operator CLI:** `tools/blue-whale/retention-apply.js` (dry-run by default; requires a private
  `0600` C09 destination registry via `--archive-destinations-file` with verified `expectedRoot`
  and mount witnesses for mounted archive destinations, optional `--destination-id`, and enforces
  camera `--mount-witness-file` in both dry-run and apply; honors `--resolved-cutoff` in both
  dry-run and apply; redacts unexpected diagnostic filenames and runs the output leak canary on
  dry-run stdout, post-apply stdout, and stderr `partial_apply` payloads, falling back to an
  apply-specific error code plus validated `audit_reference` on post-apply or partial-apply leaks;
  pre-scans argv to reject forbidden short/long secret flags before consuming values; `--apply`
  requires existing private contention directories unless explicitly opted out with
  `--no-export-staging` / `--no-schedule-state`; supports `--scrub-timeout-seconds` and propagates
  `SIGINT`/`SIGTERM` cancellation). `tools/blue-whale/retention-preview.js` remains strictly
  read-only.
- **Unchanged holds:** BW-C16-b/c live `sensor-authority.db` pruning, BW-C10 live scheduling
  activation, live camera merges, and live deployment remain held. Frozen `package.json`,
  `package-lock.json`, `lib/authorization.js`, `lib/services/sensor-authority.js`,
  `lib/source-ownership.js`, and BW-C20 pins remain untouched.
