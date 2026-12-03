# Reports execution and liveness

This is the structural execution contract for the on-demand [Reports workspace](reports-workspace.md)
and [latest snapshot](reports-latest-snapshot.md). [Weekly reports](weekly-reports.md) share the supervised
compiler and publish to private, independently retained revisions.

## Observable outcome

The keeper can see real acquisition progress before calculation, including for a large retained
database and a large prior saved report. Early numerical receipts alone are insufficient: the
previously rejected prolonged 2% wait followed by 80% remains a failing regression scenario.

Qualification records time to the first usable receipt, time to the first actual history checkpoint,
gaps between actual checkpoints, HTTP receipt latency and browser-render latency separately.
Healthy dense acquisition must expose multiple changing nonterminal cursors before calculation.
Sparse or empty evidence may legitimately finish without traversing every percentage; no fixture
or timer may invent scan position to make that assertion pass.

## Execution ownership

- The parent HTTP process alone owns authentication, canonical scope, per-scope admission,
  request/terminal identities, restore fences and latest-slot publication.
- A supervised child loads one fixed repository-owned entry. It receives closed, validated read
  capabilities, not request-selected paths, executable source or unrestricted environment values.
- The child performs report computation, complete validation, prior-artifact decoding,
  serialization and compression. It never boots `server.js`, initializes a writer authority,
  starts recovery/schedulers, enables AI or changes primary data.
- Existing configured sensor latest/history GETs remain read-only acquisition through their existing
  budgets. No additional provider, Pi mutation or hardware operation is introduced.
- The existing compiler is shared by the child and explicit injected factory tests. A failed child
  never silently substitutes an in-process production implementation.
- Saved-report review preparation also uses the supervised child to decode/validate the artifact
  and run the existing Keeper evidence projection. Only a separately bounded compact projection
  crosses back through verified private files; public HTTP wire handles are not saved-record DTOs.
  The parent does not decode the full report to repair a consumer mismatch. Every temporary result
  has an owner through actual consumption/closure, including rejected or invalidated preparation.
- Projection admission remains held through parent descriptor consumption and confirmed closure,
  separately from child memory accounting, which ends only at actual child exit. A finished child
  does not admit unbounded parent readers. Failed closure retains the exact FileHandle owner,
  spool lease, job and permit. Shutdown makes one bounded cleanup retry; persistent failure is
  explicit and never masquerades as settled cleanup or successful preparation.
- Progress IPC carries bounded identity/sequence/stage/percentage/cursor metadata. Results cross
  the process boundary as private prepared files and bounded manifests, never a huge cloned object.
- Child launch, actual exit, publication and response streams have explicit lifecycle owners.
  Browser disconnect, a cancellation request or a timer firing does not prove those owners settled.

## Verified history

Report acquisition uses a private consistent SQLite online-backup snapshot, not an unqualified
rowid watermark or a transaction held open on the live WAL for the entire report. The snapshot is
validated once and descriptor metadata is resolved against that same read session across pages.
Online-backup callbacks expose actual copied-page preparation checkpoints (0–1%, no cursor) before
the existing latest/history phases. They never substitute for the real history-cursor qualification.
The existing canonical query/readiness implementation is shared rather than copied into a second
history calculator. Unknown scopes, unresolved producers, exclusions, typed heater/gap events and
per-metric lineage retain their current meanings.

No first cursor is manufactured from the requested start date. Only a completed actual page/chunk
can supply a scan cursor. Source readiness, path identity and publication restore fences still fail
closed. Snapshot allocation and disposal affect only owned private scratch, not authoritative rows.

External history readers retain their existing range, timestamp-group and result limits. Trusted
report collection may use the existing decoded-resource byte ceiling instead of the external
400,000-event ceiling, but it must reject actual resource overflow without sampling or truncating
evidence. No HTTP option may switch a caller into that trusted policy.
Pagination uses bounded per-label index scans and merges their chronological candidates, retaining
the same timestamp/rowid cursor. The existing label-first index otherwise forces an enclosure-wide
sort on each page. Internally widened carry-day/end-sample windows are split into adjacent legal
requests; public 366-day query bounds do not change and support samples are not omitted.

## Publication and transport

The existing public response and private compressed-artifact formats remain unchanged. The child
prepares the complete validated envelope and exact Markdown; the parent verifies bounded manifest,
scope/request identity, encoded/decoded size and streamed hashes before publication.

