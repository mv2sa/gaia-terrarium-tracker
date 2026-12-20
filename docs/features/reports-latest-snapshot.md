# Latest deterministic report snapshot

The [Reports workspace](reports-workspace.md) retains one latest completed report per canonical
registered enclosure. This is a private derived snapshot, not a history, live measurement, queued
job, scheduled report or AI review. Original generation time, period, timezone, scope name and
temperature display remain authoritative even when current preferences change.

## HTTP and access boundary

- `POST /api/reports?terrarium=<explicit-canonical-id>` uses existing range/section query parameters
  and the shared deterministic generator, then validates and publishes the completed snapshot.
  It accepts generation instructions, never a client-authored report to persist.
- `GET /api/reports/latest?terrarium=<explicit-canonical-id>` reads without generation.
- Legacy `GET /api/reports` and progress remain compatible; legacy generation does not save.
- New operations use Owner/Keeper authorization, exact canonical scope validation and private
  no-store responses. POST retains the existing same-host Origin/Referer mutation guard; this is
  not a claim of token-based CSRF protection. Unknown, contradictory and alias-only scopes fail
  closed rather than accessing a default enclosure's artifact.

New operations return `keeper-report-latest-v1` with `scope: { id, kind }`, `status`, `saved_at` and
`report`. A saved result has `status: saved`, an ISO save time and the complete unchanged
`keeper-report-v1` response. An absent slot has `status: absent`, `saved_at: null`, `report: null`.
New attempts add bounded opaque `report_id` from their accepted `reportId`, atomically with the
snapshot. Legacy snapshots may omit it, but cannot confirm a pending attempt. Never correlate by
save time, selected dates, content similarity or scope alone.
Only positively identified absence is empty: corrupt, unsupported, wrong-scope, unsafe-linked or
unreadable artifacts are unavailable, not silently repaired or treated as missing.

Trusted Demo latest retrieval is synthetic absence; Demo generation returns `status: synthetic`
with no save timestamp. It uses the existing synthetic adapter and does not read/write real
report storage, histories, Pi or providers. A subsequent Demo latest read remains absent.

## Publication and failures

Store the entire report and exact Markdown together in a private per-scope
`.keeper-reports/latest.json` slot under the existing persistent notes mount. Directory/file modes
are 0700/0600. Validate before publication and after retrieval; never reconstruct Markdown, filter
hidden evidence, truncate records or infer historical metadata from the current clock. Reject invalid
UTF-8 rather than silently replacing bytes; reading a damaged artifact never rewrites it.

Descriptor-anchored traversal rejects unsafe directories, symlinks, nonregular files and hardlinks.
The private artifact may use versioned reversible compression, retaining legacy plain-JSON reads
without read-time migration. Decode the complete envelope before validation; reject corrupt
compression and invalid UTF-8, bounding both encoded bytes and decoded resource use.
The encoded cap remains 32 MiB; the decoded cap is 512 MiB, accommodating the planning-time
four-probe dense annual synthetic payload (about 267 MiB) with explicit headroom, not unlimited
expansion. This does not reduce the complete HTTP payload or its browser-memory requirements.
This is a one-way private-format change for derived snapshots, not primary data. Older binaries
cannot read compressed slots: app rollback shows them unavailable until re-upgrade or a new manual
generation that fits the older plain-JSON limit. A successful older generation replaces that slot;
otherwise the compressed bytes remain intact for re-upgrade. There is no downgrade tool. Primary
data and backup/restore semantics are unaffected: the derived subtree remains excluded. Never
rewrite primary data or silently migrate the artifact during rollback/readback.
Write complete bytes to an exclusive unpredictable same-directory temporary file, fsync it,
atomically replace the selected slot and fsync its directory. Clean up only an inode created by
the operation. Explicit shared read/write encoded and decoded limits bound resources without
sampling away evidence. Primary observations, ledgers, baselines, config and sensor history are
never rewritten. The derived subtree is excluded from v1/v2 backups and restore; diagnostics do
not include it. No additional persistent volume, provider key or configuration activation is needed.

