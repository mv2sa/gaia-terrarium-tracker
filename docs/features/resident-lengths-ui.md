# Resident measurements and length UI

The Residents & Care card action is **Measurements**, before Notes and with Archive last.
The independent forest-glass dialog is titled **Measurements: Fern** for that resident. Weight is
selected on every open; Length is a manual tab. The weight field IDs, `resident-weight-modal`,
`data-resident-weights` trigger and old weight exports remain compatibility seams.

## Shared shell

The shell owns one focus trap, compact status row, top-right **Close measurements** button, privacy invalidation, reload blocker and
unload guard. Only the active panel and chart exist; the other tabpanel is empty and hidden. The
weight entry controller, date selection and views are moved into `features/weights/measurements/`, not
copied. Length-specific helpers live beside them in `features/weights/lengths/`, within the same feature boundary.
Definitions contain bounded units, endpoints, copy and the optional existing weight-target hook.
Notes retain the existing shell CSS independently.

Tabs use manual activation: Left/Right/Home/End move focus only; Enter/Space/click request activation.
Busy writes and date lookups mark tabs `aria-disabled` without removing them from keyboard focus.
Transitions are serialized and scoped to the captured enclosure and evidence epoch. Unsaved entry,
failed unit preference, weight target and exact retry payload require deliberate discard before tab
change, close or replacement. Cancel preserves every field and selection. Confirmed replacement
restores saved preferences. Uncertain submissions warn that they **may already be saved**.
The open-dialog reload blocker stays registered throughout transitions.

Authority loss never asks to keep private data. It aborts requests and scrubs the mounted and detached
fields, resident names, labels, notes, records, correction targets, retry payloads and export URLs before
showing **Measurements unavailable**. Both dimensions use the existing shared `evidenceEpoch` fence.
Every request has a 30-second transport/body timeout and handles 401/403 before reading a body.

## Length evidence

Length defaults to mm with its own shared preference; mm, cm and in never rewrite recorded evidence.
Each activation starts history at **Total Length** and explicitly requests `series=total`, with no
fallback to Snout-Vent Length or Other when Total Length is empty. **History measurement type** has
no blank option, during loading or after history is ready; its choices are Snout-Vent Length, Total
Length, then named Other series. An invalid blank change preserves the selected series and any draft
without requesting metadata or another series. The entry type stays blank.
Omitting `series` still returns metadata only through the API; no backend default is introduced.
Changing the history selection requests only that series. Points, the hidden semantic list and recorded-date
options use those same effective items. Different types and Other labels are never connected. A chart-only
date-sorted copy supplies both points and tooltips, leaving API items, records and date-selector order
unchanged. Visible 2px straight segments connect observed measurements within the selected series;
markers remain visible and one measurement is a dot only. Explicit missing values break segments;
unrecorded manual dates do not create telemetry gaps. There is no smoothing, fill, synthetic point,
extrapolation, zero baseline, derived target, scoring, visible table or routine Refresh/New action.
No line-related help or disclaimer is added.

Entry classification is separate from history selection. **Measurement type** starts blank and requires
Snout-Vent Length, Total Length or Other. Other offers existing labels and requires a new label when
not reusing one. Labels are normalized to NFC, trimmed and use single ASCII word spaces before posting.
Source numbers are never normalized: exact strings, leading zeros and precision survive editing and export.
Standard types submit `measurement_label: null`; Other submits its explicit string. No species inference
or “latest measurement” chooses a type. `LENGTH_LABEL_RESERVED` asks for the standard type instead.

Correction loads exact source value/unit, date, classification and note. Complete corrections may change
type, label or date; changing the history series never silently reclassifies an entry. Saving follows the
returned series and loads through the saved record. Earlier versions retain their original classification.
Date lookup searches the entire explicit series with its revision. Occupied-day create offers correction
without posting. The installation timezone defines the civil day and future-date validation.

## Recovery and presentation

**Retry date** repeats the failed lookup for its original date, series and correction record even
when the History selector shows a different series. Cancelling a later date selection or clearing
it does not replace the failed lookup. Reloading history retains the lookup, including one started
by a new entry. **Retry date** checks for an existing measurement without submitting the entry.
The recorded-date selector never selects a different series just because the date matches.

A new history request clears the previous graph, accessible values, recorded dates and amendments
together. A correction draft survives failed reloads. A successful reload verifies the original
selection against the new revision before restoring its amendments. If the effective record changed,
the keeper must select the current record before correcting it. A failed request for another page leaves
earlier pages visible. Unreadable records are disclosed even if no measurements could be plotted.

For both Weight and Length, a unit preference conflict exposes **Reload**. It preserves the entry,
the chosen unit and any weight target draft. **Retry unit** sends the preference only on request.
If an account check blocks the change, the unit stays selected for retry after verification.
Keyboard focus moves to the entry heading before replacing a focused retry button or removing
a focused export link's destination. If the chart or status reflows, keep that heading visible
inside the dialog while it still owns focus. Redact immediately on access loss. If a discard
prompt is open, keep focus there until it closes. If access loss cancels an internal action,
either answer returns lost focus to the surviving dialog's heading. Confirming an outer close
still dismisses the dialog. A retired date, series or tab cannot resume after redaction.

For both tabs, include overflowing chart messages and redacted notices in keyboard order in
both directions. Content that fits adds no stop. A populated chart replacing a focused loading
message hands focus to the entry heading. Check saved Length records with an explicit series:
the metadata-only response always has empty record arrays.

Weight and Length discard prompts initially focus the named draft discard warning. Each opening
starts at the first line. The warning scrolls independently of the title and actions. Keyboard
users can read the whole warning, then Tab to **Keep editing** or **Discard draft**. Escape and
**Keep editing** preserve the draft and any pending retry, including during a tab change.

Deterministic errors, including out-of-occupancy dates, keep the entry editable. A history conflict
keeps the submitted entry and requires reload; no automatic resubmission occurs. An uncertain save
retains the UUID and exact payload. The header says **Save unconfirmed**. A refused retry after a
roster change keeps the values copyable with Save disabled. Check refreshed history before entering
the length again. A successful save followed by failed history reload explicitly says the length
**was saved** and offers Retry loading. A definitive 413 capacity refusal is not-saved,
read-only and copyable, with history and complete JSON/CSV exports available; resending is not suggested.

Display-only BigInt rational conversion rounds half up to 1 decimal for mm, 2 for cm and 3 for in,
trimming display zeros and showing a less-than step for tiny positive values. Entered-unit displays retain
entered precision with zeros trimmed for display only. Plot positions are unrounded. Original-entry
details and fields retain verbatim source strings. Entry provenance uses the existing `formatWeightTime`
shared 12/24-hour clock hook; measurement dates never invent a clock.

The chart, date entry, edit, amendment and export order mirrors Weight. Use the [shared scrolling
layout](resident-weights-ui.md#recovery-scope-and-accessibility) with symmetric token-based insets
and 44px controls at desktop, 390px and 320px. Keep the selected tab and invalid fields reachable.
Data Report has a default-on **Resident lengths** checkbox in Settings and Overview. Old saved section
preferences without a lengths key keep it enabled. `/style-guide` and synthetic browser fixtures show
empty Total Length, selected series, Other entry, correction, recovery and privacy states without live care records.
