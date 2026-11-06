# Blue Whale C06-b — operation-local encrypted restore

## Status and scope

Local construction is implemented and reviewed; all local R9 gates pass under the explicitly approved exact-5,000 timing envelope.
The outcome is encrypted selective-V2 preview, explicit confirmation, apply and interrupted resume
through the existing Owner-only restore jobs. Plain V1/V2 and legacy buffered endpoints retain their
current behavior. Protected/continuity encrypted scopes, new UI, persisted keys and activation of
sensor authority are excluded. This is not a new restore engine or a plaintext-ZIP repacking bridge.
The [canonical tracker](../projects/project-blue-whale.md) owns authorization and final evidence.

The current R9 candidate passes 1,698 selected tests across 84 suites, strict 100% coverage on
30 backend modules, and all eight resource checks on the same frozen sources. Exact-5,000 completes
full fidelity and keyless replay at 240.5-MiB peak Node-worker RSS, below the unchanged 256-MiB cap.
Local acceptance is bound to the Owner-approved 900-second confirmed-apply and 1,200-second case
allowances for exact-5,000, in addition to its 180-second fixture setup allowance. Other real
operations/cases retain 120/600 seconds. Memory, FD, quota, sync and recovery limits are unchanged;
earlier refusals remain failed history. The final source/tool/policy receipt and independent evidence
audit are recorded in the canonical tracker. CI, delivery and operational holds remain unchanged.

## Frozen implementation interfaces

One integration owner changes existing call sites. Reader and prepared-storage implementations own
only their new modules and tests; they must not change existing restore or C06-a sources.

### Authenticated dataset

`lib/restore-encrypted-dataset.js` exports:

```js
openEncryptedRestoreDataset({
  archivePath, expectedSha256, expectedSize, passphrase, scratchParent, signal,
  manifestOptions = {}, limits, fsImpl, loadZip
}); // Promise<VerifiedSource>
isEncryptedRestoreDataset(value); // module-created handle recognition
```

The resolved handle has `kind: 'encrypted-restore-dataset'`, `archiveSha256`, `manifestSha256`
(authenticated manifest bytes), `inventorySha256` (sorted name/size/hash inventory), `manifest`,
immutable `entries` including the manifest, and `totalBytes`. Each entry is
`{ name, uncompressedSize, sha256, isDirectory: false, isSymlink: false, isEncrypted: true }`.
Methods are `readEntryBuffer(name, { signal } = {})`,
`openEntryReadStream(name, { signal } = {})` and asynchronous `close()`.

Verify the ciphertext through the same safe open descriptor used for decryption, including its
recorded size/hash and stability through completion. Resolve only after all payloads authenticate,
actual byte counts/hashes and complete normalized inventory validate, and SDK/input/output writers
settle. Reject aliases, duplicates, unsafe paths, symlinks, ZipCrypto, mixed encryption, non-AES-256,
unsupported scopes and missing/unmanifested payloads. Validate authority inventory without activation.
Do not import `restore-preview` here or retain a whole ciphertext buffer.

Use the existing pinned native loader from `backup-encrypted-zip.js` without modifying C06-a.
Create private random children of `scratchParent`, storing payloads in exclusive numbered 0600 files,
never archive-derived filesystem paths. Entry reads reopen verified private files and enforce their
captured identity, size and hash. Close stops/waits for active readers before deletion; closed handles
cannot be reused. Optional limits may lower but never raise production ceilings.

Every payload, including manifest, authority and unselected entries, authenticates before the private
flush pass. After SDK/source descriptors settle, the pass reopens one owned file at a time, verifies
captured identity and content, flushes file data and confirms closure before returning any verified
handle. This defers rather than removes the writeback-error barrier: late ENOSPC/EIO still refuses
before live mutation. Cancellation yields between files, and cleanup waits for the owned pass.

### Prepared storage

