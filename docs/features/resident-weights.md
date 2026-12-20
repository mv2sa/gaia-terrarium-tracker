# Resident weights API

EX-04 adds manual, explicitly attributed weight evidence independently of baseline configuration,
observations and free-text caretaker notes. Weights are not health scores, husbandry thresholds or
veterinary advice. No inference connects an existing caretaker note to a resident.

For manual resident length measurements, see [`resident-lengths.md`](resident-lengths.md).

## Scope and authorization

Every endpoint requires both query parameters `terrarium=<registered-id>` and
`resident_id=<explicit-resident-id>`. No default enclosure, primary-resident inference or alias
fallback applies. Unknown enclosures/residents return 404; invalid/missing scope returns 400.
Active and archived residents are readable. Recording a historical measurement requires its civil
day in the installation timezone to intersect one of that resident's occupancy periods (start
inclusive, end exclusive). Part-day occupancy suffices; an exclusive midnight departure does not
occupy the following day. DST-short/long days are accepted; entirely skipped civil dates return
400 `WEIGHT_INVALID_DATE`.

Owner and Keeper may read, record, correct, export and change preference. Authorization is checked
again against the live authenticated session inside the baseline mutation lock. Disabled Local Auth
retains the existing development-mode policy and records an explicit `local` actor. Demo requests
use only the trusted session workspace; generation and workspace lifecycle fences apply, including
quota checking. A demo-looking ID alone never supplies workspace authority.

## Record and correction

`POST /api/resident-weights?terrarium=...&resident_id=...`

`POST /api/resident-weights/:recordId/corrections?terrarium=...&resident_id=...`

Both accept exactly this body (only `note` may be omitted):

```json
{
  "operation_id": "550e8400-e29b-41d4-a716-446655440000",
  "context_epoch": "<current 64-character lowercase hex baseline epoch>",
  "source_value": "42.50",
  "source_unit": "g",
  "measured_date": "2026-08-01",
  "note": "Optional keeper-entered text"
}
```

- Generate a secure UUIDv4 once per operation (for example `crypto.randomUUID()`); retain the entire
  submitted payload for retry. It becomes the immutable `record_id`. The server sets provenance,
  canonical grams, actual UTC entry time and correction reference. Client-supplied
  provenance or unrecognized body fields are rejected.
  Operation and correction IDs must be strings; coercible arrays/objects are not accepted. Persisted
  IDs, epoch, request hash and entry timestamp likewise require their declared string types.
- Units are **g, oz, lb, kg**, including the owner's explicit override of the earlier no-new-unit-UI
  planning boundary. Exact factors in grams: `1`, `28.349523125`, `453.59237`, `1000` respectively.
- `source_value` is a positive decimal **string**, at most 12 integral digits and 6 fractional digits.
  No sign, whitespace, exponent, non-finite value, zero, omitted integral digit or trailing decimal
  point is accepted. These are technical parser bounds, not animal-care limits. Leading zeros and
  entered fractional precision are retained. `42.50` remains `42.50` in the event and export.
- Canonical `grams` is an exact decimal string computed using integer arithmetic, never a persisted
  JavaScript floating-point result. It has up to 15 fractional digits and deterministic trailing-zero
  trimming. `0.000001 oz` is `0.000028349523125 g`.
- `measured_date` is a strict real Gregorian `YYYY-MM-DD` (years 0001–9999), no later than today
  in the installation timezone. Invalid dates return 400 `WEIGHT_INVALID_DATE`; future dates return
  400 `WEIGHT_FUTURE_DATE`. Invalid server clocks or installation zones return 503
  `WEIGHT_CLOCK_UNAVAILABLE`. The browser timezone is irrelevant. No measurement instant is
  invented or stored. Legacy `measured_time`, `measured_at` and `timezone` body fields are rejected
  with 400 `WEIGHT_INVALID_REQUEST`, even if `measured_date` is also present.
- Notes are plain, untrusted text, at most 4000 UTF-8 bytes; NUL and non-layout controls are rejected.
  Clients must render with text APIs, never HTML interpolation.
