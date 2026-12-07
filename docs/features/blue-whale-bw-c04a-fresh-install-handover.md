# BW-C04-a: Fresh-install handover and backup-point historical readiness

## Authority, scope, and preserved holds

Following closure of `BW-C20:F` (Owner acceptance of the doubled Strategy B numeric operating
envelope limits alongside merged `C20-Fa` PR #1060/#1061 and `C20-Fb` PR #1071/#1072) and the
verified `BW-C03-a` isolated private real-dataset export/DLA rehearsal, `BW-C04-a` establishes
supported fresh-install handover and read-only backup-point historical readiness acceptance without
any original Raspberry Pi or live sensor-trust dependency.

- **Delivered runtime reuse:** Consumes the existing restored-installation runtime
  (`lib/server-wiring/restored-installation-group.js`), read-only DLA historical reader
  (`lib/sensor-backup-history.js` + `openDlaReadOnly`), completed applied-job validation
  (`lib/backup-recovery/completed-job.js`), format-2 restore/fresh marker primitives
  (`lib/app-data-format-marker-core.js`, `scripts/initialize-source-install-marker.js`), and setup
  readiness projection (`lib/services/setup.js` -> `GET /api/setup-checks`).
- **Frozen pin preservation:** `package.json`, `lib/authorization.js`, `server.js`, and all
  `BW-C20-BABYLON-SOURCE-01` source inputs remain unchanged.
- **Explicit operational holds:** This contract delivers offline handover verification and read-only
  Setup Validation presentation only. Live sensor re-enrolment/trust activation, scheduling
  (`BW-C10`), retention/pruning (`BW-C15`/`C16`), live camera merges, SSH key edits, and
  application deployment remain separately held.

## Fresh-install vs. restored format-2 marker boundary

Gaia separates clean empty fresh installs from verified restored installations through strictly
typed format-2 provenance in `evergreen-installation-state/app-data-format.json` (mode `0600` inside
a `0700` state directory):

| Provenance (`initialized_from`) | Creator | Allowed consumer | Refusal invariant |
| --- | --- | --- | --- |
| `fresh_source_install` | `scripts/initialize-source-install-marker.js` (`--apply` / `--native --apply`) on empty `0700` roots only | Ordinary fresh startup | Refuses populated or already-restored roots; rejected by `readCompletedRestoreJob` and `resolveRestoredInstallationContext` if presented for a restored job. |
| `verified_isolated_backup_restore` | `initializeRestoreMarker` during verified restore materialization, bound to `restore_operation_id` and `restore_point_binding` | Restored-installation startup (`GAIA_RESTORED_JOB`) | Refuses `initialize-source-install-marker.js` without altering the marker or restored data. |

## Backup-point readiness contract and Setup Validation handover

When started with a validated completed restore job (`GAIA_RESTORED_JOB`, `GAIA_RESTORED_HISTORY_DB`,
`LOCAL_AUTH_ENABLED=1`, `SENSOR_HISTORY_SOURCE=server`), Gaia binds strictly to `127.0.0.1`, disables
all operational trust/Pi/SMTP/AI/live-monitor settings, and decouples historical query readiness
from live ingest availability:

- **Readiness DTO (`GET /api/setup-checks`):**
  - `readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false, backupCutoff }`
  - `backupCutoff` / `backup_cutoff`: canonical UTC timestamp of the restored backup point.
  - Configured terrarium camera capability checks report `status: "info"` with an offline
    historical summary, while terrarium sensor capability checks report `status: "info"`,
    `check_state: "historical"`, and `code: "HISTORICAL_RESTORED"` — both with zero outbound Pi
    requests.
- **Setup Validation UI (`public/app/features/setup-validation.js`):**
  - When `data.readiness?.historicalReadReady === true`, `.setup-validation-summary` displays the
    informational `Historical read-only` badge, the escaped backup cutoff timestamp when present,
    and explicit status copy distinguishing read-only historical availability from offline live
    sensor ingest and hardware.
  - Live `Retest` actions (`data-action="setup-retest"`) are omitted in restored read-only mode
    (matching the server's `403 RESTORED_INSTALLATION_READ_ONLY` gate), and **no** default
    "Activate" control is rendered.
  - Non-restored rendering remains byte-for-byte unchanged.

## Historical usability vs. disabled live ingest

On a restored backup-point installation with a freshly created Owner account (via generated
`setup-token.txt` and `POST /api/auth/setup`, surviving restart with `409` on repeat setup):

- **Served read-only up to backup cutoff:**
  - Sensor history (`GET /api/sensors/history` v1 and v2, excluding migration premap exclusions),
  - Logical sensor series (`GET /api/sensors/logical-series` v1 and v2),
  - Sensor trends (`GET /api/sensor-trends` v1 and v2),
  - Observations (`GET /api/observations`),
  - On-demand deterministic historical reports (`GET /api/reports`) compiled read-only from the
    restored DLA and notes up to the backup cutoff; `.keeper-reports` saved latest snapshots are
    excluded from portable backups by design, so `GET /api/reports/latest` reports absent and stays
    absent after read-only report queries (the browser **Generate report** control still posts to
    the blocked `POST /api/reports` route and remains a separately scoped restored-UX follow-up),
  - Baseline, resident notes, weights, profiles, and historical media.
- **Enforced fail-closed boundaries:**
  - Explicit unknown terrarium identifiers are rejected and never fall back to another enclosure.
  - Live sensor ingest (`POST /api/node/v1/sensor-batches` and legacy `POST /api/sensors/ingest`),
    machine authority (`POST /api/sensor-authority/nodes`), live camera
    (`GET /api/cameras/:id/live`), report generation (`POST /api/reports`), setup retest
    (`POST /api/setup-checks/retest`), and arbitrary writes fail closed (`403` / `503`) with zero
    outbound Pi/network calls.

## Focused acceptance

- **Backend / E2E handover (unconditional, zero skips, no Restic required):**
  `tests/blue-whale-c04a-handover.test.js`, alongside existing
  `tests/restored-installation-runtime.test.js`, `tests/restored-installation-guards.test.js`, and
  `tests/initialize-source-install-marker.test.js`.
- **Frontend Setup Validation unit suite:** `tests/frontend/setup-validation.vitest.js`.
- **Downstream consumer:** Unlocks `BW-C20:I` (integrated all-category proof) and `BW-C17`
  (first-run/unified restore UX) without bypassing any operational hold.
