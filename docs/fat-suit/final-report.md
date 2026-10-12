# Project Fat Suit — Final Report

Close-out for the full-codebase audit + slim-down of Terrarium Tracker. Behavior-preserving
throughout; the goal was maintainability, not features or performance.

## Headline outcomes

| Metric | Before | After |
| --- | --- | --- |
| `server.js` | 13,101 lines | **1,148** (−91%) |
| `public/app.js` | 14,407 lines | **1,133** (−92%) |
| Largest source *logic* file | ~14k | **1,099** (`lib/services/oracle-runtime.js`) |
| Source files over the 1,200 cap | 2 monoliths | **0** (only `index.html`, markup, baselined) |
| Knip dead-code baseline | 154 findings | **0** (`findings: []`) |
| Runtime behavior | — | **unchanged** (verified per-domain) |

Delivered as **29 small, individually code-reviewed PRs (#119–#147)**, each green on the full
gate suite before merge.

## Architecture

- **Backend:** thin `server.js` bootstrap → `lib/create-app.js` (app factory) →
  `lib/runtime-context.js` (threaded, frozen context) → `lib/server-route-wiring.js`
  (34 route mounts) → `lib/server-app-runtime.js` (runtime exports). **28 `routes/*`** thin
  routers + **25 `lib/services/*`** modules (avg **401** lines, one responsibility each). Every
  singleton flows through the context once — no forked state.
- **Frontend:** **83 `public/app/` modules** (`features/*`, `domain/*` pure logic, `core/*`)
  over an `appState` singleton + `appContext` seam (`deps`/`actions`). CSS = 16 bundled partials.
- Implicit global coupling replaced by **explicit dependency injection**. The unit a human or
  agent reasons about dropped from ~14,000 lines to ~400.

## Runtime

Behavior identical (byte-compared per domain in review). Load contract preserved and now
explicit: `app.__oracleRuntime` (8 keys), `app.__automation` (8 keys),
`app.locals.backupExportJobs`, `app.__runtimeContext` — from single service instances.
Middleware/route order preserved exactly. Stateful singletons (oracle cooldown/ledger/budget,
backup jobs, idempotency cache) are single-instanced by construction, which structurally
protects LLM budgets and data integrity. No perf change (out of scope).

## Testability

- **100%** enforced coverage on `lib/**` + `routes/**` (Jest global threshold), **83 suites /
  1,055 tests**; frontend **66 files / 502 tests** at 94/85/94/94; sensors **40 pytest**.
- Pure logic is unit-testable in isolation via injected `fs`/`fetch`/`spawn`/clocks — no real
  I/O, network, or subprocesses in unit tests.
- Coverage can no longer be gamed (a blanket `istanbul ignore` masking ~2k lines was caught and
  the rule stands).
- Contract tests guard whole bug *classes*: seam-registration (silent no-op), global-bridge
  (inline handlers), server-wiring/load contract, and the size/deadcode ratchets.

## Easier for AI coding agents

- **Context fits:** a whole relevant unit (~400–1,100 lines) loads into context; the 13k
  monolith did not, forcing partial/blind edits.
- **Legible blast radius:** dependencies are explicit params, not hidden module globals.
- **Safe autonomy:** 100% coverage + contract tests + blocking gates mean an agent's mistake
  fails loudly in CI. This whole phase *was* fleet-of-agents autopilot; reviews caught real bugs
  each domain (dead onboarding button, implicit-global `const`, single-source drift, coverage
  gaming) before merge.
- **Obvious home for new work:** new endpoint → new `routes/x.js` + `lib/services/x.js`, wired in
  `server-route-wiring.js`, following 25 examples.

## Objective benefits

1. −91% / −92% on the two dominating files; 0 source files over cap; avg service 401 lines.
2. Genuine, enforced 100% backend logic coverage.
3. 0 dead-code findings (was 154); all future dead code is blocking.
4. 4 bug *classes* now permanently guarded by contract tests.
5. CI hardened: `check:design` + smoke blocking; non-blocking visual regression burn-in job.
6. 29 reviewed PRs, zero behavior changes — clean, auditable history.

## Caveats

- `public/index.html` (1,514) stays baselined — declarative markup that can't hit the cap
  without contorting the static single-page serving model (escape-hatch; decision recorded).
- No functional/perf gains (by design); the served JS bundle size is a build concern, not
  addressed here.
- The effort should have been scoped into Phases 1–2 — see the Retrospective in
  `project-fat-suit.md` (routing extraction moved seams, not the logic mass; the baseline
  allowlist masked it).

## Bottom line

From two ~14k-line files no human or agent could hold in their head — with unenforceable
coverage and hidden dead code — to a ~400-line-average, fully dependency-injected, 100%-covered,
contract-guarded module system where behavior is provably unchanged and the safety nets keep it
that way.
