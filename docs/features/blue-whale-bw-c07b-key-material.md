# Blue Whale C07-b — protected fixture material and recovery artifacts

## Scope and fixed policy

The Owner authorized the next local milestone and the inherited-export follow-up. C07-b is a
**dormant fixture-only material adapter and local candidate recovery-file codec**. Its observable
outcome is: generate a disposable key, durably create its protected fixture file, publish a recovery
artifact without replacement, recover the same C06-compatible passphrase, and exercise a tiny generated
archive plus existing archive-exclusion hooks. The [project tracker](../projects/project-blue-whale.md)
owns authorization, source lineage, qualification and receipts.

No live keystore, operational credentials, runtime/router/job/provider wiring, schedule activation,
actual archive-key rotation, package installation, CI/full-suite/release gates, commit/publication/
deployment or C08 source-journal recovery is authorized. All material is disposable generated test
material in private ephemeral fixture directories. Intended fixture key/recovery files **do contain
plaintext secret material**; do not claim that no material-bearing file is written.

Existing policy is unchanged: generated scheduled keys use protected mode-0600 host storage excluded
from every archive; manual passphrases remain transient; recovery export and acknowledgement precede
scheduled encryption; rotation affects future backups only and old recovery keys remain necessary.
Restic credentials remain separate. This slice implements neither the operational adapters nor the
authentic lifecycle persistence/CAS/coordinator needed for activation.

## Modules and API

Add only new modules:

- `lib/backup-key-material.js`: adapter, authority/busy/fencing and scoped material leases.
- `lib/backup-recovery-artifact.js`: bounded deterministic candidate records, validation and bindings.
- `lib/backup-key-file-publication.js`: private-root, bounded-file read/create-only publication.

No existing C07-a model, codec, archive, auth-protection or runtime source is rewritten. The separately
authorized follow-up removed only two unused exports; its versioned evidence remains separate from
this implementation. Tests are Knip entrypoints, so no CLI or artificial application wiring is needed.

`backup-key-material.js` exports `createFixtureKeyAdapter` and `getKeyAdapterFailure`:

```js
createFixtureKeyAdapter({
  modelId, notesDir, protectedRoot, recoveryRoot, dataRoots,
  assertAuthority, fsImpl
});
```

Import and factory construction perform no filesystem, network, randomness or clock operations.
There is no environment/default live path, directory creation, discovery or fallback key selection.
Validate configuration structurally and copy its public scalars/arrays before returning frozen methods.
`fsImpl` is an optional trusted composition/test dependency; default Node filesystem use occurs only
inside explicitly invoked methods. Invalid configuration throws a fixed `C07B_INVALID_INPUT` error.

| Method | Input | Successful result |
| --- | --- | --- |
| `createGeneratedKey(input, ctx)` | `{ keyId }` | Promise of frozen public identity. |
| `withKeyMaterial(identity, ctx, use)` | Exact public identity and trusted consumer | `Promise<void>`; await consumer, ignore its return and wipe owned buffers in `finally`. |
| `describeRecovery(request, ctx)` | Flattened eight-field request below | Promise of frozen nine-field binding; no publication or material/artifact cache. |
| `publishRecovery(binding, ctx)` | Exact nine-field expected binding | Promise of frozen `{ binding, published: true, durable: true }`, only after all durability and closure checks. |
| `withRecoveryMaterial(input, ctx, use)` | `{ exportId, expectedBinding }` | `Promise<void>`; verify file and binding before handout. Never import into protected storage. |

Public identity has exactly `{ modelId, purpose: 'portable-backup', keyId, fingerprint }`.
The flattened recovery description request has exactly:

```text
modelId, purpose, keyId, fingerprint, keyGeneration,
exportId, exportGeneration, descriptorVersion: 1
```

