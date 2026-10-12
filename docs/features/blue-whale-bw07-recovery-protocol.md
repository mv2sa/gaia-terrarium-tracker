# BW-07 Recovery R1 / v1 protocol

The reviewed SQLite identities are fixed: production V10 uses `application_id = 0` and
`user_version = 10`; DLA uses `application_id = 0x47444c41` (`GDLA`) and `user_version = 1`;
isolated R1 uses `application_id = 0x47523031` (`GR01`) and `user_version = 1`.
Each opener rejects the other stores; these values do not authorize production migration or activation.

This is the normative contract proposed for the isolated, default-off capability described in
[BW-07 recovery](blue-whale-bw07-recovery.md). It is not implemented evidence or authorization for
production restore, activation, Pi deployment, live credential changes, hardware control or GC.
The final security freeze precedes Node/Python protocol implementation.

## 1. Trust, phases and irreversible boundaries

```text
R1 → Pi: pair
Pi → R1: attestation
R1 → Pi: authorization
Pi: atomic local switch
Pi → R1: activation receipt
R1 → Pi: activation ACK
Pi → R1: replay request
R1 → Pi: replay ACK
```

The immutable Owner-approved input fixes all expected nodes/scopes. Each node has its own pairing,
authorization, receipt and replay records. An activation ACK means that node's verified activation
record committed, not that the entire recovery is ready. The aggregate epoch advances through
`materialized → prepared → staged → activated → ready`, never backwards. Aggregate `activated`
requires every expected node's verified receipt. Replay requires both aggregate activation and the
matching node activation record. READY additionally requires every node's exact retained-prefix/tail
identity and content-hash parity, complete sealed interval coverage, and imported logical metadata.
A partial failure cannot permit subset readiness or backward recovery.

Installing a fresh private secret creates a candidate, never active transport. Before switching,
close old sender/control admission. One Pi SQLite transaction commits actual seals, new capture
pointers, the recovery/install/root/endpoint/credential binding, receipt bytes and switched state.
Late old-endpoint ACKs must fail a durable trust-epoch check. Cached clients alone are not authority.
After restart, transport comes from that committed ledger; a missing, mismatched or unreadable
referenced secret blocks transport rather than falling back to environment credentials or an old URL.
Retain the fresh key, receipt and cursor throughout unresolved forward recovery. The receipt records
an actual transaction; its hash does not independently prove atomicity.

Use reviewed additive transaction hooks/profile dispatch to reuse the existing transition mechanics.
Never invent production-v3 operations/publications to obtain a switch; production grammar and records
remain unchanged. After a switch, completion is receipt-first against the pinned new endpoint even
when normal sync/replay admission is disabled.

Expiry is the trusted R1 server deadline for **first durable authorization publication**. First
publication must occur strictly before that deadline. Once published, the exact authorization is an
irrevocable, operation-bound grant: Pi application and receipt-first completion remain valid after
expiry without trusting Pi wall time. Cancellation is allowed only before publication and records a
durable cancellation. Published or commit-uncertain work only recovers forward. Do not regenerate
different fields under the same operation ID or discard unresolved keys, receipts or cursors.

## 2. Canonical representation and bounds

- UTF-8 without BOM; reject invalid UTF-8, duplicate/unknown/missing keys and unpaired surrogates.
- Fixed key order, compact JSON with no whitespace outside strings. Artifact payloads end with
  exactly one LF; signing envelopes and hash documents do not.
- Control times, counters and cursors are nonnegative safe JSON integers `0..9007199254740991`.
  Fences in pointers are positive. Reject booleans, fractions, exponent spelling and negative zero.
- No floating-point fields in control artifacts. Existing telemetry travels as exact `batch_hex`.
- Every digest, signature and nonce is exactly 64 lowercase hexadecimal characters. Byte-hex strings
  have even length and exact canonical decode/re-encode equality.
- `operation_id`, `installation_id` and `recovery_root_id` are lowercase UUIDv4; `recovery_id` is a
  fresh server-generated 32-lowercase-hex string. Other machine IDs retain `[A-Za-z0-9_-]{1,64}`.
- Scope strings must already satisfy the repository canonical form: reject, never silently normalize.
- Array order is unsigned UTF-8 byte order, not locale or UTF-16 order. Active/new assignments have
  at most eight entries, sorted by `(terrarium_id,label)`, with unique scope, producer/generation and
  physical channel. Historical seals sort by `(terrarium_id,label,producer_id,generation_id)`;
  repeated scope is allowed, repeated **producer/generation pair** is forbidden.
