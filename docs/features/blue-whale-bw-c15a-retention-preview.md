# Backup retention preview

BW-C15-a is a strictly read-only preview of application archives and raw camera media. It does not
write, delete, rename, or prune inventory, activate the C10 scheduler, or alter frozen BW-C20
contracts. There is no default retention duration or keep count.

## Policy and protection

The caller must supply an explicit `policy` containing at least one of `keep_last`, `keep_days`, or
`older_than_iso`. Counts and durations are positive integers; `keep_days` and `older_than_iso`
cannot be combined. The cutoff is resolved at preview time. The caller may select categories and
destination IDs and supply additional pinned point IDs or restore anchors. Invalid or ambiguous
requests fail closed. Unavailable configuration, inventories, journals, and active restore anchors
must not be treated as permission to remove data.

Every preview protects the latest verified point (`latest_verified`), pinned points (`pinned`),
active restore anchors (`active_restore_anchor`), and unverified entries
(`fail_closed_unverified`). Protected points are not deletion candidates.

## Inventory and confirmation

Inventory is inspected read-only. Application archives use `exact_file_size` accounting; raw
camera media uses `hardlink_exclusive_inodes` accounting so shared hardlinks are not counted as
independently reclaimable bytes. Uncertainty is surfaced rather than inferred away.

Inspection uses bounded budgets; exceeding one fails the scope closed with
`inventory_budget_exceeded`. HTTP previews are single-flight and yield to the server loop.
Archive `verification_mode: "receipt_metadata_only"` does not verify full content: a full content
re-hash scrub remains required before any future C15-b deletion. Each scope's
`restore_anchors_inspected` indicates whether its restore staging or camera scratch roots were
inspected; an absent root must not be mistaken for an inspected one.

The deterministic `preview_digest` binds the canonical preview to its policy and inspected
inventory. It is an input for a possible future explicitly authorized BW-C15-b confirmation, not
an authorization to modify data or a guarantee that inventory remains unchanged.

## Interfaces and boundaries

The Owner-only `POST /api/backup/retention/preview` endpoint requires live local Owner authority
and sends private, no-store responses. The operator CLI is
`tools/blue-whale/retention-preview.js`; it is also preview-only and requires an explicit policy.

BW-C15-b owns any future destructive retention workflow and must separately establish authority,
confirmation, and fresh safety checks. BW-C16 is a separate sensor retention boundary; this
preview does not prune sensor data.