- An exact retry returns the original event without append. Reuse of an ID with any different body
  (including `42.50` versus `42.5`, equivalent unit pairs, omitted versus empty note, or correction
  target) is 409. The current context epoch is checked even on retry: an operation after a lifecycle
  transition must not silently replay against a stale resident context.
- A correction supplies a complete replacement measurement, with a new operation ID. `recordId`
  must be the current effective leaf for this exact resident/enclosure. Stale, cross-resident,
  missing and concurrently superseded targets are 409. Original source pairs and every earlier
  amendment remain immutable. There is no delete endpoint.
- There is one effective leaf per `(terrarium_id,resident_id,measured_date)`. A new create on an
  occupied date returns 409 `WEIGHT_DATE_CONFLICT`. Corrections may keep their date or move to a
  date without another effective weight; collisions return the same error. Exact UUID replay runs
  before date uniqueness and current-leaf checks, including after supersession and process restart.

Response: 201 for append; 200 for exact retry:

```json
{"record":{"version":2,"type":"resident_weight","record_id":"<UUIDv4>","corrects":null,"terrarium_id":"habitat","resident_id":"resident","context_epoch":"<epoch>","source_value":"42.50","source_unit":"g","grams":"42.5","measured_date":"2026-08-01","note":"","entered_at":"2026-08-02T12:00:00.000Z","actor":{"kind":"keeper","label":"Keeper"},"request_hash":"<sha256>"},"replayed":false}
```

Actor kind is `keeper`, `demo` or `local`; the current implementation snapshots the authenticated
role label (`Owner`/`Keeper`), `Demo keeper` or `Local keeper`. It intentionally contains no account
ID, username, email, session, role authority token or auth-store content. This is role-level
provenance, not individually named keeper attribution.

## History: one projection for graph and table

`GET /api/resident-weights?terrarium=...&resident_id=...[&limit=100&offset=0&revision=...]`

The response contains:

| Field | Meaning |
| --- | --- |
| `terrarium_id`, `resident_id` | Exact scope |
| `context_epoch` | Current mutation precondition |
| `installation_timezone` | Installation timezone defining today and civil-day occupancy |
| `preferred_unit` | Shared resident preference, default `g` |
| `items` | Effective measurement leaves, ascending measured date then record ID |
| `records` | Complete amendment chains belonging to this page's items, in ledger order |
| `total` | Number of effective measurements across all history |
| `bounds` | `{first,last}` measured dates across all effective history, or null |
| `limit`, `offset`, `next_offset` | Explicit pagination; next offset null at end |
| `revision` | SHA-256 of the exact terrarium ledger bytes |
| `skipped_lines` | Count of unparseable/unrecognized nonblank lines, never silently hidden |

History rows add `effective: boolean` and `root_record_id` to the event DTO. The service's one pure
projection also drives portable export. Graph and accessible table consumers must use the same
`items`, not independently reinterpret correction links. Default limit is 100, maximum 500;
`records` may exceed that count because complete amendment chains are never cut apart.

There is no implicit recent-date cutoff. Bounds and total always cover the complete effective
history. Subsequent pages require the first page's `revision`; an intervening append returns
409 `WEIGHT_HISTORY_CHANGED`, requiring a restart rather than mixing snapshots. The graph must
fetch all pages or visibly disclose a deliberately selected partial window. Export always includes
all history.

`GET /api/resident-weights?terrarium=...&resident_id=...&measured_date=YYYY-MM-DD[&revision=...]`
looks up the date across the **entire projection**, not the first page. It echoes `measured_date`,
returns zero or one `items` and that leaf's complete amendment chain in `records`, with `limit:1`,
`offset:0`, `next_offset:null`. `total` and `bounds` still describe all effective history. Combining
the date with either `limit` or `offset` is 400 `WEIGHT_INVALID_PAGE`; the existing revision fence
still applies. A well-formed date with no effective measurement returns an empty result.

## Shared unit preference

`PUT /api/resident-weights/preference?terrarium=...&resident_id=...`

