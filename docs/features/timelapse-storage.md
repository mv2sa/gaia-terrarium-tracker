# Timelapse storage assessment and recovery — #1087

This contract extends the [timelapse media-quality](timelapse-media-quality.md) and
[stabilization runtime](timelapse-stabilization-runtime.md) contracts. Delivery evidence and
requirements assessment belong to [Timelapse Storage](../projects/project-timelapse-storage.md).
This document specifies the candidate behavior, not a claim of deployment.

## Refusal timing and preservation

After validating the requested options and cancellation, render preparation performs a
non-allocating temporary-storage floor probe before quality evaluation. Probe the trusted video
destination too, ascending to an existing directory only for an absent child (`ENOENT`).
Unavailability or permission/path faults must not be normalized to a healthy parent filesystem.
After scoped date/time and source validation, use a proven lower bound of the required photo bytes
before starting a quality worker. With no filters, use eligible source sizes. With filters, count
only stable cached photos already known to pass; in Daily Best, use winners only for dates where
the available measurements establish the winner. Unmeasured candidates are not evidence of an
oversized render. Never charge Daily Best for every candidate. If the bound does not justify an
early refusal, continue normally. Exact snapshot admission remains in the single staging factory,
synchronous through reservation acquisition and before allocation.

Recheck actual destination storage before encoding. A floor probe cannot guarantee that a
variable-size video will finish or account for every external writer/quota. Do not apply the
snapshot staging cap or JPEG-size sum as an invented MP4 estimate.
The original-source FFmpeg-list export is not a render allocation and retains its existing behavior.

Keep safe snapshots, selected frame identities/order, shared reservations, cancellation, failed
cleanup ownership, temporary output and atomic verified publication. Earlier checks do not replace
write-time checks. No automatic sampling, range modification, deletion, scheduling or retention
is introduced. Failures before publication retain the existing video. Cleanup failure after a
successful publication must not falsely claim that only the previous video was retained.

## Failure-only diagnostic shape

The existing render-status API adds `storage`, initially `null`, cleared at each new attempt and
cancellation. Known storage errors carry the same sanitized object:

```text
storage: null | {
  target: 'scratch' | 'output',
  stage: 'preflight' | 'selection' | 'copying' | 'stabilizing' | 'encoding' | 'cleanup',
  reason: 'reserve' | 'staging_limit' | 'enospc' | 'edquot' |
          'probe_unavailable' | 'cleanup_pending',
  availableBytes: integer | null,
  reserveBytes: integer | null,
  requestedBytes: integer | null,
  reservedBytes: integer | null,
  limitBytes: integer | null
}
```

All numbers are nonnegative safe integers or `null`. Unknown is not zero. `requestedBytes` is a
proposed snapshot/derived allocation, never an output estimate; a floor probe leaves it unknown.
`reservedBytes` is aggregate logical reservation, not allocated bytes. `limitBytes` describes
the staging cap and is unknown for output. Availability is a point-in-time filesystem observation,
not spendable space or a completion guarantee.

Allowlist fields, stages, targets and reasons at the public boundary. Never expose filesystem paths,
device/inode identities, raw error strings, exceptions or worker payloads. Keep existing error codes
compatible; unavailable probes fail closed without claiming the disk is full. Actual Node `ENOSPC`
and `EDQUOT` may be distinguished; do not infer a subprocess errno from generic FFmpeg failure.
Scratch isolation faults remain isolation errors. Cleanup failure is not a smaller-selection problem.
The diagnostic describes the failed attempt, never the retained video's provenance. No persistent
sidecar is created or old diagnostic invented after restart.

## Action-local recovery UI

Keep accessible errors and recovery immediately below Generate, not inside the retained video.
Use plain copy; Generate remains the sole primary action.

- Lead with the storage-specific guidance, available-space and reserve observations, followed by
  the native **Storage details** disclosure. The panel ends with that disclosure: no duplicated
  mode/range actions, additional sampling paragraph or trailing saved-video notes.
- The keeper already has a source-mode selector and custom date/time controls. Use those existing
  explicit controls rather than a second workflow. Preserve their native operation, source-list
  synchronization, dates/times, All Photos preferences, thresholds, cross-fade, output choice,
  resolution and stabilization preference. No automatic render or silent selection change occurs.
- For selection pressure, explain that fewer photos may reduce temporary allocation; do not
  promise the alternative fits, improves quality or completes sooner. Generate rechecks storage.
- Below-floor refusal should lead with freeing temporary/output storage as appropriate; quota
  refusal with operator quota checks; unavailable measurements with retry/operator checks; pending
  cleanup with its recovery. Do not suggest mode/range changes fix those failures.
- Expose trustworthy byte observations with clear units and labels; use unknown for missing data.
  Render finite numbers and fixed wording, never raw diagnostic values as HTML.

Clear or retire stale offers on a new attempt, cancellation, relevant edits, enclosure change,
binding replacement and teardown. Preserve existing revision/scope guards, saved-video controls,
genuine drafts, keyboard focus and mobile layout. Successful/legacy statuses without a diagnostic
must remain compatible.

## Verification

Use injected storage statistics and synthetic photos; no live disk-filling or original-media changes.
Prove zero quality/allocating calls on floor or lower-bound refusal, no early refusal based only on
the unfiltered candidate size, exact selected-winner admission, safe numeric
projection, concurrent/falling-space behavior, missing/invalid measurements, quota/write failures,
cleanup reservation retention and cancellation. Browser tests cover the minimal panel ending at
Storage details, existing mode/range controls remaining usable, no auto-render, preserved
preferences/drafts/video, stale-scope suppression and accessible action-local feedback.
Review desktop and narrow/mobile previews before the full gate.

## Bounded reserve policy

The default reserve is `max(1 GiB, min(ceil(10% of filesystem capacity), 4 GiB))`, shared by
temporary-storage and output-floor assessment. Preserve the aggregate 4 GiB staging cap and
conservative copy/derived reservation accounting. The ceiling applies to the percentage component;
an existing injected absolute floor above 4 GiB remains respected. It is a named fixed policy,
not another configuration surface and not derived from a configurable staging cap.

The former unbounded percentage required 45.63 GiB reserve on an observed 456.35 GiB filesystem,
refusing every render despite 43.94 GiB available. The bounded policy preserves the previous
behavior through 40 GiB capacity and retains 4 GiB above that point, equal to the aggregate allowed
snapshot/derived budget. This intentionally reduces protected headroom on large filesystems.
The retained cap, reservations, write-time checks and fail-closed behavior remain safety controls;
neither reserve policy guarantees capacity for variable-size videos, quotas or external writers.
Quantitative evidence and independent advice are retained in the project tracker.
