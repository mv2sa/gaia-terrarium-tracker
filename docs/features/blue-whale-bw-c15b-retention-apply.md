# Backup retention apply

BW-C15-b adds explicitly authorized, confirmed retention pruning for application archives
(`application_archives` in C09/C10 destinations) and raw camera media (`raw_camera_media` in C13
destinations), building directly on the read-only BW-C15-a preview contract in
[`blue-whale-bw-c15a-retention-preview.md`](blue-whale-bw-c15a-retention-preview.md).

There is no default retention period, keep count, or automatic background deletion. All deletion
remains explicit, preview-bound, and audited.

## Confirmation, authority, and active holds

Every apply request must supply both an explicit retention `policy` (`keep_last`, `keep_days`
which requires echoing `resolved_cutoff_iso` from preview within 24 hours without widening
deletion, or `older_than_iso`) and the exact 64-hex `confirm_preview_digest` produced by
preview. Caller-supplied `pinned_point_ids` and `active_restore_anchors` remain supported so
operators and future BW-C16 proof-bound workflows can pin proof archives while pruning older
eligible candidates.

HTTP apply (`POST /api/backup/retention/apply`) and interrupted-apply reconciliation
(`POST /api/backup/retention/reconcile`) are classified as Owner-only in
`lib/application-authorization.js` (leaving frozen `lib/authorization.js` untouched) and listed as
installation-wide paths in `public/app/core/browser-compatibility.js`. They require live Local Auth
Owner authority, refuse Demo Mode and restored-installation read-only mode
(`BACKUP_RETENTION_RESTORED_READ_ONLY`, HTTP 403), revalidate live Owner authority before, during
(after every awaited contention scan and immediately before every archive unlink or camera point
retirement), and after execution, propagate premature HTTP client disconnect via `AbortSignal`,
return `Cache-Control: private, no-store`, and map errors to fixed safe copy with zero host-path
leakage. If Owner authority is revoked mid-apply or after completion, the HTTP 403 response omits
detailed point lists and returns only a minimal `audit_reference`
(`apply_id`, `status`, `audit_persisted`).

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
  restore job upload, job apply (`lib/restore-job-routes.js`), and legacy restore apply
  (`routes/backup.js`) take `LOCK_SH`, returning HTTP 409 (`RESTORE_LOCKED`) on active contention
  and HTTP 503 (`RESTORE_FENCE_UNAVAILABLE`) on operational lock or staging errors.
- C10 schedule state (`scheduleStateDir`, persistently bound at `/data/backup-scheduler-state` via
  `BACKUP_SCHEDULE_STATE_HOST_DIR` with `create_host_path: false`, mode `0700`, runtime-user
  ownership, and no ACLs in Compose and deployment preflight) takes `LOCK_SH` during retention apply,
  mutually excluding C10 scheduled runs (`LOCK_EX` in `lib/backup-schedule-journal.js`), and durable
  C10 lineage is still read and fenced even when scheduling is disabled (HTTP composition atomically
  provisions a private `0700` schedule fence root on native installs while CLI `--schedule-state-dir`
  requires an existing directory).
- C13 camera destination (`dest_root` + `.c13-backup.lock`, `LOCK_EX`, mutually excluding C14
  `restore_stage` read-only `LOCK_SH` on `dest_root`) and every configured C14 camera scratch root
  (`.c14-restore.lock`, `LOCK_SH`, failing closed if a configured scratch root is missing) are held
  continuously by a single locked `raw_camera_backup prune --apply --authorize-each-point` session
  requiring a trusted `--mount-witness-file` from preflight through the final point or abort.

Under those fences, apply:

1. Re-verifies destination root identity (`dev`, `ino`, `uid`, exact mode `0700`), ancestor trust,
   and mount placement witnesses (requiring `--mount-witness-file` for camera pruning).
2. Re-inspects live restore staging (`restore.lock` and active restore jobs), active C14 camera
   restore state, and fresh cross-process C09/C10 delivery/schedule journals. Any active restore,
   pending delivery, active scheduled run, replaced staging root, or unreadable journal fails closed
   with HTTP 409 (`BACKUP_RETENTION_ACTIVE_CONTENTION`) and zero deletions.
