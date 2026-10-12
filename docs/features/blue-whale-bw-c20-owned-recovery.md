# BW-C20:F restricted owned continuity recovery

Status: implementation and qualification pending. This contract extends the existing tools-only
Foundation envelope; it does not enable recovery in the application or grant production authorization.

## Observable qualification

Start with one arbitrary enrolled source and a sealed C1. Interrupt one v5 owned continuity
reservation/publication, terminate every participating process, and open a fresh restricted recovery
handle using an independent trusted pin and exact expected predecessor head. Complete only the
already authorized phase, seal its one successor C2, terminate again, then ordinarily cold-bootstrap
C2 for idle continuation. Verify exact C1/C2 with both declared native engines and repeat original-ID
C1 after C2 using original source evidence, never hydrated oracle JSON.

The database and unrelated files must remain at C1. Genesis, v4 pending state, unrelated unsealed
tails, observation/birth/profile/database and unreserved-merge recovery are not positively admitted
by this envelope. Reserve is not publication authorization: recovering RESERVE_PREPARED or RESERVED
returns only a scoped opaque ticket. Automatic publication requires a pre-existing protected
PUBLISH_PREPARED plan; otherwise publication needs a separate explicit apply.

## Protected plan and allocation provenance

An explicit signed v5 opt-in requires continuity and reserved publication; birth stays independently
optional. Legacy capabilities cannot upgrade by caller flag or retroactive enrollment. Before native
effects, retain the exact original operation/event/request, authority/enrollment/contract/allocation
commitments, canonical paths, epoch/incarnations, predecessor head, complete DB/file cursor floors,
publication-prefix proof, predecessor continuity custody/bytes, reservation preimage/plans, and original
owner boot/PID/start identity plus fence. Before publication, retain its exact immutable public record,
including timestamp/sequence/parent digest, and derived intent/tip/checkpoint plans.

The tools-owned native writer adapter uses the existing durable atomic-write primitive. It retains
the actual native-created temporary inode as an original protected allocation **before** canonical
rename, synchronizes and binds its identity/hash to the active private operation, and verifies it
after rename. Recovery cannot manufacture this witness by linking matching source bytes after a
crash. Reuse existing retained versions and preserve historical anchors. Unknown temporary residues
or failures before sufficient allocation evidence remain refused. Database allocation links are never
opened as databases.

## Restricted authority and lock order

`openReservedContinuityRecovery({ authorityRoot, trustedPin, expectedTerrariumId, transactionId,
expectedHeadSha256 })` exposes only preview, explicit resume/publication/seal and close. Preview
creates no persistent state; its output is not a capability. Every apply revalidates. No general source
writers, signing keys, raw phase setters, JSON-capability imports or public `allowPending` are exposed.

Authenticate the protected basis without ordinary bootstrap capabilities. Positively identify the
prior dead owner before reclaiming any lock: live, malformed or unverifiable owners block regardless
of age. Apply ordering is actual canonical installation lock, journal ownership, required lexical
observation locks, synchronous unchanged-source SQL validation and short protected recovery-fence
CAS. End SQL transactions before awaiting native work; recheck the recovery fence at each transition.
An interrupted recovery claimant is reclaimable only with positive boot/PID/start death evidence.
Unknown claims remain untouched.

## Permitted recovery states

- Reserve preparation: original C1 events and exact preimage or witnessed planned reservation;
  reserve if required, verify and return ticket only.
- Reserved: exact original C1 and owned reservation; reissue ticket without automatic publication.
- Publication preparation: original C1 plus owned reservation; execute native publish. If the
  original planned events allocation is already witnessed, native exact replay may clear only the
  owned reservation. If sidecar clearance is already exact, do not rewrite events.
- Native verification/publication/checkpoint/intent windows: exact original poststate and protected
  publication plan; append a missing publication once only to the authenticated clean prefix, or
  skip an existing exact record; finish only operation-owned derived metadata/intents.
- Complete, head still C1: seal only its exact single owned tail; do not replay the native mutation.
- C2 committed, cleanup interrupted: complete owner-token cleanup only, without creating C3.

Third states, unrelated reservations/intents, extra tails, replacements/clones/missing witnesses,
cursor rollback below the protected floor and foreign/stale capabilities refuse without modifying
residue. Never truncate a torn JSONL line. Source-owned JSON cannot grant recovery or clear uncertainty.

Positive dead-owner reclamation may retain operational `.publisher-recovered-*` and
`.recovery-claim-*` records under the existing journal ownership protocol. Those records are evidence
of the authenticated claim transition, not portable data or discarded source history. A later
refusal does not undo this retained ownership evidence; semantic source bytes, protected operation
phase, publication and sealed head must remain unchanged. Unknown or live claims are never reclaimed.

One shared private live/recovery pipeline owns native service calls, allocation transitions,
publication-once, checkpoint/intent verification and protected terminalization. Existing stage,
verification and handoff validators seal the tail through a private restricted capability; ordinary
cold bootstrap retains its exact-tip and pending refusal behavior.

## Evidence and retained gates

Qualify real process exit at every admitted phase, competing-live-owner refusal, recovery-owner
death, mutable/forged input and source/cache rollback refusal. Assertions must inspect phase, raw
bytes, original allocation identity, log/tip/checkpoint/fence and unchanged C1—not just thrown faults.
Use the existing worker/harness, independent architecture/security/general review, focused tests,
declared Restic/Borg proof and exact full local candidate gate. No hosted Actions is required.

Positive general uncertainty recovery, auth-side outboxes, complete writer/root coverage and
production-workflow comparison remain separate F obligations. Production provisioning, migration,
archive activation, engine/format adoption, complete native-point admission and deployment remain
held. No full F/I, protected-authority rollback detection, administrative isolation, physical
power-loss or constant-cost claim follows.
