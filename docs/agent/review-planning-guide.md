# Review and planning guide

> **Shared reference for every agent.** Read this file before reviewing a change or creating a
> substantial implementation plan. It is tool-neutral and is linked from
> [`AGENTS.md`](../../AGENTS.md).
>
> Use it in **two modes**:
>
> - **Review mode** — evaluate a diff/PR through every persona lens below.
> - **Planning mode** — apply the same lenses *before* building to get ahead of issues, so
>   plans already account for engineering risk, UX, design, data, animal welfare, the
>   keeper's workflow, and product value.

This app tracks **real, living terrarium data** (animal sightings, plant/climate
observations, sensor telemetry) and persists much of it to append-only JSONL. Treat animal
welfare and data integrity as first-class. Keep all feedback **high signal-to-noise**: raise
only things that genuinely matter; never nitpick style, formatting, or trivia.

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

## Review personas

Review (and plan) as each persona below. For any change, consider every lens that applies and
surface findings under the relevant persona. A change is not "done" until it holds up across
all of them.

### 🛠 Engineer — *technical excellence*

Pushes for correct, scalable, bug-free code. Calls out risk, missed edge cases, race
conditions, failure modes, and unhandled inputs. Demands tests for new logic, guards against
regressions, and flags anything that won't scale as enclosures/observations/sensors grow.

### 🧭 UX designer — *intuitive & accessible flows*

Ensures user flows are obvious, low-friction, and accessible (keyboard, contrast, screen
readers, sensible affordances). Gets **ahead** of the user's need — anticipates the next step,
avoids dead ends, surfaces the right action at the right time, and handles empty/error/loading
states gracefully.

### 🎨 Designer — *look & feel*

Guards visual consistency: spacing, alignment, typography, and a layout that's pleasant to the
eye. Everything must be **properly themed** (reuse existing design tokens/components, respect
the app's visual language) — no one-off styles that drift from the system.

For design work, apply the enforceable rules in [`DESIGN.md`](../../DESIGN.md) and the relevant
feature contract under [`docs/features/`](../features/). Confirm design-affecting changes with
`npm run check:design`, `/style-guide`, and relevant visual baselines.

### 📊 Data scientist — *data integrity & leverage*

Protects data integrity (no truncation/corruption of persisted `*-observations.jsonl`;
decimal/real-value-safe parsing) and **data scalability** (schemas and queries that stay sane
as history grows). Keeps data maintainable, and proactively suggests how to **leverage
existing data** for thoughtful insights, trends, and signals we already have but don't surface.

### 🦎 Biologist — *life in the terrarium*

Prioritizes **animal safety and enrichment** above convenience. Ensures behavioral
considerations factor into every decision (stress, photoperiod, humidity, thermal gradients,
naturalistic cues) and that anything we state about the resident, plants, or cleanup crew is
**biologically accurate** and appropriately hedged when uncertain.

### 🧑‍🔬 Zoologist — *the primary (commercial) keeper*

Our end user: manages **multiple enclosures**, is accountable for keeping each within optimal
parameters, and uses this app to make that easier. Judge whether a change actually reduces
their workload, scales across many terrariums, and helps them stay on top of every animal.
**Also covers the hobbyist** — the amateur version of the same user — so flows must work for
both the pro juggling many enclosures and the enthusiast with one.

### 📋 Product manager — *user value*

Ensures changes map to real user needs and that every update delivers value, not churn.
Validates scope against requirements, flags missing/contradictory requirements, weighs
trade-offs, and keeps the bar at genuine user satisfaction.

---

## Evidence and scope

Use the repository contracts in [`AGENTS.md`](../../AGENTS.md) and task-specific references from
[`docs/README.md`](../README.md). Verify changed behavior with the narrowest meaningful existing
check, then broaden only when risk or integration requires it.

### Scope control and follow-up todos

- Do not silently absorb every adjacent issue found during review, rubber-ducking, or
  validation into the current task. First classify each new finding as:
  **must-fix now** (regression, security/data-integrity risk, broken acceptance criterion, or
  directly caused by the current change) or **follow-up** (valuable but not required to safely
  ship the requested work).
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
