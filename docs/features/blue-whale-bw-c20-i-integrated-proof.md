# BW-C20:I (C20-Ia): Integrated all-category proof

## Authority, scope, and preserved holds

Following completion of all seven Option B prerequisites (`BW-C20:F`, `BW-C02`, `BW-C03`, `BW-C04`,
`BW-C09`, `BW-C13`, and `BW-C14`), `BW-C20:I` (`C20-Ia`) establishes the integrated all-category
offline proof across application data, canonical sensor DLA, verified destination delivery, raw
camera media backup/scratch restore/merge, and clean-host restored startup.

- **Composition without a new framework:** Composes the delivered repository primitives directly —
  `createSelectiveBackupArchiveToFile` (`lib/backup-selective-export.js`),
  `createBackupDestinationService` (`lib/services/backup-destinations.js`),
  `restoreDla` / `openDlaReadOnly` (`lib/sensor-authority-dla/`),
  `raw_camera_backup` CLI (`backup`, `verify`, `status`, `restore-stage`, `restore-verify`,
  `merge-preview`, `merge-apply`), `initializeRestoreMarker` (`lib/app-data-format-marker-core.js`),
  `readCompletedRestoreJob` (`lib/backup-recovery/completed-job.js`), and real `server.js` restored
  startup (`lib/server-wiring/restored-installation-group.js`).
- **Non-authority boundary:** This qualification proves offline all-category integration on
  generated data (`authority: false`, `productionActivated: false`). It does **not** authorize
  production engine/format cutover, live data mutation, live camera merges, SSH key edits,
  scheduling (`BW-C10`), retention/pruning (`BW-C15`/`C16`), or application deployment.
- **Preserved limits and pins:** `package.json`, `server.js`, `lib/authorization.js`, all
  `BW-C20-BABYLON-SOURCE-01` source inputs, and existing hard caps (`120 s` operation ceiling,
  `2 GiB` logical temp allocation, `5,000` entries, `50 MiB/file`, `512 MiB` uncompressed aggregate
  payload, `512 MiB` private SQLite snapshot) remain unchanged. Real-scale export duration observed
  during `BW-C03-a` (`118.5–132.9 s` for 242,155 events) remains an explicit planning input for
  downstream scheduling (`BW-C10`), not a silent cap waiver here.

## Positive all-category integration and cross-root closure

The unconditional acceptance suite (`tests/blue-whale-c20-i-integrated-proof.test.js`, zero skips,
zero Restic dependency) establishes end-to-end recovery across distinct admitted `0700` roots:

1. **Multi-terrarium all-category capture:** Exports a generated multi-terrarium source (including
   a custom non-hardcoded enclosure) with populated payloads across all six v2 portable categories
   (`core`: registry, baseline, config; `observations`: confirmed caretaker note plus excluded
   candidate line; `reports`: timestamped diagnostic snapshot; `uploads`: uploaded photo;
   `sensor_cache`: daily sensor cache JSONL; `sensor_authority`: V10 SQLite with readings, gap and
   heater markers, revisions, logical series, premap exclusion, and dropped credential canary) into
   a selective-v2 ZIP, verifying zero SQLite headers, `CREDENTIAL_DROP_CANARY`, or source-path
   leaks.
2. **Verified destination delivery (`BW-C09`):** Streams the settled producer-side ZIP file through
   `createBackupDestinationService` to a separate registered local destination root with explicit
   risk acknowledgement (`independence: "unverified"` — never claiming physical fault-domain
   independence from a local copy), verifying atomic create-only publication, independent SHA-256
   readback, durable receipt free of host paths/session IDs/canaries, and released source hold.
3. **Raw camera media capture (`BW-C13`):** Captures valid `YYYY/MM/DD/<prefix><14digits>.jpg` raw
   frames and non-secret registry provenance into a separate `0700` camera backup repository via
   `raw_camera_backup backup` and verifies full SHA-256 readback via `verify --all`.
4. **Source-host destruction before recovery:** Deletes the entire original source workspace,
   initial export staging archive, and producer-side `BW-C09` settled source file before clean-host
   reconstruction begins, proving zero remaining dependency on the source host or original Pi.
