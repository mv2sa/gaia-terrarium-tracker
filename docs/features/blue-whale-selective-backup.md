# Selective portable backup

## Keeper interface

Settings → Data & Support → Backup & Restore is global and Owner-only, not implicitly scoped to
the enclosure in the header. Demo Mode hides the live controls and never requests real export
metadata. Selection is temporary UI state, never an enclosure setting or a background write.

The format-2 primary action explicitly sends `format_version: 2`, unique selected terrarium IDs
and available selected category IDs to `POST /api/backup/export/jobs`. No-body/empty jobs and
`GET /api/backup/export` also write format 2, selecting all registered IDs and available ordinary
categories; held authority is never implicitly selected. An empty registry fails explicitly.
The buffered API uses the same file-backed engine. Choices come only from the Owner-only, no-store
`GET /api/backup/export/options`; failed or malformed metadata disables export and offers Retry.
All registered IDs, including Room Reference, initially appear selected. Core is locked on.

Under **In this backup**, each zone and record category uses a native checkbox with `role="switch"`.
The entire label is a touch target. Space toggles the focused choice. The On/Off caption follows
native checked state, including resets. Required and unavailable entries stay visible, labelled
and disabled. Changing a switch only changes the selection. Encryption remains a radio choice;
separate warnings still require explicit, initially unchecked acknowledgement.

The two columns stack on narrow screens. **Create & download** starts a browser download.
**Prepare to copy** prepares a source without downloading it. Copying requires a separate step.
Empty selection, metadata failure and active operations disable both. The guide’s Example state menu
shows one of the five action states at a time without running a backup. Encryption and restore material use labelled radio cards.
The destination risk appears under the selector. A changed destination clears consent.

## Coverage and omissions

Enclosure records include eligible enclosure settings and baselines, manual weights, lengths and
their preferences, current care profiles, reference data and otherwise unclassified eligible core
files. In particular, resident reference photos under `residents/` remain in Enclosure records
even when Uploaded photos (`photos/`) is off. Observations is optional and includes daily observation JSONL logs, including caretaker
and resident notes. Deselecting Observations omits those daily logs; other eligible standalone core
files remain retained. Other optional categories are Historical reports, Uploaded photos and Sensor
cache. Historical reports are original retained files, never regenerated or described as current
analysis. Selecting sensor cache never includes server-authoritative sensor history.
Stored photos and sensor-cache files remain eligible even when those capabilities are disabled,
with explicit retention notices. `omissions` contains both omission reasons and retention notices;
its length is not a count of omitted files. Full selection is not a whole-install recovery backup.
Canonical sensor history is a separate, default-off capability: it is available only with an enabled
V10 authority source and a configured trusted recovery port. Selecting it requires every registered
enclosure/reference zone and Core; a partial scope blocks export rather than silently expanding it.
Its restore publishes a separate dormant history copy before notes writes and validates that copy
again on Resume. It never overwrites or activates live sensor authority; offline Owner recovery
tooling and separate isolated-recovery acceptance are required. There is no activation action in
the backup UI. See the [BW-07 recovery contract](blue-whale-bw07-recovery.md).

Anyone with the default unencrypted ZIP can read it. Managed encryption is a separate explicit
choice; an unavailable selected key must not fall back to plaintext. Auth, account state, credentials, setup tokens and local consent
remain excluded. External raw camera/video and generated-timelapse roots are outside this ZIP;
media needs separate protection. Eligible files already inside selected notes trees are classified
by category, including unknown core paths; filenames alone do not imply an extension-based purge.
Protected archived-resident profiles and keeper continuity retain their separate manifest-v2
scopes. The UI links to Residents & Care for the existing protected-profile export, without
calling cross-feature internals or inventing a keeper-continuity navigation action.

The ready result and restore preview disclose backend-supplied selection, category statuses,
omissions and aggregate exclusion reasons. No source totals are fabricated from checkbox counts.
The UI expects `selection`, `categories`, `omissions`, `exclusions_summary` and
`unclassified_counts: { oversize, invalid_utf8, unparseable }` in those public results. Aggregate
counts must come from the completed manifest, not a fresh read of mutable source records.
Unclassified observation rows are kept byte-for-byte. Only when the backend reports a positive
unclassified count, show: “N rows could not be classified and were kept as-is; they may include
pending candidates.” Classified pending candidates are dropped from the archive, not the source.

