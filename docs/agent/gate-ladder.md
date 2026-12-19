# Gate ladder

Non-obvious gotchas when landing a change. This does **not** restate the gate list — see
[`AGENTS.md`](../../AGENTS.md) and [`backend-architecture.md`](../backend-architecture.md) for
what the gates are. These are the traps that cost a full re-run when discovered late.

## Establish exact full-gate acceptance before merge

For focused diagnostics use `npm test -- tests/<file>.test.js`; this does not publish a full-run
receipt. Use `npm run ci:<stage>` for one diagnostic stage, `npm run test:flake-hunt -- --help`
for bounded repeat/shuffle diagnostics, and `npm run ci:all` for authoritative acceptance.
See [testing operations](../operations/testing.md) for prerequisites and evidence limits.

`npm run ci:all` remains the sole complete pre-merge gate. Fork-safe public PR feedback is advisory;
manual `ci.yml` verifies receipts. Finalize review changes and update the branch with current
`master` before reserving full CI. Only verified exact full-gate success can be reused.
`--force` reruns, while identical-tree commits alone do not invalidate evidence. See
[validation evidence](validation-evidence.md) for toolset preparation, bound Python imports and evidence limits.

When the persistent capacity-1 validation queue (`scripts/local-ci/queue/cli.js`) is installed on a
host, submit full `ci:all` runs through `queue/cli.js submit` and check `status` before running
`git fetch origin`; see the [persistent capacity-1 validation queue](../features/agent-validation-admission.md#persistent-capacity-1-validation-queue).

Use `git push` and `gh pr` for ordinary feature iterations. On the final pushed PR head run
`npm run ci:all` (or use the queue), then `node scripts/local-ci.js publish-status --pr NUMBER`
from the same clean checkout. Verify `gaia/full-ci`, public feedback and `mv2sa/review-gate`
on the current SHA before squash merge. See [publication](../operations/testing.md#publish-full-ci).

## Before reserving full CI

For markup documentation, run pinned stock `npm run lint:md`; for retained-name edits, run
`npm run check:evergreen-rename`. For npm, Playwright, or runtime framework waves touching
`package.json`, native musl pins, or BW-C20 provenance, follow
[dependency upgrade playbook](../operations/dependency-upgrades.md). Record each command and result against the exact candidate tree,
verified comparison base and toolset; rerun after drift. Missing tools or failures are not readiness.
These checks are preflight, not acceptance, and do not weaken the full gate. Track first-attempt
success as a future measurement, not an achieved metric.

## Budget real time for commit and push

Local commit checks are cheap and staged-aware: whitespace, project docs, design review and baseline
freeze via direct Node checkers. Ordinary feature pushes check each outgoing context, then run
structure and lint once per tree. Use `GAIA_PRE_PUSH_STRICT=1 git push` for full verification.
Master, tags, mixed protected updates and ordinary delivery pushes require the full gate, including
all four visual commands. Allow time for a complete run on a receipt miss. Typed delivery
[requires separate proof](../operations/delivery.md#explicit-administrative-acceptance).

## `DESIGN_REVIEWED=1` is correct for non-visual edits to design-affecting files

`check:design` treats a wider set of files as design-affecting than most contributors expect:
all of `public/**/*.js|css|html`, plus `tests/visual/`, Vite/Playwright configs,
`lib/services/auth.js`, and `DESIGN.md`. Editing any of them demands either a staged `DESIGN.md` or
`DESIGN_REVIEWED=1`. Non-visual Vitest configuration and agent-governance files do not trigger it.
For a non-visual UI update to an already published branch, its outgoing diff starts at the old
remote head. If that diff has no `DESIGN.md` change, use the same reviewed-design assertion for
the full gate, `delivery -- source inspect`, and `delivery -- source push` as for the commit.

`DESIGN.md` sits at its **shrink-only** 400-line ratchet, and feature UI contracts are
deliberately delegated to `docs/features/`. So when a change touches a design-affecting file
without changing design intent — a scoped-fetch path list, a seam registration, an agent
routing row — update the relevant `docs/features/` contract if one applies and commit with
`DESIGN_REVIEWED=1`. Do not pad `DESIGN.md` to satisfy the gate.

## CSS source and generated output are separate contracts

Keep `public/css/` partials readable; `scripts/build-css.js` orders and minifies them with the
pinned Lightning CSS version into the generated `public/index.css`. Never hand-edit the generated
file. Run `npm run build:frontend`, then `npm run check:bundle`: the measured JS, CSS, and Chart.js
artifacts use explicit ceilings with 10% headroom. Budgets target accidental or unexplained growth;
legitimate, cleanly optimized product growth should update `.bundle-budget.json` with measured
rationale and ~10% headroom. Explicitly reject quality degradation—such as removing required UI
states, omitting accessibility/help copy, cramming code, or weakening tests—as a remedy to satisfy
a budget ceiling. Material reductions should lower stale ceilings.

## New backend or vision logic needs behavioral tests in the same change

Backend core and all `routes/**` require 95% coverage; only explicitly classified composition
glue uses 98% statements/functions/lines and 95% branches. Security wiring stays core.
`vision/` requires 100% including branches.
The usual miss is defensive code: an unreachable-looking `throw`, a rethrow of a non-`ENOENT`
error, a `catch` that returns a fallback. Cover them through the public API with injected
fakes; blanket ignores and baseline entries are forbidden.

## Keep startup diagnostics useful and secret-free

Composition, asynchronous initialization, and HTTP listener failures should emit only a bounded
record with a fixed phase/category and an explicitly allowlisted error code. Never pass the original
error, message, stack, cause, paths, or environment values to the logger. Smoke startup diagnostics
must remain available when a worker fixture fails before the test body; validate the record before
retaining it, and test sensitive sentinels, nonzero exit, and process/workspace cleanup at that
boundary.

## Server-booting tests inherit a repo-local `TMPDIR`

Stage `TMPDIR` is `.local-ci-tmp/` inside the private checkout, not a real home/data directory.
The outer snapshot uses external private scratch; `--scratch-parent /absolute/private/scratch`
selects a verified disk-backed parent when OS temp is unsuitable. Nested npm ancestors are refused.
Tests deriving `os.tmpdir()` can therefore differ from standalone runs. For focused reproduction:
`TMPDIR=$(pwd)/.local-ci-tmp/tmp npx jest <file>`.

When `/tmp` is a small tmpfs, a pre-push snapshot can exhaust it and fail mid-checkout with
`unable to write file <path>` for files that have nothing to do with the change. Point `TMPDIR` at
a disk-backed directory instead. That parent and every ancestor must not be group- or
other-writable without the sticky bit, otherwise the snapshot refuses with `Snapshot parent
ancestry must not be writable by other users without the sticky bit` — a directory created with a
default umask is `775` and fails, so `chmod 700` it:

```sh
mkdir -p ~/.cache/gate-tmp && chmod 700 ~/.cache/gate-tmp
TMPDIR=~/.cache/gate-tmp git push
```

## Keep agent worktrees outside the repository

Agent validation worktrees belong under a private, disk-backed external root, not beneath
`.slim/worktrees/` in the source checkout. Jest's `.slim` exclusions are root-relative: a parent
checkout does not crawl historical nested lanes or their duplicate `package.json` files, while a
checkout whose ancestor path happens to contain `.slim/worktrees/` no longer excludes its own tests.
That defensive behavior does not make nested lanes the supported authoritative layout.

Use a clean external checkout and verify upstream/base, available disk, and dependency identity.
The [validation-checkout guidance](validation-evidence.md#validation-checkouts-and-evidence-limits)
preserves the shared-clone cautions and distinguishes borrowed dependencies from full evidence.

## Delegated implementation must name its acceptance gate

When handing implementation to another agent, state the executable command that decides
success (usually `npm test`, including its coverage policy). A specification that only
describes the behavior reliably comes back without tests.

Coverage is not the acceptance signal. Delegated work has repeatedly returned 100%
statements/branches/functions/lines while accepting contract-invalid input, so name the
behavior the tests must prove — not the percentage they must reach.

## Use a body file for PRs and inspect the cumulative diff

Pass PR Markdown through `gh pr create --body-file <file>`. A shell-interpolated `--body` argument
can execute backticks and expand the description into command output.

Before pushing or opening a PR, inspect `git diff origin/master...HEAD --stat`,
`git diff origin/master...HEAD`, and `node scripts/check-pr-size.js`, not only `git status` or the
latest commit. This cumulative review must catch accidental tracked-fixture or generated-artifact
changes introduced by test cleanup and warn early if the branch exceeds the 4,000-line PR soft
limit.

## Pre-PR deep review, sibling sweeps, and bounded review convergence

Follow [`docs/agent/review-convergence.md`](review-convergence.md). Keep PRs in Draft while running local `@reviewer` and `@security-reviewer` (module-sharded on `>1,500`-LOC milestones and rare `> 4,000`-line size-exception PRs) and optional local Copilot CLI pre-push checks when `/usr/local/bin/copilot` is installed:

```sh
copilot -p '/review the changes on this branch compared to origin/master. Apply .github/instructions/ and .github/skills/code-review/SKILL.md. Report all high and medium blocking defects with exact file:line.' \
  -s --allow-tool='shell(git:*)'
```

On Ready for review, wait for Copilot (automatic Round 1) and hosted `/review` (`mode: full`) on the same HEAD before editing (for trust-boundary PRs where `/review` skips the AI reviewer and flags `human:tradeoff-review`, rely on the local `@reviewer`/`@security-reviewer` audit, Copilot Round 1, and direct owner review), batch all defect-class sibling fixes into one commit with a Disposition Ledger, and use `/review` (`delta` mode) on Round 2+ with a **4-round hard convergence cap**.

**Copilot is Round 1 only by default** (`review_on_push: false` stays off). Do not re-request Copilot on routine Round 2+ fix commits. Only re-request Copilot manually if Round 1 surfaced 5+ High findings or a major architectural rewrite occurred — and request it explicitly at `balanced` effort so GitHub does not inherit a Round-1 `Max` effort on a small fix diff:

```sh
gh api --method POST repos/mv2sa/gaia-terrarium-tracker/pulls/<PR>/copilot-code-review \
  -H "X-GitHub-Api-Version: 2026-03-10" \
  -f review_effort=balanced
```
