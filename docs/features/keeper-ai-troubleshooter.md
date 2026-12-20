# Grounded Diagnostic Troubleshooter (KA-05)

The Grounded Diagnostic Troubleshooter provides deterministic system diagnostics first, followed by
optional strictly grounded AI explanation and step prioritization across five technical subsystems.
It describes system instrumentation and operations only, never animal health, welfare status, or
veterinary advice.

## Covered subsystems and deterministic fact collection

`POST /api/keeper-ai/troubleshooter/inspect` runs strictly read-only, bounded collectors (3s per
subsystem, 8s total deadline) and emits normalized `D-*` facts plus closed-enum `SYM_*` symptom
codes without ever surfacing raw logs, stack traces, internal filesystem paths, URLs, hostnames,
IPs, credentials, photos, or keeper notes:

1. **Sensors and Raspberry Pi connectivity (`sensors_pi`):** Pi API configured boolean, sensor
   history source, read-only Buzz coverage/outage state, per-enclosure live/cache freshness via
   `sensorEvidenceTime`, stale/missing probes, and `(terrarium, label)` basking-probe conflicts.
2. **Camera ingestion and capture health (`camera`):** archive readability booleans, multi-camera
   `camera_prefix` ownership validation (`CAMERA_PREFIX_REQUIRED`), per-enclosure storage freshness
   via `lib/camera-freshness.js`, live-camera capability boolean, and client-reported live error
   hints (explicitly labeled as unconfirmed client reports).
3. **Data Report compilation (`reports`):** notes-storage writability, restore-fence/restored-mode
   state, read-only inspection of active progress, latest sanitized terminal receipt, and failed
   Saturday weekly sweeps.
4. **Timelapse generation (`timelapse`):** generated-media writability, read-only peek of
   `renderStates` (allowlisted `errorCode`, `sanitizeStorageDiagnostic`, `sanitizeStabilization`).
5. **Backup and diagnostics operations (`backup_diagnostics`, Owner-only):** side-effect-free
   `backupScheduler.inspectStatus()`, restore fence, active manual export boolean, and storage /
   registry readiness booleans. Direct Keeper requests for `backup_diagnostics` fail closed (`403
   FORBIDDEN`), and install-wide Keeper scans report `visibility: "owner_only"` with zero Owner
   backup or storage internals collected.

Arbitrary registered terrarium IDs are validated strictly against `loadRegistry({ strict: true })`;
unknown explicit IDs return `400 TROUBLESHOOTER_SCOPE_INVALID` and never fall back to default data.
Restored installations mark live hardware checks `historical_restored` rather than reporting false
hardware outages. Demo Mode returns a committed synthetic fixture without reading real sources.

## Curated Gaia runbook catalog (`gaia-runbooks-v1`)

`lib/keeper-ai/troubleshooter-runbooks.js` maintains a deeply frozen, versioned catalog mapping
every closed `SYM_*` symptom code to vetted `RB-*` runbooks and ordered `STEP-*` actions with
explicit `actor` badges (`keeper`, `owner`, `operator`), safety notes, canonical in-repo doc
references, and allowlisted internal UI targets (`in_app_target`, never external URLs).

When an observed fault maps to `SYM_UNMATCHED` (no curated runbook), deterministic facts remain
visible, `ai_eligible` is `false`, and the AI layer is never invoked.

## Optional strictly grounded AI guidance

Install-wide routes under `POST /api/keeper-ai/troubleshooter/{prepare,explain,evidence,close}` are
classified in `lib/keeper-ai/authorization-policy.js` (leaving frozen `lib/authorization.js` and
`package.json` untouched), require Local Auth enabled with an active Keeper or Owner, deny Demo on
real endpoints, and enforce a fail-closed server-side `keeper_ai` experimental admission gate:

- **`prepare`:** pins an exact 64-character hex `diagnostic_snapshot_hash` from the bounded
  in-memory `snapshotsByHash` cache (10-minute TTL, max 16 entries, scoped to account, role,
  workspace, restore epoch, and registry version). Refuses unmatched snapshots with `409
  NO_MATCHING_RUNBOOK` (zero provider call). Builds `troubleshooter-projection-v1` within 32 KiB
  with `@N` scalar inventory annotations and returns a pre-send manifest.
- **`explain`:** requires explicit `{ session_id, consent: true }` and executes once through the
  shared provider coordinator (`createProviderService` / `createProviderOperations`) across the
  active Google, OpenAI, or hosted provider selection, sharing install-wide concurrency, cooldown,
  and daily request allowance.
- **`troubleshooter-response-v1` whole-response gate:** dynamically restricts JSON schema enums to
  the snapshot's pinned `D-*` facts, `SYM_*` codes, `RB-*` runbooks, and matched `STEP-*` IDs.
  Rejects the entire response on invalid schema, duplicate/unmatched/mismatched `step_id`, missing
  runbook coverage, shell commands or backticks, arbitrary config/database/JSONL edits, paths, URLs,
  domains, invented root-cause certainty claims, welfare/clinical/actuation directives, or raw/
  spelled-out quantities outside exact `{{q:D-XX:N}}` tokens. The server expands every validated
  `step_id` using the canonical vetted step text from `troubleshooter-runbooks.js`.
- **Ephemeral lifecycle & Demo Mode:** contexts live in ephemeral server memory (30-minute idle,
  2-hour hard cap), clear on tab-exit/reload/close, and revoke on key, model, provider, or restore
  changes. In Arcadia Demo Mode, optional AI guidance runs a local scripted synthetic demonstration
  (zero network or provider requests).

## UI entry points and presentation

The **System troubleshooter** sits in `#tab-reports` as a collapsed disclosure at rest (preserving
calm mobile spacing and `#btn-generate-report` as the sole default-visible primary CTA) and
auto-expands with heading focus when launched from:

1. Fleet Review Queue Tier-1 source-fault alerts (never Tier-2 climate excursions),
2. Data Report and Weekly failure banners,
3. Timelapse render-error and storage-recovery states,
4. Overview live-camera fatal fallback status (below the snapshot, never covering footage), and
5. Settings -> Data & Support -> Support & Diagnostics (respecting unsaved-draft confirmation).

System checks retain the scope of the originating weekly report or fleet item, including room
references. Display that scope and use it for reruns and links even when the header names a different
enclosure. Cache only successful evidence lookups. A conflict followed by a failed refresh leaves
the queue unconfirmed; announce success only when a fresh read succeeds.

**Next check** follows the current checkbox; **Results** describes the inspection already returned.
An all-enclosure request requires an all-enclosure response. Navigation uses a registry-verified
`navigation_id` locally when a valid ID would be redacted in a display label. The provider receives
only the redacted projection. Installation-wide Settings actions identify when they use the
selected enclosure. Sensor Assignment cannot target a reference zone through the header; explain
this constraint and leave the keeper in the original results.
