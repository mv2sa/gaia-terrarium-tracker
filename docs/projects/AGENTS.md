# docs/projects — project tracker authoring

Guidance for creating and updating project trackers. These files are durable execution records, not
onboarding material; the [project index](README.md) is navigation only.

## Read first

- [`README.md`](README.md) (the generated index) and the canonical tracker for the project.
- [`.github/instructions/project-docs.instructions.md`](../../.github/instructions/project-docs.instructions.md)
  for the metadata contract, and
  [`docs/agent/review-planning-guide.md`](../agent/review-planning-guide.md) for planning hygiene.

## Rules

- Every `project-<slug>.md` starts with the required frontmatter: `project`, `description`, `status`,
  `current`, `next`, `updated`. `description` is 100 characters or fewer; `current` and `next` are 160
  or fewer. `status` is one of `active`, `complete`, `paused`, `proposed`.
- Implementation availability is separate from project progress. Optional quoted `availability`
  and `availability_note` must be supplied together; the note is one line of 160 characters or fewer.
  Values are `current`, `optional`, `partial`, `retired`, `unimplemented`, `not-applicable`.
  Use source evidence, not completion status; omitted availability renders **Not assessed**.
- Keep scope, decisions, dependencies, milestone ledgers, and evidence in the tracker body — never in
  the index. Preserve existing historical text verbatim when adding a new section.
- After any metadata change, run `npm run update:project-index` and commit the regenerated
  `README.md`. `npm run check:project-docs` blocks missing trackers, invalid metadata, and a stale
  index.
- Retain completed trackers as durable history; do not delete their index entries or rewrite their
  narrative.

## This file is an instruction, not a tracker

`docs/projects/AGENTS.md` carries authoring guidance and is governed by the scoped-budget tier of
`scripts/check-docs-size.js`. The `docs/projects/project-*.md` trackers are deliberately exempt from
the size gate: a size limit there would pressure authors to delete decision and animal-welfare
history.