- Control artifacts are at most 1 MiB; historical seals at most 4,096. Overflow blocks, never truncates.
  Replay transport has the separate bounds in §8.

## 3. Common binding and canonical Owner input

`B` is an ordered macro, **not a JSON field**. Expand it immediately after `contract_version`:

```text
recovery_id,recovery_root_id,installation_id,archive_sha256,dla_root_sha256,
owner_input_sha256,endpoint,node_id,fresh_credential_id,operation_id
```

All B values are strings. Root/install IDs identify the fresh R1 root, never archive-derived paths or
historical installation acceptance. `endpoint` is an exact canonical HTTPS origin with no userinfo,
path, query or fragment. Explicitly isolated literal-loopback tests may use HTTP with an explicit
port. Reject redirects/fallback URLs; remote HTTPS retains certificate and hostname verification.
Pin B through the private root ledger and Owner-approved input before accepting remote artifacts.
Possession of the fresh key authenticates this new pairing, not historical Pi identity or archive
authenticity. DLA node/scope lineage is a required consistency input, not physical identity proof.

Compute `owner_input_sha256` over compact canonical JSON **without LF**, with exact ordered keys:

```text
contract_version,recovery_id,recovery_root_id,installation_id,archive_sha256,
dla_root_sha256,endpoint,nodes
```

The version is `bw07-recovery-owner-input-v1`. `nodes` is sorted by unsigned UTF-8 `node_id`, with
unique nodes. Each node's exact ordered keys are `node_id,fresh_credential_id,operation_id,scopes`.
`scopes` is the complete approved Q array in scope order. This document contains neither its own
digest nor secrets, host paths or mutable CLI formatting.

## 4. Nested types and binding validation

| Type | Exact ordered keys | Types |
| --- | --- | --- |
| R | `id,sha256,payload_hex` | Machine ID; digest; strict lowercase byte hex |
| P | `terrarium_id,label,producer_id,generation_id,fence,config_revision,calibration_revision` | Canonical scopes; machine IDs; positive safe integer; R; R |
| A | `pointer,counter_at_attestation` | P; nonnegative safe integer |
| S | `pointer,final_sequence` | P; nonnegative safe integer |
| F | `terrarium_id,label,max_known_fence` | Canonical scopes; nonnegative safe integer |
| Q | `terrarium_id,label,max_archived_fence,config_revision,calibration_revision` | Canonical scopes; nonnegative safe integer; R; R |

Recompute each R SHA-256 from its exact payload bytes before decoding or validating. **Current
active/new capture pointers** use the existing stored strict-or-admitted-legacy revision pair;
reject mixed profiles and never relax normal new authoring. Current config/calibration bounds are
512/128 bytes. **Retired historical pointers** validate retained scope, identity, revision IDs,
exact bytes and hashes without current-profile parsing or those authoring-size limits. Historical
transfer remains bounded by the artifact quota; it cannot create new active revisions.

Q, attested active assignments, authorization old/new assignments and receipt new assignments cover
the exact approved node scope set. Unknown, omitted, added or cross-node bindings reject. New
generations reuse the exact approved revision IDs, bytes and hashes. New generation IDs are fresh
lowercase UUIDv4. Their fences exceed both every archived and every Pi-known-issued fence for the
scope; missing/incomplete evidence or exhausted safe-integer space blocks.

`counter_at_attestation` is that generation's `sensor_outbox_sequences.last_sequence`, not the global
sample counter. Attestation reads coherent counters but does not seal. Immediately before the atomic
switch, recheck the complete active/staged maps, immutable historical seals and all known issued
fences. Pointer drift or a newly learned higher fence blocks. The receipt carries actual
counter-derived closing seals, never a guessed maximum or invented gap.

Historical seals resolve from DLA `sensor_activation_old_watermarks` (Gate3c) or
`sensor_assignment_closing_watermarks` (V8). The Pi final sequence must match exactly. Both records
must agree if present; absence of both fails closed. An attested generation absent from materialized
history requires an explicit validated recovery binding, never an unknown-node/scope fallback.

R1 copies all physical events. Its additive `sensor_recovery_event_exclusions` retains exact DLA
premap identities through a five-column FK to `sensor_event_evidence`, reading/sequence-1–62 CHECKs,
append-only/materialized-only insertion and count/root parity. R1's canonical view anti-joins this
table and the empty V10 migration-exclusion table; this is the deliberate R1 view difference.
Replaying retained prefix identities adds zero physical and zero canonical rows, including excluded
premaps. Counts and interval coverage are separate from exact identity/content-hash parity.

