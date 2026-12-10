# BW-C20:F native care-append witness

Status: bounded tools-only weight-append increment delivered in PR #918. This extends the
existing Foundation/third-harness roadmap; it neither introduces a workpackage nor admits a
complete native recovery point. Production data, libraries, schemas and activation remain untouched.

The integrated tools candidate implements the envelope below. Architecture, general and
data-integrity re-reviews approve their bounded scopes; focused and native/declared-engine
acceptance pass. Exact local release acceptance passes all 39 commands; the merged tree equals
the accepted tree, with separate merged-source checks. These approvals do not qualify production writer participation or
complete Foundation.

## First positive envelope

Explicit default-off care policy names only native weight `record()` and correction on
`N/<terrarium>/care/resident-weights.jsonl`. Exact replay and conflicting operation-ID refusal share
that writer. Other optional feature combinations must be explicitly encoded or refused; existing
v1–v6 semantics are not inferred or silently upgraded. Lengths, preferences, targets, wildcard care
paths and post-enrollment care-file birth are outside the first positive increment.

Initial history is generated through the native service before enrollment. Signed custody binds
the actual terrarium/resident, canonical allocation, baseline context, raw initial bytes, completed
line boundary and EOF. The native writer remains `createResidentWeightsService` and its anchored
care storage; no copied event parser or role/state machine is introduced.

## Protected native append

Freeze input before awaiting. Cohort serialization and the actual baseline mutation lock precede
private operation admission and source checks. A registry-private operation binds the actual native
request, source/session/fence, original allocation, prior cursor and exact prestate. Receipt-shaped
source JSON, inode/mtime alone and caller-provided witness lists cannot issue authority.

The per-instance injected filesystem adapter observes the native-generated buffer before its
first real `O_APPEND` write. Persist exact suffix, optional separator, offsets, prestate and EOF as
PREPARED; then delegate native write-all, file sync and parent-directory sync. Verify exact bytes,
original allocation and immutable predecessor history before certifying completion, checkpoint,
publication and the protected current boundary. Every ordinary capture/stage/handoff/cold consumer
uses the same cadence and refuses pending, ahead-of-source or conflicting custody before effects.

Native care safety requires one link, whereas an allocation witness retains a second link. Any
tools-only compatibility adapter must authenticate that exact source/retained pair against real
descriptor/stat/path evidence. It must never globally hide link counts, modes, owners or file types.
A hardlink retains an inode, not historical append bytes: immutable prefix/EOF history must also
be retained outside source/cache rollback so original C1 remains independently verifiable after C2.

Lock ordering remains coordination, continuity when enabled in a qualified combination, baseline,
sorted observation locks, then a synchronous SQL cut. No database write transaction spans an await.
Historical resident/profile references remain coherent without fabricating profiles or requiring
historical records to carry the current context epoch.

### Coherent consumer entry points

Care-enabled synchronous cores require a genuine private read admission. Use the named asynchronous
wrappers exposed through the enrolled cohort/authority composition:

- `captureCareSeed` and `enrollCareSources` for generated genesis enrollment;
- `stageCareDelta` and `commitCareHandoff` for coherent capture and signed handoff;
- `bootstrapCareComponent` for pinned cold continuation;
- `bridgeCareCut` for control conversion and a materialized source expectation.

Each wrapper reserves a cohort FIFO ticket before awaiting filesystem locks. Source and authority
transactions must be idle before reservation and lock acquisition; stage/enrollment take their
synchronous source snapshot only after cadence is held. Inventory, rebind and handoff validate
the exact admitted source/cohort pair and signed care enablement. Genesis ownership expires after
the first sealed head; further work requires a genuinely bootstrapped current session.

Protected pending custody is checked before stale baseline or publisher ownership can be reclaimed.
Only the exact proven-active baseline lock is excluded from source inventory. Cold failure releases
resources after its read ticket ends; successful bootstrap transfers its actual publisher owner.
An omitted authority argument, copied admission or caller-provided journal is not a fallback path.

