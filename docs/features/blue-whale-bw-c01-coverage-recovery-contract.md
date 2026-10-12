# Blue Whale Workpackage BW-C01: Server Coverage, Sizing, and Disaster Recovery Contract Specification

> **Contract specification:** Formal server data inventory, inclusion/exclusion matrix, snapshot vs.
> continuous recovery boundaries, owner RPO/RTO decision options, disaster fault matrix,
> sizing quotas, and read-only verification methodology for Project Blue Whale.
>
> **Governance:** Governed by the 2026-10-06 Owner Plan Amendment, subsequent Owner
> decisions approving a unified daily incremental backup policy, and the delivered incremental contract
> gate specification ([`docs/features/blue-whale-incremental-contract-gate.md`](blue-whale-incremental-contract-gate.md);
> shared package approved as `BW-C20` under Option B, fresh format marker bootstrap owned by
> `BW-C04` and consumed by `BW-C17`, bounded synthetic evaluation authorized, engine and format decisions pending;
> see execution tracker [`docs/projects/project-blue-whale.md`](../projects/project-blue-whale.md), synthetic evaluation
> brief [`docs/features/blue-whale-bw-c20-synthetic-evaluation.md`](blue-whale-bw-c20-synthetic-evaluation.md),
> and recovery specification [`docs/features/blue-whale-bw07-recovery.md`](blue-whale-bw07-recovery.md)).
> No current runtime contract change.
>
> **Baseline runtime:** Gaia 3.11.0 deployed baseline last verified via the 2026-10-06 deployment
> receipt (source `60807391`, release reservation PR #864 / `983200f5`, host preflight `e63db0c9`), master
> `1846a4fd` (brand-only update `d5bcaa30`). Recovery archive remains default-off
> (`SENSOR_AUTHORITY_ARCHIVE_ENABLED` unset); recovery mount `./data/sensor-recovery` deployed mode
> `0700` empty.

---

## 1. Scope, Purpose, and Governance Boundaries

Project Blue Whale establishes a complete, auditable, and resilient backup, storage, and disaster
recovery architecture for Gaia Terrarium Tracker. Workpackage `BW-C01` is the documentation-only
foundation of the 19-workpackage server-only completion roadmap approved by the Owner on 2026-10-06.

### 1.1 Architectural Requirements and Principles

1. **Server as Sole Source of Truth (Server SoT) Requirement:** The server is the authoritative
   source of truth for all durable application records: keeper notes, care logs, animal observations,
   resident profiles, keeper continuity, uploaded media, and canonical sensor history. The Raspberry
   Pi local outbox is a durable delivery buffer, not an authoritative datastore.
2. **Decoupled Disaster Recovery Target:** Disaster recovery completion requires that all intended
   server data and canonical history can be fully restored **as of the backup snapshot timestamp**
   on a fresh, compatible host without requiring the original physical Raspberry Pi or any retained
   Pi cache. Physical sensor hardware re-enrolment and trust provisioning are separate operational
   procedures that do not condition application data restorability.
3. **Strict Scope Control:** `BW-C01` is exclusively a documentation, specification, and contract
   inventory workpackage. It authorizes no production code modifications, no archive flag activation,
   no credential operations, and no execution of workpackage `BW-C02`.
4. **Zero Production Mutation:** All scale baselines, schemas, quotas, and verification methods
   are derived from static codebase analysis, synthetic fixtures, and sanitized historical receipts.
   No live production databases, private keeper notes, or environment secrets are inspected or mutated.

### 1.2 Delivered BW-C01 inventory evidence

The inventory was already delivered in repository PR #869,
merged at `60f940afcc8a2c1045eb03eab1be0dc50feecb6c` with accepted tree
`631c9c4d4f13f8219ab90b41dda09ffed619899c`.
Repository hosted CI run `37479478559` passed on
that exact merged SHA. This is prior inventory evidence, not acceptance of this follow-up amendment
or an instruction to repeat BW-C01.

---

## 2. Server Data Roots and Comprehensive Inventory

Gaia Terrarium Tracker persists durable records and operational caches across distinct directory
roots defined in `lib/server-wiring/runtime-constants.js`, `lib/sensor-authority-config.js`, `server.js`,
and related subsystems.

### 2.1 Authoritative Directory Roots

| Root Identifier | Environment Variable | Default Filesystem Location | Mutability & Purpose |
| --- | --- | --- | --- |
| `N` | `NOTES_DIR` | Required configured path (no default fallback) | Authoritative root for fleet registry (`terrariums.json`), per-enclosure configs, care logs, observation records, uploads, and non-canonical sensor cache. |
| `T` | `TIMELAPSE_DIR` | `repo/data/timelapse` (mapped via host `TIMELAPSE_HOST_DIR`) | Canonical raw-frame root, including external/dedicated host mounts. Separate backup pipeline is future `BW-C13`, not implemented. |
| `R` | `RESIDENT_PROFILE_AUTHORITY_DIR` | `dirname(NOTES_DIR)/resident-profile-authority` | Authoritative root for versioned resident profile authority files (`<terrarium>/<resident>.json`). Exported via specialized route (`/api/backup/export/jobs/protected-resident-profile`). |
| `A` | `SENSOR_AUTHORITY_DIR` | `dirname(NOTES_DIR)/sensor-authority` | Authority database is `A/sensor-authority.db`; runtime schema is configurable and the recorded deployment uses V10. WAL/SHM are physical SQLite state, not separate portable categories. |
| `P` | `PUBLIC_DIR` | `repo/public` | Public web assets, client JavaScript, vendor dependencies, and generated timelapse output directories (`PUBLIC_DIR/timelapse/<tid>/`). Distributed with code. |
| `S_rec` | `SENSOR_RECOVERY_ROOT` | Defaults `unset` in production; deployed host mount `./data/sensor-recovery` | Dedicated isolated mount for Dormant Logical Authority (DLA) recovery staging and R1 recovery verification. Never mounts live authority. Mode `0700`. |
| `E_state` | `EVERGREEN_INSTALLATION_STATE_DIR` | `dirname(NOTES_DIR)/evergreen-installation-state` | State directory holding `app-data-format.json` format 2 marker with migration operation ID and plan hash. Mode `0700`, file mode `0600`. |
| `D_demo` | `DEMO_NOTES_DIR` | `dirname(NOTES_DIR)/terrarium-demo-notes` | Sibling directory for isolated deterministic demo mode (Arcadia). Excluded from production backup. |
| `S_exp` | `BACKUP_EXPORT_STAGING_DIR` | `dirname(NOTES_DIR)/backup-export-staging` | Private staging directory for in-flight backup archive generation. Mode `0700`, staged files mode `0600`. Must never reside inside `NOTES_DIR`. |
| `S_rst` | `BACKUP_RESTORE_STAGING_DIR` | `dirname(NOTES_DIR)/backup-restore-staging` | Private staging directory for uploaded backup archives, restore job descriptors, and `restore.lock`. Mode `0700`, files mode `0600`. |
| `S_up` | `UPLOAD_STAGING_DIR` | `os.tmpdir()` joined with the process-specific legacy upload-staging name defined in `server.js:307` | Process-isolated multipart photo/media staging. The compatibility prefix is retained in source, not renamed or replaced with a guessed Gaia path. |

These are configuration contracts, not measurements of current host paths. Runtime resolution is in
`lib/server-wiring/runtime-constants.js:50–62`, `lib/sensor-authority-config.js:39–79`,
`lib/server-wiring/sensor-recovery-config.js:64–116`, and `server.js:230–237,307`.
An override replaces the corresponding default; defaults are not additional roots to back up.
`MEDIA_DIR` / `SENSOR_MEDIA_DIR` are optional recovery-path protection descriptors, not replacements
for canonical `TIMELAPSE_DIR` enumeration (`lib/server-wiring/route-wiring-deps.js:91–108`).

---

## 3. Inclusion and Exclusion Matrix

Backup and disaster recovery mechanisms must strictly distinguish between durable user data,
canonical sensor history, machine-specific credentials, and ephemeral operational state.

### 3.1 Exhaustive File and Data Classification

The matrix distinguishes source-defined inclusion from intended completion coverage. Ordinary
portable categories apply to selected registered terrariums; deselecting a terrarium/category makes
the archive partial, not a complete installation backup. DLA is dormant/default-off, and raw-media
backup is unimplemented. A path classifier accepting branding does not establish a completed icon
upload feature. File bytes and typed projections are preservation units; filesystem metadata and
historical signer authenticity are separate claims.

| Path Pattern / Subsystem | Category | Backup Scope | Preservation Invariant & Format | Handling & Code Reference |
| --- | --- | --- | --- | --- |
| `N/terrariums.json` | `core` | Included | JSON object containing fleet terrarium list, metadata, display names, and capabilities. | Single global root file eligible for portable backup (`lib/backup-v2-categories.js:104`). |
| `N/<tid>/config.json` | `core` | Included | Display preferences (`temperatureUnit`, `overviewSensor`) and retained unrelated fields. | Atomic JSON read/write; preserves unmanaged fields (`routes/config.js:19-27`). |
| `N/<tid>/enclosure_baseline.json` | `core` | Included | Canonical active baseline schema V2 (occupancy, residents, care targets state). | Subject to mutation lock during write (`lib/source-ownership.js:322`). |
| `N/<tid>/enclosure_baseline.txt` | `core` | Included | Human-readable rendered baseline text. Retained only when consistent with JSON baseline. | Derived text; `enclosure_baseline.txt.regeneration-required` is operational and NOT archived (`lib/backup-selective-baseline-capture.js:28`). |
| `N/<tid>/care/resident-weights.jsonl` | `core` | Included | Append-only animal weight measurements with dates, units, and notes. | Append-only JSONL; untouched and unparseable rows preserved verbatim (`lib/backup-v2-categories.js:31`). |
| `N/<tid>/care/resident-weight-preferences.json` | `core` | Included | Saved resident weight preferences. | JSON bytes preserved (`lib/backup-v2-categories.js:32`). |
| `N/<tid>/care/resident-lengths.jsonl` | `core` | Included | Append-only animal length/snout-to-vent measurements. | Append-only JSONL (`lib/backup-v2-categories.js:33`). |
| `N/<tid>/care/resident-length-preferences.json` | `core` | Included | Enclosure-specific length tracking preferences and measurement units. | JSON configuration (`lib/backup-v2-categories.js:34`). |
| `N/<tid>/residents/<residentId>/<slot>.jpg` | `core` | Included | Reference profile photos assigned to individual residents across four exact slots: `profile`, `head`, `body`, `side`. | Binary JPEG image assets (`lib/backup-v2-categories.js:160`, `routes/backup.js:434`). |
| `N/<tid>/icon.png` | `core` | Included | Custom user-uploaded terrarium icon. | Binary PNG image asset (`lib/backup-v2-categories.js:154`). |
| `N/<tid>/brand/`, `branding/` | `core` | Included | Custom user-provided terrarium branding assets. | Binary image and SVG assets (`lib/backup-v2-categories.js:160`). |
| `N/<tid>/observations/YYYY-MM-DD-observations.jsonl` | `observations` | Included | Daily animal observations, sighting notes, care events, and vision analysis results in an indivisible append-only log. | Filtered by candidate filter policy (`dropped_rows`, `unclassified`) (`lib/backup-v2-categories.js:131`, `lib/backup-export-line-filter.js`). |
| `N/<tid>/observations/*-report.json` | `reports` | Included | Recognized daily `YYYY-MM-DD-report.json` (also `-daily-report.json` and `-weekly-report.json` variants), monthly `YYYY-MM-monthly-report.json`, quarterly `YYYY-Qn-quarterly-report.json`, yearly `YYYY-yearly-report.json`. | Structured JSON reports (`lib/backup-v2-categories.js:25, 136`). Non-matching files fall back to core (`unclassified`). |
| `N/<tid>/diagnostics/YYYY-MM-DDTHH-mm-ss-sssZ.json` | `reports` | Included | Historical diagnostic snapshots matching the exact timestamp regex. | Stored historical aid; no regeneration or current welfare certification (`lib/backup-v2-categories.js:26, 139`). |
| `N/<tid>/photos/**` | `uploads` | Included | Uploaded camera and manual enclosure photos across all subdirectories. | Binary image files (`photos/**`). Preserved with capture-time fallback (`lib/backup-v2-categories.js:144`). |
| `N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl` | `sensor_cache` | Included | Non-canonical daily cached sensor history. | File bytes preserved; not a canonical-history or observation append-only claim (`lib/backup-v2-categories.js:149`). |
| `N/<tid>/<unclassified_path>` | `core` (`unclassified`) | Included | Arbitrary nested paths under a selected registered terrarium not matching known patterns. | Bundled into backup with disclosure `core-unclassified-data` (`lib/backup-v2-categories.js:164`). |
| `N/keeper-continuity/events.json` | `continuity` | **Specialized Export Only** | Durable log of keeper ownership transitions (`owner_promoted`, `owner_demoted`, `owner_access_removed`, `self_owner_demoted`, `self_owner_access_removed`). | Exported via specialized route (`routes/backup.js:483`). **NOT covered by standard v1/v2 archive.** |
| `N/keeper-continuity/reservations.json` | operational continuity | **Not portable authority history** | Durable in-flight reservation state, plus an auth-side continuity publication outbox. | Completed `events.json` history is distinct. Pending publication must be reconciled or disclosed; no permission to delete reservations or archive auth (`lib/services/keeper-continuity.js:46–74,184–205`). |
| `R/<tid>/<resident>.json` | `profile_authority` | **Specialized Export Only** | Versioned resident profile authority records stored in `RESIDENT_PROFILE_AUTHORITY_DIR`. | Exported via specialized route (`routes/backup.js:427`). **NOT covered by standard v1/v2 archive.** |
| `E_state/app-data-format.json` | `evergreen_state` | **Excluded from Archive** | Host format marker holding `app_data_format_version: 2`, `migration_operation_id`, and `migration_plan_sha256`. | Required for server startup (`server.js:236`). Requires reviewed fresh-install initialization. |
| `A/sensor-authority.db` | `sensor_authority` | **Dormant DLA capability; off** | Canonical sensor readings, gaps, configuration/calibration revisions, lineage, logical series and Purpose evidence. | Credential-free typed positive projection, not physical DB copy. Requires `core` and full registry selection; operational profile is future `BW-C02` (`lib/backup-v2-selection.js:98–114`). |
| `A/pending-logical-series-import-v1.json` and its temporary publication siblings | legacy V9 import recovery | Not a portable V10 history payload | Pending logical-metadata import, mode `0600`, V9 startup read capped at 1 MiB. | V9 startup can apply this file under maintenance; do not transplant it as automatic destination activation. Account for pending state and settle/disclose it explicitly. V10 uses database import evidence instead (`lib/server-wiring/sensor-authority-group.js:80–111`; `lib/services/sensor-assignment-browser.js:281–315`). |
| `T/YYYY/MM/DD/*.jpg` and original provenance | separate raw-media modality | **Required future pipeline** | Canonical camera originals, meaningful timestamps, embedded metadata, names and registry ownership context. | Outside ZIP even when the canonical root is external. `BW-C12` spike / `BW-C13` backup / `BW-C14` scratch-merge restore are not implemented. |
| `P/timelapse/<tid>/*.mp4`, `P/timelapse.mp4` | `rendered_video` | Excluded | Rendered MP4 timelapse videos. | Ephemeral output; regenerated on demand from raw frames (`lib/server-wiring/runtime-constants.js:57`). |
| `N/auth/**`, `setup-token.txt`, `safety-acceptance.json`, `onboarding-checklist.json`, `beta-privacy-consent.json` | `security` | **Excluded** | Local authentication state, passkeys, sessions, setup tokens, onboarding/safety consent records. | Strictly excluded by auth protection helper (`lib/auth-data-protection.js:25-47`). Reprovisioned on clean install. |
| `N/.env`; repository/deployment `.env` | `security` | **Excluded by policy and root boundaries** | Environment, API/SMTP credentials, session secrets and future backup keys. | Notes-root dotfiles excluded; deployment files are outside the notes walk. Not universal detection of misplaced nested secrets; see Section 4.6. |
| `N/cache/vision/` | `cache` | Excluded | Retired computer vision analyzer cache. | Retired operational cache; not regenerated on demand (`lib/services/registry.js:470`). |
| `MEDIA_QUALITY_CACHE_DIR` / `os.tmpdir()/gaia-media-quality-cache/` | `cache` | Excluded | SQLite database caching image sharpness, blur, and exposure scores. | Operational cache (`lib/media-quality-cache.js`). |
| `os.tmpdir()/gaia-overview-timeline-*` | `cache` | Excluded | Rendered overview timeline thumbnail strips and image indexes. | Operational cache (`lib/timeline-index-contract.js`). |
| `S_exp/`, `S_rst/`, `S_up/` | `staging` | Excluded | In-flight export archives, uploaded restore archives, temporary multipart files, `restore.lock`. | Operational staging; cleaned up after TTL or job finish (`lib/backup-export-jobs.js`). |
| `N/terrariums.json.publication-journal`; `<tid>/.locks/**`, `.feedback-transactions/**`, baseline mutation locks, lifecycle/replay/restore-repair journal directories and regeneration marker | operational state | Excluded | Named publication, mutation and recovery artifacts. | Exact path rules, not a universal `*.journal` exclusion (`lib/source-ownership.js:25–46,316–327`; `lib/backup-v2-categories.js:98–100`). Unfinished operations need explicit resolution, not deletion. |
| Unregistered notes roots, unrelated root files, unselected terrariums/categories, symlinks, tooling/test/virtualenv/cache roots and executable-source extensions | outside selected coverage | Excluded/disclosed | Runtime scope and safety exclusions. | `lib/backup-path-policy.js`, `lib/source-ownership.js`, `lib/backup-v2-selection.js`. No unknown explicit terrarium may fall back to default real data. |
| `S_rec/<recovery-id>/` DLA/R1 databases, target/allocation binding ledgers and partial-file anchors | isolated recovery state | Not ordinary portable application contents | Recovery evidence and interruption ownership, not active sensor authority. | Private target-binding and allocation-v2 guards remain unchanged. Never rename DLA/R1 to V10 or delete unknown/partial residues automatically. |
| Distributed repository brand assets | `code_assets` | Excluded | Repository brand SVG and icon assets distributed with source code. | Restored via application reinstallation; not keeper data. |

---

## 4. Key Architectural Discoveries and Contract Gaps

Static discovery of the Gaia codebase reveals several critical boundaries, differences between
versions, and verified gaps that must be formally documented.

### 4.0 Preservation Units and Legacy Limits

For daily observation JSONL, v1 intentionally drops pending candidates but also drops blank lines,
normalizes final newlines and replaces invalid UTF-8 during decode/re-encode. These frozen effects
mean v1 is not an unfiltered original-file backup. Selective v2 drops only classified candidate rows
and their own terminators, retaining untouched, blank, malformed and invalid-byte lines and final
newline state. Oversized/unclassifiable lines are conservatively retained. Source files are never
rewritten by export. Known legacy-path corrections and baseline-text regeneration during restore
must be reported, not confused with archive/source byte equality.

EX-01's Owner-only historical original-file catalogue/download is separate from portable backup;
its unfiltered initial-range fidelity does not widen either backup format. Saved reports and
retired analysis retain their historical meaning. See `docs/backup-restore-semantics.md` and
`lib/backup-export-line-filter.js`.

### 4.1 V1 vs. V2 Capability Filtering Behavior

A critical difference exists between backup v1 and backup v2 regarding hardware capability flags:

- **Backup V1:** If an enclosure in `terrariums.json` had `has_camera: false` or `has_sensors: false`,
  the v1 export filter actively omitted stored photos and stored sensor cache files from the archive.
- **Backup V2:** Selection logic in `lib/backup-v2-selection.js` (lines 193–244) **retains** stored
  selected uploads and sensor cache files even when the terrarium's current hardware flags are set to
  false. Instead of dropping data, it emits explicit disclosure records in the manifest:
  - `stored-photos-retained-camera-disabled`
  - `stored-sensor-cache-retained-sensors-disabled`
- **Rule:** In v2, the path classifier (`classifyNotesPath`) alone does not filter by hardware
  capabilities. Existing historical photos and sensor caches are preserved unless the operator
  explicitly unchecks those categories during selective export.

### 4.2 Core Unclassified Fallback Inclusion

In `lib/backup-v2-categories.js` (lines 164–165), any file located inside a selected registered
terrarium that does not match a recognized subfolder pattern is classified as:

```javascript
{ kind: 'file', terrariumId: tid, category: 'core', class: 'unclassified' }
```

When processed by `lib/backup-v2-selection.js` (lines 211–219), an omission entry with reason
`core-unclassified-data` is added to `manifest.json`. **This disclosure does not mean the file was
omitted.** The file descriptor is retained in `files` and included in the ZIP archive.

### 4.3 Verified Uncovered Durable Authorities (Open Roadmap Assignment)

Two durable state authorities exist on the server that are **not** captured by standard v1 or v2
portable backups:

1. **Keeper Continuity Authority (`N/keeper-continuity/events.json`):** Tracks transitions
   (`owner_promoted`, `owner_demoted`, `owner_access_removed`, `self_owner_demoted`,
   `self_owner_access_removed`). It possesses an isolated, specialized export route (`POST
   /api/backup/export/jobs/keeper-continuity`, `routes/backup.js:483`), but is entirely omitted from the
   standard full backup.
2. **Resident Profile Authority (`R/<tid>/<resident>.json`):** Tracks structured resident attributes in
   `RESIDENT_PROFILE_AUTHORITY_DIR`. It possesses a specialized per-resident export route (`POST
   /api/backup/export/jobs/protected-resident-profile`, `routes/backup.js:427`), but is not traversed
   or captured by standard backup routines.

> **Governance decision:** Standard v1 and v2 backups do not protect either authority. An
> integration owner assignment remains **OPEN** within the approved Project Blue Whale roadmap. Explicit
> source profile and keeper continuity capture integration remains pending. Capture must protect the
> source intended durable records, not auth/role state or pending operations. Late auth-side continuity
> publication must be explicitly disclosed; implementations must **never** include the `NOTES_DIR/auth/`
> directory or in-flight reservation outbox (`N/keeper-continuity/reservations.json`) as a shortcut around
> clean data capture or exclusion contracts. No new workpackage is created, and this responsibility is
> **not** automatically assigned to `BW-C02`. Inclusion/restore integration and pending-publication
> semantics need an explicit assignment within the approved roadmap. BW-C01 does not choose its
> implementation or delivery tranche.

### 4.4 Evergreen Installation State Directory (`E_state`)

The state directory `dirname(NOTES_DIR)/evergreen-installation-state` holds `app-data-format.json`.
On application startup, `server.js` (lines 230–237) and `lib/baseline-activation.js` (lines 123–147)
execute a mandatory format check:

- For populated startup, `readMarker()` must return a valid format-2 marker with migration operation
  and plan-hash provenance. This is marker validation, not a newly executed cross-check of the old
  migration journal on every startup.
- Missing/invalid markers fail startup; a missing marker is specifically
  `APP_DATA_FORMAT_MARKER_MISSING`. A reviewed fresh-destination recovery procedure is still needed.
- **Disaster Recovery Impact:** This marker is excluded from backup archives (as it is host-bound
  state). However, restoring a populated `NOTES_DIR` onto a clean host without initializing this
  marker will cause the application to fail startup. Fresh destination recovery handling must be
  addressed alongside fresh-install handover (`BW-C04` / `BW-C17`) under reviewed rules. It cannot be
  treated as disposable, fabricated from an unrelated operation or blindly replayed from old journals.

### 4.5 Raw Camera Media and Provenance Preservation

Raw camera frames in `TIMELAPSE_DIR` (`T/YYYY/MM/DD/*.jpg`) require a dedicated incremental backup
pipeline (`BW-C13`, evaluated with a restic-first spike and reviewed fallback to rsync/snapshot copy;
no raw-media backup implementation exists).

- **Ordering and Provenance:** Raw camera frame capture ordering is governed by filename timestamp
  and meaningful filesystem mtime per `docs/hardware/camera.md` (lines 25–38).
- **Manual Upload Ordering:** Uploaded photos in `photos/**` use a fallback resolution chain: persisted
  `image_time` or `observation.datetime` from observation logs $\rightarrow$ filename timestamp
  $\rightarrow$ filesystem mtime (`lib/services/uploads.js:121–156`). Filesystem birthtime is treated
  only as local `uploaded_at`. There is no blanket EXIF metadata extraction during listing.
- **Archive Normalization:** Standard portable ZIP entries normalize mtime to archive creation instant
  (`generated_at`); original filesystem times are not preserved by this portable format. The source
  files are unchanged, and embedded image metadata remains part of their bytes.
- **Preservation Contract:** The raw media backup pipeline must preserve embedded image metadata,
  directory date hierarchy, meaningful mtime, and enclosure prefix context. File ownership restoration
  must not assume machine UIDs represent durable data identities. No unverified sidecar metadata schema
  is permitted.

### 4.6 Verified Exclusion Contract Gap: Misplaced Secrets

Path-based exclusion checks in `lib/backup-v2-categories.js` and `lib/auth-data-protection.js`:

- Block the top-level `auth/` directory and exact root security files (`setup-token.txt`,
  `safety-acceptance.json`, `onboarding-checklist.json`, `beta-privacy-consent.json`).
- Block arbitrary root files (only `terrariums.json` is permitted).
- Machine credentials and sessions are excluded by policy. Camera/node key files can reside **inside**
  `N/auth/**`, which is protected; deployment `.env` and provider/SMTP secrets are outside ordinary
  notes data. Fresh authentication, keys and pairing are separate reprovisioning, never imported trust.
- **The Gap:** The walk-and-classify logic does **not** inspect nested directories inside registered
  terrariums for misplaced credentials. If an operator accidentally places an `.env`, `.key`, `.pem`,
  or `support.log` inside `NOTES_DIR/<tid>/`, the classifier treats it as `core` (`unclassified`) and
  bundles it into the portable archive.
- **Contract Recording:** This is recorded as a verified architectural exclusion contract gap. It is
  **not** an active live leak, and there is **no evidence** of live leakage. Remediation remains an
  **OPEN owner assignment** within the approved roadmap; specific filename extension rules or wildcard
  filters require formal review. BW-C01 assigns neither a wildcard policy nor an automatic package.

---

## 5. Sensor Authority DLA Specification (47 Tables)

Canonical sensor history is managed under schema V10 in SQLite (`sensor-authority.db`). For backup,
it is exported as a Dormant Logical Authority (DLA) archive conforming to
`lib/sensor-authority-dla/source-spec.js` and `spec.json`.

### 5.1 Positive Projection Specification

The DLA export validates all **47 tables** present in the V10 schema against `spec.json`:

- **41 Tables Included:** Exported as projected, typed NDJSON chunk streams.
- **6 Tables Dropped:** Entirely excluded because they contain machine-specific node credentials,
  cryptographic challenges, or ephemeral writer coordination state:
  1. `sensor_assignment_credential_finalizations`
  2. `sensor_credential_nonces`
  3. `sensor_credential_proofs`
  4. `sensor_credential_terrariums`
  5. `sensor_node_credentials`
  6. `sensor_writer_coordinator`
- **Sensitive Column Drops:** 8 included tables drop selected credential references and signed-artifact blobs
  (e.g., `artifact`, `signature`, `signing_credential_id` in authorizations; `receipt_blob`,
  `accepted_transport_signer`, `signature` in receipts; `desired_blob`, `operation_set_blob`,
  `pinned_credential_id` in operations).

### 5.2 Verification Digest Classes

Exported DLA entities are validated using three cryptographic digest classes (`DIGEST_CLASSES`):

1. **Class A (Recomputable Projection Roots):** Deterministic domain-separated SHA-256 root hashes
   computed over projected NDJSON rows for each table and the aggregate DLA container. Verified by
   independent readers without live database access.
2. **Class B (Recomputable Content Hashes):** Row-level cryptographic hashes verifying exact event
   payload bytes, configuration/calibration revision bytes, and purpose transition records
   (`payload_hash`, `result_hash`, `intent_hash`, `request_sha256`, `entry_sha256`).
3. **Class C (Opaque Source Digests):** Cryptographic hashes representing immutable historical
   artifacts (`artifact_sha256`, `authorization_sha256`, `receipt_sha256`, `map_hash`, `desired_hash`,
   `publication_hash`, `chunk_root_sha256`, migration checkpoint digests) where the underlying source
   blob was dropped. These digests **cannot be recomputed or authenticated** without the original
   dropped artifact; they carry no original signer authentication or activation claim.

### 5.3 Recovery Invariants and Current R1 Behavior

- **Typed Logical Projection:** DLA preserves physical events, gap markers, historical revisions,
  and logical series identities. It does **not** produce a byte-identical SQLite file.
- **Zero Credential Restoration:** Restoring a DLA archive never restores node private keys, signing
  nonces, or machine credentials.
- **Current Deployed Runtime (Gaia 3.11.0 R1):** The deployed R1 recovery runtime enforces a strict
  full-tail fail-closed rule (`D1`). It checks **every sequence interval** across events and gap
  markers, plus persisted activation, prefix, and logical parity. Any missing sequence strictly blocks
  readiness and returns HTTP 503 (`ready: false`).
- **Operational Export Profile (`BW-C02`):** Sensor authority export is currently OFF on the host;
  enabling export is an operational profile change, not a simple flag flip.
- **Future Backup-Point Mode (`BW-C04`):** Decoupling historical read-only query readiness from live
  ingest readiness is a future capability. An operator cannot simply rename a DLA SQLite database to
  `sensor-authority.db` due to incompatible application IDs and user versions.
- **Telemetry Boundaries:** Full fleet registry and core data are required alongside DLA; companion
  metadata alone is insufficient. If a surviving Raspberry Pi replays readings after disaster,
  replayed readings may include data previously acknowledged by the lost server; acquisition
  timestamps do not match server commit cutoffs. The system must emit no fake ACKs or dummy gap markers.
- **Current Capture Costs vs. Incremental Capability:** The current SQLite Backup API copies the full
  database before DLA logical encoding; DLA then iterates, hashes, and materializes validation across
  the full history. These represent current baseline operational costs, not an incremental capability.
  The proven safe path must be retained until a future reviewed design demonstrates efficient incremental
  preservation and recovery without compromising consistency.
- **Sensor Delta Selection Semantics:** Sensor deltas cannot be selected using observation timestamps
  alone. A robust incremental sensor capture model must account for delayed commits, multiple producers
  and generations, revisions, logical metadata, exclusions, and gap evidence, while preserving exact
  event identity, cryptographic payload hashes, and historical interpretation.

---

## 6. Snapshot Contract Gap and Referential Skew

The Owner's completion requirement is recovery of intended data "as of snapshot." This is not a
claim that current exports already prove one common point. Source tracing identifies an unresolved
gap across disparate roots.

### 6.1 Multi-Root Execution Skew

1. **Independent Root Access:** Notes files, uploads, and sensor authority data are captured
   sequentially, not under a single global filesystem-and-database snapshot.
2. **Observation Capture Window:** In `lib/backup-observation-snapshot.js` (lines 84–117, 245–274),
   observation logs are captured by opening an explicit file descriptor and reading exactly the initial
   bounded $[0, S)$ bytes. Any appends written after the initial descriptor stat $S$ are **never**
   included in the read stream.
3. **Sequential Skew:** However, because files are staged sequentially, a later observation descriptor
   $S$ can include records logged after the global archive `generated_at` timestamp. If an observation
   references an image in `photos/` that was uploaded after `photos/` was traversed, the image will be
   absent from the archive.
4. **Timestamp Misconception:** The `generated_at` field in `backup-manifest.json` is archive creation
   metadata. Neither `min(category_time)` nor `max(record_timestamp)` proves closure or multi-root
   point-in-time consistency.

### 6.2 Contractual Resolution and All-Category Success

The approved "complete as of snapshot" guarantee is retained as the authoritative system invariant.
On 2026-10-06, the Owner additionally established the **all-category success** requirement:

1. **Unified Coherent Recovery Point:** Complete-cycle success is published **only after ALL intended
   categories** (application records, care logs, observations, reports, resident profiles, keeper
   continuity, branding, uploads, server-canonical sensor history, and raw camera media on canonical
   `TIMELAPSE_DIR` roots) are captured, independently copied, and verified as **one coherent, complete
   recovery point**.
2. **Pipeline Separation with Common Cadence:** Physical capture and storage pipelines may operate
   separately (e.g. streaming portable application/sensor archives alongside an incremental raw camera
   media repository), but they must share a synchronized daily cadence and a unified closure boundary.
3. **Partial Progress Accounting:** Partial progress across individual categories is retained for retry
   and transparently disclosed in operational health metrics, but must **never** be published as a
   successful cycle. Until all categories complete verification, the previous verified complete point
   remains the current recovery point and its effective age increases.
4. **Timestamp Misconception Rejected:** Neither `min(category_time)` nor `max(record_timestamp)`
   proves common point-in-time closure or referential integrity across disparate roots.

The technical resolution of multi-root snapshot synchronization remains an **OPEN owner assignment**
within the approved roadmap. No automatic later package start or inferred tranche commitment is made in
this workpackage.

---

## 7. Storage Sizing, Quotas, and Resource Limits

Gaia enforces strict defensive limits to protect small homelab hosts and memory-constrained
environments from resource exhaustion.

### 7.1 Quantitative System Quotas

| Dimension | Exact Code Limit | Enforcement Location | Consequence of Exceeding |
| --- | --- | --- | --- |
| **Total ZIP Entries** | 5,000 entries, including manifests and authority payloads | `lib/backup-manifest-v2-validation.js:6,592–644` | Selective export reports `BACKUP_V2_LIMIT_EXCEEDED` with `entry_count`; readers also reject over-limit entries. |
| **Ordinary File Cap** | 4,999 entries | `lib/backup-manifest-v2-validation.js:7` | Reserved slot for manifest; throws if ordinary files exceed 4,999. |
| **Per-File / Per-Entry Size** | 50 MiB (`52,428,800` bytes) | `lib/backup-manifest-v2-validation.js:9` | Files $>50$ MiB rejected during classification or manifest validation. |
| **DLA Chunk Size** | 50 MiB | `lib/sensor-authority-dla/archive-contract.js:10` | Stream splits into new chunk file when 50 MiB boundary is reached. |
| **Single Encoded DLA Row** | 50 MiB | `lib/sensor-authority-dla/chunks.js:29` | Single row $>50$ MiB immediately fails export (`archiveError('row_quota')`). |
| **Aggregate Uncompressed Size** | 512 MiB (`536,870,912` bytes) | `lib/backup-manifest-v2-validation.js:8` | Total uncompressed archive size $>512$ MiB fails validation. |
| **Uploaded Archive Size** | 512 MiB | `lib/backup-upload-limit.js:14` | Multer upload middleware returns `LIMIT_FILE_SIZE`. |
| **V2 Compressed Post-Write Cap** | 512 MiB | `lib/backup-selective-quota.js:83–97` | Produced ZIP $>512$ MiB throws `BACKUP_V2_LIMIT_EXCEEDED` (`archive_size`). |
| **JSONL Line Classifier Buffer** | 1 MiB (`1,048,576` bytes) | `lib/backup-export-line-filter.js:7` | Lines $>1$ MiB are retained bounded as passthrough (`unclassified.oversize`). |
| **Staging File Permissions** | Mode `0700` dirs / `0600` files | `lib/backup-export-jobs.js:28-29` | Enforced at directory creation and file staging. |
| **Staging Cleanup TTL** | 15 minutes (`900,000` ms) | `lib/restore-jobs.js:239`, `lib/backup-export-jobs.js` | Configurable TTL on export and restore; active `restore.lock` protects held restores from reaping. |

### 7.2 Memory and Disk Budget Model

- **Memory Characteristics:** V2 backup jobs stream data to disk staging rather than buffering whole
  archives in memory. However, per-entry memory buffers can reach 50 MiB, and process RSS is not
  proven hard-bounded by benchmark. Legacy synchronous **restore uploads** use `memoryStorage` up to
  the 512 MiB upload cap (`lib/services/backup.js:10–13`); legacy synchronous export builds an
  in-memory archive. V1 export does not enforce the same writer quotas as selective v2. No HTTP quota
  override is available; small injected limits are test seams, not a production setting.
- **Disk Budget Model:** Disk space requirements across concurrent export/restore operations follow
  the symbolic model:
  $$\text{Disk Budget} = \text{Staged Uncompressed } (U) + \text{Archive ZIP } (Z) + \text{Source SQLite Backup } (B) + \text{Materialized DLA } (D) + \text{Journals} + \text{Future Raw Scratch/Merge } (M)$$
  This is a conservative artifact-accounting model, not an exact simultaneous peak: export and
  restore have different lifetimes, and hardlink anchors do not duplicate data blocks. Evaluate each
  filesystem separately, including source SQLite and validation/materialized DB growth. Raw-media
  scratch plus explicit merge copies need their own measured budget. No numeric staging, throughput,
  compression-ratio or minimum-RAM guarantee is established here.
- **Preflight Gap:** Gaia currently lacks a backup-specific `statfs` preflight check. (The existing
  `statfs` call in `lib/timelapse-frame-staging.js` is dedicated exclusively to camera timelapse
  capture.) Adding `statfs` capacity validation is assigned to workpackage `BW-C08`. ENOSPC cleanup
  retries can retain artifacts and do not guarantee zero residue upon failure.
- **Quota Invariance and Full-Copy Operational Costs:** System quotas remain strictly binding and
  unchanged: 5,000 entries, 50 MiB per entry/chunk/row, 512 MiB aggregate uncompressed payload, and
  512 MiB uploaded/archive cap. Systems must never truncate or omit growing datasets to stay within
  these limits. The current SQLite Backup API copies the entire database file before DLA logical
  encoding, and DLA iterates, hashes, and materializes validation across the entire history. These
  represent current baseline operational costs, not an incremental capability. The proven safe path is
  retained until a future reviewed design demonstrates efficient incremental preservation and recovery.

### 7.3 Historical Scale Baseline (Gate 6b Receipt)

To anchor sizing against realistic production telemetry, the sanitized Gate 6b verification receipt
records:

- **Physical Sensor Events:** 146,811 rows
- **Canonical View Events:** 146,315 rows
- **Premap Exclusions:** 496 rows
- **Configuration Revisions:** 23 rows
- **Calibration Revisions:** 23 rows
- **Class A Projection Roots:** 42 roots
- **Class B Content Hashes:** 146,877 hashes
- **Class C Reference Digests:** 299,539 digests

*(Note: These figures represent the historical Gate 6b receipt; they serve as structural scale
baselines, not universal requirements for every installation.)*

---

## 8. Owner Approved Observable Policy: Daily Incremental Backup Cadence and Recovery Boundaries (2026-10-06)

On 2026-10-06, the Owner established the formal observable policy governing Project Blue Whale's
backup cadence, capture mode, resource optimization targets, and recovery boundaries. This policy
supersedes earlier exploratory target options while preserving strict data integrity invariants and
accounting honestly for execution latency.

### 8.1 Approved Policy: One Daily 24-Hour Cadence and All-Category Incremental Capture

1. **One Backup Cadence for Everything:** The Owner approved exactly **one daily, 24-hour backup start
   cadence** covering every intended durable category. This scope is exhaustive by reference to the
   Section 3.1 inclusion and intended coverage classification:
   - Application configuration, registered terrarium configs, and active baselines (`N`).
   - Animal care logs (weights and lengths) and observation logs with analysis records (`N`).
   - Saved reports and diagnostic records (`N`).
   - Resident reference photos, custom icons, and enclosure branding assets (`N`).
   - Keeper observation photos and manual media uploads (`N`).
   - Non-canonical cached sensor history (`N/<tid>/sensors/YYYY-MM-DD-sensors.jsonl`) and unclassified
     intended safe durable fields (`core-unclassified-data`).
   - All registered terrariums, preserving existing historical uploads and sensor cache regardless of
     disabled hardware capability flags (`has_camera: false`, `has_sensors: false`).
   - Versioned resident profile authority (`R`) and keeper continuity authority (`N/keeper-continuity/events.json`).
   - Server-canonical sensor history, revision evidence, and logical series metadata (`A`).
   - Canonical raw fixed-camera originals and ingestion provenance on `TIMELAPSE_DIR` roots (`T`),
     including dedicated or externally mounted host filesystems.
   - Unsafe secrets remain strictly excluded (the nested secret gap in Section 4.6 remains an open
     assignment); generated outputs (`P/timelapse/**`) and operational state (`.locks/`, mutation journals,
     staging directories) remain excluded. This policy does not broaden the raw notes filesystem walk.
   Earlier proposals suggesting hourly application backups alongside daily media backups, or separate
   periodic-full backup schedules, are explicitly rejected. There is no split category policy.
2. **Incremental Routine Capture for Every Category:** Routine scheduled runs must be **incremental
   across every data category**, reusing verified unchanged content and capturing only new, appended,
   or modified data. Unchanged care records, historical observation JSONL files, previously archived
   photo uploads, static branding assets, and existing raw timelapse frames must not be repeatedly read,
   hashed, or transferred if already verified in destination repositories.
3. **True Resource and I/O Optimization:** The explicit objective is minimizing actual host resource
   consumption: source reads, hashing/encoding overhead, staging and validation disk writes, process
   memory, and recurring compute cycles. **Deduplicating a newly rebuilt full ZIP at the destination
   does NOT satisfy this policy** if the routine capture pipeline still rereads, re-encodes, or buffers
   bulk historical content every day. Bounded filesystem metadata enumeration (such as directory `stat`
   operations needed to inspect paths or determine change status) is permitted and measured separately,
   provided source identities and contents remain untouched.
4. **Restoration Time (RTO) Explicitly Undecided:** When explicitly asked whether 24 hours also applied
   to restoration, the Owner selected **“Backup timing only.”** The target Restoration Time Objective
   remains open and undecided. No 24-hour restoration deadline is adopted, and earlier 2/4/8-hour or
   12/24/48-hour recovery proposals are neither selected nor silently inherited.
5. **Infrastructure Placement Deferred:** Local filesystem, networked NAS, and cloud placement choices,
   as well as hardware procurement, are deferred. Existing destination boundaries remain in effect
   (browser download and configured local/NAS filesystem mounts). No cloud provider (such as S3) is
   selected or authorized for implementation by this policy.
6. **Schedule Default-Off:** Scheduled backup automation remains strictly **default-off** until separate
   implementation and activation authorization.

### 8.2 Honest Timing Semantics, Freshness, and Lag Accounting

A scheduled daily start cadence must not be conflated with a guaranteed recovery-point freshness:

1. **Daily Starts Do Not Prove $\le$24h Recovery Point Age:** A job initiating every 24 hours does
   not, by itself, prove that the recovered data is at most 24 hours old. The exact age of the latest
   successfully verified independent complete recovery point is formally:
   $$\text{Exact Recovery Point Age} = t_{\text{current}} - t_{\text{cutoff}}$$
   where $t_{\text{current}}$ is the current wall-clock time and $t_{\text{cutoff}}$ is the proven coherent
   cutoff timestamp of the latest successfully verified, independent complete recovery point.
   Phase durations (cadence interval, source capture duration, transfer/copy lag, verification duration,
   retries, and missed-run delays) explain why the cutoff lags behind real time and form a conditional
   operational planning envelope:
   $$\text{Conditional Planning Envelope} \approx \text{Schedule Interval} + \text{Capture Duration} + \text{Transfer Lag} + \text{Verification Lag} + \text{Retry/Outage Delay}$$
   This planning envelope is an explanatory operational approximation, not an exact mathematical equality
   (due to potential run overlaps, early execution triggers, retry backoffs, or missed runs). Crucially,
   a hard maximum recovery-point age remains explicitly **UNDECIDED** by the Owner (the Owner approved
   backup start timing only). Daily starts do not guarantee an upper bound on age, and no additional or
   more frequent schedule may be silently inferred.
2. **Transparent Operational Accounting:** System telemetry and backup health dashboards must report
   coverage cutoffs, start times, completion timestamps, copy lag, and verification outcomes honestly.
   Implementations must never invent timestamps, hide replication lag, or claim a strict 24-hour bound
   without empirical verification evidence.
3. **Stale, Failed, and Unprotected States:** If a scheduled run fails, is aborted, or is delayed by
   system downtime, the previous verified complete recovery point remains authoritative, and its
   effective recovery-point age continues to increase past 24 hours. If no independently verified
   complete recovery point exists, the operational protection state must be truthfully reported as
   **unprotected / unknown**.

### 8.3 All-Category Success and Coherent Point Closure

1. **All-Category Completion Condition:** The backup orchestrator may publish complete-cycle success
   **only after ALL intended categories have been successfully captured, independently copied off-host,
   and verified as one coherent, complete recovery point**.
2. **Coordinated Physical Pipelines:** Separate physical backup pipelines are permissible (for example,
   streaming application and sensor authority archives through a portable pipeline, alongside an
   incremental raw media repository), but they must execute on a common daily cadence and converge at
   a unified closure boundary.
3. **Partial Progress Accounting:** Partial progress across individual categories is retained for retry
   and disclosed in operational status, but must **never** be reported as complete backup success.
   An old verified recovery point remains current (with aging freshness) until all intended categories
   succeed together.
4. **Timestamp Misconception:** Neither `min(category_time)` nor `max(record_timestamp)` proves common
   point-in-time closure across disparate data roots. Coherence requires formal inventory closure.

### 8.4 Incremental Integrity, Lineage, and Verification Rules

1. **Initial Seed and Bounded Mutable Metadata Exceptions:** Initial backup requires capturing existing
   historical data once. Subsequent routine runs capture only changes. Metadata full-capture exceptions
   require an explicit necessity and reason (bounded mutable authority replacement, such as
   `terrariums.json` registry or active baseline JSON), a named measured byte and I/O envelope, and
   reviewed acceptance—not merely being labelled "small".
2. **Standalone Full Exports On-Demand:** Support for standalone, portable full archive exports created
   on-demand (e.g. for keeper-initiated migration or offline archival) does not excuse routine scheduled
   backups from adhering to the incremental capture contract.
3. **Triggered Resynchronizations, Checkpoints, and Deeper Integrity Reads:** Triggered resynchronizations,
   checkpoints, or deeper integrity reads must have justified, explicit triggers (e.g. detected destination
   corruption or an authorized major format upgrade), measured source/staging I/O budgets, and prior review.
   No routine periodic full-revalidation or full-rebuild cadence may be silently introduced or assumed.
4. **Change Detection, Graph Verification, and Verification Limits:**
   - The routine no-change path must prove safe unchanged identity, incarnation, and change-detection
     rather than blindly trusting `mtime`/size alone or existing destination hashes.
   - Bounded metadata enumeration is permitted and measured separately; the incremental contract bans
     redundant full content re-reading and rebuilding, not every filesystem directory stat.
   - Every recovery point requires fail-closed graph verification across all required bases, chunks, and
      manifests, failing closed on any missing or detected corrupt component within the declared verification scope.
   - Newly written objects require independent readback verification.
   - Reusing previously verified chunk hashes during routine runs requires documented evidence and explicit
     limitations: hash reuse does **not** detect arbitrary silent bitrot on destination storage without a
     readback scrub. Arbitrary bitrot detection cannot be promised without an explicit readback scrub.
5. **Exact Hashes and Positive Projection:** All incremental mechanisms must preserve exact event
   identities, cryptographic payload hashes, configuration revision fidelity, and credential-free
   positive projections.
6. **Sensor Delta Selection Semantics:** Incremental sensor capture cannot select delta rows using
   observation timestamps alone. The capture adapter must handle delayed commits, multiple producers
   and generations, revisions, logical metadata, exclusions, and gap evidence while preserving exact
   event identity and historical interpretation.
7. **Lineage, Destination Contents, and Separately Recoverable Keys:**
   - The protected backup destination holds complete content, required bases, chunks, and recovery-point
     manifests.
   - Decryption keys and secrets must be separately recoverable without relying on the original server,
      physical Raspberry Pi, or Pi cache, using separately Owner-held recovery material or protected escrow
     consistent with `BW-C07` and `BW-C13`.
   - Decryption keys must never be stored in plaintext alongside encrypted data or within the same trust
     domain. Key-wrapping headers or encrypted metadata envelopes on destination artifacts are permitted
     only when cryptographically useless without the separately held secret. No new escrow provider is
     selected by this policy.
   - Machine and authentication credentials (`.env`, session secrets, machine keys, node credentials,
     database connection strings, pairing tokens) remain strictly nonportable; separately held backup key
     recovery does **not** authorize or imply embedding machine credentials into backups.
   - Logical replacement or removal of files must be captured without enabling automated deletion or
     garbage collection. A retained recovery point must **never lose referenced content** because a
     shared base or chunk was pruned.
   - All required bases, chunks, and manifests in the destination must remain fully recoverable without
     relying on the original server, physical Raspberry Pi, or Pi cache.
8. **Baseline SQLite and DLA Costs Acknowledged:** The existing SQLite Backup API copies the full
   database file before DLA logical encoding, and DLA iterates and hashes the entire event history.
   These are current operational baseline costs, not an incremental capability. The proven safe path is
   retained until a future reviewed design demonstrates efficient incremental sensor preservation and
   recovery.
9. **Quotas Maintained:** System quotas remain strictly binding: maximum 5,000 entries, 50 MiB per
   entry/chunk/row, 512 MiB aggregate uncompressed payload, and 512 MiB upload/archive cap. No data
   may be silently truncated or omitted to satisfy these quotas.

### 8.5 Historical Proposed Decision Matrix (Superseded)

> **Historical proposal matrix (superseded 2026-10-06):** The table below records the pre-decision
> proposal matrix originally drafted for workpackage BW-C01. On 2026-10-06, the Owner superseded this
> split-tier model by approving **ONE daily 24-hour backup start cadence across all categories**, with
> routine incremental capture for every category and RTO explicitly undecided. This table is preserved
> solely as historical deliberation context and contains **no active choices, approved policies, or split
> category cadences**.

#### Historical Data Classifications (Legend for Superseded Proposals)

- **Class P (Core Durable Application & Sensor Data):** Fleet registry, terrarium configs, active
  baselines, care logs (weights/lengths), observation logs (care events, resident notes, analysis),
  resident reference photos, branding, reports, uploads, keeper continuity, resident profile
  authority, and canonical sensor history.
- **Class M (Raw Camera Media & Provenance):** High-resolution camera timelapse stills and associated
  filesystem/EXIF provenance stored on canonical `TIMELAPSE_DIR` roots.

| Metric Dimension | Option 1: Economy (Superseded) | Option 2: Balanced (Superseded) | Option 3: Stronger (Superseded) |
| --- | --- | --- | --- |
| **RPO: Class P (Core Data)** | **24 hours** | **6 hours** | **1 hour** |
| **RPO: Class M (Raw Media)** | **24 hours** | **24 hours** | **6 hours** |
| **Coherent Complete Bundle RPO (requires proven closure)** | **24 hours** | **24 hours** | **6 hours** |
| **RTO: Read-Only Historical Query** | **8 hours** | **4 hours** | **2 hours** |
| **RTO: Full Media Recovery** | **48 hours** | **24 hours** | **12 hours** |

Faster P-only copies are stronger category coverage, not a complete common-point backup when M is
older. Neither the table nor the minimum category cutoff proves a coherent earlier state. All
targets require a declared support envelope: rows, files, bytes, growth allowance, quotas, host
resources, transfer throughput, verification cost and available recovery resources. Those measurements
and later clean-host drills remain future evidence, not BW-C01 performance results.

### 8.6 RPO and RTO Semantic Contracts

1. **RPO Measurement Definition:** RPO is formally defined as the age of the **newest covered cutoff
   in a successfully verified, independent off-host copy** ($t_{\text{current}} - t_{\text{cutoff}}$).
   It is **not** the job completion time, and it is **not** the timestamp of the newest record on the
   live server. Achieving an RPO target within a planning envelope requires that:
   $$\text{Schedule Interval} + \text{Max Export/Copy/Verification Lag} + \text{Retry Window} \le \text{Target}$$
   Failed runs and replication lag increase effective RPO age; if no verified copy exists, the recovery
   status is **unprotected / unknown**.
2. **Verification Requirements:** Verification requires independent readback hash checking, archive
   expected inventory/schema validation, and successful decryption if the future format is encrypted.
   Per-copy integrity verification and a successful fresh-install restore drill are distinct evidence.
   A hash generated by the same producer without readback is not proof. Class C opaque digests cannot
   authenticate dropped original artifacts without external sources.
3. **Conditional Host-Ready RTO Clock:** The host-ready clock begins **before** archive retrieval, key
   retrieval, fresh authentication credential reprovisioning, archive validation, schema materialization,
   and read endpoint activation. It shares a common start for both query readiness and media recovery.
   Total incident wall time additionally includes detection, response, and bare-metal/VM OS procurement.
   It requires **zero Raspberry Pi hardware dependency**.
   Historical readiness means authenticated access to recovered application records, uploads and
   canonical charts/history/reports through declared cutoffs, with disabled live ingest and any
   unavailable raw evidence disclosed. Full-media readiness means originals/provenance are verified
   and usable at their reviewed restored locations, not merely copied. Both endpoints use the same
   start time; media recovery time is not added after historical readiness time.
4. **Failure Domain Scope:** These targets govern single-host hardware failure, local drive failure,
   or process corruption. Physical separation alone does not protect against ransomware (which requires
   separate credentials, access controls, and immutable copies). Facility destruction and ransomware
   are excluded from recovery guarantees unless separately qualified.

---

## 9. Comprehensive Disaster Fault Matrix

The backup and recovery system must handle partial failures, mid-operation crashes, and hardware
loss predictably without corrupting surviving state.

| Failure Mode | Direct System Impact | Current Behavior & Limitations | Required Disaster Recovery Contract |
| --- | --- | --- | --- |
| **Total Host / Disk Loss** | Complete destruction of server hardware and local drives. | System cannot recover from local state alone. Complete disaster recovery is currently unimplemented. | Requires verified off-host backup destination (`BW-C09`) and clean-host bootstrap procedure (`BW-C18`). |
| **Server Crash Mid-Export** | Process dies while generating backup archive in staging. | Abandoned files remain in `BACKUP_EXPORT_STAGING_DIR`. System startup sweeps owned naming patterns (`backup-export-*.zip.tmp`); export is not resumable. | Incomplete backup is never recorded as valid; only the previous complete off-host backup remains authoritative. |
| **Server Crash Mid-Restore** | Process dies while unpacking or applying archive files. | `restore.lock` remains held. Files written to disk are atomic per-file, but overall restore is incomplete. Restore is journal-resumable, not global rollback. | Startup detects interrupted restore job via journal and `restore.lock`, preventing automatic corruption and requiring operator resolution (`lib/restore-jobs.js:60`). |
| **Storage Exhaustion (`ENOSPC`)** | Disk fills during archive export, restore staging, or DLA dump. | Throws `BackupExportDiskFullError` or `RestoreDiskFullError`. Cleanup retries are attempted but can retain partial artifacts if cleanup also fails. | Fails closed; emits clear storage exhaustion alert. Preflight `statfs` must block job before writes start (`BW-C08`). |
| **Archive Payload Corruption** | Bit-rot, truncated upload, or modified ZIP bytes. | ZIP central directory read fails or SHA-256 manifest check fails during preview. | Throws validation error; aborts restore before mutating any live files. Materialized tables must pass Class A/B digest checks. |
| **Semantic Source Corruption** | Live data contains malformed records or invalid logic prior to backup. | Raw JSONL preserves unparseable lines verbatim. DLA export enforces typed closure and schema integrity; schema violations fail export. | DLA export rejects invalid schema states rather than emitting corrupt archives. Unparseable JSONL rows remain isolated. |
| **Missing Authoritative Root** | `NOTES_DIR`, `TIMELAPSE_DIR`, or `SENSOR_AUTHORITY_DIR` missing. | Notes walker `existsSync()` checks return empty file lists when directories are missing; absence or permission degradation can appear as an empty dataset. | Must fail closed; system must **never** treat a missing data root as an empty dataset or emit a zero-byte valid backup. Coverage checks required in future. |
| **Undelivered Telemetry Before Cutoff** | Pi offline or network partitioned during backup window. | No common-point snapshot is proven today (Section 6); sensor-authority export is off (`BW-C02`). Undelivered Pi readings are an explicit gap, even when acquired before an archive timestamp. | Completion requires preservation of the proven server-commit snapshot coverage. Undelivered readings remain outside that coverage; no synthetic ACKs or dummy gap markers. |
| **Restoration Without Original Pi** | Clean server installation without physical sensor hardware. | Restored sensor authority cannot achieve live `READY` state under current 3.11.0 R1 runtime (fails closed on missing tail with HTTP 503). | Future `BW-C04` mode decouples read-only historical queries from live ingest readiness. Historical charts render up to backup timestamp. |
| **Surviving Pi Replay After Restore** | Surviving Pi may supply retained telemetry beyond snapshot coverage. | Optional stronger recovery, including previously ACKed data lost with the server. Current isolated R1 requires fresh trust, valid attestations/fences and complete interval proofs; mere reconnection does not admit data. | No mandatory original Pi/cache dependency for backup-point completion. Disclose missing or unknown coverage before/after the point; never invent readings, ACKs or gap markers. Strict R1 D1 is unchanged. |
| **Restore ID & Path Conflicts** | Archive contains path traversal, symlinks, or arbitrary terrarium IDs. | Safe path checks reject traversal and symlink entries (`isSafeNotesPath`). Incoming new arbitrary terrarium IDs create valid new terrariums; unknown explicit selection rejected. | Prevents writing outside designated `NOTES_DIR`. Existing terrariums require explicit overwrite confirmation. |
| **Incorrect AES Passphrase** | Wrong decryption password supplied during restore. | Encryption codec is future planned work (`BW-C06`). Ciphertext staging is permissible, but must fail cleanly before application mutation. | Fails cleanly at authentication check without leaking plaintext, hanging memory, or mutating application state. |
| **Missing Destination / Network Copy** | Backup destination unreachable or off-host copy fails. | Off-host destinations are future planned work (`BW-C09`). Currently export is manual download; no automated destination health claim. | Emits destination unreachable failure; retains local backup; marks backup status as unprotected off-host. |
| **Raw Media Merge Conflicts** | Restoring raw photos over existing media files. | Feature planned under `BW-C14`. Media restores to isolated scratch directory. | Never directly overwrites live media; requires explicit checksummed dry-run merge confirmation. |

---

## 10. Read-Only Verification Methodology

All findings, inventory tables, and constraints in this contract are verified through static code
contracts, existing synthetic fixtures, and sanitized historical receipts. **No live production
database inspection, live environment mutation, or `.env` access was conducted.**

### 10.1 Independent Expected Inventory Definition

An independent verification harness must construct an expected inventory model from static contracts:

1. **Enumeration of Known Roots:** Verify presence and boundary isolation across `N`, `T`, `R`, `A`,
   `P`, `S_rec`, `E_state`, and operational staging roots.
2. **Fixture-Driven Coverage:** Use synthetic test fixtures covering:
   - Arbitrary terrarium IDs and disabled capability flags (`has_camera: false`, `has_sensors: false`).
   - Unregistered root directories and unknown core paths (`core` / `unclassified`).
   - Placeholder misplaced secrets (`.env`, `.key`, `.pem`, `support.log`) to verify exclusion gap behavior.
   - External raw timelapse roots preserving filename date hierarchy and meaningful mtimes.
   - Candidate filter variations: CRLF line endings, blank lines, malformed JSON, and invalid UTF-8
     bytes while asserting source byte hashes remain unchanged.
3. **Referential Skew Characterization:** Assert that observation log reads remain bounded to
   initial descriptor size $S$, and model skew boundaries between sequential file staging and DLA SQLite
   exports.
4. **Cryptographic Validation:**
   - Compare exact retained bytes against approved line-filter transforms.
   - Assert Class A projection roots and Class B content hashes against trusted fixture sources.
   - Verify Class C opaque digests as immutable historical identifiers without asserting original
     signer authentication.

### 10.2 Verification Execution Protocol

- **Synthetic Scratch Isolation:** Test commands and verification scripts must mutate **only private
  synthetic scratch directories**, never live server filesystems or production mounts.
- **No Current Production Inspection in BW-C01:** Use source, synthetic fixtures and existing
  sanitized receipts only. No live databases, private care records, credentials or `.env` inspection,
  and no new production-copy capture or retained private dataset access. Future separately authorized
  BW-C03 rehearsals are not cancelled by this BW-C01 restriction. Physical Pi qualification is not a
  completion prerequisite.
- **Test Preflight Isolation:** Test preflights must not boot the production server, mutate production
  environments, or rely on live network services.
- **Parent Integration Execution:** The parent integration owner is responsible for executing full
  regression gates, test suites, and review PRs. Static findings are not proof that current software
  satisfies the outstanding completion gaps. Exact executed acceptance evidence belongs in the
  tracker and normal PR/gate records.

### 10.3 Focused Synthetic Acceptance Commands

After checking each fixture's injected paths and using the prepared worktree toolchain, run:

Use `umask 077` when creating verification scratch. Existing `.local-ci-tmp` and its ancestry must
also meet the snapshot guards' private/non-writable requirements; `mkdir` does not repair an existing
group-writable directory. A permission rejection is not permission to weaken runtime guards or alter
unrelated host directories. The final full gate provides its own isolated candidate/scratch layout.
Keep private **preparation/root creation** separate from the test runner's mask: permission-negative
fixtures intentionally create public `0755`/`0644` objects. Run the full suite with its ordinary
`umask 022`; carrying preparation's `077` into it would mask those negative fixtures into private
objects and invalidate their assertions. This does not loosen the explicit `0700`/`0600` runtime
guards or change the prepared toolset.

```bash
jest --coverage=false --runInBand --runTestsByPath \
  tests/backup-export-line-filter-v2.test.js \
  tests/backup-selective-capture-limits.test.js \
  tests/backup-selective-capture-safety.test.js \
  tests/sensor-authority-dla-export.test.js \
  tests/gate6b/r1-readiness-security.test.js
node scripts/check-project-docs.js
node scripts/check-docs-size.js
git diff --check
```

These suites write synthetic scratch, not production data. They provide focused regression evidence,
not complete DR, universal RSS or RTO proof. Independently compare the appendix's 47 table actions,
projected names, dropped columns and digest classes with `spec.json`. Characterize current nested
secret inclusion and snapshot skew honestly; no new runtime rejection or global snapshot is claimed.
Run the repository's full `npm run ci:all` release gate on the final isolated documentation candidate
before landing; preserve exact local and hosted receipts. No restore/activation or deployment command
is part of these instructions.

---

## 11. Appendix: Complete 47-Table Sensor Authority DLA Mapping

Below is the exhaustive mapping of all 47 SQLite tables in schema V10 to their DLA export status,
projected target, and exact column digest classifications generated directly from
`lib/sensor-authority-dla/spec.json`.

| # | SQLite V10 Table Name | DLA Action | DLA Projected Target | Dropped Columns | Class B (Recomputable Content) Columns | Class C (Opaque Source) Columns |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `sensor_activation_authorizations` | `include` | `sensor_activation_authorizations` | `artifact`, `signature`, `signing_credential_id` | *(None)* | `artifact_sha256` |
| 2 | `sensor_activation_new_generations` | `include` | `sensor_activation_new_generations` | *(None)* | *(None)* | *(None)* |
| 3 | `sensor_activation_old_watermarks` | `include` | `sensor_activation_old_watermarks` | *(None)* | *(None)* | *(None)* |
| 4 | `sensor_activation_transitions` | `include` | `sensor_activation_transitions` | `receipt`, `signature`, `signing_credential_id` | *(None)* | `authorization_sha256`, `receipt_sha256` |
| 5 | `sensor_assignment_artifacts` | `include` | `sensor_assignment_artifacts` | `authorization_blob`, `authorization_signature`, `grant_blob`, `grant_signature`, `signing_credential_id` | *(None)* | `authorization_hash`, `grant_hash` |
| 6 | `sensor_assignment_closing_watermarks` | `include` | `sensor_assignment_closing_watermarks` | *(None)* | *(None)* | *(None)* |
| 7 | `sensor_assignment_credential_finalizations` | `drop` | *(Excluded)* | `credential_id`, `node_id`, `finalized_at_ms` | *(None)* | *(None)* |
| 8 | `sensor_assignment_entries` | `include` | `sensor_assignment_entries` | *(None)* | *(None)* | *(None)* |
| 9 | `sensor_assignment_node_maps` | `include` | `sensor_assignment_node_maps` | `map_blob` | *(None)* | `map_hash`, `node_version` |
| 10 | `sensor_assignment_operations` | `include` | `sensor_assignment_operations` | `desired_blob`, `operation_set_blob`, `pinned_credential_id` | *(None)* | `desired_hash`, `operation_set_hash` |
| 11 | `sensor_assignment_publications` | `include` | `sensor_assignment_publications` | `publication_blob`, `signature`, `signing_credential_id` | *(None)* | `publication_hash` |
| 12 | `sensor_assignment_receipts` | `include` | `sensor_assignment_receipts` | `receipt_blob`, `accepted_transport_signer`, `signature` | *(None)* | `receipt_hash` |
| 13 | `sensor_assignment_request_probes` | `include` | `sensor_assignment_request_probes` | *(None)* | *(None)* | *(None)* |
| 14 | `sensor_assignment_request_resets` | `include` | `sensor_assignment_request_resets` | *(None)* | *(None)* | *(None)* |
| 15 | `sensor_assignment_requests` | `include` | `sensor_assignment_requests` | `request_blob` | *(None)* | `base_version`, `request_hash`, `result_node_version` |
| 16 | `sensor_assignment_scope_reservations` | `include` | `sensor_assignment_scope_reservations` | *(None)* | *(None)* | *(None)* |
| 17 | `sensor_assignment_state_events` | `include` | `sensor_assignment_state_events` | *(None)* | *(None)* | *(None)* |
| 18 | `sensor_calibration_revisions` | `include` | `sensor_calibration_revisions` | *(None)* | `payload_hash` | *(None)* |
| 19 | `sensor_config_revisions` | `include` | `sensor_config_revisions` | *(None)* | `payload_hash` | *(None)* |
| 20 | `sensor_credential_nonces` | `drop` | *(Excluded)* | `credential_id`, `nonce`, `expires_at_ms` | *(None)* | *(None)* |
| 21 | `sensor_credential_proofs` | `drop` | *(Excluded)* | `proof_id`, `node_id`, `active_credential_id`, `pending_credential_id`, `challenge`, `created_at_ms`, `expires_at_ms`, `consumed_at_ms` | *(None)* | *(None)* |
| 22 | `sensor_credential_terrariums` | `drop` | *(Excluded)* | `credential_id`, `terrarium_id` | *(None)* | *(None)* |
| 23 | `sensor_events` | `include` | `sensor_events` | *(None)* | `payload_hash` | *(None)* |
| 24 | `sensor_gap_markers` | `include` | `sensor_gap_markers` | *(None)* | *(None)* | *(None)* |
| 25 | `sensor_generation_revisions` | `include` | `sensor_generation_revisions` | *(None)* | *(None)* | *(None)* |
| 26 | `sensor_generations` | `include` | `sensor_generations` | *(None)* | *(None)* | *(None)* |
| 27 | `sensor_logical_import_applications` | `include` | `sensor_logical_import_applications` | *(None)* | `result_hash` | *(None)* |
| 28 | `sensor_logical_intents` | `include` | `sensor_logical_intents` | *(None)* | `intent_hash` | *(None)* |
| 29 | `sensor_logical_memberships` | `include` | `sensor_logical_memberships` | *(None)* | *(None)* | *(None)* |
| 30 | `sensor_logical_name_events` | `include` | `sensor_logical_name_events` | *(None)* | `request_sha256`, `entry_sha256` | *(None)* |
| 31 | `sensor_logical_name_reservations` | `include` | `sensor_logical_name_reservations` | *(None)* | *(None)* | *(None)* |
| 32 | `sensor_logical_purpose_events` | `include` | `sensor_logical_purpose_events` | *(None)* | `request_sha256`, `entry_sha256` | *(None)* |
| 33 | `sensor_logical_purpose_requests` | `include` | `sensor_logical_purpose_requests` | *(None)* | `request_sha256` | *(None)* |
| 34 | `sensor_logical_rename_requests` | `include` | `sensor_logical_rename_requests` | *(None)* | `request_sha256` | *(None)* |
| 35 | `sensor_logical_series` | `include` | `sensor_logical_series` | *(None)* | *(None)* | *(None)* |
| 36 | `sensor_migration_allocations` | `include` | `sensor_migration_allocations` | *(None)* | *(None)* | `allocation_policy_sha256`, `sentinel_config_revision_sha256`, `sentinel_calibration_revision_sha256` |
| 37 | `sensor_migration_checkpoint_watermarks` | `include` | `sensor_migration_checkpoint_watermarks` | *(None)* | *(None)* | *(None)* |
| 38 | `sensor_migration_checkpoints` | `include` | `sensor_migration_checkpoints` | *(None)* | *(None)* | 14 checkpoint digests (`metadata_sha256`, `snapshot_sha256`, `dry_run_id`, `allocation_policy_sha256`, `source_mapping_proof_sha256`, `premap_evidence_manifest_sha256`, `mapping_manifest_sha256`, `expected_ledger_root_sha256`, `report_sha256`, `sensor_readings_sorted_key_sha256`, `sensor_readings_secondary_sorted_key_sha256`, `authorization_sha256`, `receipt_sha256`, `verification_root_sha256`) |
| 39 | `sensor_migration_chunk_checkpoints` | `include` | `sensor_migration_chunk_checkpoints` | *(None)* | *(None)* | `chunk_root_sha256` |
| 40 | `sensor_migration_lineage` | `include` | `sensor_migration_lineage` | *(None)* | `payload_hash` | `snapshot_sha256`, `dry_run_id`, `allocation_policy_sha256`, `premap_evidence_manifest_sha256`, `mapping_manifest_sha256` |
| 41 | `sensor_migration_mapped_baseline` | `include` | `sensor_migration_mapped_baseline` | *(None)* | `payload_hash` | `snapshot_sha256`, `dry_run_id`, `mapping_manifest_sha256` |
| 42 | `sensor_migration_premap_exclusions` | `include` | `sensor_migration_premap_exclusions` | *(None)* | `payload_hash` | `premap_evidence_manifest_sha256` |
| 43 | `sensor_node_credentials` | `drop` | *(Excluded)* | `credential_id`, `node_id`, `state`, `created_at_ms`, `revoked_at_ms` | *(None)* | *(None)* |
| 44 | `sensor_producers` | `include` | `sensor_producers` | *(None)* | *(None)* | *(None)* |
| 45 | `sensor_provisioning_acknowledgments` | `include` | `sensor_provisioning_acknowledgments` | *(None)* | *(None)* | *(None)* |
| 46 | `sensor_staged_acknowledgments` | `include` | `sensor_staged_acknowledgments` | *(None)* | *(None)* | *(None)* |
| 47 | `sensor_writer_coordinator` | `drop` | *(Excluded)* | `singleton`, `operation_id`, `owner`, `type`, `scope`, `phase`, `started_at_ms`, `heartbeat_at_ms`, `recovery_metadata` | *(None)* | *(None)* |
