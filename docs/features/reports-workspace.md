# Deterministic Reports workspace

Keeper AI's first delivery is an on-demand evidence workspace, not an AI or automated reporting
system. Reports must remain useful without a provider, camera, resident, or live sensor connection.
See [Data Report](data-report.md), [safety language](../safety-confidence.md),
[Keeper AI review](keeper-ai-review.md), and the [Keeper tracker](../projects/project-keeper-ai.md)
for retained calculation contracts, on-demand review, and scope.

## Frozen response and acquisition contract

`GET /api/reports?terrarium=<explicit-id>` accepts the existing Data Report range/section query
parameters and optional `reportId`. `GET /api/reports/progress?terrarium=<explicit-id>&reportId=<id>`
provides progress for that request. Both are authenticated Owner/Keeper read-only operations;
existing Owner-only context-dump, diagnostics, archive and backup permissions are unchanged.
Unknown explicit scopes fail closed. Trusted Demo requests use session-scoped synthetic evidence,
never real histories, Pi, provider calls or private roots.

The response has `contract_version: "keeper-report-v1"`, `scope: { id, name, kind }` (kind is
`enclosure` or `reference`), authoritative `period` from the existing range resolver,
`temperature_unit: "c" | "f"`, `sections`, optional `telemetry`, and exact `markdown`.

`sections` is an ordered array of all eleven section entries:
`targets`, `schedules`, `residents`, `profiles`, `notes`, `weights`, `lengths`, `sensors`,
`plants`, `cleanup_crew`, `substrate`.
Each entry contains `key`, `label`, `state`, `reason` (nullable), `records` (JSON-safe complete
allowlisted records, never a top-N sample), and `markdown` (complete presentation for that section).
States are `included`, `not_included`, `not_applicable`, `not_measured`, `empty`, `unavailable`,
or `partial`; reasons are bounded codes, never exception text or local paths.

`telemetry`, when selected, contains `summary` and `details`. Summary is a presentation projection
of existing calculations, not another calculator. Details retain the complete canonical evidence
windows, descriptors, latest/history statuses, safe diagnostic codes, source exclusions/gaps,
daily consistency and event-response evidence. Maps become JSON objects/arrays, not `{}`. Raw
history rows are not an HTTP detail surface. Measurements stay canonical Celsius/RH; presentation
follows `temperature_unit`. Existing duration/coverage and sample denominators remain visible.

One generation reads each needed source once, computes telemetry/event evidence once, and derives
the structured response and Markdown from the same model. Never parse rendered Markdown to recover
evidence. `buildSensorTelemetryMarkdown` and `contextDump` remain compatibility wrappers with
existing output/API semantics and injected override seams preserved. Reference reports are ambient
evidence, not animal-enclosure assessments; resident-only sections are explicitly not applicable.
Selected saved general keeper instructions remain enclosure context even for residentless/reference
scopes, under the existing profiles switch. Resident-linked profiles, sheets and overrides remain
not applicable there; retaining general instructions must not restore or guess resident context.
Manual generation retains one latest snapshot. [Weekly reports](weekly-reports.md) have a separate
per-scope history. On-demand AI review is ephemeral and specified in [Keeper AI review](keeper-ai-review.md).

## Workspace and navigation

Navigation order is Overview, Timeline, Trends, Reports, Settings. `tab-reports` is new;
the legacy `tab-report` alias still points to Overview. Manual generation follows the enclosure selected
in the header `terrarium` context. The separate weekly history selector includes reference zones. New links
do not emit `reportScope`. Conflicting or unknown explicit legacy scope stays visibly blocked until
explicitly resolved, never silently falling back to real default data. Header switching invalidates
old work/results; Back/Forward restores header-bound scope. A configured room reference is secondary
comparison context, not a second report enclosure. Backend reference compatibility remains intact.
Returning from System checks to a reference report opens that exact reference in Weekly reports.
Preserve an available selected week and keep the header and manual report on the active enclosure.
Do not substitute a different zone when the originating reference no longer exists.

The shared header day picker is hidden in Overview and Reports; Reports has its own range controls.
Timeline, Trends and Settings retain the day picker, date value, accessible name and URL date state.