`lib/restore-prepared-dataset.js` exports asynchronous
`createPreparedRestoreDataset({ scratchParent, signal, limits, fsImpl })`.
Its store supplies asynchronous `put(name, buffer)` and `replace(name, buffer)`, synchronous
`get(name)` and bounded `readBuffer(name)`, plus asynchronous `close()`.

Entries have `{ name, size, sha256 }` and a non-enumerable read-only `.buffer` getter that delegates
to `readBuffer()` without caching. Entries remain extensible so integration can attach small
`targetPath` and `corrections` metadata. Do not spread an entry: this loses its accessor.
Replace returns a new descriptor; integration updates its reference and preserves small metadata.
Duplicate puts and missing gets/replaces fail. Exclusive private files, ownership checks and atomic
replacement protect old bytes on failure. Aggregate accounting uses current contents, not historical
writes; all replacement checks precede publication. Never truncate data to fit.

Existing apply preflight must use these descriptors rather than collectively retain payload buffers.
Replace direct `.buffer = ...` assignments with awaited store replacement. Retain only small
registry/lifecycle projections, not complete parsed baselines or all baseline buffers.

Bounded bulk transport adds `putStream(name, readable, { expectedSize, expectedSha256 })` and a
non-enumerable `entry.openReadStream({ signal })`. Actual size/hash and source/output completion
are checked before descriptor publication; concurrent mutations are refused while ingestion is active.
Closing or aborting the store cancels held input/read streams and waits for their settlement.
Registry, baseline, resident-care and actual legacy JSON/JSONL transformations retain their existing
Buffer validation. Only module-verified, verbatim-eligible content uses the bulk stream path.

The existing apply engine also uses the atomic-writer family's streamed sibling for eligible opaque
outputs, without materializing a complete prepared-entry Buffer. The engine retains one audit and
checkpoint path. An atomic rename followed by a durability failure is recorded as a published file,
not falsely reported as zero mutation. Observation-log locking/CAS and transformation-sensitive
outputs retain their original publication paths. Opaque checkpoint comparisons use bounded verified
digests instead of paired full-entry Buffers; original authorization and conflict rules do not change.

### Cleanup and fixed errors

Both stores return `{ quiescent, cleanupComplete, retainedPaths }` from idempotent `close()`.
Unknown settlement prevents deletion beneath active work. Opening failures clean only owned
allocations before rejection or attach a trusted, module-generated `error.cleanup` outcome.
Paths are internal ownership information, never directly serialized to HTTP.

Use fixed messages and codes, without raw `cause`, `.errors`, SDK options or abort reasons:
`RESTORE_PASSPHRASE_REQUIRED`, `RESTORE_PASSPHRASE_INVALID`,
`RESTORE_AUTHENTICATION_FAILED`, `RESTORE_ENCRYPTION_UNSUPPORTED`, `RESTORE_ARCHIVE_INVALID`,
`RESTORE_LIMIT_EXCEEDED`, `RESTORE_CANCELLED`, `RESTORE_DISK_FULL`,
`RESTORE_DATASET_IO_FAILED`, `RESTORE_DATASET_UNSETTLED`, `RESTORE_DATASET_CLEANUP_FAILED`.
Never accept arbitrary SDK cleanup metadata as ownership authority.

## Job integration and secret lifetime

Existing `buffer`/`source` arguments may carry the verified handle. A restore-only dispatch helper
uses handle methods for module-created sources, otherwise the existing injected plain reader.
Thread the same handle through classification, registry, checksum/baseline/care validation, resume
comparisons, preparation, audit and authority readers. Keep upload path and ciphertext confirmation
hash separately. Use request-local context copies; never mutate router-wide dependencies.

The request-only field is `req.body.passphrase` on preview/apply. Preserve exact passphrase bytes
and C06-a bounds: UTF-8 length 16–1024 bytes, no NUL/CR/LF. No secret, source handle, prepared entry
or SDK object goes on durable job state, journals, status or logs, even temporarily.