## 5. Complete artifact payloads

Each row expands to `contract_version,B`, then **all** suffix keys below in the listed order.
These tables are normative; there are no placeholder JSON fragments that qualify as wire vectors.

| Version / producer | Exact ordered suffix | State |
| --- | --- | --- |
| `bw07-recovery-pair-v1` / R1 | `state,nonce,issued_at_ms,expires_at_ms,scopes` | `prepared` |
| `bw07-recovery-attestation-v1` / Pi | `state,nonce,pair_sha256,challenge_nonce,active_assignments,historical_seals,max_known_fences,local_sample_high_water` | `attested` |
| `bw07-recovery-authorization-v1` / R1 | `state,nonce,pair_sha256,attestation_sha256,issued_at_ms,expires_at_ms,old_assignments,new_assignments,historical_seals` | `staged` |
| `bw07-recovery-activation-receipt-v1` / Pi | `state,nonce,pair_sha256,attestation_sha256,authorization_sha256,old_seals,new_assignments,active_map_sha256,transport_binding_sha256,local_sample_high_water,switch_record_sha256` | `switched` |
| `bw07-recovery-activation-ack-v1` / R1 | `state,nonce,authorization_sha256,receipt_sha256,active_map_sha256,transport_binding_sha256` | `activated` |
| `bw07-recovery-replay-request-v1` / Pi | `state,nonce,sent_at_ms,receipt_sha256,cursor_before,cursor_after,batch_hex` | `replay` |
| `bw07-recovery-replay-ack-v1` / R1 | `state,nonce,request_sha256,receipt_sha256,cursor_before,cursor_after,batch_id,batch_body_sha256,ack_body_hex` | `accepted` |

Assignment arrays are P arrays; active observations A; historical/old seals S; maxima F; scopes Q.
Times/counters/cursors are nonnegative safe integers; hashes/nonces and IDs use §2. Artifact states
are assertions, not extra aggregate epoch states.

Pair expiry is `issued_at_ms + 900000`; authorization inherits that exact deadline. Trusted server
time gates first durable publication only. Attestation `challenge_nonce` equals the retained pair
`nonce`, and `pair_sha256` equals its exact artifact digest. Durable control retries retain identical
bytes and nonces: the identity ledger returns the old outcome and divergent reuse rejects. No
authorization/receipt timestamp is regenerated on retry.

Replay attempts may regenerate nonce/time/envelope, not the immutable pending batch. Replay artifact
`nonce` equals `X-TT-Nonce`; `floor(sent_at_ms/1000)` equals signed header timestamp. Enforce the
existing ±30-second server freshness window. Authenticated semantic rejection durably consumes
the nonce. The recovery ACK echoes that attempt's nonce and exact request digest.

## 6. Switch hashes and signing

Switch hashes use compact canonical JSON **without LF**, exact ordered keys:

| Version | Keys after `contract_version` |
| --- | --- |
| `bw07-recovery-active-map-v1` | `node_id,assignments` |
| `bw07-recovery-active-trust-v1` | `B,pair_sha256,authorization_sha256` |
| `bw07-recovery-switch-record-v1` | `B,authorization_sha256,old_seals,new_assignments,active_map_sha256,transport_binding_sha256,local_sample_high_water` |

B expands exactly as §3; `assignments` is the receipt's complete new P array. Persist underlying
fields with pointers/seals/receipt in the actual switch transaction. No secret or secret digest is
included.

The exact envelope keys are `artifact,sha256,signing_credential_id,signature`. `artifact` contains the
exact LF-terminated UTF-8 payload text; `sha256` hashes those exact bytes. Signer must equal payload
`fresh_credential_id` and the pinned fresh pairing credential. For fresh 32-byte key K:

```text
LP(x) = u64BE(byte_length(x)) || x
signature = lowercase_hex(HMAC-SHA256(K,
  LP(UTF8(contract_version)) || LP(ASCII(operation_id)) ||
  LP(ASCII(fresh_credential_id)) || LP(ASCII(sha256))))
```

Validate exact 64-lowercase-hex length before constant-time comparison. Distinct versions separate
direction and purpose; production-v3 signatures never authorize R1 recovery. Reuse the existing
u64 framing and shared batch/ACK mechanics, not a forked signing/serialization implementation.

## 7. Cursor and byte-domain bindings