5. **Clean-host reconstruction (`BW-C04` + `BW-C14`):**
   - Parses and validates `backup-manifest.json` strictly from the `BW-C09` destination ZIP bytes
     (`readBackupManifest`), verifies every extracted `notes/` payload's exact size and SHA-256
     against the delivered manifest, confirms all six seeded category payloads match pre-capture
     bytes, restores the canonical sensor DLA via `restoreDla`, and verifies via `openDlaReadOnly`
     that both the physical premap-excluded event and its exclusion row survive in the DLA.
   - Stages and verifies raw camera media strictly from the `BW-C13` backup repository into
     disjoint `0700` scratch (`nlink == 1`, full SHA-256 scrub), previews with zero mutations,
     applies a confirmation-bound non-destructive merge into the clean-host `timelapseDir`, and
     confirms idempotent repeat apply (`already_completed: true`) while leaving the `BW-C13`
     repository intact (`verify --all`).
   - Only after all category outputs (including `BW-C14` raw media) are verified, binds the
     format-2 `verified_isolated_backup_restore` marker and completed applied restore job
     (`readCompletedRestoreJob`). Separate protected resident-profile and keeper-continuity
     archives (`BW-C07`/protected export) remain outside the selective-v2 ZIP + C13 artifact pair
     and are represented by empty clean-host continuity evidence bound to the restore job.
   - Confirms distinct directory root identities (`dev:ino`) across destination, camera repository,
     scratch, and all six clean-host installation directories (`notes`, `profile`, `timelapse`,
     `authority`, `installationState`, and managed `sensor-history`).
6. **Clean-host HTTP and restart proof (`server.js`):**
   - Boots real `server.js` on IPv4 loopback (ephemeral port `0` per launch) with `PI_API_URL`
     aimed at a local trap server asserting zero outbound requests.
   - Completes fresh Owner setup (`setup-token.txt` -> `POST /api/auth/setup` -> login) and
     verifies `GET /api/setup-checks` (`historicalReadReady: true`, `liveIngestReady: false`,
     `hardwareReady: false`, exact `backupCutoff`, `HISTORICAL_RESTORED`), `GET /api/sensors/history`
     (v1 and v2, with the premap-excluded event hidden in both API versions),
     `GET /api/sensors/logical-series` (v1/v2), `GET /api/sensor-trends` (v1/v2 asserting exact
     DLA-derived `22.25` bucket/probe values), `GET /api/observations` (confirmed note present,
     candidate-only line excluded, recovered camera frame listed), `GET /api/reports` (fixed
     historical window with DLA-derived telemetry and note), `GET /api/reports/latest`
     (`status: "absent"`), and byte-identical raw camera media served via
     `GET /api/images/timelapse/<path>?terrarium=<id>`.
   - Verifies explicit unknown-terrarium rejection, exact fail-closed refusal codes on deployed
     sensor ingest (`503 RESTORED_MACHINE_UNAVAILABLE`), live camera
     (`503 RESTORED_HARDWARE_UNAVAILABLE`), and mutations (`403 RESTORED_INSTALLATION_READ_ONLY`),
     plus clean persistence across server restart.

## Bounded seam-failure drills

Without duplicating `BW-C19`'s full negative campaign, `BW-C20:I` verifies integrated cross-seam
failure boundaries against the generated archive and recovered artifacts:

- **`BW-C09` delivery faults:** Source-stream digest mismatch on the generated archive fails closed
  (`BACKUP_DELIVERY_SOURCE_MISMATCH`) with an empty destination and released hold; post-publication
  uncertainty on the generated archive transitions to `completion-uncertain`
  (`BACKUP_DELIVERY_COMPLETION_UNCERTAIN`), verifies the published ZIP digest alongside zero
  `.receipt.json`, and retains the source hold.
- **`BW-C14` target merge conflict & cross-target guard:** A conflicting file at the target frame
  path causes `merge-preview` (`can_apply: false`, `conflict_count: 1`) and `merge-apply`
  (`MERGE_CONFLICTS`) to fail closed without overwriting target bytes, merging the remaining
  addable frame, or mutating the `BW-C13` repository; aiming a completed scratch journal at a
  different target fails closed with `TARGET_MISMATCH`.
- **Cross-category tampered restore evidence:** Tampering restored `backup-manifest.json`
  (`COMPLETED_RESTORE_EVIDENCE_MISMATCH`) or `dla.sqlite` (`COMPLETED_RESTORE_DLA_HASH_MISMATCH`)
  causes `readCompletedRestoreJob` and `resolveRestoredInstallationContext` to fail closed before
  server startup.

## Downstream unlock boundary

Completing `BW-C20:I` satisfies the `BW-C20:I -> BW-C10` and `BW-C20:I -> BW-C17` Option B DAG
edges, unlocking bounded offline implementation of opt-in scheduling (`BW-C10`) and unified
first-run/media restore UX (`BW-C17`) under separate scoped authorization.