## Raw-byte projection

Care projection is byte identity, not normalized history API output or the observation candidate
filter. Track raw size, last completed LF offset and exact EOF fragment/hash independently. Preserve
blank, malformed, invalid-UTF8, unrelated and unknown-field bytes verbatim. When the native append
adds a missing separator, supersede the previous EOF representation exactly once; never concatenate
it twice or discard it. The existing size-as-completed-boundary care branch is not qualified unchanged.

Native weight operations read/hash their entire ledger. Qualify and meter the witness/capture path
without claiming history-independent cost for the complete native workflow or literal constant time.

Native IO counters distinguish full-ledger reads/hash inputs, actual syscall bytes, append-buffer
bytes, file/parent syncs and post-native reads. Separate `careCustody` counters account for current,
source, history, publication and checkpoint reads, cumulative hashes and chain verification. These
are additive per-operation observations, not a standalone benchmark or a constant-time claim.

The scope uses the genuine resident-lifecycle loader and refuses real pending repair journals,
regeneration markers and the durable restore lock before repair-clear logic. Generated fixture
events use `{kind:'local', label:'generated-pilot'}`; they do not impersonate an authenticated keeper.
The production process-local active restore-job view and LocalAuth/signer participation remain
outside this tools-only qualification.

## Failure disposition and evidence

Before-write, partial-write, file/parent-sync, pre-COMMITTED, publication/checkpoint and pre-seal
faults must leave exact uncertain bytes and refuse publication. This increment does not authorize
truncation, compensating overwrite, blind retry or positive care uncertainty recovery. Dead-owner
evidence cannot turn a partial append into a completed event. Missing enrolled files are not recreated.

Use generated arbitrary terrariums/residents and the real native writer for record/correction/replay.
Test source/cache rollback, missing history/checkpoints, clones/replacements, stale or forged
capabilities, unknown care files, cross-writer IDs and held native locks. Refusals must identify the
actual integrity boundary and preserve bytes, cursors, sealed head and portable output—not merely
fail earlier with a generic busy error. No positive test may insert trusted owners, fences or witnesses.

Extend the existing worker and declared dual-engine test: native C1, all owners exit, cold C2, exit,
ordinary cold idle, original-C1 reconstruction after C2 and isolated denial of live source/cache.
Focused tests and independent architecture/security/general review precede the parent's exact
39-command local gate. No Actions is queried, triggered, awaited or required.

This is one care-foundation increment. Length/preferences and remaining N/R coordination/witness
follow-ons remain owed. Production login/promotion seams, pristine-native schema adoption, C12–C14
raw-media tooling and integrated I retain their authorization boundaries. No production trust,
deployment, archival activation, engine adoption, physical power-loss or administrator-rollback
guarantee follows from fixture-only evidence.

## Arcadia contract coupling and refresh policy

`tools/blue-whale/bw-c20-durable-admission/pilot-care-executable-source-suffix.js` intentionally
hashes `lib/arcadia-contract.json` into `careContractDigest` (`v7`–`v11`) because
`lib/authorization.js` eagerly requires `lib/arcadia-contract.json` to load demo-scope route
policies (`global_surface_policies` and `visible_surface_policies`), and BW-C20's eager-closure
invariant binds every unconditional transitive dependency of the care roots.

That entry sits inside the frozen 104-entry historical prefix verified against
`tests/fixtures/bw-c20-source-contract-e590.json`. Removing or splitting it out of
`lib/arcadia-contract.json` would require a full BW-C20 structural-inventory migration and
`lib/authorization.js` digest rollover across all care selections, which is intentionally deferred
while Arcadia contract edits remain infrequent. When an authorized Arcadia contract metadata change
modifies `lib/arcadia-contract.json`, update the source-only descendant record following the
`BW-C20-ARCADIA-CARE-SOURCE-01` pattern in
`tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-arcadia-source-descendant.js`
and verify with the focused BW-C20 source-binding and closure tests.
