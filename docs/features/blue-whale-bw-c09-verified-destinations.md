# C09 manual verified destinations

## Source-delivery boundary

C09 adds a default-off manual Owner workflow that copies **one existing settled selective-v2
application export** to **one server-registered filesystem destination per attempt**. Multiple
registered destination IDs are supported. Both an explicitly selected plain artifact and the existing
managed-key ciphertext are eligible; managed ciphertext is the required native vertical proof.
Protected-profile, keeper-continuity, native-point and incremental-engine exports are not included.
Copying does not regenerate, re-encrypt or decrypt an archive, read key material, pause keeper writes,
change restore admission, or imply complete Blue Whale disaster protection.

The Owner authorized isolated source construction, generated/focused tests, independent review, exact
full CI, commit, PR/merge and safe cleanup on 2026-11-13. Production roots/configuration, real NAS or
private data, live keys, deployment/images/restarts, mounting/credentials, schedules, automatic
retention/deletion, C08 engine/format adoption, C20 F/I operational or numerical qualification,
sensor/hardware trust and physical-device acceptance remain held. Source merge activates nothing.

The Owner's 2026-11-14 combined header/C09 delivery approval supersedes only the code-shipping part
of that deployment hold: one reviewed, fully validated combined app may be published and deployed
through the existing immutable image-only tooling. Live destination configuration, adoption, key use
and every unrelated operational/data/hardware hold remain. Shipping code does not enable C09,
provision a destination, migrate data or grant physical-device acceptance.

## Registry and filesystem admission

Operator configuration uses only `BACKUP_DESTINATIONS_ENABLED` (`1`, or absent/`0` for disabled) and
`BACKUP_DESTINATIONS_JSON`. The latter is a strict version-1 object with exactly `version` and
`destinations`; each destination has exactly `id`, `label`, `kind`, `root`, `expectedRoot`, and `mount`.
Limits are 16 destinations, a 64-character opaque ASCII ID, a 120-character plain-text public label,
and a bounded 64-KiB registry. IDs are unique. `kind` is `local` or `mounted`.

`root` is an already-provisioned canonical absolute directory. `expectedRoot` binds lossless canonical
decimal `dev`, `ino`, `uid`, and numeric `mode:448` (0700). Root and ancestor ownership/modes must be
trusted: ordinary root/current-user-owned ancestors without group/world write are admitted, including
private 0700 ancestors and supported UID0 operation. Writable shared ancestors require root ownership
and the sticky bit; a non-root-owned 0777 ancestor is refused even when sticky. Symlinks, aliases, overlapping registered roots,
or overlap with source/notes/auth/media/export/restore/protected/lifecycle/recovery-delivery roots
refuse. Existing absent protected roots still require lexical/canonical-parent alias checks. No
browser path, root creation, ancestor chmod, automatic provisioning or alternate target exists.

Local `mount` is exactly null. Mounted `mount` is an exact operator-supplied witness with `mountPoint`,
`root`, `fsType`, `source`, and `majorMinor`, matched against the current Linux mountinfo entry
containing the pinned destination. A mount point must be the actual configured mounted root or its
ancestor, never an incidental local parent substituted after unmount. Mountinfo escaping is decoded
strictly; ambiguous/missing/substituted witnesses refuse. Pin root descriptors and mount identity at
admission, then revalidate placement before every publication boundary. A marker or different
`stat.dev` alone is not mount or physical-independence evidence.

The registry revision is SHA-256 of one canonical validated registry representation, including its
trusted root/witness bindings. HTTP returns IDs, labels, kind, revision and fixed status codes only,
never paths, raw filesystem errors or mount-source details. Disabled or invalid configuration probes
or mutates no destination and does not prevent legacy backup/restore startup. A bad individual root
is unavailable, never a healthy empty catalog or an application startup failure.

Supported Linux filesystems must provide trustworthy exclusive creation, no-clobber same-directory
hard links, private ownership/modes, descriptor-relative operations, and file/directory fsync.
Unsupported behavior refuses without overwriting rename, parent-filesystem, browser or plaintext
fallback. Generated local tests do not qualify arbitrary NFS/SMB, power-loss durability or fault domains.