Limits are supplied by metadata: 5,000 entries, 50 MiB per entry and 512 MiB total uncompressed
data. A limit failure offers smaller selections and separate backups; it never silently excludes
selected data to fit. A limit response retains `BACKUP_V2_LIMIT_EXCEEDED` and may provide
`details: { total_bytes, category_totals, terrarium_totals }`; maps contain actual byte totals,
not inferred care data or host paths. Only valid positive backend totals are displayed.
An active-job conflict keeps the choices and asks the keeper to retry after the other job finishes.
The browser must never attach to or download the competing job. Before download or destination
preparation, verify the accepted job, archive type, enclosures, categories and encryption against
the request. Selective and legacy Settings downloads use Fetch integrity to check the received bytes
against the ready job's SHA-256. The checksum header and delivered byte count must also match the job.
An unsupported browser, interrupted transfer or mismatch produces no download link and no unchecked
retry. Report only that the download started. Queued, scanning, hashing, archiving and failed states
remain distinguishable.

## Restore and lifecycle

The UI uploads a ZIP once through `/api/backup/restore/jobs`. Preview and apply use the same job
ID and SHA-256. Preview is mandatory. Apply uses an explicit confirmation dialog and the chosen
`additive` (default) or `overwrite` mode, with existing unsaved-Settings confirmation preserved.
Protected archives hand the already staged id/hash to the existing protected controller rather
than uploading twice. Keeper continuity remains additive and does not recreate access or accounts.

Preview lists affected zones, files and categories. Distinguish identical logs, additional local
entries and divergent histories; neither mode can overwrite a different log. Disable Apply when a
known conflict prevents the chosen mode. Warn that overwriting other files may remove newer data.
A precisely matching Room Reference can be kept in an additive restore. A different role or changed
assignment is not a match. An animal enclosure still requires its baseline.
If the reference JSON already matches and only its Markdown is missing, verify the JSON again
under the mutation lock and publish just the missing companion. Apply and Resume use the same
read-only JSON and frozen migration time to derive that text. The retained JSON does not supply
a new registry alias, lifecycle epoch or file checkpoint.

Each accepted file write is atomic, with a durable journal for resume and registry publication
last; there is no request-wide rollback. Interrupted jobs retain recovery controls. Cancelling an
ordinary staged job does not undo files already restored. Recovery stores only
job ID, archive hash and minimal completion metadata in optional browser storage, never care
content or paths.

An unconfirmed Apply is resolved by checking the same job, never by silently applying again. A
repeat preview that finds the archive already applied follows the same completion path as a status
check, direct success and **Finish restore**. If the server requires cancellation, neither status
nor preview can offer Resume. Preserve dirty forms until the keeper accepts the reload. Keep the
pre-restore editors unavailable while waiting for that decision and refreshing the registry, active
enclosure configuration and revision-bound baseline. Show reload progress until the recovery pointer
is cleared and the archive picker is released. If a read fails, keep the pointer and offer
**Refresh restore status** to retry the reads without reapplying files. A resumed job rechecks
every written file; changed or missing checkpoints stop recovery rather than replaying the write.

After dispatch, an unreadable reply or interruption keeps the affected Settings forms unavailable.
The notice outside the forms directs the keeper to **Data & Support → Refresh restore status**.
Apply status covers archive validation before the first checkpoint. Zero recorded files alone
cannot release the hold. A settled failure with explicit no-write evidence can. Cancelling a partial restore requires a
workspace reload because cancellation leaves earlier files in place. When only a legacy text
baseline exists, the server signals `X-Baseline-State: markdown-only` on the unavailable response.
Other forms can finish reloading. Enclosure settings remain unavailable until a valid JSON baseline
loads. An unreadable file, a dangling link or a pending regeneration cannot establish that state.