Body: `{"unit":"oz","context_epoch":"<current epoch>"}`. Response:
`{"preferred_unit":"oz","context_epoch":"<current epoch>"}`.

Preference is configuration, not evidence. It is shared across keepers for this resident, remains
available with zero measurements and never rewrites or converts existing evidence. It does not
change the baseline epoch. Existing additive preference-document fields are retained.

## Keeper-set target range (Project Logbook)

`PUT /api/resident-weights/target?terrarium=...&resident_id=...`

Body: `{"target":{"lower":"40","upper":"48.5","unit":"g"},"context_epoch":"<current epoch>"}` sets
the range; `{"target":null,"context_epoch":"<current epoch>"}` clears it. Response:
`{"target":{...}|null,"preferred_unit":"g","context_epoch":"<current epoch>"}`. History responses
add `target` (the same object or `null`) next to `preferred_unit`; exports are unchanged.

- The target is optional keeper-entered reference context, never derived from recorded weights,
  species defaults, care profiles or AI. No target is the default.
- `lower` and `upper` use the `source_value` decimal grammar and units above. Both are required and
  positive. `lower <= upper` is compared exactly in canonical grams with scale-aligned integers,
  never `Number` or string comparison. Equal bounds are allowed. Entered strings and unit are stored
  and returned unchanged for editing.
- The body accepts exactly these fields; anything else is 400 `WEIGHT_INVALID_TARGET`. A stale epoch
  is 409 `WEIGHT_EPOCH_CONFLICT`. Only active residents accept a set or clear request (409
  `WEIGHT_TARGET_ARCHIVED`); an archived resident's existing target stays readable and restorable.
- Storage is the resident row in `resident-weight-preferences.json`:
  `{"unit":"g","target":{"lower":"40","upper":"48.5","unit":"g"}}`. Writing a target always keeps
  a valid row `unit` (default `g`), so releases that validate only `unit` still read the file.
  Clearing removes the `target` key. Other row and document fields are preserved.
- There is no target history. Changing the target never alters a measurement, preference, export
  or the baseline epoch, and it implies nothing about when an earlier target applied.
- One shared validator checks a present `target` (exact keys `lower`, `upper`, `unit`, and the rules
  above) on every runtime read and in restore preview and apply, including archives that contain a
  preference document without a ledger. An invalid saved target is 503
  `WEIGHT_PREFERENCE_UNAVAILABLE` at runtime and 409 `RESTORE_WEIGHT_INVALID` in restore, never
  treated as no target.

## Portable export

`GET /api/resident-weights/export?terrarium=...&resident_id=...[&format=json|csv][&context_epoch=...]`

Browser downloads include the baseline revision from the opened history. The server checks it under
the baseline lock before reading any ledger. A mismatch returns 409 `WEIGHT_EPOCH_CONFLICT` without
an attachment. Clients omitting the optional query parameter request current history as before.

JSON (default) is `{format:"gaia-resident-weights",version:2,terrarium_id,resident_id,preferred_unit,
revision,skipped_lines,items,records}`. Every source/canonical string and amendment is retained.
CSV contains all record rows with header fields `record_id,root_record_id,corrects,effective,
terrarium_id,resident_id,source_value,source_unit,grams,measured_date,entered_at,
context_epoch,note,actor_kind,actor_label`. Fields are quoted, quotes doubled, and formula/control
prefixes escaped with an apostrophe. JSON is the lossless machine interchange when importing
untrusted strings or preserving spreadsheet-significant formatting. CSV consumers must import
decimal columns as text to avoid spreadsheet rounding. No auth-state export or EX-06 report change
is introduced. All responses use `Cache-Control: no-store`; exports have fixed attachment names.

## Persistence, recovery and integration limits

- Reads remain authoritative: every history/export/retry reads bounded ledger bytes and computes
  SHA-256 inside the existing terrarium fence after auth, scope, restore and authority checks. No
  mtime/size-only cache validation is used. A requested revision mismatch returns 409 before parsing.
