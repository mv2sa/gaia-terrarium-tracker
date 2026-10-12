# Project Fat Suit Phase 0 — target architecture (superseded)

> **Superseded / historical.** This Phase 0 target architecture document was the planning foundation
> for Project Fat Suit modularization. The router extractions and service architecture described here
> were completed in subsequent phases and later simplified in Project Ecdysis (EX-01); see
> [`docs/backend-architecture.md`](../backend-architecture.md) and
> [`docs/frontend-architecture.md`](../frontend-architecture.md) for current production architecture.
> Modules retired in subsequent milestones are annotated.

## Backend target

- Introduce `createApp({ services, paths, auth, schedulers = false })` as the app-factory boundary. Today `server.js` creates `const app = express()` near the top of the file, registers middleware/routes immediately, and — as of PR #103 — starts schedulers and listens **only** inside `if (require.main === module)` (scheduler wiring already extracted to `lib/schedulers.js`). Split the remaining app construction so tests import an app without timers. *(Line anchors in this doc are advisory and drift as `server.js` changes; locate by symbol/path.)*
- Keep middleware order from `docs/fat-suit/middleware-order.md`: CORS/body parsers/mutation guard/terrarium scoping/auth/safety/static fallback. Mount routers after those gates unless a router owns an equivalent guard.
- Use router factories: `routes/auth.js`, `routes/status.js` *(retired in EX-01)*, `routes/setup-checks.js`, `routes/onboarding.js`, `routes/safety.js` *(retired)*, `routes/backup.js`, `routes/demo.js`, `routes/oracle.js` *(retired in EX-01)*, `routes/config.js`, `routes/observations.js`, `routes/reports.js` *(retired in EX-01)*, `routes/uploads.js`, `routes/residents.js`, `routes/trends.js` *(partitioned)*, `routes/baseline.js`, `routes/care.js` *(retired)*, `routes/timelapse.js`, `routes/terrariums.js`, `routes/sensors.js`, `routes/diagnostic.js`, `routes/images.js`, and `routes/static.js`. Each should export `create<Domain>Router(deps)` and receive filesystem paths/services instead of importing singleton app state.
- Move business logic to `lib/services/<domain>.js`: backup/restore, terrarium registry, observation JSONL edits, report compilation *(retired in EX-01)*, Oracle/provider settings *(retired in EX-01)*, sensor cache/Pi gateway, upload/resident photos, baseline/care targets, timelapse rendering, diagnostic aggregation. Keep existing pure libs (for example `lib/setup-checks.js`, `lib/mutation-guard.js`, `lib/safety-acceptance.js` *(retired)*) as shared dependencies.
- Timers/watchdogs belong outside routers. As of PR #103 `startSchedulers()` is **already extracted** to `lib/schedulers.js` (daily sensor sync, daily report fallback, and automation catch-up watchdog — the latter two retired in EX-01), invoked behind the `require.main === module` runtime entry so route tests do not start cron. Keep future schedulers there rather than reintroducing them inline in `server.js`.

## Frontend target

- Replace the delegation seam in `public/app.js:1-52` with a thin `app.js` bootstrap that imports real modules from `public/app/*`, wires DOM events, bridges required globals, and initializes state.
- Delete inline browser copies only after parity tests prove each module in the duplication map has equivalent browser behavior. Existing single-sourced modules already cover domains/features/core under `public/app/domain/*`, `public/app/features/*`, and `public/app/features/core/*`.
- Bridge inline globals during the migration: assign the 8 inline-handler functions from `docs/fat-suit/browser-globals.md` to `window`, then remove inline handlers in favor of delegated `[data-action]` handlers using `public/app/core/events.js` (`public/app.js:1233-1246`, `public/app/core/events.js:4-49`).
- Asset-serving options:
  1. **Native modules from `public/`**: change `public/index.html` script tags (`public/index.html:1513-1516`) to `<script type="module" src="app.js">`; simplest during refactor, no bundling required, but module paths remain public API.
  2. **Bundled `dist/`**: use Vite entry `public/app/module-entry.js` (`vite.config.mjs:9`) and serve hashed assets from `dist`; better cacheability, but requires Express static/cache policy changes and deployment copy steps.
  3. **Hybrid**: native modules in dev/tests, bundled in production. Requires tests for both asset roots.
- Replace the global `window.fetch` terrarium wrapper (`public/app.js:1208-1213`) with an imported API client after contract tests cover terrarium query injection, demo exclusions, backup/terrarium passthrough, and already-scoped URLs.

## CSS target

- Partition `public/index.css` by stable cascade order: tokens/reset/base (`public/index.css:1-199`), ambient/header/layout/sidebar/buttons/forms (`public/index.css:200-1314`), tabs/report/timeline/upload/lightbox/toast (`public/index.css:1315-3457`), trends/settings/timelapse/reports workspace (`public/index.css:3458-5985`), onboarding/diagnostic/style-guide/utilities (`public/index.css:5986-6587`).
- Keep design-token semantics from `.github/copilot-instructions.md` and `DESIGN.md`; do not create one-off button styles.
- Bundle partitioned CSS at build time in the same order and run computed-style parity checks/screenshots against key surfaces (`/`, `/style-guide`, report cards, settings, modals, onboarding) before deleting the monolith.
- Use dead-selector candidates from `audit.md` only as cleanup input after browser-global/HTML handler migration, because some selectors may be preserved for generated markup or style-guide coverage.