3. Recomputes the canonical preview through the already-locked descriptors and compares
   `preview_digest` in constant time; any drift fails closed with HTTP 409
   (`BACKUP_RETENTION_PREVIEW_STALE`). Any fail-closed scope fails closed with HTTP 409
   (`BACKUP_RETENTION_SCOPE_FAIL_CLOSED`).
4. Before unlinking any candidate in any scope, performs full-content SHA-256 and exact-byte-length
   readback (enforcing the shared 512 MiB `validBytes()` limit) PLUS off-thread restore-equivalent
   validation (`lib/backup-retention-archive-verify.js` and `lib/backup-retention-verify-worker.js`)
   of every surviving protected application archive across all selected archive destinations under a
   separate configurable scrub budget (`BACKUP_RETENTION_SCRUB_TIMEOUT_MS` /
   `--scrub-timeout-seconds`, default 10 minutes): yielding ZIP entry scan in the parent and
   bounded, `SIGKILL`-cancellable child-process parsing and validation of `backup-manifest.json`,
   terrarium registry (including live `cameraConfigurationValidation` against an empty recovery
   registry), mode-matched `enclosure_baseline.json` validation (`canonicalizeBaseline` and
   created-ID baseline presence including reference terrariums in authority-enabled mode,
   `bioactiveState` in legacy mode), resident-care `validateCareRestorePlan`
   (leaving frozen `lib/resident-care-backup.js` untouched), and full `sensor_authority` DLA SQLite
   reconstruction, integrity, foreign-key, and closure checks directly over the pinned archive file
   descriptor at live restore's 50 MiB per-entry limit with incremental parent-side specification
   byte budgeting. Encrypted surviving archives fail closed
   with HTTP 409 (`BACKUP_RETENTION_SCOPE_FAIL_CLOSED`). Any corrupt survivor fails closed with HTTP
   409 (`BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT`) and zero deletions.
5. Opens the single locked camera prune session (`lib/backup-retention-camera-session.js`) to scrub
   all surviving camera points once (shared inode cache) while retaining C13/C14 locks, recording
   exact `surviving_verified` counts even when only archives have candidates.
6. Before every archive unlink or camera retirement, runs budgeted async survivor revalidation
   (both archive survivor stats and child-process camera frame revalidation via
   `revalidate_survivors`), re-checks contention and admission-fence placement, then synchronously
   revalidates cancellation, Owner authority, destination config revision, root placement, and
   `.retention-pins.json`, then unlinks `.receipt.json` and `.zip` through `/proc/self/fd/<fd>` with
   `O_NOFOLLOW`, `fstat`/`lstat` identity checks, post-unlink `nlink == 0` verification, per-file
   mutation tracking, and directory `fsync`.

## Crash-safe raw camera pruning

`raw_camera_backup/prune.py` and `raw_camera_backup/prune_scratch.py` (bundled into `bundle` `.pyz`
zipapps) provide explicit, bounded, dry-run-default pruning for raw camera backup points:

- **Zipapp upgrade & mount witness requirements:** Previously built C13 `.pyz` zipapps do not
  contain the `prune` subcommand, and standard container images do not bundle the Python
  `raw_camera_backup` module. Operators enabling HTTP raw camera retention apply must rebuild the
  zipapp (`python3 -m raw_camera_backup bundle`), provision the new `.pyz` artifact, and repin its
  configured `zipappSha256`. Standalone HTTP camera apply (`BACKUP_CAMERA_STATUS_JSON`) also
  requires `mountWitnessFile` set to the canonical absolute path of a private `0600` JSON witness
  file containing `mount_point`, `root`, `fs_type`, `source`, and `major_minor` matching the live
  destination mount; camera retention apply fails closed without a valid witness.
