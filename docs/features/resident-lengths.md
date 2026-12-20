# Resident lengths API

Manual, explicitly attributed length evidence recorded independently of baseline configuration,
observations and free-text caretaker notes. Lengths are not health scores, body condition scores,
husbandry thresholds or veterinary advice. No inference connects an existing caretaker note or species
profile to a resident length measurement, and no length targets, scoring or health verdicts exist.

For manual resident weight measurements, see [`resident-weights.md`](resident-weights.md).

## Scope and authorization

Every endpoint requires both query parameters `terrarium=<registered-id>` and
`resident_id=<explicit-resident-id>`. No default enclosure, primary-resident inference or alias
fallback applies. Unknown enclosures or residents return 404; invalid or missing scope returns 400.
The service uses `LENGTH_SCOPE_REQUIRED` and `LENGTH_RESIDENT_NOT_FOUND`; shared terrarium middleware
retains its existing `TERRARIUM_INVALID` / `TERRARIUM_NOT_FOUND` responses.

Active and archived residents are readable. Recording a historical measurement requires its civil
day in the installation timezone to intersect one of that resident's occupancy periods (start
inclusive, end exclusive). Part-day occupancy suffices; an exclusive midnight departure does not
occupy the following day. DST-short and DST-long days are accepted; entirely skipped civil dates return
400 `LENGTH_INVALID_DATE`.

Owner and Keeper may read, record, correct, export and change preference. Authorization is checked
again against the live authenticated session inside the baseline mutation lock. Disabled Local Auth
retains the existing development-mode policy and records an explicit `local` actor. Demo requests
use only the trusted session workspace; generation and workspace lifecycle fences apply, including
quota checking. A demo-looking ID alone never supplies workspace authority.

## Record and correction

`POST /api/resident-lengths?terrarium=...&resident_id=...`

`POST /api/resident-lengths/:recordId/corrections?terrarium=...&resident_id=...`

Both accept exactly this JSON body (only `note` may be omitted):

```json
{
  "operation_id": "550e8400-e29b-41d4-a716-446655440000",
  "context_epoch": "<current 64-character lowercase hex baseline epoch>",
  "measurement_type": "svl",
  "measurement_label": null,
  "source_value": "120.50",
  "source_unit": "mm",
  "measured_date": "2026-10-02",
  "note": "Optional keeper-entered text"
}
```

- Generate a secure UUIDv4 once per operation (for example `crypto.randomUUID()`); retain the entire
  submitted payload for retry. It becomes the immutable `record_id`. The server sets provenance,
  canonical millimetres, series key, actual UTC entry time and correction reference. Client-supplied
  provenance or unrecognized body fields are rejected with 400 `LENGTH_INVALID_REQUEST`.
  Operation and correction IDs must be strings; coercible arrays/objects are not accepted. Persisted
  IDs, epoch, request hash and entry timestamp likewise require their declared string types.
- Units are **mm, cm, in**. Exact factors in millimetres: `1`, `10`, `25.4` respectively.
- `source_value` is a positive decimal **string**, at most 12 integral digits and 6 fractional digits.
  No sign, whitespace, exponent, non-finite value, zero (`0`, `0.00`), omitted integral digit (`.5`) or
  trailing decimal point (`120.`) is accepted. These are technical parser bounds, not animal-care limits.
  Leading zeros and entered fractional precision are retained. `120.50` remains `120.50` in the event and
  export.
- Canonical `millimetres` is an exact decimal string computed using BigInt / integer scaling arithmetic,
  never a persisted JavaScript floating-point (`Number`) result. Deterministic trailing fractional zeros
  are trimmed while preserving standard decimal representation.
- `measured_date` is a strict real Gregorian `YYYY-MM-DD` (years 0001–9999), no later than today
  in the installation timezone. Invalid dates return 400 `LENGTH_INVALID_DATE`; future dates return
  400 `LENGTH_FUTURE_DATE`. Invalid server clocks or installation zones return 503
  `LENGTH_CLOCK_UNAVAILABLE`. The browser timezone is irrelevant. No measurement instant is invented
  or stored.
- Notes are plain, untrusted text, at most 4000 UTF-8 bytes; NUL and non-layout controls are rejected.
  Clients must render with text APIs, never HTML interpolation.
- An exact retry returns the original event without append (`200 OK`, `replayed: true`). Reuse of an ID
  with any different body (including `120.50` versus `120.5`, equivalent unit pairs, omitted versus empty
  note, measurement type, label or correction target) returns 409 `LENGTH_OPERATION_CONFLICT`. The
  current context epoch is checked before retry: an operation after a lifecycle transition returns 409
  `LENGTH_EPOCH_CONFLICT` rather than replaying against a stale resident context.