- The service retains a bounded exact-revision snapshot cache, keyed by canonical notes root,
  terrarium, real/demo scope, workspace root/generation and authority epoch. Each namespace keeps
  only its current ledger revision. Parsed validated events and lazy resident projections are deeply
  frozen; response DTOs are detached copies. Append invalidates that namespace. Preferences are read
  fresh, and no auth/session/request object or unit preference enters the cache.
- Retention expires after five minutes from creation (hits do not refresh it), with LRU eviction on
  access and no background timer. Non-finite clocks and rollback clear retention. Limits are eight
  namespaces and eight resident projections per namespace, with conservative retention charges of
  192 MiB per namespace and 256 MiB across the service cache. Accounting charges object/array bases,
  property/index slots, UTF-16 strings and primitive values, counting shared references repeatedly;
  this is **not a hard V8 heap/RSS bound**. Over-budget snapshots/projections are served uncached,
  never truncated. Cached hits do not repeat accounting walks of retained objects.
- Before allocation, storage checks the opened descriptor's regular-file type, single-link status
  and size. Ledger reads accept at most **50 MiB**, matching the current backup restore entry limit;
  64 KiB chunks plus EOF/final-size checks reject observed growth or shrink during reads. Individual
  ledger lines have a **64 KiB byte limit**, checked before UTF-8 decoding/parsing. Oversized files
  or lines return unavailable (`WEIGHT_READ_LIMIT` / `WEIGHT_LINE_LIMIT`), not skipped partial history.
- New appends must leave the ledger at or below **45 MiB**, counting the exact UTF-8 serialized event,
  newline and any required separator. Exceeding this returns **413 `WEIGHT_LEDGER_CAPACITY`** before
  append or care-file creation. Existing history/export remains readable through 50 MiB; exact
  idempotent retries still succeed without append. Preference documents have an independent 1 MiB
  read/write limit (`WEIGHT_READ_LIMIT` / 413 `WEIGHT_PREFERENCE_CAPACITY`), not an enclosure/resident
  count cap. No automatic rotation, deletion, rewriting or event-count limit is introduced. The
  separate 512 MiB archive-total limit still applies; per-ledger headroom does not guarantee a whole
  installation backup fits. Capacity errors require an explicit operator decision, never data loss.
- Optional per-terrarium `care/resident-weights.jsonl` is an immutable event ledger; absent means
  empty. Append uses the shared `enclosure_baseline.json.mutation-lock`, `O_APPEND`, file fsync and
  directory fsync. No earlier byte is replaced, including malformed, blank and unknown-field lines.
  An unterminated existing last line receives an appended separator before the next event.
- `care/resident-weight-preferences.json` is an optional additive version-1 configuration document:
  `{"version":1,"residents":{"resident":{"unit":"g"}}}`. Only this service owns preference writes.
  It uses the same lock and durable atomic writer. Neither file is baseline or observation data.
- Known v1 weight events fail closed with 503 `WEIGHT_LEDGER_VERSION_UNSUPPORTED`; runtime never
  converts them. Invalid v2 data, cross-scope/forked correction chains or duplicate effective dates
  fail closed with 503 `WEIGHT_LEDGER_UNAVAILABLE`. Projection validates the whole ledger and each
  intermediate transition, not just the final selected resident's leaves.
  Unrecognized/unparseable lines remain untouched and are counted in `skipped_lines`.
  Ledger lines are split on newline bytes and individually decoded with strict UTF-8 validation.
  Non-UTF-8 lines are skipped and counted, never repaired into replacement-character evidence.
  Reads/exports do not mutate them, and subsequent appends preserve their original bytes. A valid
  correction referencing a skipped line still fails closed as an unresolved correction chain.
- Existing lifecycle recovery and restore coordinator are injected; epoch, authorization and
  restore state are checked inside the shared lock. Filesystem faults are unavailable, not empty.
- Buffered and staged backups capture baseline siblings, weights and preferences under one
  terrarium mutation lock. Registered existing roots are checked independently of the initial
  file scan, so care files created between scan and lock acquisition join that snapshot. A later
  append cannot change the archive's captured bytes or manifest hashes. Care bytes are never
  observation-filtered or legacy-path-normalized, including invalid UTF-8 and blank lines.
