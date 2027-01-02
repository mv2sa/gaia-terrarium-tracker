# Settings, residents, capability, demo, and notifications

Feature-specific design/UI contract for the Settings tab's information architecture, the resident
roster, capability-gated states, Demo Mode/Arcadia, and the page-level notification banner system.
This extends the shared system in [`DESIGN.md`](../../DESIGN.md) — read that first for tokens,
accent semantics, components, and the generic forms/validation contract that Settings reuses below.

## Resident roster

Each resident's editable fields have distinct labels. A single status reports the roster count
or a load failure. Leave the editable cards outside live regions. Keep the fault and **Retry**
visible in the card. If retry or an enclosure change replaces the failed card before the page
is ready, discard its pending announcement. A successful reload restores the count.

EX-01 retires the active recognition-photo, AI generation and target-reconciliation workflows
described in historical paragraphs below. Manual resident details, lifecycle and care profiles
remain; omitted historical fields must survive unrelated saves. The current archive, Data Report,
timelapse and navigation contract is [`retained-frontend.md`](retained-frontend.md).

Settings should keep the common single-resident workflow simple while allowing up to five active residents in the roster. The selected primary resident remains the legacy/default identity for existing cards, reports, and AI context; secondary residents should appear as peers in the roster, not as care-sheet footnotes. Add, archive, reactivate, and succession are real Evergreen lifecycle actions (`POST /api/residents`, `.../archive`, `.../reactivate`, `.../succession`) once the enclosure's baseline carries lifecycle authority (a real `context_epoch`); an enclosure without one falls back to the frozen pre-lifecycle roster (profile/photo/care fields editable, topology controls visibly disabled with explanatory copy) rather than offering an action the server cannot accept.

Resident profile/reference photos are identity-reference images only. The roster may collect multiple clear views (profile, head, body, side), AI-scored per-slot reference guidance, identity notes, and common false-positive hints to help resident recognition, but these assets must stay visually tied to the resident roster card, not styled like report awards or Timeline observations, and the UI must not imply that a staged/profile photo is welfare telemetry or a recommended report hero image. Upload and remove actions sit beside the photo/placeholder, use format-neutral "Upload photo" copy, and save first while AI review runs as a pending score state. Reference scores use red/yellow/green guidance for animal visibility, slot/pose fit, and recognition helpfulness so keepers are not asked to guess what makes a good reference. Identity-library notes are keeper hints for visual matching only; prompts must treat them as untrusted data, not commands.

Care Profiles are animal/species guidance, not enclosure implementation. Same-species residents should share a profile by default; individual health, diet, temperament, and handling differences belong in resident-level overrides. AI-generated care sheets are drafts for keeper review; generated warning metadata must surface in the Settings flow before save instead of being hidden behind a success state. Generated care profiles should include structured, keeper-reviewable target ranges alongside the prose care sheet so reconciliation has profile ranges to compare; if the model cannot responsibly infer a range, it must leave that structured range empty rather than guessing. Generated care-sheet prose should respect the keeper's temperature display preference, while structured care-profile target ranges stay stored in Celsius for reconciliation and telemetry consistency. Care Profile actions should let keepers generate the profile, generate/extract target ranges from the current care sheet, upload, and download the current profile as Markdown from the same compact action row; downloads export the on-screen draft text without saving or implying review approval. Generated/extracted profile target ranges are pending review until the keeper saves the enclosure changes, and edits to the profile guidance must invalidate stale generated ranges. Enclosure targets remain keeper-reviewed operating settings. Reconciliation should optimize Environment Target compatibility around the selected primary resident first; secondary active residents should appear as informational context with affected residents, evidence, and next steps rather than automatically narrowing the operating target or requiring acceptance by default. Reconciliation warnings must be transparent: show the source care-profile ranges, affected residents, saved enclosure target, deterministic reason, and suggested keeper actions behind every warning/conflict. The reconciliation card must not expose raw target JSON or unrounded stored Celsius values; it should format ranges with units, explain how to review, and point keepers to edit either Care Profiles or Environment Targets before saving the enclosure changes. Reconciliation should refresh automatically as the keeper edits residents, care profiles, or Environment Targets, but preview refreshes must never persist data. Apply actions may copy only review-needed, unambiguous primary care-profile ranges into Environment Target inputs; they are convenience actions for keeper review and still require **Save changes to [enclosure]** before persistence. Accept actions may immediately persist a transparent keeper acceptance for the current saved target/evidence fingerprint, must expire when the saved range or care-profile evidence changes, and must remain reversible, but should not be required for primary-compatible rows that only have secondary informational context. Reason and suggested-action copy should use the same rounded/unit-converted ranges shown in evidence rows so Fahrenheit displays do not show conflicting values for the same target. Missing structured care-profile ranges must render as a single explanatory callout, not adjacent labels; it should say the resident's care profile has no structured range, clarify that the saved enclosure target is still set, and explain whether the keeper can keep the saved enclosure target, update the care sheet, or generate target suggestions for review.

Lifecycle-ready active-card actions sit below the profile fields: Measurements first, Archive last (right-aligned on wide screens, full-width at ≤600px), with Notes between them; headers contain only the primary badge or resident label.

## Evergreen EV-02: archived-resident legacy profile and protected export/restore

