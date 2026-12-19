# BW-C11: Backup health and storage UX

## Authority, scope, and preserved holds

Following merged delivery of `BW-C08` (capacity preflight), `BW-C10` (default-off daily all-category
backup scheduler, PR `#1198`), `BW-C13`/`BW-C14` (raw camera backup and scratch restore/merge, PRs
`#1182`/`#1189`), `BW-C20` (`F+I`, PR `#1196`), and `BW-C17` (first-run onboarding and unified
restore UX, PR `#1202`), `BW-C11` delivers an installation-wide, Owner-only **Backup health &
storage** dashboard inside **Settings -> Data & Support -> Backup & Restore**.

- **Frozen contract and route boundaries:** All 32 `BW-C20-BABYLON-SOURCE-01` pinned files
  (including `lib/backup-export.js`, `lib/backup-v2-categories.js`,
  `lib/backup-selective-baseline-capture.js`, and `lib/schedulers.js`), `lib/authorization.js`,
  `lib/application-authorization.js`, `server.js`, and `package.json` remain untouched. No new HTTP
  routes or authorization-table entries are added.
- **Experimental visibility gate:** The dashboard sits inside Settings -> Data & Support behind the
  existing `blue_whale` experimental switch (`docs/features/experimental-features.md`) and requires
  an authenticated non-Demo Owner session. Hidden, inactive, Demo, Keeper, and disposed views issue
  zero health or camera-status requests.
- **Preserved operational holds:** Source merge activates nothing. Zero live activation of `BW-C10`
  scheduling, zero `BW-C15`/`BW-C16` retention or pruning, zero SSH/`authorized_keys` edits, zero
  live camera merges, zero sensor-authority activation, and zero deployment or container restarts
  are authorized by this deliverable.

## Read-only HTTP and service contract

`BW-C11` extends the existing Owner-classified `GET /api/backup/export/options` endpoint with
strict opt-in query parameters while leaving unqualified requests byte-compatible:

- **Plain `GET /api/backup/export/options`:** Unchanged response shape and behavior (zero storage
  enumeration, zero scheduler journal inspection, zero camera subprocess).
- **`GET /api/backup/export/options?include_health=1`:** Appends top-level `health`
  (`health_version: 1`) with `Cache-Control: no-store, no-cache, must-revalidate`. Never spawns
  `raw_camera_backup status`.
- **`GET /api/backup/export/options?include_health=1&include_camera_status=1`:** Additionally runs
  one bounded, single-flight, read-only `raw_camera_backup status --dest <dest>` check against a
  validated locally accessible camera repository and populates `health.camera_repository`.
- **Strict query validation:** Any unrecognized or repeated value for `include_health` or
  `include_camera_status` (or `include_camera_status=1` without `include_health=1`) returns HTTP
  `400` (`BACKUP_HEALTH_QUERY_INVALID`).

### Side-effect-free scheduler inspection

`BW-C10`'s `backupScheduler.getStatus()` initializes/reconciles durable journal state and can latch
the live scheduler's `blocked` state on transient read faults. `BW-C11` never calls `getStatus()`
from HTTP `GET`. Instead:

- `lib/backup-health-schedule-readonly.js` (`readScheduleJournalReadOnly`) inspects
  `stateDir` through a non-creating, descriptor-pinned root (`create = false`), checks the restore
  fence marker and canonical journal bytes, takes no `flock`, runs no reconciliation, and mutates
  no shared state.
- `backupScheduler.inspectStatus()` uses in-memory state only while an active in-process cycle is
  running and otherwise reads into a throwaway result. A missing `stateDir` reports
  `state: "unprotected"` without creating directories; a transient `.tmp` file or read fault
  reports `state: "journal-unavailable"` for that response only without poisoning future scheduler
  runs.
- **Disabled and restored honesty:** When scheduling is disabled (`BACKUP_SCHEDULE_ENABLED` unset
  or `0`) or invalid, `inspectStatus()` performs zero filesystem I/O and emits
  `history_visibility: "not_inspected_when_disabled"` or `"not_inspected_config_invalid"`, so the
  UI states plainly that scheduled history is not inspected while scheduling is disabled rather
  than implying that no backup has ever existed. Restored installations (`GAIA_RESTORED_JOB`)
  report scheduling disabled and `restore_fenced: true` with zero journal or camera reads.

### Honest recovery-point freshness and integrity disclosures