## Shared source and durable startup fence

The integration-owned `backup-export-artifacts` provider wraps the existing jobs singleton and one
managed staging manager. Its journal is loaded before **both** managed `initialize()` deletion and
the legacy startup orphan sweep. Route TTL, explicit failed-job cleanup, managed expiry and explicit
provider cleanup all consult the same preservation predicate. Unknown/unreadable/invalid hold metadata
conservatively fences deletion; disabling new delivery never removes existing holds.

The legacy sweep helper is itself a frozen C20 source input. Its bytes remain unchanged: the provider
skips the entire legacy startup sweep whenever any durable source hold, invalid/unknown journal,
managed-staging uncertainty or provider uncertainty exists. Unrelated legacy orphan families may
therefore remain until a later no-hold restart; they are not deletion authority for held sources.
When no holds or uncertainty exist, the original sweep runs unchanged. Runtime cleanup keeps its
per-source guards in the unfrozen route/provider/managed-staging seams.

`acquire({jobId,expectedSha256,expectedBytes,consumerId})` returns immutable metadata, a bounded
descriptor-bound stream, actual closure observation and idempotent release. Current sources require
positively settled `ready`/`downloaded` producer evidence. Managed sources also require the existing
C07 completion receipt. Source path/type/identity/digest/size disagreement refuses. A public settled
job DTO adds SHA-256, never a source path or a premature/failed digest.

Restart acquisition is restricted to that exact durable attempt's held source identity and fresh
Owner authority supplied by the service; it reconstructs no job and grants no download authorization.
No C07 receipt regeneration, unknown orphan adoption, clock-based lease expiry or alternate source
search exists. Missing proof retains HOLD and exposes reconciliation-required status.

## HTTP and frozen public DTOs

All four routes are installation-wide, no-store, affirmative native active Owner only and non-Demo,
including when legacy Local Auth is disabled. `createBackupOwnerAuthPorts()` supplies authority;
central classification alone is insufficient. Revalidate live actor/session/revision before effects
and at significant phase boundaries. Persist no cookie, session identifier, grant, password or key.

- `GET /api/backup/destinations` returns `{enabled,state,config_revision,destinations,attempts}`.
  `state` is `disabled`, `invalid-configuration`, `available` or `reconciliation-required`.
  Each destination is `{id,label,kind,state,code,risk_condition,independence}`: state is `available`
  or `unavailable`, code is null or fixed refusal code, independence is always `unverified`.
  `attempts` is a bounded projection of pending/reconciliation attempts, not unbounded history.
  Optional exact query fields `source_job_id`, `sha256`, `bytes` request a read-only source-bound
  risk preview. All three are required together; unknown/extra fields refuse. A brief descriptor
  lease may inspect that settled source, but this request creates no attempt or destination artifact.
- `POST /api/backup/deliveries` accepts exactly `{destination_id,config_revision,source_job_id,
  sha256,bytes,idempotency_key,risk_acknowledgement}`. Bytes is a positive safe integer within the
  existing archive limit; UUIDs and digest are strict. Acknowledgement is exactly
  `{accepted:true,condition}`. Condition is `same-filesystem`, `different-filesystem-unverified`,
  or `unknown`, and must equal the fresh source/destination preview. The enclosing request binds
  acknowledgement to this exact source, destination and registry revision.
- `GET /api/backup/deliveries/:id` returns the allowlisted attempt DTO, with no hashing on polls.
- `POST /api/backup/deliveries/:id/cancel` accepts an empty object only, requests cancellation,
  and returns the same attempt DTO. It does not confuse aborting browser polling with server closure.

