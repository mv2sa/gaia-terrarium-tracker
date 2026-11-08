# Blue Whale C07-a — offline key-lifecycle model

## Status and scope

The Owner authorized this bounded milestone after C06-b's local qualification: a compatibility audit,
threat model and executable key-lifecycle/recovery-acknowledgement state machine, with generated
fixtures, focused tests and independent review. This document fixes its implementation contract.
The [project tracker](../projects/project-blue-whale.md) owns authorization, compatibility evidence,
implementation/review status and the source-bound local acceptance receipt.

This is a **dormant, synchronous, metadata-only model**, not an operational key service. It has no
filesystem, network, randomness or clock dependency. Nothing imports it from the server, routes,
jobs, providers or schedulers. It does not generate, encrypt, persist, export, retrieve, revoke or
destroy actual key material, select a recovery-file format, enable a schedule or rewrite archives.
No C06 source, package dependency or separately held C08 recovery operation changes.

Existing policy remains fixed: manual passphrases are transient; future scheduled keys use protected
mode-0600 host storage excluded from every archive; recovery-key export and acknowledgement precede
scheduled encryption; rotation affects future backups only and old recovery keys remain necessary.
Restic credentials are separate. Implementing those storage/activation adapters is outside C07-a.

## Threat model and non-guarantees

Assets are truthful export/acknowledgement history, immutable key identity, correct future-key
selection and preservation of old-archive recovery information. Consider unauthorized callers,
mistaken operators, stale commands, substituted export descriptors, malformed snapshots, interrupted
rotation and accidental secret-bearing input.

The model validates **workflow consistency**, not live Owner identity, actual key possession, physical
custody, file delivery, successful recovery, protected storage or a separate fault domain. A descriptor
digest is public metadata supplied by a future trusted adapter, not proof that this model verified a
real recovery file. Reporting a key lost records an assertion; it does not prove destruction.

Freshness is **relative to the supplied state**. A stale command against an advanced state fails, but
an older complete state can be reused to fork model history. Factory branding is not durable freshness
or authenticity. Snapshot revision anchors come from trusted caller/test context; they do not implement
durable compare-and-swap, signed history or anti-rollback. Self-consistent tampering cannot be disproved
by this model alone. Production persistence, authority and concurrency must be separately designed.

## API and admission boundaries

`lib/backup-key-lifecycle-model.js` exports one named factory:

```js
createKeyLifecycleModel({ assertAuthority });
```

The frozen factory result exposes:

- `initialState({ modelId })` → `{ ok: true, state }` or `{ ok: false, code }`.
- `transition(state, command, operationContext)` → the same result shape.
- `restoreSnapshot(snapshot, { expectedModelId, expectedRevision })` → the same result shape.
- `projectPublic(state)` → `{ ok: true, snapshot }` or `{ ok: false, code }`.

Invalid factory configuration throws only a fixed `C07_INVALID_INPUT` error. Other failures return a
frozen fixed-code result with no replacement state, raw exception, message, cause or caller input.
Accepted state belongs to this factory through a private WeakSet. Transition/projection reject a
copied or foreign state; restoration validates detached public metadata before branding a fresh state.

Accept only plain own data properties. Reject accessors without invoking them, proxies before
inspection, symbols, unexpected fields, invalid prototypes, sparse/extended arrays and nested material
objects. Inspect bounded arrays before traversing their contents. UUIDs are bounded canonical lowercase
UUID strings; fingerprints and descriptor digests are 64 lowercase hexadecimal characters. Numeric
generations are positive safe integers; revision is a nonnegative safe integer starting at zero.

Model admission bounds are **128 key records and 512 export records**. Exceeding either bound or
overflowing revision returns `C07_LIMIT_EXCEEDED`; history is never truncated. These are bounded-model
resource limits, not a production retention or key-deletion policy. No real key bytes, passphrases,
paths, credentials, operation contexts or raw errors enter state or projections.

## Canonical public schema

State and detached public snapshots have exactly:

```text
schemaVersion: 1
modelId: UUID
purpose: "portable-backup"
revision: nonnegative safe integer
runtimeEnabled: false
keys: key records in registration order
exports: export records in begin-export order
```

A key record has exactly `{ keyId, fingerprint, generation, role, reason }`:

- Roles: `pending`, `active`, `decrypt-only`, `retired`.
- Nonretired records require `reason: null`.
- Retired reasons: `cancelled-pending` or `reported-lost`.
- IDs and fingerprints are unique across all key history, including retired records.
- Generation is assigned contiguously from one by registration order; caller relabelling is refused.

Every export record contains the following **nine-field binding**, plus `status`:

```text
modelId, purpose, keyId, fingerprint, keyGeneration,
exportId, exportGeneration, descriptorVersion, descriptorSha256
```

Export IDs are unique; export generation is assigned contiguously from one across the whole model.
Statuses are `pending`, `published`, `acknowledged`. `descriptorVersion` is an opaque positive safe
integer from a future adapter, not selection or verification of a real recovery-file format.
Command bindings may carry another well-formed purpose label so a cross-purpose tuple is rejected
by binding comparison; stored records must repeat the model's exact fixed purpose.

At most one key is active and at most one is pending. A pending key is the latest registered key.
Active/decrypt-only keys require their latest export to be acknowledged; any active generation is
newer than all decrypt-only generations. Exports must reference a registered key and repeat its
identity and the enclosing model's identity exactly. No separate active/candidate pointer is stored.

All outputs are fresh, deeply immutable, allowlisted public objects. Do not retain or spread caller
objects. Public snapshots round-trip through JSON and restoration with the same canonical schema.

## Commands and authority

Every command has `type` and `expectedRevision`, plus exactly the fields below.