- A correction supplies a complete replacement measurement with a new operation ID. `recordId` must be
  the current effective leaf for this exact resident/enclosure. Stale, cross-resident, missing and
  concurrently superseded targets return 409 `LENGTH_CORRECTION_CONFLICT`.
  Corrections may alter measurement type, label, date, value, unit or note. Original source pairs and
  every earlier amendment remain immutable. There is no delete endpoint.
- There is one effective leaf per `(terrarium_id, resident_id, measured_date, series_key)`. A new create
  on an occupied date within the same series returns 409 `LENGTH_DATE_CONFLICT`. Corrections may keep their
  date or move to a date/series without another effective length; collisions return the same error.
  Exact UUID replay runs before date uniqueness and current-leaf checks, including after supersession
  and process restart.

Response: 201 for append; 200 for exact retry:

```json
{
  "record": {
    "version": 1,
    "type": "resident_length",
    "record_id": "<UUIDv4>",
    "corrects": null,
    "terrarium_id": "habitat",
    "resident_id": "resident",
    "context_epoch": "<epoch>",
    "measurement_type": "svl",
    "measurement_label": null,
    "series_key": "svl",
    "source_value": "120.50",
    "source_unit": "mm",
    "millimetres": "120.5",
    "measured_date": "2026-10-02",
    "entered_at": "2026-10-02T12:00:00.000Z",
    "note": "",
    "actor": { "kind": "keeper", "label": "Keeper" },
    "request_hash": "<sha256>"
  },
  "replayed": false
}
```

Actor kind is `keeper`, `demo` or `local`; the snapshot captures the authenticated role label
(`Owner`/`Keeper`), `Demo keeper` or `Local keeper`. It contains no account ID, username, email,
session, role authority token or auth-store content.

## Measurement types, labels and series keys

Length measurements require explicit measurement classification to keep distinct anatomical or
methodological lengths separated:

- `measurement_type` must be one of `"svl"`, `"total"`, or `"other"`.
  - `svl`: Snout-Vent Length.
  - `total`: Total Length.
  - `other`: Custom / specific measurement type.
- `measurement_label` defines the custom label:
  - For `svl` and `total`, `measurement_label` must be `null`. Non-null values return 400
    `LENGTH_INVALID_LABEL`.
  - For `other`, `measurement_label` is required and must be a non-empty string. Omitting or passing
    `null`/empty string returns 400 `LENGTH_INVALID_LABEL`.
- Write normalization and validation for `measurement_label`:
  - Must be canonical Unicode NFC normalized.
  - Length must be 1–40 Unicode codepoints.
  - Words separated by single ASCII spaces only; no leading/trailing whitespace, no consecutive spaces,
    no control characters, no bidirectional formatting/control characters and no unassigned codepoints.
  - Clients must normalize labels before submission; the server strictly validates and rejects
    un-normalized or invalid strings with 400 `LENGTH_INVALID_LABEL`.
- Reserved labels:
  - Lowercase comparison rejects standard measurement terms for `other`: `"svl"`, `"total"`,
    `"total length"`, `"snout-vent length"`. Submissions using these return 400 `LENGTH_LABEL_RESERVED`.
- Label collision rule:
  - Different `other` labels whose lowercase representation collides with another effective leaf for the
    same resident return 409 `LENGTH_LABEL_CONFLICT` (excluding the correction target in an amendment).
- Read structural validation:
  - Runtime reads and restore checks enforce structural bounds only: 1–40 code points and no C0/C1 control
    characters. No Unicode version-dependent checks run on read, protecting historical archives from
    runtime Unicode version divergence.
- `series_key` is stored in the event and re-derived deterministically:
  - `"svl"` for type `svl`
  - `"total"` for type `total`
  - `"other:" + measurement_label` for type `other` (case-preserving identity).

## History query and series projection

`GET /api/resident-lengths?terrarium=...&resident_id=...[&series=...][&limit=100&offset=0&revision=...][&measured_date=YYYY-MM-DD]`

The response contains:

| Field | Meaning |
| --- | --- |
| `terrarium_id`, `resident_id` | Exact scope |
| `context_epoch` | Current mutation precondition |
| `installation_timezone` | Installation timezone defining today and civil-day occupancy |
| `preferred_unit` | Shared resident preference, default `mm` |
| `series_key` | Selected series key, or `null` when querying metadata without series |
| `items` | Effective measurement leaves for the selected series, ascending by date then record ID |
| `records` | Complete amendment chains belonging to this page's items, in ledger order |
| `total` | Number of effective measurements across all history for the selected series (or `0` when series is absent) |
| `bounds` | `{first,last}` measured dates across all effective history for the selected series, or `null` |
| `limit`, `offset`, `next_offset` | Explicit pagination; next offset null at end |
| `series` | Complete list of all available series objects for this resident: `[{series_key, measurement_type, measurement_label, total, bounds}]` |
| `revision` | SHA-256 of the exact terrarium ledger bytes |
| `skipped_lines` | Count of unparseable/unrecognized nonblank lines, never silently hidden |