Attempt DTO is `{attempt_id,destination,source,status,phase,copied_bytes,capacity,risk,
receipt,reconciliation_required,source_release_reconciliation_required,idempotency_key,
cancel_available,error}`. `idempotency_key` is the original opaque request nonce, returned only to an
authorized Owner so exact same-attempt reconciliation remains executable after browser/session
state loss. It is not a credential, grant, or authority. Destination is `{id,label,kind,
config_revision}`; source is `{job_id,sha256,bytes,encryption}` with encryption `plain` or `managed`.
Risk is `{condition,independence:'unverified',acknowledged:true}`. Receipt is null until verified,
otherwise `{version:1,attempt_id,sha256,bytes,verified_at}`. Error is null or `{code,message}` with
fixed public copy. Capacity reuses the C08 redacted assessment. Public bytes are safe integers;
capacity's lossless byte observations remain decimal strings.

Status is `accepted`, `copying`, `verifying`, `cancel-requested`, `cancelled`, `failed`, `verified`,
`completion-uncertain`, or `reconciliation-required`. Phase distinguishes source acquisition,
temporary ownership, copy/readback, publication intent/published, receipt, and durable completion.
Do not expose an internal pathname or raw journal record as a DTO.

Same idempotency key and exact immutable request return the same attempt. Conflicting bindings
refuse; an unrelated export `409 active_job_id` is never adopted. Repeating the exact POST after an
uncertain/lost reply requests **same-attempt reconciliation**, not another export/copy or new filename.
Startup only loads evidence; it never blindly resumes effects. A missing removed registry entry
preserves old attempt evidence and copies but refuses new mutation.

Internal journal integration has three explicit ports in addition to ordinary create/update:
`listPending()` returns a bounded detached pending/reconciliation projection;
numeric epoch-millisecond `verifiedAt` retains the receipt's exact verification instant independently
of mutable `updatedAt`; `resumePhase` preserves the last provable progress checkpoint through an
uncertain/reconciliation state;
and `reconcileAttempt(attemptId, patch)` records only monotonic, same-attempt evidence checkpoints
from an uncertain state. The service must first validate the exact owned root/temp/publication/
receipt evidence. This server-only operation must preserve immutable bindings and source HOLD,
reject phase regression or identity replacement, and permit neither an arbitrary caller patch nor
unknown ownership to become completion. Final release still requires positively settled consumers
and owned-temp cleanup: the journal persists verified completion with its source hold first, then
persists hold release separately. A failure at either boundary does not authorize discarding evidence.
Safe terminal reconciliation after proven unpublished cleanup remains an integration acceptance
criterion; a memory-journal test alone is not proof of the real durable port.

### Restart source-release reconciliation

A release-index write can commit before a later readback/close error. Another marker deletion merely
moves that ambiguity, so startup conservatively derives a separate source-cleanup barrier from the
bounded index's released terminal records and their exact, fixed source-family leaves. Remaining
family members or unknown inspection preserve that attempt's source before either startup sweep;
positive whole-family absence requires pinned-root placement, ENOENT and settled descriptor closure.
No directory-history scan, startup archive hashing, persisted schema/phase, job reconstruction, C07
orphan adoption, or automatic receipt regeneration is introduced.

Destination truth stays unchanged: a verified destination remains verified with its original receipt
and immutable verification instant. `source_release_reconciliation_required` identifies the separate
local source-cleanup barrier; `reconciliation_required` includes it. `listPending()` and
`holdsSourceJob()` include restart barriers even when persisted `sourceHold` is false. Catalog/status
GETs report them without reconciling, deleting, or hashing archives. A genuinely successful release
whose source survives a restart also needs this conservative Owner reconciliation; acknowledgement
alone is never sufficient and unrelated/new managed exports remain usable.

The journal exposes `needsSourceReleaseReconciliation(attemptId)` plus its narrow internal barrier
acknowledgement mechanism. The provider's server-only `reconcileSourceRelease(attemptId)` performs
the bounded identity-bound cleanup/release composition after the service has checked fresh native
Owner authority, the exact immutable attempt binding and the actual destination outcome. For verified
copies, validate owned archive/receipt evidence; for failed/cancelled copies, establish closed owned
I/O, settled owned-temp cleanup and no published or unresolved publication possibility. Handle both
verified/HOLD and released-but-restart-fenced records before ordinary terminal replay returns.

This await-compatible provider port returns exactly `{sourceReleased, cleanupComplete, reconciliationRequired}`
booleans: success or a positively absent family is `{true,true,false}`; deferred, unknown or failed
cleanup is `{false,false,true}`. The service must not convert a deferred outcome into cleanup success.