- Destructive `prune --apply` is restricted to orchestrated `--authorize-each-point` mode
  (`ORCHESTRATOR_REQUIRED` for standalone direct apply or interactive TTY streams) and requires
  `--mount-witness-file` (`MOUNT_WITNESS_REQUIRED`, rejecting JSON `null` witnesses) plus
  coordinator binding (`--apply-id`, `--audit-dir`, and an inherited exclusively locked
  `--audit-run-lock-fd` matched against a durable `in_progress` `pending_point` checkpoint in
  `retention-audit.json`). Destructive `prune --recover-retiring --apply` likewise requires
  `--mount-witness-file`, `--camera-scratch-dir`, and the same audit coordinator binding
  (`--apply-id`, `--audit-dir`, `--audit-run-lock-fd`), routed through
  `tools/blue-whale/retention-apply.js --recover-camera-retiring --apply`.
- Protects `latest_verified`, `.retention-pins.json` (rechecked before every point retirement),
  caller `--pin`, and caller `--active-anchor` points; holds shared `.c14-restore.lock` locks
  across all configured scratch roots plus `LOCK_EX` on `dest_root` (mutually excluding C14
  `restore_stage` read-only `LOCK_SH`); requires `--apply --authorize-each-point --confirm-plan
  <sha256>` plus `--camera-scratch-dir`; rejects `--now` on `--apply`; handles both `SIGTERM` and
  `SIGINT` with structured partial JSON; completes survivor frame revalidation (`st_ctime_ns`,
  `st_nlink`, and full SHA-256 rehashing for orchestrator-unlinked shared hardlinks), candidate tree
  validation, and `fsync`ed `.c15-prune-journal.json` preparation BEFORE emitting `ready_for_point`
  so no lengthy traversal occurs after final parent retirement authorization; and cleans up the
  journal safely when retirement provably did not occur.
- Respects shared hardlinks (`st_nlink > 1`), retires candidates via `renameat2(RENAME_NOREPLACE)`
  with `expected_obj_key`, moves each file into a journal-recorded descriptor-pinned `0700` `LOCK_EX`
  quarantine directory (`.c15-q-<32hex>.d`) via `renameat2(RENAME_NOREPLACE)` with identity and
  directory-membership re-verification before unlink (and atomic no-replace rollback on unlink
  error), removes only journal-authorized paths matching recorded per-entry inode identities under
  the pinned root inode, and clears the quarantine directory and journal.
- `raw_camera_backup status` excludes retiring entries from `corrupt_points` only when backed by a
  valid matching `.c15-prune-journal.json` and verified inode/receipt identities; unmatched retiring
  entries or invalid journals are reported as corrupt. Explicit recovery (`--recover-retiring
  --apply`) requires `--camera-scratch-dir`, enforces caller pins/anchors, `.retention-pins.json`,
  incomplete-publication refusal, and strictly-newer verified survivor ordering, performs a
  full-frame scrub and pre-delete survivor revalidation, enforces per-entry inode identities, and
  emits structured partial results on mid-recovery faults.

## Durable audit, pre-allocated storage, and interrupted reconciliation

`lib/backup-retention-audit.js` serializes atomic, bounded, mode-`0600` `retention-audit.json`
updates under a non-blocking asynchronous `/usr/bin/flock` lock on the private `0700` audit
directory (provisioned persistently at `/data/backup-retention-audit` in `Dockerfile`,
`docker-compose.yml` with `create_host_path: false`, and `docker-compose.internal.yml`, validated
for `10001:10001` ownership, mode `0700`, and no ACLs in Compose/deployment preflight, or overridden
via `BACKUP_RETENTION_AUDIT_DIR`, excluded from backup destinations). Before spawning the camera
prune child or deleting any point, the orchestrator acquires a per-apply kernel run lock
(`.retention-apply-<id>.lock`, inherited by the camera child so reconciliation remains blocked even
if the parent dies mid-retirement), `recordIntent` atomically validates worst-case byte capacity
across all active `in_progress` records and pre-allocates full `MAX_AUDIT_BYTES` replacement disk
space (`.retention-audit-<id>.reserve`, released on `ENOSPC` retry, immediately re-allocated on
progress consumption, and released on terminal completion), and every candidate is durably
checkpointed as `pending_point` before irreversible mutation.

