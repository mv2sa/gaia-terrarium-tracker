# BW-C10 (`C10-a` + `C10-b`): Opt-in, restart-safe daily all-category backup scheduling

## Authority, scope, and preserved holds

Unlocked by merged **`BW-C20:I`** (`PR #1196`, `f90e128c`) alongside `BW-C02`, `BW-C09`, and
`BW-C13`, `BW-C10` delivers an explicit opt-in, **default-off** (`schedule_enabled: false`) daily
all-category backup scheduler with restart-safe durable tracking, missed-run catch-up without
duplicate runs, idempotency, honest failure/RPO accounting, and fail-closed restored-installation
disabling.

- **Preserved frozen pins:** `lib/schedulers.js`, `lib/backup-export.js`,
  `lib/backup-v2-categories.js`, `lib/backup-selective-baseline-capture.js`,
  `lib/authorization.js`, `lib/application-authorization.js`, `package.json`,
  `lib/backup-recovery/resources.js`, `lib/services/backup-destinations.js`,
  `lib/services/backup-keys.js`, and `raw_camera_backup/` remain untouched.
- **No new HTTP routes or UI in `BW-C10`:** Consistent with `BW-C13`/`BW-C14` and the Option B
  `C10 -> C11` edge, `BW-C10` exposes its frozen, path-redacted `getStatus()` DTO and durable
  journal directly for `BW-C11` to surface in the backup health/storage view without touching auth
  policy tables or frontend assets.
- **Preserved operational holds:** Source merge activates nothing. Zero live scheduling activation,
  zero live data/camera mutation, zero live camera merges, zero SSH key/`authorized_keys` edits,
  zero retention/pruning (`BW-C15`/`C16`), and zero deployment are authorized by this deliverable.

## Opt-in configuration contract (`lib/backup-schedule-config.js`)

Scheduling is strictly default-off unless **both** `BACKUP_SCHEDULE_ENABLED=1` and a valid strict
v1 `BACKUP_SCHEDULE_JSON` (bounded to 32 KiB, duplicate keys/comments/trailing commas/unpaired
surrogates rejected via `jsonc-parser`) are provided. When absent or `'0'`, the scheduler performs
zero filesystem probes, creates zero directories, and registers zero timers.

| Field | Contract | Default / Cap |
| --- | --- | --- |
| `version` | Exact integer `1` | Required |
| `hour`, `minute` | Daily civil start time (`0..23`, `0..59`) | Required |
| `timezone` | Valid IANA timezone string | `INSTALLATION_TIMEZONE` / `Etc/UTC` |
| `destinationId` | Registered `BW-C09` destination ID present in `BACKUP_DESTINATIONS_JSON` | Required |
| `encryptionMode` | Exact string `'plain'` (explicit opt-in acknowledgment matching `BW-C20:I`; leaves C07 live-Owner key custody untouched) | Required |
| `appPhaseTimeoutSeconds` | Track 1 (App+DLA export + C09 verified publication) wall budget; absorbs `BW-C03-a` real-scale `118.5–132.9 s` timing without altering C20:F's `120 s` cap or `15 s` G2 drain | Default `600 s`, hard cap `1800 s` |
| `cameraPhaseTimeoutSeconds` | Track 2 (`raw_camera_backup backup`) wall budget (`--wall-seconds`) | Default `1800 s`, hard cap `7200 s` |
| `pythonBin` | Canonical absolute approved Python 3 executable (`/usr/bin/python3`, `/usr/local/bin/python3`, `/bin/python3`) | `/usr/bin/python3` |
| `scriptMode` | `'zipapp'` (canonical non-writable `zipappPath` with trusted ancestry, disjoint from data roots, single-fd verified + optional `zipappSha256`; required in standard container images because `Dockerfile` does not bundle `raw_camera_backup/`) or `'module'` (repo checkout mode verifying `raw_camera_backup/cli.py`) | `'zipapp'` |
| `camera` | Strict object with canonical `dest`, `sourceMode` (`'local' \| 'ssh'`), optional capacity/witness flags, and mode-exclusive source flags (`local`: `sourceDir` + `registryFile`, never `--batch`; `ssh`: `sourceSsh` + `--batch` + mutually exclusive `forcedCommand` or `remoteCommand`, never `--registry-file`) | Required |

Durable state lives outside `NOTES_DIR` at `BACKUP_SCHEDULE_STATE_DIR` or default sibling
`dirname(NOTES_DIR)/backup-scheduler-state` (mode `0700`). Both `stateDir` and `camera.dest` are
added to `backupDestinationExcludedRoots` and checked for pairwise lexical and canonical
(`comparisonPath` / `dev:ino`) disjointness against `NOTES_DIR`, `TIMELAPSE_DIR`, the C09
destination root, staging/auth/recovery roots, and each other.

## Two-track all-category cycle and publication boundary

Every scheduled cycle runs a single unified implementation (`lib/backup-schedule-runner.js` +
`lib/services/backup-scheduler.js`) across two coordinated tracks:

1. **Preflight both tracks before writing Track 1 bytes:** Confirms restore fence/lock clear,
   manual export idle (`backupExportState.activeJobId === null`), `sensorAuthorityAvailable`, C09
   destination available, and fast read-only `raw_camera_backup status --dest <camera.dest>` with
   zero `corrupt_points` and zero `incomplete_publications`.
