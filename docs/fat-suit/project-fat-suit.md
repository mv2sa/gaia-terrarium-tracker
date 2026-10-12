# Project Fat Suit — Tracker

Full-codebase audit + phased slim-down for Terrarium Tracker. Break up monoliths, raise
reusability/readability/componentization, and eliminate dead code — **behavior-preserving**,
data-integrity first.

## Current status

- **Phase:** ✅ PROJECT COMPLETE — Phases 0–6 complete. Phase 6 "The Real Slim-down"
  drove **both monoliths under the 1200 hard cap**: `server.js` 13101 → **1148**,
  `public/app.js` 14407 → **1133**. Size baseline now holds only `public/index.html`
  (1514 — deliberate escape-hatch: clean semantic markup, no inline CSS/JS/SVG, can't reach
  the cap without runtime HTML-partial loading that would contort the static single-page
  serving model — flagged for user decision). Knip baseline **emptied** (`findings: []`).
  Delivered as 29 small, individually-reviewed, fleet-parallelized PRs #119–#147.
- **Audit findings:** [`audit.md`](audit.md) — historical Phase 0 baseline.
- **Final report:** [`final-report.md`](final-report.md) — delivered architecture and outcomes.

## Goal

Make the codebase "reasonable" again. Two monoliths dominate: `server.js` (~13.1k lines,
107 routes, flat) and `public/app.js` (~14.4k lines, duplicated via a delegation seam).
End state: thin `server.js` bootstrap with per-domain `express.Router` + `lib/services`
modules; `public/app.js` as thin ES-module orchestration with the duplication removed;
`index.css` split into build-bundled partials; permanent dead-code + file-size gates.

## Decisions (locked in planning Q&A)

| Decision | Status | Notes |
| --- | --- | --- |
| Scope | Decided | Full-codebase audit — JS, CSS, HTML, Python, tests, scripts. |
| server.js strategy | Decided | Route modularization: `express.Router` per domain; `server.js` becomes thin wiring. |
| Coverage gate | Decided | Extend 100% coverage to new modules; pure `lib/services/**` at 100%, `routes/**` via injected-failure tests + justified ignores for unreachable defensive branches. |
| public/app.js | Decided | Flip browser to ES modules; app.js becomes thin orchestration; remove the delegation/duplication seam. |
| Dead code | Decided | Permanent `knip` gate wired into CI + pre-commit (report-only first, blocking in Phase 5). |
| Delivery | Decided | Incremental phased PRs per domain, each green before the next. |
| File-size budget | Decided | Soft ~800 / hard ~1200 lines, ratchet gate with baseline allowlist; tests get a looser cap. |
| Test files | Decided | Split oversized test files too (looser cap); remove duplicated/obsolete tests. |
| CSS/HTML | Decided | Split `index.css` into build-bundled partials (computed-style parity); audit `index.html` for dead markup. |
| `index.html` size | **Decided (Phase 6)** | **Stays in the file-size baseline (~1514 lines); NOT reduced under the 1200 cap.** It is clean semantic single-page markup with no inline CSS/JS/SVG — the only way under the cap is runtime HTML-partial loading (fetch tab fragments + inject), which contorts the static single-file serving model, adds per-partial fetch/loading/error states, and risks breaking the `appState`/`appContext` seam + event-listener bindings that assume elements exist at load. Judged not worth the risk for a declarative markup file (the 1200 cap is a strong signal for *logic*, weak for HTML). Escape-hatch per the approved plan. Revisit only if we accept promoting the visual burn-in to blocking for that PR. |
| Vault location | Decided | `terrarium-tracker/fat-suit/` — this doc + `plan.md` + `audit.md`. |

## Guardrails