Shared-source release remains per-attempt intent. After the service validates that attempt, the
provider may retain only its exact outcome-bound approval in a process-local map bounded by the
2,048-attempt index. Approval changes neither preservation nor the public reconciliation flags.
Another attempt requires its own explicit validation/approval; source identity equality grants no
authority for it. Restart discards approvals, and changed bound outcome/identity invalidates them.
Outstanding nonterminal, runtime, download and independent C07 holds always prevent deletion.

Shared cleanup groups exact source families by job, kind, identity and selection. Existing internal
tokens apply only to individually approved IDs, with one family-specific closeout observation per
token. Only the requested family may be deleted; another namespace's remaining files never become
absent merely because this family is absent. Once all required same-family attempts have separately
approved release, settled cleanup can clear their barriers together. An earlier deferred attempt can
then become clear on GET without another copy. Deferred calls retain approvals but never leave a
preservation exemption active outside the synchronous provider-owned cleanup section.

Original C07 startup namespace discovery, receipt/archive validation and settled-cache construction
remain enabled. C09 barrier derivation adds no archive reads; it does not suppress existing C07
verification. An archive-absent/receipt-present family can defer cleanup without globally blocking
only when the parsed receipt matches an exact indexed terminal managed delivery source and no
nonterminal delivery depends on that family. Never cache an absent archive as available. Unknown
names, malformed/missing receipts, temp/scratch evidence and unrelated families retain C07 refusal
behavior; an existing C07 block is never cleared by this exception.

Preserve every other runtime, durable, download or C07 hold. Reuse managed cleanup without overriding
independent C07 blocks; plain cleanup is descriptor/root anchored and bound to the original source
identity, never a generic sweep. Plain restart cleanup must work with an empty jobs Map. Current live
job/download ownership and normal TTL are not replaced with premature deletion. Cleanup failure keeps
or re-arms the runtime barrier; restart safety comes from remaining family presence, not a hoped-for
successful write-HOLD-back. Unknown ownership, removed configuration or persistent faults retain
evidence. Published destination archives/receipts are never cleanup targets.

Runtime drain is not an instruction to erase preserved artifacts. After ordinary export cleanup,
positively settled sources protected by exact durable C09 evidence may remain on disk and in the
jobs Map only when their producer, download and destination consumers are positively quiescent.
Active work, uncertain closure, unreadable/unknown preservation evidence, provider/managed uncertainty
and failed ordinary unpreserved cleanup still prevent a clean drain. Shutdown neither reconciles nor
acknowledges a source barrier and does not delete a preserved source to make the Map empty.

## Publication, cancellation and reconciliation

1. Validate Owner, registry/config revision, opened root/mount, settled source and exact risk ACK.
2. Acquire source; durably record its preservation fence **before any destination mutation**.
3. Record temp-create intent, exclusively create a 0600 temp, and persist its owned identity.
4. Stream bounded-memory bytes while hashing/counting. Independently read the temp through a fresh
   descriptor; verify source digest/size, fsync, and observe actual reader/writer closure.
5. Durably record publication intent. Same-directory create-only hard-link the owned temp to the
   attempt-specific final archive; no overwriting rename or replacement retry.
6. Revalidate published inode and independently read published bytes, settle only the positively
   owned temp-link cleanup, fsync directory, and retain resulting identity evidence.
7. Create-only publish a bounded canonical receipt; reread exact bytes and sync file/directory.
8. Durably checkpoint local verified completion, then release the source preservation fence.

Copy needs one source pass; required destination verification is a temp readback and a published
readback. Polling never repeats archive hashing. Receipt binds attempt, source hash/size,
destination/config/root/mount identity and verification instant/outcome. No recovery key accompanies it.
Capacity uses C08 future phase peaks/pools without recounting already allocated source bytes or the
hard link as a second archive allocation. Only demonstrated insufficiency blocks; estimates,
unknown/advisory observations and runtime ENOSPC retain their existing policy and truthful limits.

