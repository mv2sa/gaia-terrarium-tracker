# Label system and PR review workflow

Gaia uses the shared `@mv2sa` label taxonomy and reusable governance workflows defined in
[`mv2sa/.github/LABELS.md`](https://github.com/mv2sa/.github/blob/main/LABELS.md).

## Issue intake and owner acceptance

- **`triaged`**: set automatically by `/triage` once duplicates and cause/scope are traced.
- **`needs:repro`**, **`needs:evidence`**, **`needs:clarification`**: specific missing-input blockers.
  `needs:evidence` also covers device/bench verification proof and may be used on PRs. Re-running
  `/triage` clears resolved `needs:*` labels when the reporter supplies the missing information.
- **`human:review-needed`**: applied by `/triage` **only** when the issue has `triaged`, has zero
  `needs:*` blockers, is not already `human:reviewed`, and has a concrete owner decision ready
  (`fix-ready`, `feature — your call`, `duplicate of #N`, or `likely fixed by <sha>`).
- **`human:reviewed`**: owner-only acceptance signal (green-lit for implementation).

## Pull request review and `mv2sa/review-gate`

- **`review:needed`**, **`review:needs-changes`**, **`review:approved`**: mutually exclusive PR
  review states. `pr-intake.yml` adds `review:needed` when a non-draft PR opens or becomes ready for
  review, removes `review:needed` on `converted_to_draft`, resets `review:approved` and
  `review:needs-changes` to `review:needed` on new commits (`synchronize`), and auto-removes the
  other two `review:*` labels whenever one is applied.
- **`human:tradeoff-review`** / **`human:tradeoff-approved`**: orthogonal owner sign-off for risky
  choices, alternative approaches with downstream implications, or trust-boundary changes.
  `synchronize` never clears `human:tradeoff-review`. Applying `human:tradeoff-approved` clears
  `human:tradeoff-review` automatically and leaves an audit record on the merged PR.
- **`needs:issue`**: blocks external non-draft, non-bot, non-docs/non-test PRs without a linked
  issue (never applied to owner/team/bots; auto-clears on link or maintainer label removal).
- **`needs:remove-media`**: advisory flag when stray images, recordings, or logs are committed
  outside allowed asset prefixes (attach review captures in the PR description instead).
- **`needs:split`**: advisory flag when a non-draft PR exceeds the 4,000-line soft limit
  (`additions + deletions`, tests included; lockfiles and generated outputs excluded). Never blocks
  `mv2sa/review-gate`; auto-clears if trimmed back to `<= 4,000` lines, or a maintainer removes the
  label to acknowledge a rare unsplittable exception.
- **`needs:benchmark`**: advisory flag on PRs or issues requiring before/after benchmark results or
  post-merge measurement to verify an expected improvement. Never blocks `mv2sa/review-gate`.
- **`mv2sa/review-gate`**: fail-closed, SHA-bound Commit Status published exclusively by
  `pr-intake.yml` (`pr-review.yml` dispatches `pr-intake.yml` via `workflow_dispatch` so all gate
  writes serialize through one concurrency group). Passes only when `review:approved` is valid for
  the exact current `pr.head.sha` and zero blocking labels (`review:needed`, `review:needs-changes`,
  `human:tradeoff-review`, `needs:issue`) are present.
- **Bounded `/review` modes & convergence cap:** Hosted `/review` (`pr-review.yml`) runs Round 1
  in exhaustive `full` mode (`PR_REVIEW_MODELS`) and automatically narrows Round 2+ to `delta`
  (author delta since prior reviewed HEAD using `PR_REVIEW_DELTA_MODELS`) or `base-sync` (verified
  clean merge/rebase of an already-approved PR onto `master`). Comment `/review full` to force a
  fresh full-PR pass. If a PR still returns `needs-changes` at Round **4** (`convergence-cap: 4`),
  `pr-review.yml` deterministically flags `human:tradeoff-review` with a Convergence Checkpoint;
  see [`docs/agent/review-convergence.md`](review-convergence.md).
- **`gaia/full-ci`**: independent Commit Status for the pushed PR head. After review corrections,
  [publish verified local acceptance](../operations/testing.md#publish-full-ci). No label, queue
  result or hosted workflow publishes it. A new SHA needs its own success. Strict required checks
  also require an up-to-date base. Recheck all three contexts before merge.

## Plain-English trade-off summary (`human:tradeoff-review`)

When flagging `human:tradeoff-review`, post a concise non-code-review summary so the owner can
decide without reading the diff:

```markdown
<!-- pr-review:tradeoff -->
### Trade-off check for owner (`human:tradeoff-review`)

**Approach taken:** <1–2 plain-English sentences on the overall direction.>

**Why it needs your nod:** <The risk, assumption, or alternative approach not taken and its downstream implications.>

**Decision needed:** <One concrete yes/no or A/B question.>

_To accept this approach, apply `human:tradeoff-approved` (clears `human:tradeoff-review` automatically). To switch direction, reply and apply `review:needs-changes`._
```

## Agent and automation authority rules

- **Owner-only labels:** Automated workflows and local agents must **never** add `human:reviewed` or
  `human:tradeoff-approved`, must **never** remove `human:review-needed` or `human:tradeoff-review`,
  and must **never** remove `needs:split`, without explicit owner confirmation.
- **No blind self-approval:** Coding agents must not flip `review:needed` to `review:approved` on
  PRs they authored without an independent review pass or explicit owner confirmation.
- **Trust-boundary escalation:** Hosted `/review` (`pr-review.yml`) refuses to self-approve PRs
  modifying `.github/workflows/`, `AGENTS.md` (including nested scoped guides), `CLAUDE.md`,
  `CONTRIBUTING.md`, `.github/copilot-instructions.md`, `.github/instructions/`,
  `.github/skills/`, `docs/agent/review-planning-guide.md`, `docs/agent/review-convergence.md`,
  `docs/agent/label-workflow.md`, `scripts/check-local-ci-parity.js`,
  `scripts/local-ci/public-pr-workflow-guard.js`, or `.github/local-merge-policy.json`, and
  automatically flags `human:tradeoff-review` for direct owner review.
