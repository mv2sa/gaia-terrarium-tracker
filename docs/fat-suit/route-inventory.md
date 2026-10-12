# Project Fat Suit Phase 0 — route inventory (superseded)

> **Superseded / historical.** This Phase 0 inventory is a historical delivery artifact that
> predates Project Ecdysis (EX-01 retired automated analysis, report generation, catch-up, and
> the Oracle runtime). Route line anchors and retired routes listed below are recorded history,
> not a current contract; see [`docs/backend-architecture.md`](../backend-architecture.md) for
> current architecture. Retired routes and domains are annotated.

Total route handlers inventoried: **98** from `server.js` (`server.js:271` through `server.js:12970`). Auth gate placement is documented in `server.js:297`; terrarium scoping middleware in `server.js:99-105`; AI safety gate in `server.js:5911-5914`.

Table columns are intentionally compact. Error mappings include route-local statuses plus cross-cutting 401 auth, 403 mutation guard, and 428 AI safety gate where applicable.

> **Line anchors are advisory.** The `server.js:N` values are indicative as of the Phase 0
> baseline and **drift** as Phase 1 extracts routes (PR #103 already shifted them by ~1). Locate
> each route by its **METHOD + PATH** and the existing route tests, not by the exact line number.

## auth

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/login` | `server.js:271` | 200 | none | none in handler | Exempt/pre-gate | n/a (global JSON inert) | No (global/exempt) | `routes/auth.js` |
| GET | `/api/auth/status` | `server.js:272` | 200 | none | none in handler | Exempt/pre-gate | n/a (global JSON inert) | No (global/exempt) | `routes/auth.js` |
| POST | `/api/auth/setup` | `server.js:282` | 200 | JSON setup token + username/email/password (service validates) | 403 cross-origin mutation guard | Exempt/pre-gate | default `express.json()` | No (global/exempt) | `routes/auth.js` |
| POST | `/api/auth/login` | `server.js:287` | 200 | JSON email/username + password | 403 cross-origin mutation guard | Exempt/pre-gate | default `express.json()` | No (global/exempt) | `routes/auth.js` |
| POST | `/api/auth/logout` | `server.js:292` | 200 | none | 403 cross-origin mutation guard | Exempt/pre-gate | default `express.json()` | No (global/exempt) | `routes/auth.js` |

## status (retired)

> **Retired.** Both `/api/ai-status` and `/api/agy-status` were retired with the AI runtime in Project Ecdysis EX-01.

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/ai-status` *(retired)* | `server.js:4882` | 200 | optional query `check=true` | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/status.js` |
| GET | `/api/agy-status` *(retired)* | `server.js:4883` | 200 | legacy alias; optional query `check=true` | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/status.js` |

## setup-checks

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/setup-checks` | `server.js:5125` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Guard applies by path; handler mostly global | `routes/setup-checks.js` |
| POST | `/api/setup-checks/retest` | `server.js:5291` | 200 | none | 401 auth required, 403 cross-origin mutation guard, 429 rate/cooldown | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/setup-checks.js` |

## onboarding

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/onboarding-checklist` | `server.js:5312` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Guard applies by path; handler mostly global | `routes/onboarding.js` |
| POST | `/api/onboarding-checklist/ack` | `server.js:5322` | 200 | JSON `{ itemId }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Guard applies by path; handler mostly global | `routes/onboarding.js` |

## safety (retired)

> **Retired.** Both `/api/safety/acceptance` endpoints and the AI safety gate were retired in Project Ecdysis EX-01.

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/safety/acceptance` *(retired)* | `server.js:5345` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Guard applies by path; handler mostly global | `routes/safety.js` |
| POST | `/api/safety/acceptance` *(retired)* | `server.js:5349` | 200 | none | 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Guard applies by path; handler mostly global | `routes/safety.js` |

## backup

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/backup/export/jobs` | `server.js:5509` | 202 | none | 401 auth required, 403 cross-origin mutation guard, 409 conflict/busy | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/backup.js` |
| GET | `/api/backup/export/jobs/:id` | `server.js:5526` | 200 | param `id` | 401 auth required, 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/backup.js` |
| GET | `/api/backup/export/jobs/:id/download` | `server.js:5535` | 200 | param `id` | 401 auth required, 404 not found, 409 conflict/busy | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/backup.js` |
| GET | `/api/backup/export` | `server.js:5558` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/backup.js` |
| POST | `/api/backup/restore/dry-run` | `server.js:5589` | 200 | multipart `archive` or JSON `{ archiveBase64 }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | 200MB JSON + multipart archive | No (global/exempt) | `routes/backup.js` |
| POST | `/api/backup/restore/apply` | `server.js:5758` | 200 | multipart/JSON archive plus `{ mode, legacyPathRewrites? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 409 conflict/busy, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | 200MB JSON + multipart archive | No (global/exempt) | `routes/backup.js` |

## diagnostics-bundle

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/diagnostics/bundle` | `server.js:5824` | 200 | JSON `{ feedbackNote? }` | 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Guard applies by path; handler mostly global | `routes/diagnostics-bundle.js` |

## demo

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/demo/status` | `server.js:5861` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| POST | `/api/demo/provision` | `server.js:5865` | 201 | none | 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/demo.js` |
| POST | `/api/demo/reset` | `server.js:5869` | 200 | none | 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/demo.js` |
| DELETE | `/api/demo` | `server.js:5873` | 200 | none | 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/fixtures` | `server.js:5877` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/terrariums` | `server.js:5881` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/baseline` | `server.js:5885` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/observations` | `server.js:5889` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/sensors/history` | `server.js:5893` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |
| GET | `/api/demo/setup-checks` | `server.js:5897` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/demo.js` |

## config

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/config` | `server.js:6512` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/config.js` |
| POST | `/api/config` | `server.js:6516` | 200 | JSON config updates; strips `terrarium`, `terrariumId`, `tPaths` | 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/config.js` |

## observations

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/observations` | `server.js:6657` | 200 | query `{ date }` | 400 validation/bad request, 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| GET | `/api/caretaker-note` | `server.js:6731` | 200 | query `{ date }` | 400 validation/bad request, 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/caretaker-note` | `server.js:6764` | 200 | JSON `{ date, note, actions? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 428 safety acceptance required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/observations/delete` | `server.js:6823` | 200 | JSON `{ image, datetime? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/observation/edit` | `server.js:6841` | 200 | JSON `{ date?, image, datetime?, summary?, narrative?, resident_sighted? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/observation/reanalyze` *(retired)* | `server.js:6938` | 200 | JSON `{ date?, image }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 428 safety acceptance required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/analyze-latest` *(retired)* | `server.js:8718` | 200 | none | 401 auth required, 403 cross-origin mutation guard, 404 not found, 428 safety acceptance required, 500 server error, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/feedback` *(retired)* | `server.js:10541` | 200 | JSON `{ imagePath, feedbackType, residentId?, correctResidentId?, note? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |
| POST | `/api/feedback/batch` *(retired)* | `server.js:10598` | 200 | JSON `{ images, feedbackType }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/observations.js` |

## report (retired)

> **Retired.** Report generation, compilation, and catch-up routes were retired in Project Ecdysis EX-01. `/api/context-dump` was migrated to diagnostics.

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/report` *(retired)* | `server.js:7093` | 200 | query `{ date, cadence? }` | 400 validation/bad request, 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| POST | `/api/report/save` *(retired)* | `server.js:7114` | 200 | JSON `{ date, cadence?, sections }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| GET | `/api/suggest-photo` *(retired)* | `server.js:7143` | 200 | query `{ date, cadence? }` | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| GET | `/api/last-sighting` *(retired)* | `server.js:7263` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| GET | `/api/list-reports` *(retired)* | `server.js:7301` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| GET | `/api/unconfirmed-sightings` *(retired)* | `server.js:7346` | 200 | query `{ limit? }` | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| GET | `/api/context-dump` *(migrated)* | `server.js:7961` | 200 | query `{ timeframe, baseline, stats, logs, sightings, reports, telemetry }` | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/diagnostic.js` |
| POST | `/api/generate-report` *(retired)* | `server.js:8811` | 200 | JSON `{ date, cadence?, photo_override?, source? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 428 safety acceptance required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |
| POST | `/api/catch-up` *(retired)* | `server.js:9345` | 200 | JSON `{ date? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 428 safety acceptance required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/reports.js` |

## uploads-residents

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/upload` | `server.js:8419` | 200 | multipart photo field + optional body `lastModified` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 428 safety acceptance required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | multipart `uploadSinglePhoto` | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |
| POST | `/api/residents/:residentId/photo` | `server.js:8542` | 200 | param `residentId`; query/body `slot`; multipart photo | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | multipart `uploadSinglePhoto` | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |
| POST | `/api/residents/:residentId/photo/score` *(retired)* | `server.js:8623` | 200 | param `residentId`; query/body `slot` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 409 conflict/busy, 428 safety acceptance required, 500 server error, 502 provider/upstream failure | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |
| DELETE | `/api/residents/:residentId/photo` | `server.js:8678` | 200 | param `residentId`; query/body `slot`; deletes resident reference photo | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |
| GET | `/api/uploads` | `server.js:10624` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |
| POST | `/api/uploads/score` *(retired)* | `server.js:10708` | 200 | JSON `{ image }` | 401 auth required, 403 cross-origin mutation guard, 428 safety acceptance required | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/uploads.js + routes/residents.js` |

## trends

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/trends` | `server.js:10812` | 200 | query `{ range?, date?, start?, end? }` | 400 validation/bad request, 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/trends.js` |
| GET | `/api/environment-events` | `server.js:10869` | 200 | query `{ range?, date? }` | 400 validation/bad request, 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/trends.js` |

## baseline-care

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/baseline` | `server.js:10890` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| GET | `/api/baseline/export` | `server.js:11148` | 200 | none | 401 auth required, 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| POST | `/api/baseline/reconcile` *(retired)* | `server.js:11157` | 200 | whole baseline JSON object | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Guard applies by path; handler mostly global | `routes/baseline.js + routes/care.js` |
| POST | `/api/baseline/reconciliation/accept` *(retired)* | `server.js:11177` | 200 | JSON `{ parameter, acceptance_key, accepted? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| POST | `/api/baseline` | `server.js:11214` | 200 | whole baseline JSON object | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| POST | `/api/care-sheet/generate` *(retired)* | `server.js:11294` | 200 | JSON `{ species, resident? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 422 error, 428 safety acceptance required, 500 server error, 503 Pi/AI unavailable, 504 AI timeout | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| POST | `/api/environment-targets/generate` *(retired)* | `server.js:11387` | 200 | JSON `{ species, resident?, care_sheet? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 422 error, 428 safety acceptance required, 500 server error, 503 Pi/AI unavailable, 504 AI timeout | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |
| POST | `/api/care-profile-targets/generate` *(retired)* | `server.js:11432` | 200 | JSON `{ species, resident?, care_sheet? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 422 error, 428 safety acceptance required, 500 server error, 503 Pi/AI unavailable, 504 AI timeout | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/baseline.js + routes/care.js` |

## timelapse

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/timelapse-candidates` | `server.js:11688` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/timelapse.js` |
| GET | `/api/timelapse-candidates/ffmpeg-list` | `server.js:11699` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/timelapse.js` |
| GET | `/api/timelapse/render-status` | `server.js:11882` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/timelapse.js` |
| POST | `/api/timelapse/render` | `server.js:11905` | 200 | JSON `{ mode?, output?, downscaleHd?, crossfade?, darkEnabled?, blurEnabled?, fogEnabled?, blurThreshold?, darkThreshold?, condensationThreshold?, startDate/startTime?, endDate/endTime?, skipBlurry? (deprecated) }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 409 conflict/busy | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/timelapse.js` |
| GET | `/timelapse.mp4` | `server.js:12089` | 200 | none | 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/timelapse.js` |

## terrariums

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/terrariums` | `server.js:12099` | 200 | none | 401 auth required, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/terrariums.js` |
| POST | `/api/terrariums` | `server.js:12121` | 201 | JSON `{ id?, name, icon?, theme?, resident?, species?, cameraPrefix? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 409 conflict/busy, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/terrariums.js` |
| PATCH | `/api/terrariums/:id` | `server.js:12258` | 200 | param `id`; PATCH `{ name?, icon?, theme?, hasCamera?, hasSensors?, cameraPrefix? }`; DELETE none | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/terrariums.js` |
| DELETE | `/api/terrariums/:id` | `server.js:12314` | 200 | param `id`; no body | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 404 not found, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/terrariums.js` |

## sensors

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/sensors/latest` | `server.js:12372` | 200 | none | 401 auth required, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/sensors.js` |
| GET | `/api/sensors/map` | `server.js:12388` | 200 | none | 401 auth required, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/sensors.js` |
| PUT | `/api/sensors/map` | `server.js:12397` | 200 | Pi sensor map JSON `{ probes?, purge? }` | 401 auth required, 403 cross-origin mutation guard, 500 server error, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/sensors.js` |
| GET | `/api/sensors/scan` | `server.js:12470` | 200 | none | 401 auth required, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | No (global/exempt) | `routes/sensors.js` |
| POST | `/api/sensors/history/exists` | `server.js:12481` | 200 | JSON passed to Pi history existence check | 401 auth required, 403 cross-origin mutation guard, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | No (global/exempt) | `routes/sensors.js` |
| GET | `/api/sensors/history` | `server.js:12491` | 200 | query `{ date }` | 400 validation/bad request, 401 auth required, 500 server error, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/sensors.js` |
| GET | `/api/sensor-trends` | `server.js:12627` | 200 | query `{ range?, start?, end? }` | 401 auth required, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/sensors.js` |

## diagnostic

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| POST | `/api/diagnostic` | `server.js:12747` | 200 | JSON `{ windowDays? }` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard, 428 safety acceptance required, 503 Pi/AI unavailable | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/diagnostic.js` |
| GET | `/api/diagnostic` | `server.js:12879` | 200 | none | 401 auth required | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/diagnostic.js` |
| GET | `/api/diagnostic/:id` | `server.js:12894` | 200 | param `id` | 400 validation/bad request, 401 auth required, 404 not found, 500 server error | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/diagnostic.js` |
| DELETE | `/api/diagnostic/:id` | `server.js:12904` | 200 | param `id` | 400 validation/bad request, 401 auth required, 403 cross-origin mutation guard | Auth required (unless LOCAL_AUTH_ENABLED=0) | default `express.json()` | Yes (`req.tPaths` / fail-closed) | `routes/diagnostic.js` |

## images

Note: real timelapse images are served by the ownership-aware
`GET /api/images/timelapse/*` handler in `routes/images.js`; it requires explicit
terrarium scope and does not fall through to public static. It is documented in
`middleware-order.md` and is not counted in the historical 98
`app.get/post/put/delete/patch` handlers.

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/api/images/uploaded/:filename` | `server.js:12916` | 200 | param `filename` | 400 validation/bad request, 401 auth required, 404 not found | Auth required (unless LOCAL_AUTH_ENABLED=0) | n/a (global JSON inert) | Yes (`req.tPaths` / fail-closed) | `routes/images.js` |

## static-html

| METHOD | PATH | server.js line | success status | request body/params shape | error responses/status mappings | auth required? | body parser | multi-terrarium scoping | target domain |
| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| GET | `/style-guide` | `server.js:12963` | 200 | none | none in handler | Auth required; style-guide bypass only when configured | n/a (global JSON inert) | No (global/exempt) | `routes/static.js` |
| GET | `*` | `server.js:12970` | 200 | none | none in handler | Auth required; style-guide bypass only when configured | n/a (global JSON inert) | No (global/exempt) | `routes/static.js` |