The nine-field binding appends `descriptorSha256`. These are the C07-a fields, unchanged. Require the
outer recovery `exportId` to equal the binding export ID before filesystem access. IDs are canonical
lowercase UUIDs, fingerprints/digests lowercase 64-hex strings, and generations positive safe integers.
Reject proxies, accessors, symbols, unexpected properties and malformed public objects before value
traversal or I/O. Input/consumer/context objects and raw exceptions are never retained in metadata.

## Authority, operation scope and leases

Require a trusted synchronous assertion returning **exactly `true`**:
`assertAuthority(ctx, action, binding)`. Throws and all other returns are fixed authority refusals;
never await or invoke a returned thenable. This is not live Owner authorization or proof of a fresh
model state; caller booleans grant nothing. Action labels are exactly:

- `C07B_CREATE_KEY`: model/purpose/key ID, before generating fingerprint or material.
- `C07B_BORROW_KEY`: full public identity.
- `C07B_DESCRIBE_RECOVERY`: flattened eight-field request.
- `C07B_PUBLISH_RECOVERY`: full nine-field binding.
- `C07B_BORROW_RECOVERY`: full nine-field expected binding.

Pass detached frozen public bindings; borrow context only for that call. Validate structure first,
then busy/fenced state, then authority, then domain/placement/filesystem checks and material work.
Wrong well-formed model/key/binding identities fail before material handout. No unsupported rotate,
retire, destroy, import, reset, scan or schedule method exists.

Permit one operation or awaited lease per adapter. Refuse concurrent use with `C07B_BUSY`; do not queue.
All owned file/directory FDs close before successful method return or material handout. A lease gives
the trusted consumer an owned UTF-8 Buffer, awaits its completion, discards the return value and wipes
owned buffers on success or exception. Consumer failures always become `C07B_CONSUMER_FAILED`, not a
caller-supplied code. Consumers must await all material use; retained copies are outside this guarantee.

Wiping is best effort. Node, JSON and UTF-8 conversion create immutable strings/copies that cannot be
reliably erased; neither this API nor non-enumerable sensitive fields establishes comprehensive memory
zeroization. Internal decoded sensitive handles must have explicit ownership/release, and their
material must not be enumerable or attached to errors/outcomes. Adapter outputs remain metadata-only.

## Generated material and local candidate formats

Generate **32 bytes using Node's cryptographic RNG**, then encode canonical unpadded base64url.
The resulting **43 UTF-8 characters are the C06 passphrase**, not the decoded raw 32 bytes.
Fingerprint is SHA-256 of those exact 43 UTF-8 passphrase bytes. This adapter does not accept or store
manual passphrases. It does not duplicate or expose C06's private passphrase validator.

Both records use deterministic `JSON.stringify` encoding in the exact field order below, followed by
exactly one LF. Maximum encoded/read size is **8 KiB**, enforced before parsing/traversal. Decode UTF-8
fatally, validate exact fields/types/encoding/material/fingerprint and require byte equality with a
canonical re-encoding. Reject unknown fields, duplicate-key JSON, alternate whitespace/order, BOM,
trailing data, noncanonical base64url and values that do not decode to exactly 32 bytes and re-encode
to the same 43-character spelling. Ordinary bounded owned Buffers only; do not invoke getters or
methods on hostile/proxied byte containers during validation/conversion.

Protected candidate record field order:

```text
format: "gaia-backup-protected-key-candidate"
version: 1
modelId
purpose: "portable-backup"
keyId
fingerprint
encoding: "base64url-256"
material
```

Recovery **local candidate v1** field order:

```text
format: "gaia-backup-recovery-key-candidate"
version: 1
modelId
purpose: "portable-backup"
keyId
fingerprint
keyGeneration
exportId
exportGeneration
encoding: "base64url-256"
material
```

There is no lifecycle state, authorization context, credential path, timestamp or descriptor digest
inside either record. Set binding `descriptorVersion: 1`; `descriptorSha256` hashes the entire canonical
recovery bytes, including the single LF, outside the record to avoid self-reference. These are local
candidate formats, **not production format adoption** or C20/app-data-format selection.