For sensor logs, linking a new file into its final name is publication. A later directory-sync or
cleanup failure still records the write. Recovery can recognize an interrupted link before its
checkpoint only for an originally absent target with the exact expected bytes in the same plan.
It rechecks those bytes under the apply locks, syncs the directory and removes only a recorded
temporary sibling still linked to the same file. An append or replacement with different bytes
stops recovery.
New unlocked logs require hard-link support. If storage cannot publish the file safely, check the
staged job and preserve local records before using a fresh installation on compatible storage.

API clients restoring newly exported v2 ZIPs must use this upload/preview/apply job flow. Legacy
direct dry-run/apply endpoints return `409 SELECTIVE_RESTORE_JOB_REQUIRED` for selective archives;
exports never downgrade to v1 for those clients. Existing v1 archives remain readable/recoverable.

If files were restored but the terminal record could not be persisted, the interface says that
completion is still pending and care entries remain paused. **Finish restore** confirms the same
staged archive SHA-256 and original mode; it retries completion without another upload or new preview.
Repeated persistence warnings retain that action, source preview and recovery pointer. Only a
clean completion response clears them and refreshes care data. Mode and file changes stay disabled;
Cancel is unavailable once files are applied and only terminal-record completion remains; it cannot
roll back restored files. Refresh/reload checks the same job. Ordinary interrupted jobs offer
**Resume restore** after review, in their original mode. For an interrupted selective restore with
dormant sensor authority, verified status distinguishes an additive conflict (`cancel_additive_conflict`),
recovery that allows review and resume (`review_to_resume`), and recovery that needs verification
(`verify_evidence`). An exact additive conflict at apply or a verified status directs the Owner to
**Cancel staged restore** before starting another restore. If recovery cannot be verified, use
**Refresh restore status** to check the same job; Review and Resume stay unavailable. The existing
Cancel action, when available, still asks for confirmation and is subject to server checks. It does
not promise to release a lock while recovery is unsettled. Raw error text is never used as guidance.
Browser recovery stores only job ID, SHA-256, original mode and a pending-completion marker, never
the recovery guidance, preview content, filenames or host paths.

Selective restore binds the archived registry's identities, defaults and capability summary to
the manifest. Complete selected entry fields are retained; display defaults are not injected
into stored source entries. Overwrite keeps existing fields absent from the incoming entry and
preserves unrelated enclosure entries through the existing durable registry publication path.
Existing target entries retain their current values as the app represents them; their numeric
precision and formatting follow normal registry publication. The fail-closed numeric guard
applies to archived values.
Registry JSON formatting can change on publication. A numeric literal that cannot round-trip
through Gaia's numeric representation without changing its value is rejected before restore
with `REGISTRY_NUMBER_NOT_REPRESENTABLE`, rather than silently rounded. The original archive
bytes are not changed. V1 parsing and compatibility behavior remain unchanged.

Bindings have one owner, abort-scoped listeners and explicit capability ports. Metadata results
are fenced by generation, demo/role availability and registry identity. Restore results are fenced
by generation and evidence reset epoch. Demo/restore resets invalidate pending UI completion;
the existing data-protection unload guard covers export, upload, preview and apply. No selection
change publishes data or bypasses Settings drafts.

## Source and evidence

Feature controllers and renderers live under `public/app/features/backup-restore/`. Source markup
is `public/html/14-tab-settings-data-protection-support-manage.html`; shared support styling is
`public/css/24-settings-support.css`. Official frontend builders generate `index.html` and
`index.css`. `/style-guide` contains synthetic normal, unavailable, empty and limit examples.
Focused Vitest and isolated real-API Playwright tests cover the scope, download/ZIP contents,
staged restore and keyboard/mobile flow; focused visual snapshots cover only the new examples.

The complete Data Protection section also has desktop/mobile/tablet visual captures, including
restore-preview evidence below the four selection/state examples. With the settled browser/font
procedure, BW-03 grows `/style-guide` from 21,329/32,246/24,037px to
22,360/33,756/25,383px at 1280/390/700px widths. Capture bounds are
24,600/37,200/28,000px (about 10% measured headroom); excess growth still fails, and no required
example or help copy is cropped or compressed. Unchanged weight-target snapshots keep their
reviewed baselines: their capture alone preserves the reference's fractional document origin,
preventing preceding examples from changing text rasterization without changing their layout.
