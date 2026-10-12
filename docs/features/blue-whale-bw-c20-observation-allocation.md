# BW-C20:F native observation-file birth

## In-progress scope

This Foundation slice removes the initial-observation-only allocation limit using the existing
third harness and native observation store/lock. It is not a new project, package, harness, source
schema migration or storage-engine choice. Acceptance is pending; the canonical
[tracker](../projects/project-blue-whale.md) owns delivery evidence and remaining F work.

The intended outcome is trusted Oct 1 seed/C1, all processes exiting, fresh C1 bootstrap with a
genuine Oct 2 native file birth/append/C2, and fresh C2/idle admission. Both repository candidates
must reconstruct C1 without the new file and C2 exactly with it, preserving original archive IDs.

## Native allocation and operation ordering

A signed tools v3 policy enables birth only on genuinely enrolled contexts/cohorts. Calendar-valid
UTC record timestamps and the exact registered terrarium select the daily filename; wall-clock
today never silently replaces a late or backfill day. The observation directory must already
exist privately. This unit creates files, not roots, terrariums or directories.

Capture the immutable request before asynchronous waits. Within cohort serialization and the real
native observation lock, verify current source/session/epoch/policy and original root/journal
allocations, then classify the target:

- Known initial or completed-born allocation: validate its original pair and append normally.
- Unknown present file, including empty: refuse; never adopt it.
- Previously allocated file now missing: refuse; never rebirth it.
- Unknown positively confirmed ENOENT: eligible for a protected birth.

Durable protected PENDING must precede exclusive private creation. Create and pin the empty
original with `O_CREAT|O_EXCL|O_NOFOLLOW`, flush file/source directory, retain its original hardlink
outside source/cache rollback, verify exact private owner/type/dev/ino/nlink-2 pairing, and flush
the anchor directory. Only the exact private active operation may use a pending pair.

The existing observation PREPARE/native append/readback/projection path then establishes the
first witness. Record completed birth before public COMMITTED but retain PENDING until exact
publication/tip/checkpoint and source-intent completion are verified. A birth advances the existing
file publication cursor once, not once for allocation and once for append.

## Lineage, presence and cold admission

Immutable enrollment allocation records remain unchanged. A cumulative protected completed-birth
inventory and signed handoff commitment supplement initial allocations. Cold bootstrap checks the
trusted inventory against the signed head and actual original pairs before minting file contexts.
Source markers, receipt JSON and checkpoints cannot create missing birth authority.

Subsequent appends preserve each born file's original inode and raw-prefix/carry/EOF lineage. New
paths require matching protected birth and first publication from raw offset zero. Previously
sealed born files receive the same predecessor-prefix checks as initial files. Zero offset alone
does not imply creation: an enrolled present-empty predecessor remains ordinary append. Candidate-
only first appends may have zero projected bytes without becoming measured-zero source work.

Acquire the trusted initial-plus-birth file inventory's native observation locks in lexical order
before SQLite source transactions, keeping the continuity lock ordering coherent. Do not wait
asynchronously for a native lock while holding SQL. Inventory capture may exclude only exact active
native lock entries proven by private cadence, not blanket-ignore unknown lock debris.

## Refusal and retained uncertainty

Invalid days/terrariums, forged/copied/mixed operations, foreign journal/root aliases, busy locks,
unknown present files, replaced roots or original allocations, stale fence/epoch/policy and
conflicting replay refuse before birth/PREPARE. Same completed operation ID/input reuses its prior
result without another append, anchor or cursor advance; conflicting input/path/writer kind refuses.

Interruption after pending, creation, linking, append, publication or checkpoint preserves actual
residue and blocks capture/handoff/cold bootstrap. Zero-byte allocation is still durable source
state; rejected-append cleanup cannot silently erase it or declare safety. No automatic repair,
truncation, blind append retry or receipt-shaped positive recovery is supplied by this unit.

Completion evidence is mandatory: the durable first publication, tip, checkpoint, original source
allocation/extent and raw-prefix verification must agree before clearing protected PENDING. A
failed verifier or surviving matching intent retains uncertainty. Cadence assertions use privately
retained immutable acquisition records, never public roots/files or injected filesystem/lock paths.
The first publication of a new born path must match its protected digest, sequence, operation ID,
raw extent and birth commitment; missing or merely shape-valid publication evidence is insufficient.

Fault evidence distinguishes allocation/PENDING, create, link, append, completed-before-publication,
publication-before-checkpoint, checkpoint-before-intent-removal and pending-clear boundaries. An
error after pending clearance means completed data with an uncertain caller result, not retained
pending state. Restarting after a completed birth but before its next sealed cut conservatively
blocks cold bootstrap because the protected inventory is ahead of the signed head; positive
catch-up/recovery remains a separate required Foundation/production acceptance boundary.

Physical paths/inodes, pending state, candidate tails and credential data remain nonportable.
Observation byte prefixes, blank/malformed lines, CRLF, invalid UTF-8 and eligible EOF semantics
retain the existing qualified projection rules.

## Required acceptance and holds

Focused tests must prove absent birth, present-empty ordinary append, further same-inode append,
replay/conflicts, private capability/unknown-file/root/allocation rejection and all interruption
boundaries. The existing three-process proof establishes new-day C2 and original-C1 preservation
through both pinned engines; no fourth harness is created. Independent reviews precede the exact
full local gate with prepared Node 22.22.1 and safe private disk-backed scratch. GitHub Actions is
not queried, triggered, awaited or required.

Continuity and profile behavior, 47=34+7+6 table dispositions, 41 typed tables, all 98 original
triggers and production V10 openers remain unchanged. Full F/I, reserved/outbox publication,
positive uncertain recovery, complete writer/root admission, production provisioning/migration,
archive activation, engine/format adoption and deployment remain separate unaccepted/held gates.
No power-loss, administrative isolation, trusted-authority rollback or O(1) claim follows.
