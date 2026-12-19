# Agent guide

Guidance for every coding, planning, and review agent working in this repository.

Gaia Terrarium Tracker records real animal, plant, climate, and sensor data. Treat animal welfare and
data integrity as first-class. Prefer high-signal findings and precise changes over broad cleanup.

## Read the relevant guidance

| Work | Required reference |
| --- | --- |
| Review or substantial planning | [`docs/agent/review-planning-guide.md`](docs/agent/review-planning-guide.md) |
| Committing, pushing, or merging | [`docs/agent/gate-ladder.md`](docs/agent/gate-ladder.md) |
| Named project | [`docs/projects/README.md`](docs/projects/README.md), then its canonical tracker |
| Backend | [`docs/backend-architecture.md`](docs/backend-architecture.md) |
| Frontend | [`docs/frontend-architecture.md`](docs/frontend-architecture.md) |
| Find a domain's contract, code, and focused test | [`docs/agent/source-navigation.md`](docs/agent/source-navigation.md) |
| UI or design | [`DESIGN.md`](DESIGN.md) |
| AI, care, reports, or vision copy | [`docs/safety-confidence.md`](docs/safety-confidence.md) |
| Backup, restore, migration, or data rewriting | [`docs/backup-restore-semantics.md`](docs/backup-restore-semantics.md) |
| Sensors or hardware | [`docs/hardware/README.md`](docs/hardware/README.md) |

[`docs/README.md`](docs/README.md) routes contributors and operators to the smallest applicable
documentation set.

## Documentation placement

Context is a shared budget. Put new documentation where it will be loaded only by the tasks that
need it, and keep the always-loaded files small.

- Feature-specific behavior, UI, and copy contracts belong in `docs/features/`.
- Historical narration, milestone ledgers, and delivery evidence belong in the project tracker.
- Only reusable, cross-cutting system rules belong in `DESIGN.md` or the architecture documents.
- `AGENTS.md`, `.github/copilot-instructions.md`, `docs/README.md`, and the review guide carry
  routing and invariant contracts only.

`npm run check:docs-size` enforces this: hard budgets on the always-loaded set and a shrink-only
ratchet on the routed reference documents. When a document exceeds its limit, **move** the content
to the right home and link to it. Never delete a durable decision, contract, or evidence record to
make the gate pass. Project trackers are deliberately exempt for that reason.

Copilot receives additional path-specific guidance from `.github/instructions/`. Other agents
should read the matching file there before editing that area.

Directory-scoped `AGENTS.md` guides (`lib/`, `routes/`, `public/`, `sensors/`, `vision/`,
`docs/projects/`) carry area-local routing and budgeted pointers only; they do not restate the
invariants below.

## Non-negotiable repository contracts

- Persisted `*-observations.jsonl` data is append-only. Preserve unrelated fields and untouched,
  blank, or unparseable lines verbatim. Rewriting tools must be dry-run by default, atomic,
  idempotent, and require an explicit apply flag.
- Support arbitrary terrariums. Never hard-code a closed enclosure list or allow an unknown
  explicit terrarium identifier to fall back to real default data.
- Use generic resident fields such as `resident_sighted` and `resident_notes`; do not encode a
  particular resident or species as universal behavior.
- Sensor history and calibration are keyed by `(terrarium, label)`, never mux channel.
- Keep one implementation for live, scheduled, catch-up, and backfill behavior. Inject
  dependencies and paths rather than importing across layers or reaching back into `server.js`.
- Preserve the Docker network MTU at `1280` or lower because deployment traffic crosses
  Tailscale.
- Never commit secrets, private photos, raw animal-care records, personal paths, or live
  credentials.

## Project lifecycle

Project trackers under `docs/projects/` are durable execution records. Each tracker has required
frontmatter for project name, short description, status, current step, next step, and update date.
The project index is generated from that metadata.

- Start a project by creating `docs/projects/project-<slug>.md`, then run
  `npm run update:project-index`.
- Update tracker metadata and its milestone ledger in every milestone PR.
- Update status before pausing or closing a project; retain completed trackers.
- Keep scope, decisions, dependencies, and evidence in the tracker rather than duplicating them
  in the index.

`npm run check:project-docs` blocks missing trackers, invalid metadata, and stale index entries.

## Change workflow

- Read enough context before editing and preserve existing module boundaries.
- For complex work, establish a dependency-aware plan before implementation. Parallelize only
  independent ownership areas and keep one integration owner for shared contracts and composition
  roots.
- Target `< 4,000` changed lines per PR (`additions + deletions`, tests included; lockfiles and
  generated outputs excluded) and split larger work during planning; document rare unsplittable
  exceptions in the PR description.
- Classify adjacent findings as must-fix now or follow-up. Do not silently expand scope.
- Add focused tests for changed logic. Use existing package scripts and the smallest relevant
  validation first; pre-commit and CI are the executable source of truth for the full blocking
  gate suite.
- Do not grandfather new size, dead-code, complexity, architecture, lint, or coverage findings.
- Product, UX, accessibility, safety, and data-integrity requirements are fixed acceptance
  criteria. Optimize cleanly first. If an intentional, reviewed feature still needs artifact
  headroom, measure final output and update the relevant budget with precise rationale and
  sensible (~10%) headroom. Never remove required quality, cram code, weaken tests, hide copy, or
  deliver an inferior implementation solely to satisfy a soft or ratcheted budget.
- Before committing UI work, keep `DESIGN.md`, `/style-guide`, visual baselines, and related
  design assets synchronized.

## Branch and worktree cleanup

Merged branches and abandoned agent worktrees accumulate quickly. Clean them up as soon as work
lands, in the same session that owns the merge.

- After a PR merges, delete its branch on both the local and the remote, and remove its worktree.
- Only delete a branch that is provably merged: it is an ancestor of `origin/master`, or it has a
  merged PR for that exact head ref. Never force-delete a branch whose commits are not in `master`.
- Remove worktrees with plain `git worktree remove` (no `--force`) so uncommitted or untracked
  work blocks removal. Never `--force` away another session's unmerged changes.
- When bulk-pruning, keep every branch that has no merged PR and every worktree that is dirty, and
  report them for a human decision instead of deleting.
- Keep the primary worktree checked out on `master` at the latest `origin/master` commit; do not
  leave it parked on a stale feature branch.