The five-view navigation reflows rather than shrinking or splitting its labels. Normal text keeps
48px-high controls and `--text-sm` labels: the measured 320/330/340px layouts use two rows (3 + 2),
while 390/480/600px use one row of five. The existing narrow-screen breakpoint is 380px. At 320px
with 200% root text, navigation uses three rows (2 + 2 + 1); the measured content-driven height is
73.390625px and labels grow from 12.8px to 25.6px. Overview, Timeline, Reports and Settings share
this geometry. Every label remains a single whole word, all five icons remain visible, touch
targets remain at least 44px, and neither labels, the control panel nor the page overflow.

Reports has 3/7/14/30/90/365-day presets (30 default), custom dates
up to 366 inclusive civil dates, and the eleven section choices with existing per-scope preferences.
Overview report links open this workspace with the chosen scope without generating a report.
Move old report controls out of Settings and the Overview modal; preserve unrelated support,
backup, restore and recovery controls.

Stable IDs: `reports-form`, `reports-timeframe`, `reports-custom-range`, `reports-start-date`,
`reports-end-date`, `reports-sections`, `btn-generate-report`, `reports-status`, `reports-progress`,
`reports-error`, `reports-result`, `reports-metadata`, `reports-summary`, `btn-download-report`,
`btn-reload-report`, `reports-snapshot-status`.
Section controls use `chk-report-<key>` with underscores replaced by hyphens.

The form precedes useful server-derived summary cards and factual **What changed** evidence.
Retrospective schedule counts remain in complete Markdown, not the main summary. Saved
day/night and optional configured basking targets reuse the sensor-card layout: temperature/RH
headings and minimum/maximum values, side-by-side when space permits and stacked without horizontal
scrolling on mobile. A retained single `humidity` band applies to both phases unless an explicit
modern phase band is present; explicit null/partial modern bounds remain unconfigured rather than
being filled from another phase. Structured target Markdown follows the same interpretation.
Unconfigured values are explicit, not zero-filled. The tab ends after the climate/reference
**What changed** cards: saved configuration changes, section inventory, full-details disclosure and
inline Markdown viewer are absent, including their DOM construction. Full evidence remains in the
complete Markdown download, including all returned probes/windows/events and unknown exclusion
codes. Download uses the completed snapshot's exact Markdown and metadata, without regeneration.

## Lifecycle ports

The Reports feature exports `init(ctx)`, `bindReports(ctx, ports, { signal })`,
`enterReports(ctx, { scopeId })`, and `invalidateReports(ctx, { reason })`. State belongs to
`ctx.state.reportsView`. Frozen callable ports are:

- `requestReport({ scopeId, range, sections, reportId, signal })`: POST `/api/reports` and decode the
  latest-report envelope. The compatibility GET remains a read-only generation operation.
- `requestLatestReport({ scopeId, signal })`: retrieve `/api/reports/latest`, without generation.
- `requestReportProgress({ scopeId, reportId, signal })`: query `/api/reports/progress`.
- `syncReportsScopeToUrl(scopeId)` and `getActiveTabId()`.

The parent supplies registry/active-enclosure state and shared modal/toast/form helpers through
normal context dependencies. Scope, trusted workspace or evidence-epoch changes invalidate foreign
results and abort active browser work. Draft control changes do not relabel an existing snapshot;
its original selection and date remain explicit. Tab exit releases progress/deadline timers and the
unload guard. Request generation identity protects success, error, progress and cleanup against
A-to-B-to-A races. No automatic generation or retry. Client deadline is at most 20 minutes,
including response decoding. One concise visible/live progress message stays inside the card, with
the timelapse visual language and a plain percentage. The v2 DTO exposes three visible phases:
`acquisition` (0–80%), `calculation` (80–92%) and `assembly` (92–99%); internal records, formatting
and saving work map into assembly. Only durable saved publication reaches 100%. Cumulative `pct`
never decreases between stages. `step`/`total_steps` are 1/3, 2/3 and 3/3. The optional
`cursor_date` is a real civil date from the active scan, never a row-count or synthetic cursor.
Acquisition percentage uses the whole selected civil-date range, not an individual chunk.