- Restore preview records `care_file_snapshot: {exists,sha256}` on each care file, deriving its
  write/conflict action from that same exact-byte read, not independent file metadata. Apply checks
  **all** selected care preimages under the existing restore/lifecycle locks before any destination
  overwrite or lifecycle publication intent. Missing authorization, changed bytes, disappearance
  and absent-to-present transitions conflict with 409 `RESTORE_CONFLICT`; neither care file nor
  an earlier unrelated file is overwritten when this preflight fails. Size/mtime equality is not
  authorization. Additive-mode existing-data conflicts remain unchanged.
- Preview and apply share the runtime event parser and projection. A known legacy v1 event returns
  409 `RESTORE_WEIGHT_VERSION_UNSUPPORTED`; invalid v2, wrong enclosure, unresolved/forked chains,
  duplicate daily leaves or resident IDs absent from the resulting baseline return 409
  `RESTORE_WEIGHT_INVALID`. Validation precedes destination and lifecycle publication writes.
  Malformed, unrecognized and blank raw lines remain byte-identical; no conversion is performed.
- An archive without a ledger never deletes the current ledger. Baseline-only restores validate
  resident consistency against the retained ledger, snapshot its existing bytes as
  `retained_weight_snapshot`, and include that snapshot in the same care authorization. Apply
  rechecks consistency and byte preimages under the baseline locks before lifecycle writes. A
  ledger appearing after a preview that observed absence requires a fresh preview rather than
  gaining authorization implicitly. Old jobs never receive fresh authorization during apply.
- Upload-once restore jobs persist `careFileSnapshots` at the original preview and never refresh
  them during apply or interrupted re-preview. Old jobs containing care files but lacking this
  authorization return `RESTORE_JOB_REPREVIEW_REQUIRED`; interrupted jobs must be aborted rather
  than granted fresh preimages. Checkpointed care writes can resume only if they still match the
  exact archived target, not merely the original preimage.
- Legacy synchronous restore has an additive confirmation requirement **for archives with
  resident care files or baseline JSON replacements, including confirmed ledger absence**:
  `POST /api/backup/restore/dry-run` returns `care_preimage_token`; echo it in
  the body of `POST /api/backup/restore/apply` alongside the same archive and chosen mode. The
  server binds this opaque UUID to archive SHA-256 and original care preimages. Missing, expired,
  evicted, restart-lost or other-archive tokens return 409 `RESTORE_CARE_PREVIEW_REQUIRED`. Tokens
  last 15 minutes, with at most 100 previews retained per router. This requirement does not change
  any `/api/resident-weights` DTO. Upload-once jobs are preferable for durable confirmation.
  Token age must be finite and satisfy `0 <= age < 15 minutes`, with a finite original timestamp;
  clock rollback, invalid clocks and the exact expiry boundary require a new preview.
- These fences preserve existing restore transaction semantics: each file write is atomic, but an
  I/O failure after a successful care write can still leave a reported partial restore. Job locks
  remain held and checkpointed resume is exact-match only. There is no new multi-file atomic rename,
  automatic rollback, or permission to overwrite changed evidence on resume.
- Synthetic public export → preview → actual synchronous/job apply tests verify byte identity,
  amendment/preference rehydration, post-preview append/preference conflicts, same-size metadata
  changes, absent-to-present races and interrupted checkpoint resume. Snapshot tests interleave
  creation after scan and appends after lock release for both export implementations.
- App-data format stays 2; no marker, baseline schema, backup manifest version or migration changes.
  Exact-old-2.3.1 compatibility rehearsal and integrated release validation remain with integration.

Errors are `{code,error,retryable}`: malformed requests are 400, forbidden authority 403, unknown
scope 404, demo quota 413, stale epoch/operation/correction/page/lock conflicts 409, and maintenance,
corrupt authoritative evidence or I/O unavailability 503. Filesystem details are not returned.
