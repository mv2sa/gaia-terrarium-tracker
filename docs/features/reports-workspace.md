# Deterministic Reports workspace

Keeper AI's first delivery is an on-demand evidence workspace, not an AI or automated reporting
system. Reports must remain useful without a provider, camera, resident, or live sensor connection.
See [Data Report](data-report.md), [safety language](../safety-confidence.md), and the
[Keeper tracker](../projects/project-keeper-ai.md) for retained calculation contracts and scope.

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
No report persistence, source writes, jobs, retention, AI, fleet triage or archive retirement.

## Workspace and navigation

Navigation order is Overview, Timeline, Trends, Reports, Settings. `tab-reports` is new;
the legacy `tab-report` alias still points to Overview. `reportScope` is a separate URL parameter
active only in Reports; the header `terrarium` context is not changed by selecting a reference zone.
Without an explicit report scope, use the current header enclosure. Unknown explicit report scope
remains visible and blocks generation; Back/Forward restores Reports scope.

The shared header day picker is hidden in Overview and Reports; Reports has its own range controls.
Timeline, Trends and Settings retain the day picker, date value, accessible name and URL date state.

The five-view navigation reflows rather than shrinking or splitting its labels. Normal text keeps
48px-high controls and `--text-sm` labels: the measured 320/330/340px layouts use two rows (3 + 2),
while 390/480/600px use one row of five. The existing narrow-screen breakpoint is 380px. At 320px
with 200% root text, navigation uses three rows (2 + 2 + 1); the measured content-driven height is
73.390625px and labels grow from 12.8px to 25.6px. Overview, Timeline, Reports and Settings share
this geometry. Every label remains a single whole word, all five icons remain visible, touch
targets remain at least 44px, and neither labels, the control panel nor the page overflow.

Reports has a native grouped scope selector, 3/7/14/30/90/365-day presets (30 default), custom dates
up to 366 inclusive civil dates, and the eleven section choices with existing per-scope preferences.
Overview report links open this workspace with the chosen scope without generating a report.
Move old report controls out of Settings and the Overview modal; preserve unrelated support,
historical archive, backup, restore and recovery controls.

Stable IDs: `reports-form`, `reports-scope`, `reports-timeframe`, `reports-custom-range`,
`reports-start-date`, `reports-end-date`, `reports-sections`, `btn-generate-report`, `reports-status`,
`reports-progress`, `reports-error`, `reports-result`, `reports-metadata`, `reports-summary`,
`btn-download-report`, `reports-details`, `reports-details-content`, `reports-markdown`.
Section controls use `chk-report-<key>` with underscores replaced by hyphens.

The form precedes useful server-derived summary cards; full evidence is available in a collapsed
native disclosure with all records/tables, including every returned probe/window/event and unknown
exclusion code. Complete escaped Markdown is available in a nested disclosure. Download uses that
completed response's exact Markdown and metadata, with no second generation request.

## Lifecycle ports

The Reports feature exports `init(ctx)`, `bindReports(ctx, ports, { signal })`,
`enterReports(ctx, { scopeId })`, and `invalidateReports(ctx, { reason })`. State belongs to
`ctx.state.reportsView`. Frozen callable ports are:

- `requestReport({ scopeId, range, sections, reportId, signal })`: query `/api/reports` and decode JSON.
- `requestReportProgress({ scopeId, reportId, signal })`: query `/api/reports/progress`.
- `syncReportsScopeToUrl(scopeId)` and `getActiveTabId()`.

The parent supplies registry/active-enclosure state and shared modal/toast/form helpers through
normal context dependencies. Changing any controls, scope, trusted workspace or evidence epoch
invalidates the result and aborts active work. Tab exit releases progress/deadline timers and the
unload guard. Request generation identity protects success, error, progress and cleanup against
A-to-B-to-A races. No automatic generation or retry. Client deadline is at most 20 minutes,
including response decoding. Progress starts indeterminate and uses real server stages, not an ETA.

## Presentation and acceptance

Use forest/glass tokens, shared form/button primitives, one primary Generate/Retry action, native
checkboxes/selects/details, visible focus and localized horizontal scrolling for wide tables.
Keep mobile controls reachable at 320px. Errors are persistent and sanitized. Summary values never
substitute zero for missing measurements. Capability absence, empty records, failed reads,
not-applicable sections, deselection, partial coverage and truncated periods remain distinct.

Persistent copy: “Monitoring support, not veterinary advice. Missing evidence is not a welfare
assessment.” Retain schedule-retrospection/association disclosures and local-air measurement limits.
No absence, diagnosis, normal/safe-range, causation or surface-wetness claims.

Acceptance requires model/Markdown parity, one history acquisition, arbitrary/reference scopes,
Owner/Keeper/Demo authorization and isolation, complete details, source-byte preservation, DST and
partial-date correctness, stale callbacks, timeout/retry cleanup, same-evidence download, navigation,
keyboard/mobile and intentional visuals. Run focused Jest/Vitest and structural checks while
iterating, then the repository's exact integrated `npm run ci:all` gate and independent review.
