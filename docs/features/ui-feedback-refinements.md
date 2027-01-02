# UI feedback refinements

This contract refines [Overview and Timeline](overview-timeline.md),
[Reports](reports-workspace.md), [Settings](settings-and-demo.md) and the shared
[design guide](../../DESIGN.md). Delivery evidence belongs in the
[UI Feedback Fixes tracker](../projects/project-ui-feedback-fixes.md).

## Transient results

For a result shown both beside an action and in a toast, announce it once. A newly published,
nonempty result in an exposed live region takes precedence. Its visual toast is hidden from
assistive technology. If the local result is absent, unchanged, hidden or inert, use the toast
for the announcement. Keep separate attempts and independent warnings distinct, even when
their wording matches. Leave recovery instructions beside the affected action.

The notification container has no live role. Errors use `role="alert"`. Polite notices mount
an empty `role="status"` and publish after two animation frames. Keep the eight most recent
unpublished polite notices in arrival order. Discard stale notices when the account, enclosure
or evidence context changes. The four-second display interval starts when the text appears.
Reduced motion skips the exit animation.

Wrap long notices and keep the newest result visible in the scrollable stack. On keyboard focus
changes, make room for the active control and its label when a notice fits below or above them.
Preserve a deliberate scroll to earlier notices where space permits. The stack must not take
focus or scroll the underlying page.

Align the Timelapse stack to the inline end of the cache content, using its full width on
phones. When a notice fits between the file-list note and the cache controls, it takes the
divider's place without moving either group. Otherwise use free viewport space, prioritizing
the focused control and its label, playback warnings and cache controls. Recheck on scroll,
resize and content reflow. Playback recovery stays beside the player without a matching toast.

In Residents & Care, separate the fault explanation from the single Retry focus outline.
Keep a keyboard-focused Retry and its outline in view after viewport changes. If Enter
or Space arrives before resize settles, reveal it before native activation. Yield to
intervening scroll intent, navigation and focus changes.
Announce the settled roster count after a successful retry. Show the empty state once, and
describe editable profiles only when active residents exist. Keep roster restrictions visible.
When inline Retry still owns focus, move from the loading status to the empty heading, the
first active resident title or the new Retry. Keep the outline clear of sticky navigation
after reflow. If the result is taller than the available space, reveal its start. Leave
background reads alone and respect intervening navigation, scrolling and focus changes.

## Responsive presentation

Desktop-only defects use scoped wide-screen rules. Preserve existing mobile order, spacing,
chart heights, wrapping, keyboard access and touch targets except for explicitly requested
switches, disclosures, copy and logo-adjacent text alignment. Do not alter unrelated form grids.

Dashboard Configuration's desktop fields use two columns within their existing independent forms;
capability/help/save regions may span the field row. Add / Remove Terrarium panels use equal desktop
columns and stack consistently when narrow. A hidden panel stays hidden and does not reserve an
empty column. Destructive distinction, Preserve data default and dirty confirmations are unchanged.

Keep header/nav widths and page-centered copy. On desktop, align both the outer navigation panel
and the tab strip with the header edges. Paint the measured gap and header with the opaque theme
canvas, leaving tab focus outlines clear. Beside-logo equal wings are default; when enlarged
text crowds a narrow header, center the mark above full-width copy. Date stays full-width below.
Shrink 72–88px mark/slot only where needed; compact phone emoji/caret/insets, not text or 44px targets.
No status/empty date row; retain name access, picker, measured sticky/short-screen reflow; no nudges.

All four Trends graphs occupy their own full-width rows. Insights occupy a separate full-width
responsive grid. Chart calculations, exclusions, gaps, controls, stable loading shells, timing tracks
and accessible summaries remain unchanged.

Filesystem-mtime captions use **File modified**, without the redundant not-capture-time suffix.
Retain the underlying timestamp basis and source/check clocks. Modification or upload time must
never be presented as a capture instant; missing capture/zone information stays explicit.

## Reports controls and comparison details

Timeframe is the first prominent control on the left; selected enclosure identity remains secondary.
Custom dates remain associated and reachable. Each of the eleven independently selectable sections
uses the native checkbox-based switch pattern, explicit label and existing boolean preference model.
Recovery acknowledgements remain ordinary confirmation checkboxes, not switches.

One native **Measurement details** disclosure per comparison card starts closed. Keep From/To dates,
primary values, difference and limited/unavailable comparison warnings visible. The disclosure holds
exact endpoint bounds, coverage, supported/total durations, sample counts and comparable/expected
date/window counts. Preserve single-endpoint and unavailable states; no DTO or Markdown is removed.

No idle generation-duration or remaining-time estimate is shown. Remove its element, accessibility
reference and unused estimate calculation paths. Factual elapsed time, honest server-confirmed
progress, save precedence, request deadlines and manual recovery remain unchanged. This refinement
does not change report-progress polling.

## Overview trailing-24-hour selected-probe means

Mean mode displays **24 hrs Temperature Mean** and **24 hrs Humidity Mean** from the saved explicitly
chosen probe pairs. Named mode and All probes remain latest readings. Never temporarily display a
latest-reading cohort mean under a historical label or label a history summary Live probe.

