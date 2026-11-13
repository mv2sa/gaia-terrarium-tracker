# C07 authorization source-only descendant

This is a bounded **static source-audit** descendant, not C20 operational qualification. It accounts
for C07's four Owner-only endpoints in the shared authorization table without replacing historical
source proof or weakening complete-tuple validation.

## Reviewed source boundary

The baseline is master `7756342242bee546e1c54ca5d291f0019b8f142a`. The descendant changes only
`lib/authorization.js`: one 252-byte, six-line `owner_backup_keys` entry for status, confirmation,
operations and recovery-file download. Removing that exact entry restores byte-identical baseline
authorization source. All existing policy entries and decision code are unchanged.

The provenance fixture records the real baseline and descendant Git blobs, source hashes and sizes.
The current descendant blob exists independently of a future commit; no future HEAD is fabricated.
Parent and independent review compare existing route decisions and verify that the four new routes
permit Owner while denying Keeper, Demo, corrupt roles and active Demo scope. Existing central
auth-disabled semantics remain unchanged; C07's separate native/fresh Owner service checks remain
mandatory even where ordinary Local Auth is disabled.

## Historical proof is retained

- `EXPECTED_REVIEWED_DIGEST_TUPLES` remains the retained baseline map.
- `tests/fixtures/bw-c20-source-contract-e590.json` and the existing stream-descendant fixture
  `bw-c20-care-executable-suffix-current.json` remain byte-identical.
- The independent framing oracle reconstructs historical inputs and overlays, then uses pinned
  pre-C07 authorization bytes to reproduce every retained complete tuple.
- Substituting only the reviewed C07 authorization bytes changes seven fields across the 15
  selections: `v6` / `v6_birth` auth digests and `v7` / `v8` / `v9` / `v10` /
  `v11_weight_preference` care digests. The other eight selections retain their baseline basis.

The sibling static descendant record and its new provenance fixture contain seven **full tuples**.
They are not per-field hash allowances or a caller-selected opt-in. The auditor recomputes current
source first and accepts only an exact complete baseline or explicitly reviewed descendant tuple,
including contract version and the complete digest-field set. Its output identifies the matched
review basis. Mixed variants, missing/extra fields, unknown options and unreviewed source bytes
remain refused.

## Acceptance and non-authority

Controls cover all 15 current selections, historical reconstruction, exact authorized delta,
permission preservation and negative changes to authorization bytes, routes, roles and tuple fields.
Existing auth/Arcadia/stream drift canaries, structural pins, citations, unknown-claim handling,
evidence levels, statuses and audit limits remain in force.

`assertSourceContractBindings` is unchanged. Historical enrollment bindings do not become valid for
changed current source merely because a static audit recognizes this descendant. The record does
not mint enrollment, adopt a proof, launch a writer, run a native/resource workload, change key or
backup policy, or promote a claim to native-admitted, resource-qualified or operational acceptance.
All C20 F/I operational and numerical holds remain separate from this source-only review.
