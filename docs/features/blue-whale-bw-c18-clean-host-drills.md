# BW-C18: Clean-Host Whole-Application Disaster Recovery Drills

## Purpose and scope

Following merged delivery of `BW-C17` (unified first-run plain and encrypted restore UX),
`BW-C18` (`C18-a` plain + `C18-b` encrypted) proves whole-application disaster recovery on a
brand-new clean Gaia host with zero dependency on the original host directory or original Pi
sensor hub.

- **Reused delivery seams:** Exercises the real Gaia HTTP server (`server.js`), Local Auth
  first-owner bootstrap (`NOTES_DIR/setup-token.txt` -> `POST /api/auth/setup`,
  `POST /api/auth/login`), managed key lifecycle (`POST /api/backup/keys/confirm`,
  `POST /api/backup/keys/operations`, `POST /api/backup/keys/exports/:exportId/download`),
  v2 selective export jobs (`POST /api/backup/export/jobs`, `GET /api/backup/export/jobs/:id`,
  `GET /api/backup/export/jobs/:id/download`), and upload-once restore jobs
  (`POST /api/backup/restore/jobs`, `POST /api/backup/restore/jobs/:id/preview`,
  `POST /api/backup/restore/jobs/:id/apply`, `POST /api/backup/restore/jobs/:id/abort`).
  No duplicate restore engine or parallel HTTP route is introduced.
- **Preserved operational holds:** Runs strictly against synthetic temporary installations inside
  private (`0700`) ephemeral directories outside the repository. Zero live user data, zero
  live deployment, zero `BW-C10` scheduler activation, zero `BW-C15`/`C16` retention or pruning,
  zero live Pi/camera mutation, and zero sensor-authority auto-activation on the clean host.
- **Documentation budget compliance:** Kept under `docs/features/` without editing
  `docs/README.md` or any always-loaded Tier-1 file.

## Clean-host drill matrix

| Drill | Archive mode | Retained handoff inputs | Clean-host configuration | Core assertions |
| --- | --- | --- | --- | --- |
| `C18-a` | Plain v2 selective (all 6 categories) | `archive.zip` only | Fresh data root, new Owner credentials, unreachable `PI_API_URL`, `SENSOR_AUTHORITY_ENABLED=0`, `SENSOR_AUTHORITY_ARCHIVE_ENABLED=1` | Source destroyed before restore; first-run preview + confirmed apply; clean server restart; all portable categories verified; read-only Reports succeed without Pi; auth/experimental/secrets excluded |
| `C18-b` | Managed-key encrypted v2 selective (all 6 categories) | `archive.zip` + independently retained `backup-recovery-key.json` | Fresh data root, new Owner credentials, `BACKUP_KEY_MANAGEMENT_ENABLED` unset (`state: "disabled"`), unreachable `PI_API_URL`, `SENSOR_AUTHORITY_ENABLED=0`, `SENSOR_AUTHORITY_ARCHIVE_ENABLED=1` | Source and key store destroyed before restore; 4 fail-closed negative drills leave clean host untouched; standalone recovery-file confirm + preview + apply; clean restart; full category and secret-exclusion verification |

## Populated source fixture contract

The drill harness populates an arbitrary, parameterized multi-terrarium source installation (never
hard-coded enclosure IDs) covering every portable and excluded surface:

1. **Registry and arbitrary terrariums:** Two arbitrary animal enclosures plus one Room Reference
   zone, with unknown explicit terrarium queries verified to fail closed after restore.
2. **Baselines, residents, and Switchboard hardware cards:** Schema-v2 `enclosure_baseline.json`
   with valid `context_epoch`, active and archived residents using generic fields only, and
   validated Switchboard `hardware_cards` (photoperiod lights and sensor-label humidity triggers).
3. **Append-only observations (`*-observations.jsonl`):** Confirmed sighting with unrelated custom
   fields, caretaker note, resident note ledger rows, blank lines, unparseable malformed lines
   (all preserved byte-for-byte under v2 selective export), and a pending sighting candidate row
   (verified dropped by v2 candidate filtering).
4. **Resident care ledgers:** Resident notes (`POST/GET /api/resident-notes`), weight ledgers
   (`POST/GET /api/resident-weights`), and length ledgers (`POST/GET /api/resident-lengths`).
