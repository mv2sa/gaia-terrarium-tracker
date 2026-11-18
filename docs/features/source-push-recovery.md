# Terminated ambiguous push recovery

Reviewed implementation contract for [Source Push Recovery](../projects/project-source-push-recovery.md).
The capability is not available until implemented, independently reviewed and validated. Project
authorization never supplies the separate exact-operation approval required below.

## Scope and fixed boundaries

Only a current PUSH reservation with durable intent, outcome `null` or `unknown`, and no cleanup
transition may enter this path. Its authentic native supervision must prove same-boot termination
with the owner, supervisor, every registered group member and coordinator absent. Live, zombie,
reused, unreadable, incomplete, unsealed, cross-boot or substituted evidence refuses.

The successor is a genuinely new, accepted PUSH on a different non-default branch. It cannot be
already up to date. No old command or destination is replayed, deleted, force-updated or repaired.
The predecessor's effect and attribution remain unknown/unproven even if its remote ref matches,
differs or disappears. Local termination does not prove that a remote request cannot still complete.

As with existing native supervision, verification assumes an authentic same-host process view.
Changed PID namespaces or remounted process views are outside this qualified recovery profile;
this is not a hostile-root sandbox or independent authentication of a trusted operator's host.

The existing merge-only `--after-operation` contract, positive historical proof and schema remain
unchanged. Ambiguous PRs and generic reservation clearing are not admitted. This capability uses
the default common-journal store only; custom stores remain outside its narrow scope.

## Public commands and authority

```text
node scripts/delivery.js source recovery-plan
  --operation-id ID --pin FILE --local-review FILE --output FILE [--cwd DIR]
node scripts/delivery.js source recover-push
  --plan FILE --owner-approval FILE [--cwd DIR]
```

Neither command accepts `--state-dir`, `--after-operation`, arbitrary destinations, or skip/force
flags. Only `recovery-plan` accepts `--admin-evidence`, and only for the closeout route below. The
loaded implementation root, canonical checkout and plan identity must match; `--cwd` cannot import
recovery authority across checkouts.

## Independent project closeout recovery

Explicitly select `source recovery-plan ... --admin-evidence EVIDENCE_SHA256` for an ambiguous
`project-closeout-v2` push. The predecessor's registered acceptance identity is historical; its
original evidence need not still be fresh. It must still be a current ambiguous push with durable
intent and the same strict native termination proof. The successor must be a different **absent**
non-default branch and pass the existing [v2 classifier and evidence checks](project-closeout-v2.md).
Recovery never switches to full acceptance on refusal, reruns the original push, or writes its ref.
The legacy full-receipt path and merge-only handoff are unchanged.

Version 2 plan and approval use scope `terminated-ambiguous-push-closeout-v2`. The plan adds the
predecessor's complete typed `acceptanceIdentity` to its bound predecessor summary and uses the
typed successor `{runId,fingerprint,candidateTree,comparisonBase,policy,receiptId}`; `policy` is
`project-closeout-v2` and `receiptId` is the registered documentation evidence ID, not a full receipt.
Plan and intent hashes use the `source-push-recovery-{plan,intent}-v2` domains. The existing journal
and one-use claim, transfer, verified-only release and historical read rules still apply. Older
clients refuse the new authority; do not remove or translate completed or partial artifacts.

The plan's maximum fifteen-minute validity is also bounded by evidence expiry. Wait to request
exact Owner consent until evidence, independent review, ownership and timing are ready. Execution
rechecks exact current evidence under the existing non-reclaiming gate lock, Owner/admin identity,
private input bytes, reservation, pin and native proof. The existing v2 hook independently verifies
the outgoing context and typed acceptance; its recovery-only descriptor binds the approval window,
and the hook must authorize the outgoing update before that window closes. A transport authorized
within the window can still complete later; local expiry does not prove a remote operation stopped.
Insufficient time refuses rather than renewing a plan or approval. Expired authority alone does not
invalidate newer, unchanged acceptance and review.

Fresh evidence from a changed run requires a review bound to that run. An unchanged eligible
head/tree/base/fingerprint/run can keep its existing independent review when only the branch name
changes. A changed head or base, unsafe delta or unqualified checker requires revalidation or refusal,
not relabeling. Missing or contradictory provenance and withdrawn Owner/admin authority refuse with
no automatic fallback. Historical receipt bytes and the old unknown outcome remain intact. Qualify
and register the changed delivery checker through the ordinary source gate/review/merge path before
real use; a simulated closeout cannot qualify its own checker.

