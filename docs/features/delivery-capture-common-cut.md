# Common-cut deployment capture qualification

This work is **design and disposable-fixture evidence only**. It does not authorize host snapshots,
live capture, checkpointing, writer/service pausing, migration, backup-policy changes or deployment.
Preserve [backup/restore semantics](../backup-restore-semantics.md) and the
[deployment semantic proof](deployment-semantic-proof.md).

## Current guarantee and limitation

The observational helper pins both SQLite groups' main/WAL descriptors and checks their unchanged
interval, sidecars and parents. It copies committed WAL content into private files and reconstructs
private SHM. Unsafe inputs, journals, drift, corruption and uncertain cleanup remain refusals.

That interval does not establish one deployment-wide cut across the marker, registry, baselines,
pending-state files and explicit probe configuration. Semantic hashes of independently observed
values do not make their reads simultaneous. Two individually consistent online backups are not
a cross-root transaction. A quiet retry is not an availability architecture.

## Candidate architectures

- A qualified atomic filesystem/COW boundary must cover every consumed root in one real cut. A
  mutable-directory hash, read-only bind, independent directory snapshots or matching timestamps
  do not establish it. No host COW capability is verified by this project.
- A reviewed writer-coordinated/versioned boundary must enumerate every participating writer and
  bind all consumed roots to one causal cut. Existing authority-specific or restore locks are not
  universal barriers. Unknown/external writers refuse; environmental controls are never paused.

Selection, capability qualification and operational activation remain separate decisions.

## Disposable qualification

Use real pinned SQLite and disposable files, with independent expected identities established before
capture. A coordinated offline fixture generation has explicitly known, settled participating writers;
its shared epoch binds both databases, marker, registry/baseline, pending state and consumed configuration.
This is evidence for a controlled contract, not proof of production acquisition.

Use named causal boundaries, not sleeps or retry loops. Controls cover committed WAL rows,
uncommitted tails, checkpoints, main/WAL replacement or transient sidecars, corruption, mixed JSON/DB
generations, same-size/restored-metadata rewrites, source/destination identity and cleanup uncertainty.

Successful fixture evidence belongs to one demonstrated cut. Otherwise return a bounded refusal;
never label a hybrid generation compatible. Preserve source bytes/metadata, read/allocation limits,
atomic private publication and owner-bound cleanup. Retain the current observational JSON-cut gap
as a limitation rather than claiming a production repair through a fixture adapter.

## Evidence boundaries

Distinguish current-checkout synthetic probe execution, instrumented/native execution, supported
historical source/rollback probe compatibility and actual container/ARM/deployment qualification.
Use reviewed immutable Git inputs for historical controls, not an unpublished moving checkout.
Built-in-only helper imports and bounded source reads remain required.

Neither passing fixtures nor independent review lifts operational holds or guarantees progress
during unrestricted live writes. A production availability claim needs actual common-cut provenance
and separately authorized operational evidence.