### Series selection semantics

- **Absent series parameter (Metadata query):**
  When `series` is omitted from the query, the endpoint returns **metadata only**. It does **NOT**
  auto-select `svl` or the first series. The response returns `series_key: null`, `items: []`,
  `records: []`, `total: 0`, `bounds: null`, `next_offset: null`, and the complete `series` array
  describing all available series for the resident.
- **Explicit series parameter:**
  When `series` is specified, `items`, `records`, `total`, and `bounds` reflect the selected series.
  If a valid series is requested that has no records, `items` and `records` are empty, `total` is 0,
  and `bounds` is `null`.
- **Amendment chain integrity across series transitions:**
  `records` contains the complete amendment history for the effective leaves on the current page, even
  if prior ancestors in the chain had a different measurement type or label before being corrected.
- **Series ordering:**
  The `series` array is deterministically sorted: `svl` first, `total` second, and `other` series
  ordered by the plain code unit value of `series_key`.
- **Pagination and date lookup:**
  `offset` and `measured_date` require an explicit `series` query parameter. Any supplied `offset`
  (including `0`) or `measured_date` without `series` returns 400 `LENGTH_INVALID_PAGE`.
  Subsequent pages (`offset > 0`) require the first page's `revision`; omitting it returns 400
  `LENGTH_REVISION_REQUIRED`, and an intervening append returns 409 `LENGTH_HISTORY_CHANGED`.
  Default limit is 100, maximum 500.
  `measured_date=YYYY-MM-DD` looks up the date across the entire selected series projection (`limit: 1`,
  `offset: 0`, `next_offset: null`). Combining `measured_date` with `limit` or `offset` returns 400
  `LENGTH_INVALID_PAGE`.

History rows add `effective: boolean` and `root_record_id` to the event DTO.

## Shared unit preference

`PUT /api/resident-lengths/preference?terrarium=...&resident_id=...`

Body: `{"unit":"cm","context_epoch":"<current epoch>"}`. Response:
`{"preferred_unit":"cm","context_epoch":"<current epoch>"}`.

Preference is configuration, not evidence. Accepted units are `mm`, `cm`, `in`. It is shared across
keepers for this resident, remains available with zero measurements, defaults to `mm`, and never rewrites
or converts existing evidence. It does not change the baseline epoch.

## Portable export

`GET /api/resident-lengths/export?terrarium=...&resident_id=...[&format=json|csv][&context_epoch=...]`

Browser downloads include the baseline revision from the opened history. The server checks it under
the baseline lock before reading any ledger. A mismatch returns 409 `LENGTH_EPOCH_CONFLICT` without
an attachment. Clients omitting the optional query parameter request current history as before.

Export returns **all series and all records** for the resident in a single complete dataset:

- **JSON (default):** `{format: "gaia-resident-lengths", version: 1, terrarium_id, resident_id, preferred_unit, revision, skipped_lines, series, items, records}`.
  Lossless machine interchange preserving all source values, canonical millimetres, types, labels and amendment chains.
- **CSV:** Contains all record rows with header:
  `record_id,root_record_id,corrects,effective,terrarium_id,resident_id,measurement_type,measurement_label,series_key,source_value,source_unit,millimetres,measured_date,entered_at,context_epoch,note,actor_kind,actor_label`.
  Fields are quoted, quotes doubled, and formula/control prefixes (`=`, `+`, `-`, `@`, tab, CR) escaped
  with an apostrophe prefix on all textual columns (including labels and notes).

All responses use `Cache-Control: no-store`; exports have fixed attachment filenames `resident-lengths.json`
and `resident-lengths.csv`.

## Persistence, recovery and resource limits

- Reads are authoritative: every history, export and retry reads bounded ledger bytes and computes
  SHA-256 inside the existing terrarium fence after auth, scope and restore checks.
- Exact-revision snapshot caching follows the weights service design: keyed by canonical notes root,
  terrarium, real/demo scope, workspace root/generation and authority epoch. Bounded by 8 namespaces
  and 8 resident projections per namespace, expiring after 5 minutes with LRU eviction and no background
  timers. Length retention is capped at 128 MiB across the service and 96 MiB per namespace;
  over-budget results remain available uncached. Accounting is not a hard V8 heap/RSS bound.
