# BW-C19: Comprehensive Failure Matrix and Reconciliation (`C19-a`, `C19-b`, `C19-c`)

## Purpose and scope

Following merged delivery of `BW-C18` (clean-host plain and encrypted disaster recovery drills,
PR `#44`), `BW-C15-a` (read-only retention preview, PR `#45`), and pre-C15-b inventory hardening
(PR `#52`), `BW-C19` delivers the integrated negative-scenario disaster recovery campaign and
reconciles the full `BW-C01` Section 9 fault matrix against executable repository evidence.

- **Reused delivery seams:** Reuses `tools/blue-whale/bw-c18-clean-host-drills/` (`http-client.js`,
  `source-fixture.js`, `verify-restored.js`, and exported helpers from `runner.js`), real
  `server.js` loopback processes, `routes/backup.js`, `routes/backup-destinations.js`,
  `lib/services/backup-scheduler.js`, `lib/restore-encrypted-dataset.js`,
  `lib/sensor-authority-dla`, and the unmodified Python `raw_camera_backup` CLI (`-I -S -B`).
  Zero duplicate capture/restore engines and zero weakened capacity or safety guards are added.
- **Frozen contract and pin boundaries:** `package.json`, `package-lock.json`,
  `lib/authorization.js`, `lib/application-authorization.js`, all 32 `BW-C20-BABYLON-SOURCE-01`
  pinned files, `public/**`, and `DESIGN.md` remain untouched.
- **Surgical production defect repaired inline (per approved C19 defect policy):** While proving
  populated-host selective conflicts on a real V10-enabled `server.js`, `C19-c` exposed a defect in
  unfrozen `lib/restore-job-routes.js` where selective v2 archives exported with `sensor_authority`
  explicitly `excluded` (`manifest.sensor_authority: null`) were rejected as `409 UNSUPPORTED_MANIFEST`
  on preview/apply because the route recheck checked only `sensor_authority !== null`. Extracted
  `recheckSelectiveWithSensorAuthority` in `lib/restore-job-routes.js` to admit `status: "excluded"`
  manifests through the existing strict `validateSelectiveManifest(..., { sensorAuthorityArchiveEnabled: true })`
  validator when sensor-authority archival is enabled, while remaining fail-closed otherwise.
- **Preserved operational holds:** All drills run strictly inside private (`0700`) ephemeral
  directories outside the repository against synthetic multi-terrarium fixtures. Zero live keeper
  data, zero live `BW-C10` scheduler activation, zero `BW-C15-b`/`BW-C16` destructive apply, zero
  live camera mutations, and zero deployment are authorized by `BW-C19`.

## C19 drill coverage (`C19-a`, `C19-b`, `C19-c`)

### C19-a: Integrated capture crash, disk-full, and missing-destination resilience

- **Module:** `tools/blue-whale/bw-c19-failure-matrix/capture-failures.js`
- **Suite:** `tests/blue-whale-bw-c19a-capture-failures.test.js`

- **Real `server.js` `SIGKILL` mid-export and orphan sweep:** After publishing verified baseline
  `BW-C09` (all 6 portable categories) and `BW-C13` (raw camera) recovery points, kills a live
  `server.js` process with `SIGKILL` while orphaned `backup-export-*.zip.tmp` and `.d` scratch
  residue exist in `BACKUP_EXPORT_STAGING_DIR`. Clean reboot sweeps unowned orphans, refuses to
  report the crashed job as `ready` (`404`), and preserves baseline `BW-C09` and `BW-C13` recovery
  points byte-for-byte.
- **Missing and inode-substituted `BW-C09` destinations:** Removing a registered destination or
  recreating it with a new inode fails closed in `GET /api/backup/destinations` (`state:
  "unavailable"`, `code: "BACKUP_DELIVERY_DESTINATION_UNAVAILABLE"`) and `POST /api/backup/deliveries`
  (`503 BACKUP_DELIVERY_CONFIG_UNAVAILABLE` / `BACKUP_DELIVERY_DESTINATION_UNAVAILABLE`) with zero
  host-path leakage, zero writes into the substituted root, and byte-identical preservation of the
  intact primary destination.
