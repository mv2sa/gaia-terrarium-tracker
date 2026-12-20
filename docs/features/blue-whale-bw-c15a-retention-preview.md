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

### Enclosure coverage

Before deletion, compare the union of selected enclosure IDs in candidates with the union in
protected points **at the same destination**. Keep Room Reference IDs separate. Only the IDs whose
known coverage would disappear are listed. A pin can remove a loss. The preview digest also binds
the membership evidence used for this comparison. The locked recheck reads the evidence again.

For new plain selective-v2 deliveries and scheduled application archives, Gaia matches the final
manifest's selected IDs to its roster and records the IDs by role against the exact verified receipt.
The reserved Room Reference ID remains a reference even when the exporter supplied the default
animal role for an older, untagged entry. This classification changes only the new advisory evidence.
This advisory index lives in private export staging (`.backup-archive-coverage-v1.json`, mode 0600,
at most 1,024 records and 256 KiB). It contains no names, notes or paths. Older entries can be evicted.
Neither archive, receipt nor recovery journal format changes. A failed index update cannot fail a
verified delivery, affect source release, add a deletion candidate or remove a protection.

Writers take a nonblocking exclusive lock on the private export staging directory. The operating
system releases it when the writer exits. The next writer discards a stranded private `.tmp` file
under that lock. If the bounded private index fails decoding or checksum verification, the next
verified receipt starts a fresh index. No membership is recovered from invalid or temporary bytes.
The backup logger warns once per condition per service lifetime. A busy writer skips the update.
For an unavailable index, check permissions, free space and filesystem locking. Unsafe or oversized
files are left untouched: stop all export and schedule writers before an operator inspects and
isolates the affected index or its `.tmp` file. Keep delivery receipts, journals and archives intact.

Managed encrypted exports do not publish membership. Older, evicted or unrecognized receipts, an
unavailable or damaged index, an interrupted update or a preview without the installation's index
leave coverage incomplete. The warning says an enclosure's last backup may be lost. Never infer
historical membership from today's registry. This is evidence of selection only; the existing
survivor integrity and restore checks remain mandatory.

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
