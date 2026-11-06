# Independent project closeout

This is the implementation contract for the independent closeout slice of
[Delivery Safety and Closeout](../projects/project-delivery-top-five.md). It describes the required
behavior, not current availability or permission to use unqualified tooling. Existing administrative
v1 contracts remain unchanged.

## Scope and trust boundary

`project-closeout-v2` validates a documentation delta, not the application tree that contains it.
It is explicitly selected through repository-owned delivery tooling; plain Git/default source
acceptance remains the normal full gate. No environment bypass or generic documentation exemption
is introduced. Release reservation, publication and deployment acceptance do not consume v2 as an
application receipt or as inherited release authority.

Pin a fresh remote default-branch commit B and require a clean, committed single-parent candidate H
whose parent is B. Compare complete immutable Git manifests before executing candidate checks.
Reuse the v1 project classifier: exactly one existing regular tracker, only allowed lifecycle
frontmatter changes and nonempty append-only milestone evidence, plus its exact generated index.
Preserve project identity, every earlier body byte and the index framing from B. New trackers,
rewrites, extra manifests, ledger unions, unsafe modes/types and policy/executable/config changes
are ineligible. A classifier establishes byte boundaries, not arbitrary prose truth.

## Qualified current checker

The checker/profile implementation must have actual preserved full qualification and independent
review, attributable to its exact accepted source and verified merge. Presence on the default branch
alone is insufficient. Verify the current relevant policy/execution closure against that qualified
implementation without executing historical code or accepting self-consistent caller-created JSON
as proof that a gate ran. Record the qualification provenance separately from the documentation run.

The historical qualifier concerns the unchanged checker implementation, not today's application.
Application receipt expiry and retirement of its original checkout/toolset do not by themselves
invalidate historical qualification. Known invalid or contradictory qualification cannot be used.
A changed or unqualified checker closure needs normal qualification, not an ignore-expiry switch.
Current execution still uses a freshly verified controlled toolset, declared pinned dependencies and
current runtime identity; no original host/toolset identity is silently asserted for a new run.

## Validation and fresh evidence

Use the existing controlled snapshot, foreground supervision and six-command closeout profile:
whitespace, actual commit context, project/index validity, documentation size, namespace inventory
and Markdown lint. Bind fixed canonical command identities and complete successful outcomes.
Measure current source, checker/profile, dependencies, environment and toolchain before/after.
Cancellation, failed checks, missing terminal outcomes and uncertain consumer cleanup issue no
acceptance. Retain the existing gate exclusion and owned-snapshot cleanup boundaries.

V2 evidence has a distinct kind/schema and domain-separated identity in a distinct private namespace.
It binds repository/common scope, exact B/H/tree, classification, checker qualification, current
component identities, command policy/outcomes, run, current boot and bounded timestamps. Its maximum
lifetime is one hour from documentation validation start, not from an application run or old anchor.
Clock reversal, current boot change, source/component drift and expiry refuse current admission.
Expired v2 evidence may be replaced only by a genuinely fresh documentation run and review; no old
record or approval is extended, overwritten, translated or rebound.

Repeated independently validated closeouts do not consume an application's finite administrative
lineage. Each candidate gets fresh exact-head independent factual/content review. Base movement
invalidates its candidate/evidence. Build a new candidate against the new base and repeat relevant
checks/review, rather than relabeling stale artifacts or rerunning the application solely for docs.

Public results state their class, exact source/run identities and documentation-only outcome, with
`fullRun:false`, `receiptPublished:false` and no application/publication/deployment authority claim.
Use bounded fixed refusal categories; never expose arbitrary exception messages, private paths,
credentials, raw care records or unfiltered process/environment values.

## Claim-specific historical provenance

No historical application root is mandatory for a pause, remaining-work entry or other closeout
that makes no application qualification or delivery claim. Review the claims actually changed:

- Application acceptance cites the actual historical gate policy/run, source identity and review.
- Source delivery cites attributable exact merge evidence, not ancestry or matching trees alone.
- Deployment cites actual deployment and verification records identifying what ran and when.
- Current implementation availability is reviewed against B, separately from historical deployment.

Prefer native registered records. Preserved legacy evidence remains explicitly historical and cannot
be relabeled native-issued acceptance. Missing, forged, contradictory or mismatched support requires
refusal or honest qualification of the claim. Today's application gate cannot reconstruct yesterday's
deployment. Independent actual content review remains required; no broad prose-proof language or
automatic attestation generator is part of this slice.

## Source composition and compatibility

Integrate with the existing explicit evidence selection, source acceptance adapter, actual pre-push
entry/descriptor/witness, review packaging and CLI projections. Every consumer recognizes v2
explicitly and rejects unsupported/ambiguous classes or record schemas. Do not coerce v2 into a v1
anchor or full receipt, issue a fake root receipt, or add an arbitrary historical-receipt override.

Keep exact outgoing contexts, remote freshness, required checks/review policy, non-force push,
durable intent, supervision, reservation ownership and unknown-outcome fences. Current publication
authorization stays separate from successful documentation validation. No old command is replayed.

Do not edit/migrate old v1 records. Rollback disables new v2 admission while preserving its historical
records and unresolved source operations; it never clears coordination or translates evidence.
Older clients must refuse unsupported v2 authority and must not overlook pending source ownership.

## Required causal evidence

- Next-day application-receipt expiry permits a fresh eligible documentation run with zero
  application test commands and no redeployment.
- A new boot/current qualified toolset after original checkout retirement can validate docs;
  a reboot after that new validation invalidates the current evidence.
- Repeated corrections get independent evidence. After remote advancement, the old candidate
  refuses and a newly pinned/classified/checked/reviewed candidate succeeds without claiming
  application acceptance for intervening source changes.
- Mixed code/config/policy/ledger changes, symlinks/modes, altered index framing, tracker rewrites,
  checker/profile tampering, unsupported claims and same-tree/new-head review reuse refuse.
- Public CLI/worker/snapshot and actual Git-hook composition verify the selected class, exact
  evidence/run bindings, cancellation/cleanup and no full-receipt mutation or publication.
- V1 and release-reservation regression cases remain unchanged; old-client downgrade and unresolved
  operation cases refuse safely without deleting records or recovering ownership implicitly.

The policy implementation uses the normal complete gate and independent review before enabling v2.
The final integrated candidate, not an earlier partial or component count, is the acceptance boundary.
