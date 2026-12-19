# Copilot integration

Treat [`AGENTS.md`](../AGENTS.md) as the primary repository instruction file. Copilot also loads
the path-specific files under `.github/instructions/`; keep rules in the narrowest applicable
file and do not duplicate them here.

## Task routing

- Before a code review or substantial implementation plan, read
  [`docs/agent/review-planning-guide.md`](../docs/agent/review-planning-guide.md) and apply every
  relevant item of the blocking contract checklist.
- Before named-project work, read [`docs/projects/README.md`](../docs/projects/README.md) and the
  linked canonical tracker.
- Use [`docs/README.md`](../docs/README.md) to load only the documentation relevant to the task.
- Use the backend, frontend/design, Python, operational tools/CLI, repo-scripts, backup-integrity, and
  project-document instructions under `.github/instructions/` (plus `.github/skills/code-review/SKILL.md`
  and `docs/agent/review-convergence.md` on PR reviews) when working on their matching paths.

## Harness workflow

- Handle small searches and edits directly. For complex work, form a dependency-aware plan before
  editing and delegate only independent ownership areas.
- Keep one integration owner for shared contracts, composition roots, project trackers, and other
  files that distributed tasks must not edit concurrently.
- Use read-only review and security-review agents for their matching tasks; do not duplicate a
  delegated investigation in the main context.
- Prefer focused validation during implementation and the repository's existing blocking gates
  before handoff. Do not add tools merely to reproduce checks that already exist.
- Keep session artifacts outside the repository. Durable decisions and project status belong in
  the canonical tracker.