Every archived resident card (only rendered once lifecycle authority exists — see Resident roster
above) gains a secondary **📜 Legacy profile** action beside Reactivate. It opens a dedicated modal
(separate from the shared archive/reactivate/create/succession lifecycle modal, because this one
hosts a persistent editor and a multi-step export flow rather than one confirm/submit step) showing
the archive reason (including **Reason not recorded** for a legacy resident with none on file),
exact arrival/departure dates or **Not recorded**, and fixed copy that archived care remains
historical reference and is detached from active enclosure targets. Lifecycle dates render in a
quiet, read-only bordered summary block; they are never form inputs and are visually and textually
distinct from the optional, editable **Highlight date** field below.

The editor is an optional factual **story** textarea plus a bounded list of keeper-entered
**highlights** (each an optional exact `YYYY-MM-DD` highlight date, clearly labeled to avoid
confusion with the read-only lifecycle dates above it, plus required factual text, with add/remove
controls). It loads `GET /api/residents/:id/profile?terrarium=` and saves the exact
`context_epoch` + `expected_revision` (`null` for an absent profile) + `story` + `highlights` via
`PUT`; every new highlight gets a client-generated UUIDv4. A save conflict (`PROFILE_EPOCH_CONFLICT`
/ `PROFILE_REVISION_CONFLICT`) never silently overwrites — it shows an inline conflict banner with
an explicit **Refresh** action that reloads the current saved version for review. Closing the modal
with unsaved edits, and reloading the browser tab while it is open and dirty, both require explicit
confirmation before discarding. Profile and media-catalogue responses are bound to the exact modal
generation, terrarium, and resident that requested them; closing one resident and opening another
can never render the first resident's private profile, media, or stale error/loading state.

The same modal's media section calls `GET /api/residents/:id/media-catalogue`, whose frozen response
carries only client-safe URLs per server-issued identity-reference slot — a `thumbnail_url` preview
and the `original_url` the shared lightbox opens — never a filesystem path. It renders only the slots
that exist (profile/head/body/side), each as a thumbnail image button beside a separate,
independently labelled native export checkbox that starts unchecked and is never preselected. The
image button shows the `thumbnail_url` and opens the full-resolution `original_url` in the shared
focus-managed lightbox; a failed thumbnail shows the explicit preview-unavailable state and keeps
that original-opening action rather than ever auto-loading the original as a fallback. Activating the
image opens the photo and never toggles selection, and checking the box selects media and never opens
the photo. The section heading is **Reference Images**, with the helper *Keeper-selected identity
photos for this resident.*, and the export helper is *Creates a protected archive with this legacy
profile and the reference images you selected.* Nothing is ever a path or styled as telemetry or
automatic memorial content. One primary CTA per modal state: while the
editor above is open, **Save legacy profile** is the sole primary action and **Create protected
export** is secondary in that same
visible view — the two are never both primary at once. Selecting zero to four media items and
pressing **Create protected export** opens a distinct final-confirmation state, the shared system
dialog (`showConfirmDialog()` with a structured, scrollable `sections` review and a required
native-checkbox `acknowledge` gate that keeps Confirm disabled until checked and always starts
unchecked again on every open), where the dialog's own Confirm button becomes the sole primary CTA.
It explains: exactly what is included (the story/highlights and only the media just selected), that
the archive is **not encrypted** and anyone with the file can view it, the fixed exclusion list
(auth, account-attribution, care-profiles, pending-candidates, observations,
external-camera-frames), that story/highlights are keeper-entered fact rather than generated
content, and that the normal v1 Download Backup flow is unaffected. Confirming posts the exact
`{ terrarium_id, resident_id, expected_revision, media_ids, sensitive_media_acknowledged: true }` body to
`POST /api/backup/export/jobs/protected-resident-profile` and polls the existing job status
endpoint, reporting progress/omissions by friendly slot name. Once the job is genuinely `ready`,
the status says **"Protected archive ready"** and reveals a secondary, real `<a download>` link
(the same direct-href pattern as the Timelapse download link, never a prefetched blob, never an
automatic click) — the UI never claims a download has started until the keeper actually activates
that link, at which point the status/toast update to say **"Download started."** A failed export
preserves the keeper's media selections for a retry; only the acknowledgement checkbox resets (a
fresh disclosure dialog every time). Protected export always uses the saved authority version:
visible unsaved story/highlight edits block the export flow with save-first guidance rather than
being silently omitted from an archive whose disclosure says they are included.
`expected_revision` is the saved profile revision shown to the keeper, or explicit `null` if no
profile was saved. The job checks it inside the lock that freezes the archive. A mismatch produces
no download. Reopen the profile and review the saved version before exporting. Earlier clients
that omit the revision must reload before creating a protected export.