Detect encrypted metadata with bounded listing. Encrypted or mixed input must never fall back to
plain after failure. Validate confirmation/hash/mode and honor terminal applied replay before
requiring a key. Each nonterminal encrypted preview/apply/resume authenticates the complete input
afresh, including unselected payloads, before live mutation or a preview-cache shortcut.

Persist only compact ciphertext/manifest/inventory binding hashes plus existing authorization
snapshots. Reverification cannot replace original destination/precondition authorization.
Missing/wrong material is an attempt failure: interrupted state, lock and checkpoints remain intact.
Per-file atomic/checkpointed recovery remains authoritative; abort does not undo restored files.

Existing synchronous publication/checkpoint work can delay JavaScript timers and abort processing.
A delayed timeout callback is not evidence that an operation met its wall-time limit; elapsed-time
checks and independent process supervision remain authoritative. Changing cancellation scheduling or
the journal format is not part of this qualification correction.

One active-operation guard covers preview/decode/apply, excluding TTL deletion or conflicting abort.
Release only after settlement/cleanup is accounted for. Operation directories use a server-generated
namespace; startup cleanup removes only proven orphaned attempts, never uncertain owners, uploads,
protected sidecars or journals. Close prepared storage before the verified source; remove their parent
only when both outcomes permit. Cleanup failure must not overwrite an authoritative applied result.

This private operation guard is distinct from the existing application mutation fence. A read-only
plain or encrypted preview must not make care recording or the Overview unavailable. Actual apply,
interrupted/aborting recovery and the durable restore lock retain the existing target-data fence.
Quiescent cleanup retries retain an ownership-bound, private relative-attempt association; unknown
settlement blocks competing operations and cannot lose its association through TTL deletion.

Before its first streamed output, an operation durably records a compact `externalAtomicHold` bound
to its server-generated relative attempt name. Sibling destination temporaries are outside the
operation root, so a missing root alone cannot clear that hold. Only the atomic primitive's branded
cleanup outcome can establish output settlement; a supplied error's `.cleanup` property grants no
authority. Unknown or incomplete external cleanup retains a conservative recovery hold across restart.
It is not permission to adopt, delete or retry arbitrary sibling temporaries by filename. Such an
exception requires separate ownership-proven recovery, not an automatic clear-lock or TTL workaround.

## Evidence path

Production ceilings stay at 5,000 total entries including manifest, 50 MiB per entry, 512 MiB total
including manifest/authority, and a separate 512-MiB ciphertext cap. New actual-job qualification
must account for ciphertext, quarantine, corrected preparation, destination temporaries and recovery
artifacts on their actual filesystems. It cannot inherit C06-a export-only proof.

Required causal checks include late authentication failure with zero mutation; wrong/missing keys;
truncation/tag damage; complete inventory/limits; source and confirmation swaps; original destination
preconditions; restart before writes, after a checkpoint and after publication; held-consumer cancel;
ENOSPC; cleanup failures and exact partial-write recovery. Damaged fixtures carry their own recorded
ciphertext hash so authentication, not an earlier hash mismatch, causes the intended refusal.

Run focused tests and strict 100% coverage on every changed backend module, independent review and
whole-session targeted C05/C06-a/plain-restore regressions. Use generated fixtures and isolated
destinations. Native/resource evidence is pinned Ubuntu x64/Node22 only. Initial experimental bounds
are 256-MiB Node RSS, 64-MiB measured 50→512 growth, FD ceiling 128/hard 64, 120 seconds per real
operation, 600 seconds per case and 4-GiB scratch preflight. The declared 2026-11-05 setup-only
amendment permits 180 seconds solely for exact-5,000 independent fixture generation. A later explicit
amendment permits 900 seconds solely for that case's confirmed-apply phase and 1,200 seconds for its
whole supervised execution. Other cases retain the frozen C05 supervisor; the exact-case adapter must
be independently qualified without rewriting that frozen source or its evidence. Reports bind the
actual supervisor hash, effective case limit and policy revision. Unknown settlement cannot pass.
CI/full-suite/release gates, commit/publication/deployment, C07 and the separate C08 pause stay held.
