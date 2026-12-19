# Review and planning guide

> **Shared reference for every agent.** Read this file before reviewing a change or creating a
> substantial implementation plan. It is tool-neutral and is linked from
> [`AGENTS.md`](../../AGENTS.md).
>
> Use it in **two modes**:
>
> - **Review mode** — evaluate a diff/PR against every applicable item in the blocking contract
>   checklist below.
> - **Planning mode** — apply the same checklist *before* building to get ahead of issues, so
>   plans already account for technical risk, accessibility, design system rules, data integrity,
>   animal welfare, multi-enclosure keeper workflows, and product scope.

This app tracks **real, living terrarium data** (animal sightings, plant/climate
observations, sensor telemetry) and persists much of it to append-only JSONL. Treat animal
welfare and data integrity as first-class. Keep all feedback **high signal-to-noise**: raise
only concrete, contract-grounded issues that genuinely matter; never nitpick formatting or trivia.

## Project planning hygiene

- Read [`docs/projects/README.md`](../projects/README.md) before starting project planning or
  execution, then read the linked canonical tracker.
- Add every new durable project tracker to the index in the same commit that creates it.
- Keep the tracker milestone ledger current in every milestone PR. Update the index in the same PR
  whenever project status or the current/next milestone changes.
- Update both the tracker and index before pausing or closing a project.
- Keep the index concise; never duplicate project scope, decisions, dependencies, or evidence
  outside the canonical tracker.

---

## Blocking contract checklist

For any change, check every item below that touches the changed area and treat violations as
**must-fix blocking defects** (not optional polish or style nits):

1. **Technical correctness & architecture:** Edge cases, race conditions, cancellation/abort and
   error/failure modes, atomic writes, security/safety boundaries (symlink/TOCTOU, XSS, secret
   redaction), regressions, missing tests for changed failure branches, scalability as data grows,
   and dependency-injection layer boundaries ([`docs/backend-architecture.md`](../backend-architecture.md),
   [`docs/frontend-architecture.md`](../frontend-architecture.md), `.github/instructions/`).
2. **Accessibility & user flows:** Obvious, low-friction flows; native keyboard operability and
   focus retention, contrast, `hidden` (not inline `display`) for toggled states, ARIA/screen-reader
   semantics, and graceful empty, loading, error, and unavailable states without dead ends.
3. **Design system & editable sources:** Enforce [`DESIGN.md`](../../DESIGN.md) and matching
   [`docs/features/`](../features/) contracts — reuse design tokens and shared components (flag
   hardcoded hex colors, sub-minimum touch targets, inline button style overrides, duplicate primary
   CTAs, and responsive 320px/200% text regressions as blocking), edit source partials rather than
   generated `public/index.html`/`public/index.css`, and confirm design-affecting changes with
   `npm run check:design`, `/style-guide`, and relevant visual baselines.
4. **Data integrity & statistical honesty:** Persisted `*-observations.jsonl` and ledgers are
   append-only — preserve unrelated fields and untouched, blank, CRLF, invalid-UTF-8, and
   unparseable lines verbatim; keep decimal/real-value-safe parsing; keep rewriting tools
   dry-run-first, atomic, and idempotent ([`docs/backup-restore-semantics.md`](../backup-restore-semantics.md));
   keep state bounded; report sample sizes, coverage, and instrumentation gaps honestly without
   turning associations into causation or silently bridging missing telemetry.
5. **Animal welfare & confidence language:** Prioritize animal safety and enrichment above
   convenience (behavioral stress, photoperiod dark periods, humidity/water-load bounds and
   cooldowns, thermal gradients, external-thermostat guards, naturalistic cues). Enforce
   [`docs/safety-confidence.md`](../safety-confidence.md): reject forbidden certainty/clinical
   phrases, AI hardware actuation directives, biologically inaccurate claims, and any resident
   health/sighting inference from classical image-quality checks.
