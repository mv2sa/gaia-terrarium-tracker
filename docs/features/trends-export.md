# Trends telemetry downloads

Choose CSV or JSON in Trends and select **Download**. Both formats include every sensor series
for the [primary window](trends-window.md), including series hidden in the chart. Comparison
periods, targets, schedules and resident data are outside the download. Measurements describe
the instruments, not animal welfare. The server reads history again at download time: a late
reading can appear, but the window does not move.

**Compatibility:** Sensor API v2 and download v1 retain their version numbers. A longer window can
contain intervals with no readings, and means can have more than two decimal places. Count samples
using `samples` on enclosure rows. Use `is_gap` for a missing CSV measurement pair and JSON `null`
for individual missing values. Round only for display. CSV now has 43 columns. The first 39 keep
their positions, followed by four Room Reference fields. Readers that require exactly 39 columns
should accept the extra fields or look up columns by header.

## Request

`GET /api/sensor-trends/export` requires one of each query parameter:

- `terrarium`: exact registered enclosure ID or the authenticated Demo workspace's own ID.
- `format`: `csv` or `json`.
- `range`: `1d` (alias `24h`), `7d`, `30d`, `90d` or `1y`. Maximum 366 days.
- `date`: installation civil date (`YYYY-MM-DD`).
- `as_of`: the original chart request's ISO timestamp with timezone.

The read is available to active Owners and Keepers, respects Local Auth-disabled development
mode, and only uses synthetic configuration and telemetry in Demo Mode. The Room Reference
is context, never a primary enclosure. Attachments are private and must not be cached.
Malformed queries and reference zones return 400, missing sessions 401, denied access 403,
unresolved IDs 404, unavailable telemetry 409 and acquisition failures 503. Unexpected failures
return 500. Errors are JSON without attachments.

The controls wait for chart publication. Refreshing, unsupported, empty and failed views cannot
start a download. Partial coverage remains exportable. A change of view invalidates pending
results. Errors appear beside the action and a new attempt is possible without refreshing charts.

## JSON v1

`schema: gaia-sensor-trends`, `version: 1`, `terrarium_id`, `units` (`temperature: c`,
`display_temperature: c` or `f`, `humidity: percent`) and `telemetry` (the complete public
`sensor-telemetry-v2` primary response). This preserves the window identity, civil dates,
probe descriptors, samples, nulls, source and exclusion metadata even for an empty window.

## CSV columns in order

1. `terrarium_id`, `range`, `aggregation`, `display_temperature_unit` identify the selection.
2. `window_id`, `window_mode`, `timezone`, `anchor_at`, `window_start_at`, `window_end_at`
   describe the inclusive start and exclusive end.
3. `bucket_label`, `bucket_start_at`, `bucket_end_at`, `local_date`, `local_time`, `utc_offset`,
   `repeated_hour` preserve available slot detail, including repeated local hours.
4. `row_type`, `series_id`, `recorded_label`, `series_name`, `purpose` identify the enclosure
   row and subsequent probe rows in canonical series order for each bucket.
5. `temp_c`, `humidity_pct`, `temp_gradient_c`, `humidity_spread_pct`, `ambient_temp_delta_c`,
   `ambient_humidity_delta_pct` are canonical Celsius and relative humidity measurements.
   Gradients, spreads and room deltas are enclosure-only. Humidity differences are percentage points.
6. `samples` is the enclosure bucket count of samples. `is_gap` means both measurements for
   this row are absent. It does not identify a cause.
7. `source_policy`, `ambient_available`, `cache_partial`, `cache_days`, `cache_expected_days`,
   `total_rows`, `usable_rows`, `heater_rows_excluded`, `fault_values_dropped` are repeated
   **window** context; do not sum them across rows.
8. `ambient_source`, `ambient_cache_partial`, `ambient_cache_days`, `ambient_cache_expected_days`
   give the Room Reference's source and coverage separately. Day counts apply only when using
   restored reference history. An unavailable reference leaves room differences blank in CSV
   and null in JSON, even if a damaged file contains some readable rows.

CSV is UTF-8 with CRLF records. Text is quoted, embedded quotes doubled, and formula-like
prefixes escaped with an apostrophe. Negative numbers and real zeroes remain numeric.
Missing or excluded measurements and unavailable fields are blank. Empty hourly slots and missing
calendar intervals in longer windows stay in the same order as the chart. No readings are
interpolated. A window with no buckets produces a header alone; use JSON for its metadata.
