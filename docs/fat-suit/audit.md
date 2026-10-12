# Project Fat Suit Phase 0 Lane B — full-codebase audit

> [!IMPORTANT]
> This is a historical audit document recording the pre-refactor state of the monoliths (before Project Fat Suit).
> Line numbers, file sizes, and structures documented here refer to the historical code before the modularization.
> For the current architecture, see [backend-architecture.md](../backend-architecture.md) and [frontend-architecture.md](../frontend-architecture.md).

Scope: documentation-only audit of `<audit-dir>` on branch `chore/fat-suit-p0-audit-manifests`; no application code/config/test/package files were changed.

## Headline findings

- Route handlers inventoried: **98** `app.get/post/put/delete/patch` handlers in `server.js` (`server.js:271`, `server.js:12970`).
- Browser global surfaces found: **10** total (**8** inline-handler globals plus **2** other direct `window.*` compatibility assignments) (`public/index.html:211`, `public/app.js:932`, `public/app.js:6640`).
- Biggest files: `public/app.js` **14,407** lines, `server.js` **13,101**, `tests/server.test.js` **9,230**, `public/index.css` **6,587**, `tests/public-app.test.js` **4,001**, `scripts/daily_report.py` **3,096**, `public/index.html` **1,516**.
- Highest-risk Phase 1 extractions are the domains that rewrite append-only JSONL or restore data: observations/report generation, uploads/resident photos, baseline/care profile, backup restore, sensor map/history, terrarium registry, and Oracle/AI generation gates.
- Dead-code candidates are **candidates only**: do not delete in Phase 0. Confidence counts in this audit: **4 high**, **3 medium**, **5 low**; Lane A's knip/static tooling should confirm JS/npm findings before deletion.

## Proposed Phase 1 domain order

1. Static/image/style-guide shell routes.
2. Read-only setup/status routes (`ai-status`, setup checks, onboarding read, safety read).
3. Demo fixture routes.
4. Backup export and diagnostics bundle.
5. Oracle provider/settings routes.
6. Config routes.
7. Report/archive/context read routes.
8. Trends/environment-event read routes.
9. Timelapse candidate/status routes, then render mutation.
10. Sensors latest/history/trends, then sensor-map mutation.
11. Observations/caretaker-note/feedback mutations.
12. Uploads and resident-photo mutations.
13. Baseline/care-sheet/environment-target generation.
14. Terrarium registry create/rename/delete.
15. Diagnostic/AI generation/catch-up routes after safety/auth/scoping tests are locked.

## Large-file inventory

Every source file with extension `.js`, `.mjs`, `.css`, `.html`, or `.py` is listed below, sorted by line count. Proposed split boundaries are only filled for files over 800 lines.

