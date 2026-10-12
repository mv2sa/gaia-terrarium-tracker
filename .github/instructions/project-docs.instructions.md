---
applyTo: "docs/projects/**/*.md"
---

# Project documentation instructions

- Read `docs/projects/README.md` before creating or changing a project tracker.
- Every `project-*.md` tracker must begin with the required project metadata frontmatter,
  including a description no longer than 100 characters.
- Keep the frontmatter, milestone ledger, and narrative status consistent in each milestone PR.
- Run `npm run update:project-index` after tracker metadata changes and commit the generated index.
- The index is navigation and status only. Keep scope, decisions, dependencies, evidence, and
  completion details in the canonical tracker.
- Keep `current` and `next` to 160 characters or fewer; they are concise index summaries, not
  milestone narratives.
- Retain completed trackers as durable history.