Admit one active save-generating request per canonical scope; overlap returns
`REPORT_GENERATION_IN_PROGRESS`. Different scopes remain independent. Keep admission until actual
generation/publication settles, even when the browser disconnects. Reads can return the previous
completed snapshot during generation. Newer means the next admitted successful generation, not
the selected period's end date, file mtime or wall-clock ordering. Revalidate scope and
restore-maintenance state before publication. This is the supported single-Node writer boundary,
not a cross-replica coordination claim.

Fatal compilation (`REPORT_GENERATION_FAILED`), server pre-publication validation
(`REPORT_VALIDATION_FAILED`) and definite pre-publication storage failure preserve the prior slot.
`REPORT_SAVE_TOO_LARGE` identifies an artifact resource limit; never truncate evidence.
`REPORT_SAVE_FAILED` must not claim success. After rename, failure to confirm durability is
`REPORT_SAVE_UNCERTAIN`: publication may have happened. Never falsely claim that the old report
is still selected, and never retry POST automatically. Reconcile with a validated latest read;
an unreadable outcome remains visibly unresolved. Response-transport loss after durable commit
does not undo that commit. Restart preserves the last completed snapshot, not unfinished work.

Unknown POST codes, malformed/unreadable success responses, browser validation, network loss and
client deadline are unconfirmed outcomes, not proof of failed generation or an unchanged server slot.
Use bounded single-flight GET reconciliation, including on foreground return. Exact v2 status
identifies accepted scope/request and distinguishes `generating`, `saved`, `failed`, `uncertain`
and `unknown`; retain bounded terminal metadata, not report history. Unknown or expired receipts
never mean stopped. A matching validated latest `report_id` confirms the completed attempt; old,
absent or legacy snapshots show only what is saved now, not that attempt's success. Keep **Check
saved report** usable even while the original POST/decoder is pending. An exact durable saved
receipt plus a valid different/absent latest read may release the pending state with explicit
superseded-slot wording; never label that slot as the original result. Failed/malformed/timed-out
checks remain unresolved; draft edits cannot release the gate. After a successful check whose
outcome remains unknown, a new manual attempt requires explicit uncertainty acknowledgment,
not silent gate clearing. Active admission still rejects overlaps. Never queue/replay POST.
An explicit refusal because another report already occupies the worker is terminal for the refused
attempt. Say that it did not start, stop polling that attempt, keep the saved snapshot and allow a
new explicit attempt. A lost response alone is never evidence of this refusal.
If another manual request holds the same scope, record the refusal only for a distinct report ID.
Check the active request, terminal receipts and previously saved ID first. An unreadable previous
snapshot leaves the outcome unconfirmed. Preserve the saved report and existing replay receipts.
Already loaded same-scope downloads keep their exact original Markdown and metadata; availability
does not assert they are the current server slot.

## Browser lifecycle and evidence

Restore latest on Reports entry, header-enclosure change or refresh without automatic generation.
Scope/workspace/account/evidence-epoch changes clear foreign evidence immediately. Guard retrieval
against newer generation and A-to-B-to-A races. Draft controls cannot relabel an old snapshot as
matching their choices. Keep a same-scope saved result and exact download available while
regenerating and after a definite failure. Snapshot availability and draft selection remain distinct.

Required evidence includes restart and second-client rehydration; exact Markdown strings; full
hidden-evidence validation; scope/auth/Origin and Demo isolation; concurrency and clock rollback;
pre/post-rename faults; unsafe links/path substitution and foreign temporary collision; source-byte
preservation and backup/restore exclusions; browser hydration races and stale callbacks. Focused
checks precede independent review and the exact repository full gate. Deployment, Owner acceptance
and physical-device checks are separate evidence.
