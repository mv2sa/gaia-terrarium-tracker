# Resident weight history UI

Resident-bound manual measurements use an independent dialog/form, exact source decimals,
installation calendar dates, and one effective weight per resident/day.

Measurements precedes Notes at the bottom of active and archived Residents & Care cards, with a
resident-named accessible label. Active cards keep Archive last. It opens the Weight tab of the shared
forest-glass Measurements dialog outside the baseline form. Length is manually activated; see
[resident lengths UI](resident-lengths-ui.md). Weight entry and shared unit preference never mark
a baseline clean or submit unrelated Settings drafts.

## Evidence and entry

- The scatter graph, accessible values and recorded-date selector use the same effective API `items`,
  not a reconstructed correction chain. A chart-only copy is sorted by date; points and tooltips use
  that same copy without changing API items, records or date-selector order. Visible 2px straight
  segments connect observed measurements chronologically on an irregular calendar-date linear axis.
  Markers remain visible; one measurement is a dot only. There is no smoothing, fill, synthetic point,
  extrapolation or zero baseline. Explicit missing values break segments; unrecorded manual dates do
  not create telemetry gaps. No line-related help or disclaimer is added. The only target is the
  optional keeper-set range below; no derived target, health score or diagnosis is introduced.
- History requests 100 effective measurements per page. Every subsequent page supplies the first
  revision. Until all pages are loaded, an explicit shown/total and partial-history message appears
  above the graph. After saving, revision-bound pages load automatically through the saved
  record so it appears even beyond the first 100 dates. JSON and CSV exports always
  request the complete server export.
- Source value remains a decimal string. BigInt rational conversion supplies display values only;
  no JS floating-point result is persisted. Converted displays round half up to 1 decimal place
  for g, 2 for oz, and 3 for lb or kg, without trailing zeros. A positive value that would round
  to zero shows a less-than label at the smallest display step, such as `<0.01 oz`. Values shown
  in their entered unit keep every entered decimal, with leading and trailing zeros removed.
  This shared rule covers target text, chart tooltips and ticks, accessible values and date labels;
  edit fields and original-entry details keep the exact source strings. Plot positions stay unrounded.
