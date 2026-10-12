# BW-C20:F native continuity adapter

## In-progress Foundation contract

This unit extends the same third harness and Foundation roadmap after PR #901. It is not another
workpackage, project, harness, or storage-engine selection. Implementation acceptance is pending.
The [canonical tracker](../projects/project-blue-whale.md) owns delivery evidence and remaining work.

The initial positive writer is the existing native keeper-continuity service's **unreserved merge**
through `applyMergeAtBoundary()`. Its callback executes after native validation and before the
authority write, inside the actual installation-scoped file-mutation lock. No replacement mutex,
outside-lock PREPARE, or arbitrary caller `lockHeld` flag qualifies that boundary.

## Installation authority and native ordering

Continuity belongs to the installation, not a selected terrarium. An opaque installation context
must bind the genuine enrolled cohort, N allocation/incarnation, canonical continuity directory,
events/reservations/native-lock paths, writer contract and source journal. A terrarium identifier
or JSON-shaped context cannot grant access to this namespace. Copied, borrowed, wrong-kind or
wrong-installation contexts reject before I/O or capture effects.

The ordering is cohort serialization, genuine native installation lock, coherent source read,
durable PREPARE, native authority mutation, exact flushed poststate verification, retained public
event delta/postimage, durable COMMITTED/checkpoint, then unlock. Snapshot/handoff composition
must acquire that native lock before SQLite's source snapshot; it must not wait asynchronously
for the lock while holding a SQLite write transaction.

Native event IDs and content are immutable. Strict UTF-8, duplicate-key rejection, event schema,
sorting and existing caps remain binding. A native no-op advances no source witness cursor;
exact replay returns the prior result, while conflicting operation reuse refuses.

Initial positive ENOENT represents an empty logical authority with physical absence recorded
explicitly. It must not fabricate an events file, format marker or portable payload. Once source
lineage expects a present authority, disappearance or unexpected replacement blocks admission.
Native replacement encodings and immutable event deltas must reconstruct exact supported bytes.

## Reservations and uncertainty

Reservations remain operational state, never portable authority history. Nonempty unrelated
reservations block this first merge adapter's PREPARE and point capture/sealing. The adapter never
deletes or blindly reconciles them. Existing native service reservation capacity/conflict checks
are preserved, not replaced by a weaker tools rule.

`reserveEvent()` and `publishReservedEvent()` retain their distinct native phases and are not
qualified by ordinary merge. Later owned publication must permit only its exact validated owned
reservation; blanket pending-reservation refusal cannot be combined with a claim that reserved
publication succeeded. Auth-side publication outboxes remain a separate retained obligation.

Interruption after source mutation without a completed witness remains explicitly blocked.
Source-owned intent JSON cannot independently authorize positive fresh-process recovery. That
requires an authenticated operation ticket bound to the actual preimage, planned postimage and
reservation transition. Partial/unknown bytes and unrelated reservations remain untouched;
no automatic source rewrite, discard, reseed or blind mutation retry is permitted.

The implementation retains explicit current-version custody in the existing private authority:
physical absence, or the exact original native-created file allocation anchored outside source/cache
rollback. PREPARE records a protected pending operation before source mutation. Only a genuine active
cohort operation with verified native poststate may advance a new version anchor; historical anchors
remain retained and are not confused with the live file. COMMITTED/checkpoint completion clears the
pending phase only after exact publication. An unknown clone or missing previously present file must
reject before PREPARE, not merely be discovered after a new genuine merge legitimizes it.

A genesis continuity capability expires for mutation once its first head is sealed or a session
fence exists. Cold continuation uses the fresh genuine session and exact source binding. NOOP
request/result identity is recorded privately inside the native lock without advancing the file
publication cursor; reuse with different input refuses. Positive crash recovery for an unresolved
pending operation remains unqualified in this unit.

Continuity requests use an immutable copy captured before asynchronous queueing. The fingerprint,
native validation, planned postimage and replay result refer to that same captured input, even if
the caller later mutates its own array. NOOP operation identities share the cohort-wide namespace:
an observation or profile write cannot reuse a continuity NOOP ID. Private source-journal receipts
retain completed NOOP identities across ordinary cohort reopening; independently protected authority
receipts remain the trust basis for cold continuation. An incomplete receipt journal fails closed,
and this slice provides no automatic repair or source-owned receipt promotion into authority.
Restored source-journal NOOP receipts cannot establish completion by themselves: cold bootstrap
requires an exact matching independently protected authority result. Unverifiable source receipts
refuse rather than suppress an event that was never performed. Installation custody is bound to
the N allocation, not merely the journal pathname; a separate genuine cohort with a copied journal
cannot borrow that protected installation or bypass its current session.

## Projection and qualification

Only durable `N/keeper-continuity/events.json` enters the positive projection. Private reservation,
intent, ownership and auth state never enters seed/candidate payload or reconstructed roots.
The publication carries exact installation scope, event delta, encoding, predecessor/successor
version and postimage commitments. Source checkpoints dispatch by writer kind; continuity must
not weaken the observation raw-prefix/carry/EOF contract.

The continuity-enabled tools contract is explicitly versioned and pins the real service/schema,
projection and recovery policy closure. Existing enrollment/cold capabilities must reject a newly
enabled writer rather than silently broaden authority. Historical source-bound receipts remain
historical and unchanged; re-enrollment is not automatic.

