# Experimental Features authorization source descendant

## Scope and authority

The Owner authorizes a **source-only** C20 audit descendant for issue #1089's two authorization
policies: Keeper-readable `GET /api/experimental-features` and Owner-only
`PUT /api/experimental-features`. This is not a new portable writer, native workflow qualification,
C12 benchmark, engine adoption, deployment, or live data/key/destination authorization. Execution
evidence and approval belong in the [Blue Whale tracker](../projects/project-blue-whale.md).

The fixed record in
`tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant.js`
is a candidate until it receives independent review and normal source-delivery acceptance. Its
recorded review identifier is not an approval source or permission for an operational action.

## Exact source boundary

The baseline is `lib/authorization.js` at commit `33869e91`, Git blob
`b6df102229ea9251deb5d04dd3bcdd2f2f7b4b56`, 21,912 bytes. The descendant is exactly that source plus
the 289-byte insertion containing the two policies, with no changed or removed preceding policy
bytes: Git blob `4c9ba37c87eb51735aada6755e91974290f1de7b`, 22,201 bytes, SHA-256
`6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a`.

The matcher recomputes current source-contract bindings and requires a complete fixed tuple. Only
seven fields differ from the C09 source descendant: `authContractDigest` for `v6`/`v6_birth`, and
`careContractDigest` for `v7`/`v8`/`v9`/`v10`/`v11_weight_preference`. Eight earlier selections retain
their existing basis. There is no per-field fallback, caller-selectable review ID or relaxed hash
comparison. Historical C07/C09 records and fixtures remain immutable; their tests read pinned Git
blobs instead of assuming today's working source is the historical descendant.

The 334 source inputs, 21 writer classes, inventories, framing, enrollment, citations and evidence
levels do not change. `auth/experimental-features.json` remains covered by the existing `auth/**`
protection and excluded from portable data. The descendant does not promote that setting into the
native or portable writer inventory.

## Verification

`tests/blue-whale-bw-c20-experimental-auth-source-descendant.test.js` binds the exact source delta,
independently expected changed digests and complete recomputed tuples for all 15 selections. Unknown
bytes, weakened write permissions, extra/wildcard/substituted routes, partial insertions, caller review
IDs and mixed/incomplete tuples must refuse. Historical C07/C09 proofs and their negative controls
remain required, as do authorization, experimental endpoint/store and auth-data-protection tests.
Focused passes do not replace independent review or the exact integrated full gate.