5. **Logical sensor history and calibration keyed by `(terrarium, label)`:**
   - Per-terrarium daily cached sensor JSONL (`sensor_cache`) for animal enclosures and Room
     Reference, verified via `GET /api/sensors/history` and `GET /api/sensor-trends`
     (`source_policy: "restored_sensor_cache"`, `live_pi_unavailable: true`) while `PI_API_URL`
     points at an unreachable closed loopback port.
   - Schema-V10 `sensor-authority.db` exported under `sensor_authority` and restored strictly as
     dormant DLA evidence under `SENSOR_RECOVERY_ROOT/<recoveryId>/dla.sqlite` with logical series,
     calibration revisions, and canonical readings intact while live `SENSOR_AUTHORITY_DIR`
     remains absent and dormant.
6. **Camera and uploaded media separation:** Uploaded photos under `NOTES_DIR/<terrarium>/photos/`
   restore byte-identically (`uploads` category, `GET /api/uploads`); external raw fixed-camera
   frames in source `TIMELAPSE_DIR` stay external and are never fabricated on the clean host.
7. **Historical and read-only Reports:** Stored `*-report.json` restores byte-identically
   (`reports` category). Immediately after restore apply, `.keeper-reports/` is verified absent.
   After clean server restart, on-demand read-only `GET /api/reports` succeeds without the
   original Pi while leaving `.keeper-reports/latest.json` absent on disk.
8. **Auth, experimental, and excluded-secret isolation:** Source `setup-token.txt`,
   `auth/local-auth.json`, `auth/experimental-features.json`, `safety-acceptance.json`,
   `onboarding-checklist.json`, `beta-privacy-consent.json`, misplaced `.env`, `device.key`,
   `support.log`, derived `.keeper-reports/latest.json`, and (in `C18-b`) `auth/backup-keys/` and
   `auth/backup-lifecycle/` are verified present on the source host before destruction. After
   restore and restart, every excluded path is verified absent on the clean host, clean-host
   `setup-token.txt` is verified unchanged and distinct from source by SHA-256, clean-host
   `auth/local-auth.json` is verified distinct from source, source Owner credentials fail login
   (`401`), dormant `dla.sqlite` contains no `sensor_node_credentials` table, and a clean-host
   canary scan confirms zero source-only secret strings transferred to any path.

## Encrypted negative drills (`C18-b` fail-closed matrix)

Before running positive encrypted recovery, `C18-b` executes four negative drills against the
fresh clean host and compares content-hashed snapshots across `NOTES_DIR`, `SENSOR_RECOVERY_ROOT`,
`SENSOR_AUTHORITY_DIR`, `TIMELAPSE_DIR`, `RESIDENT_PROFILE_AUTHORITY_DIR`, and
`EVERGREEN_INSTALLATION_STATE_DIR` before and after each attempt to prove zero host mutation
(`needs_setup: true`, zero terrariums, zero restored files, zero DLA output, and no lingering
`restore.lock`):

1. **Missing key material:** `POST /api/backup/restore/jobs/:id/preview` with no key material on an
   encrypted archive returns `400 BACKUP_KEY_INVALID_INPUT`.
2. **Wrong passphrase:** `POST /api/backup/restore/jobs/:id/preview` with an invalid passphrase
   returns `400 RESTORE_AUTHENTICATION_FAILED`.
3. **Wrong recovery file:** `POST /api/backup/keys/confirm` + preview with an unrelated canonical
   `backup-recovery-key.json` returns `400 RESTORE_AUTHENTICATION_FAILED`.
4. **Tampered encrypted archive:** Uploading a byte-flipped copy of the encrypted archive and
   previewing with the genuine recovery file fails closed (`400`/`409`) without writing any
   restored data, and the tampered staged job aborts cleanly.

## Harness modules and verification evidence

- **Reusable drill harness (`tools/blue-whale/bw-c18-clean-host-drills/`):**
  - `http-client.js`: zero-dependency loopback HTTP client and multipart/cookie helpers for real
    Gaia auth, key-management, export-job, and restore-job routes.
  - `source-fixture.js`: parameterized multi-terrarium source fixture builder, V10 sensor-authority
    seeder, excluded-secret canaries, and live HTTP care-ledger seeder.
  - `verify-restored.js`: post-restart HTTP and on-disk verifier across all six portable
    categories, read-only Reports, dormant DLA integrity, and excluded-secret absence.
  - `runner.js`: deterministic orchestrator for `runPlainCleanHostDrill` (`C18-a`) and
    `runEncryptedCleanHostDrill` (`C18-b`) with strict `finally` process and temp-directory
    cleanup on both success and failure.
- **Automated Jest suite:** `tests/blue-whale-bw-c18-clean-host-drills.test.js` runs `C18-a`,
  `C18-b` (including all four negative drills), a fault-injected cleanup-on-failure check, and a
  receipt secret-hygiene check.
- **Focused acceptance command:**

```sh
npx jest --coverage=false --runInBand tests/blue-whale-bw-c18-clean-host-drills.test.js
```
