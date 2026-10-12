# Blue Whale BW-07 server-authority contract

This reviewed PR0 contract supersedes the earlier Pi-authoritative snapshot/import plan. It freezes
the implementation boundaries for issue #300 without changing runtime behavior. The Pi remains
authoritative until PR4 read cutover. Sensor and calibration identity remains `(terrarium, label)`,
never mux channel; unknown explicit terrarium ids fail closed.

## Authority boundary and non-goals

After PR4, the server is the sole canonical sensor-history writer and reader. The Pi remains the
local hardware authority for acquisition, heater decisions, heater safety, and operation during a
server/network outage. The server must never become a heater-control dependency.

This train does not redesign probe drivers, heater policy, sampling cadence, portable archive v1,
or channel identity. It does not add assignment-time history deletion, silently remap old events to
a new producer generation, export credentials, copy a live SQLite database, or automatically
delete canonical server history.

## Authentication and route placement

The three planes are isolated:

1. **Owner enrollment and credential lifecycle:** normal browser authentication, terrarium
   scoping, centralized Owner authorization, mutation protection, and audit apply. Enrollment,
   two-phase rotation, and revocation are app-control APIs; raw secrets are returned only once.
2. **Dedicated-node machine auth:** exactly three routes are mounted before browser auth and
   terrarium scoping: `POST /api/node/v1/sensor-batches`, `POST
    /api/node/v1/credentials/proof`, and `POST /api/node/v1/provisioning`. They have no CORS
    response headers, accept no browser
    session/cookie as authority, and authenticate only signed node requests. Every other
    `/api/node/*` path or method fails closed. The batch route is mounted and authenticated in
    PR1b; PR2b supplies the signed ACK and whole-batch ingest commit (merged PR #419); disabled or
    dormant exact node routes return retryable `503` without CORS headers. All node routes are
    blocked with a retryable `503` during maintenance. The provisioning route is added by PR1c and
    is the only transport by which a node learns its generation and revisions; it never accepts
    telemetry.
3. **Application control/read:** normal browser authentication, terrarium scoping, role policy, and
   Demo isolation apply. These routes never accept a node credential as browser authority.

Enrollment creates a node id and credential id bound to allowed terrariums. Credential material is
cryptographically random, stored only in mode-`0600` files under an auth-protected path, excluded by
`lib/auth-data-protection.js`, and never logged, diagnosed, backed up, or returned after creation.
Rotation is two phase: prepare a second credential, prove it through the proof protocol below, then
explicitly activate it. Proof performs no event, outbox, generation, or fence mutation. Pending
credentials are accepted only for proof; normal ingest rejects them. The prior credential remains
valid during a bounded overlap until Owner finalization/revocation. Abort removes the unactivated
credential. Revocation takes effect before
the next ingest transaction and is audited by identifiers only. Losing all credentials requires a
new Owner-authenticated enrollment, not recovery from backup.

Each node has at most one active credential and one pending credential. Only the active credential
may initiate proof; the pending credential may only answer its prepared challenge. Authenticated
semantic failures consume the request nonce, including failures after authentication but before a
telemetry commit. Machine identifiers (`node_id`, `credential_id`, `producer_id`, `generation_id`,
and `batch_id`) are URL-safe ASCII matching `[A-Za-z0-9_-]`, with a maximum length of 64.

### Signed request v1

The signature is an HMAC-SHA-256 over UTF-8 canonical lines in this exact order, each terminated by
LF, with no locale conversion:

```text
protocol_version:v1
method:POST
path:/api/node/v1/sensor-batches
credential_id:<credential id>
node_id:<node id>
batch_id:<batch id>
generation_id:<generation id>
fence:<unsigned decimal fence>
body_sha256:<lowercase hex SHA-256 of exact request bytes>
timestamp:<UTC epoch seconds>
nonce:<nonce>
```

Every request, proof-response, and ACK HMAC is encoded as exactly 64 lowercase hexadecimal ASCII
characters representing the 32-byte HMAC-SHA-256 result. The corresponding signature header
rejects any other alphabet, case, padding, or length before fixed-length constant-time comparison.

The exact request headers are `X-TT-Protocol-Version`, `X-TT-Method`, `X-TT-Path`,
`X-TT-Credential-Id`, `X-TT-Node-Id`, `X-TT-Batch-Id`, `X-TT-Generation-Id`, `X-TT-Fence`,
`X-TT-Body-SHA256`, `X-TT-Timestamp`, `X-TT-Nonce`, and `X-TT-Signature`; each occurs exactly
once. The body digest is recomputed over exact bytes before JSON parsing. Unknown/duplicate headers, noncanonical values, digest mismatch,
stale timestamps, reused nonce, wrong route/method, revoked/unproven credential, node mismatch, or
generation/fence mismatch fail before mutation. Comparison of digest and signature uses a
constant-time primitive after fixed-length decoding. Nonces are credential-scoped and durably
replay-protected for at least the full freshness window. Proxy clocks are not trusted.

### Credential proof v1

Proof uses the same headers and canonical HMAC line order as ingest, except path is
`/api/node/v1/credentials/proof`, `X-TT-Batch-Id` carries the `proof_id`, and the canonical sentinel
lines are exactly `generation_id:proof` and `fence:0`. Bodies are compact UTF-8 JSON, at most 1 KiB,
with keys in the exact order shown and no whitespace.

1. The active credential prepares a challenge by signing body
   `{"mode":"prepare","pending_credential_id":"<id>"}`. The server persists a single-use,
   active/pending/node-bound 32-byte challenge and returns
   `{"challenge":"<64 lowercase hex>","expires_at":<UTC epoch seconds>,"mode":"prepare","pending_credential_id":"<id>","proof_id":"<id>"}`.
2. The pending credential proves possession by signing body
   `{"challenge":"<64 lowercase hex>","mode":"prove","proof_id":"<id>"}` with the same
   sentinels. The server atomically consumes the challenge and marks only proof status, then returns
   `{"mode":"prove","pending_credential_id":"<id>","proof_id":"<id>","proven":true}`.

Both successful proof responses use exact headers `X-TT-Proof-Protocol-Version: v1`,
`X-TT-Proof-Body-SHA256`, `X-TT-Proof-Signing-Credential-Id`, and `X-TT-Proof-Signature`. The
currently active credential signs both responses. Its HMAC base is exact LF-terminated lines:
`protocol_version:v1`, `method:POST`, `path:/api/node/v1/credentials/proof`,
`proof_id:<id>`, `signing_credential_id:<active id>`, and
`body_sha256:<lowercase digest of exact response bytes>`, in that order. Expired, replayed,
mismatched, revoked, or wrong-node proofs fail closed and mutate no proof or ingest state.

The authenticated ACK is returned only after the batch transaction and writer-coordinator commit
are durable. Exact response headers are `X-TT-ACK-Protocol-Version: v1`,
`X-TT-ACK-Body-SHA256`, `X-TT-ACK-Signing-Credential-Id`, and `X-TT-ACK-Signature`. Its exact body
bytes are compact UTF-8 JSON with no trailing LF and keys in this order:
`{"batch_id":"<id>","committed_through_sequence":<integer>,"fence":<integer>,"generation_id":"<id>","node_id":"<id>","protocol_version":"v1","request_body_sha256":"<digest>","request_credential_id":"<id>","signing_credential_id":"<id>"}`.
The exact ACK HMAC base is LF-terminated lines, in order: `protocol_version:v1`, `method:POST`,
`path:/api/node/v1/sensor-batches`, `node_id:<id>`, `batch_id:<id>`,
`generation_id:<id>`, `fence:<unsigned decimal>`, `request_credential_id:<id>`,
`signing_credential_id:<id>`, `request_body_sha256:<digest>`,
`committed_through_sequence:<unsigned decimal>`, and `body_sha256:<ACK body digest>`. During
overlap the active credential signs ACKs, never the pending credential; both body and header identify
that signer, while `request_credential_id` binds the ingest credential. The
Pi verifies its signature and exact request binding before marking outbox rows acknowledged. A
maintenance/retry response, partial parse, timeout, or unsigned/mismatched ACK acknowledges
nothing.

### Provisioning v1

Provisioning uses the same headers and canonical HMAC line order as ingest, except path is
`/api/node/v1/provisioning`, `X-TT-Batch-Id` carries the `provisioning_id`, and the canonical
sentinel lines are exactly `generation_id:provision` and `fence:0`. Request bodies are compact UTF-8
JSON, at most 1 KiB, with keys in the exact order shown and no whitespace. Response bodies are
compact UTF-8 JSON of at most 64 KiB. The route is rate limited at 10 requests per 15 minutes by
credential and by node, matching credential proof.

A node may hold several `(terrarium, label)` assignments, so provisioning is always expressed as an
ordered set, never a single implied identity. `assignments` is sorted by `terrarium_id` then
`label`, contains at most 16 entries, and each entry names its own producer, generation, and fence.
Sixteen is deliberately generous against the hardware: a hub addresses eight multiplexer channels,
so eight probes is the physical ceiling. The cap and the 64 KiB response bound are chosen together —
a maximally sized entry, with 64-code-point terrarium ids and labels expanding to multi-byte UTF-8
and JSON escapes, stays far inside the bound at sixteen entries. A node whose assignments cannot fit
is a configuration error that fails closed rather than a response that is silently truncated.

A revision hash is SHA-256 over the **exact stored payload bytes** of that immutable revision — the
verbatim bytes the server persisted, hashed with no re-serialization and no canonicalization. The
event canonicalizer is deliberately not reused here: its key list is fixed to the event schema and
cannot represent arbitrary config or calibration payloads. Hashing exact bytes is what makes Node
and Python necessarily agree, because neither one re-encodes anything.

1. `fetch` is read-only and idempotent. The node sends `{"mode":"fetch"}` and the server returns
   `{"assignments":[{"calibration_revision_id":"<id>","calibration_revision_sha256":"<64 lowercase hex>","config_revision_id":"<id>","config_revision_sha256":"<64 lowercase hex>","fence":<integer>,"generation_id":"<id>","label":"<label>","producer_id":"<id>","terrarium_id":"<id>"}],"mode":"fetch","node_id":"<id>","protocol_version":"v1"}`.
2. `acknowledge` records that the node persisted one assignment's identity, and is bound to every
   field of it. The node sends
   `{"calibration_revision_id":"<id>","calibration_revision_sha256":"<64 lowercase hex>","config_revision_id":"<id>","config_revision_sha256":"<64 lowercase hex>","fence":<integer>,"generation_id":"<id>","label":"<label>","mode":"acknowledge","producer_id":"<id>","terrarium_id":"<id>"}`
   and the server returns
   `{"acknowledged":true,"generation_id":"<id>","label":"<label>","mode":"acknowledge","node_id":"<id>","producer_id":"<id>","protocol_version":"v1","terrarium_id":"<id>"}`.
   Both supplied hashes must equal the server-computed hashes for those exact revision ids, and the
   producer, terrarium, label, generation, and fence must match the assignment currently issued to
   that node; otherwise the request fails closed and records nothing. Acknowledgment is per
   assignment, so one stale assignment blocks only its own capture.

Both successful responses use exact headers `X-TT-Provisioning-Protocol-Version: v1`,
`X-TT-Provisioning-Body-SHA256`, `X-TT-Provisioning-Signing-Credential-Id`, and
`X-TT-Provisioning-Signature`. The currently active credential signs both responses. Its HMAC base
is exact LF-terminated lines: `protocol_version:v1`, `method:POST`,
`path:/api/node/v1/provisioning`, `provisioning_id:<id>`, `signing_credential_id:<active id>`, and
`body_sha256:<lowercase digest of exact response bytes>`, in that order. A node treats provisioning
as usable only after verifying that signature; an unsigned, mismatched, or partially parsed response
provisions nothing.

### Provisioning v2 — staged modes

PR3-1 adds two new staged modes to the existing `/api/node/v1/provisioning` route. The route,
request authentication, rate limits (10 per 15 minutes by credential and node), signed headers,
and exact-byte response signing conventions are shared with v1. Existing `fetch` and `acknowledge`
modes are unchanged. Staged mode bodies are compact UTF-8 JSON, at most 1 KiB, no whitespace, no
extra keys, keys in the exact order specified.

**`staged-fetch` request.** Exact body bytes: `{"mode":"staged-fetch"}`.

**`staged-fetch` response.** Exact compact UTF-8 JSON, keys in this exact top-level order:
`activation_authorization`, `active_assignments`, `mode`, `node_id`, `protocol_version`,
`staged_assignments`. `mode` = `"staged-fetch"`. `protocol_version` = `"v2"`.
`active_assignments` and `staged_assignments` are arrays sorted ascending by `terrarium_id` then
`label`; each may contain at most 16 entries; active and staged together cover at most 16 logical
`(terrarium, label)` assignment scopes (one scope appearing in both arrays counts once against the
limit). Each assignment entry carries the same keys in the same order as v1 assignments:
`calibration_revision_id`, `calibration_revision_sha256`, `config_revision_id`,
`config_revision_sha256`, `fence`, `generation_id`, `label`, `producer_id`, `terrarium_id`.
`activation_authorization` is `null` until all staged assignments for this node have been durably
acknowledged; once complete it carries the exact authorization envelope (see below). A node treats
a `null` authorization as an instruction to complete outstanding staged acknowledgments before
proceeding.

**`staged-acknowledge` request.** Exact compact UTF-8 JSON, keys in this exact order:
`calibration_revision_id`, `calibration_revision_sha256`, `config_revision_id`,
`config_revision_sha256`, `fence`, `generation_id`, `label`, `mode`, `producer_id`,
`terrarium_id`. `mode` = `"staged-acknowledge"`. All supplied fields must match the `staged`
generation for that assignment exactly; acknowledging an `active` assignment through this mode
fails closed. Both hashes must equal the server-computed hashes for those exact revision ids;
otherwise the request fails closed and records nothing.

**`staged-acknowledge` response.** Exact compact UTF-8 JSON, keys in this exact order:
`acknowledged`, `generation_id`, `label`, `mode`, `node_id`, `producer_id`, `protocol_version`,
`terrarium_id`. `acknowledged` = `true`. `mode` = `"staged-acknowledge"`. `protocol_version` =
`"v2"`.

**Staged response signatures.** Staged successful responses use the same four
`X-TT-Provisioning-*` headers. The HMAC base follows the same line order as v1 with one change:
the first line is `protocol_version:v2` and the response `protocol_version` field is `"v2"`.
Remaining lines — `method:POST`, `path:/api/node/v1/provisioning`,
`provisioning_id:<id>`, `signing_credential_id:<active id>`, `body_sha256:<digest>` — are
identical in format to v1. The currently active credential signs staged responses. A node treats
a staged response as usable only after verifying that signature; an unsigned, mismatched, or
partially parsed response provisions nothing.

**Staged fetch validation and fail-closed rules.** The Pi validates the `staged-fetch` response
body canonicalization exactly before processing: compact JSON, no duplicate scope or generation
identity in either array, staged generation fence strictly greater than the active generation
fence for the same scope, `protocol_version` = `"v2"`, `mode` = `"staged-fetch"`. Wrong version,
wrong mode, malformed shape, signature mismatch, duplicate scope, or staged fence not strictly
greater than active fence blocks the response and persists nothing.

**Authorization artifact and envelope.** The **authorization payload** is canonical UTF-8 JSON
with one trailing LF and keys in this exact order: `contract_version` (string
`"bw07-staged-activation-v1"`), `activation_id` (URL-safe ASCII), `node_id`, `expires_at` (UTC
epoch seconds integer), `assignments` (array sorted ascending by `terrarium_id` then `label`). No
hash or signature fields appear inside the payload. Per-entry keys in exact order: `terrarium_id`,
`label`, `old_producer_id`, `old_generation_id`, `old_fence`, `old_config_revision_id`,
`old_config_revision_sha256`, `old_calibration_revision_id`, `old_calibration_revision_sha256`,
`new_producer_id`, `new_generation_id`, `new_fence`, `new_config_revision_id`,
`new_config_revision_sha256`, `new_calibration_revision_id`, `new_calibration_revision_sha256`.
`artifact_sha256` is the lowercase SHA-256 hex of the exact payload bytes.

The `activation_authorization` object embedded in the `staged-fetch` response has keys in this
exact order: `artifact` (a JSON string value containing the exact payload text including its
trailing LF), `artifact_sha256`, `signature`, `signing_credential_id`; no extra keys. `signature`
is the lowercase hex HMAC-SHA-256 using the active node credential secret, over a two-component
length-prefixed signing base: the UTF-8 bytes of `"bw07-staged-activation-v1"` (u64 big-endian
byte length prefix) followed by the UTF-8 bytes of the lowercase `artifact_sha256` hex string
(u64 big-endian byte length prefix), concatenated with no delimiter. The Pi verifies the HMAC and
the `artifact_sha256` against the exact `artifact` string bytes before storing the artifact.

**Activation receipt and envelope.** The **receipt payload** is canonical UTF-8 JSON with one
trailing LF and keys in this exact order: `contract_version` (string
`"bw07-activation-receipt-v2"`), `activation_id`, `node_id`, `authorization_sha256` (lowercase
SHA-256 hex of the exact authorization payload bytes), `fence_grant_sha256` (lowercase SHA-256 hex
of the exact durable fence-grant artifact), `final_sample_high_water` (integer),
`old_producer_watermarks` (array sorted ascending by `producer_id` then `generation_id`),
`new_generation_set` (array sorted ascending by `terrarium_id` then `label`), `committed_at` (UTC
epoch seconds integer). No hash or signature fields appear inside the payload. Per-entry keys for
`old_producer_watermarks` in exact order: `producer_id`, `generation_id`, `final_sequence`.
Per-entry keys for `new_generation_set` in exact order: `terrarium_id`, `label`, `producer_id`,
`generation_id`, `fence`. `receipt_sha256` is the lowercase SHA-256 hex of the exact payload
bytes.

The receipt envelope retained out of band has keys in this exact order: `receipt` (a JSON string
value containing the exact payload text including its trailing LF), `receipt_sha256`, `signature`,
`signing_credential_id`; no extra keys. `signature` is the lowercase hex HMAC-SHA-256 using the
active node credential secret, over a two-component length-prefixed signing base: the UTF-8 bytes
of `"bw07-activation-receipt-v2"` (u64 big-endian byte length prefix) followed by the UTF-8 bytes
of the lowercase `receipt_sha256` hex string (u64 big-endian byte length prefix), concatenated
with no delimiter. The server verifies the HMAC and the `receipt_sha256` against the exact
`receipt` string bytes, then extracts and parses the payload.

**Fence grant and expiry recovery.** Authorization expiry is the deadline for the server to commit
`premap-retired`, not for the later Pi/server transition. The retirement transaction captures trusted
server `granted_at_ms`, requires it strictly before expiry, and deterministically produces a signed
canonical `bw07-fence-grant-v1` binding activation, node, operation, authorization, premap evidence,
grant time, and expiry. Pi requires authorization plus grant, binds both signer and identities, and
never uses Pi wall time as authority. Receipt v2 binds the grant hash. Server transition reconstructs
the expected grant from durable checkpoint and authorization state; current expiry and credential
rotation cannot strand recovery. Before any checkpoint exists, offline-only
`cancel-unstarted-maintenance` may release an exact zero-mutation operation. After `premap-retired`,
cancellation is forbidden and recovery must complete from the durable grant.

## Event and batch contract

Every event envelope contains:

- `producer_id`, `generation_id`, and positive integer `sequence` as its durable identity;
- `event_type`: exactly `reading`, `heater_marker`, or `gap_marker` in v1;
- `payload_hash`: SHA-256 of the versioned canonical payload representation;
- `terrarium_id`, sensor `label` where applicable, and immutable config/calibration revision ids;
- `observed_at_utc`, the original timestamp string, source IANA timezone, and server-controlled
  `received_at_utc` (which is never substituted for observation time);
- for readings, raw value/unit and calibrated value/unit as separate fields;
- for heater markers, typed state/reason fields rather than a fake reading;
- for gap markers, inclusive missing sequence range and a bounded reason code.

IDs and labels are opaque strings, not paths. Canonical v1 hashes exact code points and rejects a
frozen set of combining ranges and lone surrogates, so behavior never depends on the host Unicode
version. Normalization happens once at the configuration-authoring boundary and the result is
distributed through the config revision. The canonical payload excludes
`received_at_utc`; the server computes and stores that field.

A batch belongs to exactly one node, producer, generation, and fence and contains events in strictly
increasing sequence order. A gap marker occupies the first sequence in its inclusive missing range;
its `range_end` is the final covered sequence, and the next real event is greater than `range_end`.
Contiguous ACK advances through the marker to `range_end`. The transaction is whole-batch:

- an existing identity with the same payload hash is an exact duplicate and succeeds idempotently;
- an existing identity with a different payload hash is a conflict;
- any malformed, unauthorized, out-of-order, cross-generation, cross-terrarium, or conflicting
  event rejects the entire batch with no inserts and no ACK;
- a batch containing only exact duplicates may return the current contiguous ACK;
- gaps are accepted only when represented by a valid durable `gap_marker`; the server never infers
  that missing telemetry means a healthy enclosure or an absent resident.

## Shared durable writer coordinator

PR1 introduces one durable coordinator used by ingest, legacy import, config mutation, restore, and
retention/deletion. No subsystem may create a parallel lock. It records operation id, owner/type,
scope, phase, start/heartbeat, and recovery metadata and provides crash-safe stale-owner recovery.
Transactions still use SQLite locking; the coordinator supplies cross-workflow ordering and user-
visible maintenance state.

Entering maintenance first stops admission and drains accepted writes, then acquires exclusive
scope. While draining or held, node ingest returns a bounded retryable response and no ACK; clients
retain every outbox row. Restore/import/config/retention must not race one another or ingest. A
crash cannot silently clear an operation whose commit status is unknown: recovery resumes or marks
it blocked for explicit resolution.

## Pi transactional outbox and gaps

Acquisition and its outbox insert occur in one local SQLite transaction. The acquisition loop does
no network I/O; a separate bounded worker batches, signs, sends, verifies ACKs, and advances ACK
state. Restart, timeout, duplicate delivery, and reordering are idempotent.

The outbox has a logical byte quota, independent of free filesystem bytes, and reserves capacity
for SQLite WAL/checkpoint work and at least one durable gap marker. Before exhaustion it coalesces
only contiguous unsent readings into one durable `gap_marker` recording inclusive sequence range,
reason (`outbox_quota`, `local_storage`, or reviewed v1 code), first/last observation times, and
count. Heater markers are never coalesced away. Once assigned, sequences are never reused. If even
the reserve cannot persist a gap marker, acquisition reports a hard-cap instrumentation fault and
pruning remains blocked; it must not pretend continuity.

Normal GC is disabled until Gate6b. After Gate6b, acknowledged Pi-local outbox/cache rows—including
acknowledged gap-marker rows—may age-GC after the configurable 30-day default because the canonical
server marker remains. Unacknowledged gap markers are never pruned. Canonical server gap markers
are never automatically pruned.

## Versioned v1 limits

These values are part of protocol v1 and may change only through a reviewed protocol-version bump
with compatibility, resource, and DoS evidence. PR1 must not begin if implementation evidence
shows a value is infeasible; PR0 must first be amended with measured replacement values and a
decision-table rationale.

| Limit | Protocol v1 value |
| --- | --- |
| Events per batch | 256 |
| Exact request body | 1 MiB |
| Node, credential, producer, generation, batch ids | 64 ASCII characters each |
| Terrarium id and sensor label | 64 Unicode code points where existing compatibility permits |
| Concurrent in-flight batch | One per node; another receives retryable response and no ACK |
| Request freshness | Absolute server-clock skew at most 30 seconds |
| Nonce | 32 bytes encoded as 64 lowercase hex characters |
| Request body timeout | 30 seconds |
| Ingest rate limit | 60 per minute by credential and node |
| Proof rate limit | 10 per 15 minutes by credential and node |
| Proof challenge TTL | 30 seconds |
| Provisioning assignments per node | 16 |
| Provisioning request body | 1 KiB |
| Provisioning response body | 64 KiB |
| Provisioning rate limit | 10 per 15 minutes by credential and node |
| Query span | 366 days maximum per request |
| Query delivery | Server aggregation plus bounded cursor pagination; never one unbounded array |
| Page size | 1,000 events maximum |

History pagination returns complete timestamp groups. The adapter may look ahead only far enough
to finish the trailing timestamp group; its cursor is the raw keyset position of the last event
included, so a later timestamp is returned exactly once after resume. A single timestamp group is
limited to 1,000 canonical events, and `fetchAllCanonicalHistory` materializes at most 400,000
canonical events per terrarium and range. Exceeding either cap fails closed with a typed error and
never returns a partial result or falls back to the Pi.

The current nominal 15-minute cadence makes 256 events conservative for outage catch-up without
permitting an unbounded allocation. All parsers reject over-limit input before expensive work and
rate-limit by credential and node without trusting caller-supplied IP identity.

## Legacy migration and Gate3c

### Projection multiplicity and identity

A source row is not a canonical event. Each populated measurement column within a row is a separate
**projection** that receives its own deterministic legacy identity. Gate3c compares expected canonical
projections one-for-one with migrated events, not source-row counts, and preserves duplicates and
heater-marker multiplicity exactly.

**Emission rules.** For every `sensor_samples` row: a non-null temperature value emits the
`temperature` projection; a non-null humidity value emits the `humidity` projection; `heater_active=1`
emits the `heater-marker` projection; combinations emit each applicable projection independently; null
measurements emit no projection. For every `sensor_readings` row: each non-null measurement column
emits its frozen projection (see predecessor names below). Rows emitting zero projections are
recorded in the dry-run report but produce no migrated events.

**Frozen projection names for `sensor_samples`:** `temperature`, `humidity`, `heater-marker`.

**Frozen projection names for `sensor_readings` predecessor columns:** `upper-perch-temperature`,
`upper-perch-humidity`, `shaded-canopy-temperature`, `shaded-canopy-humidity`,
`mid-tier-temperature`, `mid-tier-humidity`, `forest-floor-temperature`, `forest-floor-humidity`.
Each column maps to exactly one projection name; no column is shared and no projection name is
reused across columns. Migration blocks if any column's terrarium/label/unit mapping cannot be proven.

**Identity construction.** The deterministic legacy event identity is the lowercase 64-character
SHA-256 hex of a length-prefixed preimage. The preimage is the concatenation of every component in
this exact order, each independently prefixed by its byte length as an unsigned 64-bit big-endian
integer (8 bytes), with no delimiter between components:

1. domain string `bw07-legacy-event-v2`, exact UTF-8 bytes, length-prefixed
2. source namespace, exact UTF-8 bytes, length-prefixed
3. table name, exact UTF-8 bytes, length-prefixed
4. primary-key kind string (`sqlite-integer` or `sqlite-text`), exact UTF-8 bytes, length-prefixed
5. primary-key bytes (see below), length-prefixed
6. projection name, exact UTF-8 bytes, length-prefixed

For `sensor_samples` integer primary keys: the primary-key bytes are the minimal unsigned decimal
ASCII representation of the positive integer id (no leading zeros, no sign character). For the
`sensor_readings` text primary key: the primary-key bytes are the exact output of
`CAST(timestamp AS BLOB)` — never row ordering, ROW_NUMBER, or host timezone interpretation. Any
deviation from these rules is a migration-blocking error.

### Predecessor table mapping proof

The authoritative source-proof evidence claims are exact byte-level contract values, independently
validated by both Node consumers and the Python producer: commit
`009f5783a48733ea350e8dd0a3385455f07e0e87` claims `Original onboarding and sensor schema semantics.`;
commit `a07aa16d2167ff38234a1ac0e2d2e52ef33b19b3` claims
`Legacy wide-table mapping to gaia predecessor labels.`. The ordered `(commit, claim)` pairs must
match exactly; commit-only matching is insufficient.

All 7 real `sensor_readings` rows are in scope and no row is silently excluded. Each non-null
measurement column becomes one projection with its own frozen projection name and proven
`(terrarium, label, unit)` mapping. The schema fingerprint recorded at PR3a covers both
`sensor_samples` and `sensor_readings`. PR3a metadata records the `sensor_samples` integer
high-water and a per-table coverage summary for `sensor_readings` using exact text-key count plus
a sorted-key digest; raw row values are never printed in reports or dry-run output, only bounded
metadata examples. Migration blocks with an explicit error if any column→terrarium/label/unit
mapping cannot be proven; partial migration is not permitted.

### Future local identity map and staged-generation protocol

**Current API fact:** `registerProducer()` immediately deactivates the old generation; the
existing provisioning `fetch`/`acknowledge` routes only operate on active generations. PR3-1 must
introduce a new `staged` lifecycle state and extend the provisioning protocol accordingly. No
part of the current API already supports staged inactive generations.

**Generation states.** The server generation schema must support exactly three states: `active`,
`staged`, and `retired`. At most one generation per `(terrarium, label)` may be `staged` at any
time; at most one may be `active`. State transitions are: new generation → `staged`; `staged` →
`active` (at epoch transition commit); `active` → `retired` (at epoch transition commit). A
generation in `staged` state has immutable revisions and a monotonic higher fence than any current
`active` generation for that assignment. The Pi never mints or switches generations on its own;
all generation state is server-issued.

**Capture map.** Beginning with PR3-1, every canonical capture on the Pi atomically commits the
sample row, all applicable final outbox events for that sample, and all corresponding map rows in
a single SQLite transaction. The map table
`(sample_id, projection_name) → (producer_id, generation_id, sequence, payload_hash, event_type)`
is unique on both sides. After mapping activation, a canonical outbox event without an exact map
entry is a corruption condition that blocks import; a genuinely local-only row that never generated
a canonical event uses deterministic legacy identity.

At import time: an exact valid mapping reuses the outbox identity; a missing map follows the
approved legacy boundary; a partial, conflicting, or hash-mismatching entry blocks import.
Timestamps and values are never used to infer identity.

**PR3-1 scope.** PR3-1 installs the mapping capability, the `staged`/`retired` generation states,
the extended provisioning response (see below), and the Pi fence command with crash-recoverable
activation receipt — all tested but with no live generation transition performed. The epoch
transition is a single event that occurs during the Gate3c live-apply sequence under authority
maintenance, after pre-map canonical retirement (see §Existing 496 pre-map canonical events for the exact ordered
sequence).

**Staged provisioning.** The Owner creates exactly one `staged` generation per assignment before
authority maintenance: a server Owner app-control action allocates a generation with a monotonic
higher fence and immutable revisions while the old generation remains `active`. Staging is
idempotent only for an exact re-submission of the same generation id, fence, revision ids, and
revision hashes; any conflict blocks. The Pi and server use only the exact Provisioning v2
`staged-fetch` and `staged-acknowledge` bytes and signed response envelopes frozen above. The Pi
persists staged assignment state separately from active capture state. A staged acknowledgment
records only that the exact staged revision bytes were verified and persisted; it never makes the
generation capture-active. Once every staged assignment is acknowledged, `staged-fetch` returns
the exact `activation_authorization` envelope defined by Provisioning v2. The Pi verifies and
retains its exact artifact bytes but does not apply the transition yet.

**Pi fence command and crash-recoverable activation receipt.** Under authority maintenance, an
operator invokes the Pi fence command with the retained authorization artifact. The Pi, in one
atomic SQLite transaction: verifies the artifact HMAC and hash; confirms the activation id has
not been applied; confirms staged state matches the artifact's `new_*` fields exactly; records
final old-generation sample high-water (max `sensor_samples.id` at transaction time) and sorted
old-producer final sequence watermarks (one `(producer_id, generation_id, final_sequence)` per
scoped active producer); seals old map/ranges from coalescing; switches local capture to the
staged generation set; and persists a signed activation receipt. If the Pi crashes before the
transaction commits, the old generation remains locally active and the fence command is safe to
retry. If the Pi crashes after commit, the new active state and receipt survive in durable local
storage.

The fence command emits only the exact activation receipt payload and out-of-band envelope frozen
in Provisioning v2 above. Its `authorization_sha256` hashes the exact retained authorization
payload bytes (not the surrounding envelope). The Pi signs with the same active node credential
that verified the authorization. No alternate receipt serialization or signing base is accepted.

**Server epoch-transition commit.** Under maintenance, the import operator receives and verifies
the Pi's activation receipt out of band (not via the normal blocked machine routes). The server,
in one atomic transaction: verifies the receipt HMAC and hash; verifies the `authorization_sha256`
matches the issued artifact; verifies no unexpected active generation exists; atomically marks old
generations `retired` and staged generations `active`; and records a checkpoint row with phase
`epoch-transitioned` and the receipt's `activation_id`. If the server crashes before this commit,
maintenance and checkpoint resume verify the same receipt and complete the transition exactly once;
the Pi is never commanded to switch again. After this commit, new-generation outbox events buffered
by the Pi during the maintenance window are admitted for ingest when maintenance is released.

Hardware polling, heater control, and Pi-local history continue without interruption through the
entire fence sequence. Any missing or mismatched authorization artifact, incomplete staged
acknowledgment set, expired authorization, receipt mismatch, or unexpected active generation
blocks the transition and requires explicit resolution before proceeding.

### Existing 496 premap events

The premap artifact order is unsigned UTF-8 bytewise by `producer_id`, then
`generation_id`, then the canonical decimal spelling of `sequence` (so the
lexical order is `1, 10, ..., 19, 2, ...`, not numeric order). Producer event
JSON is accepted only in the exact Python `json.dumps(ensure_ascii=False)`
spelling: property names and string values must not use escapes when their
decoded value can be represented directly; only the shortest required JSON
escapes for controls, quotes, backslashes, and non-ASCII-independent JSON
syntax are accepted.

The 496 already-acknowledged pre-map outbox events (sequences 1–62 for each of eight old
producer/generation pairs) are an
explicit exception to the general rule that mapped-era rows reuse outbox identity. An immutable
evidence manifest enumerates the exact 496 canonical event identities and their payload hashes before
any migration action. Retirement requires an exact set and hash match against that manifest; any
discrepancy blocks the operation.

The exact Gate3c live-apply ordered sequence was:

1. Before maintenance, the Owner created `staged` generations per assignment; the Pi verified,
   persisted, and staged-acknowledged them; the server issued the signed activation authorization
   artifact; and the Pi verified and stored it.
2. Authority maintenance was acquired and ingest/admission for old generations was frozen; no new
   ingest was accepted on old generation fences.
3. The evidence manifest was verified against live canonical storage and the retirement set was
   prepared. The exact 496 identities and hashes matched while old generations were frozen. This
   read-only step recorded no `premap-retired` checkpoint.
4. In one authority database transaction, the exact set and hashes were re-verified, exactly 496
   immutable exclusion records were inserted, and checkpoint phase `premap-retired` plus the
   authorization artifact's `activation_id` were persisted. Physical `sensor_events` rows were not
   deleted or rewritten. Canonical readers and Gate3c anti-joined the exclusion table: physical
   count and physical root remained identical before and after the transaction, while canonical
   visible count decreased by exactly 496. The immutable evidence manifest was retained permanently.
   A crash before commit left neither exclusions nor checkpoint; a crash after commit left both as
   one atomic fact.
5. The operator invoked the Pi fence command with the retained authorization artifact. In one Pi
   SQLite transaction, the Pi recorded final old-generation watermarks, sealed ranges, switched to
   staged generations, and persisted the signed activation receipt.
6. The import operator received and verified the receipt out of band; the server atomically marked
   old generations `retired` and staged generations `active`, and recorded checkpoint
   `epoch-transitioned`.
7. The approved import manifest was applied/resumed through the receipt watermarks; new-generation
   outbox events remained buffered until maintenance release.
8. Independent Gate3c verification and repeat resume were completed, recording checkpoint
   `gate3c-verified`.
9. Maintenance was released only from a known-completed checkpoint state.

No premap-event-to-sample pairing is asserted or inferred at any step; no heuristic timestamp or
value matching is used. All pre-map local `sensor_samples` rows — including any rows whose
timestamps overlap with premap event observation times — migrate under deterministic legacy
identities.

### Unknown legacy provenance and lineage schema

### Oracle ora-9/ora-10 fault-accounting freeze

Before any runtime work, ora-9 and ora-10 freeze the canonical
`bw07-fault-accounting-manifest-v1` artifact. Top-level keys are exactly, in order:
`contract_version`, `operation_id`, `activation_id`, `source_namespace`,
`premap_evidence_manifest_sha256`, `rehearsal_metadata_sha256`,
`rehearsal_snapshot_sha256`, `rehearsal_mapping_manifest_sha256`,
`rehearsal_sensor_samples_high_water`, `entries`. Entry keys are exactly `fault_id`,
`sample_id`, `boundary`, `fault_row_sha256`, `sample_row_sha256`, `projections`.
Projection keys are exactly `projection_name`, `legacy_id`, `allocation_kind`.
Entries sort numerically by integer `fault_id`; projections retain frozen source order and every
`allocation_kind` is `legacy_import`. The 14-entry vector demonstrates 16 reading projections and
six heater-marker projections. Entries 12–14 bind sample ids 26514–26516 as post-rehearsal heater
markers; the rehearsal high-water is strictly below them. Legacy ids use the existing
`bw07-legacy-event-v2` length-prefixed derivation. Exact pre-resolution fault rows and source sample
rows are hashed as canonical ordered JSON plus LF. Raw values and fault detail appear only in those
hash preimages and never in the artifact.

The Pi persists fault accounting in `sensor_migration_fault_manifests` and
`sensor_migration_fault_bindings`. The Pi fence transaction is one atomic transaction containing,
in order: manifest accounting insertions;
the exact 14 unprovisioned-fault resolutions; seals for the accounted ranges;
the generation pointer switch; epoch advancement; and the signed receipt.
No step is visible independently. The transaction is retry-safe by the frozen
manifest hash and operation id: a crash before commit leaves no partial facts,
and a crash after commit is recognized as the same completed operation.

Phase 0 froze final metadata contract `bw07-pr3a-metadata-v3` and dry-run identity domain
`bw07-pr3-dry-run-v4`. The completed prepare, verify, and export stages were read-only toward live
fault state; export reproduced the exact durable bytes and hash. Any failed or crashed stage was
retried against the same immutable inputs and never rewrote or resolved a different fault set.
Capability delivery (manifest
tables, bindings, and verification tooling) must pass review, merge, green CI, and deployment before
any production manifest or final snapshot is generated. Missing capability blocks recovery rather
than falling back to defaults.

For rows ingested through the legacy path, the calibrated value is retained as the available value.
Raw fields are null on the import path. The authority schema represents this through immutable
sentinel legacy revisions scoped per `(terrarium, label)` to satisfy existing foreign-key
constraints; each sentinel revision explicitly claims unknown provenance and contains no fabricated
content or configuration. Migration lineage statuses are `raw_status=unknown` and
`revision_status=unknown`.

The durable migration lineage table uniquely binds each full legacy event identity (domain, namespace,
table, primary-key kind, primary-key bytes, projection name) to the canonical
`(producer_id, generation_id, sequence)` triple and additionally records the projection name,
snapshot hash and dry-run id binding, payload hash, and raw/revision statuses. The durable migration
checkpoint table binds operation id, snapshot SHA-256, dry-run id, DST policy, mapping manifest
SHA-256, all table and outbox watermarks current at that phase, and a required phase identifier
string; the phase field is not optional. Required phases include at minimum: `pre-apply`,
`premap-retired`, `epoch-transitioned`, `import-complete`, and `gate3c-verified`. The coordinator's
held-maintenance state records the old-generation ingest fence; it is not duplicated as a migration
checkpoint phase before any migration mutation has committed.

Strict import-only validation applies; live ingest rules are never relaxed to accommodate legacy
data. The shared writer coordinator alone is not a checkpoint ledger; durable lineage and checkpoint
tables are required schema distinct from coordinator state.

### Snapshot and apply

#### PR3a integration amendment

PR3a uses literal `rehearsal` and `final` modes. Both require absolute regular-file inputs for
the source DB, canonical allocation policy, source-mapping proof, and exact premap-evidence
manifest; output is an absolute nonexistent private directory. Rehearsal forbids an activation
receipt. Final requires the canonical receipt envelope and exact durable `receipt_json` equality,
then applies the receipt's sample high-water and old-generation sequence watermarks while
excluding new-generation events. The source is first copied with SQLite's online Backup API and
all subsequent work reads only that immutable snapshot.

Source timestamps may use either the frozen naive local ISO form or the daemon's mapped-era local
ISO form with an explicit numeric UTC offset. Offset-aware values are valid only when the numeric
offset and wall time round-trip exactly through the declared source IANA timezone; mismatched
offsets, `Z`, or other forms are malformed. The original timestamp bytes remain unchanged while
the selected instant is truncated to canonical UTC milliseconds.

The allocation contract is `bw07-pr3a-allocation-policy-v2`, with `migration_principal_id` and
exactly fifteen source-derived scopes. Existing exact producers and seven missing historical
scopes are retained as `existing_exact` or `reserve_missing_exact_scope`; producer, node,
generation, sequence, and sentinel fields are never inferred. The dry-run identity is
`bw07-pr3-dry-run-v3` and binds the allocation-policy hash in its ordered length-prefixed
components. PR3b, not PR3a, materializes the seven reserved producers and all fifteen retired
legacy-import generations atomically.

The retained private artifact set is `snapshot.sqlite3`, `allocation-policy.json`,
`source-mapping-proof.json`, `premap-evidence-manifest.json`, `mapping-manifest.json`,
`expected-ledger.jsonl`, `dry-run-report.json`, and final `metadata.json`; all are mode 0600,
canonical compact UTF-8 JSON/JSONL with one trailing LF where specified. Metadata is the sole
completion marker, written last after hashes and directory fsync. Consumers must reject incomplete
runs and rehash every artifact. The exact 496 premap rows are verified against Pi outbox
triples, hashes, event types, and absence of maps; they alone are reverse-map exemptions, while
their corresponding source projections remain legacy. Every other selected canonical outbox event
must reverse-map exactly, and values/timestamps/paths are excluded from reports.

PR3a validates each selected generation's complete reserved sequence range using
`sensor_outbox_sequences` in rehearsal mode and receipt watermarks in final mode. Physical rows must
cover every sequence from one through the boundary, with only an exact canonical `gap_marker`
allowed to cover an inclusive range. Every selected map must be consumed by exactly one emitted
source projection and exact outbox row; orphan, duplicate, partial, or missing relations block. For
mapped capture events, the stored event's config/calibration revision ids must equal the exact active
SQLite assignment, and the retained config/calibration bytes must hash to that assignment's exact
revision hashes. Coordinated map/outbox mutation therefore cannot relabel a mapped event into a
different revision lineage.
The generation set is the union of counter rows and physical outbox rows: a physical generation
without sequence authority, or any physical row above a stale authority high-water, blocks.

The production allocation policy is not merely shape-valid: it pins the reviewed migration
principal, one node, all fifteen exact scope/producer pairs, eight `existing_exact` and seven
`reserve_missing_exact_scope` allocation modes, and one dedicated legacy generation. The source
proof contains exactly the two reviewed historical commits and exact narrow, heater, and eight
predecessor mappings; additional duplicate evidence entries are rejected.

PR3a begins by creating an immutable SQLite backup snapshot through SQLite's supported backup
mechanism, never by copying live database/WAL files. It records the snapshot SHA-256, schema
fingerprint covering both `sensor_samples` and `sensor_readings`, source namespace, explicit source
IANA timezone, integer row-id high-water for `sensor_samples`, and a per-table coverage summary
for `sensor_readings` using exact text-key count plus a sorted-key digest. Bounded metadata examples
appear in the dry-run report; raw row values are never printed. Every timestamp is classified as
valid, ambiguous, nonexistent, or malformed. Dry-run reports the selected DST policy and
projection counts and examples without mutation; ambiguous/nonexistent values are never silently
interpreted using the host timezone.

PR3b was the disabled import/apply operation and was never live-applied before the full Gate3c
sequence. The completed historical operation used the exact approved snapshot hash and dry-run id,
the shared coordinator, and durable checkpoints in the dedicated checkpoint table. During the live
Gate3c sequence, the approved import manifest was applied against the frozen watermarks established
at the epoch fence boundary: unmapped rows received deterministic legacy identities; rows with an
exact valid map entry reused outbox identity and were excluded from the deterministic-legacy-id
assertion; the sets did not overlap. Resume used the same snapshot/hash/policy/watermarks and
introduced no duplicate or skipped committed rows.

### Gate3c evidence and adversarial coverage

The V7→V8 migration and Gate3c importer/verifier execution described by this section are historical
evidence only. The one installation has completed the forward-only transition, and the obsolete Node
operator and verifier executables have been removed; there is no supported command-line rerun or
release procedure. Retain the durable checkpoint graph, operation identity, artifact hashes, roots,
counts, watermarks, completion state, and adversarial results as evidence, but do not treat this
section as runnable operator guidance.

No fence or all-phases command exists. The importer hashes `expected-ledger.jsonl` as
opaque bytes but never decodes, parses, line-counts, or compares its entries. It independently
enumerates every in-boundary source projection and requires exact manifest bijection.

Import chunks use a fixed limit of 500 persisted in `pre-apply` and `import-complete`. Manifest
ordinal is zero-based; chunk ordinal is one-based; chunk `k` covers exactly
`[(k-1)*500,min(k*500-1,N-1)]`. Each chunk root is SHA-256 over concatenated compact UTF-8 JSON+LF
records with keys in this exact order: `manifest_ordinal,legacy_id,event_id,producer_id,
generation_id,sequence,payload_hash,event_type,allocation_kind`. There is no BOM, blank line,
wrapper, or extra byte. Resume rehashes every durable chunk and requires checkpoints and lineage to
form one exact prefix from ordinal zero before writing the next chunk atomically.

The source verifier and the importer must not share projection enumeration, identity construction,
or transformation code; they are independently implemented. The source-side expected-ledger
implementation and the Node actual-side implementation are independent; the migration lineage table
joins their identities. The source verifier owns the expected ledger, reads it only from immutable
source artifacts, and is structurally independent from the importer; the importer never consumes
the expected ledger. The server verifier reconstructs the actual canonical payload from stored
columns using Node canonicalization, then compares stored hash versus recomputed actual, and actual
versus source expected; these two comparisons are never collapsed into one.

**Canonical event id (`event_id`).** The `event_id` field in the expected ledger and in the
mapping manifest is the lowercase 64-character SHA-256 hex of a length-prefixed preimage. The
preimage is the concatenation of exactly four components, each independently prefixed by its byte
length as an unsigned 64-bit big-endian integer (8 bytes), with no delimiter between components:

1. domain string `bw07-canonical-event-id-v1`, exact UTF-8 bytes
2. `producer_id`, exact UTF-8 bytes
3. `generation_id`, exact UTF-8 bytes
4. `sequence` as minimal unsigned decimal ASCII (no leading zeros, no sign character)

The lineage table and mapping manifest carry the same canonical `(producer_id, generation_id,
sequence)` triple; the verifier derives `event_id` from that triple using this exact rule and
blocks on any mismatch with the expected ledger. No alternative derivation is permitted.

**Mapping manifest.** The mapping manifest is the allocation authority for legacy identity →
canonical identity assignment. It enumerates every legacy event identity, its `event_id` (derived
as above), and its canonical `(producer_id, generation_id, sequence)` triple, plus the sentinel
config revision id and payload hash and the sentinel calibration revision id and payload hash for
each `(terrarium, label)` in scope. No importer or verifier may guess or infer allocations not
present in the manifest. The manifest is serialized as canonical UTF-8 JSON with a single trailing
LF: an object with key `"entries"` whose value is an array sorted ascending by legacy identity
string, where each element has keys in exactly this order: `legacy_id`, `event_id`, `producer_id`,
`generation_id`, `sequence`, `sentinel_config_revision_id`, `sentinel_config_revision_sha256`,
`sentinel_calibration_revision_id`, `sentinel_calibration_revision_sha256`. No other keys, no
whitespace beyond structural JSON, one trailing LF. The mapping-manifest SHA-256 is the lowercase
SHA-256 hex of these exact retained artifact bytes.

**Expected ledger.** The expected ledger is a canonical JSONL file: one JSON object per line,
each line terminated by LF, with a single trailing LF after the final line. Lines are sorted
ascending by legacy identity string. Each line's keys appear in exactly this order: `legacy_id`,
`event_id`, `payload_hash`. The `event_id` on every line must match the derivation rule above
applied to the triple in the mapping manifest; the verifier blocks any mismatch. The
expected-ledger-root SHA-256 is the lowercase SHA-256 hex of these exact retained artifact bytes.
The source generator produces this file independently from the importer; no transformation or
enumeration code is shared.

**Checkpoint phase field.** Every checkpoint row in the durable migration checkpoint table must
include an explicit phase identifier. Required fields per row: operation id, snapshot SHA-256,
dry-run id, DST policy, mapping manifest SHA-256, all table and outbox watermarks current at that
phase, activation id (where applicable), and a phase identifier string. Required phases at
minimum: `pre-apply`, `premap-retired`, `epoch-transitioned`, `import-complete`,
`gate3c-verified`. The phase field is required in the feature contract schema, not only in tracker
wording.

**Dry-run ID.** The dry-run id is the lowercase 64-character SHA-256 hex over a length-prefixed
ordered component sequence. Contract version string is `bw07-pr3-dry-run-v3`; existing v1 ids are
rejected rather than upgraded. Components and their order, each component as exact UTF-8 bytes
prefixed by its byte length as an unsigned 64-bit big-endian integer:

1. contract version `bw07-pr3-dry-run-v3`
2. snapshot SHA-256 as lowercase ASCII hex
3. source IANA timezone string
4. DST policy string
5. allocation-policy SHA-256 as lowercase ASCII hex
6. pre-map-evidence SHA-256 as lowercase ASCII hex (over exact retained evidence artifact bytes)
7. mapping-manifest SHA-256 as lowercase ASCII hex (over exact retained manifest artifact bytes)
8. expected-ledger-root SHA-256 as lowercase ASCII hex (over exact retained ledger artifact bytes)

The dry-run id is computed once from immutable inputs and binds every subsequent apply.

**Independent Gate3c verifier and operator boundary.** PR3c supplied an independent post-fence
verifier; it does not execute the live Gate3c sequence or change the read-authority boundary. Its
historical status evidence reported the coordinator and checkpoint graph. Its read-only
authority database and compared the immutable `postfence_final` artifact set against the actual
database. The completed record transaction performed the same verification and recorded the
`gate3c-verified` checkpoint plus exactly eight child watermark rows copied from the
`epoch-transitioned` receipt watermarks. The removed CLI had accepted only historical
status/verification modes; none of those command forms is a supported executable instruction now.

The verifier independently enumerates source projections and reconstructs actual canonical event
payloads. It compares the expected and actual ordered `(event_id, payload_hash)` pair roots
separately: the expected root is derived from the independent source projection set, and the
actual root is derived from stored canonical events after verifying each stored hash against
Node canonicalization. It also compares expected versus actual ordered aggregates by
`(terrarium_id,event_type)` — count and minimum/maximum observation time — and by
`(terrarium_id,event_type,producer_id,generation_id)` — count and minimum/maximum sequence.
The report retains the actual verification root, checkpoint identity, event counts, both aggregate
families, and drain aggregates. Drain verification requires all eight receipt watermarks, complete
physical sequence coverage through each final sequence, validated gap markers, and no old-
generation row beyond its watermark. The completed record evidence required the exact held importer
coordinator state (`owner=bw07-pr3b-importer`, `type=import`, `scope=all`, `phase=held`) and
confirmation that the app had gracefully stopped; it was not a live fence, import, release, or
read-cutover operation.

Gate3c passes only when, for every source table and terrarium, expected canonical projections through
the final watermarks equal migrated events one-for-one; per-projection canonical payload hashes
match the independently generated expected ledger; `event_id` values in the ledger match the
canonical derivation rule exactly; duplicate and heater-marker multiplicities match; every
timestamp classification and gap is accounted for; and rerun/resume produces zero new identities
or hash changes. It also proves the 496 pre-map canonical events were verified and retired while old generations
were frozen, the activation receipt and `activation_id` checkpoint are present, the epoch
transition commit is recorded, all applicable final outbox watermarks were drained through the
receipt watermarks, and the fresh mapped generations are active. It compares ordered
per-terrarium/type counts, min/max timestamps, sequence ranges, and an aggregate hash over sorted
`(event_id, payload_hash)` pairs.

Explicit adversarial cases must pass: omitted projections, duplicate projections, swapped
projections across terrariums, altered payload hashes, map conflicts, incomplete tails, mismatched
`event_id` derivations, and missing activation receipt each produce a distinct mismatch that blocks
PR4. Any mismatch preserves the target DB and all checkpoints; Pi reads remain authoritative.

## Configuration generations and cutover

Identity provisioning and authority cutover are deliberately separate steps. **PR1c** provisions
identity only: the server issues producer generations and immutable config/calibration revisions,
and a Pi obtains, validates, persists, and acknowledges them before capture. This lands before the
outbox because every buffered event must carry the generation and revision ids that were in effect
when it was captured — an event stamped at send time would be relabeled into whatever generation is
current then, which the buffered-event rule below forbids. PR1c moves no authority: the Pi still
decides its own configuration and heater behavior, and legacy acquisition continues unchanged.

Transport is the `POST /api/node/v1/provisioning` route frozen in [Provisioning v1](#provisioning-v1).
Generations and fences are **never** created by that route. Issuance is an Owner app-control action
taken when a node or its assignments are enrolled or changed; the node route only reads what already
exists and records acknowledgment. `fetch` is strictly read-only and idempotent, so polling it can
never mint a fence, and `acknowledge` mutates acknowledgment state alone — never a generation,
fence, event, or outbox row.

Before PR5a, a server-issued revision is a *record of what the Pi actually runs*, not an
instruction. PR5a changes that boundary: process-start `SENSOR_CONFIG_SOURCE` is the sole
configuration authority selector for both sensor services. It accepts exactly `pi` or `server`,
defaults to `pi`, and any other value prevents daemon/API startup. The choice is made once at
process start; there is no request, cycle, error, or network fallback.

In `server` mode, both `sensor-daemon` and `sensor-api` load the same protected environment file.
The Pi's `sensor_capture_assignments` rows with `slot=active` are the exact acknowledged-byte,
offline-applied cache of server authority. Acquisition has no network dependency: it loads the
active SQLite payloads for its map and calibration, refreshes them between cycles, and retains the
last successfully loaded server configuration across a transient SQLite read failure. Startup
fails closed unless a complete valid active set is available. It never falls back to local JSON;
those files remain untouched rollback evidence.

For non-sentinel physical assignments, config is exactly an UTF-8 JSON object with only `channel`
(integer 0..7), `terrarium` (valid lowercase slug), and `label` (nonblank string). Calibration is
exactly an UTF-8 JSON object with only finite numeric `temp_offset_c` and `humidity_offset_pct`.
Payload validation is per assignment, and exact bytes are rehashed against stored SHA-256. A
complete active set has unique channels and unique `(terrarium,label)` pairs. Unsupported schemas,
including legacy sentinel payloads used as runtime physical configuration, fail closed rather than
being generalized. The current live gen-2/fence-2 set has eight physical rows, matching hashes and
the local map; calibration is empty/default with all retained offsets finite zero, so activation
creates no generation, fence, config, or calibration.

The node submits its effective config and calibration as exact bytes when an assignment is enrolled
or changed; the server persists those bytes verbatim as the immutable revision payload, and both
sides hash exactly those bytes as described in [Provisioning v1](#provisioning-v1). The Pi retains
the same byte string it submitted and rehashes it, so neither side ever reserializes.
An acknowledgment is accepted only when the node-supplied config and calibration
hashes equal those server-computed hashes; a node-supplied hash is never stored as a bare assertion.
PR2a capture is gated on this: an event may only be stamped with a generation and revision ids whose
acknowledgment is durable and hash-matching, and the Pi rechecks its retained effective config and
calibration bytes against the acknowledged hash before every capture. Capture blocks — visibly,
without inventing lineage — when provisioning is absent, unacknowledged, stale, or mismatched. False
revision lineage would corrupt Gate3c parity and PR6a lineage alike.

PR5a makes logical configuration server-authoritative without moving heater execution, reusing the
generations PR1c already issues. Exactly one producer is active for each
`(terrarium, label, generation)` and node assignment, while multiple non-overlapping hubs may remain
active. Stale fences cannot ingest.

PR5b changes app control/read APIs and UI to that authority. “Start fresh” creates a new generation
and fence; assignment changes never purge history. Buffered events retain their original generation
and are either accepted under its authorized closing window or rejected visibly—they are never
relabeled into the new generation. Before any PR5b pointer switch, dormant controls or GET may roll
back to the PR5a configuration boundary. After the first local pointer switch, configuration and
control recovery is forward-only; PR4 server history reads remain server-authoritative and are not a
PR5b rollback surface.

### PR5b application assignment authority

#### Phase C contract correction (Oracle `ora-92`)

This correction supersedes contrary Phase C sketches. Phase B is the merged V8 foundation; Phase C is
currently a contract correction, not implementation. No dormant sidecar, copy, or shadow database is
permitted. V7 remains canonical until reviewed in-place migration. In V7 mode the legacy Pi-backed GET
map remains available; new PUT/cancel requests and all v3 machine modes return retryable `503
SENSOR_ASSIGNMENT_V8_UNAVAILABLE`. After migration an explicit runtime selector chooses V8 and startup
fails on schema/fingerprint mismatch; it never falls back to V7. Earlier experimental V8 copies are
rejected by the new fingerprint.

Credential pins permit active-to-overlap rotation only. Revoke, delete, and finalize remain blocked
while pinned and map to typed `SENSOR_CREDENTIAL_PINNED`; rotation never changes the pinned signer or
stored artifact bytes.

The browser surface is exactly `GET /api/sensors/map`, `PUT /api/sensors/map`, and
`POST /api/sensors/map/cancel` with exact body `{ "operation_id": "<uuid>" }`. Public projections expose
only node id/version, channel/terrarium/label, pending operation id/intent/phase/block, and desired
probes. They expose no authority IDs/revisions/payloads/signatures/set hashes. All responses are
`Cache-Control: no-store`.

The hot path uses a secure V8 request opener checking path, mode, fingerprint, pragmas, and basic
integrity; it does not rescan historical artifacts. Each request opens one DB/domain scope and closes
it in `finally`. The domain never accepts an opener, and routes/services never import stores.

The composition owner is `sensor-authority-group`. It exposes the legacy service,
`withAssignmentRequest(fn)`, `assignmentControlsEnabled: false`, `assignmentPublishEnabled: false`,
and `runtimeSchema: v7` by default. Rollout is stop, in-place migrate, V8-aware deploy, select V8 with
flags off, parity, publication, then controls under review. Recovery ignores disable flags: controls
block only new PUTs, while requested work remains cancellable.

Exact APIs are `listNodeMaps`, `fetchTransition`, `acknowledgeTransition`, `acceptReceipt` (tx1),
`commitAcceptedReceipt` (tx2), `blockReceiptCommit`, and `authorizeIngestInTransaction`. Lane A owns
domain/schema/store/new v3 canonical and service/minimal ingest/machine routes and does not edit auth.
Lane B owns the browser route/service, sensor-authority-group/composition/authorization/audit/browser
compatibility/config. Lane A precedes Lane B. Exact mode limits, unchanged outer v1 signing, fetch
limiter, audit names/redaction, no-store responses, and the acceptance gates below are binding. V3
ACK and receipt retain provisioning's cumulative 10-per-15-minute limits by both credential and node.
Signed V3 fetch uses only its independent one-per-second per-node limit: the worker must perform a
reconciliation fetch, wait one second, then perform a publication fetch every five-second cycle, so
also charging the legacy cumulative quota permanently rate-limits healthy idle reconciliation.
Legacy v1/v2 provisioning retains its cumulative quota unchanged. Audit event names are exactly
`sensor_assignment_requested`, `sensor_assignment_cancelled`, `sensor_assignment_activated`, and
`sensor_assignment_blocked`. Their data is limited to operation/node identifiers and request/set/receipt
hashes; payloads, revisions, signatures, and credentials are forbidden. No implementation is
authorized here.

#### Integrated PR5b canary implementation (historical)

The integrated canary implementation was based on terminal-green base `ea6e002` and included the
offline V7→V8 operator and minimum Owner canary UI/server enforcement. It is superseded historical
implementation context, not a production procedure. The migration completed forward-only with the
approved private-backup, hash, WAL-header, and locked-token safeguards; source bytes were not
rewritten and exact V8 replay was permitted only after full validation. The canary UI behavior and
its handoff are likewise historical; Phase E is now the active assignment-authority surface.

The canary UI is limited to an installation-wide authority-first current map, explicit node selection
when multiple nodes exist, and one exact existing non-heater scope. It fixes `start_fresh` and
`preserve`, submits the complete current/requested map, and displays exact phase, intent, history, and
block metadata. Only requested-unblocked cancel is available. There is no add/remove/relabel,
scan/fleet, or publish workflow. Publication remains an environment/operator flag and the Owner
checkpoint remains outside the UI.

Phase C acceptance additionally requires:

- default V7 creates or migrates no V8 database and causes no existing behavior drift;
- every V8 browser or v3 request uses exactly one DB/domain scope closed on every success or error;
- golden v1/v2 bytes, headers, limits, and rate behavior remain unchanged;
- Owner, Demo, install-wide, and `Cache-Control: no-store` behavior is proven for every browser path;
- V8 runtime parity covers ingest, history, credential proof, provisioning v1/v2, and module-load
  contracts; and
- the full blocking repository CI and sensor pytest suites pass.

PR5b is a durable contract amendment, not a runtime activation. The Owner-only install-wide browser
API is exactly `GET /api/sensors/map` and `PUT /api/sensors/map`; pre-publication operations have an
explicit cancel action. CAS is node-scoped: `base_version` is that node's SHA-256 canonical active-map
version, so disjoint nodes may transition concurrently. GET returns the active map/version and pending
desired operation until commit. Browser PUT keys are exactly
`operation_id,node_id,base_version,intent,history_policy,probes,reset_scopes,confirm_remove_all`;
`history_policy` is exactly `preserve`, and the browser never supplies authority IDs, hashes, payload
bytes, generations, or fences. Every accepted request, including an exact no-op, has an immutable
operation-id/request-hash/result record. A no-op is terminal `no_change`, creates no transition or
staged generation, consumes no pending slot, and does not advance node version. Exact retries return
the same result; conflicting reuse is `SENSOR_ASSIGNMENT_OPERATION_CONFLICT`; stale versions and an
unresolved node operation are 409s. Added scopes hold global unique `(terrarium,label)` reservations
from request through matching terminal transaction.

The state machine is `requested → published → acknowledged → switched → committed`, with
`cancelled` only from `requested`; `blocked` records the exact prior phase and forward-recovery need.
Pi fetch publishes atomically. Receipt transaction one stores the exact verified receipt as `switched`;
transaction two commits generations, closing watermarks, map version, and `committed`. A conflict after
Pi switch is blocked and repaired forward, never cancelled. Save requires empty reset scopes. Empty
active plus empty desired is a no-op; removing a nonempty map requires `confirm_remove_all:true`.
`start_fresh` requires false remove-all, desired probes exactly equal active, and a nonempty reset
subset. Save retains unchanged scope/channel, replaces changed scope with a higher-fence generation,
adds a fresh producer/generation at fence 1/default calibration, and retires removals at activation.
Relabel/move is remove plus add; cross-node move is remove then add, not atomic. Channel-only change
retains calibration bytes/id and creates new config for a strict pair. For a migrated PR5a legacy pair,
it creates new strict config and calibration revision ids; calibration numeric values are preserved,
encoded as finite shortest JSON numbers, and negative zero normalizes to zero. Re-add never reactivates
retired identity.
`start_fresh` changes selected scopes to higher-fence generations, reusing revision bytes; others are
retained. History is always preserved and one authorization/receipt covers nullable old/new sides.

The machine boundary remains signed `POST /api/node/v1/provisioning`; v1/v2 remain byte-compatible.
V3 adds exactly `config-transition-fetch`, `config-transition-ack`, and `config-transition-receipt`.
Config is exact compact ordered `channel,terrarium,label` JSON (maximum 512 UTF-8 bytes); calibration
is exact compact JSON (maximum 128 bytes), with default bytes exactly
`{"temp_offset_c":0,"humidity_offset_pct":0}` and no LF. Encoded envelope limits are fetch 1/16 KiB,
ACK 16/64 KiB, and receipt 32/4 KiB; fetch is at most once per second per node with bounded backoff.
The 64 KiB ACK response cap is the shared provisioning response bound and an explicit DoS limit;
request, fetch-response, and receipt limits are unchanged.
Fetch includes `allow_publish`: enabled sync sends true, disabled/recovery false and retrieves only
already-published work. ACK binds the complete ordered staged assignment ids/hashes and returns a
config-specific authorization and fence grant, distinct from Gate3c. Receipt binds operation/set,
authorization/grant hashes, retained/new pointers, old final seals, and local commit time. Transport
may be re-signed by a current credential, but a pinned credential cannot be finalized while published
work is unresolved.

#### V3 exact wire shapes

All V3 request/response documents use compact UTF-8 JSON, the exact key orders below, no duplicate
keys, and no trailing LF. The existing machine-request envelope signs those exact body bytes using
the Provisioning v1 nonce/expiry/node/credential HMAC convention; the artifact signatures below are
additional durable signatures.

One **revision** object has exactly `id,sha256,payload`; `payload` is the exact config/calibration JSON
string and `sha256` hashes its UTF-8 bytes. One **pointer** object has exactly
`terrarium_id,label,producer_id,generation_id,fence,config_revision,calibration_revision`, where both
revision values use that revision shape. A transition **entry** has exactly
`terrarium_id,label,old,new`; each side is JSON `null` or a pointer. Every pointer/set/entry array is
sorted by UTF-8 byte order of `(terrarium_id,label)`. Retained entries have byte-identical old/new;
replaced have both sides; added have null old; removed have null new.

The canonical **node-map document** has exact keys `node_id,probes`, with ordered active pointers;
`node_version` is SHA-256 over its exact compact bytes. The desired map uses the same shape and
`desired_version` derivation. The canonical normalized browser **request document** has exact keys
`operation_id,node_id,base_version,intent,history_policy,probes,reset_scopes,confirm_remove_all`;
each `probes` object has exact ordered keys `channel,terrarium,label`, with integer channel and the
normalized lowercase terrarium/nonblank label, sorted by numeric channel; duplicate channels and
duplicate normalized `(terrarium,label)` scopes reject the whole request before hashing. Each
`reset_scopes` object has exact ordered keys `terrarium,label`; scopes must be unique and are sorted
by UTF-8 byte order of `(terrarium,label)`. Normalization removes only leading/trailing ASCII TAB,
LF, CR, and SPACE; terrarium ASCII `A-Z` becomes `a-z` and must then match the frozen slug grammar;
labels retain case, must contain 1–64 Unicode scalar values after trimming, and reject C0 controls,
DEL, and unpaired surrogates. Reset scopes use those identical terrarium/label rules.

Every language uses the same request canonical JSON encoder: fixed object key orders from this
contract; arrays in their specified order; integers as minimal base-10 digits; booleans as lowercase
`true`/`false`; no null except where explicitly permitted; no whitespace or LF. Strings use double
quotes, escape quote and backslash as `\"` and `\\`, use `\b,\t,\n,\f,\r` for those five controls,
escape any other U+0000–U+001F code point as lowercase `\u00xx`, never escape `/`, and encode every
other Unicode scalar directly as UTF-8 (never `\u` surrogate pairs). Inputs containing an unpaired
surrogate reject. This encoder, not implementation-default `JSON.stringify`/`json.dumps` behavior,
produces all request/version/set/hash preimages.
`request_sha256` hashes these exact normalized compact bytes. The canonical **operation-set document** has exact
keys `intent,retained,replaced,added,removed`, using ordered entry arrays;
`operation_set_sha256` hashes its exact compact bytes. None of these hash preimages has a trailing LF.

Fetch request bytes are exactly
`{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"<id>","allow_publish":<boolean>}`.
The response has exact keys `mode,protocol_version,operation,operation_sha256,signing_credential_id,
signature`. `mode` is `config-transition-fetch`, protocol is `v3`, and `operation` is JSON null or the
object with exact keys `operation_id,node_id,intent,base_version,desired_version,request_sha256,
created_at,published_at,retained,replaced,added,removed,operation_set_sha256`; timestamps are integer
UTC epoch seconds. `operation_sha256` is SHA-256 over exact compact operation bytes, or over the four
ASCII bytes `null`. The 64-lowercase-hex signature is HMAC-SHA-256 under the pinned node credential
over u64-BE length-prefixed UTF-8 components `bw07-config-transition-fetch-v1`, `node_id`,
`operation_sha256`, concatenated without delimiters.

ACK request keys are exactly `mode,protocol_version,node_id,operation_id,request_sha256,
operation_set_sha256,staged`; mode is `config-transition-ack`, protocol is `v3`, and `staged` is the
complete ordered new-pointer array. It is all-or-nothing and idempotent. Authorization artifact bytes
are compact JSON plus one LF with exact keys `contract_version,operation_id,node_id,intent,
request_sha256,operation_set_sha256,old_set,new_set,expires_at`; contract version is
`bw07-config-activation-v1`, and old/new sets are complete ordered pointer arrays. Grant bytes are
compact JSON plus one LF with exact keys `contract_version,operation_id,node_id,authorization_sha256,
operation_set_sha256,old_set,new_set,granted_at_ms,expires_at`; contract version is
`bw07-config-fence-grant-v1`. Each artifact SHA-256 hashes its exact bytes. Each artifact envelope has
exact keys `artifact,sha256,signing_credential_id,signature`, where `artifact` is the exact JSON string
including LF. Its 64-lowercase-hex HMAC-SHA-256 signature covers u64-BE length-prefixed UTF-8 domain,
`operation_id`, `signing_credential_id`, and artifact hash; domains are respectively
`bw07-config-activation-v1` and `bw07-config-fence-grant-v1`. The signer is the active node credential
selected and pinned atomically when the operation is published; its exact credential secret signs both
artifacts. That pinned credential may not be revoked, finalized, or have its secret deleted while the
operation is unresolved; every such mutation rejects atomically with a typed conflict. Rotation may
create a new active transport credential, but cannot change either
artifact signer id, artifact bytes, hash, or signature. ACK response keys are exactly
`mode,protocol_version,node_id,operation_id,operation_set_sha256,authorization,grant`; authorization
and grant are those complete envelopes, exposing both hashes and signatures.

The Pi canonical receipt artifact is compact JSON plus one LF with exact keys `contract_version,
operation_id,request_sha256,operation_set_sha256,authorization_sha256,grant_sha256,retained,new,
old_seals,local_committed_at`; contract version is `bw07-config-transition-receipt-v1`, retained/new
are complete ordered pointer arrays, and old seals are ordered by `(producer_id,generation_id)` with
exact keys `terrarium_id,label,producer_id,generation_id,final_sequence`. Receipt request keys are
exactly `mode,protocol_version,node_id,operation_id,receipt,receipt_sha256,signing_credential_id,
signature`; mode is `config-transition-receipt`, protocol is `v3`, `receipt` is the exact stored
artifact string including its LF, and `receipt_sha256` hashes those exact bytes. Signature is
HMAC-SHA-256 over u64-BE length-prefixed UTF-8 `bw07-config-transition-receipt-v1`, `operation_id`,
`receipt_sha256`. Exact stored receipt bytes replay unchanged; transport signer may rotate for the
same node. Receipt response keys are exactly `mode,protocol_version,node_id,operation_id,
receipt_sha256,committed,state`. Authorization is re-fetched and verified after ACK and after a lost
ACK response before switching.

Closing authority is each retired generation's final sequence, not time. Receipt commit requires a
safe final sequence at least the server max (including gap `range_end`) and exactly equal to the Pi
seal. After commit, only same-node/scope/revision lineage at `<= final_sequence` is accepted; missing
and exact duplicate retries remain accepted indefinitely, conflicts reject the whole batch, and above-
bound events/gaps are terminal typed errors. ACK remains contiguous-through and capped. Old envelopes
remain durable; a globally bounded round-robin sends at most eight old sealed batches per cycle (one
attempt per sealed scope), then one bounded active batch per scope. Failed old attempts consume a slot,
so old tails cannot starve active telemetry.

The Pi keeps an append-only/idempotent crash ledger (`fetched`, `staged`, `acknowledged`,
`switched/receipt-pending`, `committed`, `blocked`) with exact operation/artifact hashes. Startup and
disabled-sync reconciliation always fetch with `allow_publish:false` before enabled publication.
Sync disable stops new fetches, not staged/receipt recovery. Restaging, authorization verification,
receipt submission, and pointer switch are idempotent; pointers, seals, new pointers, and receipt are
one SQLite transaction. Acquisition and heaters never wait on network activity.

On every restart, and before any fetch while sync is disabled, the Pi submits a persisted
`receipt-pending` receipt first using its exact stored bytes. It must resolve that operation before
fetching another one. A crash after publication but before local ledger persistence is reconciled only
with `allow_publish:false`; enabled publication is forbidden until that pass succeeds. Disabling sync
stops new publication, not receipt replay or forward recovery. Cancellation is valid only in
`requested`; publication through ACK is complete-or-forward-repair, local switch requires receipt
recovery, and committed work can only be disabled or compensated by a new generation using prior exact
payloads. No old binary, pre-V8 database, old fence, or stale Pi JSON may be deployed/restored after
the corresponding migration or pointer switch.

The frontend renders saved server probes while scan is offline; scan only annotates matching channels
and can never remove an assignment. Explicit final-row removal confirms. Pending work shows active map,
desired diff and phase; published-or-later controls are read-only, requested may cancel, and blocked
shows forward recovery without purge or old-fence rollback. Room Reference is staged before request;
unused reserved zones survive later staging failure. Operation/receipt/state tables are durable audit;
auth audit records identifiers and set hashes only. Control and Pi sync are default-off; V8 is
forward-only and deployment creates no operation/reset. After a pointer switch, stale Pi-JSON rollback,
old-fence reactivation, and old-DB restore are forbidden: roll forward.

Pre-mutation audit failure may reject the operation before durable mutation. A post-commit auth-audit
failure is an operational fault: it must be surfaced and repaired, but cannot undo the committed
operation, mark activation failed, release its reservation early, or create a compensating rollback.

### PR5b Phase B schema addendum

This is the reviewed schema/domain foundation boundary. It adds no runtime activation and does not
authorize a live assignment transition.

- V8 rebuilds `sensor_producers` without V7's `UNIQUE(node_id,terrarium_id,label)`, preserves every
  V7 row exactly, and adds only a non-unique lookup index for that scope. Active ownership remains
  one active capture generation plus pending scope reservations. Re-adding a retired scope always
  receives a fresh producer and never rebinds the retired producer.
- Durable operation phase has exactly two legal paths: `requested → cancelled`, or
  `requested → published → acknowledged → switched → committed`. Cancellation is never legal after
  publication. `blocked_code`, `blocked_from_phase`, and `blocked_at_ms` are an
  overlay on the unchanged phase. Clearing the overlay resumes that same phase. Every phase,
  block, and clear mutation appends its state event in the same transaction.
- Authorization and grant `expires_at` is exactly the operation-lifetime sentinel
  `9007199254740991`, valid only while that exact operation is unresolved. The authorization/grant
  artifact pair is an immutable singleton; no superseding artifact generation is permitted.
- `operation_id` is exactly lowercase RFC 4122 UUID v4/variant text (`8-4-4-4-12`, version `4`,
  variant `8`, `9`, `a`, or `b`). Channels are integers `0..7`; the desired map is complete and
  contains `0..8` probes subject to the remove-all rules. `start_fresh` reuses immutable revision
  ids and exact bytes for selected unchanged scopes, changing only generation and fence.
- Credential pin protection is universal and DB-aware. Revoke, finalize, and delete reject an
  unresolved published pin. There is no direct operational filesystem delete. The order is DB
  revoke plus proof of unpinned, idempotent file deletion, then durable finalization. A crash may
  retain a revoked secret, but must never delete a pinned secret.
- Phase B storage uses canonical BLOB-plus-hash bytes. Its table categories are separated into
  node maps, immutable requests/probes/reset scopes, mutable operation projection, immutable
  entries, reservations, state events, publication, activation artifacts, receipts, and closing
  watermarks. Schema-v8, canonical, and assignment-domain modules are separate from V7 modules.
  One `FULL BEGIN IMMEDIATE` V7→V8 migration performs exact V7 fingerprinting, producer rebuild
  with row equivalence, canonical node-version seeding, integrity/FK checks, and version-8 commit.
  A pre-commit crash reopens exact V7; a post-commit crash exposes exact V8. V7 inspectors remain
  immutable and reject V8; V8/current inspectors are separate.

Phase B evidence must include private production V7 backup table roots; SIGKILL points at producer
rebuild and migration commit; lock contention; V7 inspector preservation and old-binary rejection;
producer uniqueness rebuild and fresh re-add proof; blocked-overlay state events; operation-lifetime
artifact validity; and credential-pin crash ordering. The evidence must preserve prior PR5b and
production evidence and must not expose private production values.

#### Owner-approved migration-only compatibility profiles (Oracle ora-80)

PR5b's canonical new configuration authoring remains the compact exact UTF-8 JSON object with keys in
the order `channel,terrarium,label`, with no whitespace or trailing LF. The V7→V8 migration alone
recognizes the inseparable pair `pr5a-active-config-v1` and `pr5a-active-calibration-v1`. Both must be
present as the active pair; mixed canonical/legacy pairs or a missing member reject. The config legacy
payload bytes are exact
UTF-8 indent-2 JSON: opening brace and LF; two ASCII spaces then the `"terrarium"` key, a colon, one
space, and its frozen JSON string; comma and LF; two spaces then the `"label"` key, a colon, one space,
and its frozen JSON string; comma and LF; two spaces then the `"channel"` key, a colon, one space, and
one digit `0..7`; LF, closing brace, and exactly one final LF. There is no BOM,
CR, blank line, alternative spacing/indentation/escaping, or other key order. Quote/backslash use JSON
escapes; slash and valid non-ASCII scalars remain literal. This is a migration compatibility exception,
not a second authoring format. The calibration legacy payload is exact UTF-8, at most 128 bytes, and
has this shape with the first byte `{` and one final LF:

```text
{
  "temp_offset_c": <N>,
  "humidity_offset_pct": <N>
}
```

There is no leading space before the opening brace, BOM, CR, blank, extra, or alternate whitespace.
`<N>` must match
`-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?`; decoded values are finite and nonboolean.
Exact finite lexemes, including negative zero, exponents, and fractions, are preserved without
recanonicalization.

Migration admission is limited to an exact active `purpose=capture` record whose acknowledged V7
lineage matches producer, scope, generation, revisions, fence, and hash, and passes the complete
channel, scope, and count rules. The migration preserves the exact revision id, payload bytes, and
hash without rewrite, duplicate, new generation, or new fence; the seeded pointer carries those exact
values. The pure internal stored-pointer boundary is used only by V7→V8 seed, V8 inspection, and
retained/start_fresh composition. `add`, relabel, and channel-change author canonical new bytes.
Owner-approved legacy channel conversion creates a new strict pair: config reflects the new channel,
calibration preserves decoded finite numeric values under strict compact encoding, and both receive new
revision ids. No
normal `canonicalNodeMap`, browser, machine, or new-authoring/domain API accepts either legacy profile.

This amendment is migration-only and records Owner approval for arbitrary finite offsets. Evidence must
prove exact pair names, bytes, ids, hashes, active acknowledgment, lineage, scope/channel/count,
pointer preservation, and rejection without private values. PR6a must preserve
the admitted revision bytes and hashes exactly in logical backup/restore lineage. After V8, recovery
is forward-only: no V7 binary, legacy profile input, stale Pi JSON, old fence, or old database restore
may be used to roll back a pointer switch.

## Phase D — Pi transition and recovery (Oracle `ora-105` freeze)

Phase D is an independent, default-off worker, distinct from Gate3c. SQLite is the sole authority:
preserve existing Pi tables and add immutable transition operations/events/artifacts/receipts/proofs/
sealed assignments plus a mutable cursor. No file swaps, personal paths, active-map reconstruction
from old batches, stale-ledger deletion, relabel, purge, discard, or filesystem authority. Ownership is
D1 canonical/client → D2 transition store → D3 sender → D4 worker → integration owner.

ACK stages exactly UTF-8 byte-sorted `replaced[].new + added[].new`; retained/removed are excluded and
empty is valid. Receipt `retained` is exactly `retained[].new`; receipt `new` is exactly
`replaced[].new + added[].new`; both are sorted. `local_committed_at` is a nonnegative safe integer
UTC epoch-second value. Outer signatures remain provisioning v1; inner signatures use exact u64-BE
length-prefixed v1 bases, with rotation unable to alter pinned evidence or stored bytes.

Recovery is receipt-first; reconciliation uses `allow_publish:false`, and false never publishes or
clears evidence. Pointer switch, seals, and receipt use one `BEGIN IMMEDIATE` transaction with
`synchronous=FULL`. The separate sender cursor is persisted before each network attempt. Send at most eight
sealed one-per-scope attempts, then every active scope. The crash matrix and exact cross-language,
idempotency, table-preservation, fairness, restart/reconcile, and sensor pytest gates are mandatory.
Phase D is approved and its platform implementation is merged; activation remains default-off and
Owner-gated. No production transition is implied by the merge.

## Logical backup, restore, and deletion

Archive v1 remains readable forever with its frozen behavior. BW-03 manifest v2 is required only
before PR6a, not for PR1 through PR5. PR6a uses a positive whitelist for logical v2 export: canonical
events/envelopes, hashes, producer/generation/fence metadata, config/calibration revisions, and
migration lineage. It excludes credentials, nonces, active leases/authority, live coordinator
state, and runtime service state. It never copies a live SQLite file, WAL, or shared-memory file.

Backup and restore participate in the shared maintenance coordinator. Restore is dry-run/hash-
confirmed and transactional/idempotent. Restored logical authority is dormant; activation always
creates a new fence. Pi replay after restore is idempotent by event identity/hash, and conflicts
fail whole-batch rather than overwriting restored history.

### V9 logical sensor identity and metadata companion archive

V9 introduces durable logical sensor identity (`sensor_logical_series`), decoupling human-facing
names and historical microclimate purpose from physical hardware multiplexer channels and raw
recorded labels.

- **Immutability and durable records:** Permanent committed series, reservations, name events,
  memberships, and rename request records cannot be deleted or updated. Requested cancellation retires
  uncommitted generations and removes only operation-bound staged series metadata and name reservations
  while preserving durable request/intent replay evidence, lineage, and foreign-key relationships.
- **Rename semantics:** Renaming increments the monotonic series `name_version` and records an
  immutable name event. Both the prior name and new name remain reserved for that logical series in
  that terrarium, allowing the series to revert to a prior name (A -> B -> A) while preventing
  cross-series active and historical collisions. No-change renames and replayed requests durably bind
  the operation UUID and exact request hash in the `sensor_logical_rename_requests` ledger;
  conflicting reuse of an operation UUID returns HTTP 409.
- **Move and reassignment:** Move destinations require canonical logical intents
  (`sensor-logical-move-destination-v1`), verifying that source capture is inactive, carrying
  forward previous calibration offsets, and reporting actual durable phase (`requested`, `committed`,
  `cancelled`) on replay.
- **Companion metadata export and import:** Logical series metadata can be exported as a standalone
  JSON companion document (`gaia-sensor-logical-series` v1) with strict hash verification and
  `Content-Disposition` download headers. Preview and apply operations execute exclusively under the
  maintenance writer coordinator or fail closed with retryable 503.

### V10 Purpose correction and companion metadata archive

V10 keeps logical identity, history, calibration, and connection semantics unchanged while allowing
an Owner to correct only a series' current descriptive Purpose. Purpose remains untrusted keeper
metadata: it cannot establish targets, instructions, resident identity, health, welfare, or safety.

- `SENSOR_AUTHORITY_RUNTIME_SCHEMA=v10` is explicit and forward-only. The independent exact flag
  `SENSOR_PURPOSE_EDIT_ENABLED=0|1` defaults off. V9 reports Purpose editing `unavailable`; V10-off
  reports `disabled`; V10-on reports `enabled` through `X-Sensor-Purpose-Edit`.
- `POST /api/sensors/logical-series/:seriesId/purpose` is Owner browser-session authority only. CAS
  precedes no-change classification. Exact operation replay returns its durable historical outcome;
  conflicting reuse fails closed. An update changes only `purpose`, `purpose_version`, and
  `updated_at_ms`, with an immutable canonical request and event sharing one timestamp.
- Browser projection v1 remains the default and omits `purpose_version` on both V9 and V10. Explicit
  `format=v2` returns `sensor-logical-series-browser-v2` with the exact persisted Purpose version;
  V9 never fabricates it.
- Companion v1 remains byte-compatible on V9 and readable on V10. A v1 Purpose establishes only the
  proven version-1 origin and never regresses a longer local chain. Explicit V10 companion v2 adds
  complete Purpose request/event history, requires exact prefix closure, and rejects divergence,
  orphan evidence, false no-change claims, operation collisions, or a tip without full history.
- V10 companion export requires `format=v2`; it never silently omits Purpose history. Preview/apply
  derive one deterministic document-bound operation ID and v2 confirmation code. Apply writes
  transaction-local result counts and a canonical redacted application proof in the same immediate
  transaction as all metadata changes.
- Import maintenance persists canonical recovery metadata before entering `held`. Startup releases
  only an exact held companion-import coordinator after valid V10 state positively proves either a
  rolled-back transaction (no proof) or a committed transaction (matching immutable proof). Missing,
  malformed, draining, blocked, or conflicting states remain blocked.
- The V9→V10 operator is dry-run by default, exact-token and offline-confirmation bound, creates a
  coherent private V9 backup, preserves every V9 typed row root, and supports forward verification.
  Production migration and Purpose activation require separate explicit Owner authorization.

Gate6b requires an independent scratch restore from the retained backup, schema and aggregate hash
parity, event/config/calibration lineage parity, new-fence activation proof, Pi replay proof, and a
documented recovery time/result before Pi GC can be enabled. PR6c deletion requires preview then
apply bound to the exact preview hash and policy version. Every candidate range must be covered by
a backup that passed Gate6b after containing that range; uncovered, unacknowledged, active-
generation, or proof-unknown data blocks deletion. Apply is audited and never automatic.

### PR6a and Gate6b logical recovery specification

The implementation contract for PR6a logical backup/restore and Gate6b independent scratch recovery
is specified in [`docs/features/blue-whale-bw07-recovery.md`](blue-whale-bw07-recovery.md) and the security wire
protocol is specified in [`docs/features/blue-whale-bw07-recovery-protocol.md`](blue-whale-bw07-recovery-protocol.md). It establishes:

- An exhaustive credential-free positive projection from schema V10 to Dormant Logical Authority
  (DLA) SQLite archives with three explicit digest classes (recomputable projection roots,
  recomputable content hashes, and opaque source hashes without authenticity claims).
- Shared coordinator maintenance export locks under type `import`, owner `v10-logical-authority-export`,
  and scope `all`, with atomically bound metadata in the same begin transaction, bounded drain, and
  read-only Backup API snapshots retaining the exact own coordinator row in the snapshot.
- A fresh, isolated Recovery Runtime (R1) with dedicated `application_id`/`user_version` that rejects
  V10 and is rejected by V10, operating strictly default-off on the dedicated mount
  `./data/sensor-recovery` (`/data/sensor-recovery`).
- Owner-initiated fresh existing-node trust (using existing `sensor_node_credentials` and `sensor_recovery_nodes`),
  Pi-attested atomic tail seals, strictly higher fences, post-activation old-tail replay, and fail-closed missing-tail handling.
- Independent Python stdlib verification ensuring source-to-archive-to-DLA/R1 event logical parity
  without shared Node encoder code. The candidate implements the verifier and isolated replay harness;
  focused and private-copy evidence is recorded in the project tracker, not a production-rollout claim.

## Ordered train, dependencies, and rollback checkpoints

| Step | Dependency and acceptance checkpoint | Rollback posture |
| --- | --- | --- |
| PR0 | This implementation contract is approved | Documentation only |
| PR1 | PR0; dormant schema, revisions/fences, auth planes, limits, coordinator | Keep target disabled; current Pi behavior unchanged |
| PR1c | PR1; server-issued generations and config/calibration revisions, obtained, validated, persisted, and hash-acknowledged by the Pi over the provisioning route | Legacy acquisition continues unchanged and telemetry sending stays disabled; unacknowledged or mismatched provisioning simply blocks PR2a capture |
| PR2a | PR1c identity contract; transactional Pi outbox/gaps | Acquisition continues locally; sender disabled |
| PR2b | PR2a; authenticated delivery/ACK and whole-batch ingest | Disable sender/ingest; retain outbox |
| PR3-0 | PR2b; contract amendment frozen (this document) | Documentation only |
| PR3-1 | PR3-0; Pi atomic identity map, `staged`/`retired` generation states, extended staged provisioning (active+staged in versioned response), staged-acknowledge, activation authorization artifact, Pi fence command with crash-recoverable activation receipt, and server epoch-transition commit — all implemented and tested; deployed and observed before snapshot; no live generation transition performed during deployment | Disable canonical sender/capture while preserving local sensing and heater control; never silently revert to unmapped capture |
| PR3a | PR3-1 deployed; immutable snapshot and dry-run report (online Backup API, metadata/schema/source hashes, timezone classification, read-only) | Read-only; discard artifacts |
| PR3b | Approved PR3a hash/policy; dormant authority import/apply with lineage/checkpoint schema, strict legacy import, coordinator integration, premap retirement, and conflict blocking; merge disabled; never live apply yet | Disabled; Pi reads authoritative; preserve canonical target and all checkpoints |
| PR3c | PR3b merged; independent Gate3c verifier with explicit adversarial coverage (omissions, duplicates, swapped projections, altered hashes, map conflicts, incomplete tails); must merge before live apply | No mutation |
| Gate3c | PR3c merged; (1) staged generations pre-acknowledged before maintenance, (2) acquire maintenance/freeze old generation ingest, (3) verify+retire exact 496 premaps/checkpoint `premap-retired`, (4) Pi fence command→activation receipt, (5) server epoch-transition commit/checkpoint `epoch-transitioned`, (6) apply/resume through receipt watermarks, (7) independent Gate3c verification/checkpoint `gate3c-verified`, (8) repeat resume zero-drift, (9) release from known completed checkpoint | Any mismatch preserves target/checkpoints, keeps Pi reads authoritative, and blocks PR4 |
| PR4 | Gate3c; server read cutover | Recorded read-only rollback; never enable dual writers |
| PR5a | PR4; logical configuration authority cutover, reusing the generations PR1c already issues | Keep last acknowledged Pi config/fence |
| PR5b | PR5a; app/UI cutover and start-fresh semantics | Revert controls without relabeling/purging history |
| PR6a | PR5b **and BW-03**; logical v2 backup/restore | V1 reader remains; restored authority stays dormant |
| Gate6b | PR6a independent recovery and replay proof | GC remains disabled |
| PR6c | Gate6b; proof-bound preview/hash-confirmed deletion | Disable policy; canonical history remains intact |
| PR7 | Operational drills, alerts, runbook, evidence, close | Preserve prior checkpoints and recovery evidence |

PR2a capture gating governs canonical outbox lineage; it does not disable pre-PR4 Pi-local
history. If lineage or outbox storage is unavailable, local samples and heater markers continue
and the degraded capture is recorded for reconciliation.

## Done definition

BW-07 is done only when PR7 records that current behavior stayed unchanged until PR4; server history
is canonical with exactly one fenced producer per scoped assignment (not globally); signed ingest and ACK replay protections pass; the
outbox survives outage/quota/restart without acquisition-network coupling; Gate3c and Gate6b pass;
config start-fresh creates generations without assignment purge or relabeling; v1 and logical v2
recovery work; credentials remain excluded; unknown terrariums fail closed; and deletion remains
explicit, previewed, audited, verified-backup-covered, and disabled by default. Pi-local acquisition
and heater safety must remain functional throughout server outage and rollback drills.