Lost replies, failed fsync/close/receipt/journal publication or ambiguous owned-temp cleanup are
completion-uncertain/HOLD, never proof that nothing was published. Hash equality alone is not
ownership. Same-attempt reconciliation validates durable phase and file identities; it may complete
only that attempt's provably owned publication/receipt transitions. It never adopts foreign files,
clears unknown HOLD, regenerates C07 receipts, makes another copy or deletes published copies.

Before publication, cancellation waits for actual consumer/writer closure, then may delete only a
positively owned temp; uncertain closure retains HOLD. After publication it cannot report ordinary
cancelled or delete the archive. Published archive/receipt families have no automatic TTL, GC or
retention. Failed records/copies are not silently discarded to regain capacity. Journal records and
idempotency evidence have a hard bounded admission limit, not a timer that abandons unresolved work.

## Owner interface

Settings → Data & Support adds a destination panel using shared tokens/controls and the existing
affirmative Owner/lazy access lifecycle. Create a portable archive through the existing producer,
then select a registered destination ID and explicitly copy that settled source. Preserve existing
Create & download behavior and explicit plain/managed choice; do not make a per-target export.
Wait for a successful destination check with no outstanding holds before preparing a source.
Retain only a validated current producer result, not an unrelated active job conflict.
Name the frozen scope on Copy. Changing enclosures, categories or encryption, starting a separate
download or losing the prepared source requires new preparation. A changed destination, registry
revision or risk condition also requires fresh acknowledgement. Reloading choices or losing or
changing a selected managed key invalidates the source even if the old selection returns.
Discard a pending catalog read with its prepared source. Late results cannot block Refresh or
report an error for the new selection. Changing the selection during a delivery invalidates
the next copy, even if the keeper switches back. Keep the submitted request and its encryption
choice for checking the original receipt and reconciling that attempt.

Show configured/disabled/unavailable, source preparing/ready, copy/verifying, verified,
cancel-requested/cancelled, failed and uncertain/reconciliation states distinctly. The checkbox states
that filesystem/readback evidence and acknowledgement do **not** prove an independent fault domain.
Unknown, auth-off, non-Owner and Demo contexts issue zero privileged catalog/status/copy requests.
Auth/view changes abort UI reads and fence stale updates without claiming server cancellation.
Same-attempt retry/reconciliation preserves immutable source/destination/idempotency bindings.
Keep unresolved holds separate even when they share a source. A previous receipt must not mask a
new submission with a lost reply. Release a request binding only on a definitive refusal or settled
outcome; after expiry, refresh the catalog without retrying the stale source. For an unanswered
submission, only a same-key refusal after journal lookup can establish that no attempt started.
An authentication failure or unreadable response cannot release it. Superseded status reads
cannot replace a newer receipt, unresolved request or cancellation.

Summary, caution and actions remain reachable at 320/390, 768 and desktop widths with actual keyboard
and scrolling checks. No camera overlay. Synchronize style-guide examples, feature copy and affected
visuals without masking text, shrinking content, changing thresholds or bulk-replacing baselines.

## Acceptance and evidence limits

The execution plan's six milestones and complete verification matrix remain the acceptance checklist.
Focused source-seam evidence is diagnostic, not full-gate or whole-C09 acceptance. Final evidence
must include native Owner managed ciphertext delivery, independent expected bytes/hash, durable
receipt, unchanged JSONL, concurrent HTTP/consumer/TTL, restart-before-cleanup, faults at all
publication/journal boundaries, idempotency, cancellation/authority loss, mount substitution,
capacity/refusal, UI/fetch lifecycle, raw changed-module coverage and independent reviews.

New Owner-route authorization bytes require only the separately authorized exact C09 source-only
descendant proof. Original tuples, fixtures and C07 record remain untouched; unrelated frozen inputs
may not be resealed. Full CI runs once on the integrated candidate after cheap barriers and affected
visuals/reviews. Source merge, exact-head terminal review, remote-tree verification and narrowly
classified tracker/index closeout remain required. Real NAS, physical fault-domain/power-loss and
physical browser/screen-reader acceptance remain unperformed and separately held.
