# Data Report

Feature-specific API and evidence contract for the retained Markdown Data Report download.
This extends [`DESIGN.md`](../../DESIGN.md) and follows the evidence language in
[`safety-confidence.md`](../safety-confidence.md).

## Timeframe selector and range details

- The [Reports workspace](reports-workspace.md) is the authoritative on-demand surface. Keep
  preset labels concise: `3 days`, `7 days`, `14 days`, `30 days` (default), `90 days`, and `1 year`;
  values are `3`, `7`, `14`, `30`, `90`, and `365`. Custom ranges accept up to 366 inclusive local dates.
- Do not place calendar or partial-date semantics in the option labels. Put a short explanation
  next to the select and associate it with `aria-describedby`.
- The nearby help states that the range uses installation-local calendar dates through download
  time and that the downloaded report carries the exact range, timezone, and partial-date details.
- The generated Markdown is the precise record: it names the report instant, installation
  timezone, inclusive local start and end dates, and whether the final date is partial. The UI's
  short `days` labels must not replace or weaken that report metadata.
- `#reports-timeframe-help` in `public/html/06-tab-report.html` provides the persistent explanation.
  The earlier identical help in Settings and the Overview modal was intentionally consolidated
  when those report controls moved to Reports; generated HTML still comes from ordered fragments.

## Retained API and scope

The legacy Owner-only `GET /api/context-dump?terrarium=<id>&timeframe=<3|7|14|30|90|365>` returns
`{ "markdown": "...", "period": { ... } }`. Reports adds explicitly scoped, Owner/Keeper-readable
`/api/reports` and `/api/reports/progress`; the legacy endpoint's permissions remain unchanged.
The implementation remains `createDiagnosticService().contextDump(tPaths, query)` through
`routes/diagnostic.js`; the legacy module name does not imply seasonal diagnosis. Missing or
unsupported timeframe values use 30. At exact installation-local midnight the last included date
is yesterday; otherwise today is partial through the report instant. The interval ends exclusively
at that instant and uses real elapsed time across DST.

Retained sections are current baseline/manual care context, free-text caretaker logs, and factual
sensor telemetry. The existing `baseline=false`, `logs=false`, and `telemetry=false` query switches
omit those sections; they are included by default. Unresolved resident context fails closed rather
than assigning records to a guessed current resident. Residentless context omits resident-specific
material without removing enclosure evidence.

EX-01 removes AI narratives, sighting summaries, observation-derived activity statistics, generated
report inclusion and target reconciliation. Old `stats`, `sightings`, or `reports` parameters do
not re-enable them. No provider is invoked. Existing range and granular selectors include targets,
schedules, residents, profiles, notes, weights, lengths, sensors, plants, cleanup crew and substrate.
The deterministic workspace exposes these selections without AI review and preserves the complete
current telemetry evidence without querying the Pi for events. The canonical
issue #609 exclusions, coverage, schedule-event calculations, and single-history-load contract below remain unchanged.

## Historical original-file archive

KA-06 retired the legacy Owner-only `GET /api/archive` and `GET /api/archive/download` routes and
the Settings → Data & Support catalogue UI. Both paths fail closed: unauthenticated requests receive
401 when Local Auth is enabled, non-Owner and Demo requests receive 403 at the preserved authorization
boundary, and authenticated Owner requests receive 404 because the routes are unmounted.

Existing raw `*-observations.jsonl`, legacy `*-report.json`, and `diagnostics/*.json` files on disk
remain untouched: they are never scanned, rewritten, deleted, or backfilled by the retirement.
Backup v1/v2 formats and candidate, whitespace, and encoding rules remain separately frozen in
[Backup and restore semantics](../backup-restore-semantics.md).

## Sensor evidence

- Telemetry is evidence for keeper review, not a safety verdict or veterinary conclusion. Keep
  source, latest/history status, measurement coverage, gaps, excluded readings, and unavailable
  sections visible; never turn missing telemetry into a reassuring result or silently bridge it.
- Report logical sensor series for the selected enclosure without assuming a fixed probe count or
  set of names. A probe remains usable under its recorded label when richer name or purpose
  metadata is unavailable; show that metadata as unavailable rather than inventing placement,
  purpose, or measurement meaning.
- Supported SHT31 probes are described generically as measuring local air temperature and relative
  humidity at the probe. A keeper label such as “Bask” does not make a reading a surface or
  basking-surface measurement.
