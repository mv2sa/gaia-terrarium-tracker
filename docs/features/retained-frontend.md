# EX-01 retained interface

> **Historical delivery snapshot with later amendments — reconciled 2026-10-27.** EX-01 rollout,
> four-view navigation and baseline/screenshot statements below record that delivery, not the
> current release as a whole. Current navigation is Overview, Timeline, Trends, Reports and Settings.
> [Deterministic Reports](reports-workspace.md) and [optional Gemini review](keeper-ai-review.md)
> supersede blanket report/AI retirement wording; the old automated pipelines remain retired.

The later [Overview and Timeline contract](overview-timeline.md#ui-design-and-interaction) supersedes
this document's historical navigation/gallery descriptions. Its user-reviewed polish uses image
buttons, concise honest clock captions, independent source toggles and failure-only Retry controls.
Settings category entry opens the first card while retaining explicit section links and dirty guards.

## Gate 1 retained-surface corrections

Camera history and the current caretaker-note read have independent failure states. A failed note
read preserves rendered frames, the last successfully loaded note state and any draft; its scoped
retry requests only the note. Save waits until the note is known so failure never implies absence.
Drafts stay in memory keyed by enclosure/date and clear at demo/restore reset boundaries.

The EX-01 four-control strip replaced the full-height report-era sidebar. Current navigation has
five views: Overview, Timeline, Trends, Reports and Settings. Raw camera cards use an image-first grid; manual
notes span the bucket width. The mobile date control has a 44px minimum target. Resident diet has
three complete visible rows and 1.5 line height; each care override has its own persistent,
associated label. Placeholder text uses a named high-contrast token across all four themes.
Arcadia camera, resident and sensor screenshots reflect the shared navigation width and mobile
header target changes; their data and interaction contracts are unchanged. The mobile unavailable
resident-state baseline also reflects the resulting text raster position, with unchanged copy,
error treatment and retry control. Other Evergreen and style-guide baselines remain unchanged.

This is deletion-first retirement, not the later overview/unified-timeline redesign. The forest
themes, typography, compact cards, responsive navigation, focus rings, modal focus management,
Settings dirty safeguards and explicit enclosure scope remain in place.

The former Camera & Notes/Uploads navigation is superseded by the five-view
[Reports navigation contract](reports-workspace.md#workspace-and-navigation). Old `tab-report` links
resolve to Overview without generating a report. Trends retains sensor telemetry, targets, gaps,
period comparisons and environmental timing; it does not show inferred activity or care markers.
Manual resident profiles, care-sheet import/download, direct targets, schedules, inventory,
authentication, gated passkeys, demo, backup/restore and support remain available.

## Module boundary

Photo captions share a compact date/time row in local display time, with captured timezone and
upload provenance as secondary text. No upload filename is rendered or announced in a caption: no
served timeline item carries one, and keeping stored filenames out of captions is a deliberate
product and privacy decision. Valid original timestamp strings remain unchanged in semantic `time`
attributes; full dates, seconds and UTC offsets are available in accessible labels. Missing/invalid
capture time is never replaced by uploaded-at time.
Unzoned timestamps explicitly say **Timezone not recorded**. Manual-note cards are unchanged.

`features/observations/index.js` consumes neutral camera projections/manual notes;
`features/uploads/index.js` consumes original media metadata without analysis polling.
`features/settings/archive.js` owns the Owner-only bounded catalogue and scoped attachment links.
Sensor Trends captures one request-time `as_of`, sends it to `/api/sensor-trends`, and uses the
returned window as authority for environmental timing; it never requests retired `/api/trends`
inference buckets. The old automated Reports, provider routing,
vision review, detection, last-sighting and generated-care implementations are retired. Current
deterministic Reports and optional Gemini review are separate capabilities. Former
numbered HTML/CSS slots remain contiguous for the existing generators; scope and dirty-state
contracts remain mandatory. The architecture source map’s retired entries describe former slots,
not permission to restore their features.

## Delete unused care profiles

Saving profile identity and other baseline fields follows the
[form-submission safety contract](form-submission-safety.md). A new or edited care profile requires
species or common name; its care sheet and source may remain missing. Existing unchanged incomplete
profiles are not silently deleted or made a prerequisite for unrelated settings saves.

Care profile cards show saved assignments for both active and retired residents. Each assignment
has an accessible **Detach profile** action naming the resident and profile in its confirmation.
Detach removes only that assignment; the saved profile and other residents' assignments stay intact.
An unused saved profile offers **Delete care profile**, with a separate confirmation that residents,
history, notes and photos are not deleted. Protected archived-resident profiles are a different
resource and their deletion endpoint is never used here. New unsaved profiles have no delete action.

Unsaved baseline edits require saving first; no draft is silently discarded. Actions capture the
explicit enclosure, profile/assignment and `currentBaseline.context_epoch` before confirmation.
Requests use DELETE with `{confirmed:true, context_epoch}` (epoch omitted without authority), plus
`profile_id` for detach. Cancellation makes no request. The baseline form is temporarily inert during
the request and canonical reload. A successful reload updates roster, profiles and the clean snapshot,
then restores focus; an empty profile array stays empty. Errors remain inline with a reload action.
Conflicts or uncertain results block further destructive actions and baseline saves until canonical
reload succeeds, preventing stale assignments from being written back. Late responses never repaint
a different enclosure or settings generation. Returning to an enclosure while its write is pending
starts fresh config/baseline reads after the write finishes if those forms still need loading; newer
pending writes and drafts remain protected. If a reload fails and the keeper edits the stale form,
**Reload saved profiles** offers **Discard changes and reload** with a separate unsaved-care/setup
confirmation. Cancel preserves the draft and makes no request. Even after confirmation, drafts stay
intact until a current-scope canonical read succeeds; a failed read or newer edit never clears them.
Profile fields keep persistent associated labels.

## Historical analysis archive catalogue

Settings → Data & Support contains **Historical analysis archive**, Owner-only and explicitly scoped
to the selected enclosure. The catalogue requests `GET /api/archive?terrarium=<id>&limit=25`, then
passes the server’s opaque `next_cursor` unchanged for the next page. Previous/Next are native
buttons; loading, empty and retryable errors are visible and announced. Successful page navigation
focuses the page summary without scrolling. Scope changes clear links and discard late responses.

Each row contains filename, kind, byte size and a labelled **Download original** attachment link to
`GET /api/archive/download?terrarium=<id>&id=<opaque id>`. The browser never fetches or renders the
original analysis content into the catalogue. Copy warns that original files may contain private
records and that this archive is **not a backup package**. Backup remains a separate flow.

## Data Report and timelapse

Dashboard Configuration contains the existing temperature-unit control and its scoped config save,
with independent dirty tracking from enclosure branding. Beside it, Time format defaults to 12-hour
and saves 12/24-hour presentation automatically in this browser, never to enclosure config. It does
not change native inputs, recorded times, timezone semantics, ordering or exports. Navigation keeps
the view controls, without the Control Panel title/subtitle; Keeper's Reports adds the fifth control.
Overview sensors is a separate shared-enclosure save/dirty boundary in the same card;
its [explicit cohort contract](overview-timeline.md#shared-overview-reading-display) retains missing
saved probes and never silently selects new ones. Successful saves clear its idle-reload blocker.
Timelapse Configuration opens initially; repeat setup does not recollapse it. Its optional Custom
date & time range starts closed with compact spacing and a centered label. Hidden fields and help
reserve no space; render-state changes never stretch it. Its native summary retains the marker,
visible keyboard focus and a 44px minimum tap target. Expanded fields keep their spacing; entered
values survive close/reopen and remain part of generation requests even when closed. Blank fields
keep the default selection.
Timelapse uses spaced labelled switch rows, themed date/time fields, a contained video player, and
one primary Generate action. Keeper uploads retain the gallery instruction without redundant
analysis-status copy.

The original EX-01 Data & Support placement was superseded by the
[deterministic Reports workspace](reports-workspace.md). Its existing 3/7/14/30/90/365 presets,
custom ranges and granular non-AI controls now live together in Reports, with scoped Overview
shortcuts. The legacy Owner-only `/api/context-dump` remains compatible; support, archive and
backup/recovery controls stay in Data & Support. This migration introduces no AI execution.

Timelapse retains FTP all-frame selection, date/daily-time filtering, downscaling, current output
choices, playback and FFmpeg file-list export. The historical FFmpeg download URL is retained for
compatibility, not for candidate ranking. **Daily Best** is zero-configuration: its filter controls
are hidden and it automatically returns each day's crispest clear frame. **All Photos** exposes one
switch and one sensitivity slider (0–100) for each of darkness, blur, and condensation; a filter's
switch makes it explicitly enabled or disabled and disables its own slider when off. Slider changes
only re-filter locally; nothing is saved to enclosure config or the browser. The automatic Daily
Best floors, the per-filter All Photos gates, and the disposable quality cache that avoids
re-decoding the same frames are specified in the
[timelapse media quality contract](timelapse-media-quality.md).
Rendering status distinguishes preparation from encoding and reports the server's additive quality
counts, including unavailable frames omitted from output. While rendering is active, all timelapse
generation inputs (source mode, output, downscale, crossfade, filter switches and sliders, and custom
date/time fields) are locked (`disabled` and `aria-disabled="true"`) and the container exposes `aria-busy="true"`.
A cancel action in the progress container allows keepers to abort in-flight rendering with a confirmation
dialog, safely terminating the FFmpeg process, unlinking temporary scratch files, and resetting the UI to
idle. Deleting a generated video uses `showConfirmDialog()` naming the specific file and confirming that
original photos remain untouched. Originals are never changed.

## Visual and historical-media regression coverage

The style guide retains exact Gaia full/compact/micro samples and size guidance, sensor Manage
states, focus-managed dialogs and chart result states. Chart examples use three columns on desktop,
two on tablet and one on mobile; partial history includes a visible plotted gap and coverage copy.
Snapshots retain the existing viewport-sized identity captures plus focused chart-state captures,
not a giant full-page baseline. Arcadia camera and desktop roster baselines reflect only removal
of inference/recognition content; sensor and Evergreen baselines remain unchanged.

After more than twelve hours without actual interaction, return to the page requests a true reload,
removing only date from the URL, retaining every other parameter and fragment. Background requests
are not interaction. Drafts (including hidden/scoped notes), open dialogs and pending writes defer
reload silently, without a banner, toast or live-region announcement. Each blocker remains independent:
clearing one cannot bypass another. Trusted activity cancels a deferred reload before navigation;
hidden pages suspend checks. Other idle policies stay independent. Reload never auto-saves, changes,
discards or transfers a historical draft to today.
Legacy story/highlight drafts use their editor's existing dirty/unload guard, not a second generic
input snapshot. Successful save or confirmed discard releases only that editor's protection;
unrelated unfinished controls still defer idle reload.

Evergreen browser fixtures seed a synthetic historical reference JPEG in the isolated test root,
update its existing resident reference and recompute the canonical context epoch. No retired photo
upload/scoring UI is recreated. The real protected export/download/restore journey checks the
selected JPEG bytes and archived resident identity. Visual captures move the mouse off the saved
form before capture so hover is not mistaken for a design change.

### Settings and residents lifecycle state

The uploads, trends, settings, and residents/care Phase 6 extractions follow
the same rule. Settings dirty tracking, Hydra sub-page navigation, dashboard
configuration, optional AI-review settings, sensor assignment, environment targets, and
baseline schedule repeaters live under `public/app/features/settings/`.
Resident roster/photos, manual care profiles, care-sheet import/download, and target
reconciliation live under `public/app/features/residents/`. Shared Settings
state still lives on `ctx.state`/`appState`; extracted modules call back through
`ctx.actions` rather than introducing second sources of truth.

## Feature control ownership and explicit port contracts

Feature-owned controls manage their own DOM event listeners and lifecycle boundaries.
Persisted observations remain append-only JSONL files, edge runtime contracts are unaffected, and
shared state continues to live on canonical application context without duplicate state.

### Architectural separation

1. **Shell event routing**: `public/app/features/core/event-listeners.js` retains only shell-owned
   routing via `bindShellListeners(ctx, ports, { signal })`: date changes, top-level tab navigation,
   popstate history traversal, and lightbox keyboard/escape traps. It eliminates all module-level DOM
   handles, string service locators (`call`, `dep`, `action`), and feature-owned event handlers.
2. **Feature control ownership**:
   - `core/timelapse-controls.js`: owns `bindTimelapseControls(ctx, ports, { signal })`, locking state,
     and filter synchronization. Requires ports: `apiPathForTerrarium`, `getActiveTerrarium`,
     `getTerrariumName`, `showToast`, `showConfirmDialog`, `checkRenderStatus`, `reloadTimelapsePlayer`.
   - `core/render-status.js`: `init(ctx, ports)` requires `apiPathForTerrarium`, `getActiveTerrarium`,
     `getTerrariumName`, `showToast`, `showConfirmDialog`.
   - `observations/caretaker-controls.js`: `bindCaretakerControls(ctx, ports, { signal })` requires
     `lockBodyScroll`, `showConfirmDialog`, `showToast`, `apiPathForTerrarium`, `refreshTimeline`.
   - `settings/index.js`: `bindSettingsControls(ctx, ports, { signal })` requires
     `setupAccountManagementControls`.
   - `terrarium-manager/index.js`, `onboarding/index.js`, `backup-restore/index.js`, `residents/index.js`:
     export respective `bind*Controls(ctx, ports, { signal })` signatures.
3. **Fast-fail capability contract**: Dependencies fail fast at initialization via
   `requirePorts(owner, ports, names)` in `public/app/core/ports.js`, freezing the capability subset and
   preventing silent event no-ops.
4. **Composition root & lifecycle sequence**: `public/app.js` coordinates feature binding via
   once-only `bindAppControls(ctx=appContext, { signal }={})`. Moved event listeners own their abort
   signal lifecycle, while preexisting feature module contexts and legacy setup handlers remain in
   place. The execution sequence preserves existing timing and confirmation semantics:
   1. Settings layout first
   2. Shell listeners
   3. Terrarium switcher
   4. Onboarding wizard
   5. Backup / restore
   6. Residents roster & care
   7. Diagnostics & report downloads
   8. Observations, uploads, trends init; `bindObservations` before `bindCaretakerControls`
   9. Uploads binding
   10. Trends binding
   11. Timelapse controls last, before initial `checkRenderStatus`
5. **Deterministic unload guard ordering**: Unload guards are registered in deterministic sequence:
   `settings-unsaved`, followed by `data-protection`, followed by `caretaker-note`, and finally
   `timelapse-render`. Dialogs continue to route through `callWindowUi` confirmations without
   auto-approval.
