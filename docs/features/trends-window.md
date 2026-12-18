# Trends window semantics

Sensor Trends uses the v2 sensor-telemetry window as the authority for data, comparisons and
environmental timing. The browser captures one request-time `as_of` instant `T`; the installation
timezone determines the civil date at that instant. The server must not substitute a later clock
read when resolving related requests.

## Current and historical dates

- For `1d` (including the `24h` alias), an omitted date or a selected date equal to the installation's
  civil date at `T` means exactly `[T - 86400000, T)`, with `mode: rolling_24h` and `is_rolling: true`.
- Explicitly selecting today has the same behavior as omitting the date. The browser normally sends
  an explicit date, so omitted-date handling alone does not establish the UI behavior.
- Other valid selected dates retain calendar-day behavior: local midnight to the next local midnight.
  Historical daylight-saving days may therefore span 23, 25 or fractional hours. Invalid or skipped
  dates remain invalid; explicit future-date behavior and longer ranges are unchanged.
- Rolling windows always span 24 elapsed hours, even across daylight-saving transitions. Hourly
  buckets start at the exact window start, without rounding away the anchor's minutes or seconds.
- Source acquisition uses all intersecting civil dates, which can include three dates around a short
  daylight-saving day. Filtering includes the start and excludes the end, regardless of source.

## Display and comparisons

The existing `24h` chip and **Trailing 24 hours** metadata identify rolling views; historical views
say **Calendar day**. Date-transition labels, repeated-hour UTC offsets and full-date tooltips must
remain readable. A full window does not guarantee full data coverage: preserve null gaps, source
provenance, unavailable states and independent series controls. Never fill missing readings with
zeroes, bridge gaps or manufacture observations.

Comparisons reuse canonical rolling-window shifts and elapsed bucket offsets, not a separately
resolved historical calendar day. Environmental events use the same anchor and window identity;
overnight occurrences are clipped to that window. Target bands retain local day/night semantics.

No new polling timer, chart layout, persistence migration or legacy endpoint behavior is introduced.
The [CSV and JSON downloads](trends-export.md) reuse the primary window and its original anchor.
Overview and Reports retain their separate calculation contracts. An explicitly selected date
remains pinned; this correction does not add automatic date-picker rollover.
