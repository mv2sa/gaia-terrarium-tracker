# C09 authorization source-only descendant

This is a bounded **static source-audit** descendant for the C09 Owner routes. It extends the
existing C07 static source handling without replacing its historical source proof, fixture, record,
or the retained complete-tuple map.

## Exact source boundary

The baseline is `e04c7c5cbef6b00591ad52a336f8d6687b309fb7`. The descendant changes only
`lib/authorization.js`: the exact `owner_backup_destinations` Owner policy group for
`GET /api/backup/destinations`, `POST /api/backup/deliveries`,
`GET /api/backup/deliveries/:id`, and `POST /api/backup/deliveries/:id/cancel`. Removing those
exact bytes restores the baseline authorization file byte-for-byte; the existing C07
`owner_backup_keys` group remains intact.

The provenance fixture records baseline and descendant Git blobs, source hashes and sizes. The
descendant blob is computed from the current source bytes; it does not fabricate a future commit.
Independent review approved this exact 247-byte, six-line authorization insertion and its seven full
tuples with no substantive findings. The real-current focused cohort subsequently passed 59/59.
Review status is `independently-reviewed-source-only`; this is not integrated C09 acceptance.

## Complete source tuples and historical controls

The C09 record contains seven **full tuples**: `v6` and `v6_birth` auth digests, and `v7`, `v8`,
`v9`, `v10`, and `v11_weight_preference` care digests. The other eight selections keep their
retained basis. Each tuple binds the contract version and every digest field; there are no per-field
allowances or caller-selected review IDs. Mixed, missing, extra, unknown, role-weakened, or otherwise
unreviewed source bytes remain refused.

Independent tuple reconstruction reads every frozen source input from the exact e04c7c5c Git tree
and overlays only the C09 authorization insertion through the existing source-contract test I/O
seam. It also reconstructs historical pre-C07 and C07 bytes separately, preserving the original
historical stream-suffix delta and seven-field C07 authorization delta assertions. The C07 fixture,
record, e590 fixture, and current-stream fixtures remain immutable. The existing source inventory,
suffix, framing, `computeSourceContractBindings`, `assertSourceContractBindings`, and enrollment
logic are not changed.

The matcher reports a fixed static-source basis only. This record itself is not an independent
approval source and grants no operational authority, live route decision, native Owner workflow, or
resource qualification. It does not establish adoption, scheduling, key/backup policy, deployment,
configuration behavior, or C20 F/I operational or numerical qualification. Source R2/R3 shared-hold
work, C07 recovery, and backend C1 lifecycle work remain outside this review and are not approved.