Planning is journal-read-only and writes only a new inert caller-owned plan file. It does not create
coordination directories, sockets, reservations or claims. Output is bounded:
`{ok:true,planId,intentId,expiresAt,authority:false,approvalRequired:true,journalReadOnly:true}`.
Execution uses the shared ordinary-PUSH path only after the explicit recovery admission. Safe output
may report operation IDs, fixed recovery states, approval consumption and lock/cleanup uncertainty,
not raw bindings, private paths, approvals, records or provider errors.

Files are canonical, caller-owned single-link regular files, mode `0600`, in private mode-`0700`
directories. Existing output paths, symlinks, exposed modes and substituted inputs refuse. The current
authenticated repository Owner/admin and independent-review/operator identity are checked through
the existing GET-only mechanism during planning and at every execution authorization fence.
This retains same-UID operator/root trust; it is not cryptographic human authentication.

For the intentionally unpublished successor, `authorIdentity` comes from the securely bound actual
terminal-review artifact under the existing operator-attested review profile. Planning retains that
identity; execution requires it and the same artifact bytes/metadata. Do not infer a GitHub login from
commit metadata or require the unpushed commit to exist remotely. Reviewer independence from both
author and operator identities/sessions, exact descriptor sessions, and fresh Owner/admin checks remain.

Plan output must be outside the executing checkout and common Git directory, including journal,
native-supervision and toolset storage. A caller-selected output must not turn inert planning into a
write to protected evidence or source state. Invocation starts in the accepted loaded checkout;
`--cwd`, when supplied, must equal that same canonical root rather than selecting another context.

## Encoding and exact bindings

`Hash` is 64 lowercase hex; `ID` is 32 lowercase hex; `OID` is the existing Git OID type; `Ms` is a
nonnegative safe integer. `C(x)` is UTF-8 JSON with recursively lexicographically sorted object keys,
unchanged array order, integer numbers only, no whitespace/newline. Plan/approval raw bytes must
equal `C(parsed)`, rejecting duplicate keys and noncanonical encoding. Unknown object keys refuse.

`H(domain,x) = SHA256(UTF8(domain + "\0") || C(x))`; `Raw(bytes) = SHA256(bytes)`.
The pure policy leaf exports `canonicalBytes(value)` and `domainHash(domain,value)` so proof,
journal and orchestration share that encoding rather than duplicate it.

```text
Pin = {repo,head,tree,branch,base,baseOid}                 // existing source pin
Acceptance = {runId,fingerprint,candidateTree,comparisonBase}
Dir = {path,device,inode,uid,mode}                        // device/inode decimal strings
File = {path,device,inode,uid,mode,nlink:1,size,mtimeNs,ctimeNs,sha256}
Snapshot = {directories:Dir[],files:File[],sha256}
NativeId = {pid,pgid,bootId,start}                        // PID/PGID >=2; start decimal
JournalOwner = {pid,boot,ticks,token}                    // existing identity
LocalReview = {artifactPath,artifactSha256,reviewerIdentity,reviewerSession,
               operatorSession,authorSession}
Review = {descriptor:LocalReview,operatorIdentity,authorIdentity,file:File}
NativeProof = {policy:"absent-same-boot-v1",bootId,requestId,registryId,registryDigest,
               supervisor:NativeId,owner:NativeId,groups:NativeId[],coordinators:NativeId[],
               manifest:Snapshot,sha256}
Predecessor = {operationId,generation,bindingDigest,kind:"push",outcome:null|"unknown",
               hasIntent:true,owner:JournalOwner,raw:Snapshot,reservation:File}
Implementation = {checkout:Dir,gitDir:Dir,head,tree,sourceDigest,policyDigest,sha256}
```

Snapshot arrays are unique and sorted by canonical path using deterministic string ordering.
Device/inode and nanosecond timestamp values are decimal strings, not lossy numeric conversions.
Serialized `mode` contains permission and special bits only (`stat.mode & 0o7777`); filesystem type
is established by secure I/O, not caller-supplied type bits in that field.
Snapshot hash uses domain `source-push-recovery-snapshot-v1` over `{directories,files}`.
Predecessor raw data contains exactly its operation/locator files and bound ancestry; reservation
is separate because it will be replaced. The native manifest covers the complete verified registry,
binding, head, seal and sequence files with their bound directories. Paths are derived natively,
never accepted as arbitrary read targets. Access times are excluded.