The Pi V5 endpoint returns one unpaginated array, so report-progress reads use bounded, sequential,
local-midnight half-open `[start,end)` chunks (at most 30), preserving the widened overall first and
final boundaries byte-for-byte. Non-progress history callers retain the original single request.
Enclosure and reference scans advance together; a reference failure discards partial reference rows
without stopping enclosure acquisition. Each actual chunk yields before the next one. Keep row/work
counts and implementation details out of keeper-facing progress. Before the first valid server
receipt, show **Preparing report…** and honest indeterminate activity without inventing a percentage.
Thereafter show
the server-owned cumulative percentage directly, monotonically within that request; do not rebase it
to a waiting floor or animate it with local timing. Never fabricate a cursor or measurement-coverage
claim. Capture the request range so draft edits cannot change its cursor bounds.
Map acquisition receipts to reviewed local copy: **Reading retained evidence** and **Reading latest
sensor readings…** use the latest-reading label; the range-aware **Querying N days of sensor
history…** remains the query label; **Reference acquisition…**, its completion receipt, and the
recognized enclosure/reference history-through-date receipts use **Reading enclosure history**.
Confirmed history work wins over delayed latest-reading text, including equal-percentage receipts;
lower-percentage receipts cannot relabel progress. Never render receipt action text or derive a date
from it: only a calendar-valid `cursor_date` may appear, range-checked when request bounds are known.
A valid cursor confirms history work even for an unknown action; otherwise use the phase fallback.

Structured generation cooperatively yields during bounded batches of post-fetch history
normalization/filtering and telemetry inventory, window, daily-consistency, and event-response scans,
as well as between completed metric substeps and climate/reference comparison rows, so read-only
progress GETs can be served. These scheduling checkpoints do not complete work or advance the
percentage; synchronous compatibility APIs retain their existing results and behavior.

