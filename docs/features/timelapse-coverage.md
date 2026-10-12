# Timelapse coverage — #917 contract

Timelapse selection remains enclosure-scoped and read-only. Blank ranges select all currently
available owned source photos, subject to the selected mode and quality rules. A render snapshots
its source selection; files arriving later are candidates for a subsequent render.

## Camera clock and range

Dates and clock minutes are inclusive. A clock window applies independently every day in the date
range, not just at its two endpoints. Range inputs use the camera filename's wall clock, without
conversion to UTC, installation time, or the viewer's timezone. Do not append `Z` or infer an offset.
Changing this meaning or adding overnight windows is outside this fix.

## Public coverage shape

`coverage` is additive to selection/render state. No paths, identities, record bodies, or private
image content belong in it. Timestamp strings use `YYYY-MM-DDTHH:mm:ss` with second precision,
`YYYY-MM-DDTHH:mm` with only minute precision, or `YYYY-MM-DD` for a date-only source. Unknown
timestamps are `null`, never inferred from mtime; absent filename seconds must not be invented.

```json
{
  "clock": "camera_filename_wall_time",
  "requested": {
    "startDate": null,
    "endDate": null,
    "startMinute": null,
    "endMinute": null
  },
  "available": {
    "count": 0,
    "firstTimestamp": null,
    "lastTimestamp": null,
    "unknownTimestampCount": 0
  },
  "selected": {
    "count": 0,
    "firstTimestamp": null,
    "lastTimestamp": null,
    "unknownTimestampCount": 0
  },
  "excludedRange": 0,
  "availabilityReason": null,
  "encodedFrameCount": null
}
```

`available` describes safely discoverable owned sources observed in a completed inventory before
date/time filtering. Inventory is not an atomic filesystem snapshot at publication. This summary
and `excludedRange` may instead be `null`, with `availabilityReason` equal to `archive_budget` or
`unavailable`; partial inventories must not appear complete, empty, or supply an earliest date.
Global inventory is optional enrichment and must never prevent a bounded requested-range render.
Ordinary date-pruned selection does not enter out-of-range directories. Render preparation opts
into the separate bounded probe; in-range membership and identities must reconcile between passes.
If they do not, global metadata is unavailable while authoritative selection remains unchanged.
Unrestricted and clock-only selection reuse their whole-archive traversal without a second probe.
Cancellation propagates; it is never downgraded to optional metadata failure.
`selected` describes admitted sources after range, legacy, quality, availability and mode selection.
`quality.considered` remains the count in the requested range before those later exclusions.
When inventory reconciles, `excludedRange = available.count - quality.considered` includes
unparseable-time exclusions only
when an active range requires them. Preserve unknown timestamps in unrestricted All Photos.

Every considered source has one final accounting category:

```text
considered = excluded_legacy + excluded_quality + excluded_sampling
             + excluded_timestamp + unavailable + included
```

`excluded_sampling` counts otherwise eligible Daily Best alternatives not chosen for the date.
`excluded_timestamp` counts sources Daily Best cannot group by a valid date. They are not quality
failures. Quality exclusion categories are mutually exclusive final outcomes even when multiple
enabled gates fail; no double-counting. These new fields default to zero for older clients/fixtures.

Absent/null/blank range limits remain unrestricted. Invalid explicit nonblank dates, minutes,
field types, reversed dates or unsupported overnight windows are rejected before archive work;
render POST and source-list GET return a safe structured 400, not broadened selections.

## Publication and older videos

During preparation, coverage describes the current job, not a previously published video. Only a
successful encoder count check and publication may associate it with output. `encodedFrameCount`
counts output video frames, not unique sources; completeness is established separately by the
synthetic identity regression. Crossfades may legitimately output multiple video frames per source.

The public status must not attach coverage from one job to another selected output, failed or
cancelled render, or externally replaced video. Bind current coverage to the published artifact
identity. Coverage for old videos or after a server restart may be unavailable: say so rather than
inventing a range or confusing generation mtime with the source timestamps. Durable per-video
provenance is a possible follow-up, not a prerequisite for this bounded fix.

## Encoder timing and source-list downloads

Every concat image entry declares a 30,000-fps input timestamp clock; this is not the output frame
rate. Durations come from differences between rounded absolute microsecond boundaries rather than
repeatedly adding a rounded interval. Output remains 30 fps. Crossfade keeps the 70% hold/30%
transition contract, with a full final source interval and two terminal source repeats for filter
look-ahead. Terminal repeats are padding, not extra selected photos.

The encoder caps output at `max(1, round(selectedCount * frameDurationSeconds * 30))` video frames.
Publication requires successful exit, no cancellation/process error, and a valid terminal
`progress=end` record with that exact count. Count equality alone does not prove source identity;
the real-FFmpeg synthetic regression establishes every admitted source and the endpoints.

The downloaded FFmpeg list always references original source photos, never derived or staging
paths. It uses the same timing and terminal padding; its response supplies
`X-Timelapse-Expected-Frames` and the downloaded file includes portable cap instructions in
FFconcat comments. A manual encode must use output `-r 30` and
`-frames:v <expected-frame-count>` to match server duration. Encoding without the cap includes
look-ahead padding and must not be described as duration-equivalent.

All Photos presents one source per output frame at 30 fps. Its 10-ms crossfade interval cannot
promise a visible intermediate dissolve at that output rate; preserve sources and duration rather
than dropping photos or lengthening playback to manufacture a transition.

## UI

After generation, explain the actual admitted source range, admitted/available counts, rendered
video-frame count and camera-clock basis. Distinguish historical exclusions, current quality
exclusions, unavailable frames, unparseable timestamps and intentional Daily Best sampling.
If global inventory is unavailable, preserve selected bounds/count and the encoded count, show
“Archive availability unavailable,” and omit an invented denominator, percentage or global bound.
Do not relabel all non-chosen Daily Best photos as bad, or describe output-frame count as proof that
all photos appeared. Keep old-video unknown coverage and failed/cancelled render states honest.

## Verification

Use identifiable synthetic JPEG and derived PNG fixtures through the production list and encoder.
Cover both modes, crossfade on/off, singleton/two-frame/long sequences, exact counts/duration,
chronology, endpoints, failure/cancellation and prior-video retention. Selector tests reconcile
all categories across arbitrary terrariums and active/inactive/partial ranges. No private source
recordings or keeper histories are test fixtures.