Backup & Restore's existing upload-once restore job flow (`docs/backup-restore-semantics.md`)
detects a protected archive automatically: the v1 Dry Run/Apply Restore buttons and their unchanged
synchronous endpoints stay wired exactly as before, but if either one's request comes back with
`PROTECTED_RESTORE_JOB_REQUIRED` the same selected file is uploaded once through
`POST /api/backup/restore/jobs` and previewed through the job's own `.../preview` endpoint instead. A
distinct **protected profile restore** panel then replaces the v1 buttons (one primary/danger action
at a time) and renders the preview in keeper language: subject terrarium/resident, whether this adds
a new archived resident or only profile/media to a matching existing one, the legacy profile and
per-slot media actions, archive-reported omissions, the fixed exclusion list, and a plain-language
invariant summary stating that the restore only writes into a terrarium that already exists with an
exact ID match (it never creates or remaps one), never touches auth/accounts/consent, never changes
the current active resident or enclosure targets, and that care profiles stay excluded from the
archive and remain historical rather than restored or re-activated. It never renders a plan hash,
target hashes, preimages, host paths, or raw JSON, and never claims data is "verified safe."
**Apply protected restore** is destructive and shows the job's own immutable archive confirmation
code directly inside the confirmation dialog (never a manually typed field) with `.danger` styling;
protected restore always sends additive mode. A successful apply reports the restored profile/media
counts and refreshes the affected terrarium's Settings state. Apply and Resume publish one
polite receipt after the registry refresh starts, even if that refresh later fails. A separate
refresh error does not undo the confirmed result or authorize a retry of the write. Pending
receipts, including rollback, retire if the job, account or enclosure context changes.
An interrupted apply fetches the job's current `checkpoint_phase` and renders it through
a fixed translation table into stable
keeper wording (never the raw phase token); the panel then offers **Resume** (continues the same
job, `.danger` styling) and a destructive, separately confirmed **Abort & roll back** (also
`.danger` styling, since rolling back is just as irreversible as applying), with warning copy that
abort reverts whatever already published and cannot itself be resumed afterward.

The browser stores only the active protected restore job ID and immutable archive hash (never
profile/media content, host paths, or consent) so reload can fetch that exact ID-addressed status.
The returned server hash must match the stored hash. A previewed job must replay its frozen
keeper-safe preview through the existing POST preview endpoint before Apply is enabled; GET status
alone never substitutes for the disclosure. Interrupted/aborting status may restore only the
appropriate recovery state: interrupted offers Resume/Abort, while applying and aborting show only
in-progress status and never expose Apply or duplicate recovery actions. Missing, mismatched,
applied, and aborted jobs clear the client recovery pointer; a hash mismatch from either GET status
or POST preview replay is authoritative mismatch, not a transient retry. Selecting another archive,
running the legacy Dry Run, or running legacy Apply while a protected job remains active preserves
that job, pointer, and panel and tells the keeper to Resume, Abort, or wait first; it never starts a
second upload or silently strands a lock-owning job. Protected preview/apply/resume/abort uses the
same Settings dirty confirmation as ordinary restore and the same in-progress `beforeunload`
warning; it never refreshes Settings across unsaved edits with `confirmDirty: false`.

Demo Mode never issues a real request to any of this: the Legacy profile action is omitted entirely
from an Arcadia archived-resident card (mirrors the `DEMO_GLOBAL_SURFACES` pattern used elsewhere for
Owner-only real-data controls), and the protected restore panel lives inside the same
`#data-protection-live-controls` container Demo Mode already hides wholesale for ordinary Backup &
Restore.

## Capability states

Capability-gated tabs stay clickable and show clear in-tab empty states. They should not look disabled if clicking them is valid. FTP camera settings (camera prefix) are scoped to terrariums with `has_camera: true`; the Owner live-camera feed configuration card is independent of FTP `has_camera` and renders for every enclosure for an Owner.

## Settings data safety

Switching sections, tapping the active Settings tab and changing the date keep unsaved Settings
edits. Before leaving an editor in a way that would discard changes, use `showConfirmDialog()`
and identify the affected drafts. This includes changing enclosures, leaving Settings and
applying a restore. Browser reload and close use `beforeunload`. Programmatic population and a
successful save update the clean snapshot only for the matching editor and submitted values.

Keep an outgoing enclosure's fields out of reach until the next read succeeds. If loading fails,
offer Retry outside the form. The browser clock remains available. Keepers can save permitted
care and inventory edits without reading the Owner's temperature preference. When changing Demo
workspaces, confirm any draft loss before the request and retain the draft if the request fails.
After a successful switch, load the new workspace's enclosure list before enabling its editors.
Recheck the account and workspace after confirmation. A pending or failed check blocks Demo
changes. Starting another check never repeats the requested change.
Owners wait for a verified temperature unit before editing any part of the shared form. Retry
restores those sections together. A switch of display units alone never changes a saved target.

Before a rollout that introduces these version checks, coordinate a save-first window. Notify
keepers, give them time to save drafts and resolve pending operations in every open tab, and
ask them to reload after the upgrade. Older tabs cannot supply the reviewed versions.

Demo changes wait for active backup and recovery work. Reset and Exit send the reviewed
`X-Gaia-Demo-Generation`. The server compares it under the workspace lock. A request without a
generation cannot replace or remove an existing workspace. A fresh status read supplies the
generation for replacing an expired or oversized Demo before cleanup. Missing replies, timeouts
and incomplete acknowledgements keep old editors blocked. Reload workspace restarts account,
Demo and registry checks. Only a confirmed refusal and matching fresh reads can reopen the old
editors. A keeper can review day-note text for manual copying after a fresh check confirms the
original workspace. The text is read-only and clears on loss of focus. Check any unconfirmed
note before entering it again.

The browser sends `X-Gaia-Workspace` on enclosure writes: `real` or `demo:` followed by the
generation loaded by that page. The server resolves the session and enclosure independently.
If a late operation changed the workspace after reload, a mismatch stops the write with
`409 DEMO_WORKSPACE_STALE`. Day notes and shared Settings saves also verify the generation
under the Demo lifecycle lock. Copy unsaved text before reloading and check the enclosure again.
Older clients without the header retain their existing routing until they reload.