- Behavior-preserving; data integrity + animal welfare first (append-only JSONL).
- Green at every step (full jest 100% lib, extended gate, check:design, build:frontend,
  pytest; add dashboard Playwright smoke — `test:visual` today only covers style-guide/login
  and isn't in CI).
- Review through the 7 personas (`.github/copilot-instructions.md`).
- Design-surface changes update `DESIGN.md` + `/style-guide` (check:design).
- Highest-risk domains (backup/restore, demo, uploads) last.

## Phase map

- **Phase 0** — Audit + safety net + tooling. **Runs as a fleet:** Lane A (tooling gates —
  knip report-only + file-size ratchet, wired into husky/CI) ‖ Lane B (audit report +
  middleware-order manifest + route matrix + browser-global inventory + arch doc), then
  converge to the characterization net + dashboard smoke, then the **app factory as its own
  zero-route-move PR**.
- **Phase 1** — Backend: `server.js` → per-domain `routes/` + `lib/services/` (8 PRs, low→high risk).
- **Phase 2** — Frontend: `public/app.js` → real ES modules; bridge globals; lock fetch-wrapper
  contracts; decide asset strategy; per-feature migration behind a rollback switch.
- **Phase 3** — CSS/HTML: split `index.css` into partials (computed-style parity); dead-markup audit. **Complete in PR #117.**
- **Phase 4** — Python + scripts + tests: split `daily_report.py`, audit `sensors/*.py`/scripts,
  split oversized test files, delete obsolete tests.
- **Phase 5** — Wrap-up: flip knip + size gate to blocking; final dead-code sweep; docs. **Complete in PR #118.**
- **Phase 6** — "The Real Slim-down": drive `server.js` + `public/app.js` **under the 1200
  hard cap** and empty the file-size + knip baselines; harden CI (add `check:design`, smoke as
  blocking + a non-blocking visual burn-in job); split remaining oversized test files; finish
  small cleanups. **Complete in PRs #119–#147.** Fleet-parallelized across disjoint tracks
  (backend `lib/services/*` extraction ‖ frontend `public/app/*` extraction ‖ tests/CI/cleanups),
  each PR reviewed before merge. Backend used a threaded runtime-context/composition-root pattern
  (`lib/create-app.js`, `lib/runtime-context.js`, `lib/server-route-wiring.js`, `lib/server-app-runtime.js`)
  with a preserved module-load contract (`app.__oracleRuntime` 8 keys, `app.__automation` 8 keys,
  `app.locals.backupExportJobs`). Frontend used an `appState`/`appContext` seam with a repo-wide
  **seam-registration contract test** (guards the recurring silent-no-op bug class where a module
  calls `call('NAME')` for an unregistered dep). Every service reached genuine 100% `lib/**`
  coverage; reviews caught real bugs each domain (a coverage-gaming blanket `istanbul ignore`, a
  dead onboarding "Generate care sheet" seam no-op, an implicit-global `const` drop, single-source
  drift). `index.html` left baselined via the approved escape-hatch.

## Peer review

- Plan peer-reviewed with **GPT-5.5** (rubber-duck). Key adopted findings: app-factory must be
  a standalone zero-move PR; middleware-order + route + global inventories before extraction;
  `apiMutationGuard` must stay app-level (matches `req.path`); Express-4 async error wrapper;
  100% on routes needs injected-failure tests; `test:visual` scope gap; ESM flip must bridge
  HTML globals + fetch wrapper; CSS parity = computed-style not byte-identity; add rollback +
  `git mv` blame preservation.
- **Phase 0 code review (2026-07-09)** — two parallel read-only reviews (backend/runtime +
  tooling/tests/docs). Verdict: **no code bugs**; scheduler extraction verified
  behavior-preserving; gates + tests meaningful. Two MEDIUM docs-accuracy findings (stale
  scheduler description + line-anchor drift) fixed in **PR #104** (rewrote scheduler section,
  added "anchors are advisory" caveat). Phase 0 approved + merged.

## Merged PRs

- **PR #98** — Phase 0 Lane A: `knip` dead-code gate (report-only, 177 findings baselined) +
  file-size ratchet gate (`check:size`, soft 800/hard 1200, 10 files baselined), wired into
  pre-commit + CI.
- **PR #99** — Phase 0 Lane B: audit report + pre-refactor manifests under `docs/fat-suit/`
  (middleware-order, 98-route inventory, browser-globals + fetch-wrapper contract,
  target-architecture); audit summary mirrored to vault `audit.md`.
- **PR #100** — Phase 0 charnet (backend): route characterization net; 98/98 routes asserted
  (82 pre-existing + 16 newly covered) in `tests/route-characterization.test.js`.