Capture one server anchor `T` per calculation. The half-open interval is exactly
`[T - 86400000, T)`; selected header date and daylight-saving transitions do not change its elapsed
duration. Timezone is for source-date enumeration and display, not changing window length.

For each metric independently, build canonical gap-aware supported intervals for each selected probe.
Its mean is `sum(value * supported_ms) / sum(supported_ms)`. Average the finite positive-supported
probe means equally. Do not pool samples, pool probe-time weights, average rounded chart buckets,
extrapolate the last sample, bridge unsupported gaps or invent a coverage qualification threshold.

Missing members remain in expected count. Selected probe-time coverage is
`sum(probe_supported_ms) / (selected_probe_count * 86400000)`. Show contribution counts and incomplete
coverage; this is neither time with any probe nor time with every probe. A value with incomplete
support is partial, and no supported probe is unavailable rather than zero. Exact durations decide
completeness, not rounded percentages. Temperature and humidity contributors/coverage are independent.

Named extrema are the lowest/highest **selected-probe 24-hour means**, with saved order resolving
ties. They are not historical observation minima/maxima. Different probes may cover different hours;
expose that limitation. Preserve supplied historical exclusions and Overview physical limits rather
than inferring past faults from current offline state or broadening accepted values.

Fleet latest readings and camera evidence render without history acquisition. A deferred explicit-
enclosure summary read returns both metrics from one bounded acquisition. Reuse shared history
source selection and supported-interval helpers through injected ports. Preserve server/Pi/cache
provenance and trusted Demo isolation; history availability never establishes live-source health.

`GET /api/overview/sensor-summary?terrarium=<explicit-id>&selection=<summary-key>` is an authenticated
Owner/Keeper read, with a separately declared trusted Demo projection. The fleet mean selection
provides `summary_key`; clients cannot supply membership. The `overview-sensor-summary-v1` DTO carries
the enclosure/selection identity, method `equal_probe_supported_time_means`, source and actual window,
plus independent canonical-Celsius and `%RH` metrics, contribution/coverage details and probe-mean
extrema. Unexpected runtime failures remain redacted unavailability, not proof of an unknown enclosure.

Bind each result to trusted workspace/generation, enclosure, saved selection and request identity.
Unknown scopes, ambiguous recorded identities and stale selections fail closed. Bound concurrency,
queue, acquisition/processing deadlines and completed projection caching; coalesce matching work.
Cached results retain their actual window. Cancellation/timeout does not release actual source
capacity before work settles, and revoked work cannot publish or repopulate cache. A failed history
summary leaves latest readings, cameras, targets and other enclosures intact. No persistent rollup,
new polling timer, sensor migration or raw-history HTTP response is introduced.

Known valid producer/calibration transitions cut only the unsupported crossing hold; retain the
other supported segments. Missing legacy lineage alone does not exclude historical evidence.
Contradictory unit declarations at any applicable reading/row/descriptor level exclude that metric;
an empty or unrelated units object cannot mask them. Serialize the authoritative calculation interval,
not independently supplied history metadata, and do not reuse a cache window ending in the future
after a clock rollback. Source limits refuse oversized inputs before unbounded materialization and
never silently truncate the selected 24 hours. Ordinary Reports source deadlines remain unchanged.

Summary-only acquisition defaults are 32 MiB across the request, 100,000 rows and a 1 MiB raw cache
line. Pi counts top-level history-array elements before JSON materialization; cache counts physical
line attempts, including blank or malformed lines, before parsing. Canonical history counts projected
V2 rows and their serialized UTF-8 row-array bytes before appending each bounded page. That canonical
counter does not measure SQLite pages, descriptors or raw-event bytes; their existing independent
bounds remain. These are acquisition limits, not peak-memory guarantees or permission to truncate.

History uses one service-wide acquisition slot within the shared four-operation bound. A summary's
15-second default deadline includes queueing: dense fleets can therefore receive explicit unavailable
or pressure responses while latest cards remain usable. Do not promise simultaneous dense-cohort
completion, extend the interval, or release an unfinished source merely because a caller timed out.
The client uses three concurrent summary reads and its existing lifecycle, not another polling timer.

## Idle return and first-run eligibility

Automatic document reload becomes eligible only after **more than 12 hours** without trusted
interaction, including hidden wall-clock time, on a visible return. Exactly 12 hours does not qualify.
Trusted activity cancels a not-yet-started pending reload and its blocker-retry timer. Independent
drafts, dialogs, failed saves and active writes continue protecting the page. Clean eligible return
reloads once, removes only the date query parameter and preserves the rest of the URL.

This document-reload threshold is separate from Overview polling's existing idle policy, live-camera
inactivity and session security. Background requests do not count as interaction. Browser tab
eviction is not an app-controlled reload and requires separate physical-device observation.

The dashboard First-run checklist uses existing trusted installation registry/needs-setup authority.
Once an animal enclosure exists, retire the card and obsolete Settings shortcut, skip unnecessary
checklist reads, and fence delayed responses from resurrecting it. Reference-only/empty installations
retain mandatory guided setup; additions retain the Add Terrarium wizard. Setup Validation and source
warnings remain available and truthful. Do not mark failed checks complete or create a new persisted
completion marker. Scope/reset/restore/Demo transitions must not reuse stale eligibility.