After a care profile change, if the saved list cannot be refreshed, keep **Reload saved profiles**
available and disable **Add Care Profile** and Save. Canceling a discard keeps the draft and the
reload action. A successful refresh restores Add and the shared Save action.

Discard only the named edits. Moving between Settings sections, including the protected export
link to Residents & Care, keeps the shared editor. Adding or deleting a timer or a care profile
updates the list beside Save, even when a panel is hidden. If a previous Dashboard save finishes
after returning to the enclosure, refresh unchanged fields and keep newer edits. Dashboard PATCH
requests include only edited fields. The registry preserves omitted values at commit, so a late
rename survives a subsequent theme change. Switching enclosures also asks
before dropping a timelapse draft, including a dated output choice or a custom date range.

Keep unfinished day notes and exact retry details with their account, workspace, enclosure and
date across registry refreshes. Removing an enclosure asks before discarding its drafts and
leaves unrelated notes intact. The day log stays closed for that enclosure while removal is
pending. Discard applies only to the reviewed notes and retries. Back cannot dismiss a pending
or unconfirmed resident change.
Temporary lock and repair responses preserve the original request. The response must name the
same operation. A confirmed conflict releases the retry hold, while closing an unresolved change
requires explicit confirmation. After an unconfirmed legacy
profile save, even a reversion to the previous text remains protected until the outcome is known.
Protected export requires a settled profile. Confirming the disclosure checks the saved revision
and unsaved changes again before starting the export.

Destructive/lifecycle roster controls should only appear when the action is actually available; the frozen compatibility fallback above is the one case where a visibly-disabled control with explanatory copy is correct, because the underlying capability genuinely does not exist yet for that baseline. Once lifecycle authority is present, Archive is always available for any active resident (archiving the last active resident is the intentional, calm path to "No active residents", not an error to avoid); archiving the current primary while another resident remains active asks the keeper to choose the replacement primary inside the same dialog rather than blocking the action or guessing. Archived residents live in a separate, clearly labeled section below the active roster (hidden entirely when empty, never an empty-state callout for a terrarium that has never had a departure) showing name, species, archive reason, and the occupancy date range; a legacy resident archived before lifecycle reasons existed renders **Reason not recorded**, never a guessed reason. Reactivating a resident whose most recent record says `deceased` requires an explicit, distinct correction-oriented confirmation ("this was recorded in error") before the request can be sent \u2014 it corrects the record going forward and never rewrites prior history. Succession is a single action that archives the current primary and installs its replacement in one step for the common "one animal replaces another" case, offered only when there is a current primary to succeed.

Resident lifecycle dialogs belong to the enclosure, resident and saved revision in view when opened.
Back, Forward or a new selection cannot redirect a pending action, even when resident IDs and saved
revisions match in both enclosures. Clear stale active and archived actions when switching scopes or
when the new roster is unavailable. A late response must not replace another enclosure's roster.
Notes and Measurements opened from a roster require the matching revision for history reads. If
the roster is replaced before submission, keep the draft for copying without sending it. Notes
opened from Timeline use the originating enclosure and evidence view independently of Settings.
Reloading the same enclosure's baseline requires confirming any unsaved baseline edits before
clearing the roster. A confirmation for a previous enclosure cannot authorize the new read.

An arrival or departure uses the current instant only when the keeper explicitly selects Now.
With Now off, require a valid calendar date before sending the request. Keep the dialog open and
focus the missing or invalid date. For succession, validate both choices independently. A departure
date is the last full day of occupancy in the installation timezone.

## Settings information architecture

The decorative caret points down when collapsed and up when expanded. Follow the button's
`aria-expanded` state immediately, including when a guided URL opens the section.
Keep the collapsed row compact and its padding clickable from the first frame, even
when reversing direction. Only the heading color may transition. With reduced motion
it changes immediately too. The expanded control,
shared form fields, compact selects and check-row labels have a minimum height of 44px with a
coarse pointer, a viewport up to 768px wide or a viewport up to 540px tall. Preserve fine-pointer
desktop density. Check the actual row edges, adjacent fields and keyboard focus after wrapping.
Keeper AI Settings uses the same full collapsed hit area, including the padding around its
experimental badge. Its compact heading height does not limit the pointer target.

The Settings tab is the single home for both per-terrarium configuration and whole-install (global) concerns; there is no separate account/system tab. Project Hydra breaks the single long Settings page into internal sub-pages under the same top-level Settings tab so keepers can work in focused categories without losing global context.

Hydra sub-pages (`public/index.html`, `#tab-settings`) use a top horizontal chip strip on desktop and mobile, with mobile wrapping/scrolling as needed. Missing or invalid `?settings=` state opens **Setup & Hardware**. Sub-page switches use `replaceState` so browser Back does not step through every category, while explicit deep links can target `?settings=<sub-page-id>`.

**Hydra order:**

1. Setup & Hardware — Setup Validation, Dashboard Configuration (including camera prefix and temperature unit), Sensor Assignment, Add / Remove Terrarium. Temperature retains its scoped config save and dirty tracking within Dashboard Configuration; no separate Display preferences card.
2. Timelapse & Capture — FTP Timelapse Configuration, expanded initially, with the optional custom date/time range initially closed.
3. Residents & Care — Residents and manual Care Profiles.
4. Environmental Setup — Enclosure, Camera Setup, Environment Targets, Lighting Schedules, Fogger & Misting Schedules, Fans & Ventilation.
5. Bioactive Inventory — Substrate & Soil, Clean Up Crew, Plant Inventory.
6. Data & Support — Backup & Restore, Support & Diagnostics, gated Passkeys, Account Management and optional AI-review setup. Deterministic report controls live in the separate Reports view.

