---
applyTo: "lib/backup-*.js,lib/services/backup-*.js,routes/backup-*.js,tools/blue-whale/**/*.js,scripts/blue-whale-*.js"
---

# Backup and restore integrity instructions

Read `docs/backup-restore-semantics.md` before editing backup, restore, retention, or Blue Whale verification code. Apply each invariant below wherever the diff implements or modifies that verification, retention, or backup-copy path; do not flag unrelated narrow helpers for capabilities outside their scope.

- **Restore-equivalence on every verifier:** Every retention, archive, and proof verifier must enforce the exact same schema, foreign-key, producer-reference (including empty producer maps), config-revision, duplicate-primary-key, canonical `payload_hash` recomputation, and bidirectional companion-membership parity invariants enforced by the live restore path.
- **Fail-closed lineage & fencing:** Fail closed on any scope-vs-generation mismatch — never silently `continue` past an unmatched generation. Validate live producer/series memberships rather than inferring lineage from `(terrarium_id, label)` alone. Require sequence-1 capture continuity (or an explicit durable prune watermark), retract all candidates for any `fail_closed` series, and fence active restores, `deliveryAnchors`, and `scheduleAppAnchors`.
- **Bounded async validation (no event-loop stalls):** Never run unbounded synchronous SQLite integrity checks, metadata scans, NDJSON chunk decoding, or Merkle/table-root hashing on the HTTP event loop. Budget work and cooperatively yield across every CPU- or I/O-heavy loop.
- **Real WAL sidecar test fidelity:** When testing SQLite `-wal`/`-shm` backup or copy paths, keep a writer handle open with auto-checkpointing disabled and committed uncheckpointed transactions so tests exercise live uncheckpointed WAL bytes rather than an empty sidecar.
