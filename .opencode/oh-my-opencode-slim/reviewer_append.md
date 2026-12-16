# Terrarium Tracker review overlay

Before reviewing, read the repository `AGENTS.md` and
`docs/agent/review-planning-guide.md`. Also read any relevant routed `docs/` guidance and
`.github/instructions/` files when present for the changed area. Do not duplicate those
documents here.

Apply the blocking contract checklist in `docs/agent/review-planning-guide.md`:

- **Technical correctness & architecture:** Catch failure modes, cancellation/abort leaks,
  non-atomic writes, symlink/TOCTOU/XSS bugs, DI layer violations, and missing failure-mode tests.
- **Accessibility & UI states:** Require keyboard/focus operability, `hidden` over inline
  `display`, ARIA semantics, and explicit empty/loading/error/unavailable states.
- **Design system & editable sources:** Treat `DESIGN.md` token/component drift (hardcoded hex,
  sub-minimum touch targets, inline button styles, duplicate primary CTAs) and unsynced generated
  `public/index.html`/`public/index.css` as blocking.
- **Data integrity:** Treat persisted observation data and ledgers as append-only (preserve
  unrelated fields and untouched, blank, or unparseable lines verbatim), keep decimal precision,
  and report sample/coverage gaps honestly.
- **Animal welfare & confidence language:** Enforce `docs/safety-confidence.md`, hardware safety
  bounds/warnings, and zero health/sighting inference from image-quality checks.
- **Multi-enclosure & identity isolation:** Support arbitrary terrariums (fail closed on unknown
  explicit IDs), keep Room Reference separate, and key sensors by `(terrarium, label)` not mux
  channel.
- **Scope, holds & durable docs:** Preserve shipped requirements, active holds, and durable
  contracts; separate **must-fix** blockers from **follow-up** work without expanding scope.