- Before allocation, storage checks regular-file status, single-link status and size. Ledger reads accept
  at most **50 MiB** (`LENGTH_READ_LIMIT`). Individual lines have a **64 KiB** byte limit
  (`LENGTH_LINE_LIMIT`). Oversized files or lines fail closed.
- New appends must leave the ledger at or below **45 MiB**; exceeding this returns 413
  `LENGTH_LEDGER_CAPACITY` before append or care-file creation. Preference documents have an independent
  **1 MiB** read/write limit (`LENGTH_READ_LIMIT` / 413 `LENGTH_PREFERENCE_CAPACITY`).
- Storage uses `care/resident-lengths.jsonl` (v1 append-only ledger) and
  `care/resident-length-preferences.json` (v1 JSON document: `{"version":1,"residents":{"<id>":{"unit":"mm"}}}`).
  Writes acquire `enclosure_baseline.json.mutation-lock`, use `O_APPEND`, file fsync and directory fsync.
- Unterminated last lines receive an appended separator before the next event. Blank, malformed,
  unrecognized or invalid UTF-8 lines are untouched, preserved verbatim on disk and in backups, and counted in
  `skipped_lines`.
- Known unsupported ledger versions return 503 `LENGTH_LEDGER_VERSION_UNSUPPORTED`. Corrupt ledgers,
  forked correction chains or duplicate effective dates within a series fail closed with 503
  `LENGTH_LEDGER_UNAVAILABLE`.

## Backup and restore integration

Runtime care reads, appends, preference publication, and backup preimage reads use Linux directory
descriptors and kernel `/proc/self/fd` path verification. Unsupported descriptor flags or unavailable
kernel descriptor paths fail closed. Ancestor swaps detected before I/O cannot redirect evidence to
an external symlink target. This is a last-check guarantee, not atomic protection against concurrent
directory renames or newly added hard links: a rename after the final check can leave a committed
append in the original verified inode at its new location. Partial writes are never truncated or
unlinked; existing evidence and uncertain retries remain append-only. Generic restore output-path
hardening is a separate boundary and is not claimed by this runtime descriptor fix.

- Both care kinds (weights and lengths) are exported under the enclosure baseline mutation lock,
  preserving all source bytes verbatim.
- A single generic care backup adapter recognizes all four care filenames:
  - `care/resident-weights.jsonl`
  - `care/resident-weight-preferences.json`
  - `care/resident-lengths.jsonl`
  - `care/resident-length-preferences.json`
- Runtime parsers and projections are shared directly with restore preview and apply.
- Baseline consistency: incoming length ledgers and baseline-only retained lengths are validated
  against the resulting resident baseline; an orphan evidence resident returns 409 `RESTORE_LENGTH_INVALID`.
  Incoming preferences are validated even in preference-only archives; unrelated additive fields remain.
- Snapshot fences:
  - The existing `retained_weight_snapshot` is preserved; `retained_length_snapshot` is added for
    baseline-only restores.
  - Path-keyed immutable `careFileSnapshots` are recorded in upload-once restore jobs.
  - Preview tokens, snapshot freshness, absence detection and race checks enforce exact matching on
    resume; no automatic re-preview is granted.
  - Length files are exempt from legacy path corrections.
  - Old restore jobs lacking length preimages fail closed if incoming or retained length files are present;
    confirmed absence may proceed.
- Compatibility and rollback:
  - Gaia 3.8.1 does not interpret length files; it archives them as generic unclassified bytes.
  - A downgrade restore to 3.8.1 lacks new length fences: operators must abort pending restore jobs before
    downgrading, and avoid restores until rolling forward.
  - Upgrade/restore compatibility must be rehearsed against 3.8.1 archives.

## Data Report and Demo integration

- Data Report provides a "Resident lengths" checkbox and dedicated section (enabled by default, matching
  weights).
- The report table displays exact entered `source_value` + `source_unit`, canonical `millimetres`,
  measurement type, measurement label, and amendment/chain status without health or condition scoring.
- Arcadia demo environments include deterministic synthetic length fixtures.

## User experience boundary

- Residents & Care card provides a unified "Measurements" action opening a tabbed dialog with Weight
  (default tab) and Length (manual tab).
- Familiar graph, date picker, entry form, inline edit, correction history and export controls mirror the
  weights layout.
- The Length measurement type selector is initially blank with no species-based preselection or inference.
- Different `other` measurement labels are never mixed on the same chart.
- The shipped interaction and styling contract is documented in [Resident measurements UI](resident-lengths-ui.md).