- **Missing `BW-C13` camera destination and honest `BW-C11` health degradation:** Removing the
  observed camera repository causes `GET /api/backup/export/options?include_health=1&include_camera_status=1`
  to report `state: "unavailable"` while retaining `previous_observed.verified_point_count`
  honestly. In an integrated `BW-C10` all-category cycle, missing `camera.dest` fails preflight
  before writing any new Track 1 archive, leaving Day-1 recovery points intact and growing
  `rpo_age_seconds` honestly.
- **Integrated disk-full (`ENOSPC` / capacity exhaustion) and missing source roots:**
  - Selective export preflight (`statfs=0`) and runtime `ENOSPC` both settle to
    `BACKUP_EXPORT_DISK_FULL` with unchanged `NOTES_DIR`.
  - `BW-C09` preflight insufficiency returns `507 BACKUP_DELIVERY_CAPACITY_INSUFFICIENT`; mid-copy
    `ENOSPC` settles conservatively to `reconciliation-required` / `BACKUP_DELIVERY_DISK_FULL`,
    preserves the source hold, and keeps Day-1 verified destination artifacts byte-identical.
  - `BW-C10` Track 1 `BACKUP_EXPORT_DISK_FULL` transitions to `skipped_terminal` without retry
    storms; Track 2 real Python `raw_camera_backup backup --min-free-bytes` exhaustion returns
    `INSUFFICIENT_SPACE` while preserving Day-1 points (`verify --all` clean).
  - Empty `TIMELAPSE_DIR` (`SOURCE_EMPTY`), unavailable canonical sensor authority
    (`SENSOR_AUTHORITY_UNAVAILABLE`), and corrupt `terrariums.json` fail closed rather than
    publishing an empty valid recovery point.

### C19-b: Interrupted, restarted, and disk-full restore resilience

- **Module:** `tools/blue-whale/bw-c19-failure-matrix/restore-failures.js`
- **Suite:** `tests/blue-whale-bw-c19b-restore-failures.test.js`

- **Real `server.js` `SIGKILL` and restart mid-restore (plain and encrypted):** Kills a live
  `server.js` process while a staged 6-category restore job holds `restore.lock` in `applying`
  state. Clean reboot rehydrates `status: "interrupted"`, retains `restore.lock`, blocks competing
  jobs (`409 RESTORE_LOCKED` naming `held_by`), refuses mismatched confirmation hash
  (`409 RESTORE_JOB_HASH_MISMATCH`) and mode (`409 RESTORE_JOB_MODE_MISMATCH`), keeps the lock
  held on wrong encrypted resume material (`400 RESTORE_AUTHENTICATION_FAILED`), and completes
  cleanly on same-job resume through full `verifyRestoredInstallation`.
- **Terminal-after-publication stale lock recovery:** Simulates a crash after durable `status:
  "applied"` and dormant `dla.sqlite` publication but before `restore.lock` unlink; real `server.js`
  reboot releases only that exact stale lock, keeps `dla.sqlite` byte-identical, and accepts
  keyless idempotent replay (`idempotent_replay: true`).
- **Restore disk-full, scheduler fencing, and external drift:**
  - Upload-stage `ENOSPC` (`createRestoreJobUploadMiddleware`) returns `500 RESTORE_DISK_FULL` with
    zero target mutation and zero `restore.lock`.
  - Apply-stage `ENOSPC` returns `500 RESTORE_DISK_FULL`, retains `restore.lock` and checkpointed
    `filesWritten`, immediately fences `BW-C10` (`restore-fenced`), and completes cleanly on
    restarted same-job resume once space returns.
  - External modification of a checkpointed file during interruption blocks resume with
    `409 RESTORE_CONFLICT` keeping `restore.lock`; explicit `POST /api/backup/restore/jobs/:id/abort`
    releases the lock cleanly while preserving on-disk files untouched.
  - Encrypted private flush `ENOSPC` (`openEncryptedRestoreDataset`) returns `RESTORE_DISK_FULL`
    with zero scratch residue before live mutation; `restoreDla` `SQLITE_FULL` fails closed without
    publishing `dla.sqlite`.
