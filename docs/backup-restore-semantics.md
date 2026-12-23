# Backup and restore semantics

This document freezes the data-integrity rules that Backup/Restore implementation must follow. It is intentionally conservative because archives can contain real animal records, photos, credentials-adjacent paths, and long-term sensor history.

EX-01's [historical original-file archive](features/data-report.md#historical-original-file-archive),
retired in KA-06, was separate from this exporter; existing raw files remain untouched on disk.
It does not change v1/v2 backup semantics, including v1 candidate dropping, blank-line removal,
newline normalization or invalid-UTF-8 handling below. Existing backup formats and protected-state
exclusions remain binding.

## Auth and secrets exclusion

Backup/Restore and diagnostics bundles must use `lib/auth-data-protection.js` to exclude and refuse to overwrite:

- `NOTES_DIR/setup-token.txt`
- `NOTES_DIR/safety-acceptance.json` (local acceptance must be made on the current install)
- `NOTES_DIR/onboarding-checklist.json` (manual first-run acknowledgements must not be imported as current-install acceptance)
- `NOTES_DIR/beta-privacy-consent.json` (consent must be reviewed on the current install and never
  reactivated by restore)
- everything under `NOTES_DIR/auth/`
- future `auth.db`
- interim `local-auth.json`

Archives must not include `.env`, AI credentials, setup tokens, local auth state, passkey material, SMTP credentials, raw support logs, or derived `.keeper-reports` snapshots (see [latest-report contract](features/reports-latest-snapshot.md)); restore must reject the same derived subtree.

## Live camera ownership during registry recovery