Native proof uses domain `source-push-recovery-proof-v1`, excluding its own hash. Implementation
uses `source-push-recovery-implementation-v1` over `{head,tree,sourceDigest,policyDigest}` recomputed
from the executing accepted checkout. Review descriptor path/hash must equal its bound file path/hash;
existing actual terminal artifact and independence checks remain mandatory.

```text
Plan = {
 version:1,kind:"source-push-recovery-plan",scope:"terminated-ambiguous-push-successor-v1",
 planId:Hash,intentId:ID,createdAt:Ms,expiresAt:Ms,bootId,
 journal:{common:Dir,registry:Dir,store:Dir,scopeId:Hash},
 predecessor:Predecessor,nativeProof:NativeProof,
 successor:{kind:"push",pin:Pin,destinationRef,expectedRemoteOid:OID,
            acceptance:Acceptance,review:Review},
 implementation:Implementation,bootstrap:{unmerged:boolean,publicationHead:OID},
 releasePolicy:"verified-successor-only"
}
Approval = {
 version:1,kind:"source-push-recovery-approval",scope:"terminated-ambiguous-push-successor-v1",
 planId:Hash,planFileSha256:Hash,intentId:ID,owner:{identity,sessionId,attested:true},
 createdAt:Ms,expiresAt:Ms,acknowledgments:{
  predecessorOutcome:"unknown",predecessorAttribution:"unproven",predecessorNoEffectProven:false,
  noPredecessorReplay:true,noPredecessorRefWrites:true,oneUse:true,
  postTransferFailure:"retain-successor-reservation",unmergedBootstrap:boolean
 }
}
```

Plan ID uses domain `source-push-recovery-plan-v1` over the plan without its ID. An absent destination
uses an all-zero expected OID of the successor OID length; otherwise bind the exact single observed
OID. Destination is exactly `refs/heads/` plus successor branch. Publication head equals successor
head; implementation head/tree equal successor head/tree. Scope ID reuses the existing repo/base
computation, not a new coordination namespace. Owner equals fresh repository Owner/admin and review
operator identity/session; bootstrap acknowledgment equals the plan flag.

Legacy plan lifetime is exactly 900,000 ms. Approval cannot live longer or outlast the plan. Future issuance,
clock rollback, expiry, changed inputs or boot drift refuse at authority checks. No extension/refund
or reuse-latest flag exists. Plan-file hash covers the actual complete bytes. Approval raw hash is
computed when securely read; neither document contains its own raw hash.

The approved logical `intentId` is separate from execution-generated operation/native request IDs
and request identity. An immutable consumption claim binds those execution IDs to the approved
semantic intent; callers cannot predict or supply native execution identities through CLI input.

## Journal state machine and persistence

1. **Observation:** predecessor owns generation g. Inert plan/approval change no journal state.
2. **Consumption:** under the existing `.allocation` guard, revalidate all exact bindings, native
   absence, approval, normal acceptance/review, current base and expected destination. Exclusive,
   durable intent-directory allocation irreversibly consumes the approval. Partial residue blocks reuse.
3. **Preparation:** durably persist successor locator/record at g+1, the claim, exact input bytes and
   distinct PUSH-recovery handoff. This preparation grants no permission to push.
4. **Transfer:** perform one atomic durable replacement of the existing reservation owner followed
   by directory fsync. No deletion gap, second replacement or predecessor rewrite is allowed.
5. **Intent/effect:** bind authentic successor supervision, prepare the normal private hook, reauthorize
   and recheck all preserved proof/current-successor bindings, persist intent, push once, then verify
   the original hook witness and remote postcondition.

Pre-transfer failure leaves the predecessor reservation; consumed approval stays consumed.
Post-transfer/pre-intent rejection leaves the successor current and blocked, even if its record says
rejected. Post-intent uncertainty remains blocked. **Only verified successor success releases its
reservation.** No automatic resume, retry, rollback, stale-guard stealing or recovery of an intent-less
blocked successor is included. Failure after rename but before fsync means no push and no success,
even if new ownership appears visible; never roll back automatically.

Use only `delivery-source-v1/push-recovery-v1/<intentId>/` with completed files
`claim.json`, `plan.json`, `approval.json`, `handoff.json`; preserve input bytes verbatim. Admit at most
256 typed intent directories. Unknown/malformed entries refuse; incomplete consumption residue stays
blocked. Existing merge `.handoff` records/schema are untouched.