- **Real `BW-C13` -> `BW-C14` camera restore faults:** `restore-stage --min-free-bytes` fails closed
  (`INSUFFICIENT_SPACE`, no `restore-receipt.json`); missing receipt fails `restore-verify` with
  `SCRATCH_INCOMPLETE`; `merge-apply --min-free-bytes` fails closed (`INSUFFICIENT_SPACE`) leaving
  existing sentinel frames untouched; subsequent `merge-apply` completes and replays idempotently
  (`already_completed: true`) with `BW-C13` repo `verify --all` intact.

### C19-c: Invalid inputs, bad key material, and populated-host conflicts

- **Module:** `tools/blue-whale/bw-c19-failure-matrix/conflicts-and-inputs.js`
- **Suite:** `tests/blue-whale-bw-c19c-conflicts-matrix.test.js`

- **Invalid and hostile inputs through real `server.js` HTTP:** Unauthenticated `401` refusal,
  unknown explicit terrarium export (`400 BACKUP_SELECTION_UNKNOWN_TERRARIUM`), legacy endpoint
  selective-v2 rejection (`409 SELECTIVE_RESTORE_JOB_REQUIRED`), garbage non-ZIP, truncated ZIP,
  plain member `CHECKSUM_MISMATCH`, unsupported and duplicate-key manifests (`UNSUPPORTED_MANIFEST`),
  raw zip-slip (`../escape-bw-c19.txt`), Unix symlink entry, `notes/setup-token.txt` auth-path
  injection, `.keeper-reports/latest.json` derived-path injection, apply without preview
  (`409 RESTORE_JOB_PREVIEW_REQUIRED`), and invalid restore mode (`400 UNSUPPORTED_RESTORE_MODE`).
- **Expanded bad key material and confirmation binding (complementing `C18-b`):** Supplying key
  material against a plain archive (`400 BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH`), short/newline
  passphrases, malformed JSON recovery file, wrong-purpose recovery file, oversized (>8 KiB)
  recovery file, wrong Owner confirm password (`401`), single-use grant replay
  (`403 BACKUP_KEY_CONFIRMATION_REQUIRED`), and cross-phase (`preview` -> `apply`) grant reuse.
  Content-hashed directory snapshots confirm zero clean-host mutation and zero lingering locks.
- **Populated multi-terrarium host conflict proofs:**
  - Additive terrarium ID and file collision -> `409 RESTORE_CONFLICT` with zero mutation.
  - Overwrite role flip (animal enclosure vs. Room Reference) -> `409 RESTORE_ROLE_CONFLICT` with
    zero mutation.
  - Camera-prefix collision across camera-enabled enclosures -> `409 CAMERA_PREFIX_REQUIRED` before
    creating any directory or file.
  - Live caretaker observation appended (`POST /api/caretaker-note`) between preview and overwrite
    apply -> `409 RESTORE_CONFLICT`, preserving the live animal-care observation verbatim.
  - Positive control: disjoint arbitrary new terrarium ID restores cleanly in additive mode without
    modifying pre-existing enclosures or Room Reference.
  - Real `BW-C14` 4-way raw-camera merge conflicts (`size_mismatch`, `sha256_mismatch`,
    `type_mismatch`, `parent_type_mismatch`) refuse with `MERGE_CONFLICTS` without overwriting
    existing frames or partially merging sibling addable frames.

## Complete `BW-C01` Section 9 disaster fault-matrix reconciliation