The [enclosure removal contract](features/live-camera.md#removing-an-enclosure) applies whether
the keeper keeps or deletes enclosure data. Live camera credentials are private to this
installation and remain excluded from backups. For a confirmed restore, the Owner selected
**Require cleanup before continuing**: a proven new registration must have its old credentials
removed, including inactive leftovers. A disconnected camera alone is insufficient. An existing
registration keeps its camera. Ordinary creation has no authority to dispose of an orphan.

- The registry is published late. Other files may already be on disk when cleanup stops a
  restore. The upload-once job retains its lock, file checkpoints and pending publication.
  Repair private storage, recover any ordinary publication on restart and resume the same
  job with its original archive hash and mode. Rechecked files are not written a second time.
  Aborting a job does not undo applied files. The older direct request has no resumable upload;
  a partial publication error requires registry recovery and a fresh preview before another apply.
  A refusal before a publication journal exists also reports partial application if files have
  landed. Check the enclosure list and storage before a fresh preview. If a staged job owns an
  unpublished baseline repair, startup leaves the matching intent for explicit same-job Resume.
  Only the original job can recheck its files and complete that registration.
- **[Require resumable restore](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7982227948).**
  This Owner-approved exception applies to legacy direct requests adding a non-reference enclosure with a
  canonical baseline. If private camera storage has a collision or cannot be verified, direct
  apply returns `409 RESTORE_JOB_REQUIRED`, `files_written: []`, `partial_apply: false`.
  This stops the entire archive, including updates to existing enclosures, before any restore
  file or repair intent is written. Start a fresh upload-once restore job and preview it before
  confirming. The normal browser workflow already uses jobs. Safe additions, requests without
  a new canonical baseline and existing registrations retain their direct route. Gaia checks
  again under the baseline locks and enforces cleanup during publication. If another registry
  edit wins after files land, `409 REGISTRY_CAS_MISMATCH` includes `partial_apply: true` and
  guidance to preview again. Never assume that a conflict reverted earlier writes.
- **Direct apply failures.** If authority mode requires a durable registry writer and none is
  available, Gaia rejects the request before preparing repairs or writing files. A registry-only
  conflict or validation refusal before publication does not imply partial application. Once a
  file has landed, the registry has committed or its publication is pending, failures report
  `partial_apply: true`. Check storage and the enclosure list before retrying. Storage exception
  details stay out of these responses and diagnostics.
  An observation or registry journal can already be visible when its directory sync fails.
  Only a successful rename to this operation's publication destination counts as visibility.
  A temporary rename or another writer's file cannot establish it. Visibility does not prove
  durability or complete a job. Recover a pending registry journal before retrying the request.
  A refused ordinary write keeps HTTP 500 even if earlier files were restored. In that case
  `RESTORE_APPLY_INTERRUPTED` and `partial_apply: true` identify the earlier changes. A failed
  durability check after publication or a pending registry journal returns HTTP 503. Conflicts
  retain HTTP 409. Inspect the response before deciding whether to retry.
- **Older direct interruptions.** A previous server could leave a new enclosure's baseline and
  repair intent without either a job or a registry publication journal. When the new ID still
  has a camera conflict, Gaia leaves the enclosure unpublished and preserves its intent and
  private files. Other registrations can start. Use the individual offline review procedure
  before retrying startup. Only while the registration is still absent can normal lifecycle
  recovery publish it after the old configuration is isolated and its hold resolved. This
  does not authorize camera deletion.
- An ordinary journal records the preimage and target digests, membership changes and whether
  the operation is a restore. On restart, a matching private job and plan can establish the
  additions for an older journal. A local `terrariums.json.camera-restore` confirmation records
  the exact target digest and matching baseline repair IDs and digests. For a staged job it also
  binds the completed write to the lock, job, archive, mode and plan. It grants no authority to
  a different job or changed registration and contains no credentials. Startup checks the locked
  baseline and original intent before acknowledging its publication. The completed repair list
  is retired so a later restore can prepare a different baseline. Resume rechecks file checkpoints
  and verifies byte-identical logs under lock without recording or repeating a write. A plan
  without a registry change grants no authority to discard credentials. Fresh ordinary writes
  preserve unrelated edits and continue to accept unrelated numeric metadata. A legacy journal
  without a bound digest requires the exact original checkpoint, locked preimage and target for
  disposal. If the target is already on disk, identical registry and journal bytes alone cannot
  distinguish the original restore from removal of a later addition. Preserve the camera files,
  keep unverified feeds offline and issue no new restore confirmation. A manifest refresh or
  independent removal cannot establish that a restore published the registry. If an unrelated
  edit makes the historical target differ, a valid ordinary journal can still replay without
  attributing the write to that job. Preserve the credentials, original job and repairs.
- If an older restore also left an unacknowledged canonical baseline repair, startup checks the
  exact baseline, repair intent, affected registry entry and default. An exact match leaves the
  repair pending and the unverified feed held while unrelated enclosures remain available.
  This applies after an interrupted confirmation write and on later starts without the registry
  journal. Deferral does not authorize the job, dispose of credentials or mark the repair done.
  Preserve the job and repair evidence. Changed or conflicting repair data still fails closed.
  A historical row identical to the target can belong to a re-created enclosure. Treat additions
  in the locked preimage comparison as unverified. When a legacy target is already written and the
  original membership is unknown, preserve and hold the ambiguous configurations individually.
- **Already visible without confirmation.** Camera verification can restore feed access. It
  cannot establish that a legacy publication belonged to this restore. Until the repair is
  resolved, Gaia rejects changes to the dependent registration and default, including removal
  with either data choice, and operations requiring a clear resident lifecycle. Other enclosures
  remain readable and editable. Keep the original repair records, files and any job and lock.
  An already-published legacy direct request with no job or surviving confirmation cannot
  finish that repair online. Previewing the archive again cannot supply the missing
  proof. An interrupted ordinary job with a visible addition, no publication acknowledgement
  and no matching confirmation can also be unable to resume or abort. This includes mixed
  additions: an absent sibling must stay with the same job. Its lock prevents other restore
  applies across the installation even when uploads and previews succeed.
- **[Separate offline recovery](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7985011327).**
  The [operator runbook](operations/offline-restore-retirement.md) covers the dedicated
  follow-up to #114 for stranded direct and staged repairs, including mixed additions.
  Retirement preserves the retained state, including absent siblings and camera holds. It
  moves the exact unfinished work into private evidence, without declaring a successful restore.
  Any publication journal or surviving confirmation protects recovery, including `registry`,
  `occupied` and `typed` evidence. Never use retirement instead of Resume. Rollout remains on hold.
- **Confirmed publication.** The local confirmation can prove cleanup for the original locked
  job before its completion checkpoint. Resume that job. The confirmation's `registry` field
  identifies the published registry file. An ordinary edit that preserves every dependent
  entry and default can carry the previous receipt digest in `cameraTransition.change.resume`.
  Replay checks the surviving confirmation, job and target before updating the file identity.
  This permits Resume only. It cannot replace missing evidence or authorize another deletion.
  A camera configured for the new registration after cleanup stays in place. A verified completed
  job releases the restore lock. Never remove a lock or repair journal manually to force this outcome.
  Before an unrelated edit carries a confirmation, Gaia verifies retirement of its finished
  repair list. For occupied creation, `occupied` in the confirmation binds the exact creation
  journal before changing the registry. If that write landed, replay can finish updating the
  file identity under the same journal. A missing confirmation cannot be reconstructed this way.
  An older completion flag alone cannot attribute a later identical removal journal to a job.
  Allow the ambiguous replay, preserve credentials and enforce vacancy on explicit Resume.
- **[Require recovery first](https://github.com/mv2sa/gaia-terrarium-tracker/pull/114#issuecomment-7981564045).**
  A new ordinary direct or staged restore adding at least one enclosure uses a version 4
  publication envelope, even without orphan credentials. While the journal exists, a compatible
  build must complete recovery before rollback, including after the target is on disk. The
  enclosed registry and manifests still pass the existing publication checks. A disjoint legacy
  mutation cannot claim another job's authority. See [rollback preflight](#external-rollback-preflight-ev-01b).
- Typed recovery checks the authorized participant and the durable per-ID plan before sealing
  a receipt, including when the target was already written. A missing or inconsistent proof
  cannot authorize deletion, including when the registry still matches its original preimage.
  A legacy completion flag alone proves no cleanup: a conflicting file blocks success. A
  previously sealed receipt cannot authorize a further deletion,
  even if the publication journal still exists. Startup also checks the ordinary job lock
  after journal removal so a replacement configuration cannot be inherited in that window.
  Where an old publication cannot establish ownership, Gaia preserves the files and holds
  ambiguous cameras for [Owner review](features/live-camera.md#removing-an-enclosure). Manifest
  presence and ID order do not establish ownership. Local review and confirmation files are
  operational state outside the archive.
- Typed cleanup records a `typed` participant digest in the local confirmation before sealing.
  Only the matching sealed receipt, target, plan and registry file after journal removal can
  preserve a later Owner configuration on Resume. Neither half alone grants clearance. A failed
  seal after recorded cleanup cannot authorize a second deletion. Typed receipt and creation
  journal formats are unchanged. This does not enable sensor-authority restore.
- **Allow offline recovery** applies only to that ambiguity. A feed may be temporarily unavailable
  even for an unchanged enclosure. Independently proven feeds remain available while Gaia runs.
  An installation operator can stop Gaia and review the association privately with the Owner.
  Clear only an individually verified hold. Leave unresolved IDs offline. This procedure neither
  authorizes a production operation nor relaxes cleanup of proven orphan credentials.

## Future server-authority sensor history

Current behavior remains Pi-authoritative until BW-07 PR4. Future PR6a logical backup/restore adds
server-canonical history with producer/generation/sequence keys, payload hashes, UTC plus original
timestamps and IANA/DST migration metadata, raw and calibrated values, revisions, and typed heater/
gap events. It never restores credentials, hardware control state, or heater commands. V1 JSONL
archives remain readable forever. No Pi pruning occurs before Gate6b; afterward acknowledged cache
retention is configurable with a 30-day default, while an unacknowledged hard-cap gap blocks
pruning. Server canonical history is never automatically deleted; PR6c deletion is explicit,
previewed, audited, and proof-bound. Unknown explicit terrariums fail closed.

Archives also exclude operational source and generated tooling artifacts at the notes root or
below any registered terrarium: `scripts`/test roots, virtual environments, bytecode and tool
caches, and loose executable-source extensions. Restore rejects those same manifest paths and
reserved terrarium ids before writing, so legacy operational files cannot be reintroduced through
an archive. See [`operations/source-ownership.md`](operations/source-ownership.md) for the
read-only audit and migration procedure.

## Room Reference / ambient merge

The Room Reference zone is shared infrastructure, not an animal terrarium. Restore behavior:

- If an archive contains only animal terrarium data, do not modify an existing Room Reference zone.
- If an archive explicitly contains a Room Reference manifest, dry-run must show a separate `reference_zone` change group.
- Default apply behavior should merge non-conflicting Room Reference metadata only when ids and role match.
- Conflicts in Room Reference labels, sensor assignments, or role must require explicit keeper confirmation.
- A failed Room Reference merge must not roll back already-restored animal terrarium files; instead report the reference-zone conflict and leave existing ambient state untouched.

## Sensor-hub buffering during restore lock

Restore should treat the sensor-hub API as an external writer. The current environment and error
names remain Pi-oriented for compatibility. During a restore apply:

- App writes under the affected terrarium should be locked or rejected with a maintenance/restore status.
- Sensor-hub service state is not archived and is not restored.
- Cached per-terrarium sensor JSONL files may be restored if the terrarium has sensors enabled and the archive manifest includes them.
- Live sensor-hub readings that arrive during restore should not be merged into files currently being replaced.
- After restore, the next scheduled/on-demand sensor sync may fill gaps from the hub; the restore report should describe any skipped live-window period as an instrumentation gap, not lost animal data.

## Restored sandbox telemetry and media

Restored installs may intentionally run without the original live sensor hub or shared camera-frame volume. The app must make that state explicit instead of looking broken:

- Trends should render restored historical sensor JSONL cache from `NOTES_DIR/<terrarium>/sensors/` even when live sensor-hub telemetry is unavailable or the sandbox has no live sensor assignment.
- Cache-backed Trends responses must label the source as restored/local cache, disclose live sensor-hub unavailability, mark partial cache coverage as an instrumentation gap, and label Room Reference/ambient comparison as unavailable when no ambient cache exists.
- Historically, seasonal diagnostics required fresh sensor-hub and Room Reference data, so cached regeneration was outside the restore-trust wave. EX-01 retires generation; stored diagnostic originals remain downloadable separately.
- Uploaded photos under `NOTES_DIR/<terrarium>/photos/` are archived and should render after restore when camera capability allows them.
- Raw fixed-camera source frames under `TIMELAPSE_DIR/YYYY/MM/DD/` are external operational media and are not included in Backup/Restore v1. The historical missing-evidence wording is `Camera source unavailable`: `The observation record exists, but the camera frame is unavailable.` Current raw history enumerates actual frames; restored analysis records do not fabricate camera entries or establish frame existence.
- Restore apply summaries should report terrarium/data counts and restored date span. If the latest restored observation/report/cache date is earlier than today, the UI should open on today but offer a `View latest restored data` action.
- Pending sighting candidates are review queue state, not durable animal records. Backup export must drop observation JSONL rows whose sighting tier is still `candidate`; keeper-confirmed sightings, false positives, and non-sighting observations remain archived. This prevents restored installs from showing confirmation tasks whose fixed-camera evidence is unavailable. The v1 archive is therefore intentionally lossy for still-pending candidates: source observations remain untouched, but those rows cannot be recovered from that archive if the source is lost. **Characterized v1 discrepancies:** the current line-oriented rebuild in `backupContentForFile()` drops every blank/whitespace-only line in the file unconditionally, even one that sits between two lines that are both kept, normalizes the file to end with exactly one trailing newline regardless of the source's original final-newline state, and decodes/re-encodes invalid UTF-8 through replacement characters. These are frozen v1 side effects, not intentional parts of the candidate-drop policy — see [Manifest v1 freeze](#manifest-v1-freeze-bw-00) for the exact rule and [Manifest v2 forward-compatibility requirements](#manifest-v2-forward-compatibility-requirements) for why v2 must not carry them forward.

## Legacy path correction

Restore may normalize legacy host paths only in known JSON string value fields. It must not perform global text replacement.
Read JSONL corrections one record at a time. Copy unchanged bytes, including malformed UTF-8,
blank or unparseable records, CRLF and the last line's termination, directly from the archive.
This restore rule is independent of the frozen v1 export behavior.

Allowed approach:

- Parse JSON with a position-aware parser such as `jsonc-parser`.
- Replace only exact string values known to hold file paths, for example observation `image`, report photo paths, and generated timelapse references.
- Preserve unrelated prose, care sheets, resident notes, feedback text, and logs even if they contain path-like text.
- Report every corrected path in dry-run/apply summaries.

Never rewrite:

- auth files or setup token paths.
- arbitrary Markdown/prose bodies.
- AI prompts/responses.
- raw logs.
- unknown JSON keys.

## Timelapse rewrite freeze

Do not rewrite historical timelapse videos during Backup/Restore v1.

Allowed v1 behavior:

- Restore generated timelapse artifacts when included and scoped by capability intent.
- Restore camera source references after legacy path correction.
- Let users manually regenerate timelapses after restore.

Out of scope for v1:

- batch FFmpeg regeneration.
- changing historical frame cadence.
- re-encoding old videos.
- editing observation timestamps to match a rewritten video.

## Dry-run minimum output

Every restore dry-run must identify:

- terrariums to create, update, skip, or conflict.
- preserved data that would be reattached.
- files that would be written, replaced, or skipped.
- auth/secret paths excluded.
- Room Reference changes/conflicts.
- legacy paths that would be corrected.
- sensor cache files included/excluded by capability intent.
- timelapse artifacts included/excluded by capability intent.

## Manifest v1 freeze (BW-00)

### Baseline pair consistency exception

The enclosure baseline is the one narrow v1 consistency exception to independent file restore.
Occupancy persistence and restore use the shared terrarium mutation lock and durable generation
protocol: write the regeneration marker first, durably write authoritative JSON, durably write
derived Markdown, then fsync the directory after removing the marker. Export snapshots all
baseline siblings under that lock. JSON is always retained; Markdown is retained only when no
marker is observed, so an interrupted generation cannot produce a mismatched archive. A JSON-only
restore intentionally leaves the marker. A Markdown-only restore refuses to overwrite an existing
JSON baseline. Without a local JSON authority, the keeper's Markdown is itself a source record:
staged restore compares the reviewed raw digest or absence before applying and again under the
mutation lock, even for an incoming pair. A changed, unverifiable or oversized target blocks
publication. The operational marker is not product data and is not included in the archive.

BW-00 ([`docs/projects/project-blue-whale.md`](projects/project-blue-whale.md)) characterized the
current implementation (`lib/backup-export.js`, `lib/restore-preview.js`,
`lib/archive-helper.js`, `routes/backup.js`, `lib/services/backup.js`) so a future manifest v2 can
extend it without silently changing v1 behavior underneath an existing archive. This section is
the frozen reference for that behavior; it does not change anything.

**Format identity.** A manifest declares `format: "terrarium-tracker-backup"` and `version: 1`. A
restore that receives any other format or version is rejected as `UNSUPPORTED_MANIFEST` before any
file is read.

**Manifest fields.** `generated_at` (ISO timestamp), `default_terrarium`, `terrariums` (`id`,
`name`, `has_camera`, `has_sensors`, `role`, copied from the live registry at export time),
`exclusions` (a fixed, non-itemized list of six reason categories: `auth-protected-paths`,
`disabled-camera-artifacts`, `disabled-sensor-cache`, `live-pi-service-state`,
`non-registry-root-paths`, `environment-secrets`), `excluded_roots` (the itemized `{ root, reason
}` pairs actually observed for this export — see reason vocabulary below), and `files` (`path` as
`notes/<relativePath>`, post-filter `size`, and `sha256` of the post-filter content, not the
source file).

**Capability scoping.** `has_camera`/`has_sensors` default to `true` unless the registry
explicitly sets `false`. Within a registered terrarium, `photos/` is included only when
camera-enabled and `sensors/` only when sensors-enabled; every other path under that terrarium id
is included regardless of capability flags.

**Root exclusion reason vocabulary.** Frozen exact strings a v2 reader/writer must keep
recognizing (renaming one is a breaking change to any tooling that parses `excluded_roots`):
`auth-safety-checklist-state`, `symbolic-link`, the reasons registered in
`lib/source-ownership.js`'s `OPERATIONAL_ROOT_REASONS` for known operational roots,
`staging-photos`, `misc-root`, `legacy-root-observations`, `legacy-root-diagnoses`,
`temporary-root`, `hidden-operational-root`, `not-listed-in-terrariums-json` (an unregistered
directory), and `root-file-not-in-backup-scope` (an unregistered top-level file). Paths nested
inside a registered terrarium are excluded through `operationalDataPathReason()`
(`lib/source-ownership.js`) rather than a second reason list — v2 must keep routing through that
single module, not fork a parallel classification.

**Candidate-row filtering.** `isObservationLogPath()` matches only
`.../observations/YYYY-MM-DD-observations.jsonl`; every other file (sensor JSONL, reports,
uploaded photos, `terrariums.json`) is archived byte-for-byte with no transform. For a matching
file, `backupContentForFile()` splits on `\n`, drops every line that is empty or whitespace-only,
then for each remaining line: if `JSON.parse` throws, valid UTF-8 source text is conservatively
retained because it cannot be classified. The whole file is decoded as UTF-8 before that step, so
invalid UTF-8 bytes are replaced during decoding and are not retained byte-for-byte. If a line
parses, it is dropped only when `sightingTier(parsed)` — called without a `residentId`, so the
`feedback`-array scoped-confirmation branch never applies during export. Top-level generic
resident fields, their legacy resident-prefixed aliases, boolean-like values, and unscoped
`feedback[].type` entries all affect the tier. Survivors are rejoined with `\n` plus exactly one
trailing `\n`; if nothing
survives, the function returns `null` and the whole file is omitted from the manifest and archive.
The source file on disk is only ever read (`fs.readFileSync`); this rebuild happens entirely in an
in-memory buffer. The **exact frozen v1 discrepancy**: blank/whitespace-only line removal and
final-newline normalization apply to the whole file, not just to lines adjacent to a dropped
candidate row — see the "Restored sandbox telemetry and media" section above and
[Manifest v2 forward-compatibility requirements](#manifest-v2-forward-compatibility-requirements)
below. `tests/fixtures/backup-export/` and the `BW-00` test block in `tests/backup-export.test.js`
lock this exact behavior with real-shaped sanitized fixtures.

**Archive safety limits and checksums.** Reading an archive rejects zip-slip (an entry name that
resolves outside the archive root via `..` traversal) and, by default, any entry whose Unix mode
bits mark it a symlink. `buildRestorePreview()`'s default quota while reading is `maxEntries: 5000`,
`maxEntryBytes: 50 MB` per entry (uncompressed), and `maxTotalBytes: 512 MB` cumulative
(uncompressed); these are not currently overridable through any route. Writing during restore
apply rejects a destination whose resolved target, or any path component on the way to it, is
itself a symlink (`assertNoSymlinkPathComponents`). The multipart archive upload itself (both
dry-run and apply) is capped independently at 512 MB / 1 file by `multer`
(`lib/services/backup.js`); exceeding it fails with `LIMIT_FILE_SIZE` before the archive is parsed
at all. Every manifest file's `sha256` is verified against the actual zip entry bytes during
restore preview (`verifyManifestChecksums`); any mismatch aborts the whole preview with
`CHECKSUM_MISMATCH` before any restore action is computed.

**Restore action vocabulary.** `buildRestorePreview()` assigns each manifest file one of three
actions: `registry_merge` for `notes/terrariums.json` itself, `replace_conflict` if the target
path already exists on disk, otherwise `write`. Each archive terrarium is assigned `conflict` if
its id already exists in the current registry, otherwise `create`.

**Apply semantics.** `POST /api/backup/restore/apply` accepts `mode: additive` (default) or
`mode: overwrite`; any other value is rejected as `UNSUPPORTED_RESTORE_MODE`. In `additive` mode,
only `write`-action files are written and only terrarium ids that do not yet exist are added — an
existing terrarium is left completely untouched even if the incoming record differs. In
`overwrite` mode, eligible `write`- and `replace_conflict`-action files are written, and an existing
terrarium is shallow-merged with the incoming fields, **except** that a `role` mismatch between
the existing and incoming terrarium throws `RESTORE_ROLE_CONFLICT` (HTTP 409). In additive mode,
the existing terrarium id is rejected earlier as `RESTORE_CONFLICT` before role comparison. A file
flagged `auth_protected` blocks the entire apply with `RESTORE_CONFLICT` (HTTP 409)
in **either** mode — auth-protected paths are never silently skipped and are never restorable
through this endpoint. Additive-mode terrarium id conflicts also block the entire apply (HTTP 409)
with the conflicting ids and paths listed in the response. Blocking conflicts are preflighted, so
no file is written when one is found. After preflight, each accepted file write is separately
atomic (`writeFileAtomic`) and has legacy-path corrections applied before being written; the
registry is written last and only if at least one terrarium was created or updated. A later I/O or
symlink failure can therefore leave an explicitly bounded partial restore of earlier atomic files;
v1 provides no request-wide rollback.

**Ledger exception, both restore APIs.** Overwrite is never permission to replace a different
local JSONL history. An identical log can be kept; a local suffix or divergent log blocks the
restore. Compare bytes before writing, including malformed and unclassified rows. Preserve the
current data and reconcile separately or restore into a fresh installation. A concurrent append or
newly created sensor log must not be lost between review and publication.

New logs outside the observation and care locks require same-directory hard links. Unsupported
storage returns `RESTORE_HARD_LINK_REQUIRED`. Earlier files may already have been applied. Preserve
the current data and check job status before cancelling or recovering on compatible storage.
For a new ordinary file the no-replace rename is also available. For an ordinary replacement,
the synchronous commit checks the reviewed contents again after the temporary file is complete.
Cancellation, lock ownership and path checks precede live publication for both writer types.

**Restore audit counts.** The apply response's `restore_audit` reports: `terrarium_count` (archive
terrarium entries with an id), `observation_count` (the sum, across every written
`.../observations/YYYY-MM-DD-observations.jsonl` file, of non-blank lines in the
already-legacy-path-corrected buffer that was written to disk — i.e., counted net of the
export-time candidate drop, not the original source line count), `report_count` (one per written
`...-report.json` file), `uploaded_image_count` (one per written file directly under
`.../photos/`), `sensor_history_day_count` (one per written `.../sensors/YYYY-MM-DD-sensors.jsonl`
file), `earliest_restored_date`/`latest_restored_date`/`latest_data_date` (derived per written file
from its filename date pattern), and `view_latest_data_date` (set only when `latest_data_date` is
strictly before the current local date, signaling the UI to offer a "View latest restored data"
action instead of defaulting to today).

## Export job file-backed staging (BW-01)

The `/api/backup/export/jobs` queue (`lib/backup-export-jobs.js` and `lib/backup-export.js`, wired
into `routes/backup.js`) never buffers a whole export archive, or a whole source file, in memory.
This section documents the runtime contract that replaced the old in-memory `job.buffer`; it does
not change the manifest/archive byte format above, which stays byte-compatible with v1.

- **Bounded-memory observation filtering.** An observation JSONL file's frozen v1 candidate-row
  filtering (drop blank/whitespace lines and candidate rows; retain malformed lines verbatim,
  using v1's UTF-8 decode/re-encode behavior; retain a CR immediately before an LF; force exactly
  one trailing LF after each kept row) is reproduced by a streaming line-splitting transform
  (`lib/backup-export-line-filter.js`'s `createObservationLineFilterTransform()`), bounded by one
  line rather than one file. `backupContentForFile()` (used by the in-memory `createBackupArchive()`
  above) and this streaming transform share the same line-level predicate
  (`shouldKeepObservationLine()`), so the two code paths can never silently diverge. Every other
  source file is streamed verbatim; no source file's full content is ever held in memory.
- **One immutable read per source file (TOCTOU elimination).** Every source file the job archives
  — filtered-and-streamed for observation JSONL, streamed verbatim otherwise — is copied exactly
  once into a private, per-job scratch file while it is hashed and sized
  (`stageFileToScratch()`). The manifest and the ZIP archive are then built only from those
  immutable scratch bytes; the original source file is never read a second time. This closes the
  hash/archive TOCTOU window: a source file that changes (or is deleted) on disk after staging can
  no longer produce an archive whose bytes disagree with its own manifest entry/checksum.
- **Staging and scratch directory hierarchy.** Job archives live in a staging directory that is
  always a sibling of, and never inside, `NOTES_DIR` — so a staged export can never be walked and
  archived by a later export — at `path.dirname(NOTES_DIR)/backup-export-staging` by default,
  overridable via the `BACKUP_EXPORT_STAGING_DIR` environment variable (e.g. to point at a
  dedicated volume). Each job gets its own scratch subdirectory, `backup-export-<job id>.d`, holding
  one numbered scratch file per staged source file; the scratch directory is always removed, on
  both success and failure, before the job settles.
- **Permission hardening.** The staging directory is created (and `chmod`'d even if it already
  existed, since `mkdirSync`'s `mode` option only applies to directories it actually creates) with
  mode `0700`. Each job's own per-job scratch directory, by contrast, is created with a
  non-recursive, exclusive `mkdirSync()` call (`ensureExportScratchDir()`): since a job id is only
  ever used once and the staging directory is already guaranteed to exist by the time a job runs,
  a scratch directory has no legitimate reason to already exist, so this call throws `EEXIST` on
  *any* pre-existing filesystem entry at that exact path — regular directory, file, or symlink —
  rather than silently traversing into or adopting one. The mode is only ever (re-)asserted via
  `chmodSync` on a directory this call just created itself (to defeat umask stripping bits), never
  on something pre-existing. Every staged scratch file and every in-progress/ready archive file is
  opened with an exclusive create (`flags: 'wx'`) and mode `0600`, so a staged copy of private data
  is never briefly world- or group-readable and can never silently overwrite an existing file at
  the same path.
- **Staging-path safety.** `assertExportStagingDirSafe()` rejects a staging directory that is,
  lexically or (once both paths exist, via `fs.realpathSync`) through symlink resolution, equal to
  or nested inside `NOTES_DIR`, throwing `BackupExportStagingPathError`
  (`error.code: "BACKUP_EXPORT_STAGING_UNSAFE"`). The router runs this check both before creating
  the staging directory (a cheap lexical check, so an unsafe directory is never even created) and
  again immediately after (to also catch a symlink-based bypass that only a realpath resolution
  can reveal). An explicit `BACKUP_EXPORT_STAGING_DIR` override is checked exactly the same way and
  cannot bypass this rule. The underlying containment check (`isPathOutside()`) compares
  `path.relative(base, candidate)` against `'..'` and `'..' + path.sep` specifically — not a bare
  `startsWith('..')` — because a genuine child path segment that merely *starts with* two literal
  dots (e.g. a real subdirectory literally named `..evil`) also produces a relative string
  starting with `".."` even though it denotes a normal child, not a parent-traversal; a bare
  `startsWith('..')` check would have let a staging directory literally at
  `NOTES_DIR/..evil` pass this safety check.
- **Normalized ZIP entry timestamps.** Every ZIP entry a job writes — the manifest and every staged
  file — is dated the job's own `generatedAt` timestamp, never a source file's mtime, so a source
  file's on-disk timestamp never leaks into the archive and archive entry metadata never diverges
  unpredictably between the in-memory and file-backed code paths. `generatedAt` is validated
  (rejecting anything that parses to an `Invalid Date`) before any other work — including the
  read-only directory scan and before any private scratch directory is created — because the
  underlying `compress-commons` ZIP toolchain does not itself reject an invalid date: it silently
  clamps out-of-range years into the DOS date format's representable bounds, and would otherwise
  let an `Invalid Date`'s `NaN` fields silently coerce into a nonsensical-but-non-throwing DOS
  value deep inside the archiving phase. (Note: the underlying `compress-commons`/`yauzl` ZIP
  toolchain encodes a `Date`'s *UTC* calendar fields as a DOS date/time but decodes them back
  through the *local* `Date` constructor; round-tripping a `date` option through this stack is
  therefore only exact relative to that UTC-fields-as-local transformation — not the actual
  instant — regardless of the host's timezone. This is a property of the ZIP toolchain, not of
  this project's normalization.)
- **Symlink/device-swap protection on read.** Every source file the file-backed job path reads is
  opened via `openRegularFileReadStream()` (`lib/backup-export.js`), which opens with Linux's
  `O_NOFOLLOW` and then `fstat()`s the already-open file descriptor (never the path again, which
  would just reopen the same race window) to confirm it is still a regular file before any byte of
  it is read. This closes the TOCTOU gap between the directory walk's `lstat`-based symlink skip
  and this later, separate read: a symlink swapped into a source file's path after the walk
  reliably fails to open at all (`O_NOFOLLOW` → `ELOOP` on Linux), and a non-symlink but
  non-regular entry (directory, device, FIFO) swapped into the same path instead opens successfully
  but is caught by the `fstat` check. Product support is Linux-only, so `O_NOFOLLOW`'s lack of a
  portable fallback is acceptable; this protection applies only to the new file-backed job path,
  not to the original in-memory `createBackupArchive()`/`backupContentForFile()` path. The
  verified descriptor is closed on any setup failure — including a synchronous throw from
  `createReadStream()` itself — so it is never leaked regardless of which step fails.
- **Atomic writes.** A job writes to `backup-export-<job id>.zip.tmp` and only `rename()`s it to
  `backup-export-<job id>.zip` after the write finishes cleanly, so a mid-write crash or failure
  never leaves a partial file that looks like a valid ready archive. Any failure removes the temp
  file this call itself created.
- **Hardened failure cleanup.** `stageFileToScratch()` and `writeZipEntriesToFile()` both always
  wait for their destination write stream to actually report `'close'` (destroying it first if
  needed) before touching the partial file on disk — the exclusive-create `open()` behind
  `fs.createWriteStream()` is asynchronous, so cleaning up before it settles could let a still-
  pending open recreate the file *after* the cleanup unlink runs, leaving an orphaned "ghost" file.
  Both functions also track whether their own exclusive-create `open()` actually fired: if it never
  did (e.g. `EEXIST` because some other file, directory, or symlink already occupied the target
  path), this call never owned that path, so cleanup never runs at all and the pre-existing entry
  is left completely untouched — cleanup only ever removes a scratch/temp file this call itself
  created. A cleanup (unlink) failure while reacting to a primary failure never masks or hangs the
  primary rejection: both are surfaced together via `combineExportFailures()`, which returns an
  `AggregateError` (with `.code`/`.cause` still mirroring the classified primary failure, so
  `isBackupExportDiskFullError()` and any caller that only inspects `.code` keep working without
  unwrapping `.errors`) when both a primary and a cleanup error occur. A synchronous throw from
  `fs.createWriteStream()` or from `source.pipe()`/`archive.pipe()` is caught and routed through
  the same combined-failure path rather than escaping uncaught.
- **Scratch-directory ownership is annotated, never assumed.** `createBackupArchiveToFile()`
  (`lib/backup-export.js`) reaches its own `ensureExportScratchDir(scratchDir)` call unguarded: if
  that throws (most commonly `EEXIST`, because `scratchDir` is already occupied by a leftover or
  an attacker-planted directory), this job never actually created — and therefore never owns —
  `scratchDir`, and that raw, unannotated error propagates straight out. Only once
  `ensureExportScratchDir()` has already succeeded, and this call's own later attempt to remove
  that same directory again has failed, does the thrown/combined error get annotated with a
  non-client-exposed `backupExportOwnedScratchDir` property equal to `scratchDir` — the one
  signal that a directory this job genuinely created may still be on disk and is safe to retry
  removing later. `runBackupExportJob()`'s catch block (`routes/backup.js`) reads that annotation
  and only ever adds `scratchDir` to a failed job's cleanup targets when it exactly matches the
  server-derived `scratchDir` for that job; an unannotated (or mismatched) scratch directory is
  never touched by the router, immediately or on any later retry, so a pre-existing/foreign
  directory a job never owned is guaranteed to survive that job's failure indefinitely. The temp
  and ready artifact paths are always attempted regardless (they are always this job's own,
  server-derived paths, and unlinking a path that never existed is a harmless no-op).
- **Failed-job cleanup persists and retries until it fully succeeds.** A failed job's still-
  pending cleanup targets (temp path, ready path, and — only when owned — scratch directory) are
  recorded on the job's own internal (never serialized) record. `runBackupExportJob()` makes one
  best-effort cleanup attempt immediately; whichever targets still fail are logged (never thrown,
  so cleanup outcome never blocks the job from reaching terminal `failed` status) and kept for the
  TTL sweep below to retry, exactly as many times as it takes.
- **Disk-full is a distinct error.** A job that fails because a staging or archive write hit
  `ENOSPC` reports `error.code: "BACKUP_EXPORT_DISK_FULL"` on `GET /api/backup/export/jobs/:id`
  instead of the generic `BACKUP_EXPORT_FAILED` used for other I/O failures, so clients/operators
  can tell "the disk is full" apart from any other export failure. This classification survives
  being combined into an `AggregateError` with a cleanup failure.
- **TTL cleanup retries on failure.** The existing job TTL sweep (`BACKUP_EXPORT_JOB_TTL_MS`,
  default 15 minutes) unlinks a ready job's backing file and retries any of a failed job's still-
  pending cleanup targets (see above) before it ever purges the job's Map entry, so ready archives
  and failed-job artifacts do not accumulate on disk. The Map entry (and every path it still
  references) is only ever deleted once *both* the ready-file unlink and every pending cleanup
  target have actually succeeded; if any of them fails with a real (non-`ENOENT`) error, the job's
  Map entry is kept intact rather than deleted, so the next timer tick retries exactly what is
  still left instead of silently abandoning it. The sweep timer's own callback is wrapped in a
  try/catch that logs (never throws) any failure, so a broken cleanup pass is retried on the
  timer's next tick instead of escaping the callback and crashing the process.
- **Restart/orphan handling.** Because the in-memory job Map is always empty immediately after a
  process (re)start, the router sweeps the staging directory once at construction time and removes
  any file or per-job scratch directory matching this module's own naming convention — safely
  clearing orphans (including a scratch directory left behind mid-staging by a crash) without any
  risk of deleting anything that belongs to a job this process still knows about.
- **Download streams from disk.** `GET /api/backup/export/jobs/:id/download` streams the ready
  file via `fs.createReadStream` instead of sending an in-memory buffer. A read failure before any
  bytes are sent returns a `BACKUP_EXPORT_DOWNLOAD_FAILED` 500; a failure after bytes have already
  started streaming aborts the connection (headers/body are already committed, so a clean JSON
  error can no longer be sent). The existing single-download-then-409 behavior (the job flips to
  `status: "downloaded"`) is unchanged.
- **API/route compatibility.** The single `backupExportJobs` Map singleton, its `app.locals`
  wiring, and every existing `/api/backup/export*` request/response shape are unchanged; only the
  job's internal storage moved from a buffer to a file path. The synchronous `/api/backup/export`
  route and the original v1 file/content/manifest semantics are also unchanged.
- **Source data is read-only.** Every source file the job archives is only ever read (via a
  bounded-memory stream, filtered through the candidate-row transform for observation JSONL); no
  source file under `NOTES_DIR` is ever written, moved, or truncated by the export job queue.

## Restore job upload-once staging (BW-02)

The `/api/backup/restore/jobs` queue (`lib/restore-jobs.js`, `lib/restore-apply.js`, and
`lib/restore-job-routes.js`, wired into `routes/backup.js`) adds a disk-backed, upload-once restore
workflow alongside the original synchronous `/api/backup/restore/dry-run` +
`/api/backup/restore/apply` endpoints (unchanged, see "Manifest v1 freeze (BW-00)" above). It never
lets `apply` re-derive trust from a second upload or a re-parsed file; every job applies the exact
bytes staged at upload time.

- **Upload once; preview and apply share the same staged bytes.** `POST
  /api/backup/restore/jobs` accepts a single multipart archive upload, streams it straight to a
  private staging file (`createRestoreJobUploadMiddleware()`, backed by a custom streaming Multer
  storage engine, never
  buffering the whole archive in memory), and computes its SHA-256 while streaming. That hash is
  recorded in the job's durable record and never recomputed from a different upload afterward.
  `POST .../:id/preview` and `POST .../:id/apply` both re-hash the *same* on-disk upload file
  before doing anything else and reject (`RESTORE_JOB_HASH_MISMATCH`, 409) if it no longer matches
  the recorded hash — catching both a tampered/corrupted staged file and any attempt to swap the
  bytes an id refers to. Neither preview nor apply accepts a new file; only a job id, and — for
  apply — the mode and the echoed-back hash (see "Exactly one explicit confirmation" below).
- **Preview is mandatory before apply.** Apply always re-runs `buildRestorePreview()` against the
  staged bytes itself (never trusting a client-supplied preview payload) to compute conflicts, so a
  client cannot apply without having ever previewed and cannot apply against a stale preview after
  the staged archive was tampered with (the hash check above would already have caught tampering,
  but the fresh preview also protects against a preview that predates a registry change made by
  another request in between). Re-previewing an interrupted job retains its interrupted journal
  and held lock, so reviewing the current conflicts never discards the only safe resume path.
- **Exactly one explicit confirmation.** `POST .../:id/apply` requires the request body's `sha256`
  to exactly equal the job's own immutable recorded hash (`RESTORE_JOB_HASH_MISMATCH`, 409,
  otherwise) and requires `mode` to be `additive` or `overwrite` (defaulting to `additive` when
  omitted; `UNSUPPORTED_RESTORE_MODE`, 400, for anything else). This echoed-back hash is the "exact
  one explicit confirmation" the caller makes: it can only ever confirm applying the same
  previously-staged/previewed bytes, never authorize a new upload.
- **The review also identifies local targets.** A v1 or selective preview returns `review_id`
  bound to the job, archive and destination snapshots. Settings and first-run restore echo it as
  `X-Restore-Review` at Apply; API clients may equivalently include `review_id`. An older hash-only
  API confirmation can identify only the original, unsuperseded review. A new review of changed
  targets invalidates that fallback. Stale confirmations return `409 RESTORE_REVIEW_CHANGED` before
  publishing anything. Re-previewing an interrupted v1 job classifies the existing logs for display
  without replacing the original checks or releasing its lock. V1 and selective Resume require the
  same frozen review as Apply, even after a restart, and still verify checkpoints.
  A staged job without its original target evidence needs a new preview. If interrupted, it cannot
  acquire replacement evidence: follow the cancellation or recovery guidance for that job. Resume
  verifies checkpointed files under the apply locks and reconstructs audit counts, dates and path
  corrections from the verified prepared entries, excluding any later permitted append.
- **Durable, restart-surviving job index.** Every job's full state (id, immutable `sha256`/`size`,
  `status`, `mode`, timestamps, `filesWritten`, a checkpointed registry change, `error`, `result`) is written atomically
  (temp-file-plus-`rename()`, mode `0600`) to its own JSON record file
  (`writeRestoreJobRecord()`) on every state transition — this file, not the in-memory `Map`, is
  the durable index. `sweepRestoreStagingDir()` rebuilds the in-memory job `Map` from these records
  once at router construction (i.e. on every process restart), so an in-flight or staged job
  survives a crash or restart rather than being silently forgotten. A record read back with a
  schema that predates a currently-optional field (e.g. an older build's record missing
  `filesWritten`) rehydrates without crashing; apply defaults any such missing array field to `[]`
  before using it.
- **Restore lock/journal with fail-closed resume.** A single restore-wide lock file
  (`restore.lock`, mode `0600`, written with the job id/pid/start time) is acquired
  (`acquireRestoreLock()`) immediately before the first file write and held until the job reaches a
  terminal state (`applied`, `aborted`) — never released on an interrupted write loop. A second
  apply for a *different* job while the lock is held is rejected with `RESTORE_LOCKED` (409,
  including which job holds it); a repeat apply for the *same* job id/hash/mode that already holds
  the lock is treated as an idempotent resume, not a conflict. On restart, `sweepRestoreStagingDir()`
  re-derives the lock holder from the same on-disk lock file and forces that job's rehydrated
  status to `interrupted` — regardless of what status its last-written record shows — because a
  crash mid-write leaves that status unverified; only an explicit resume (re-POST apply with the
  same id/hash/mode) or an explicit abort can clear it. A lock-acquire failure for any reason other
  than an already-held lock (e.g. an I/O error reading the lock file) is caught by an outer
  handler that releases the lock, marks the job `failed`, and returns a clean `RESTORE_APPLY_FAILED`
  500 rather than risking an unhandled rejection that would hang the response and leak the lock.
  The legacy synchronous apply participates in the same router-wide in-process guard, so it cannot
  race a job apply; it does not create a durable lock because its request-buffered upload cannot be
  resumed after a process crash.
- **Atomic, idempotent apply.** Each file the write loop lands on disk goes through the same
  `writeFileAtomic()` used by the original synchronous apply path (see "Legacy path correction"
  above), so a mid-loop crash can never leave a half-written destination file. `job.filesWritten`
  is appended to and persisted after every single file write (not just at job completion), so a
  resumed apply verifies every checkpointed destination against the identical bytes (including
  requested legacy-path rewrites) from the immutable staged archive, then skips only matching
  files. A mismatch remains fail-closed under the held lock; it cannot be silently overwritten.
  A checkpointed registry change receives the same exact-match check, so a crash after the
  registry write can resume without treating its own completed mutation as a new additive conflict.
- **Fail-closed, visible interruption; disk-full is distinguished.** A write-loop failure marks the
  job `interrupted` (lock retained, resumable/abortable) rather than `failed` (terminal, lock
  released), and its `error.code` is `RESTORE_DISK_FULL` specifically when the underlying error is
  an out-of-space condition (`isRestoreDiskFullError()`, mirroring the BW-01 export queue's
  classification) or `RESTORE_APPLY_INTERRUPTED` for any other I/O failure, so operators can tell
  "the disk is full" apart from any other interruption. A registry-save failure after the write
  loop has already landed files on disk is likewise `interrupted`, not `failed`, since files may
  already be on disk and the lock must stay held for a safe resume. If the durable journal itself
  cannot be checkpointed after a file write, the held lock is likewise retained and the primary
  disk-full/error response remains visible rather than attempting an unsafe unlock.
- **Conflict/role/camera/auth rules are unchanged.** Additive-mode file/terrarium conflicts,
  overwrite-mode role conflicts, camera-prefix uniqueness validation, and auth-protected paths are
  evaluated exactly as in the synchronous apply path (both now share the same
  `lib/restore-apply.js` engine) — a conflict rejects with `RESTORE_CONFLICT` (409) or
  `CAMERA_PREFIX_REQUIRED` (409) before any write, and the job is marked `failed` (lock released)
  rather than `interrupted`, since nothing was written. The sole resume exception is a
  checkpointed file or registry entry whose current bytes/value exactly match the immutable
  job journal; any other conflict on an interrupted job leaves its lock held for explicit
  resolution or abort.
- **TTL/orphan cleanup.** `BACKUP_RESTORE_JOB_TTL_MS` (default 15 minutes, mirroring the BW-01
  export queue) governs a periodic sweep (`cleanupRestoreJobs()`) that removes an expired job's
  staged upload/record and its Map entry — but never a job that currently holds the restore lock or
  is mid-apply (`applying` status or present in the in-flight apply guard), regardless of age, so a
  legitimately long-running or crash-interrupted apply is never silently reaped out from under
  itself. A route failure after staging also removes its owned temporary/final upload immediately
  and retries a failed unlink on later TTL sweeps. The same sweep runs once at router construction
  (via `sweepRestoreStagingDir()`) to clear orphaned upload/record/temp files left behind by a
  prior crash.
- **Private, symlink-safe staging directory.** Restore job uploads/records/the lock file live in
  their own staging directory — always a sibling of, and never inside, `NOTES_DIR` — at
  `path.dirname(NOTES_DIR)/backup-restore-staging` by default, overridable via
  `BACKUP_RESTORE_STAGING_DIR`, created with mode `0700` and validated with the same
  lexical-then-realpath `assertRestoreStagingDirSafe()` containment check used by the BW-01 export
  staging directory (see above) so a symlink cannot smuggle staging in/adjacent to `NOTES_DIR`.
  Every staged upload and record file is `0600`. No path under this directory is ever derived from
  user-controlled input beyond the server-generated job id (`crypto.randomUUID()`), which is itself
  restricted to hex-and-hyphen characters before it is ever used to build a filesystem path.
- **Bounded memory.** The upload itself streams to disk via `multer.diskStorage` (never buffered
  whole in memory); hashing the staged file (`hashFileAtPath()`) streams it rather than reading it
  whole; preview and apply reuse the existing v1 zip reader's per-entry-buffered `readZipEntryBuffer()`
  and its existing archive-wide safety maxima (entry count, total uncompressed size, per-entry size
  — see "Manifest v1 freeze (BW-00)" above), which this milestone does not relax.
- **No auto-activation.** Restoring a job never re-enables auth, consent, notification schedules,
  or export/backup destinations from the restored data; those remain exactly as unactivated as the
  original synchronous restore path leaves them (see "Auth and secrets exclusion" above) —
  upload-once staging changes nothing about what gets restored, only how the bytes are staged,
  confirmed, and applied.
- **API/route compatibility.** BW-02 retained the synchronous `/api/backup/restore/dry-run` and
  `/api/backup/restore/apply` routes and the original v1 reader. The later [camera recovery
  exception](#live-camera-ownership-during-registry-recovery) requires a job for unsafe new
  baseline additions and reports partial writes using the existing error response fields.
- **Out of scope for this milestone.** Encryption, manifest v2 selection, scheduling/storage UI,
  sensor import, restic, and first-run UI are unaffected by this milestone and are not implemented
  here.

## Manifest v2 forward-compatibility requirements

### Protected resident profile export (Evergreen EV-02 Phase 1b)

The additive protected export uses manifest v2 only and does not widen the v1 export. Its exact
top-level shape is `format`, `version`, `archive_scope`, `generated_at`, `subject`, `exclusions`,
`omissions`, and `files`; `subject` is `{ terrarium_id, resident_id, source_context_epoch }`.
The scope is `protected_resident_profile`, exclusions are exactly `auth`, `account-attribution`,
`care-profiles`, `pending-candidates`, `observations`, and `external-camera-frames`, and omissions
are `{ media_id, reason: "selected-media-missing" }`. Required categories/paths are
`resident_history` → `protected/resident-history.json`, `resident_profile` →
`protected/resident-profile.json`, and `derived_index` → `protected/chronology.md`; selected media
uses at most one each of `protected/media/{profile,head,body,side}.jpg` with IDs
`resident-reference:{slot}`. Every file declares exact byte `size` and SHA-256. Unknown fields,
duplicate or unknown IDs, category/path mismatches, missing required files, every directory entry,
unmanifested payloads, and checksum/size mismatches reject the archive. Protected v2 restore is
upload-once, job-only, additive, immutable-plan/CAS protected, and never mutates registry or auth.
Applied protected jobs are terminal; only previewed, failed-before-publication, interrupted, or
aborting jobs may be cancelled or rolled back. If a process stops after durably recording applied
publication but before releasing its owner-token lock, restart preserves the applied terminal state
and releases only that exact stale lock; it never converts the job into abortable recovery.
An in-process lock-release error after durable publication is handled the same way: the apply
response/result remains successful and terminal, lock cleanup is recorded separately, and restart
retries only exact owner-token cleanup.

These requirements are frozen now, during BW-00's characterization, for whichever milestone
implements manifest v2 selective candidate filtering. They are requirements on the future
implementation, not a description of anything that exists today.

- **Preserve every retained line's original bytes**, including its line-ending style (`\n` versus
  `\r\n`). v1's `join('\n')` reconstruction is incidental, not a guaranteed contract, and must not
  be treated as prior art for v2's line handling.
- **Preserve blank and whitespace-only lines exactly** when they are not the specific row being
  filtered out. v1's whole-file blank-line omission (frozen above) must not be carried forward:
  v2's candidate filtering must remove only rows that are actually candidate-tier sighting rows,
  never a blank line, and never a line merely because it sits next to a dropped row.
- **Preserve malformed/unparseable lines verbatim**, matching v1's conservative keep-when-unsure
  behavior — v2 must not become stricter about what it keeps, only more precise about what it
  drops.
- **Preserve the source file's final-newline state exactly** (present or absent) instead of always
  appending exactly one trailing `\n` the way v1 does today.
- **Never rewrite, truncate, or reorder the source file.** Selective export must read and hash via
  streams and write only to a staging copy, per the append-only JSONL contract in
  [`AGENTS.md`](../AGENTS.md) and the [Portable archive/restore
  architecture](projects/project-blue-whale.md#portable-archiverestore-architecture) section of the
  Blue Whale tracker.
- **Read v1 archives correctly forever.** A v2-capable restore reader must still restore a v1
  archive without modification; v2 is additive to the manifest format, not a breaking migration.
- **Treat the frozen archive safety limits** (`maxEntries: 5000`, `maxEntryBytes: 50 MB`,
  `maxTotalBytes: 512 MB`, 512 MB upload cap) as the v1 compatibility baseline, not values to
  remove silently. A v2 category/streaming redesign may introduce reviewed higher or configurable
  maxima only alongside evidence that its memory, disk, and archive-validation profiles remain
  safe, recorded in the Blue Whale tracker's decision log.

## Authority-aware restore recovery

Restore preflight validates every baseline before ordinary writes. Schema-v1 JSON must validate
exactly; legacy JSON is migrated with one frozen installation timezone and migration instant. Invalid,
unsupported, or contradictory baselines fail the whole restore. Markdown is regenerated from canonical
JSON, and job records persist the frozen context before preflight so resume cannot change the epoch.

## Sensor logical series companion metadata archive (V9)

Logical sensor metadata (series definitions, name event histories, name reservations, and producer
memberships) is backed up and restored through the canonical JSON document format
`gaia-sensor-logical-series` version 1.

- **Document schema:** Strict canonical serialization with SHA-256 document and entry hashes.
  Prohibits unmanifested fields, unpaired surrogates, and un-normalized identifiers.
- **Maintenance coordinator integration:** Metadata preview and apply operations must acquire the
  sensor writer coordinator (`beginMaintenance` / `holdMaintenance` / `releaseMaintenance`) or fail
  closed with retryable HTTP 503.
- **Idempotency and conflict detection:** Applying metadata is atomic and idempotent. Existing series,
  reservations, and memberships are preserved. Conflicting series definitions or name reservations
  reject the entire import.

## Dormant Logical Authority and isolated sensor recovery (BW-07 PR6a / Gate6b)

The implementation contract for server sensor authority logical export and recovery is specified in
[`docs/features/blue-whale-bw07-recovery.md`](features/blue-whale-bw07-recovery.md) and the security wire
protocol is specified in [`docs/features/blue-whale-bw07-recovery-protocol.md`](features/blue-whale-bw07-recovery-protocol.md). It operates under
strict isolation rules:

- **Dormant Logical Authority (DLA):** Export generates a credential-free, typed positive projection
  from an offline or coherent Backup API snapshot of schema V10 into deterministic NDJSON tables within
  the archive namespace `sensor-authority/`. It captures physical sensor events, gap markers (`sensor_gap_markers`),
  premap exclusions (`sensor_migration_premap_exclusions`), generation revisions, and raw V9/V10 logical rows. All machine credentials,
  nonces, proofs, signer identities, and coordinator states are dropped.
- **Three digest classes:** Distinguishes recomputable projection roots (framed domain-separated SHA-256), recomputable event/revision
  content hashes, and opaque dropped-artifact hashes. Unsigned archives make no claim of original
  signer authenticity; external verification against trusted source detects divergence.
- **Stable snapshot requirement:** Exports fail closed if any assignment operation is unresolved
  (`requested`, `published`, `acknowledged`, `switched`, `blocked`), any capture generation or logical
  series is staged, or an external coordinator lock is held. Maintenance export acquires coordinator type
  `import`, owner `v10-logical-authority-export`, and scope `all`.
- **Upload-once restore and UI integration:** Selective v2 restore processes the reserved
  `sensor_authority` category only when the reviewed capability flag is enabled. Restored authority
  data is written exclusively as dormant DLA evidence to the private dedicated mount
  `./data/sensor-recovery` (`/data/sensor-recovery`). Restore UI displays dormant target counts and an
  explicit notice that activation requires separate Owner recovery tooling; no activation action is
  offered in the browser.
- **Recovery Runtime (R1):** An isolated scratch runtime with its own `application_id` and
  `user_version` that strictly rejects production V10 and is rejected by V10 openers. R1 never
  migrates production V10, requires fresh existing-node trust and Pi-attested atomic seals with
  strictly higher fences, and admits old tail replay only after activation. Missing tail intervals
  fail closed.

## Evergreen EV-03 keeper continuity manifest v2

`keeper_continuity` is a separate strict manifest-v2 scope for immutable historical keeper
attribution. It does not widen v1 or the protected resident-profile EV-02 scope. The minimal
top-level wire shape is exactly:

```json
{"format":"terrarium-tracker-backup","version":2,"archive_scope":"keeper_continuity","generated_at":"2026-08-14T12:00:00.000Z","events":[{"event_id":"550e8400-e29b-41d4-a716-446655440000","timestamp":"2026-08-14T11:59:00.000Z","transition":"owner_demoted","actor_label":"Primary keeper","subject_label":"Second keeper"}]}
```

No other fields are accepted. `event_id` is lowercase UUIDv4 with required RFC 4122 version and
variant bits. Timestamps are strict UTC instants in exact `YYYY-MM-DDTHH:mm:ss.sssZ` form;
impossible dates and non-`Z` offsets are rejected. `transition` is exactly one of
`owner_promoted`, `owner_demoted`, `owner_access_removed`, `self_owner_demoted`, or
`self_owner_access_removed`. The two self-transition values preserve EV-03B's immutable distinction
between retaining Keeper access and removing access; portable export never translates or collapses
them. Each label is
trimmed, non-empty, at most 120 UTF-8 bytes, and rejects control characters. Labels are keeper-
entered snapshots, never account IDs, email, username, credentials, or ceremony data. At most
10,000 unique events are allowed, ordered by timestamp then event ID for ties.

The archive closure contains exactly `backup-manifest.json`; continuity events are inline in that
strict UTF-8 JSON manifest and duplicate JSON keys are rejected. Any other ZIP entry, unknown field,
duplicate event ID, or unmanifested file rejects before mutation. Event IDs, timestamps, and
snapshots are immutable. Export includes only explicitly
requested snapshots and never auth state, account identifiers, private label preferences, credentials,
sessions, passkeys, or roles. Restore is additive/idempotent by event ID: an identical event is a
no-op, while the same ID with different content is a blocking conflict. It creates or modifies no
auth and works with Local Auth disabled or absent. v1 and EV-02 behavior/exclusions remain unchanged.

The non-auth continuity authority is the exact versioned file
`<NOTES_DIR>/keeper-continuity/events.json`, outside `<NOTES_DIR>/auth`. Its document is exactly
`{"format":"terrarium-tracker-keeper-continuity","version":1,"events":[...]}` using the same event
schema/order and 10,000-event cap above. One install-scoped file-mutation lock protects a fresh read,
full merged-document validation, and atomic durable replacement. Export reads this authority;
restore performs complete archive and merged-authority preflight before acquiring the write lock and
revalidates under the lock before mutation, so one request writes all accepted events or none.

Every authority transition requires both actor and subject display labels as explicit keeper input
before its continuity outbox event can be created; labels are never defaulted from username, email,
or account records. The Local Auth embedded outbox drains crash-safely by first idempotently adding
the immutable event to the continuity authority, then checkpointing/removing that outbox item in a
serialized Local Auth mutation. A crash after authority publication but before outbox checkpoint
replays as an identical-event no-op. Same-ID/different-content conflicts keep the outbox pending and
surface recovery without partial writes. Restore uses the same authority mutation path and remains
available when Local Auth and `<NOTES_DIR>/auth` are absent.

## Regression gate

Protected restores are upload-once jobs. Phase 2a classifies malformed/unsupported manifests before
v1 and freezes a bounded internal plan while keeping preimages and host paths private. Phase 2b
persists exact baseline/profile/selected-media preimages and planned outputs in a private sidecar,
then holds the global restore lock and enclosure baseline lock while publishing media, profile, and
baseline JSON/derived Markdown with durable checkpoints. Same-hash apply resumes only when completed
outputs and untouched preimages still match. Abort rolls back in reverse order under the same CAS
rules and never writes the registry. Interrupted/aborting jobs are not TTL-reaped; cleanup retries
rather than discarding recovery evidence. Public responses expose only scope, subject, action/count
summaries, checkpoint phase, and whether recovery is required.

Backup/Restore changes must keep `npm run test:backup-restore` passing. The gate covers scoped backup export, restore preview/apply protections, reserved-root rejection, multipart archive handling, progress jobs, restored uploaded media, restored sensor-cache Trends behavior without a live sensor hub, and restore audit metadata.

## External rollback preflight (EV-01B)

Before starting an older build, run `npm run preflight:evergreen-rollback -- --max-schema 1`.
The command is strictly read-only: it loads the strict registry, skips reference terrariums, and
checks every arbitrary non-reference ID's baseline for a valid schema at or below the requested
maximum. Missing, unreadable, malformed, and higher-schema baselines are reported by ID and return
nonzero. There is intentionally no rewrite or apply option. Archive category semantics remain v1;
protected media is not promised by this contract.

Lifecycle journals and replay directories (`enclosure_baseline.json.lifecycle-journals` and
`enclosure_baseline.json.lifecycle-replays`) are operational state: nested instances are excluded
from source inventories and backup exports, and any matching manifest or archive path is rejected.
This is an exclusion, not a new archive category. Preflight validates the complete registry shape,
safe arbitrary IDs, references, camera values, and every supported authority before reporting the
exact number of checked non-reference baselines; it performs no writes.

**Temporary camera recovery hold.** Run the preflight from the current build. The older
standalone preflight reads the registry directly and can report compatible baselines while a
publication is pending. The current check also refuses a publication journal, unresolved camera
review or disposal entries, and outstanding baseline repairs recorded with camera recovery.
Unreadable recovery evidence must be resolved first. Do not delete or rewrite a journal to make
the check pass. An older server cannot enforce an outstanding camera review hold.

Finish the interrupted operation with a build that understands its journal. Once the original
cleanup is durable, registry publication completes and the outstanding recovery entries are
resolved, repeat the read-only preflight. Empty review and disposal lists and a settled restore
confirmation do not impose a new rollback floor. This does not change backup manifest versions,
the existing authority schema and format-2 restrictions below, or the [separate authorization
and compatibility requirements for rollback](operations/delivery.md#interruption-and-recovery).
The isolated regression loads the actual `c3800218` publication reader before and after recovery
with an active orphan, an inactive orphan, an already-written target and a new registration with
no orphan. All four cases verify refusal without writes and successful ordinary registry reads
and manifest refresh after recovery, preserving the unrelated camera throughout. An ownership
hold still blocks preflight after the version 4 journal clears. The check examines active and
detached file metadata even when a failed storage write prevented recording the ownership hold.

## Evergreen EV-01A2 rollback and restore contract

The first successful versioned occupancy-authority migration is the rollback floor. The minimum
compatible rollback is the authority-aware A1/A2 implementation commit identified by the Evergreen
release record: `1248833`. `EVERGREEN_CUTOVER=0` is an emergency pre-migration opt-out only and must not authorize a
legacy/fabricating writer against migrated data.

Before enabling cutover or starting migration, operators must take and retain a successful v1
Backup/Restore archive and dry-run evidence. The restore drill covers sanitized pre-migration legacy
occupied, post-migration versioned active, and post-migration versioned empty baselines. It proves
versioned authority remains valid, empty output remains exactly null, the baseline JSON-plus-Markdown
generation protocol is retained, and observation bytes are unchanged. This adds no archive format
and does not alter frozen v1 filtering.

## Evergreen format-2 supervised migration and targeted recovery

App-data format 2 is the first format that requires occupancy schema-v2 baselines. Normal server and
catch-up startup are verify-only: a populated legacy/schema-v1 install returns
`SUPERVISED_MIGRATION_REQUIRED` and never rewrites data. The target-image preflight creates one
deterministic plan, ordered by binary UTF-8 bytes, binding the exact registry, baseline JSON,
generated Markdown, registry aliases, per-terrarium manifests, installation timezone, and frozen
migration instant. Its complete source/output hash map is retained with the verified backup.

Before any migration-owned write, the operation journal must durably set migration state
`in_progress` and `incompatible_writes=true`. The dedicated target-image migration CLI alone may
then reuse the shared locked baseline/registry publisher. Resume accepts each planned file only at
its exact source or output hash; a `verified` checkpoint requires every file at its exact output
hash. Once the boundary is crossed, automatic rollback is permanently forbidden.

The format-2 marker is created or advanced from the exact journaled marker preimage only after all
migration output hashes verify. It is bound to operation ID, plan hash, and frozen instant. Failure
after the boundary permits target resume or explicit targeted recovery only. Recovery requires the
operation ID, evidence and recovery-manifest hashes, a stopped/quiesced app, exact current output
hashes, and per-file durable checkpoints. It restores only `terrariums.json`, enclosure baseline
JSON/Markdown, per-terrarium manifests, and the marker. It never restores/replaces observations,
auth, sensor authority, candidate rows, or unrelated notes. Observation bytes must remain unchanged
through migration and recovery evidence.
