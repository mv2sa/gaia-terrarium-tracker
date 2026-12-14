# Reliable native qualification handoff

This is the forward implementation contract for the qualification milestone of
[Pipeline Strengthening](../projects/project-pipeline-strengthening.md). It grants no source,
administrative, publication or deployment authority by itself. Historical administrative records
remain governed by their own exact schemas and provenance.

## Accepted base, not a mutable shared tracking ref

Git worktrees share remote-tracking refs. A fetch in a different worktree can advance
`origin/master` without changing the accepted candidate's source bytes or its historical merge.
Successful historical handoff must not depend on preventing every other session from fetching.

For anchor export, derive the accepted base internally from the actual default full-gate receipt.
Require that base to match the verified native merge pin, recorded acceptance identity and the sole
parent in fresh attributable merge proof. These are mandatory joins, not alternative witnesses.
The branch, candidate tree, source/policy/dependency/toolchain/environment identities, actual review
artifact, receipt bytes, boot and receipt lifetime still require normal verification.

Only this internally verified historical-export path may use that joined base for its candidate
observation. Ordinary full-gate capture, Git-hook acceptance and public source input schemas retain
their existing comparison-base rules. No CLI flag, environment variable or caller-provided JSON may
select a historical base or establish native qualification.

The current shared tracking ref must remain explainable by the accepted base and verified merge.
Missing, unrelated or rewound context refuses. Benign advancement does not authorize acceptance of
intervening application changes. Re-observe relevant identities after awaited remote work.

## Immutable merge objects

Keep local corroboration of the exact squash commit, accepted tree and sole parent. A missing
immutable object is not permission to omit that check.

Any supported retrieval must request only the exact verified commit from the canonical repository,
without advancing tracking refs or `FETCH_HEAD`, invoking hooks, recursing into submodules or running
automatic maintenance. Bound the operation and retain cancellation/error handling. Wrong origin,
object, tree or parent refuses. Object retrieval is not source publication or acceptance.

## Merge and handoff outcomes are distinct

After an eligible tool-mediated full-gated source merge with actual independent local review is
verified, perform the existing native anchor export as part of its delivery handoff. Administrative
merges, unverified/unknown outcomes and unsupported review provenance do not acquire a full-source
anchor through this path.

Expose the resulting anchor identity or a bounded incomplete-handoff result. An export failure
cannot turn a verified merge into an unmerged result, replay the merge, clear unknown ownership or
invent a successful anchor. Read-only status and reconciliation remain observational.

Manual export remains an explicit supported recovery path while genuine prerequisites remain valid.
Preserve receipt, review, journal and immutable merge evidence until the handoff is complete.
Historical checker qualification can subsequently outlive the original application receipt and
checkout only when its complete native provenance remains registered and available.

## Registered history across command changes

Inventory and historical provenance readers verify the complete private anchor and completion
marker. If the ordered command results differ from today's full gate, require a reviewed pair in
`scripts/delivery/admin-store.js`: the ordinary manifest blob in the recorded candidate tree and
the SHA-256 of `JSON.stringify(receipt.commands)` under that policy. Inspect local Git objects
without replacements or lazy fetches. Never execute a historical manifest. Missing objects,
unknown policies, changed arguments, reordered commands or non-passing results refuse.

Before changing command identities, retain each outgoing manifest blob and exact ordered pass
digest with a mixed-registry regression. This exception applies only to already registered history.
New writes, export, import and active v1 acceptance still require the current command policy.
Historical application facts alone cannot qualify a changed checker or authorize a fresh operation.

## Deciding evidence

- Inject benign tracking-ref advancement across candidate capture and remote-proof boundaries;
  genuine internally joined export remains valid without claiming application acceptance at the new
  ref. Mismatched roots, rewinds and unrelated histories refuse.
- Demonstrate that public capture, gate and hook inputs cannot select the historical-export base.
- Verify exact-object retrieval against a disposable bare remote; tracking refs and `FETCH_HEAD`
  remain unchanged. Preserve wrong-object, wrong-origin and interruption refusals.
- Exercise verified merge plus successful export, verified merge plus export refusal and unknown
  postcheck. The native merge effect occurs at most once and its real outcome remains visible.
- Join a genuine issued anchor to current checker qualification and a fresh eligible six-command
  closeout. Fixture evidence proves composition only; operational qualification still requires the
  actual full gate, terminal independent review and attributable source merge.

Rollback disables new issuance/integration while preserving old records and unresolved operations.
Never rewrite an old anchor, extend an expired receipt or translate administrative evidence into
full application acceptance.