Publication retains descriptor-anchored traversal, 0700 directories, 0600 files, exclusive temporary
creation, file sync, atomic replacement, directory sync and owned-inode cleanup. Asynchronous I/O
must own descriptors until actual settlement; passing an async callback to a synchronous anchor is
not a valid ownership implementation. Recheck anchors and restore/scope fences after waits and
before replacement. Bulk copy, hashing and file sync are asynchronous. The final synchronous
restore/scope/anchor/destination checks and the single atomic rename share one JavaScript turn;
directory sync then completes asynchronously. This preserves the existing in-process restore fence
without holding bulk I/O on the HTTP thread. A post-replacement durability failure remains
`REPORT_SAVE_UNCERTAIN`.

Prepared wire handles must belong to a module-private brand set; a global symbol or duck-typed
delegate is not streaming authority. Open the wire against the verified private spool-directory
anchor and hold the verified descriptor through response settlement. Buffer ownership lasts until
each actual write settles; drain, error and close events must settle backpressure waits. Client
disconnect and every failure path close the held descriptors before releasing their cleanup leases.

The HTTP thread does not parse, recursively validate or serialize the full report again. It streams
the prepared complete JSON. Cold latest reads and progress-cache misses must not synchronously
decompress the full previous snapshot on that thread. Cached receipts describe validated publication
identity, not a claim that a mutable slot remains current; matching validated latest retrieval still
owns browser save confirmation.

## Browser flights

Progress observation and latest/manual reconciliation are independently single-flight. A manual
check can join the current progress read without duplicating it, but progress ownership is released
when that read settles, before waiting for the latest body. Later progress reads continue while a
latest read is held. Passive foreground/entry checks do not upgrade active generation observation
into an unnecessary large latest download. Matching-save, superseded-slot, unknown acknowledgment,
scope/workspace identity and late-callback rules remain unchanged.

Keep the existing 2-second background progress budget, 10-second explicit manual-check budget and
20-minute browser generation deadline. Only explicit checks disable the check action. No automatic
POST retry, timer-driven percentage, active ETA or fabricated cursor is permitted. The prior saved
snapshot and its exact download remain available during generation and definite failure.

## Measured resource admission

The initial 768 MiB worker heap was an implementation choice, not a report-format limit. A genuine
843,264-event annual fixture exhausted it during calculation. A separate synthetic calibration
completed with peak observed heap use of 1,342,171,088 bytes and peak RSS of 1,865,822,208 bytes.
The worker therefore reserves 1664 MiB heap (25% over the measured peak, rounded up to 64 MiB)
and 640 MiB external/native headroom. Aggregate reservations remain held until actual child exit;
insufficient available memory returns a definite busy rejection rather than spawning unbounded work.

Complete latest-save JSON is serialized once; the same bytes feed the wire response and the
unchanged lossless artifact codec. No report records or validation checks are removed to fit memory.
Existing 32 MiB encoded and 512 MiB decoded limits remain. Snapshot staging uses disk-backed private
scratch, checks actual free disk during backup, and reserves maximum output space. The qualified
Docker installation uses an overlay filesystem without a `/tmp` tmpfs mount. The liveness runner
selects owned checkout-local disk scratch rather than inheriting the test host's tmpfs.

Allowlisted per-stage worker memory counters support synthetic qualification without heap dumps or
care values. They are internal execution diagnostics, not keeper-facing progress or a certification
that arbitrary hosts can hold the largest report. A worker crash cannot publish or alter primary
evidence; the parent retains the previous snapshot and classifies the failure.

Failure origin and parent logging follow the [bounded diagnostics contract](report-failure-diagnostics.md).

## Verification and delivery

Public-factory tests retain full strict backend coverage with injected execution/I/O collaborators.
Independent real-child and real-HTTP checks additionally establish the shipped entry, native SQLite,
large-prior-slot decoding, bounded IPC, continuing cursor progress and parent-loop responsiveness.
Held latest bodies, worker stalls, source/reference faults, pre/post-replacement failure, restore
changes, child termination and exact complete downloads are explicit acceptance scenarios.

The exact integrated `npm run ci:all` gate, independent implementation/security review and all
blocking visual suites remain required. Image rollout preserves MTU <=1280, requires fresh
target-bound compatibility/rollback evidence and does not establish Owner acceptance. The broader
tracking issue remains open for its applicable Reports and Keeper AI acceptance.
