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
Write complete bytes to an exclusive unpredictable same-directory temporary file, fsync it,
atomically replace the selected slot and fsync its directory. Clean up only an inode created by
the operation. An explicit shared read/write size limit rejects oversized artifacts without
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
`REPORT_SAVE_TOO_LARGE` identifies the existing whole-artifact limit; never truncate evidence.
`REPORT_SAVE_FAILED` must not claim success. After rename, failure to confirm durability is
`REPORT_SAVE_UNCERTAIN`: publication may have happened. Never falsely claim that the old report
is still selected, and never retry POST automatically. Reconcile with a validated latest read;
an unreadable outcome remains visibly unresolved. Response-transport loss after durable commit
does not undo that commit. Restart preserves the last completed snapshot, not unfinished work.

Unknown POST codes, malformed/unreadable success responses, browser validation, network loss and
client deadline are unconfirmed outcomes, not proof of failed generation or an unchanged server slot.
Like uncertain saves, they require **Check saved report** before another manual generation. Failed,
malformed or timed-out latest checks remain unresolved; draft edits cannot release the gate. A valid
latest read establishes only the saved slot available now and may enable a new manual request. It
does not prove that disconnected work stopped; a subsequent manual POST may still receive the active
generation conflict. Never queue/replay POST. Already loaded same-scope downloads keep their exact
original Markdown and metadata; their availability does not assert they are the current server slot.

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