Focused acceptance covers genuine native-lock merge, no-op/replay/conflict/caps, pending-reservation
refusal, installation-context substitution, absence/presence, byte-preserving reconstruction,
source/cursor/epoch drift and interruption uncertainty. The existing three-process proof is extended
for continuity-enabled C1/C2/idle cuts and independent both-engine earlier-cut preservation.
General/security review and the exact full local gate remain mandatory before delivery.

### Bounded manual verification

Run only on generated private fixtures in a validation checkout, never against a live notes tree,
source database, authority store or credentials. With the prepared Node 22.22.1 environment, the
focused diagnostic path is:

```sh
npx --no-install jest --coverage=false --runInBand --runTestsByPath \
  tests/blue-whale-bw-c20-pilot-continuity.test.js \
  tests/blue-whale-bw-c20-pilot-continuity-custody.test.js \
  tests/blue-whale-bw-c20-pilot-continuity-process.test.js
```

Declare the separately verified pinned engine directory for the native three-process proof:

```sh
BW_C20_TEST_ENGINE_DIR=<verified-private-engine-directory> \
  npx --no-install jest --coverage=false --runInBand --runTestsByPath \
    tests/blue-whale-bw-c20-pilot-continuity-native.test.js
```

The native test is conditional when no engine directory is declared; declaring missing or invalid
prerequisites fails rather than skips. A focused pass is not complete local release acceptance.
The canonical final command remains `npm run ci:all -- --scratch-parent <approved-disk-backed-parent>`.
The scratch parent must be private with safe ancestry, outside source/toolset roots. Do not query,
trigger or wait for GitHub Actions. No deployment or production bootstrap command is supplied here.

Production trust provisioning, migration, archive activation, engine/format adoption, complete
native A/N/T/R admission, scheduling/retention and deployment remain held. Care, baseline/config,
uploads/reference/raw T and safe-unclassified writer gaps remain explicit. No full F completion,
power-loss, trusted-authority-rollback, same-UID/admin isolation or O(1) claim follows.

## In-progress v4 owned reservation publication

The next Foundation unit adds completed native `reserveEvent()` → `publishReservedEvent()` through
the genuine tools cohort. Acceptance is pending; ordinary unreserved merge remains unchanged.
The explicit v4 `continuity_reserved_publish` policy requires continuity enablement but does not
implicitly enable observation-file birth. Old capabilities cannot acquire broader policy through
caller flags or automatic re-enrollment.

`reserveContinuity({ installationContext, transactionId, event })` must return an opaque private
ticket, not ownership-shaped JSON. `publishReservedContinuity({ installationContext, ticket })`
uses the same transaction identity across both native phases. Capture the exact validated native
event before asynchronous waits. Shared-ID conflicts across observations/profiles/merge/NOOPs
refuse before any protected or source effects. One unfinished owned ticket is permitted per source.

The real service's injected native lock surrounds protected preparation, one native callback,
exact source readback and protected/public checkpointing. Native publication writes events before
clearing only its matching reservation. No outer double lock, replacement mutex, caller paths,
filesystem/protocol overrides, phase proof or `allowPending` flag qualifies that boundary.

Protected authority phases distinguish reserve preparation, verified reservation, publication
preparation, verified native events/sidecar effects and complete publication. Explicit sidecar
absence/present-empty custody and raw hashes survive source/cache rollback without treating its
atomically replaced inode as immortal. Existing native-created events-version allocation anchors
remain the physical continuity proof. Completed-publication evidence must agree with durable
log/tip/checkpoint, intent absence, source allocation and reservation poststate before terminalizing
the ticket; reservations/tickets/private ownership never enter portable payload or reconstructed roots.

Every unfinished ticket blocks ordinary readiness, seed/stage/handoff/oracle capture and cold
admission. Only the exact privately established owned-publication phase may tolerate its matching
reservation/intent. Unrelated, missing, altered or unverified reservations refuse and stay untouched;
this unit never calls cancellation or blind reconciliation to discard them. Completed exact replay
reuses protected results without sidecar rewrite, duplicate event, new anchor or cursor advance.
Interrupted publication is not ordinary replay and remains unqualified for positive recovery.

The private reserve/publication protocol also preserves the existing unrelated-intent recovery
barrier. A prepared observation or profile operation blocks reserve and publish before protected
preparation or native effects. Only a genuine active publication may tolerate its own exact intent
during native verification/checkpoint completion; callers cannot opt out of pending checks.
Read-only completed-cut verification checks custody and pending state separately from mutation
authorization. It must not acquire permission to write through an expired predecessor-bound session.

Reservation presence and exact raw sidecar bytes are protected state, not portable authority data.
V4 handoff signs the reservation-state/completion inventory commitment, and cold admission checks
that commitment before issuing contexts. Receipt records carry an explicit transaction ID rather
than using caller IDs as JSON property names, preserving valid IDs such as `constructor` without
weakening strict parsing. Source-owned JSON cannot independently mint a ticket or clear pending.

Capture ordering remains installation lock, lexical observation locks, synchronous SQL snapshot,
then authority CAS. The existing three-process proof must exercise C1 reserve/publish, fresh C2
reserve/publish, both-engine reconstruction/original-ID C1 repeat and fresh C2 idle. Fault tests
must assert actual residue/pending/sealed-head refusal across native events-write and reservation-
clear phases, not merely that a fault threw. Auth-side role/outbox integration, positive pending
recovery and complete writer/root coverage are separate remaining F obligations, not claims made
by this unit. Production holds and local-only acceptance remain unchanged.