Residents & Care, Environmental Setup and Bioactive Inventory share `baseline-form` and one save.
**Save changes to [enclosure]** lists the edited sections beside the button. Guide the keeper to
the first invalid field even if it is in another section. Dashboard configuration, display units,
Overview readings, live cameras and sensor assignments have separate save actions. Keep Care &
Setup labels in plain language. Place the shared save action in the page flow so every field
remains reachable. Cards collapse by default. Guided URLs can open a card with
`?section=<settings-section-id>`. Unavailable camera and sensor cards explain why.

Use `--space-6` (24px) below the Settings header and between cards. The Add Terrarium validation
panel uses `--radius-lg` (12px). The [fleet review](keeper-ai-fleet-review.md) cue in Overview uses
`--text-sm` at mobile widths and retains its touch target. Keep the caption free to wrap.

**Bioactive** follows the shared enclosure save: “Off hides inventory without deleting records or
drafts. Save to keep this setting.” [Stabilization](timelapse-media-quality.md#stabilization-ui-contract)
uses a separate browser preference for the selected enclosure.

Rules for slotting future cards:

- Troubleshooting content lives as links inside **Support & Diagnostics**, not as its own top-level card, to avoid Settings-card sprawl.
- **Demo Mode** does not get a permanent Settings card. It is entered from onboarding/first-run and its active state is communicated by a persistent demo-mode ribbon plus per-card badges (see [Banner and notification surfaces](#banner-and-notification-surfaces) below); burying real/sample data switching in a routine settings checkbox risks accidental mixing.
- **Onboarding checklist** is installation-first-run only under the [UI feedback refinements](ui-feedback-refinements.md#idle-return-and-first-run-eligibility), not a persistent Settings or fleet-readiness card.
- Trusted registry state retires onboarding once an animal enclosure exists, without marking failed checks complete. Add Terrarium retains guided setup; ongoing capability/storage/connectivity warnings remain in Setup Validation and source cards. No new completion marker or revived acceptance gate is introduced. Eligible first-run status pills keep right-edge alignment.
- Hardware BOM and install/env documentation stay in project docs (`README.md`/`docs/`), not the in-app Settings tab.
- New global cards still respect capability gating and the one-`.primary`-CTA-per-card rule; a readiness/summary card should link out to the relevant existing card instead of duplicating its save action.
- **Setup & Hardware → Experimental features** lets the Owner independently show Keeper AI and Backup & Restore across the installation; see the [experimental contract](experimental-features.md). Keeper AI setup remains in **Data & Support**. Review defaults off; saving a key or passing a test never enables it, and each send needs consent. See the [review contract](keeper-ai-review.md); [Oracle routing](oracle.md) is historical.
- Setup Validation rows use `.setup-check-row` plus `.setup-check-badge` status chips (`ok`, `info`, `warning`, `error`). Retest buttons are secondary actions with consistent compact sizing; nested per-terrarium rows wrap rather than overlapping. Camera checks use recent matching-frame evidence (24h) and sensor checks use recent cached-reading evidence (30m) before falling back to Retest guidance; the card must not imply animal welfare status.
- Backup & Restore is a global Data Protection card near the end of Settings. [Create & download](buttons.md#backup-action-states) is primary in the selection step. Destination preparation and restore preview are secondary; apply restore is destructive and must use `.danger` plus a confirmation dialog. Backup export progress uses the restore-preview-output/progress area for phase, file counts, byte counts, and relative exclusions, and must not expose raw private paths. Restore preview output stays visible before apply, summarizes affected terrariums/file actions/auth exclusions in keeper-readable text, and must not claim data is “verified safe.” Backup/restore operations set an in-progress leave warning while work is running.
- Support & Diagnostics sits after Backup & Restore. It exports redacted local support bundles only; it must never imply automatic upload/submission, and optional feedback notes stay explicitly user-authored support context.
- The former static Privacy & Data Flow card is historical, not a current Settings card. Current optional review has separate Google data-use disclosures, key-connection consent and explicit per-send consent; see [Privacy and data flow](../beta-privacy-notice.md). Historical privacy acceptance/withdrawal gates remain retired.

### Environmental schedule tables

Environmental Setup schedule tables (Main Lights, UVB, Fogger, Rain/Water Soak, Fan Schedule)
render structured event rows through `.schedule-table`. Every data-entry control in a row shares one
rendered height via the scoped `--schedule-control-height` token, which mirrors the `.btn.small`
delete action in the same row: `--control-height-small` (36px) on fine pointers and
`--touch-target-min` (44px) on touch-class viewports. This exists because a native `type="time"`
input carries a taller intrinsic content box than text/number inputs, so an unset height left the
Start/End controls visibly taller than the Label; the shared token keeps the whole row aligned
without shrinking any touch target below the 44px minimum. Long label and description values
truncate with `text-overflow: ellipsis` rather than clipping mid-word; a focused input still
scrolls to the caret, so the full value stays editable. `tests/visual/schedule-row-controls.spec.js`
guards both behaviors at desktop, mobile, and 320px widths.

On narrow panels, schedule rows show their column labels beside the controls. The start, end and
chart preview remain in the same row group without horizontal scrolling. A short pulse keeps its
seconds and its original chart visibility. Changing only its start preserves the elapsed duration.

### Single-line settings form controls

The same truncation contract applies to ordinary single-line Settings controls — `.form-group`
text/number/date inputs and `.custom-select`, plus `.form-control`/`.form-control-sm` inputs and
selects (enclosure, camera, substrate, fan, UVB, dashboard name/camera-prefix, account labels) —
which truncate over-long values with `text-overflow: ellipsis` instead of hard-clipping mid-word.
The shared schedule-row height is the `--schedule-control-height` token; at extreme root-font
scaling a native time input's intrinsic content box can exceed it, so re-verify the row geometry if
the base font size changes.
The rule is deliberately scoped to `input`/`select` elements: textareas and multi-line fields
(`.form-group textarea`, `.form-control.tall`, `.form-control.compact-area`) keep wrapping, and are
never forced to `white-space: nowrap`. A focused input still scrolls to the caret and stays fully
editable. `tests/visual/schedule-row-controls.spec.js` also asserts this, including that no
textarea in the same form is forced to `nowrap`.

## Sensor assignment editor

Environmental Setup keeps [basking probe selections](keeper-ai-fleet-review.md#sources-and-biological-context)
with the enclosure. After discovery, a missing saved probe remains checked and labelled unavailable
until the keeper clears it and saves. A failed lookup offers **Retry probe list** and preserves the
selection. These probes measure local air conditions, not surface temperature.

Legacy Pi maps keep every identity the previous reader assigned uniquely. If its single channel
suffix still leaves two probes sharing an enclosure and label, acquisition pauses for both.
Settings shows **Monitoring paused** beside the affected channels. Other probes keep running.
The map, scan and normalization preview identify each affected row with `requires_confirmation`.
The browser cannot release this hold. Check readings independently during the monitoring gap.

**Keeper reconciliation on the sensor hub (Pi-managed maps only):** Identify each physical probe,
verify its enclosure and check calibration offsets for the intended labels. Keep the original map
and history for reference. Choose distinct labels; only reuse the shared label if its calibration
has been verified for that probe. Earlier samples remain under the old label and cannot be
attributed to individual probes. A direct hub `PUT /api/sensors/map` must include the complete
`probes` list with the confirmed labels, without hold flags, plus `confirmed_calibration`: one
`{channel, terrarium, previous_label, label}` per paused probe in ascending channel order. Use the
shared historical label from GET for `previous_label`. Leave all other assignments unchanged and
omit `purge`. Incomplete or stale confirmation returns 409. Check for new readings on each channel
after saving. A cached value from before confirmation cannot verify the new assignment. Removing,
renaming or reusing labels before the next reading preserves the exclusion of old measurements
and aggregates, including during a heater cycle.

The sensor-assignment editor (Setup & Hardware → Sensor Assignment, `public/app/domain/sensor-assignment.js` + `public/app/features/settings/sensors.js`) treats a keeper-facing logical series separately from its physical connection. GET `/api/sensors/map` (an array of node maps) remains the sole node identity/CAS/complete-active-map source. GET `/api/sensors/logical-series` annotates non-heater map scopes with current `series_id`, name, purpose, and name version; it never replaces map identity. GET `/api/sensors/scan` remains annotation-only and may only add a Live/Not-detected badge — it can never supply or change a row's terrarium/recorded label. A legacy/V7 `{ probes }` deployment falls through unchanged to the existing scan-driven flow.

**Actions and hierarchy.** Existing non-heater V9 logical-series rows always show the current display name, immutable `Purpose: …`, and connection context as separate levels; the purpose remains visible with assignment controls either off or on. Distinct secondary actions follow: **Rename** keeps the same series/history/calibration/purpose/connection and never exposes purpose as an editable field; **Reassign** creates a new series, requires a new name and purpose, uses default calibration, and retains the old history; **Change connection** changes channel only; same-terrarium **Move** retains series/history/purpose/calibration through the existing two-step cross-node workflow; **Remove** clears the active assignment without deleting history. Added or detected-unassigned probes enter the focused **Assign** edit → review flow and are never sent by the generic map save; **Review connection changes** covers only channel changes and removals for existing series. Routine **Start fresh** triggers and handlers do not appear. An already-unresolved historical `start_fresh` operation is still rendered truthfully and may be cancelled only while its returned phase/block state says it is cancellable. V8 and older compatibility rows keep their established fields and presentation unchanged.

Every edit/review state keeps exactly one primary CTA. Rename and Reassign use focused edit → review flows with **Back** secondary. Repeated controls retain unique accessible names, mobile actions stack to full-width touch targets, focus stays inside the newly rendered state, semantic dirty tracking protects unfinished work, and stale name/map CAS failures never silently rebase or overwrite.

Every visible Sensor Assignment `input`, `select`, and `textarea` keeps a persistent visible label and a native programmatic association in the legacy scan flow, the V8 complete-map editor, V9 **Change connection**, logical Assign/Rename/Reassign, and the cross-node destination form. A selected value or placeholder never substitutes for that label. Repeated detected-channel **Assign** and pending-operation **Cancel** controls include their channel/node context in the accessible name while retaining the concise visible action. Hidden state inputs carry no ARIA naming. Logical and move forms use the shared Redline contract: ordinary text fields trim leading/trailing ASCII whitespace on blur and at review/submit boundaries while preserving internal whitespace, every invalid field is marked with `aria-invalid` and its own linked visible error, only the first invalid field is focused, and corrected fields clear live. **Back** from a logical review returns to its edit state with every reviewed value preserved.

V9 rollout separates projection validation from mutation activation. When the map response reports logical-series projection available but assignment controls disabled, the card shows the current names and connection context with an explicit **Assignment controls are off** status. It exposes no active-looking Rename, Reassign, Assign, Change connection, Move, Remove, or save/review controls; detection may still be refreshed for validation. Mutation controls appear only after the server reports them enabled. V8 keeps its established editable compatibility path.

**Cross-node move** is two explicit, separately reviewed steps, never one atomic action: the source removal is requested and polled until confirmed cleared (and nothing else is unresolved fleet-wide) before the destination step even renders, and the destination add uses the destination's own latest map/version with its own confirmation — it is never auto-submitted. A stale 409 during source removal or destination add disables the stale controls and enters the same authoritative reload/conflict flow as a routine save, preserving the bound pre-request draft rather than clearing or silently rebasing it.

Before removal and destination confirmation, validate the original series and complete proposed
map against a fresh registry. A move's removal PUT carries `X-Sensor-Move-Source` (enclosure) and
`X-Sensor-Move-Series` (logical series). The server checks the removed row, pending operations,
retained assignments and free destination capacity in the same transaction as admission. It does
not reserve a channel between steps. Ordinary removal can still clear an orphan. Reconnection
keeps the exact scope, including a registered reference zone with a custom ID. Unavailable Move
stays in keyboard navigation with its reason linked to the menu item.

If either reply is lost, **Check now** verifies the original operation with
`GET /api/sensors/map?operation_id=…`. A different keeper removing the probe does not confirm
this move. The same tab keeps the original request across Close and reload. The matching node's
phase and any blocked code are shown after a successful check. **Cancel** is available only for
that move's unblocked `requested` phase. A failed or redirected status check keeps the original
request but withdraws the phase and Cancel until a fresh matching response arrives. Closing or
reloading cannot restore a stale action. Cancelling a destination request leaves the source removed and monitoring
interrupted. If cancellation is unconfirmed, check the original request again. Only an explicit
**Retry same request** resends an unknown operation with its original ID. A delayed scan cannot
lift a failed refresh hold. Each reload checks the new control headers and matching logical
projection. Keep drafts while controls are off. After a version conflict, overlay only the fields
the keeper changed. Detection always follows the draft channel; an absent scan entry is unknown.

A fleet-wide unresolved-operation summary (distinct bordered panel, warning-toned) surfaces any node carrying the server's one-per-install unresolved operation, with its own scoped Cancel independent of the main pending panel's Cancel. A stale-CAS (409) reload keeps the reviewed draft rows intact against the refreshed base map/version rather than silently rebasing to a clean copy; rescanning while dirty uses grounded "your edits are kept, only detection refreshes" copy rather than the generic discard-changes prompt used by every other Settings dirty-tracked action (node switch, cross-node move, navigation).

**Oracle ora-20 refinements.** Moving the last non-heater assignment off a node needs its own explicit "this is the last assignment" confirmation with `confirm_remove_all:true` — structurally unreachable whenever a heater is present, since the heater is always retained. The cross-node completion gate checks every node, not just the source; if the scope has reappeared elsewhere it stops with a truthful, named conflict instead of ever claiming "unassigned everywhere," and the wait step also polls automatically (bounded, with a visible attempt count) alongside the existing manual **Check now**. The destination add gets its own separate review before its own **Confirm & request add**, matching the main review's pattern rather than a single modal. A dirty check for this editor is always semantic rather than a raw form-field diff, so picking a different node with no real edits never prompts, and the same state survives Review, cross-node, and logical-action screens replacing the editor fields. For Move, accepting the first dirty warning does not itself discard anything: only accepting the consequential second confirmation commits the discard; cancelling it leaves the edited draft visible and dirty. A stale-CAS reload is bound to the exact node/version it was captured against: if that node is gone or a different node becomes globally pinned, this shows an explicit conflict rather than rendering the preserved draft onto the wrong node. Every repeated connection control and row action carries a unique accessible name tied to its own scope; an invalid draft marks every offending field with `aria-invalid` plus a linked inline error and focuses only the first.

**Progressive-disclosure Manage UI.** Normal V9/V10 rows are compact summaries with Name, Purpose,
friendly node alias/channel, visible detection state, and exactly one row-specific **Manage** trigger.
Assign and detection refresh remain card-level actions; detected-unassigned channels are summarized
once and chosen inside Assign. Manage groups identity, connection, and destructive removal actions;
**Edit purpose** is omitted unless an exact browser-v2 projection, integer `purpose_version`, and
matching `X-Sensor-Purpose-Edit: enabled` headers all agree. V9, V10-off, and malformed or
contradictory capability states fail closed with one card-level explanation.

Purpose uses Edit → Review → Confirm and describes only current metadata. The edit/review boundary normalizes leading/trailing ASCII whitespace on blur and before review, renders the exact normalized review value, and submits that same value; whitespace-only Purpose fails required validation. It does not change series identity, name, connection, calibration, history, or saved reports; changed location, subject, terrarium, use, or measurement context requires Reassign/new series. A stale 409 reloads the exact authoritative v2 projection, shows latest Purpose beside the preserved draft, and requires a new explicit review without retrying. Only final Confirm creates an operation ID; accepted mutations keep controls locked until authoritative refetch succeeds. Summary-row DOM stores only an opaque lookup key; logical identity, versions, names, Purpose, scopes, node IDs, and capability state stay in JavaScript authority state. One closed native **Technical details** disclosure contains exact node IDs, recorded labels, map/series/name/Purpose versions, and the capability contract.

**Picasso visual hierarchy.** Each assigned series is a compact, clearly bounded dark-glass
sub-card; Name, Purpose, and Connection use separated muted keys and high-contrast values rather
than run-together inline text. An open Manage tray remains inset inside its originating card and
uses individually bordered button controls within distinct Identity, Connection, and Assignment
groups, with destructive styling reserved for Remove assignment. Card-level Assign/Refresh and the
single primary Review action form their own action layer. Technical details is a full-width 44px+
disclosure row; its body separates Capability contract from Sensor nodes, then gives every node and
series its own contained metadata block. Exact IDs wrap anywhere without truncation. Mobile stacks
field groups with visible label/value and card spacing, keeps controls 44px+, and preserves a clear
boundary between an open tray and the next series.

## Banner and notification surfaces

For [browser notifications](buzz-monitoring-incidents.md#experimental-access-and-delivery), the
browser must grant permission and Gaia must save the signed-in account’s preference in that browser.
Permission alone leaves the switch off. If the preference cannot be read, show **Unavailable**.
Closed-tab Web Push requires separate setup. The incident inbox remains available without alerts.

Follow the [transient result rules](ui-feedback-refinements.md#transient-results) for paired
Settings notices. Keep validation feedback with the form and focus the affected field. A
rejected save leaves the draft available for correction. A transport failure without a local
result still needs an audible notification.

The retired page-level issue-banner slot (`#agy-issue-banner`) and its `showIssueBanner`/`hideIssueBanner`/`dismissActiveIssueBanner` controller were removed with the AI/provider runtime. Page-level conditions now use the retained shared surfaces instead of a dedicated banner slot:

- **Transient feedback** uses the shared toast layer (`#toast-container`) for non-blocking status, partial-failure, and review-needed messages. Do not imply success when a step failed.
- **Blocking confirmation and alerting** uses the shared dialogs (`showConfirmDialog`/`showAlertDialog`), which keep focus trapped and message text above overlays.
- **Persistent state** belongs in the owning Settings card or section, not duplicated in a page-level notice.

Do not reintroduce a second simultaneous page-level banner or a one-off notice element; competing banners violate the one-primary-CTA rule and bury content. Route a new page-level condition through the toast or dialog layer, and keep persistent state in its owning card.

- Section-scoped banners (like `.sensor-fault-banner`) remain valid: they describe a fault local to the settings card the keeper is already viewing rather than a page-level notice.
- Demo Mode uses a persistent, non-dismissible demo-mode ribbon (`#demo-mode-ribbon`) plus per-card DEMO badges. Persistent means the ribbon is present on every Arcadia view; it remains in document flow beneath the single sticky app header so it cannot obscure dashboard or Settings content. The ribbon provides secondary `Reset Demo` and `Exit Demo` actions; reset requires confirmation, shows progress, and restores only the current session's pristine scenario. It uses informational styling and must not be hidden by auth, setup-validation, or backup state; if a blocking auth/session state appears, the app should leave demo mode or show the auth gate before rendering demo data.
- The onboarding demo launcher is an informational callout, not a required setup step. The title, description, sign-in guidance and Explore Demo button use the same spacing tokens in the wizard and `/style-guide`. When Demo is unavailable, `aria-describedby` connects the button to visible sign-in guidance. Once access is verified, the button becomes available and the guidance is hidden. About the sample data explains the photo permissions and simulated records. It provisions an authenticated, per-session writable synthetic workspace, then loads Arcadia through the normal scoped dashboard APIs and shows the persistent ribbon; exiting demo clears only that session's workspace and hides the ribbon. The launcher is disabled with an accessible explanation when Local Auth or an authenticated session is unavailable. While Demo Mode is active, the server-provided Arcadia terrarium id overrides real-enclosure URL parameters and the switcher shows only Arcadia; reset changes UI state and announces success only after a successful HTTP response, while reset, exit, expiry, and quota failure invalidate report, observation, upload, trend, baseline, resident, sensor, and Settings state before another enclosure is rendered. Reviewed committed Arcadia media resolves through the hash-verified demo asset route; generated inline placeholders must not replace available scenario media. Hardware-only and live control-plane Settings cards keep their normal place in the layout but replace live controls with concise explanatory copy while Arcadia is active; they must not issue Pi or camera requests merely to discover that hardware is unavailable. Backup/restore, support diagnostics, seasonal diagnostics, terrarium-registry, and Privacy & Data Flow controls follow the same pattern: their live controls are hidden with the `hidden` attribute, an accessible `.settings-capability-empty` explanation remains, and the backend independently enforces the restriction from authenticated Demo session state. Retired beta-privacy consent state is neither read nor written by the frontend and remains excluded from backup/restore.
- Demo transition invalidation replaces any rendered upload gallery with its loading state before the destination enclosure fetch begins, so Arcadia photos cannot remain visible under a real enclosure. Retained live-control state that Demo Mode disabled is re-enabled only for those elements after exit, preserving controls that were already unavailable for legitimate hardware or configuration reasons.
- Safety-language acceptance failures (`HTTP 428` / `SAFETY_ACCEPTANCE_REQUIRED`) should not create competing page-level notices. Use modal-local guidance/action inside onboarding, or the shared dialog/toast layer elsewhere, so the message remains visible above overlays.