Crashed `in_progress` applies can be resolved explicitly via `POST /api/backup/retention/reconcile`
or `tools/blue-whale/retention-apply.js --reconcile-interrupted --audit-dir <path> --apply`, which
revalidates Owner and restored-mode eligibility inside the audit lock, proves the previous run lock
is no longer held (HTTP 409 `BACKUP_RETENTION_LOCK_HELD` if still running), resolves any unresolved
`pending_point` checkpoint into a `mutation_uncertain: true` failed entry (`partial_failure`),
preserves all recorded mutation progress, transitions the record to `partial_failure` or `failed`
with `BACKUP_RETENTION_APPLY_INTERRUPTED`, and cleans up its lock and reservation files.

On mid-apply error, timeout, cancellation, or `ENOSPC` (`BACKUP_RETENTION_DISK_FULL`, HTTP 507),
deletion stops immediately, remaining points stay intact, exact incremental partial progress is
persisted to the audit ledger, and an authorized Owner receives a fail-closed response with a
sanitized `partial_apply` summary.

## Interfaces and remaining holds

- **HTTP:** `POST /api/backup/retention/apply` and `POST /api/backup/retention/reconcile`
  (`routes/backup-retention.js`, `lib/services/backup-retention.js`).
- **Operator CLI:** `tools/blue-whale/retention-apply.js` (dry-run by default; requires a private
  `0600` C09 destination registry via `--archive-destinations-file` with verified `expectedRoot`
  and mount witnesses for mounted archive destinations, optional `--destination-id`, and mandatory
  `--mount-witness-file` whenever `--camera-dest` is specified; honors `--resolved-cutoff` in both
  dry-run and apply and requires it for `keep_days` apply; redacts free-text `destination_label`
  values and unexpected diagnostic filenames in dry-run output and runs the output leak canary on
  dry-run stdout, post-apply stdout, and stderr `partial_apply` payloads, falling back to an
  apply-specific error code plus validated `audit_reference` on post-apply or partial-apply leaks;
  supports `--reconcile-interrupted` with optional `--apply-id`, `--recover-archive-quarantine`
  (dry-run by default; `--apply` requires `--audit-dir`, contention roots `--restore-staging-dir`,
  `--export-staging-dir`, and `--schedule-state-dir`, accepts `--pin`, `--active-anchor`,
  `--installation-mode`, `--installation-timezone`, and `--scrub-timeout-seconds`, verifies all
  protection IDs (`point_id`, `sha256`, `source_job_id`, `cycle_id`), scrubs surviving archives,
  finishes pair-level receipt+archive retirement, persists recovery audit intent/progress/outcome,
  and emits sanitized `partial_apply` on multi-destination or post-unlink failure), and
  `--recover-camera-retiring` (dry-run by default; `--apply` fences `--schedule-state-dir`,
  records durable audit intent/outcome under `--audit-dir`, and invokes
  `raw_camera_backup prune --recover-retiring --apply` with an inherited run-lock FD); pre-scans
  argv to reject forbidden
  short/long secret flags before consuming values; `--apply` requires existing private contention
  directories (`--restore-staging-dir` and `--export-staging-dir` for archive scopes,
  `--camera-scratch-dir` for camera scopes, and `--schedule-state-dir` always, with no skip flags);
  supports `--installation-mode` and `--installation-timezone` (defaulting from validated
  `EVERGREEN_CUTOVER` and `TZ`), `--scrub-timeout-seconds`, and `SIGINT`/`SIGTERM` cancellation).
  `tools/blue-whale/retention-preview.js` remains strictly read-only.
- **Unchanged holds:** BW-C16-b/c live `sensor-authority.db` pruning, BW-C10 live scheduling
  activation, live camera merges, and live deployment remain held. Frozen `package.json`,
  `package-lock.json`, `lib/authorization.js`, `lib/resident-care-backup.js`,
  `lib/services/sensor-authority.js`, `lib/source-ownership.js`, and BW-C20 pins remain untouched.
