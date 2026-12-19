# Pull request review convergence protocol

Gaia uses AI-assisted review (`mv2sa/review-gate` via hosted `/review`, plus GitHub Copilot Code Review) alongside strict animal-welfare and data-integrity invariants. Without explicit convergence rules, an AI author and AI reviewers can fall into 10+ round fix-and-re-review loops without improving safety.

This protocol keeps quality high by surfacing defects **earlier** (in Draft and Round 1) and bounding external GitHub review rounds to a **4-round hard cap**.

## 1. Draft-first local gate and PR sizing

- **Target PR size:** Aim for **1,500–2,000 production lines** per PR so Round 1 stays well inside single-pass reviewer recall (4,000 total lines is the advisory soft ceiling). Split multi-subsystem milestones along clean seams rather than pushing 6,000+ line diffs.
- **Stay in Draft while iterating locally:** Keep the PR in Draft (where Copilot automatic review and `mv2sa/review-gate` enforcement do not churn) until local focused tests and independent local review (`@reviewer` / `@security-reviewer`, module-sharded across disjoint areas on `> 1,500`-LOC diffs) pass cleanly.
- **Upfront invariant / state-transition matrix:** Before marking Ready on any PR that modifies dual-format migrations (e.g., legacy vs. canonical schemas), state machines, filesystem locks, fencing, or crash-recovery protocols, define the state-transition table and add a parameterized/matrix regression test suite locally. Do not wait for GitHub review rounds to discover state combinations one by one.
- **Declare `## Scope & Non-goals`:** Fill in `## Scope & Non-goals` in the PR description so reviewers enforce the PR's real contract and route adjacent improvements to follow-up issues.

## 2. Coordinated Round 1 (exhaustive full audit)

1. Mark the PR **Ready for review** once local gates and local review are green.
2. Let **GitHub Copilot Code Review** run once automatically on open/ready, and trigger hosted **`/review`** once on the **exact same Round-1 HEAD** (`mode: full`, running on the stronger Round-1 model configured in `PR_REVIEW_MODELS`).
   - **Trust-boundary PRs:** When a PR modifies protected policy, workflow, instruction, skill, or guard paths (see `GAIA_SENSITIVE_PATH_REGEX`), hosted `/review` intentionally skips the AI reviewer and flags `human:tradeoff-review`. For those PRs, rely on the completed independent local audit (`@reviewer` + `@security-reviewer`), Copilot Round 1, and direct owner review instead.
3. **Wait for all Round-1 reviews to finish before editing.** Never start patching one reviewer's findings while another Round-1 review is still running.
4. Classify every finding by **defect class**, audit every sibling path in the diff, add regression tests covering the reported defect and its siblings, self-review the integrated patch, and push **one** batched fix commit.

## 3. Round 2+ single-authority delta loop

- **Copilot is Round 1 only by default:** Leave repository `review_on_push: false` off and do **not** re-request Copilot on routine Round 2+ fix commits. Only re-request Copilot manually (explicitly at `balanced` effort) if Round 1 surfaced **5 or more High** findings or a fix required a major structural rewrite.
- **`/review` narrows automatically to `delta`:** On Round 2+, `/review` runs in `delta` mode (using fast `PR_REVIEW_DELTA_MODELS`), auditing:
  1. Whether prior open blocking findings are actually fixed with regression coverage,
  2. Author changes since the prior reviewed HEAD (`delta.patch`, computed cleanly without unrelated `master` commits) plus direct callers/callees, and
  3. **Base-compatibility exception on mixed pushes:** Whenever `master` advanced since the prior reviewed base (`baseAdvanced: true`), `/review` attaches the complete `base-sync-base.patch` and audits all PR changed files for base-contract incompatibilities (renamed/removed symbols, changed APIs), including untouched PR lines.
- **Untouched-line convergence gate:** In `delta` mode, `/review` does not raise new Medium or Low issues on lines unchanged since the prior reviewed HEAD (outside the base-compatibility exception above). Any genuinely discovered **Critical or High** security, silent data-loss, animal-welfare/safety, or corruption blocker on an untouched line must still be reported or escalated (`[Missed in earlier round — High/Critical]`) rather than silently approved.
- **Clean base-sync fast path (`base-sync`):** If an already-approved PR merges or rebases cleanly onto newer `master` (`git merge-tree --write-tree` matches the new HEAD tree with zero edits outside `master`), `/review` runs in `base-sync` mode and checks only base-change compatibility instead of re-auditing approved PR logic. Conflicted merges or rebases always fail closed to `full`.
- **Explicit override:** A maintainer can always comment `/review full` (or `/review full <focus>`) to force a fresh whole-PR audit after an architectural change.