- Entry uses g, oz, lb or kg, measurement date, and an optional plain-text note. The shared
  resident preference is saved immediately upon selection and defaults new entries without changing a draft.
  A preference conflict offers **Reload** and preserves drafts. If account verification is pending,
  keep the unit for a deliberate retry after the check. See the shared
  [measurement recovery rules](resident-lengths-ui.md#recovery-and-presentation) for date retries,
  unreadable records and the explicit unit retry.
- Native date fields send exact `measured_date` strings. The API's installation timezone defines
  today; no browser-local timestamp, UTC midnight or DST offset is sent as measurement authority.
  Future dates fail client validation and remain server-validated; occupancy is server-authoritative.
- Standalone **Edit weight** opens a recorded-date selector and an arbitrary-date input. Either loads
  that day's existing exact source value/unit and note through the revision-bound all-history
  `measured_date` lookup, including dates beyond loaded pages. The source fields and original-entry
  disclosure are keyboard-readable without editing or exporting. Selecting an empty day says
  **No weight recorded on this date** and cannot submit a correction. Loading locks previous values.
- New entries check the date before submit. An occupied date offers deliberate draft replacement,
  loads the existing weight and switches to **Save correction**, without making a POST. Server date
  conflicts never silently upsert or trigger a changed-payload retry. Corrections append a complete
  replacement with a new operation ID. Earlier amendments remain available in the selected date's details.
  Provenance is the server's role label, never an invented individually named actor.

## Keeper-set target range

- **Weight target** sits with the unit preference in the dialog. It holds lower and upper value
  fields and one unit selector (g, oz, lb, kg), with **Save target** and, once set,
  **Clear target**. Values use the source decimal grammar and Redline validation; lower greater than
  upper is a client and server error. The form shows the entered values and unit for editing.
- The graph draws the range as one horizontal band labeled **Current keeper-set target**, using the
  environmental target-band treatment and tokens. Equal bounds draw a visible labeled reference
  line instead of a zero-height band. Bounds are converted to the dialog's display unit
  with the same display rounding above, for example `880–980 g` becomes `31.04–34.57 oz`;
  stored values and plotted bounds never change. Points keep their own
  styling: nothing is recolored, flagged or counted as inside or outside the range.
- Display bounds are always readable outside the canvas, for example
  `Current keeper-set target: 40–48.5 g`, and in the visually hidden list. With no target there is
  no band, no target line and no target status. An empty history can show a target without points,
  with **No weights recorded yet.** outside the canvas and in the accessible list. If records were
  skipped and none are readable, show **No readable weights shown.** and the number of skipped
  lines, including when the graph is unavailable.
- Copy never calls the range healthy, normal, safe or ideal, and never assesses older measurements
  against it. Helper text: **Reference only. Recorded weights stay unchanged.**
- Archived residents show an existing target read-only and cannot set or clear one. A changed
  baseline keeps target values copyable and requires reopening from a refreshed roster.
- Target edits share the dialog's close, replacement and beforeunload draft guards. Confirmed
  replacement restores the saved target as well as the saved display unit; reload keeps an edited
  target until the keeper deliberately saves or clears it. A target conflict disables both writes
  until a successful history reload, without automatically resubmitting. If a write reports that
  the resident is now archived, its controls are replaced by read-only, copyable draft text.
- The range reuses the environmental overlay plugin, its target fill and dashed secondary-target
  boundary/label tokens. Equal bounds use one visible reference line. `/style-guide` includes set,
  equal-bound, archived read-only and Redline validation examples.

## Recovery, scope and accessibility

Each submission uses the shared secure UUID helper, falling back from `randomUUID` to
`getRandomValues` on LAN HTTP. Without either capability, a visible error keeps the editable draft
and nothing is sent. Successful saves clear the entry for another measurement and refresh history.
A failed reload after a successful POST explicitly says the weight was saved and directs the
keeper to **Retry loading**, not another submission. No routine Refresh action appears: history loads
on open and after saves. Uncertain requests retain their full payload and
UUID for exact retry, locked against accidental edits. **Discard submitted entry** warns that a
weight may already be saved before removing its retry information. Both measurement tabs use the
[keyboard-readable discard warning](resident-lengths-ui.md). The header says **Save unconfirmed**
after a lost reply. A subsequent refusal cannot establish whether the first request committed. If
the roster has changed, disable further retries, keep the values copyable and direct the keeper to
refresh Settings and check history before entering the measurement again. Deterministic validation errors,
including invalid/future dates and out-of-occupancy dates, keep the entry editable.
There is no routine New measurement action; **Cancel correction** is contextual. Loading a saved
date for reading does not create a dirty draft; edits do. Changing dates preserves unsaved edits
unless the keeper confirms replacement. Unsupported legacy ledgers show unavailable, never empty.
Same-roster 409 conflicts keep the source entry and require reloading history and deliberately
choosing a new entry/current correction leaf. There is no automatic changed-payload resubmission.
When the recipient disappears or the baseline changes, both measurement panels keep the draft
read-only and keyboard-selectable. Close, refresh Settings and reopen the resident. Save and
in-place retries are unavailable. JSON and CSV links include the history's opening baseline
revision and disappear while history is loading or unavailable.

Requests capture the explicit resident/enclosure and UI generation. Workspace invalidation aborts
reads and immediately replaces the entire dialog with a neutral context-changed message. Resident
names, dates, source values, notes, accessible labels and export URLs are removed; retained DTOs,
correction targets and retry payloads are cleared. Unauthorized responses are handled before reading
their body. Authority loss never asks permission to retain private drafts; ordinary user-initiated
replacement still requires discard confirmation. Stale results cannot paint a new resident. Requests
have a 30-second transport/body timeout. The dialog registers a reload blocker while open and a
beforeunload guard for dirty/pending work. Close confirms draft discard and preserves baseline edits.
Invoking another resident's history uses that same close/discard decision; rapid repeated triggers
cannot bypass it. Confirmed entry replacement discards both the weight and unit-preference draft,
restoring the saved display unit. Cancel keeps both drafts unchanged.

The dialog traps focus, restores its trigger, supports Escape and uses `hidden`. One 44 × 44px
`.btn-close` named **Close measurements** stays at the top right, including during loading,
retry and privacy redaction. Draft, pending and uncertain status replace the **Resident record**
label beside it. The wrapped full name, tabs, history and editor share one scrolling body below
this compact row. Keep the focus ring clear and the background stationary. Below `34rem` of
available height, reduce the insets. Below `30rem` of width, stack the target fields. On mobile,
both exports align with the title on the left and the actual Close target on the right.
All controls have 44px targets. There is no visible measurement table/card or caption below the
chart. A visually hidden semantic list provides date/value equivalents for assistive technology;
the native date selector and selected-date fields/details provide the same access for sighted
keyboard users. Load more exposes the remaining dates; arbitrary-date lookup searches all history.
An overflowing chart status is a keyboard stop on the way to the entry form. Arrow keys, Home
and End scroll its contents without moving the surrounding editor. Overflowing redacted notices
remain keyboard-readable alongside Close. See the [shared Measurements rules](resident-lengths-ui.md).
Source notes use textContent, never HTML interpolation.
Chart colors and forms use existing tokens and Redline validation. No animation is needed for
the graph. `ctx.deps.formatWeightTime(at, installationTimezone, dateOnly)` is the integration hook
for entered-at provenance under the shared 12/24-hour display preference. App composition binds it to
`formatDisplayDateTime` from `core/clock-preference.js`, which uses the shared `display-clock.js`
options. Default is 12h; 24h uses h23, including midnight. The installation timezone remains
explicit, graph axes/tooltips omit clocks, and display preferences never alter source values or export bytes.

`/style-guide` includes loading, partial-history, date selection, correction and conflict examples. Browser fixture
screenshots are synthetic and do not grant permission to replace unrelated Arcadia baselines.

## Reviewed artifact allowance and restore handoff

The standalone EX-04 stylesheet measured 159,488 bytes. Its responsive modal, chart shell,
accessible stacked table, and correction/recovery controls are intentional additions. The reviewed
175,500-byte standalone ceiling supplied approximately 10% headroom. After merging feedback,
the source-partial build measured 160,699 bytes; the combined ceiling is 176,800 bytes (~10%).
Both reviewed feature sets remain intact. This is a narrow CSS adjustment, not a general waiver.

Legacy two-upload restore retains a server-issued `care_preimage_token` with the exact immutable
browser File object, preview generation, mode, and scope. A different File object cannot borrow
the token even if its metadata matches; the server independently verifies the archive digest.
New selection, preview, error, successful apply, expiry or workspace/enclosure transition retires
the token. The client never logs or displays it. Protected restore jobs retain their separate flow.
The generic idle tracker excludes the weight dialog because its feature-owned reload blocker and
beforeunload guard cover open/dirty/pending work. Closing or privacy invalidation does not leave a
detached private field in the generic draft map. Both Overview-reading and weight invalidators
remain registered at the shared evidence epoch boundary.

`413 WEIGHT_LEDGER_CAPACITY` is a distinct not-saved state, not an identical-retry instruction.
The submitted entry stays read-only and copyable, with current history and exports available.
The keeper may close or deliberately start a new entry, but the UI does not recommend deleting
evidence or imply resending fixes capacity. This retention applies only while authority remains valid.