No idle generation-duration or remaining-time estimate is shown. Keep factual elapsed time during
generation, never an active remaining-time estimate or “Still working…” timer copy. Section switches,
Timeframe prominence and collapsed measurement metadata follow the
[UI feedback refinements](ui-feedback-refinements.md#reports-controls-and-comparison-details). Display
100% only after a matching durable save and keep the completed state visible briefly before hiding
the progress panel. A transient passive progress-GET failure silently retains the last confirmed
phase, percentage and cursor; no passive “Report status unavailable” warning is shown. Progress and
latest-report GETs are read-only and independently single-flight per operation family, with bounded checks and
the existing longer manual/latest-inclusive reconciliation budget. They never duplicate, abort or
retry the generation POST. Manual saved-report recovery failures remain actionable. Request identity,
scope, authorization, cleanup and the 20-minute client deadline remain.

After a latest-inclusive check validates current generating progress, it paints that receipt before
waiting for the optional latest-report body and releases the progress flight. Later bounded progress
reads continue while that body is held; they never duplicate the latest read. Passive foreground and
entry observation do not upgrade active generation into an unnecessary latest download. Explicit
manual checks still join an existing progress read and retain their original longer deadline.
A latest-read failure does not discard confirmed progress; the matching validated saved snapshot
still takes precedence, and only that durable match reaches 100%.

A mismatched or absent latest body whose read started before the first matching saved receipt cannot
establish supersession. After it settles, perform one fresh latest read after that receipt within
the existing check deadline. Matching first bodies may confirm immediately. Repeated saved receipts
do not extend deadlines or create repeated reads. Native HTTP and browser regressions establish
24% → 58% with a real cursor → 86% before latest EOF, post-save read ordering, saved precedence,
failure retention, manual joining and cancellation of both flights. The
[execution contract](reports-execution.md) defines the independent backend liveness evidence.

Use short action/status copy such as **Preparing report…** and **Checking saved report…** while
preserving concise actionable uncertainty/acknowledgement warnings. Errors use static reviewed copy
and a bounded endpoint/method/status/code allowlist, never raw server text or the last polled stage as
a cause. Exact `{error, code}` bodies are limited to 4096 bytes.
Known compilation (`REPORT_GENERATION_FAILED`), server pre-save validation
(`REPORT_VALIDATION_FAILED`), saved-context and definite storage failures remain distinct; supported
ranges must not depend on asking keepers to remove sections or shorten dates. Support codes are allowlisted and
wrap within the existing alert. Unknown POST outcomes, network/decode loss, rejected successful
responses and the browser deadline trigger read-only reconciliation, never claiming the saved slot
was preserved. Keep pending-attempt identity separate from draft/busy/displayed snapshot. Exact v2
progress uses `keeper-report-progress-v2`, accepted scope and `report_id`, with generating/saved/
failed/uncertain/unknown states. Only matching validated latest identity confirms a recovered save;
old/absent/legacy results do not. Keep **Check saved report** usable independently of the original
request. Draft edits cannot clear uncertainty. Failed checks remain retryable GETs; a successfully
checked unknown outcome needs explicit acknowledgment before another manual attempt. No automatic
POST or retry. Passive observation and foreground/entry checks never disable **Check saved report**.
A manual activation joins/upgrades an existing bounded progress read and claims the single latest
flight without duplicating either GET family or issuing another POST; only that explicit check owns the
disabled checking state. Returning to Reports after a failed/malformed passive check retains a
visible, static unconfirmed-outcome explanation outside any hidden progress panel and a usable check
action. Pending observation/checks continue during optional AI review; ordinary saved-slot
hydration retains its pinned-review guard. See the [save-outcome contract](reports-latest-snapshot.md#publication-and-failures).

## Presentation and acceptance

Use forest/glass tokens, shared form/button primitives, one primary Generate/Retry action, native
checkbox-based section switches/selects/details, visible focus and localized scrolling for wide tables.
Keep mobile controls reachable at 320px. Errors are persistent and sanitized. Summary values never
substitute zero for missing measurements. Capability absence, empty records, failed reads,
not-applicable sections, deselection, partial coverage and truncated periods remain distinct.

Persistent copy: “Monitoring support, not veterinary advice.” Repeated explanatory caveats move to
one keyboard/touch-accessible information disclosure per relevant context, not hover-only help.
Missing, partial and unavailable states stay visible beside values. Normally use at most one decimal
without unnecessary trailing zeros, integer counts and readable durations; preserve threshold
direction and small nonzero amounts/signs instead of rounding them away. UI and Markdown use
matching presentation while calculations stay unrounded. Retain schedule-retrospection/association
disclosures and local-air measurement limits in context.
No absence, diagnosis, normal/safe-range, causation or surface-wetness claims.

Acceptance requires model/Markdown parity, one history acquisition, arbitrary/reference scopes,
Owner/Keeper/Demo authorization and isolation, complete download, source-byte preservation, DST and
partial-date correctness, stale callbacks, timeout/retry cleanup, same-evidence download, navigation,
keyboard/mobile and intentional visuals. Run focused Jest/Vitest and structural checks while
iterating, then the repository's exact integrated `npm run ci:all` gate and independent review.

## Factual changes DTO (Owner-approved refinement)

The [latest-snapshot contract](reports-latest-snapshot.md) owns persistence and restoration. Limited
comparison windows add `comparison_basis`, `coverage_limited`, `limitations` and
`supported_window_count`; endpoints add `start_ms`, `end_ms` and `partial_date`. Old responses may
omit these additions. Prefer complete supported dates; if fewer than two exist, use supported
installation-local date windows clipped to the authoritative report interval, including partial
dates. Keep actual measurement support and interval bounds visible. A single window retains its
value but has no delta. Partial measurement coverage and a shorter recorded span require visible
qualification even when calendar dates are complete. Recorded lineage rules below still apply.

Optional `report.changes` is additive within `keeper-report-v1`; absence means the enhancement is
unavailable, not unchanged. A supplied malformed enhancement rejects the whole response rather
than publishing inconsistent UI/Markdown; old responses without it remain valid. Keep existing
eleven sections, telemetry, compatibility wrappers and
full details. Containers `climate`, `reference`, and `configuration` carry `status` and a nullable
bounded `reason`; climate/reference have `comparisons`, configuration has `events` and `provenance`.
Container states are `available`, `partial`, `unavailable`, `not_measured` or `not_included`;
configuration may additionally be `empty`. Comparison rows are `available` or `unavailable`, with
null delta when unavailable. Reference carries registered `source_id` and optional `source_name`.

Each comparison row carries `series_id`, `name`, `metric`, canonical `unit`/`delta_unit`,
`continuity`, expected/comparable complete-date counts, `from`, `to` and `delta`. Available rows use
`continuity: continuous`; unknown or changed recorded provenance stays unavailable. Endpoints contain
`date`, unrounded `value`, contributing `n`, `supported_ms`, actual `duration_ms` and `coverage_pct`.
Temperature is `temp_c` with units `C`; RH is `humidity_pct` with unit `%RH` and delta unit
`percentage_points`. Display follows the report's temperature preference; Fahrenheit deltas never
use the absolute-temperature offset. Never serialize raw samples, producer credentials or local paths.

- Use canonical `buildMetricSeries` and `measureSupportedWindow` to calculate unrounded
  **supported-time mean**, not rounded point statistics or rendered Markdown. Compare each metric's
  earliest/latest complete installation-local dates with positive supported duration and finite mean
  when at least two qualify. Complete means calendar-complete, not fully measured. Otherwise use the
  limited-window fallback above, including clipped partial dates with explicit bounds and coverage.
  Final partial dates are excluded only from complete-date comparisons; preserve DST boundaries.
- Fewer than two supported windows has no delta; unavailable cadence/support or missing recorded
  continuity provenance stays unavailable. Known producer/calibration discontinuity is
  `series_changed`; never invent continuity, impose a hidden coverage cutoff or bridge gaps.
  Different covered hours remain
  an explicit comparison limitation, not proof of trend, causation or animal welfare.
  Continuity and contributing `n` follow the actual supported intervals, including readings carried
  from the prior date. Retain per-metric provenance internally; never overwrite temperature lineage
  with humidity lineage or infer a missing calibration identity from a current snapshot.
- Resolve the exact configured, registered, authorized room source. Reuse ambient history/load
  metadata from the existing acquisition; read another source only when genuinely required and not
  already acquired. Never retry empty/failed evidence via another source or guess a zone/setpoint.
  Latest and historical room readers share one resolved identity before acquisition. Trusted Demo
  scope overrides even a supplied real-workspace reference context. Unknown or failed reference
  configuration never authorizes a default room query; opting out skips ambient cache/history reads.
- Project the already-read `enclosure_change_log` using valid timestamps in the exact half-open
  interval `[period.startMs, period.endMs)`. Validate public logical `field`, `category`, `action`,
  timestamp and safe old/new values; distinguish recorded null/unset from missing properties.
  Honor selected-section boundaries and sanitize both structured and Markdown outputs. Include all
  retained eligible events without a report-only top-N cut; legacy compatibility output is preserved.
  Allowlisted roots/categories/actions follow the existing writer schema; unknown or sensitive
  entries are excluded with provenance `excluded_count`. Strict calendar-valid ISO timestamps with
  offsets are normalized; numbers, loose formats and rolled-over dates are invalid.
  The public change projection additionally validates the complete logical field and value shape,
  not just its root. Its closed contract follows the saved hardware fields, named inventory groups
  and schedule timer fields; arbitrary nested care fields do not become public hardware evidence.
  A known field with an undocumented nested shape, credential/connection string or filesystem
  locator is withheld in full before any summary/display is built. Unknown fields are excluded.
  Array additions/removals can contain one validated item at the collection path, matching the
  existing writer. This projection never rewrites, normalizes or drops source ledger bytes.
  Optional `old_value_state`/`new_value_state` distinguish `recorded`, `unset`, `unavailable` and
  `withheld`; sanitization must not invent a recorded null. Optional safe `old_display`/`new_display`
  strings are produced from validated logical fields in the report's units, then used unchanged and
  escaped in UI and Markdown. State takes precedence over a display hint. Canonical values remain.
- Provenance names source `enclosure_change_log`, retention limit **100**, retained count,
  invalid-timestamp count and unknown historic completeness. Empty means no retained configuration
  changes recorded in this range, not proof that nothing changed. Saved edits do not establish
  equipment execution or impact. These events remain in the download, not the simplified UI.
  No history rewriting, retention expansion or AI.

## Temperature and humidity drift

For ranges of 30 days or more, compare each probe's early and late medians of daily supported-time
means. Use the first and last thirds of the complete local dates, with one vote per eligible date.
A day contributes when at least 70% of the applicable phase is covered. Each third needs at least
five days and at least half its dates. The recorded probe and calibration must be continuous
across the comparison. A shift between medians describes the two periods and can include a step
change.

With a usable lighting schedule, compare day with day and night with night and show the currently
saved phase targets. With no usable phase schedule, compare full local days and omit phase targets.
Honor the Targets section selection and keep enclosure targets off reference-zone reports.
The schedule and targets describe the configuration at generation. The comparison may help a
keeper decide which settings to review. Target excursion evidence retains its existing rules.

## Rapid changes

On-demand Reports highlight unexpectedly large rises and drops in local air temperature and relative humidity
when **Sensors** is included. The report uses that scope's selected-period metric series from the
existing history read. Reference-zone reports use their own probes. A scope with ordinary room
reference comparisons evaluates its enclosure probes here. The calculation is independent of
latest readings and Keeper AI. Saved targets remain separate from the rapid-change calculation.

- Each candidate spans at most **40 elapsed minutes** and contains at least **three distinct
  qualified readings**, including both endpoints. The endpoints must fall within the half-open
  report interval `[startMs, endMs)`. Carry-in and end-boundary readings support other telemetry
  calculations on their existing terms. The threshold is a magnitude of **2 °C** for temperature
  or **10 relative-humidity percentage points**, inclusive with a `1e-9` numerical tolerance.
- Adjacent samples require a canonical supported interval, which uses at most twice the observed
  median cadence. Rapid changes additionally cap spacing at **20 minutes** so a missed sample
  at the standard 15-minute saved cadence breaks the comparison. Recorded instrumentation gaps
  split runs, including at an endpoint. Canonical cadence needs at least three positive intervals
  and a median from one minute through two hours.
- Evaluate each logical probe and metric separately. A comparable run requires the same recorded
  producer and calibration revision. Changes, unknown identity, and conflicting lineage split the
  run. Canonical exclusions still apply. An isolated rejected reading can be skipped when the
  neighboring supported interval and recorded continuity both allow it. Only qualified readings
  count toward evidence.
- For each eligible end reading, compare with the lowest eligible start for a rise and highest
  eligible start for a drop. Among equal start values use the most recent. For each direction,
  merge candidate windows that overlap for positive elapsed time within a run. Keep the largest
  measured change, then the shortest span and earliest match on ties. A rise and drop can overlap.
  Findings are shown in start-time order.
- Compare each candidate with up to 28 earlier dates in the selected interval. Require at least
  eight comparable dates on the same recorded probe and calibration. Control windows match the
  local endpoint times and elapsed span within five minutes and require at least three readings.
  Choose the valid pair with the smallest total endpoint timing error, breaking ties by earlier
  start and then earlier end. Unavailable schedule context leaves candidates unclassified.
  The candidate and control must each fit on a single 24-hour local date. Match occurrences in
  the window and the preceding 40 minutes using the currently saved equipment schedules. When a
  schedule edit is recorded, both windows and the preceding context must follow the latest
  recorded edit. Schedule timing cannot establish equipment operation or cause.
- Highlight only swings that exceed the directional 90th percentile of those controls by at least
  1 °C or 5 RH percentage points. The report shows the baseline bound and number of days. It
  distinguishes candidates with insufficient comparable history from assessed changes. Evaluated
  coverage measures the recorded time available to find rapid candidates.
- A typical swing that crosses a saved target still belongs in the existing target excursion
  evidence. A move can independently be both unexpected and outside target.

The additive `telemetry.details.rapid_changes` field uses `report-rapid-changes-v2` for new reports.
Each metric carries evaluated coverage, drift comparisons, the counts of rapid candidates and
compared candidates, and the unexpected findings. The `insufficient_history` state means there
were rapid candidates and none had enough comparable prior days. Findings include measured
endpoints, elapsed time, signed delta, reading count, and the baseline. Temperature stays canonical in Celsius.
Display and Markdown use the snapshot's temperature preference and UTC timestamps for rapid
events. RH differences use percentage points. Older snapshots may contain v1 or omit the field.
Older snapshots retain their original presentation and download. The Reports workspace opens findings by metric in a native disclosure and loads
additional rows locally in groups of 50. Markdown lists every finding in the snapshot.