```text
Claim = {version:1,kind:"push-recovery-claim",intentId,planId,planFileSha256,approvalFileSha256,
         claimedAt,bootId,operationId,requestId,requestIdentity,owner:JournalOwner,successorBinding}
Handoff = {version:1,kind:"push-recovery-handoff",intentId,planId,scopeId,predecessorId,successorId,
           previousGeneration,generation,predecessorBinding,predecessorRawSha256,
           reservationRawSha256,nativeProofSha256,successorBinding,claimSha256,
           releasePolicy:"verified-successor-only",predecessorEffect:"unknown",attribution:"unproven"}
```

Historical validation checks structural/digest coherence and approval validity **at consumption**,
not present expiry, boot, checkout existence or current reservation. A committed historical read may
return `reservation:null` when its successor is no longer current. Live transferred-proof/intent
checks separately require that exact successor to be current; history never grants authority.

## Internal module boundaries

The pure policy module exports `parsePlan`, `parseApproval`, `validateApproval`, `semanticIntent`,
`reviewIdentity`, and the shared canonical/hash utilities above. Bounded secure readers use
`O_NOFOLLOW`, private regular single-link files, descriptor/path identity and before/after stability,
and hash actual buffers rather than reserialized old JSON. Recheck manifests after every asynchronous
authorization fence and under the existing allocation guard immediately before transfer.
Manifests here are the secure-reader bindings (bound plan, approval and review inputs, predecessor raw
and reservation snapshots, and the native supervision manifest); each authorization phase also
repeats one complete candidate capture and receipt verification after its last remote observation,
followed by fresh manifest, local pin, hook and clock checks before the phase returns.

`semanticIntent(plan)` hashes the full validated plan without its self-hash using
`source-push-recovery-intent-v1`. `reviewIdentity(review)` takes the complete bound `Review` and
returns the compatible journal identity object with `policy`, `artifactDigest` and a `reviewId` hashed
under `source-push-recovery-review-v1`. Neither helper replaces actual review-artifact verification.

Native proof reuses intrinsic sealed-chain validation internally. Preserve `verifySourceTermination`
and the old merge contract. New distinct functions are:
`verifyCurrentPushTermination({cwd,operationId,signal})` and
`verifyTransferredPushTermination({cwd,intentId,successorOperationId,signal})`.
Neither accepts a skip-current/historical-authorization Boolean. The first requires the predecessor
current; the second reads retained typed recovery history, requires the successor current and repeats
the strict native absence/proof checks.

### Bounded proc teardown compatibility

Shared `identity(pid)` acceptance remains strict: a negative or otherwise invalid group does not
become a returned identity, and group zero retains its existing acceptance. The original proc read
and ordinary returned fields remain. A module-private, one-shot witness may classify that same
read without adding raw proc text or new public Error properties. A witness is PID-bound, consumed
even on a wrong-PID attempt, and invalidated by the next identity invocation.

Only a fully validated, conservative Linux terminal profile is eligible: matching canonical PID
and stat framing, printable ASCII command name of at most 64 characters, exactly 50 post-command
fields, one final LF, canonical signed/unsigned numeric bounds, state `X`, positive start time and
the exact unavailable-signal-handler defaults, including group/session `-1` and parent/thread
count zero. Other layouts, encodings, malformed fields or dead-state tokens alone are not eligible.
The 4 KiB check bounds added classifier work, not the existing read's bytes or allocation.

`consumeProcStatReadWitness(error,pid)` exposes only a closed terminal/absence classification,
not an authorization token or generic parser. Native absence requires the actual stat-read
exception, a non-Proxy native Error and an own data `ENOENT`/`ESRCH` code; copied objects, getters,
Proxy traps and caller-created errno substitutes do not supply a read witness. Trusted same-UID
filesystem and module behavior remain part of the existing process-view boundary.

Each strict-absence check permits at most one terminal candidate outside its complete protected
PID set to receive one confirming read. Only genuine native disappearance permits a fresh complete
scan; any returned incarnation, persistent anomaly, malformed identity, permission/I/O error or
uncertainty refuses. That second scan rechecks boot, every protected identity and all group
membership, allows no further accommodation, and refuses candidate-PID reappearance. Cancellation
remains checked around reads and scans. Both original stable-proof absence checks and all manifest,
chain, current-reservation and expected-proof fences remain; a complete proof therefore has at
most two confirmations and four scans. No sleep, recursive retry, timer extension or broad dead-
process exemption is introduced. This does not resolve an unknown predecessor remote effect.

