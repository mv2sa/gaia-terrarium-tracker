# BW-C20:F trusted cold-restart component bootstrap

## Scope and acceptance status

This is the first implementation slice inside the existing BW-C20:F Foundation work set, governed
by the [canonical continuation record](../projects/project-blue-whale.md#owner-continuation-bw-c20f-and-trusted-cold-restart-2026-10-09).
It extends the existing third harness; it is not another project, harness, or workpackage.

**Acceptance is pending.** The contract below is the implementation/evidence target, not a claim
that cold bootstrap has passed. Existing native-witness pilot receipts and captured measurements
remain immutable, historical evidence. New code requires its own exact-candidate validation.

The bounded positive outcome is a genuine component base and source contexts in a new process
after every earlier participating process has terminated. It is not complete native A/N/T/R
admission, clean-host disaster recovery, or full Foundation completion. Production migration,
activation, engine/format adoption, and deployment remain subject to their explicit gates.

## Independent trust, not receipt-shaped authority

Source/cache JSON, incarnation marker contents, self-hashes, and serialized capability fields are
untrusted transport/index material. Pure syntax validation must never mint source provenance.
The expected issuer identity is independently provisioned and pinned; an envelope cannot nominate
its own trusted key. Issuance derives from genuine enrolled contexts, zero-tip seed capture, and
actual verified-cut provenance, never an arbitrary signing API.

Trusted authority state is disjoint from the source database, N/T/R roots, source journal,
component staging/cache, and portable repository payload. Its immutable enrollment binds:

- Explicit arbitrary registered terrarium and registry/context scope.
- Canonical database, root, and journal paths plus independently retained source allocations.
- Epoch/incarnations and independently expected schema/spec/projection/writer contracts.
- Exact retained seed bytes and their genuine zero-tip lineage.
- Named component-only writer scope; no inferred admission of unsupported workflows.

Signed cut attestations retain the exact candidate wire and required object closure. The legacy
deterministic verification-receipt digest remains a lineage field, not signer authentication.
Protected transactional head state binds the latest cut, cursor floors, enrollment/key generation,
and fresh continuation fence. Historical cut reconstruction and current continuation are distinct.

The declared fixture threat model allows source/cache copy, replacement, relabelling, and rollback,
but excludes modification of the independently trusted pin, signing key, protected authority head,
and original allocation anchors. Private modes and different directories alone do not establish
comprehensive same-UID/admin isolation. Signatures do not establish freshness after rollback of
the entire trusted authority. Production protection/provisioning is a separate Owner decision;
this slice does not install root services or change host configuration.

## Cold admission order

1. Authenticate the independent pin, current authority head, enrollment, and signed cut evidence.
2. Validate retained source allocations and explicit terrarium/path scope before mutable source
   construction, recovery, or cursor effects.
3. Reopen exact tools-owned research V11 and file cohorts through strict reopen-only paths. Missing
   baseline, bindings, incarnations, history, or checkpoints must not be created or reseeded.
4. Revalidate epoch and schema/spec/projection contracts; independently validate retained seed and
   required ancestry/objects, contiguous source witness history, typed changes, and file projections.
5. Compare authenticated seed/history folds with all 41 current typed tables and supported file
   poststates. The first slice requires exact latest sealed source tips. Source-ahead changes,
   pending intents, uncertain publication, or missing checkpoints block positive admission.
6. Acquire a fresh durable continuation fence and mint local opaque capabilities bound to genuine
   newly opened instances. Recheck head/fence/source binding at staging and handoff publication.

Bootstrap's necessary historical reads are explicit verification work, not hidden routine delta
costs. No O(1), universal limit, physical/default-runtime I/O, or power-loss guarantee follows.
Unknown metric attribution remains unavailable, not measured zero.

Handoff validation uses the same strict source-history, checkpoint/raw-byte, and projection folds
before retaining or signing a new head. A fresh hash of current bytes is not proof that those bytes
are the witnessed successor. Prior sealed observation prefixes must remain unchanged, and the
successor publication range must extend them exactly. Pending intent, absent/corrupt checkpoint,
unallocated file, or unrecorded profile/raw observation change blocks publication.

Native file operations recheck authenticated custody after acquiring their actual observation or
baseline mutation lock and before durable publication. Session release, cohort close, and handoff
refuse while the privately tracked native operation is in flight. Authenticated recovery is a
separate operation and cannot bypass a stale fence; unknown or partial source bytes stay retained.

## Source-allocation and crash boundaries

Copied UUID markers, path strings, inode values, and timestamps are not durable allocation proof.
Any retained main-database allocation link is inert metadata: SQLite uses only its enrolled canonical
pathname; the link is never opened as another database/raw reader, and WAL/SHM files are never
hardlinked. Only the exact authenticated allocation pair may receive a link-count exception;
generic private-file validation remains strict. Canonical-path concurrency, checkpoint, reopen,
and same-path replacement require focused evidence.

Root/journal and append-file allocation replacement must reject, including copied marker bytes.
Qualified profile atomic replacements are checked against authenticated publication history rather
than a permanently frozen original profile inode.

Partial provisioning/enrollment, uncommitted evidence, uncertain authority writes, old cut/head
replay, stale/borrowed/replaced local capabilities, and divergent source history fail closed.
Source-committed but unsealed changes require explicit recovery, not automatic zero-tip recapture.
Durably committed evidence can recover its own exact cache bytes; stale cache cannot select a head.
Unknown source residues are preserved; no blind append retry, truncation, or journal reseeding occurs.

The first authenticated component slice retains allocation identity for the observation files
present at genuine enrollment. It rejects creation or use of an unallocated later observation file
before native mutation; it does not claim production support for indefinitely growing daily files.
This bounded envelope is a remaining Foundation obligation, not permission to omit future data.
Profiles retain their qualified put/delete semantics. Initial raw observation prefix commitments
and signed per-cut raw-file/checkpoint commitments remain private authority evidence, not portable
candidate payload or source-authentication claims for excluded credential content.

Signed allowed-writer inventory derives from the genuine ledger configuration and must match
exactly on reopening, rebinding, and handoff. A constant label does not substitute for that inventory.
The reviewed fixture envelope includes the named sensor/assignment cohorts and explicitly labelled
test-writer DML; direct generated DML is never represented as native service-method qualification.

The first slice has one pinned issuer key. Missing/substituted pins or keys reject; automatic
rotation and trust-on-first-use are unsupported. Any later rotation requires independently
authorized key-generation and exact-head continuity.

Each independently provisioned authority owns exactly one arbitrary terrarium/source enrollment
in this first slice. A second enrollment is rejected before creating source allocation links; use
a distinct private authority for a distinct source. Enrollment serialization covers this check and
its side effects. This is not a hard-coded terrarium list or a complete fleet-coordination design.
A fresh fenced bootstrap session can seal one successor cut and then must close/rebootstrap;
successful handoff invalidates its old predecessor-bound continuation capability. Reused-writer
multi-cut continuity remains a separate capability and is not inferred from cold-bootstrap proof.
Owner fencing is qualified within the same Linux host/PID namespace with boot and process-start
identity available. Sharing a private authority across containers or PID namespaces is outside this
first-slice proof; process numbers alone are not a portable machine/session identity.

## Evidence and preserved invariants

The supervising test process may retain independent trust configuration and expected results, but
not participating issuer/source/seed/base capabilities. Preparation commits genuine C1 and exits;
a fresh process bootstraps C1, makes and seals C2, and exits; another fresh process bootstraps C2
and proves idle continuation. Earlier C1 remains reconstructible after C2. Both retained repository
candidates are checked against independently pinned source expectations; neither is ranked/adopted.

Negative cases include forged/self-hashed receipts, unpinned signatures, replay/CAS/fence conflicts,
source clones/replacements/relabels, wrong terrariums, stale epochs/contracts, changed seed bytes,
missing/rolled-back history or ancestry, swapped methods/capabilities, and interrupted persistence.

Preserve 47 = 34 active included + 7 historical mutation-blocked + 6 table-name-only dropped touches,
all 41 typed projected tables, exact int64 identities, and all 98 original V10 triggers. Production
V10 openers remain unchanged and reject the tools-research variant. Observation prefixes, CRLF,
blank/malformed/invalid-UTF-8 bytes and eligible EOF/privacy semantics remain unchanged. Private
tails, intents, credentials and allocation markers are not portable payload. Empty source T is not
the separate control-only media namespace sentinel. Public application assets are not backup data.

Focused acceptance and independent general/security/architecture review precede the exact full
local gate: `npm run ci:all -- --scratch-parent <approved-disk-backed-parent>`, using the prepared
Node 22.22.1 toolset. Local evidence is the source of truth; do not query, trigger, wait for, or
require GitHub Actions. Concrete commands and accepted results will be recorded with delivery.