- [Temperature and humidity drift](reports-workspace.md#temperature-and-humidity-drift) and
  [unexpected rapid changes](reports-workspace.md#rapid-changes) are part of the Reports workspace
  and its Markdown download. The legacy
  `GET /api/context-dump` download retains its existing sections.

## Daily consistency evidence

- Daily consistency appears only for the selected report period. Existing rolling, phase-band,
  warm-opportunity, humidity-threshold, and hourly-profile evidence remains separate.
- Per-probe summaries report lights-on minimum RH, lights-on hours below 80% RH, lights-on maximum
  air temperature, and lights-off minimum air temperature. Never infer a canopy, basking, upper,
  lower, or other role from a probe's name or free-text purpose.
- The enclosure-wide temperature comparison is a co-temporal cross-probe air-temperature spread,
  not a vertical gradient. It requires positive overlapping supported intervals from at least two
  enclosure probes and never interpolates, nearest-neighbor pairs, or bridges a telemetry gap.
- Use supported elapsed intervals and the saved lights schedule under the same retrospective
  disclosure as other phase evidence. Multiple, overlapping, overnight, partial-date, and DST
  intervals use actual elapsed time.
- Classify lights-on as a half-open interval: a timestamp at the start is lights-on and one at the
  exact end is lights-off. Point extrema and elapsed-duration phase evidence use this same rule.
- Consistency medians and ranges use complete installation-local dates with equal date weighting.
  Keep the final partial date in period-wide evidence, but exclude it from consistency summaries.
  Missing complete dates count as zero coverage and never as zero RH, temperature, or duration.
- Keep coverage and covered-date counts visible. Do not impose an unstated availability threshold
  or turn sparse evidence into a welfare conclusion.
- Preserve threshold-sensitive RH extrema and duration milliseconds without rounding during daily
  aggregation. Round only for presentation, ensuring a value below 80% never displays as exactly
  80% and a positive below-threshold duration never displays as zero.

## Exclusion and gap provenance

- Reading exclusions follow strict deterministic classification precedence: unparseable timestamp
  at source/report level, valid-time heater row, present target-series object with missing, null, or
  undefined metric (`missing_reading`), present non-numeric or non-finite metric (`non_finite`),
  physical range failure (`out_of_range`), and same-time duplicate or conflict.
- Wholly absent series and gap-only rows are not candidate readings and never count as missing.
- Each candidate reading receives exactly one primary exclusion reason.
- Excluded values do not contribute directly to point statistics, cadence, bands, thresholds,
  cross-probe spread, daily consistency, event analysis, or coverage. Equal duplicates retain one
  representative reading.
- An isolated excluded timestamp can lie inside a supported neighboring hold only when the interval
  between valid neighboring samples is within two observed cadences (<= 2x cadence) and crosses no
  instrumentation gap barrier.
- Heater active is a shared row exclusion (both temperature and relative humidity are omitted); all
  other categories are metric-independent. Derived dew point requires supported temperature and
  relative humidity at the same timestamp.
- Source exclusions without valid timestamps (such as unparseable timestamps from Pi or restored
  cache loaders) are report-level or load-level provenance shown separately and excluded from every
  per-window total.
- Instrumentation gap marker rows are reported separately as `coverage_gap_provenance` and represent
  unknown-duration source-declared barriers where historical readings are unavailable; intervals crossing
  them are not bridged.
- Unknown exclusion reason codes from source provenance are preserved, sorted alphabetically, and
  Markdown-escaped without assuming fixed categories.
- Duplicate or non-finite readings collapsed upstream before history ingestion cannot be quantified
  when source provenance does not supply them.

## Schedule-aligned environmental event evidence

- Build event evidence from the same already-loaded V2 history envelope, report instant,
  installation timezone, and baseline used by the rest of the Data Report. History is loaded exactly
  once; latest-reading availability remains independent from history and event evidence.
- Expand every current saved main-light, UVB, fog, mist/rain, and ventilation schedule with the
  canonical environment-event analysis API. Apply those current schedules retrospectively and state
  that historical schedule revisions are unavailable. Invalid schedules, no schedules, no events,
  no series, unsupported gaps, partial response horizons, and absent saved targets remain explicit.
- Construct temperature and RH response inputs with `buildMetricSeries`; do not reparse history,
  interpolate readings, or derive event evidence from rendered summaries. Dew point uses only the
  co-temporal intersection of supported air-temperature and RH intervals.
- Group output by report window, stable event signature, logical probe, and metric. Show scheduled and
  coverage-qualified counts, median baseline/first-60/full-120 coverage, and each statistic's own
  contributing `n`, along with the metric cadence used as timing uncertainty. For fewer than ten
  contributions show median plus minimum–maximum; at ten or more show median plus p10–p90. Preserve
  explicit unavailable, partial, gap, and confounded states. If the report instant arrives before a
  required first-60, full-120, active-cycle, rebound, recovery, threshold, offset, extrema, or target
  horizon is complete, label that evidence `report_truncated`; future time is not missing telemetry.
- Describe results only as schedule-aligned associations, not causation. A primary bundle with more
  than one occurrence is a compound/confounded sequence even without a separate neighboring bundle;
  horizon-confounded bundles retain the same label. Event and extremum timing has one observed metric
  cadence of uncertainty.
- SHT31 values are local air temperature and relative humidity, not surface temperature. Derived dew
  point describes supported air moisture only and says nothing about surface wetness or drying.
  Keeper-saved targets are targets, not safety thresholds, welfare findings, or care conclusions.
- Escape keeper-authored names and schedule diagnostics for Markdown, and use UTF-8 byte ordering for
  deterministic event signatures, probes, states, warnings, and output rows.