## 4. Mandatory Disposition Ledger on every fix push

Whenever you push fixes after a review round, post a concise **Disposition Ledger** in the PR comment so the next `/review` pass has explicit cross-round memory and never oscillates:

| Finding | Disposition | Evidence / link |
| --- | --- | --- |
| `<short title>` | `Fixed (class-wide)` | `<commit sha>`, sibling paths checked, regression test name |
| `<short title>` | `Deferred` | Out of declared `## Scope & Non-goals`; tracked in `#<issue>` |
| `<short title>` | `Declined` | Concrete code/test/contract reference or threat-model boundary |

- **Dismissal evidence bar:** Never dismiss a blocking finding with bare assertion. `Declined` must cite exact code, a test, or a documented contract/trust boundary that the reviewer can verify directly.
- **Maintainer acceptance required for deferred blockers:** A PR author's unilateral `Deferred` comment or follow-up issue link never waives an unresolved in-scope blocking defect (especially security, animal-welfare, or data-integrity blockers). Only explicit owner/maintainer acceptance (or a finding genuinely outside the PR's real contract/trust boundary) makes a deferred item non-blocking.
- **No oscillation:** Once a deliberate maintainer decision or verified non-bug rationale is recorded with evidence, do not flip-flop on subsequent rounds unless new code contradicts the rationale.

## 5. Threat-model proportionality and anti-whack-a-mole rules

- **Stay inside the component's real trust boundary:** Apply operational hardware/PII/device-credential leak-canary rules to operational CLIs covered by `.github/instructions/tools-and-cli.instructions.md` (`tools/**`, `scripts/check-compose-env.js`, delivery, release-CI, backup/recovery, migration, sensor, evergreen, mirror, and operational `scripts/local-ci` runners/publishers/profiles/toolsets/snapshots/queue scripts), never to pure repository-metadata linters or build scripts covered by `.github/instructions/repo-scripts.instructions.md`.
- **Stop regex whack-a-mole:** Never iterate ad-hoc regex redactors or custom parsers across review rounds. For operational CLIs that genuinely emit reports from sensitive sources, reuse `tools/shared/cli-redaction.js` (built on `lib/diagnostics-redaction.js`). Otherwise fail closed structurally (omit or allowlist fields) rather than stacking fragile regexes.

## 6. Four-round hard cap and early step-back triggers

Autonomous PR-owning agents **must stop pushing fixes and stop re-invoking `/review` or Copilot** as soon as any trigger below fires:

1. **Hard cap (Round 4):** If hosted `/review` still returns `NEEDS_CHANGES` at Round **4**, `pr-review.yml` deterministically escalates `human:tradeoff-review` with a plain-English Convergence Checkpoint. Autonomous agents halt further pushes and hand off to the owner.
2. **Non-convergence stall:** High/blocking findings fail to decrease across **2 consecutive rounds** (e.g., `2 → 3` or `4 → 11`), or the same file oscillates across **3 rounds**.
3. **Mid-PR subsystem expansion:** Addressing a review finding requires **more than ~150 LOC** of new persistence, locking, quarantine, fencing, or redaction machinery. Convert the PR back to **Draft**, design and matrix-test the subsystem locally, run local `@reviewer` / `@security-reviewer`, and only mark Ready again (requesting `/review full`) once locally clean.

### Convergence Checkpoint format

When pausing for an owner decision, report:

- **Rounds run & trend:** e.g., `R1: 6 -> R2: 2 -> R3: 2 -> R4: 1`
- **Remaining blocker(s):** exact `file:line`, and whether each is untouched Round-1 code, fix-induced, or scope growth
- **Concrete options:** **(A)** targeted single-pass fix, **(B)** merge after owner sign-off and track non-critical edge cases in one follow-up issue, or **(C)** convert to Draft to simplify/split the hotspot module.