| `BW-C01` §9 Failure Mode | Primary Executable Evidence | Observed Contract / Error Codes | Evidence Limits |
| --- | --- | --- | --- |
| **Total Host / Disk Loss** | `tests/blue-whale-bw-c18-clean-host-drills.test.js`, `tests/blue-whale-c20-i-integrated-proof.test.js` | Source destroyed before clean-host restore; all 6 categories + C14 raw media recover with fresh credentials | Synthetic local host; physical hardware replacement & real NAS separate |
| **Server Crash Mid-Export** | `tests/blue-whale-bw-c19a-capture-failures.test.js`, `tests/backup-export-jobs-staging.test.js`, `tests/backup-schedule-integration.test.js` | `SIGKILL` + restart sweeps unowned `.zip.tmp`/`.d`, never reports `ready` (`404`), preserves C09/C13 points | Synthetic `SIGKILL`; sudden physical power-loss fsync semantics not bench-tested |
| **Server Crash Mid-Restore** | `tests/blue-whale-bw-c19b-restore-failures.test.js`, `tests/restore-selective-lock-recovery.test.js`, `tests/sensor-authority-dla-restore-crash.test.js` | Rehydrates `interrupted` keeping `restore.lock`, blocks competing jobs (`409 RESTORE_LOCKED`), safe resume/abort, exact stale terminal lock recovery | Synthetic `SIGKILL` & injected checkpoints; per-file atomic resume (not global rollback) |
| **Storage Exhaustion (`ENOSPC`)** | `tests/blue-whale-bw-c19a-capture-failures.test.js`, `tests/blue-whale-bw-c19b-restore-failures.test.js`, `tests/routes-backup-capacity-preflight.test.js`, `tests/backup-recovery-restore-capacity-failures.test.js` | `BACKUP_EXPORT_DISK_FULL`, `507 BACKUP_DELIVERY_CAPACITY_INSUFFICIENT`, `BACKUP_DELIVERY_DISK_FULL`, `INSUFFICIENT_SPACE`, `RESTORE_DISK_FULL`, `SQLITE_FULL` | Injected `statfs`/`ENOSPC`/`SQLITE_FULL` and real C13/C14 capacity flags; not physical full disk |
| **Archive Payload Corruption** | `tests/blue-whale-bw-c18-clean-host-drills.test.js`, `tests/blue-whale-bw-c19c-conflicts-matrix.test.js`, `tests/restore-encrypted-jobs.test.js` | `CHECKSUM_MISMATCH`, `RESTORE_AUTHENTICATION_FAILED`, `RESTORE_ARCHIVE_INVALID`, `UNSUPPORTED_MANIFEST`; zero mutation | Synthetic byte-flip, truncation, and crafted manifests |
| **Semantic Source Corruption** | `tests/blue-whale-bw-c18-clean-host-drills.test.js`, `tests/backup-export-v2-file-backed-safety.test.js`, `tests/backup-sensor-authority-export.test.js` | Unparseable JSONL rows preserved verbatim under v2; DLA export rejects invalid schema/unresolved coordinator state | Synthetic fixtures; live production DB not inspected |
| **Missing Authoritative Root** | `tests/blue-whale-bw-c19a-capture-failures.test.js`, `tests/backup-health-storage.test.js` | `SOURCE_EMPTY`, `SENSOR_AUTHORITY_UNAVAILABLE`, corrupt registry export refusal, C11 `unavailable` | Synthetic absent/corrupt roots |
| **Undelivered Telemetry Before Cutoff** | `tests/blue-whale-c20-i-integrated-proof.test.js`, `tests/blue-whale-c02a-backup-profile.test.js`, `tests/backup-sensor-authority-export.test.js` | Backup preserves proven server-commit snapshot cutoff; no synthetic ACKs or fabricated readings | Offline snapshot boundary; physical Pi partition separate |
| **Restoration Without Original Pi** | `tests/blue-whale-bw-c18-clean-host-drills.test.js`, `tests/blue-whale-c20-i-integrated-proof.test.js` | Unreachable `PI_API_URL` (`live_pi_unavailable: true`), read-only Trends & Reports succeed, live ingest stays dormant | Loopback unreachable port; physical Pi trust re-enrolment separate |
| **Surviving Pi Replay After Restore** | `tests/restored-installation-guards.test.js`, `tests/blue-whale-c20-i-integrated-proof.test.js`, `tests/gate6b/r1-readiness-security.test.js` | Restored install fails closed on machine ingest (`503 RESTORED_MACHINE_UNAVAILABLE`) and live mutations (`403 RESTORED_INSTALLATION_READ_ONLY`) | Isolated server guard proof; physical Pi re-enrolment is separate ops |
| **Restore ID & Path Conflicts** | `tests/blue-whale-bw-c19c-conflicts-matrix.test.js`, `tests/restore-preview.test.js`, `tests/routes-backup-restore-jobs-apply-failures.test.js` | Zip-slip/symlink/auth/derived-path rejections; `409 RESTORE_CONFLICT`, `409 RESTORE_ROLE_CONFLICT`, `409 CAMERA_PREFIX_REQUIRED`; disjoint additive control passes | Synthetic populated multi-terrarium fixtures |
| **Incorrect AES Passphrase** | `tests/blue-whale-bw-c18-clean-host-drills.test.js`, `tests/blue-whale-bw-c19c-conflicts-matrix.test.js`, `tests/restore-encrypted-edge-coverage.test.js` | `BACKUP_KEY_INVALID_INPUT`, `RESTORE_AUTHENTICATION_FAILED`, `BACKUP_KEY_RECOVERY_FILE_INVALID`, `BACKUP_KEY_CONFIRMATION_INVALID`, `BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH` | Synthetic generated keys; no real keeper keys |
| **Missing Destination / Network Copy** | `tests/blue-whale-bw-c19a-capture-failures.test.js`, `tests/services-backup-destinations-durable.test.js` | `503 BACKUP_DELIVERY_DESTINATION_UNAVAILABLE`, C10 preflight fail-closed with growing RPO, C11 `previous_observed` retention | Local directory removal & inode substitution; real NFS/SMB mounts separately held |
| **Raw Media Merge Conflicts** | `tests/blue-whale-bw-c19c-conflicts-matrix.test.js`, `raw_camera_backup/tests/test_restore_merge.py`, `raw_camera_backup/tests/test_restore_faults.py` | `can_apply: false`, `MERGE_CONFLICTS` across all 4 conflict reasons, zero target overwrites, zero partial sibling writes | Local `0700` scratch/target; live camera directory merges remain held |