Per [`BW-C01` Section 8.2](blue-whale-bw-c01-coverage-recovery-contract.md#82-honest-timing-semantics-freshness-and-lag-accounting),
the Owner approved a daily start cadence without setting a hard maximum freshness bound:

- `health.schedule.freshness_policy` is `"informational_only_c01_undecided"`. The dashboard displays
  the exact cutoff timestamp, actual elapsed age (`rpo_age_seconds`), completion time, next civil
  scheduled day/time/timezone, and schedule states (`ready`, `missed_run_pending`, `running`,
  `failed`, `reconciliation-required`, `restore-fenced`, `unprotected`, `disabled`,
  `invalid-configuration`, `journal-unavailable`) without inventing an arbitrary numeric healthy or
  stale cutoff.
- Failed, cancelled, interrupted, or partial attempts never overwrite `latest_verified_cycle`; age
  continues increasing honestly until all categories verify together.
- Verified cycle disclosures explicitly state plain encryption (`encryption: "plain"`), unverified
  fault-domain independence (`independence: "unverified"`, alongside Track 1 `risk_condition`),
  excluded specialized authorities (`protected_resident_profile` and `keeper_continuity`), and that
  recorded publication verification is not a full historical-media readback scrub.

## Explicit read-only raw camera repository observer (`BW-C13`)

Standalone camera repository inspection works independently of `BW-C10` schedule activation:

- Configured via optional strict `BACKUP_CAMERA_STATUS_JSON` (version `1`, canonical absolute
  `dest` disjoint from all excluded application/source/data roots, approved `pythonBin`, verified
  `scriptMode` of `zipapp` or `module`, and optional canonical absolute `mountWitnessFile` pointing
  to a private `0600` JSON mount witness with `mount_point`, `root`, `fs_type`, `source`, and
  `major_minor`; standalone HTTP raw camera retention apply fails closed unless `mountWitnessFile`
  is configured and verified against the live destination mount). When omitted, an active valid
  `BW-C10` schedule camera destination is reused if present; otherwise the observer reports
  `state: "not_configured"` with zero filesystem probes or spawns.
- Client requests never supply filesystem paths. SSH execution, automatic polling, background
  checks, `backup`, `verify`, and `recover-publication` are never invoked.
- Reuses `lib/backup-schedule-runner.js`'s verified `python3 -I -S -B` invocation, 30-second status
  deadline, 512 KiB output cap, detached process-group `SIGTERM`/`SIGKILL` cleanup, and single-flight
  coalescing. Large integers (`inventory_ns`, `bytes`, `observed_bytes`) are extracted losslessly
  as decimal strings.
- A camera-only point never counts as a complete application, sensor, and media recovery point
  (`counts_as_complete_recovery_point: false`). If an explicit refresh fails, the observer retains
  the prior successful snapshot under `previous_observed` with its original `checked_at` timestamp
  so the UI labels it honestly as older evidence.

## Bounded source storage inventory and per-pool headroom

`lib/backup-health-storage.js` performs asynchronous, metadata-only (`lstat` with BigInt)
enumeration of admitted roots under finite entry, depth, and duration caps:

| Category ID | Included source records | Attribution and exclusion notes |
| --- | --- | --- |
| `care_records` | `terrariums.json`, enclosure `config.json`, baselines, resident weight/length care logs, whole daily `*-observations.jsonl`, saved reports/diagnostics | Whole mixed observation files (no per-row prose parsing). Excludes `auth/`, secrets, operational tooling, staging, and Demo workspaces. |
| `media_uploads` | Uploaded enclosure `photos/**`, resident reference media, custom icons, enclosure branding | Stored inside `NOTES_DIR`; covered by portable archives. |
| `media_raw_camera` | Regular non-symlink `.jpg`/`.jpeg` frames in `TIMELAPSE_DIR` | Excludes generated timelapse videos (`PUBLIC_DIR/timelapse/**`). |
| `sensor_cache` | Daily `sensors/YYYY-MM-DD-sensors.jsonl` under registered terrariums | Local cache only; distinct from canonical sensor database. |
| `database_files` | `sensor-authority.db` plus existing `-wal` and `-shm` sidecars | Measured via `lstat` only; never opens SQLite, checkpoints WAL, or creates sidecars. |

- **Strict registry honesty:** Reads `terrariums.json` through the ancestor-pinned `notesDir`
  descriptor (`O_NOFOLLOW | O_NONBLOCK`, 1 MiB cap), checks `terrariums.json.publication-journal`
  both before and after the read, and enforces strict registry shape and unique-ID validation,
  sharing that single admitted snapshot with the opt-in export-options response. An unreadable,
  pending-publication, symlinked, or corrupt registry marks notes-based categories `unavailable`
  instead of pretending the fleet is empty.
- **Symlink safety and bounds:** Never follows symlinks or non-regular entries; skipped entries
  increment `omitted_entries` and mark the category `partial`. Reaching scan bounds sets
  `truncated: true` and `status: "partial"`.
- **Separate units and non-summed headroom:** Source logical bytes (`st_size`), Track 1 archive
  bytes, and C13 hardlink-deduplicated repository allocation (`observed_bytes`) are kept separate.
  Free filesystem headroom reuses `assessFutureAllocations` from `lib/backup-capacity-preflight.js`
  to collapse shared devices into verified pools and keep unpooled, provisional, divergent, or
  unavailable roots explicitly qualified without summing free bytes across pools.
- **Scheduled destination identity:** Sample the registered destination through its pinned directory
  descriptor and verify placement on both sides of the measurement. If it is missing, replaced,
  moves during sampling or fails to close, show its capacity as unavailable. Never substitute a
  parent filesystem or replacement directory. Retain other measurements and the admitted registry.

## UI, accessibility, and downstream seams

- Rendered above `#backup-selective` inside Settings -> Data & Support using Picasso design tokens
  (`public/css/31-backup-health.css`), lazy-loaded from `public/app/features/backup-restore/index.js`.
- Retains `#btn-download-backup` as the sole `.btn.primary` CTA in Backup & Restore; dashboard
  actions use `.btn.secondary.small`.
- Reuses existing `backupKeyWorkflow` status snapshots for key failure/recovery/acknowledgement
  alerts without duplicating `/api/backup/keys/status` requests or handling key material.
- Supports desktop (`1280px`), tablet (`768px`), mobile (`390px` and `320px`), and `200%` text size
  reflow without clipping or horizontal overflow, with synthetic showcase coverage on `/style-guide`
  and registered visual comparisons in `tests/visual/backup-health.spec.js`.
- **Downstream `BW-C15` / `BW-C16` boundary:** Exposes measurement scopes, timestamps, category
  totals, and qualified repository allocation as read-only observability only. It creates no
  pruning candidates, no automatic deletion, and no `BW-C16` canonical sensor retention proof.
