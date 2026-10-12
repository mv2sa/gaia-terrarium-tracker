# BW-C20:F native auth continuity outbox qualification

Status: tools-only v6 implemented; final architecture and exact release qualification pending. This extends the existing third
harness and Foundation roadmap; it does not restore auth from archives or authorize production.

## Bounded native workflow

The first envelope covers Owner demotion and remove-access through the retained native coordinator,
including self-transition variants. Promotion's embedded-outbox producer remains separately owed.
Local Auth v3 JSON contains users, sessions, reset tokens, role operations and private outboxes. The
role coordinator, actual repository `loadState`/`saveState`, real reauthentication grant store,
audit and credential-cleanup factories remain the implementations—no second role state machine.

Native ordering is grant/session/revision validation, continuity reservation, committed pending auth
intent and session revocation, credential cleanup/checkpoint, final role/access plus outbox, audit
and continuity publication, exact outbox acknowledgment and complete checkpoint. Reservation
precedes committed auth intent and never independently authorizes publication.

## Private custody and authorization

Explicit signed v6 enablement requires continuity and reserved publication; legacy v5 cannot
upgrade through caller flags. Generated auth storage is canonical and disjoint from N/T/R/staging.
This fixture layout is not proof of production N/auth interoperability. Auth JSON, accounts,
credentials, grants, sessions, reset tokens, audit and outboxes are not portable rows or fragments.

Bind private auth paths/directory, native schema/code closure and current allocation/version/hash
to enrollment and protected authority state. A native operation is mapped to its immutable full
request, continuity event and pilot transaction, original owner/fence and exact auth pre/post
commitments. Valid-looking source outbox or operation JSON cannot enroll itself or mint a ticket.

One private composition authenticates a generated Owner's actual password and live session before
issuing a real memory-only grant. Capture request fields before awaiting; reject conflicting
same-ID requests before the native coordinator's early replay path. Expose named request/recovery
operations, not injected publisher closures, raw tickets, signing keys or phase setters. Preserve
Local Auth's single-process writer contract through a handle-lifetime ownership fence.

The private reserve hook obtains and retains a genuine protected continuity ticket. Publication
requires independently witnessed native auth finalization and exact owned outbox eligibility,
then uses that same ticket and the shared reserved executor. Return success to native auth only
after protected COMMITTED and actual events/allocation/log/tip/checkpoint verification. Native auth
then removes its exact outbox entry and checkpoints completion. Reconciliation compares candidates
with protected plans; it cannot blindly adopt source lists or cancel unrelated reservations.

## Native write and recovery limits

The repository wrapper records protected expected writes, delegates actual native `saveState`, and
verifies/retains the resulting allocation before acknowledging the write. Native `saveState` has
no injected before-rename witness seam. An interruption in native-write-to-witness completion is
therefore refused uncertainty; matching JSON after restart cannot manufacture original allocation
provenance. A later seam decision is separate from this bounded qualification.

- Before reserve: no auth or continuity effects.
- Reserved before auth intent: never publish. Cancellation requires unchanged witnessed auth
  prestate and no committed intent, not merely a thrown save error; otherwise retain/refuse.
- Auth save prepared but allocation unwitnessed: refuse without matching-byte adoption.
- Witnessed pending/cleanup checkpoints: this envelope refuses recovery unchanged; keep the
  target unavailable while pending. Any later positive progression must reuse the native coordinator.
- Witnessed finalization/outbox: publish only the exact protected event/ticket.
- Native continuity or journal windows: reuse the existing shared executor and original witnesses.
- COMMITTED with auth outbox retained: verify completion, then native replay acknowledges once
  without rewriting events or advancing the cursor.
- Auth COMPLETE but cut unsealed: seal exactly its one owned continuity tail.
- Owned C2 sealed but cleanup interrupted: matching token cleanup only, not another cut.

Auth rollback/replacement, unknown/live owners, foreign reservations/intents, conflicting state or
extra tails refuse. Readiness requires `humanAuthAvailable()` and durable-state verification: the
native `ready()` wrapper can catch failure and return an empty array, which is not success evidence.
The first cleanup envelope exercises the real factory's absent-auth.db branch explicitly; it does
not qualify Better Auth credential deletion or passkey activation.

The native Local Auth login/startup writer has no injected witnessed repository seam. The tools
runtime therefore explicitly refuses login with `REFUSED_AUTH_LOGIN_WORKFLOW` and rejects unknown
activation/recovery artifacts before construction. Reusing a generated live session proves role
authentication, not a positive login or startup-write qualification. Promotion remains outside this
first coordinator envelope. Historical auth allocations and prepared bytes stay private and
non-portable; production retention/cleanup policy must be decided before production use.

Live native failures retain pending custody and prevent ordinary source admission or close until a
dead-owner recovery can be safely claimed. This is a fail-closed liveness limitation, not an automatic
same-process recovery handoff or authorization to clear uncertain state.

## Evidence and retained gates

Use generated Owner credentials and real native operations; never insert trusted owners/witnesses
or replace grant validation with an always-successful callback. Check actual phases, role/revocation,
allocation identity/hash, immutable events, publication cursors and unchanged conflicting residue.
Cover capacity/final-Owner denial, valid-but-forged outboxes, same-ID changed requests, rollback,
original/recoverer death, cleanup-return-before-checkpoint, audit-before-ACK, outbox removal and the
explicitly refused unwitnessed write window. Scan decoded portable objects for private canaries.

Extend the existing worker: settled native C1 and process exit; witnessed auth finalization fault,
fresh restricted recovery and exact C2; ordinary cold idle. Both declared native engines verify
C1/C2 and original-ID C1 repeat using independent original source evidence. Focused tests and
architecture/security/general review precede exact full local candidate acceptance. No Actions,
new package script or additional harness is required.

Promotion, other credential-cleanup branches, remaining writers/roots and workflow comparison remain
owed. Full F/I, complete native-point admission, production trust provisioning, schema migration,
archive activation, engine/format adoption and deployment remain unqualified. No administrative
isolation, protected-authority rollback detection, physical power-loss or constant-cost claim follows.
