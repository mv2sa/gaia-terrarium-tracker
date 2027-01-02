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
Until verification succeeds, show one options status and keep empty fieldsets, limits and
selection summary hidden. On Retry, keep focus with the status until the choices return, unless
the keeper moves away. An empty registry keeps verified categories visible and explains why
there are no zones. Both export actions stay disabled until the selection is valid.
All registered IDs, including Room Reference, initially appear selected. Core is locked on.

Under **In this backup**, each zone and record category uses a native checkbox with `role="switch"`.
Tap the label or press Space on the focused switch to change this selection only. The focus ring
surrounds the label. On/Off follows the checked state, including resets. Required and unavailable
choices stay visible, labelled and disabled. Encryption and restore material use labelled radio
cards. Explicit acknowledgements remain separate, initially unchecked checkboxes.

The two columns stack on narrow screens. Both [backup actions](buttons.md#backup-action-states)
reference the heading’s **Experimental** badge throughout preparation, refusal, retry and reset.
Empty selection, metadata failure and active operations disable both. **Create & download**
starts a browser download. **Prepare to copy** attaches the verified archive to the current
selection. Export progress announces that result once. The destination summary remains readable.
Preparation starts neither a download nor a copy. Review the risk below the destination selector
and acknowledge it before choosing **Copy this archive**. Changing the destination clears consent.
The style guide’s **Example state** menu shows one of five action states without running a backup.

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

### Review and replacement

The restore confirmation opens with focus on the review text. Use the arrow keys or Home and
End to read through the archive confirmation, then Tab to reach Cancel and the restore action.
On short screens or with enlarged text the card can also scroll. Each focused control must
remain fully visible. Escape dismisses the review without sending the restore request.

Leaving Data & Support or collapsing Backup & Restore dismisses an open staged restore
confirmation. Return to the archive and confirm again to proceed. If navigation is refused,
the current decision stays with its review. Leaving cannot undo a request already sent;
check the same job before relying on its outcome.

The browser checks the current Owner, workspace and archive before acting on a review.
If another tab replaces the saved job ID or SHA-256, dismiss the old restore and discard
prompts. Clear the old preview and key material, preserve the newer job and leave unrelated
edits intact. A late response from the old job cannot replace the newer pointer. When a
review control loses focus because it was removed or disabled, direct focus to the recovery
guidance. Leave unrelated keyboard focus alone.

In Settings and first-run setup, a second tab can dispatch Apply or record **Finish restore**
for the same archive while the first tab is reviewing it. A new or changed dispatch mode
retires outstanding status, preview and Cancel decisions. Keep the saved mode and
completion requirement. Retire the old decision, including any pending material
confirmation, and check status again. A reply to an earlier request cannot clear
that requirement. If the saved reference disappears during review, check the
remembered job before making a new decision. Storage alone cannot authorize a write.
Losing access to a saved reference also retires the decision. Do not write over an
unreadable reference. A peer dispatch requires a fresh status check; only the server
can require additional recovery evidence. A matching ordinary interruption allows a
new review before Resume. If storage fails, keep the current tab’s recovery reference
through a rebind of the same setup panel for the same Owner. Store only the job ID,
digest, mode and pending Finish marker. Keep cancellation checks and a verified
Resume mode in memory across a rebind. A late Cancel cannot retire an applied
ordinary job or release its lock while Finish remains pending.

The browser can save a mode before the Owner confirms the decryption material.
After a decline, a different tab may apply the same archive in another mode.
Check the job ID and digest, then use the verified mode for the result or
interruption. Require fresh review and consent for Resume. A selection alone
cannot fill in a missing mode for Resume or Finish. Keep any pending completion
or persistence warning until the original mode is verified and Finish succeeds.
Once established, the original mode must match through refresh and rebind.

A tab can miss both Apply and Cancel. Retire the review and pause affected Settings
editors before sending Cancel. If the reply is lost or the server refuses Cancel,
refresh the same job before acting. A peer may already have applied it. Never
repeat the request automatically. After an acknowledgement, require a matching
settled cancellation. Setup can accept that cancellation in a different mode
when the keeper selected a mode and declined material confirmation. Preserve
the original mode for Resume and Finish. Zero checkpoints alone cannot exclude writes. The server can
identify an unused upload it has tracked continuously since creation. Otherwise
Settings must reload the workspace. Setup can return to the picker with a reminder
that earlier files may remain applied.

If the Cancel reply is lost or unreadable, or the status check cannot confirm
cancellation, show **Cancellation could not be confirmed.** Keep the next step
beside the action: **Refresh status** in Setup and **Refresh restore status**
in Settings. A failed check does not establish that the restore failed. Keep
specific refusals, including an already applied restore, separate from missing
evidence. Never display raw server errors.

If Settings cannot find the staged job during Preview, Apply or Finish, the
response cannot establish the outcome. Keep any Finish obligation and warnings.
Do not reapply. Use **Refresh restore status** when available to check the same
job, whether Backup is on or off.

Keep checking a shared ID and digest across expiry, loss of storage and rebinding.
Another tab can preview an upload and apply it without changing the saved mode
or successfully saving its dispatch. Setup cannot verify a configured workspace:
keep an uncertain missing job available for status checks. A genuinely unshared,
unused preview can expire normally.

### Editing during recovery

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
Keep those forms paused while Settings reconnects to the restore and checks its status.
Pause editing before checking a separate key-accounting warning. The notice outside the
forms directs the keeper to **Data & Support → Refresh restore status** when the job is available.
When optional storage loses the pointer, the current page can still check the same job by its
remembered ID and archive digest. **Check for same restore** rechecks access only. Never replace
a different saved job. Without an intact reference, check the original authorized tab.
A missing job after a possible write leaves the outcome **unknown**:
the same 404 can follow either an unused preview or a completed write.

If another archive replaces the review, **Check and reload workspace** verifies the
previous workspace while leaving the new reference intact. Require the same reference
throughout and matching idle evidence around hydration. The previous job must be
absent or a matching settled ordinary cancellation on both reads, even if its
last known state was interrupted. Compare an established mode exactly. For a
selection alone, both read-only comparisons use `unknown`: cancelling an unused
archive leaves its server mode `null`. Neither value is a choice for Apply.
A pending Finish on either
archive requires positive completion. In that case, replace the check with guidance
to check the affected restore in its tab. Also withdraw the check if the saved
reference becomes unreadable, disappears or points back to the original archive.
Recheck on activation, including before the storage event arrives. When the action
goes away, return its focus to the status unless the keeper has moved on.
Reload the page to check the new archive. Restore, Markdown-only
display and baseline or care profile writes each release only their own editor hold.

While Settings awaits cancellation of an ordinary restore known to have been interrupted
before the server recorded its mode, neither the replacement check nor proof that the job
is missing can release the editing hold. A pending Finish on either archive takes priority.
Otherwise, check the interrupted restore’s status in its original tab before cancelling it.

**Refresh restore status** can restore editing after a lost Apply reply if no Finish is owed.
The signed-in Owner must still have verified access to the same real workspace. This check also
works with Backup off. Keep the original job ID, digest and mode through recovery. A fresh status
read must confirm absence and an idle restore system both before and after reloading the registry,
same enclosure configuration, revision-checked baseline and dependent views. Wait for the
applicable Settings reads or the active Overview, Timeline or Trends view to succeed.
Wait for the sensor assignment editor’s advertised logical series read even after its
ordinary display timeout, including on read-only installations. Skip that request when
the map reports the series unavailable. Keep a pending move and its receipt while
checking advertised details for that map generation. A legacy map returning 503
`PI_OFFLINE` without fleet headers permits an empty editor only when the current
registry explicitly disables sensors for the selected enclosure and no move is
pending. A placeholder cannot establish that. Explicit sensor, camera, target or configuration read failures
on any loaded Overview card keep editing paused. Empty or unconfigured sources are valid.
A loader that displays a read error still leaves editing paused. Require fresh consent
for dirty Settings and check the approved drafts again before replacing them. A changed account,
scope, generation, job or draft, a failed read or an interrupted check keeps the pause. Retry
the reads. Never retry a write automatically. After verification release only this restore's
controls and explain that the original outcome is still unknown. Check records before editing.

In **Backup & Restore**, show the check and its result above the camera review. A saved
reference alone cannot establish that the archive or any action is available. For a missing
job, state whether editing is paused and offer **Refresh restore status** only while usable.
Omit the general Settings reminder only while the detailed pause is readable in full.
Keep the reminder if the result is clipped or obscured, when the disclosure is collapsed,
on other Settings pages and during detached recovery. Keep the layout stable while scrolling.
While checking a missing job again, reserve the warning's height. If the same retry remains
available, return focus lost to disabling Refresh without scrolling on focus or overriding
later input. After an Enter retry or recovery expansion, the page may scroll once after
layout settles to reveal a displaced control that fits. This requires the same focused
keyboard target in the foreground, continued Owner access to the same workspace and
restore job, and no intervening intent to move away.
With Backup off, retain the selection card only for export progress or destination work.
Keep the key warning separate. In first-run setup, give the missing-job instruction once.
With Backup off, omit download and new preview instructions. Keep the released result visible
for this visit without counting it as work or opening access. Clear it on exit, replacement or
change of account or enclosure. Repainting the same result must not repeat the announcement,
move focus or scroll the page.

The existing Owner status GET accepts an optional `X-Restore-Reload` challenge. A qualifying
404 echoes the fresh challenge and a comparison value in that header with `private, no-store`.
The value binds the server process, restore writer generation and mutation epoch, session, Owner,
enclosure, registry snapshot, job, archive and mode. Both values must match apart from the new
challenge. An active or interrupted restore, lock, outstanding cleanup, pending publication or
repair, missing verifier, malformed evidence or an older server cannot supply proof. A restart
or even a restore that starts and finishes during the reload invalidates the pair. The header
confers no authority and is never saved. When a lost reference leaves the mode unknown,
only this read-only comparison can bind `unknown` in place of the mode. It cannot
authorize Apply, Resume or Finish. First-run setup keeps the reference through an uncertain
miss; setup alone cannot verify a configured workspace.

The server can lock an ordinary restore before recording a mode. For a verified interruption
with an explicit null mode, zero files and no conflicting evidence, offer Cancel and Refresh
only. Keep editing paused if the server refuses cancellation. A saved choice cannot supply
a missing mode or establish that no files changed.
In Settings, cancellation leaves earlier writes in place. With Backup off, cancelling a
restore does not enable another upload. Offer review of the same staged archive only
when that action is available.

Apply status covers archive validation before the first checkpoint. A failed preflight can
release the hold only with explicit proof of no writes and zero recorded files, consistent
with prior status. Earlier interruption, writes, recovery or cleanup concerns and outstanding
Finish still block release. Keep the server's mode through a fresh preview and confirmation.
Another tab can finish that preview before the observer sees the failure. A matching
ordinary preview with zero files and no contrary evidence allows cancellation or a
fresh review in the bound mode. Keep editing paused. The observer must obtain its
own preview and consent before applying.

Keeper continuity status and preview expose `continuity_abort_allowed`. The server
checks the reviewed archive, live and saved records, operation ownership and lock
before allowing cancellation. A preview or pre-boundary failure can qualify, including
an untyped failure or a failed checkpoint write. Require explicit null mode, zero
files and no checkpoint, publication, result or recovery obligation. On older servers
accept only an unambiguous continuity preview or scoped conflict or capacity failure.
Cancellation eligibility never establishes ordinary no-write proof.

Abort claims the job and checks again before cleanup. Competing requests must refresh.
A delayed review cannot undo publication or demote an interruption. Even an older
interruption without a checkpoint needs recovery. Keep its lock and review the same
archive to resume in additive mode. After any checkpoint, Abort is forbidden.
First-run setup can cancel an eligible job but cannot apply continuity or open access.
Existing Owner recovery stays available with Backup off.

The server checks the saved predecessor and lock before recording a failure.
If a rename succeeded before directory synchronization failed, keep the installed
preview, checkpoint or publication. If neither first-preview write reached disk,
the matching upload remains available for review or discard. A failed authority
or reservation read before the first checkpoint can release a newly acquired
lock only when the predecessor still matches. An inherited lock stays in force.
If the saved job cannot be read, an older upload view cannot cancel it or replace
its record with a failure. Refresh status when the record is available again.

An explicit null mode on a verified interruption remains unbound through material
selection, a tentative choice in another tab and a failed Resume. After a lost
or refused Cancel, a matching early
interruption can return to review. Editing stays paused until recovery completes.
Review the same archive and confirm Resume again. A duplicate-only import publishes
in additive mode without rewriting history. Older null-mode publications require
a matching successful receipt accounting for every event as already present.

If publication succeeded but lock release stopped, **Refresh status** in Settings
shows **Finish restore**. Finish checks the saved publication and the original
lock, including a lock already renamed for release. It records no new events.
An ambiguous or replaced lock keeps editing paused until ownership can be verified.

Settings verifies cancellation with a matching terminal status before reloading.
Keep that receipt, including the explicit null mode, only in page memory through
a declined or unsuccessful reload. The same Owner in the same workspace can retry
after controls reconnect. Check the archive reference again, ask again before
discarding drafts and release only this restore's hold after successful hydration.
Never repeat Apply or Abort to retry the reload. Without a valid receipt, require
fresh matching server evidence. A missing job alone cannot confirm cancellation.

An applied result with pending completion or a persistence warning requires Finish even if
the mode cannot be verified yet. A later matching read can enable Finish. Only a confirmed
completion request with a verified receipt can settle it.

Cancelling a partial restore
requires a workspace reload because cancellation leaves earlier files in place. When only a legacy text
baseline exists, the server signals `X-Baseline-State: markdown-only` on the unavailable response.
Other forms can finish reloading. Enclosure settings remain unavailable until a valid JSON baseline
loads. An unreadable file, a dangling link or a pending regeneration cannot establish that state.

If the terminal result was already verified and only the workspace reload remains, retry the
reads even if the staged archive has since expired. Release only the controls paused by this
restore. At startup, protect editors immediately. Announce the current result in the exposed
preview or through a [toast](ui-feedback-refinements.md#transient-results) when the preview
is hidden. Do not repeat a result already announced while the loading screen was fading.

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

### Pending completion and interrupted jobs

If files were restored but the terminal record could not be persisted, the interface says that
completion is still pending and care entries remain paused. **Finish restore** confirms the same
staged archive SHA-256 and original mode; it retries completion without another upload or new preview.
Repeated persistence warnings retain the action, the current preview when available and the
recovery pointer. A later applied status with an absent or false pending flag does not establish
that Finish succeeded. Keep key accounting warnings separate. Require explicit Owner confirmation
and a clean response to the `completion_only: true` request for the same job before reloading the workspace.
Finish does not decrypt or apply the files again. A surviving finalized job can return the same
clean receipt after a lost Finish reply or completion in another tab. Keep the obligation in
Settings and first-run setup across a restart, warning or missing job. If the server reports an
interruption, follow its verified review and recovery instructions. Cancellation cannot establish
completion. If the original evidence is permanently lost, the restore remains unresolved and
affected editing stays paused. Neither expiry nor a verified workspace reload can replace that
evidence. There is no override. Mode and file changes stay disabled;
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
restore-preview evidence below the four selection/state examples. For current capture bounds see
[`tests/visual/style-guide.spec.js`](../../tests/visual/style-guide.spec.js).

At BW-03, the settled browser/font procedure measured `/style-guide` growth from 21,329/32,246/24,037px to
22,360/33,756/25,383px at 1280/390/700px widths. The bounds then were
24,600/37,200/28,000px (about 10% measured headroom). Excess growth still fails, and no required
example or help copy is cropped or compressed. Unchanged weight-target snapshots keep their
reviewed baselines: their capture alone preserves the reference's fractional document origin,
preventing preceding examples from changing text rasterization without changing their layout.
