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

Longer ranges include each daily, weekly or monthly interval in the installation calendar, with
the first and last intervals clipped to the requested window. Missing values stay null. Percentages
count only finite readings with a comparable saved range and show their bucket count. The same
unrounded Celsius values determine the result in either display unit. A real zero is a value;
a blank or incomplete target contributes no band, percentage or axis bound. Missing day or night
humidity fields inherit an older single range. A cleared field stays empty across sibling edits,
report downloads, climate drift and Fleet Review. With one complete target, Trends keeps its
single-band chart rule. Fleet Review checks only the configured period when its schedule is known.

Weekly and monthly comparison intervals use the same offsets in civil days from the start of
the comparison window as their primary intervals. For example, a Sunday boundary shifts to
Saturday when comparing with the previous day. A skipped civil date inside a week or month
does not move a later boundary. If a required boundary falls on a skipped date, only the
comparison becomes unavailable. Tooltips show the actual start and exclusive end of each
aggregate in installation time, including clipped intervals.

For temperature and humidity, Trends allows `1e-9` at inclusive range boundaries to account for
floating-point arithmetic. Differences smaller than this display as zero in summaries. A difference
of `0.00001` remains visible. Display formatting never changes the measurements in downloads.

The primary period loads first. A comparison gets up to ten seconds within the first 24 seconds
of the server request. A missing, unavailable or mismatched comparison leaves the current plots
available with one comparison notice. An unused cache cannot label live readings partial. If live
enclosure readings use a restored Room Reference, the notice identifies that source separately.
Charts and downloads resolve the registered reference once per request. An offline reference uses
its own retained history. An absent or unreadable registration leaves the room comparison unavailable.
Demo requests never read the live registry for a reference. Coverage fields for an unused cache are
omitted from live Trends results. The shared history reader retains its inventory fields for Reports.

If a registered Room Reference fails to respond while the enclosure is live, Trends may use the
reference's own readable cache. A successful empty response stays empty. A damaged reference cache
cannot supply room differences. Partial reference coverage is shown on the room plot and attributed
to its period, independently of the enclosure's coverage. The same rules apply to downloads.

A shared outage has one recovery action. A failed chart leaves the other plots available. Selecting
`2y` explains the one-year limit, clears stale evidence and disables download until a supported
range loads. Leaving Trends cancels pending work. Clock labels follow the selected clock format;
touch users can dismiss a tooltip without switching views.
After a refresh, keyboard focus returns to the matching series switch, summary or group button.
If a switch disappears, focus returns to the Series summary. If the plot disappears, focus returns
to the active range. Moving focus to another control during the refresh takes precedence.

The [CSV and JSON downloads](trends-export.md) reuse the primary window and its original anchor.
Overview and Reports retain their separate calculation contracts. An explicitly selected date
remains pinned; this correction does not add automatic date-picker rollover.