The existing journal closure supplies a narrow private facade to the recovery journal leaf:
`inspectCurrentPush`, `assertCurrentPredecessor`, `underAllocationGuard`, `prepareSuccessor`,
`claimIntent`, `persistInputs`, `persistSuccessor`, `persistHandoff`, `replaceReservation`,
`readCommittedRecovery`, and `makeVerifiedOnlyHandle`. No arbitrary-path replacement, generic unlock
or caller-selectable release policy is exposed. Public journal read methods are `inspectCurrentPush`
and `readPushRecovery`; the explicit transition method is `beginPushRecovery`.

The facade validates complete registry health before entering its guarded action. Its specific raw
predecessor recheck does not re-enumerate the caller's own partially persisted claim during guarded
preparation; no ordinary admission or planner may treat incomplete residue as healthy. Historical
input reads return secure private `Bound` records (`{value,file,bytes}`) for the leaf to validate and
unwrap; buffers remain private memory rather than public binding objects. Recovery-only `close()`
returns `{released:boolean}` so lifecycle output cannot mistake known retention for release; ordinary
handle behavior is unchanged.

The private facade also supplies `assertInputBindings({plan,approval})` to re-read the originally
selected private input files and compare their full metadata and bytes at transfer/intent fences.
Read-only `readPrivateRecoveryInput(file,kind)` and `assertBoundPrivateFile(boundFile,{kind})`
distinguish external caller-selected plan/approval/review documents from native-derived journal
snapshot paths. Kinds select fixed size caps; there is no CLI root-skip or arbitrary-size option.
The recovery leaf factory returns `readPushRecovery` and `beginPushRecovery`, matching the journal's
lazy delegation; historical validation remains separate from live admission.

The leaf's `begin` takes secure bound plan/approval, internally generated execution identities,
fresh authorization and fixed native proof callbacks. Proof callbacks are synchronous and thenables
refuse. Authorization phases are `before-guard`, `under-guard`, `before-intent`; normal receipt,
review, local pin, Owner/admin and remote checks are repeated. Lifecycle recovery input is mutually
exclusive with `afterOperationId`; ordinary calls never infer recovery. Only the trusted composition
supplies callbacks, not CLI inputs.

## Evidence and operator boundary

Native tests must preserve real filesystem/process/seal/CAS behavior and use two competing processes
and actual abrupt termination at consumption, persistence, rename/fsync, native binding, intent,
effect and verification cuts. Refusal tests require zero successor remote writes, no old-ref effects,
unchanged predecessor/evidence bytes and no approval replay. Include raw-equivalent JSON reformatting,
substitution, missing proof, PID/boot/approval drift and unchanged merge-handoff negatives.

Drive the real CLI/worker/lifecycle/journal/native verifier. Synthetic acceptance/network seams may
avoid recursive CI or real GitHub effects only when disclosed; they must not fake journal/native
termination authorization. Focused checks precede the unchanged normal 43-command gate.

The bootstrap sequence is implement/test, freeze/commit, exact gate and independent receipt-bound
review, then generate an inert exact plan. **Stop for Owner approval** of that plan, unknown old
outcome, irreversible blocked-failure policy and the exact unmerged-tooling self-publication candidate.
Only that separate approval permits the one recovery push. Normal PR/server requirements and actual
merge verification remain afterward. Integrate and revalidate the preserved UI closeout against its
new current base/policy; never rebind its old receipt to changed inputs.

Merge-only local-review/protection substitution policy belongs to that later normal merge, not to
recovery PUSH admission. Do not invent policy assurances, timestamps or acknowledgment fields for
recovery; this distinction never supplies merge clearance or waives a server restriction on the push.

The new versioned journal namespace is a delivery-tool compatibility boundary. Older delivery code
must fail closed on unknown registry entries, not ignore or delete them. Use the accepted new tooling
for recovery and integrate the resulting published tooling before later source admission in older
worktrees. Preserve those worktrees; do not silently upgrade their code or replay their operations.
The exact-use Owner decision must disclose this compatibility impact along with unmerged bootstrap
and irreversible blocked-failure risk.