| Type | Additional fields | Effect |
| --- | --- | --- |
| `REGISTER_CANDIDATE` | `keyId`, `fingerprint` | Append one pending key; refuse if another candidate exists. |
| `BEGIN_EXPORT` | `keyId`, `exportId`, `descriptorVersion`, `descriptorSha256` | Append a pending export for the candidate. A newer attempt supersedes old acknowledgement eligibility, not history. |
| `EXPORT_PUBLISHED` | `binding` | Record an authorized adapter observation of completed publication for the current pending export. |
| `ACK_EXPORT` | `binding` | Record an authorized operator attestation for the exact current published export. |
| `ACTIVATE_CANDIDATE` | `keyId` | Require the candidate's current acknowledged export, then atomically mark it active and the prior active key decrypt-only. |
| `CANCEL_CANDIDATE` | `keyId` | Retire the pending candidate with `cancelled-pending`; keep prior active selection and all history. |
| `REPORT_LOST` | `keyId` | Retire a nonretired key with `reported-lost`; never fall back to another generation. |

`binding` contains exactly the nine fields above. Compare every field with the current stored export;
wrong model, purpose, key, fingerprint, generation, export, descriptor version or digest cannot be
acknowledged. A superseded export is not current even if it was previously acknowledged. An original
ACK replay against the advanced state returns `C07_REVISION_MISMATCH`; retrying at the current revision
with an already acknowledged current binding returns `C07_ACK_REPLAY`. Neither advances state.
Publication is not inferred from starting a download, providing a digest or a caller `exported` flag.

Recognized but unsupported policies are `RETIRE`, `REVOKE`, `DESTROY` (with `keyId`) and
`ENABLE_SCHEDULE` (no additional fields). They return `C07_POLICY_UNIMPLEMENTED`, never act on material
or invoke authority. General retirement/destruction of historical recovery keys is not implemented.

Freeze transition precedence:

1. Structural/state validation.
2. Exact expected-revision comparison.
3. Unsupported-policy refusal.
4. Trusted synchronous authority assertion.
5. Domain/binding/role/limit checks.
6. Produce new immutable state with revision incremented exactly once.

`assertAuthority(operationContext, action, binding)` must return **exactly `true`**. Action labels are
the seven supported command names, without aliases. Throws and all other returns yield
`C07_AUTHORITY_REQUIRED`; the model never awaits or invokes a returned thenable. This injected test
assertion is not live Owner authorization, and caller `ownerAuthorized` booleans grant nothing.

Pass authority a detached deeply frozen public binding: key identity for key actions, and the full
export tuple for export actions. Where a target key is unknown, identity fields unavailable from state
are explicitly null rather than guessed; successful authority assertion still cannot bypass subsequent
domain checks. Operation context is forwarded only for that call and is never retained or serialized.

Acknowledgement is an **operator attestation**, not verified possession or successful restoration.
`ACTIVATE_CANDIDATE` selects only the model's future-encryption metadata; `runtimeEnabled` stays false
and no schedule, provider, archive or runtime is changed. Rotation does not re-encrypt old archives.

## Restoration and fixed refusals

Restoration validates exact schema, bounds, contiguous generations, unique identities, role uniqueness,
current acknowledgement requirements and repeated export bindings. Unsupported model schema versions
return `C07_VERSION_UNSUPPORTED`. An invalid anchor returns `C07_INVALID_INPUT`; an expected model-ID
mismatch returns `C07_BINDING_MISMATCH`, and a revision mismatch returns `C07_REVISION_MISMATCH`.
Other malformed or inconsistent snapshot data returns `C07_INVALID_INPUT`.

Pending exports and rotations remain pending after a valid round-trip; restoration never completes
them implicitly. High externally anchored revisions are allowed without reconstructing event counts;
attempting a successful transition beyond the safe-integer limit fails. Consistency validation is not
complete event-history authentication or proof against a self-consistent snapshot rewrite.

Fixed result codes are `C07_INVALID_INPUT`, `C07_VERSION_UNSUPPORTED`, `C07_REVISION_MISMATCH`,
`C07_AUTHORITY_REQUIRED`, `C07_INVALID_TRANSITION`, `C07_BINDING_MISMATCH`, `C07_ACK_REQUIRED`,
`C07_ACK_REPLAY`, `C07_POLICY_UNIMPLEMENTED` and `C07_LIMIT_EXCEEDED`.

## Verification and completion boundary

Use the public factory API with generated metadata/material. Cover correct/cross-key/cross-purpose/
stale/superseded acknowledgements, relative replay semantics, rotation before ACK, interrupted/cancelled
rotation, active-key loss without fallback, version/revision conflicts, identity/counter bounds,
immutable/detached outputs, hostile property inspection and secret-free results. A model-created public
snapshot may be written to an ephemeral test directory; actual key material stays in test memory.
Test that model operations require no filesystem, randomness, clock or network effects.

Collect strict 100% statement/branch/function/line coverage over the new model and any cohesive internal
validation module. Run focused tests, scoped lint/size/complexity/dead-code checks and independent
security/correctness review. Verify all 147 R9 source hashes, four tools and accepted receipt remain
unchanged. No long C06 native rerun is owed while those bytes remain unchanged.

The compatibility audit found no R9-path overlap in the 37 changed upstream paths between the frozen
checkout and observed main. It does not integrate this candidate or authorize publication. A later
runtime milestone must separately establish live authority, protected storage exclusion, recovery-file
creation/publication, authentic fresh state/CAS, custody/rotation policy and explicit activation.
C07-a local acceptance closes this model slice only. CI/full-suite/release gates, commit/publication/
deployment, operational key storage/activation and C08 recovery remain held.
