# Retention & storage control

Settings → Data & Support → Backup & Restore places these controls directly below Backup health
& storage. They require the `blue_whale` experiment, an authenticated local Owner, a known live
installation and Data & Support visibility. Demo and restored read-only sessions cannot use them.
Rules and previews are temporary, installation-wide and never scheduled. Opening Settings does not
request inventory scans. Navigation or loss of eligibility clears the review.

## Archive and raw camera retention

Select one or both backup categories and a rule: keep the latest points per destination, keep
recent days, or consider only points older than an exact UTC instant. No category or rule is
preselected. A category covers all its configured destinations. Optional pins (one ID per line)
are additional protection for this operation only. IDs are case-sensitive. Apply is blocked until
the preview explicitly marks each requested point ID as pinned. See [preview semantics](blue-whale-bw-c15a-retention-preview.md).

Review the exact candidates, protections, inspection limits and digest. Shared camera links mean
individual sizes need not add up to the estimated reclaimable bytes. Preview metadata does not
establish that surviving archive content is readable. Any policy edit requires another preview.
Blocked scopes and missing anchor inspection prevent Apply.

The preview and confirmation name any enclosures or Room References that would lose known
coverage at each destination. When coverage cannot be established, both warn that an enclosure's
last backup may be removed. Returning to the same eligible account keeps the rule and pins but
requires another preview. Losing authority clears the draft and review.

**Apply retention** opens a separate destructive review. Check the selected destinations, rule,
count, estimated bytes and SHA-256. Only explicit acknowledgement and confirmation submit the
original request with its digest and exact resolved cutoff. The server rechecks evidence, access,
locks and surviving content under the [apply contract](blue-whale-bw-c15b-retention-apply.md).
Deletion affects backup points, not original camera files or live sensor rows.

Keep the page open. Moving between Settings panels clears the review without cancelling a submitted
Apply or Reconcile. Conflicting backup and restore actions stay blocked until the request settles.
If the result is unavailable, inspect the audit and destination before retrying.
Review actual progress, uncertainty and audit persistence separately. After interruption, reconcile
a specific operation UUID or explicitly select all interrupted operations. Confirming reconciles
audit records only; it cannot resume deletion, restore data or repair quarantine. A held lock
can indicate work is still active. Zero reconciled records does not establish zero mutations.

## Canonical sensor history

Choose a time rule and registered enclosures or reference zones. The optional protected tail can
only be increased above the minimum of 24 hours and one trailing event. Proof inventory is separate
from per-series coverage. Encrypted proofs cannot be inspected. Review series by terrarium and label,
then generation and sequence; gap markers mean sequence span need not equal row count.
See [sensor preview](blue-whale-bw-c16a-sensor-prune-preview.md). Live sensor deletion remains held
under BW-C16-b/c. There is no sensor Apply action.
