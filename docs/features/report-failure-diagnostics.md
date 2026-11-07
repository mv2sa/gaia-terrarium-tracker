# Bounded report failure diagnostics

Reports keep one deterministic compiler and one parent-owned publication coordinator. Failures do
not introduce report jobs/history, failed-attempt persistence, a metadata endpoint, provider work,
automatic retries or a change to backup policy. Public HTTP, progress, report and compressed-artifact
contracts remain unchanged.

## Origin and privacy

Each compiler/compute invocation has a private failure tracker. A static operation is marked before
work starts, and the first fatal classification is captured before a generic error wrapper can lose
it. Recoverable unavailable/partial source reads are not falsely reported as fatal compilation.

The tracker inspects bounded data descriptors, never accessors or arbitrary coercion. It reconstructs
only allowlisted operation, exception name, code and category, plus at most one shallow cause
classification. Original error/cause objects, messages, stacks, filesystem paths, URLs, headers,
configuration, credentials, care records, sensor values and Markdown are not diagnostic fields.
Unknown or malformed values use fixed fallbacks. Callback throws and promise rejection cannot mask
the error, publish a report, retry a request or release its admission early.

The existing terminal error IPC may carry this optional closed diagnostic. Both sender and receiver
reconstruct it before serialization/retention; it stays below 1 KiB and carries no trusted request
identity. Existing job-ID/sequence checks precede parent acceptance. Child stdout/stderr remain ignored.

## Parent ownership and support evidence

The parent alone supplies canonical scope, accepted request/job identity, actual worker PID,
actual exit code/signal and monotonic elapsed time. One `[reports] generation-failure` record is
emitted after the generation execution settles, including bounded pre-fork refusals. Missing child
metadata remains null/unknown; an unexplained exit is not an invented OOM diagnosis.

The existing logger receives reconstructed scalar JSON, not an `Error` or arbitrary object. Its
redaction policy remains in force. Long opaque identifiers can be redacted by that policy; parent
identity fingerprints retain the first 24 hexadecimal SHA-256 characters for support correlation.
Fingerprints and log records are not save receipts, authorization or proof that a slot is current.
Latest-record validation and exact report-ID matching continue to own save confirmation.

## Resident reference metadata

The read-only worker supplies the existing pure `residentPhotoRelativePath` formatter to baseline
normalization. It retains only that formatter from the resident service, with the existing supported
photo slots; photo-reader and writer dependencies are absent. Reference metadata must not require
opening images, creating resident directories, changing occupancy or rewriting a baseline. Unknown,
foreign and traversal paths remain excluded by the existing normalization contract.

## Required evidence

- A real compiler exception still carries its first safe operation/classification after an opaque
  500, through actual child IPC and parent logging. Invalid/stale/foreign metadata cannot supply identity.
- Getter, proxy, `toJSON`, message/stack/cause and credential/care-data sentinels do not leak. Logging
  failure cannot alter publication, admission, resource ownership or the original public error.
- Resident-enabled real-worker generation covers valid reference metadata, active and archived
  residents, saved profiles, notes, weights/lengths and retained sensor evidence without primary writes.
- A valid compressed prior remains byte-identical and downloadable after definite failure; a complete
  explicit 30-day save survives an actual application-process restart and independent-client hydration.
- Post-rename sync failure stays uncertain; transport loss after commit reconciles by GET without POST
  replay. Existing annual, resource, progress, authorization, scope and Demo qualification remain.

See [Reports execution](reports-execution.md), [latest snapshot](reports-latest-snapshot.md), and the
[Keeper tracker](../projects/project-keeper-ai.md) for the execution, persistence and delivery evidence.