- **PR #101** — Phase 0 charnet (frontend): dashboard critical-tab Playwright smoke
  (`test:smoke`, real Chromium, 5 tabs, asserts no console errors); DESIGN.md updated.
- **PR #102** — Phase 2 prep: `window.fetch` scope contract tests (10 assertions) + asset-strategy
  decision (recommend **native ES modules from public/**) + ESM-migration plan.
- **PR #103** — Phase 0 app factory: scheduler/cron wiring isolated into 100%-covered
  `lib/schedulers.js` (server.js 13101→13036, baseline lowered); `routes/` + `lib/services/`
  scaffolding + `docs/fat-suit/phase1-extraction-guide.md`. Zero route moves.
- **PR #104** — Phase 0 review fixes (docs): corrected stale scheduler description + added
  "anchors are advisory" caveat to the manifests. **Phase 0 approved + merged.**
- **PR #105** — Phase 1A: extracted setup-checks/onboarding/safety/config into
  `routes/*.js` Router factories (server.js 13036→12987); `collectCoverageFrom` extended to
  `routes/**` at 100%. Code-reviewed clean (behavior-preserving, mount order + config
  scope-stripping + safety-before-AI-gate all verified). Route characterization net unchanged.
- **PR #106** — Phase 1B: extracted sensors/sensor-trends/trends (9 routes) into
  `routes/{sensors,sensor-trends,trends}.js` (server.js 12987→12712). Review confirmed
  byte-level equivalence; Pi 503 payloads, trends aggregation, sensor map mutation, and
  terrarium+label history semantics preserved. Demo sensor-history route left in place.
- **PR #107** — Phase 1C: extracted observations/residents/last-sighting/unconfirmed-sightings
  (9 routes; server.js 12712→12145). Highest-risk domain — JSONL delete/edit handlers verified
  **byte-identical** after normalization; multer upload, AI-gate 428, resident-id sanitization,
  and generic-resident convention all preserved. Reviewed clean.
- **PR #108** — Phase 1D: extracted report/report-save/list-reports/generate-report into
  `routes/reports.js` (server.js 12145→12017). Oracle attribution + AI-gate 428 preserved.
- **PR #109** — Phase 1E: extracted oracle/llm/baseline (13 routes; server.js 12017→11622).
  Write-only API-key security verified (no key leak in test route), ledger/cooldown + baseline
  mutation preserved. Reviewed clean.
- **PR #110** — Phase 1F: extracted uploads/images/timelapse (12 routes + static mount;
  server.js 11622→10958). Image path-security guards verbatim, images mounted before public
  static, uploads mount-filter verified correct, multer + AI-gate preserved. Reviewed clean.
- **PR #111** — Phase 1G: extracted auth (5 routes; server.js 10958→10939). Router mounts
  **before** `requireLocalAuth` (verified); cookie/session + exemptions + mutation-guard
  preserved. Reviewed clean.
- **PR #112** — Phase 1H (final/highest-risk): extracted backup/restore/demo (16 routes;
  server.js 10939→10471). Restore data-integrity (dry-run-no-write, symlink guard, atomic
  writes, never-wipe), backup secret-exclusions, app-level 200 MB parser, and demo-before-gate
  all preserved. Code review flagged dropped defensive guards on the restore path; the
  meaningful `Array.isArray` terrarium-array guard was restored to verbatim (justified
  istanbul-ignore) before merge.

## Phase 1 outcome

All 98 backend routes extracted into **21 `routes/*.js` Express Router factories** with the
100% coverage gate extended to `routes/**`. `server.js` reduced from **13101 → 10471** lines.
Every domain was implemented in an isolated worktree, independently **code-reviewed**, and merged
green. The route-characterization net (98/98) stayed unchanged throughout, proving behavior
preservation.

## Phase 2 + 4 (complete)

- **PR #113** — Phase 4a: split `scripts/daily_report.py` (3096 → 224 lines) into a 12-module
  `daily_report_pkg/` package + Python/scripts dead-code sweep. **Review caught a BLOCKER**
  (missing `import re` in rollup.py would crash all rollup reports) + a HIGH (missing `date`
  import); both fixed and guarded by a new runtime smoke test. Merged.
- **PR #114** — Phase 2: flipped the browser frontend to **real ES modules** — `public/app/*` +
  `components.js` converted CJS→ESM, `public/app.js` (14407 → 12683) now imports them (duplication
  seam deleted), `index.html` uses `<script type="module">`, inline globals bridged, frontend
  Jest tests migrated to Vitest (thresholds raised). **Review caught a BLOCKER** (5 error-state
  "retry" CTA globals unbridged → dead buttons); fixed + regression-guarded. Dashboard Playwright
  smoke green (zero console errors). Merged.
- **PR #115** — Phase 4b: split `tests/server.test.js` (9230 lines) into 17 `tests/server/*.test.js`
  files behind a shared harness; test count preserved exactly (322, title-set verified). **Review
  caught a MEDIUM** (`test:backup-restore` fast-path gate silently dropped 21 pattern-matching
  tests incl. atomic-write/restore-preservation); fixed by restoring the file list. Merged.
- **PR #116** — Dead-code front-load: removed true unused code ahead of the capstone so the
  remaining knip findings are the known CommonJS namespace-access false positives to grandfather.
- **PR #117** — Phase 3 CSS split: split `public/index.css` into **16 ordered partials** under
  `public/css/`, bundled by `scripts/build-css.js` while preserving the single served stylesheet.
- **PR #118** — Phase 5 capstone: made `check:deadcode` a blocking knip baseline ratchet,
  finalized the file-size baseline, refreshed gate/architecture docs, and recorded project closure.
- **PRs #119–#147** — Phase 6 "The Real Slim-down" (29 PRs). CI hardening (#119: design+smoke
  blocking, visual burn-in job) + cleanups (#120). Foundations (#121 A0 createApp/runtime-context,
  #122 B0 appState/appContext seam + global-bridge contract test). Backend `server.js` extractions
  to `lib/services/*`: report+obs (#124), remaining-routes (#125), registry+observations (#127),
  sensors+trends (#129), reports+oracle (#130, −1307), uploads+residents+timelapse (#133, −1629),
  backup+demo+diagnostic (#135), setup+safety+config+auth (#137), baseline+care+feedback (#140, −1366),
  oracle-runtime+automation (#142, −1163), then **a-final** (#144: composition-root → `server-route-wiring.js`
  - `server-app-runtime.js`, server.js → **1148**, removed from baseline). Frontend `public/app.js`
  extractions to `public/app/features/*`: report+obs (#124), trends+uploads (#126), settings+residents/care
  (#128), sensors/oracle/diag (#131), detection/last-sighting/backup-restore (#132), terrarium-manager hub
  (#134), UI-primitives+tab-url+timelapse (#136), remaining helpers (#139), app-shell event-listeners
  (#138), then **b-final** (#143: test-import migration + export-block removal + `runtime-context.js`,
  app.js → **1133**, removed from baseline). Tests/CI/cleanups: backend test splits (#123),
  `public-app.vitest.js` split into 12 files (#141), repo-wide **seam-registration contract test** (#145),
  **knip baseline emptied** (#146, 154→0 via named imports + dead-export removal), and a **single-source
  dedupe** of the observation-delete path (#147). Every PR behavior-preserving, individually reviewed,
  gates green.

## Retrospective — why the monoliths survived to Phase 6

Phases 0–5 were declared "complete" with `server.js` still ~10.5k and `public/app.js` ~12.7k —
far from the 1200 goal. Root cause: **progress was tracked by proxy metrics (domains routed,
modules created, gates green) instead of the actual target (lines remaining / baseline entries),
and the size-baseline allowlist let CI stay green while the real work sat undone.** Three
compounding factors:

1. **Modularization was scaffolding, not slim-down.** Phase 1's per-domain `routes/*` and
   Phase 2's ES-module flip extracted the *orchestration seams*, not the *logic mass*. The routers
   were thin glue that **injected the ~440 helper functions still defined inline in `server.js`**
   (`lib/services/` was essentially empty); the frontend modules delegated back into `app.js`. A
   domain could be "done" (router exists) having removed almost no lines.
2. **The baseline masked the gap.** `.filesize-baseline.json` grandfathered both monoliths and only
   blocked *growth*, so "all gates green" was true even at 10k/12k lines. The ratchet — meant as a
   safety device — doubled as a place unfinished work could hide without tripping CI.
3. **The <1200 hard cap only became a real acceptance criterion at Phase 6.** No earlier phase was
   explicitly tasked with *emptying the baseline*; 1200 was aspirational-with-allowlist, not enforced
   for the two big files.

The gap only surfaced on eyeball inspection ("still feels insane") — an acceptance-criteria mismatch
between "structurally modular" and the felt sense of "reasonable." **Lesson: make the real target the
tracked metric (baseline entries → 0, lines-in-file), and treat any baseline/allowlist as debt with a
named owner and a burn-down, never a permanent parking spot.** Phase 6 is where the substantive
extraction (helper *bodies* → `lib/services/*` and `public/app/features/*`, then composition-root
extraction) actually happened — which is why it was, by line count, the largest phase.

## Project complete summary

Project Fat Suit is complete through **Phase 6**. Final outcomes: `server.js` shrank **13101 → 1148** lines (thin bootstrap over `lib/create-app.js` + `lib/server-route-wiring.js` + per-domain `lib/services/*`); `public/app.js` shrank **14407 → 1133** lines and runs as native
ES modules over an `appState`/`appContext` seam; **both monoliths are now under the 1200 hard cap
and removed from the file-size baseline**. The **knip dead-code baseline is empty** (`findings: []`).
`public/index.css` is split into **16 partials**; `scripts/daily_report.py` shrank **3096 → 224**
lines behind `daily_report_pkg/`. The only remaining size-baseline entry is `public/index.html`
(1514 lines) — a deliberate escape-hatch (semantic single-page markup; reducing it further would
require runtime HTML-partial loading that contorts the static serving model). Health gates are
blocking (`check:size`, `check:deadcode`, `check:design`, Jest 100% `lib/**`+`routes/**`, Vitest
frontend thresholds, pytest, smoke) with a non-blocking visual-regression burn-in job in CI.

**Follow-up:** `project-sane-tiger.md` — locks in these gains with CI/quality gates (architecture
boundaries, baseline-freeze, coverage-ignore guard, bundle budget, and a multi-language lint suite
— JS/Python/CSS/HTML) so the codebase can't quietly re-fatten. Planned; invoke by name "Project
Sane Tiger".

## Validation log

- 2026-07-09 **Phase 0 COMPLETE** — all 7 items merged (PRs #98–#103). Integrated master
  verified green: `npm test` = 36 suites / 934 tests, 100% `lib/**` coverage; `npm run check:size`
  passes (server.js baseline 13036); `npm run check:deadcode` report-only; `npm run build:frontend`
  ok. Existing `server.test.js` + new `route-characterization.test.js` cover 98/98 routes;
  dashboard smoke (`test:smoke`) runs real Chromium across 5 tabs.
- 2026-07-09 Phase 0 lanes A+B green (jest + pytest), squash-merged to master.
- 2026-07-10 **Project complete / Phase 5 capstone** — PR #118 opened with blocking knip
  ratchet (154-entry baseline), size baseline verified, docs refreshed, and validation green.
- 2026-07-10 **Phase 6 COMPLETE** — PRs #119–#147 (29 PRs) merged. Integrated master verified
  green: `npm test` = **83 suites / 1055 tests**, 100% `lib/**`+`routes/**` coverage;
  `npm run test:coverage:frontend` = **66 files / 502 tests**, thresholds met (96.05/87.12/96.24/98.02);
  sensor `pytest` = **40 passed**; `check:size` passes (server.js **1148** + app.js **1133** now
  under the cap and off the baseline; only `index.html` remains, escape-hatch); `check:deadcode`
  passes with an **empty** knip baseline; `check:design` + `test:smoke` green. Both monoliths under
  the 1200 hard cap.

## Related documents

- [Fat Suit — Final Report](final-report.md) — headline outcomes and architecture summary.
- [Fat Suit — Phase 0 Audit](audit.md) — historical pre-refactor codebase audit.
- [Project Sane Tiger — Tracker](../projects/project-sane-tiger.md) — CI/quality gates that
  lock in the slim-down (successor project).
- [Project Picasso — Tracker](../projects/project-picasso.md) — design system that built on the
  CSS/HTML partial split (Phase 3).

## Security note

Do not store secrets in this vault. Any credentials pasted during planning are treated as
compromised and must be rotated before use.