Initial cursor is **0**. Select identities with `sequence > cursor_before`. `cursor_after` is the
**last submitted event's starting sequence**, not last+1, gap end, row count or server high-water.
Persist the immutable pending batch ID/bytes/context/receipt/trust epoch and both cursor endpoints
before transmission. Advance only after their exact match and verified fresh-trust ACK. ACK progress
must cover the batch's last covered sequence, including a gap marker's range end, but cannot replace
the saved cursor. Lost responses may retry with fresh transport nonce/time without changing the
pending batch or advancing twice. Never invoke ordinary in-flight/acknowledged delivery mutations.

| Name | Exact bytes |
| --- | --- |
| V | Decoded existing v1 batch bytes |
| W | Actual transmitted recovery request signing-envelope bytes |
| A | Decoded existing v1 ACK bytes |
| Z | Actual transmitted recovery response signing-envelope bytes |

- Request `X-TT-Body-SHA256 = SHA256(W)`.
- Recovery ACK `request_sha256 = SHA256(W)` and `batch_body_sha256 = SHA256(V)`.
- Inner v1 ACK `request_body_sha256 = SHA256(W)`.
- `X-TT-ACK-Body-SHA256 = SHA256(A)`, **not** SHA256(Z).
- Verify Z's recovery envelope first; pass decoded A and its ACK headers to the shared verifier.
- Both v1 signing bases use `/api/node/r1/recovery-replay`. Signer/request credential, node, batch,
  generation and fence match the pinned pending request; headers bind actual transmitted W.

## 8. Isolated route, quotas and acceptance

The only recovery replay route is `POST /api/node/r1/recovery-replay`, in the isolated machine plane.
It has no browser cookie/session authority, CORS or fallback endpoint. Normal reads/ingest remain
503 until READY; this route admits only aggregate-activated, exact-node/receipt/seal-bound replay.
Bound reads explicitly: decoded batch at most 256 events/1 MiB; request envelope at most
2 MiB+16 KiB; decoded ACK at most 4 KiB; response envelope at most 16 KiB. Do not inherit a production
1 MiB envelope limit or allow unbounded reads. Reserved/malformed/conflicting/missing rows block,
never imply a gap. Preserve sealed generations' quota-coalescing protection.

The loader checks confirmed content/internal integrity. An internally consistent, rehashed unsigned
dataset cannot be rejected as a different original by the loader alone; compare retained trusted
archive SHA/source evidence to detect original-dataset divergence. Opaque source digests are inert:
changing only them cannot alter event selection, operational generations, admission or readiness.

Acceptance must demonstrate, with actual implementation rather than documentary assertions:

- No active transport switch on secret installation; real pre/post-commit kills preserve wholly
  old or new pointers/seals/trust/receipt. Missing referenced keys block, never select old environment.
- Late old ACKs/cached clients/redirects, reflected artifact kinds and changed B fields reject.
- Scope omission/addition, wrong revisions, mixed current profiles, post-attestation drift and
  higher cancelled/issued fences reject; safe-integer exhaustion blocks.
- Missing node receipt/tail prevents aggregate activation/readiness. Changed Owner input with an
  otherwise valid HMAC rejects.
- Expired first publication rejects; published grants complete forward after expiry. Cancellation
  after publication, lost activation ACKs and exact receipt retries cannot strand or reset state.
- Retained previously acknowledged rows replay; prefix adds zero physical/canonical rows, including
  premaps. Actual identity/hash parity and complete gap-aware intervals establish readiness.
- High-water ahead of batch, gap-ending batches and last/next-cursor confusion cannot skip rows.
  Fresh-nonce lost-response retries retain the same pending batch. Conflicting batches write zero.
- ACKs hashing V instead of W or Z instead of A reject. Old credentials and above-seal events reject.
- DLA publication uses owned exclusive partial, transaction+file fsync, **no-replace** atomic publish,
  directory fsync and exact job/archive/target replay. Uncertain fsync resumes by validating retained
  publication; foreign targets survive without deletion, overwrite or source mutation.
- Startup release CAS matches the entire export identity including original start; companion import
  retains its independent commit-proof boundary. Private rehearsal makes no production domain writes
  or application-maintenance hold, though SQLite Backup API may take read locks.
- Trusted-source verification detects a rehashed different dataset; opaque-only changes remain inert.

Production V10, Pi acquisition and heater decisions remain unchanged. Synthetic adapters prove only
their qualified environment; private-copy rehearsal is not live hardware or production activation.