`describeRecovery` computes metadata so the caller can model `BEGIN_EXPORT` before publication.
`publishRecovery` reconstructs and verifies that deterministic artifact; only a successful durable
result may support a later model `EXPORT_PUBLISHED`. Neither method records ACK, selects an active
key or activates anything. Acknowledgement remains an operator attestation, not custody/recovery proof.

## Placement, reads and exclusion

Require explicit precreated canonical roots. `protectedRoot` is **exactly**
`notesDir/auth/backup-keys`, within the existing `authProtectedPathInfo(notesDir).authDir`. Do not broaden
auth protection. `recoveryRoot` must be outside and disjoint from notes/data roots in both directions,
including detected filesystem aliases. `dataRoots` is an explicit nonempty bounded list, including
`notesDir`; a future trusted controller must supply the complete source inventory. This adapter does
not establish completeness of all future archive sources.

Both material roots are UID-owned private **0700** directories, without symlink traversal. Retain
verified root identity snapshots after first verified I/O, not permanently open FDs. Each operation
opens/rechecks its directory anchors and root pin; replacement cannot silently establish a new root.
Reject missing/unsafe roots. Never chmod/adopt existing foreign paths, create directories or scan keys.

Every directory ancestor must be root/current-UID-owned and not group/world writable unless sticky;
both material roots themselves remain exactly current-UID-owned 0700. This permits trusted-owner
sticky shared ancestors while rejecting foreign or nonsticky writable ancestry. Revalidate held-FD
identity/type/owner/mode, configured canonical-path identity/no-symlink status and FD-realpath equality
after collecting anchors, before linking, after publication/read and before successful delivery.
Compare known recovery ancestry against both supplied source ancestry and protected ancestry; reject
detected identity aliases at different canonical paths. This is not exhaustive discovery of arbitrary
source-descendant mounts. Use nonblocking requested-leaf read/verification opens, then enforce regular
file type so a pre-existing FIFO cannot block before admission checks.

Use only fixed UUID-derived leaves: protected `<keyId>.key`, recovery `<exportId>.recovery.key`.
The `.key` suffix provides additional existing misplaced-secret filtering; primary protection remains
the existing protected auth subtree and recovery placement outside all supplied source roots.
Readers require bounded regular UID-owned **0600**, single-link files, no symlinks, stable identity/
content and matching expected identity/binding. Missing requested material is a fixed unavailable
refusal; no fallback key or automatic recovery import is permitted.

## Create-only publication and failure truth

Existing atomic helpers finish with replacement rename and are not suitable for create-only keys.
Add only a small bounded-buffer publisher: verify/open directory anchor; exclusive owned 0600 sibling
temporary; complete write/readback; file-data fsync; confirmed close; atomic no-replace publication;
owned-temp unlink; final single-link/identity/content checks; directory fsync and confirmed close.

On the qualified Linux fixture filesystem, `linkSync(temp, final)` followed by unlinking the owned
temp provides no-replace publication. **Never substitute ordinary rename.** Existing destinations
produce conflict, without overwrite, deletion, idempotent adoption or generating a replacement under
that already existing key ID. The vacancy check is an optimization, not the concurrency guarantee.
Cross-adapter/process races must still produce one winner and one conflict without clobbering material.

Required placement assertions bracket publication: after confirmed file close and immediately before
linking, then after directory fsync but before durability certification. Failed postpublication
placement preserves known `published:true` (or unresolved `null`), cannot certify durability and
fences the adapter. Project assertion failure onto the publisher's owned stage evidence; never adopt
a callback error's default `published:false` outcome. Root post-operation validation follows the same
rule. Keep known placement refusal distinct from uncertain FD closure, attempt every known close and
dispose acquired sensitive results whenever a validation/closure barrier prevents delivery.