2. **Track 1 (Application + Canonical Sensor Authority -> C09 destination):**
   - Explicitly selects **all six** `CATEGORY_IDS` (`core`, `observations`, `reports`, `uploads`,
     `sensor_cache`, `sensor_authority`) across all registered terrariums (`sensorAuthorityArchiveEnabled: true`),
     runs frozen `createBackupArchiveToFile` into a per-attempt private `0700` staging directory
     inside `stateDir`, and verifies post-export that all six categories are `included`.
   - Publishes into the C09 destination root under the strictly distinct scheduled namespace
     `scheduled-backup-<attemptId>.{zip,tmp,receipt.json,receipt.tmp}` (`lib/backup-schedule-publication.js`),
     reusing C09's descriptor-pinned root checks, capacity assessment (`assessFutureAllocations`),
     exclusive temp creation, bounded-memory streaming + SHA-256, temp readback, create-only hard
     link, published readback, and canonical v1 scheduled receipt disclosing `encryption: "plain"`,
     `capture_mode: "full-selective-v2-dla"`, `risk_condition`, and `independence: "unverified"`.
   - C09's manual `backup-delivery-*` namespace and live-Owner HTTP guards remain untouched.
3. **Track 2 (Raw Camera Media -> `BW-C13` CLI):**
   - Spawns `pythonBin` with `-I -S -B` in a detached process group (`detached: true`,
     `shell: false`) with a minimal secret-free environment (`PATH`, `LC_ALL=C`, `TZ`, `TMPDIR`,
     and `HOME` only in `ssh` mode), validates `ok === true && receipt.status === 'VERIFIED_RAW_CAMERA_POINT'`,
     and converts `inventory_ns` without float precision loss using `BigInt`.
4. **Complete-success publication only:** `latestVerifiedCycle` updates **only** when BOTH Track 1
   and Track 2 verify within the same attempt. Conservative cycle cutoff is
   `min(min(appGeneratedAt, sensorSnapshotTime), cameraInventoryIso)`, with individual track
   cutoffs and `trackSkewSeconds` recorded honestly. Separate `protected_resident_profile` and
   `keeper_continuity` authorities remain explicitly disclosed under
   `specialized_authorities_excluded`.

## Restart safety, DST calendar, anti-retry-storm, and restored-mode guards

- **DST-safe civil schedule day (`lib/backup-schedule-calendar.js`):** `latestDueScheduleDay()`
  evaluates civil wall-clock tuples via `partsAt(nowMs, timezone)` with `Number(parts.hour) % 24`
  (handling ICU midnight `"24"` and DST spring-forward/fall-back cleanly) from a unified 60s tick
  plus startup catch-up. Offline spans across multiple days trigger **one** catch-up cycle; once
  `scheduleDay` is `verified`, repeat ticks and restarts are idempotent no-ops.
- **Crash recovery & multi-process safety (`lib/backup-schedule-journal.js`):** On boot,
  `.backup-schedule-journal.json` (mode `0600`, pinned root identity, fail-closed on stray `.tmp`
  or corruption) transitions any crash-stranded `running` cycle to `interrupted` while charging
  `attemptsForDay` (preventing unbounded crash-loop retries) and retaining already-published Track 1/2
  artifacts as immutable audit evidence (never auto-deleted, never spliced across restarts). Every
  run acquires a kernel-backed exclusive `flock(2)` on the pinned `stateDir` descriptor (automatically
  released by the kernel on process exit or `SIGKILL`, with `O_CLOEXEC` preventing child inheritance)
  and reloads durable journal state under lock before checking
  monotonic `latestVerifiedCycle.scheduleDay >= dueDay` (preventing DST fall-back repeated-hour
  regressions and multi-process duplicate runs).
- **Anti-retry-storm & honest RPO aging:** Transient faults back off up to `3` attempts/day
  (`5 m`, `15 m`, `60 m`). Non-transient faults (`INCOMPLETE_PUBLICATION`, `INTEGRITY`,
  `SOURCE_FILES_REMOVED`, `DESTINATION_CHANGED`, `INSUFFICIENT_SPACE`/`INSUFFICIENT_INODES`,
  capacity/disk-full, unavailable sensor authority, publication/readback/close uncertainty) latch
  immediately without re-running Track 1. Camera latches (`INCOMPLETE_PUBLICATION`, `INTEGRITY`)
  clear only after fresh `raw_camera_backup status` confirms resolution; Track 1 destination
  uncertainty latches remain latched across days until explicitly reconciled. Failed or partial
  attempts never overwrite `latestVerifiedCycle`, so `rpo_age_seconds` increases honestly.
- **Shutdown & restore fencing:** `runtimeLifecycle.registerProducer` aborts active cycles at t=0s
  and terminates the detached Python/SSH process group (`SIGTERM` -> 2.5s `SIGKILL`).
  `onRestoreMutation` immediately latches `restoreFenced` and aborts active cycles.
  `lib/server-wiring/restored-installation-group.js` rejects startup
  (`RESTORED_OPERATIONAL_TRUST_REJECTED`) if `BACKUP_SCHEDULE_ENABLED` or
  `BACKUP_DESTINATIONS_ENABLED` is enabled, strips schedule and destination variables in
  `sanitizedEnv`, and boots with both disabled.