## Blue Whale 20-package closeout reconciliation

`C19-c` completes `BW-C19` only. Final Project Blue Whale closeout (`status: complete`) is **not**
recorded here because required parent deliverables and operational holds remain open:

- **Delivered on `master` (source-merged, offline/default-off where applicable):** `BW-C01`,
  `BW-C02`, `BW-C03` (bounded private verification), `BW-C04`, `BW-C05`, `BW-C06`, `BW-C07`,
  `BW-C08`, `BW-C09`, `BW-C10` (default-off), `BW-C11`, `BW-C12` (fallback approved; Restic
  history retained as `INCOMPLETE`), `BW-C13`, `BW-C14`, `BW-C15-a` (read-only preview + pre-C15-b
  hardening), `BW-C17`, `BW-C18`, `BW-C19`, and `BW-C20` (`F` + `I`).
- **Remaining open parents blocking project closeout:** `BW-C15-b` (explicitly authorized confirmed
  archive/camera pruning apply) and `BW-C16` (`C16-a`/`C16-b`/`C16-c` proof-bound canonical sensor
  retention/GC).
- **Remaining operational holds:** `BW-C10` live schedule activation, `BW-C15-b`/`BW-C16`
  destructive apply, live camera merges/SSH key provisioning, physical NAS qualification, and
  application deployment.

## Focused acceptance command

```sh
npx jest --coverage=false --runInBand --runTestsByPath \
  tests/blue-whale-bw-c18-clean-host-drills.test.js \
  tests/blue-whale-bw-c19a-capture-failures.test.js \
  tests/blue-whale-bw-c19b-restore-failures.test.js \
  tests/blue-whale-bw-c19c-conflicts-matrix.test.js
```