The transient two-link interval is internal. An unlink failure cannot certify a successful single-link
result. Never delete a published final key/recovery artifact as rollback. Cleanup removes only proven
owned temporary identities; substituted/foreign paths remain untouched. Failure may leave **private
material-bearing temporaries**; do not write material-bearing journals, diagnostics or cleanup manifests.

Keep evidence in module-private WeakMaps. `getKeyAdapterFailure(error)` returns only a detached frozen
trusted outcome, or `undefined` for forged/arbitrary errors:

```text
published: true | false | null
durable: boolean
quiescent: boolean
cleanupComplete: boolean
```

`false` means this operation demonstrably did not publish its inode; `true` records verified owned
publication; `null` means publication cannot be established or ruled out. Test link-then-throw with
failed outcome inspection. The evidence never authorizes deleting a root, an existing key or a
published final file. It contains no material, paths, filenames, caller objects or raw causes.

Unknown closure, incomplete owned cleanup, unknown publication, **or published-but-uncertified
durability** fences that adapter instance and retains allocations. Directory-fsync failure after
linking is not success even with no temp remaining. Subsequent fenced refusals preserve the latched
unresolved outcome rather than replacing it with a clean/no-allocation outcome. No new factory,
getter or public metadata certifies repair. Durable/global recovery holds and reconciliation are
future coordinator responsibilities, not implemented here.

## Fixed failures and security limits

Use fixed `C07B_*` errors with no raw messages, causes, material or credential paths. Codes are:
`C07B_INVALID_INPUT`, `C07B_AUTHORITY_REQUIRED`, `C07B_UNSAFE_PATH`, `C07B_CONFLICT`,
`C07B_KEY_UNAVAILABLE`, `C07B_INVALID_ARTIFACT`, `C07B_VERSION_UNSUPPORTED`,
`C07B_BINDING_MISMATCH`, `C07B_DISK_FULL`, `C07B_IO_FAILED`, `C07B_UNSETTLED`, `C07B_BUSY`,
`C07B_CONSUMER_FAILED`.

Malformed records/encoding are invalid artifacts; unsupported numeric artifact versions are version
refusals; otherwise valid wrong expected identity/binding is a binding mismatch. Missing material is
unavailable; missing/unsafe roots are unsafe paths. Consumer/authority failures are projected by their
stage, never by trusting caller error codes or cleanup properties.

Mode-0600 files do not protect against root or malicious same-UID code. Fingerprints/integrity checks
are not authentic lifecycle state, proof of CSPRNG provenance from arbitrary imported files, durable
CAS or rollback resistance. Provider material access does not enforce historical model roles; a future
controller must bind fresh lifecycle state/ACK and active-versus-decrypt-only selection. Recovery export
intentionally transfers plaintext material; custody UX and actual operational adoption remain held.

## Focused acceptance

Cover generated entropy/43-byte fingerprinting; canonical protected/recovery encoding and all binding
tampering; unsupported versions/duplicates/invalid UTF-8/oversize; hostile getters/proxies/byte inputs;
secret-free errors and metadata; busy leases/consumer exceptions/buffer wiping; no constructor effects.
Exercise insecure modes, symlinks, hardlinks, root substitution/aliases, collisions, actual create races,
short writes, ENOSPC, pre/post-publication fsync faults, link-then-throw inspection failure and real-close-
then-throw uncertainty. Prove latched outcomes remain truthful and foreign/published files are not removed.

Generated-fixture integration must inspect actual supported plain/legacy and selective exports and
show the protected subtree/material is absent. A tiny C06 archive must encrypt/decrypt with the exact
recovered passphrase; C07-a receives only public binding metadata and stays runtime-disabled. No actual
care data, database/authority activation, real credentials or long native/resource profile is needed.
Collect strict 100% coverage on the three new modules; run focused tests, scoped static/dead-code checks,
independent security review and source-bound local evidence. Preserve old accepted receipts and record
the two authorized dead-export changes as lineage, never a new R9 native qualification or release pass.