6. **Multi-enclosure & keeper workflow:** Support arbitrary terrariums (never hard-code a closed
   enclosure list or artificial low caps, and never fall back an unknown explicit terrarium ID to
   default data), keep shared Room Reference zones separate from animal enclosures, use generic
   resident fields, key sensor history and calibration by `(terrarium, label)` rather than mux
   channel, and keep flows practical for both commercial multi-enclosure keepers and single-enclosure
   hobbyists.
7. **Product value, holds & scope control:** Verify changes map to real user needs, preserve shipped
   requirements, active project/pilot holds, and durable documentation contracts (never delete
   contracts, decisions, or evidence to satisfy `check:docs-size`), flag unrequested bundled scope
   creep, and separate must-fix blockers from follow-ups.

---

## Evidence and scope

Use the repository contracts in [`AGENTS.md`](../../AGENTS.md) and task-specific references from
[`docs/README.md`](../README.md). Verify changed behavior with the narrowest meaningful existing
check, then broaden only when risk or integration requires it.

### PR size soft limit (4,000 lines)

- Keep each PR at or under **4,000 changed lines** (`additions + deletions`, including tests;
  lockfiles and generated/vendored artifacts `public/index.html`, `public/index.css`, and
  `public/vendor/` excluded). Decompose larger features or project waves into independently
  reviewable, shippable PR slices **during planning** before coding starts.
- Treat `> 4,000`-line PRs as rare exceptions reserved for changes that genuinely cannot be split
  safely (for example, an atomic schema/protocol cutover or indivisible removal of a coupled
  subsystem). State the split rationale in the plan and the PR's `## Size exception` section.
- `pr-intake.yml` applies the advisory `needs:split` label and breakdown comment on non-draft PRs
  over 4,000 lines (never blocks merge). Agents must not remove `needs:split` without explicit
  maintainer confirmation.

### Pre-PR deep review & fix-round sibling sweep

- **Milestone PRs (`>1,500` LOC or safety-critical changes):** Before opening or pushing a PR for
  review, run **both** `@reviewer` and `@security-reviewer` (using parallel per-module review
  fan-out across disjoint modules on rare `> 4,000`-line exception diffs), applying
  `.github/skills/code-review/SKILL.md` and all matching `.github/instructions/*.instructions.md`.
  Optionally run the local `copilot` CLI `/review` pass documented in
  [`docs/agent/gate-ladder.md`](gate-ladder.md) before pushing.
- **Fix-round sibling sweep (keep milestone PRs intact):** When addressing review findings, classify
  each defect by bug class (e.g., abort/EOF guard, pre-serialization redaction, flag parsing,
  restore-verifier parity), grep/audit every sibling path in the PR diff before editing, trace
  cross-stage interactions introduced by the fix, add regression tests for both the reported bug
  and its siblings, and run a focused local review on the fix commit before re-requesting Copilot.

### Scope control and follow-up todos

- Do not silently absorb every adjacent issue found during review, rubber-ducking, or
  validation into the current task. First classify each new finding as:
  **must-fix now** (regression, security/data-integrity/welfare/accessibility/design-contract risk,
  broken acceptance criterion, or directly caused by the current change) or **follow-up** (valuable
  but not required to safely ship the requested work).
- For follow-up findings, propose or create a clear todo with file paths, reproduction notes,
  and why it matters instead of expanding the current PR/commit by default. Ask for approval
  before switching into autopilot on that extra scope.
- If the user explicitly approves expanding scope, batch the accepted findings into a short
  checklist before editing, then validate once at meaningful milestones rather than running a
  full release loop after every small discovery.
- Before committing after late-breaking review comments, re-check whether any durable docs or
  design assets (`DESIGN.md`, `/style-guide`, vault plans/screenshots) need to move with the
  code. Do not let documentation drift simply because the change started as a bug fix.

---

Report only material findings, identify their affected contract, and separate must-fix issues from
follow-ups. For PR/issue label transitions, plain-English `human:tradeoff-review` summaries, and
agent authority boundaries, follow [`docs/agent/label-workflow.md`](label-workflow.md).
