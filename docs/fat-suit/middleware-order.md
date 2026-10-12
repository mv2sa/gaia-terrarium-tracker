# Project Fat Suit Phase 0 — middleware-order manifest (superseded)

> **Superseded / historical.** This Phase 0 manifest documented the middleware ordering contract
> during the route-extraction phases of Project Fat Suit. Subsequent architectural phases and Project
> Ecdysis EX-01 simplified these boundaries (e.g., removing the AI safety acceptance gate and retired
> routes); see [`docs/backend-architecture.md`](../backend-architecture.md) for the current app
> factory and middleware pipeline.

This order is the historical route-extraction contract. Preserve it unless a route factory receives the exact same semantics through explicit mounting tests.

> **Anchors are advisory, not exact.** The `server.js:N` line numbers below are indicative as of
> the Phase 0 baseline and **will drift** as Phase 1 extracts routes and edits `server.js`
> (e.g. PR #103 already shifted them by ~1). Always locate a boundary by its `app.use(...)` /
> method+path / symbol and confirm against the existing route tests — do **not** rely on the exact
> line number. The **ordering and semantics** in this table are what must be preserved.

| Order | Middleware / route boundary | Lines | Must preserve because |
| ---: | --- | ---: | --- |
| 1 | `app.use(cors())` | `server.js:74` | CORS headers are applied before body parsing, mutation guard, auth, API routes, static assets, and SPA fallback. |
| 2 | `app.use('/api/backup/restore', express.json({ limit: '200mb' }))` | `server.js:75` | Restore supports large base64 JSON archives; this path-specific parser must run before the default JSON parser so restore JSON is not rejected at the default limit. |
| 3 | `app.use(express.json())` | `server.js:76` | Populates JSON bodies for auth, terrarium scoping, mutation routes, and every normal JSON API. It must stay before `apiMutationGuard`/`req.tPaths` so those layers can inspect body fields. |
| 4 | `app.use(apiMutationGuard)` | `server.js:77` | Same-origin guard blocks mutating `/api` requests before any route side effect. The guard checks `req.path` (`lib/mutation-guard.js:52`), so if mounted below a router it must either remain app-level or be changed/tested to use `req.originalUrl`. |
| 5 | Restore multipart upload helper declared | `server.js:79-96` | Route-level `parseRestoreArchiveUpload` handles multipart archive uploads after global JSON parsing; it returns 400 for Multer read/size errors before restore logic. |
| 6 | Terrarium scoping middleware sets `req.tPaths` and fails closed | `server.js:99-105` | Uses `explicitTerrariumId()` query/body precedence (`server.js:672-684`), `getTerrariumPaths()` (`server.js:778-792`), and `rejectUnresolvedTerrariumScope()` (`server.js:724-731`). It must run after JSON parsing and before auth/routes so scoped requests cannot silently fall back to the default terrarium. Upload routes re-run scoping after Multer with `rejectUnresolvedTerrariumUpload()` because multipart fields are not available yet (`server.js:736-748`). |
| 7 | Local-auth helpers and exemptions | `server.js:108-144` | `/login`, auth API paths, favicon, and optional style-guide bypass are exempted in `localAuthExempt()` (`server.js:124-129`); API failures return 401 JSON while HTML falls back to `/login` (`server.js:131-144`). |
| 8 | Auth routes before auth gate | `server.js:271-296` | `/login`, `/api/auth/status`, setup/login/logout must remain reachable before `requireLocalAuth`; moving them behind the gate deadlocks first setup/sign-in. |
| 9 | `app.use(requireLocalAuth)` | `server.js:297` | All following API, image, static, style-guide, and catch-all routes require local auth unless `LOCAL_AUTH_ENABLED=0` or the explicit style-guide bypass applies. |
| 10 | Safety acceptance read/write routes *(retired in EX-01)* | `server.js:5345-5355` | Historical pre-gate read/write routes for monitoring-not-veterinary-advice acceptance (retired in EX-01). |
| 11 | Demo fixture routes before safety gate | `server.js:5861-5909` | Demo/status/fixtures/setup-checks are non-generative and intentionally available without the AI acceptance gate. Auth still applies because these routes are after `requireLocalAuth`. |
| 12 | AI safety acceptance gate *(retired in EX-01)* | `server.js:5911-5914` | Historical 428 `SAFETY_ACCEPTANCE_REQUIRED` gate for POST AI-generating routes (retired with the AI runtime in EX-01). |
| 13 | API image routes before public static | `routes/images.js` | `/api/images/timelapse` requires explicit terrarium scope and exact current-registry frame ownership; uploaded/resident images validate filenames, resident ids, slots, and `req.tPaths` before `sendFile`. These must not fall through to `express.static(PUBLIC_DIR)`. |
| 14 | `app.use(express.static(PUBLIC_DIR, { setHeaders }))` | `server.js:12959-12961` | Serves the frontend and applies no-store headers for html/js/css via `setAppShellNoCacheHeaders()` (`server.js:12951-12955`). Must remain after API routes to avoid static shadowing. |
| 15 | `/style-guide` explicit HTML route | `server.js:12963-12967` | Sends `style-guide.html` with no-store headers; auth behavior is controlled by the earlier auth exemption flag. |
| 16 | HTML SPA catch-all | `server.js:12970-12974` | Last route; serves `index.html` for unknown GETs. If mounted earlier it would swallow API/static/image routes and hide 404/validation behavior. |

> **Phase 6 / EX-01 update.** The AI safety-acceptance gate (items 10 and 12) was retired with the
> automated analysis and provider runtime in Project Ecdysis EX-01.

## Timer/scheduler boundary

Schedulers are not middleware but are tightly coupled to route extraction. In PR #103 scheduler wiring
was extracted out of `server.js` into `lib/schedulers.js` (`startSchedulers(deps)`), imported near the top
of `server.js` and invoked only inside the `if (require.main === module)` runtime block. (The daily report
fallback compiler and automation catch-up watchdog were subsequently retired in Project Ecdysis EX-01).
