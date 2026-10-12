---
applyTo: "public/**/*.js,public/**/*.css,public/**/*.html,DESIGN.md,tests/frontend/**/*.js,tests/visual/**/*.js"
---

# Frontend and design instructions

Read `docs/frontend-architecture.md` and `DESIGN.md` before editing frontend or design surfaces.

- Features communicate through `appContext`; register every `call`, `dep`, and `action` seam in
  `public/app.js`. Domain modules remain pure.
- Reuse design tokens and components. Do not add inline button style overrides or multiple primary
  calls to action for the same view.
- Use `hidden` for modal and overlay state. Keep keyboard focus visible and preserve screen-reader,
  loading, empty, and error behavior.
- Use the documented accent semantics and section-heading color. New components must appear in
  `/style-guide`.
- Follow quality-first budget ordering: build complete accessible design first, optimize
  implementation cleanly second, and update measured bundle budgets with rationale and ~10%
  headroom third. Never flatten design, omit states or help copy, or weaken UX to hit bytes.
- Update `DESIGN.md`, visual baselines, and related design assets whenever their contract changes.
- Add focused frontend tests and run design, lint, coverage, smoke, and visual gates relevant to
  the change.