| Lines | File | Proposed split/decomposition boundary |
| ---: | --- | --- |
| 14407 | `public/app.js` | Replace with thin bootstrap: state/bootstrap (1-1250), switcher/tabs/settings orchestration (1251-5300), report/observation/upload renderers (5301-8236), settings/baseline/trends/timelapse/diagnostic feature modules (8237-13936), startup/module exports (13937-14407). Use existing public/app/* modules as first extraction targets. |
| 13101 | `server.js` | Split by app factory + domain routers: bootstrap/imports & middleware (1-330), terrarium/path/data helpers (331-1208), Oracle/runtime helpers (1209-4883), setup/onboarding/safety/backup/demo/oracle/config routes (4882-6654), observation/report/upload/resident routes (6657-10887), baseline/care/timelapse/terrarium/sensor/diagnostic/image/static routes (10890-12974), schedulers/listen/test exports (12978-13101). |
| 9230 | `tests/server.test.js` | Split by backend domain: auth/mutation/setup/backup/demo/oracle/config/observations/uploads/baseline/timelapse/terrariums/sensors/diagnostic/images, keeping shared app/test fixture factory. |
| 6587 | `public/index.css` | Partition into tokens/reset/background/header/layout/nav/buttons/forms, report/timeline/upload/lightbox/toast/trends/settings/timelapse/onboarding/diagnostic/style-guide feature sheets, then bundle in stable order with computed-style parity. |
| 4001 | `tests/public-app.test.js` | Split around app.js seams: delegation/export contract, oracle/settings helpers, observations/actions, report/photo picker, trends/chart helpers, browser globals. |
| 3096 | `scripts/daily_report.py` | Split into package modules: IO/sanitizers, prompt bridge, observation/evidence validation, deterministic prose, rollup report generation, photo/timelapse selection, CLI entry. |
| 1853 | `tests/scripts.test.js` | Split by script under test: backfill caretaker insights, care profile target backfill, migration, oracle prompt bridge, catch_up, daily_report integration. |
| 1516 | `public/index.html` | Split into durable app shell plus feature partials/templates: header/sidebar, reports, observations/uploads/trends, settings subpages, onboarding modal; remove inline handlers during ESM migration. |
| 1457 | `tests/diagnostic-lib.test.js` | Split by library responsibility: diagnostic parsing/rendering, behavior stats, sensor stats, trend helpers, safety redaction. |
| 1344 | `tests/oracle-foundation.test.js` | Split by Oracle subsystem: model registry, provider settings, fuel/ledger, queue/work queue, provider adapters, vision payload. |
| 755 | `tests/archive-helper.test.js` | — |
| 700 | `sensors/test_sensors.py` | — |
| 691 | `tests/oracle-runtime.test.js` | — |
| 686 | `tests/unit.test.js` | — |
| 565 | `tests/diagnostic-api.test.js` | — |
| 523 | `public/style-guide.html` | — |
| 493 | `scripts/oracle_prompt.js` | — |
| 492 | `lib/archive-helper.js` | — |
| 478 | `lib/llm/oracle-ledger.js` | — |
| 425 | `lib/environment-events.js` | — |
| 415 | `lib/behavior-stats.js` | — |
| 398 | `lib/sensor-stats.js` | — |
| 390 | `lib/observation-trends.js` | — |
| 378 | `sensors/sensor_daemon.py` | — |
| 358 | `public/app/features/trend-comparison.js` | — |
| 353 | `tests/setup-checks.test.js` | — |
| 312 | `tests/components.test.js` | — |
| 311 | `catch_up.js` | — |
| 310 | `tests/backup-export.test.js` | — |
| 306 | `lib/local-auth.js` | — |
| 296 | `lib/setup-checks.js` | — |
| 284 | `scripts/backfill-care-profile-targets.js` | — |
| 281 | `lib/backup-export.js` | — |
| 273 | `sensors/sensor_api.py` | — |
| 267 | `public/components.js` | — |
| 264 | `tests/restore-preview.test.js` | — |
| 259 | `tests/frontend/sensor-assignment.vitest.js` | — |
| 258 | `lib/llm/provider-settings.js` | — |
| 251 | `public/app/domain/care-reconciliation.js` | — |
| 238 | `tests/local-auth.test.js` | — |
| 237 | `tests/frontend/report-photo-picker.vitest.js` | — |
| 224 | `lib/llm/oracle-fuel.js` | — |
| 222 | `lib/sensor-trends.js` | — |
| 221 | `public/app/features/report-photo-picker.js` | — |
| 221 | `lib/llm/oracle.js` | — |
| 216 | `public/app/features/environmental-event-overlays.js` | — |
| 203 | `lib/restore-preview.js` | — |
| 201 | `lib/safety-language.js` | — |
| 200 | `tests/frontend/diagnostic-report.vitest.js` | — |
| 195 | `lib/llm/model-registry.js` | — |
| 193 | `public/app/domain/chart-options.js` | — |
| 192 | `tests/settings-basking-visibility.test.js` | — |
| 191 | `tests/frontend/events-router.vitest.js` | — |
| 188 | `tests/auth-server.test.js` | — |
| 186 | `tests/pi-fetch.test.js` | — |
| 186 | `lib/diagnostic.js` | — |
| 182 | `lib/upload-delete-manager.js` | — |
| 180 | `lib/llm/vision-payload.js` | — |
| 178 | `tests/mutation-guard.test.js` | — |
| 158 | `tests/frontend/environmental-event-overlays.vitest.js` | — |
| 145 | `tests/frontend/chart-options.vitest.js` | — |
| 142 | `lib/demo-fixtures.js` | — |
| 140 | `public/app/domain/sensor-assignment.js` | — |
| 140 | `lib/onboarding-checklist.js` | — |
| 137 | `tests/frontend/care-reconciliation.vitest.js` | — |
| 136 | `tests/frontend/trend-comparison.vitest.js` | — |
| 134 | `tests/diagnostics-redaction.test.js` | — |
| 134 | `lib/llm/oracle-work-queue.js` | — |
| 132 | `public/app/features/diagnostic-report.js` | — |
| 132 | `public/app/features/data-protection.js` | — |
| 130 | `public/app/features/observation-actions.js` | — |
| 128 | `scripts/backfill-caretaker-insights.js` | — |
| 125 | `tests/frontend/sensor-trend-insights.vitest.js` | — |
| 123 | `scripts/check-design-drift.js` | — |
| 120 | `lib/pi-fetch.js` | — |
| 119 | `tests/smtp-config.test.js` | — |
| 117 | `tests/frontend/target-bands.vitest.js` | — |
| 111 | `tests/onboarding-checklist.test.js` | — |
| 111 | `lib/photo-awards.js` | — |
| 110 | `tests/frontend/tab-url-state.vitest.js` | — |
| 110 | `public/app/features/core/tab-url-state.js` | — |
| 110 | `public/app/domain/schedule-time.js` | — |
| 107 | `tests/capability-intent.test.js` | — |
| 106 | `public/app/features/observation-identity.js` | — |
| 103 | `tests/diagnostics-bundle.test.js` | — |
| 100 | `tests/frontend/observation-actions.vitest.js` | — |
| 99 | `tests/auth-bootstrap.test.js` | — |
| 96 | `public/app/domain/dirty-tracking.js` | — |
| 96 | `lib/safety-acceptance.js` | — |
| 95 | `lib/demo-workspace.js` | — |
| 93 | `tests/frontend/environment-targets.vitest.js` | — |
| 92 | `tests/auth-data-protection.test.js` | — |
| 92 | `lib/resident-reference-score.js` | — |
| 89 | `tests/frontend/setup-validation.vitest.js` | — |
| 89 | `tests/frontend/dirty-tracking.vitest.js` | — |
| 88 | `tests/caretaker-insights.test.js` | — |
| 87 | `lib/llm/providers/openai-compatible.js` | — |
| 86 | `lib/mutation-guard.js` | — |
| 86 | `lib/diagnostics-redaction.js` | — |
| 84 | `public/app/domain/temperature.js` | — |
| 83 | `lib/smtp-config.js` | — |
| 82 | `tests/safety-acceptance.test.js` | — |
| 81 | `tests/frontend/data-protection.vitest.js` | — |
| 80 | `tests/safety-language.test.js` | — |
| 78 | `tests/frontend/observation-identity.vitest.js` | — |
| 78 | `public/app/domain/target-bands.js` | — |
| 78 | `lib/diagnostics-bundle.js` | — |
| 76 | `lib/llm/providers/gemini.js` | — |
| 75 | `public/app/features/setup-validation.js` | — |
| 74 | `public/app/features/sensor-trend-insights.js` | — |
| 72 | `tests/demo-fixtures.test.js` | — |
| 71 | `tests/legacy-path-correction.test.js` | — |
| 71 | `lib/legacy-path-correction.js` | — |
| 71 | `lib/caretaker-insights.js` | — |
| 71 | `lib/auth-bootstrap.js` | — |
| 70 | `tests/visual/style-guide.spec.js` | — |
| 69 | `lib/llm/oracle-queue.js` | — |
| 69 | `lib/capability-intent.js` | — |
| 68 | `tests/frontend/schedule-time.vitest.js` | — |
| 67 | `sensors/sensor_config.py` | — |
| 66 | `tests/visual/login-layout.spec.js` | — |
| 66 | `tests/frontend/temperature.vitest.js` | — |
| 66 | `lib/demo-mode.js` | — |
| 66 | `lib/auth-data-protection.js` | — |
| 65 | `public/app/features/core/timelapse.js` | — |
| 62 | `tests/demo-workspace.test.js` | — |
| 59 | `tests/demo-mode.test.js` | — |
| 58 | `scripts/migrate-environment-events.js` | — |
| 55 | `public/app/module-entry.js` | — |
| 53 | `tests/frontend/timelapse.vitest.js` | — |
| 53 | `tests/frontend/onboarding.vitest.js` | — |
| 53 | `public/app/domain/environment-targets.js` | — |
| 51 | `public/app/features/core/onboarding.js` | — |
| 51 | `public/app/core/events.js` | — |
| 49 | `lib/llm/providers/legacy-cli.js` | — |
| 48 | `public/app/features/core/lightbox.js` | — |
| 47 | `tests/frontend/lightbox.vitest.js` | — |
| 46 | `tests/frontend/module-smoke.vitest.js` | — |
| 33 | `tests/frontend/modal-focus.vitest.js` | — |
| 28 | `playwright.config.js` | — |
| 21 | `public/app/features/core/modal-focus.js` | — |
| 19 | `vitest.config.mjs` | — |
| 14 | `tests/frontend/safety-language.vitest.js` | — |
| 13 | `vite.config.mjs` | — |
| 6 | `public/app/domain/safety-language.js` | — |
| 3 | `public/app/core/module-smoke.js` | — |

## Duplication map: `public/app.js` delegation seam

The guarded CommonJS seam is documented in `public/app.js:1-6`, `public/app.js:22-37`, and `public/app.js:39-52`. In the browser, `require`/`module` do not exist, so inline copies still run; under Jest/CommonJS, wrappers delegate to the single-sourced modules. Phase 2 should bridge globals, flip to ES modules, then delete the inline copies once tests prove parity.

| Guarded module | Require line | Single-sourced module | Inline browser copy / wrapper in `public/app.js` | Phase 2 de-dup target |
| --- | ---: | --- | --- | --- |
| `__domain.temperature` | `public/app.js:9` | `public/app/domain/temperature.js:9-74` | `public/app.js:10746-10828` | Temperature unit conversion/display wrappers. |
| `__domain.environmentTargets` | `public/app.js:10` | `public/app/domain/environment-targets.js:7-47` | `public/app.js:9739-9744`, `public/app.js:12489-12508` | Target numeric normalization and range validation. |
| `__domain.scheduleTime` | `public/app.js:11` | `public/app/domain/schedule-time.js:7-100` | `public/app.js:9905-9939`, `public/app.js:12524-12591` | Clock/duration parsing and schedule entry normalization. |
| `__domain.sensorAssignment` | `public/app.js:12` | `public/app/domain/sensor-assignment.js:16-128` | `public/app.js:4931-5141` | Sensor assignment scan/body/conflict helpers. |
| `__domain.reportPhotoPicker` | `public/app.js:13` | `public/app/features/report-photo-picker.js:1-208` | `public/app.js:541-574`, `public/app.js:6106-6112`, `public/app.js:6596-6600`, `public/app.js:8187-8194`, `public/app.js:13743-13913` | Award chips, camera-unavailable markup, picker candidates, report labels. |
| `__domain.chartOptions` | `public/app.js:14` | `public/app/domain/chart-options.js:13-181` | `public/app.js:10829-10939`, `public/app.js:12238-12294` | Chart font/tooltips/axis/sensor chart options. |
| `__domain.targetBands` | `public/app.js:15` | `public/app/domain/target-bands.js:15-72` | `public/app.js:12756-12800` | Lighting window/day label/temperature/humidity target bands. |
| `__domain.dirtyTracking` | `public/app.js:16` | `public/app/domain/dirty-tracking.js:25-90` | `public/app.js:105-169` | Canonicalization and dirty-tracker fallback. |
| `__domain.careReconciliation` | `public/app.js:17` | `public/app/domain/care-reconciliation.js:1-238` | `public/app.js:8782-8953` | Care reconciliation formatting/status helpers. |
| `__domain.safetyLanguage` | `public/app.js:18` | `public/app/domain/safety-language.js:1-6`, `lib/safety-language.js:1-201` | `public/app.js:661-676` | Safety/confidence labels; public module proxies shared lib. |
| `__features.observationIdentity` | `public/app.js:29` | `public/app/features/observation-identity.js:1-95` | `public/app.js:7436-7452`, `public/app.js:8153-8234` | Observation date/bucket/path/key/anchor helpers. |
| `__features.observationActions` | `public/app.js:30` | `public/app/features/observation-actions.js:9-115` | `public/app.js:7199-7407`, `public/app.js:7876-8041` | Feedback/delete/edit/reanalyze request and list-update helpers. |
| `__features.diagnosticReport` | `public/app.js:31` | `public/app/features/diagnostic-report.js:1-125` | `public/app.js:11085-11198` | Markdown-lite, badges, diagnostic report/history/state HTML. |
| `__features.sensorTrendInsights` | `public/app.js:33` | `public/app/features/sensor-trend-insights.js:12-69` | `public/app.js:12221-12224`, `public/app.js:12889-12917` | Sensor trend labels and target summaries. |
| `__features.environmentalEventOverlays` | `public/app.js:34` | `public/app/features/environmental-event-overlays.js:1-204` | `public/app.js:12457-12857` | Schedule/environment overlay event math and summary rows. |
| `__features.trendComparison` | `public/app.js:35` | `public/app/features/trend-comparison.js:1-335` | `public/app.js:10309-10727`, `public/app.js:11718` | Date windows, comparison requests, lookup keys, datasets. |
| `__features.setupValidation` | `public/app.js:36` | `public/app/features/setup-validation.js:3-69` | `public/app.js:4710-4834` | Setup status classes/labels and setup validation HTML. |
| `__features.dataProtection` | `public/app.js:37` | `public/app/features/data-protection.js:1-125` | `public/app.js:5178-5265` | Backup path/byte/status/exclusion/restore-preview formatting. |
| `__core.tabUrlState` | `public/app.js:47` | `public/app/features/core/tab-url-state.js:1-98` | `public/app.js:350-359`, `public/app.js:1998-2016`, `public/app.js:13594-13675` | Tab/settings/terrarium/date URL state resolution and sync. |
| `__core.timelapse` | `public/app.js:48` | `public/app/features/core/timelapse.js:1-59` | `public/app.js:13351-13438` | Timelapse size/date/cache-bust/meta helpers. |
| `__core.onboarding` | `public/app.js:49` | `public/app/features/core/onboarding.js:1-43` | `public/app.js:4067`, `public/app.js:4153-4189` | Onboarding dirty check, step clamping, validation, status text. |
| `__core.lightbox` | `public/app.js:50` | `public/app/features/core/lightbox.js:1-42` | `public/app.js:956-959`, `public/app.js:8129-8145` | Lightbox detection cache and history-state contract. |
| `__core.modalFocus` | `public/app.js:51` | `public/app/features/core/modal-focus.js:1-19` | `public/app.js:4131`, `public/app.js:11345` | Modal focus-trap next-target helper. |
| `__core.events` | `public/app.js:52` | `public/app/core/events.js:4-49` | `public/app.js:1233-1246` | Delegated `[data-action]` router / compatibility helper seam. |

## Dead-code candidates (do not delete in Phase 0)

| Confidence | Category | Candidate + evidence | Citations |
| --- | --- | --- | --- |
| High | Dead CSS selector candidate | `.save-config-btn` has definitions but no repository-wide non-CSS hit in this audit; likely replaced by `.btn primary/secondary` classes. | `public/index.css:1231`, `public/index.css:1239` |
| High | Dead CSS/report header candidate | Old report-header controls (`.reports-header-panel`, `.cadence-selector`, `#btn-recompile-selected-report`) only appeared in CSS during grep; current report controls live in `public/index.html` compile form. | `public/index.css:1433`, `public/index.css:1443`, `public/index.css:1467`, `public/index.html:235-252` |
| High | Unused Python helper candidate | `resident_feedback_types()` has no call-site hit beyond its own definition in `scripts/daily_report.py`. | `scripts/daily_report.py:429` |
| High | Unused Python helper candidate | `has_review_language()` has no call-site hit beyond its own definition in `scripts/daily_report.py`. | `scripts/daily_report.py:1053` |
| Medium | Dead CSS upload/dropzone family | `.upload-form`, `.file-drop-zone`, `.drop-emoji`, `.drop-text`, `.file-hidden-input`, `.file-preview-container` were CSS-only hits; current upload UI uses button-triggered file input. | `public/index.css:1245`, `public/index.css:1251`, `public/index.html:306-314`, `public/app.js:1220-1221` |
| Medium | Dead CSS animation class | `.obs-card-new` is documented as for injected upload results but grep found no producer adding the class. | `public/index.css:2328`, `public/index.css:2340` |
| Medium | Dead CSS button alias | `.btn-secondary-sm` appears only in the CSS grouping; markup uses `class="btn secondary btn-sm"` instead. | `public/index.css:4816`, `public/index.html:1120`, `public/index.html:1492` |
| Low | Possibly orphan HTML status id | `#server-status` is rendered as a static online dot; no app.js updater was found, so it may be decorative or stale. | `public/index.html:43` |
| Low | Possibly orphan HTML wrapper id | `#compile-date-group` is an id on a wrapper div; no app/css reference was found, but the child `#compile-date` is used. | `public/index.html:247`, `public/app.js:1296`, `public/app.js:2323` |
| Low | Possibly orphan HTML wrapper id | `#llm-mode-row` is an id on the AI model row; no app/css reference was found, but `#llm-mode` is used. | `public/index.html:592`, `public/app.js:2096`, `public/app.js:5655-5656` |
| Low | Legacy API alias | `/api/agy-status` aliases `/api/ai-status`; the browser fetches `/api/ai-status`, while docs still mention the legacy alias, so keep until compatibility policy is decided. | `server.js:4882`, `server.js:4883`, `public/app.js:5725`, `docs/troubleshooting/ai-status.md:6` |
| Low | Unreferenced export surface (not dead logic) | `lib/behavior-stats.js` exports constants mainly used internally and by tests; production import from server uses `aggregateBehavior`, so trim exports only after tests/consumers are checked. | `lib/behavior-stats.js:20-25`, `lib/behavior-stats.js:390-414`, `server.js:844-853` |

### Files that appear unimported

No high-confidence unimported source file candidate was found in this manual pass. Examples that look suspicious at first are actually wired: `public/app/module-entry.js` is the Vite Rollup input (`vite.config.mjs:7-10`), `lib/capability-intent.js` is imported by setup checks (`lib/setup-checks.js:3-5`), `lib/demo-mode.js` is imported by demo fixtures (`lib/demo-fixtures.js:1-3`), and `sensors/sensor_config.py` is imported by the FastAPI sensor service (`sensors/sensor_api.py:12-18`). Lane A's knip/static tooling should still confirm the full JS graph.

### Unused npm dependency candidates

No high-confidence unused production dependency candidate was found by this manual pass. Runtime deps have direct import evidence: `express`, `cors`, `multer`, and `node-cron` in `server.js:1-4`; `archiver` and `yauzl` in `lib/archive-helper.js:20-21`; `jsonc-parser` in `lib/legacy-path-correction.js:3`. Dev deps map to configured commands/configs in `package.json:5-20`, `playwright.config.js:1-2`, `vite.config.mjs:1`, and `vitest.config.mjs:1`. Lane A's knip run should still be authoritative.

### HTML/template candidates

`public/index.html` has inline handlers but no `<template>` tags were found; dynamic templates are mostly string builders in `public/app.js` (for example detection overlay button `public/app.js:929`, sensor rows `public/app.js:4994`, and diagnostic retry `public/app.js:11202`). Candidate orphan ids are listed above; do not remove them until accessibility references and tests are checked.

## Per-domain risk rating and Phase 1 extraction order

| Order | Domain | Risk | Why | Current server.js lines | Target |
| ---: | --- | --- | --- | --- | --- |
| 1 | Static/images/style-guide | Low | Mostly read-only `sendFile`/static serving; auth/scoping ordering matters. | `server.js:12914-12974` | `routes/static.js`, `routes/images.js` |
| 2 | AI/setup/status reads | Low | Read-only status/setup snapshots; live provider check can spend one AI call when `check=true`. | `server.js:4882-4883`, `server.js:5125-5132` | `routes/status.js`, `routes/setup-checks.js` |
| 3 | Demo fixtures/workspace | Low-Medium | Fixture reads are safe; provision/reset/delete mutate demo workspace only. | `server.js:5861-5909` | `routes/demo.js` |
| 4 | Backup export + diagnostics bundle | Medium | Exports/diagnostics are read-like but zip large data and redact paths; restore is higher risk. | `server.js:5509-5589`, `server.js:5824-5859` | `routes/backup.js`, `routes/diagnostics-bundle.js` |
| 5 | Oracle provider/settings | Medium-High | Stores provider keys/settings, runs external model tests, and updates config recommendations. | `server.js:6336-6654` | `routes/oracle.js` |
| 6 | Config | Medium | Per-terrarium config writes and scoping must not leak across terrariums. | `server.js:6512-6522` | `routes/config.js` |
| 7 | Reports/archive/context reads | Medium | Mostly read-only JSON/report rendering, but media URLs and cadence/date validation are broad. | `server.js:7093-7961` | `routes/reports.js` |
| 8 | Trends/environment events | Medium | Read-only telemetry aggregation; date/range and sensor/baseline assumptions affect keeper decisions. | `server.js:10812-10887` | `routes/trends.js` |
| 9 | Timelapse | Medium-High | Candidate/status reads are safe; render spawns ffmpeg and writes public video artifacts. | `server.js:11688-12097` | `routes/timelapse.js` |
| 10 | Sensors | High | Live Pi passthrough plus local cache reads/writes; sensor map mutation can merge/purge label-keyed history. | `server.js:12372-12746` | `routes/sensors.js` |
| 11 | Observations/caretaker/feedback | High | Mutates append-only observation JSONL, feedback records, and report regeneration side effects. | `server.js:6657-7090`, `server.js:10541-10620` | `routes/observations.js` |
| 12 | Uploads/resident photos | High | Accepts files, moves/deletes images, writes observations, scores photos with AI. | `server.js:8419-8715`, `server.js:10624-10775` | `routes/uploads.js`, `routes/residents.js` |
| 13 | Baseline/care-profile | High | Writes baseline JSON/TXT, appends configuration-change observations, and runs care/target generation. | `server.js:10890-11687` | `routes/baseline.js`, `routes/care.js` |
| 14 | Terrarium registry | High | Creates/renames/deletes registry entries and per-terrarium storage manifests. | `server.js:12099-12369` | `routes/terrariums.js` |
| 15 | Backup restore + diagnostic/AI generation/catch-up | Very High | Restores archive files, runs AI diagnostics/catch-up/report generation, and can touch many days/files. | `server.js:5589-5822`, `server.js:8718-9364`, `server.js:12747-12876` | `routes/backup-restore.js`, `routes/diagnostic.js`, `routes/automation.js` |
