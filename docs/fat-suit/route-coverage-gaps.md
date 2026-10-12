# Project Fat Suit Phase 0 — route coverage gaps (superseded)

> **Superseded / historical.** This Phase 0 cross-reference is a historical delivery artifact that
> predates Project Ecdysis (EX-01 retired automated analysis, report generation, catch-up, and
> the Oracle runtime). Routes marked as retired are historical records, not current contracts;
> see [`docs/backend-architecture.md`](../backend-architecture.md) for current architecture.

Cross-reference of `docs/fat-suit/route-inventory.md` against `tests/server.test.js`, with the Phase 0 characterization additions in `tests/route-characterization.test.js`.

- Route handlers inventoried: **98**
- Already characterized in `tests/server.test.js`: **82**
- Newly characterized in `tests/route-characterization.test.js`: **16**
- Remaining uncovered inventory routes: **0**

## auth

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/login` | Newly covered | `tests/route-characterization.test.js` |
| GET | `/api/auth/status` | Newly covered | `tests/route-characterization.test.js` |
| POST | `/api/auth/setup` | Newly covered | `tests/route-characterization.test.js` |
| POST | `/api/auth/login` | Newly covered | `tests/route-characterization.test.js` |
| POST | `/api/auth/logout` | Newly covered | `tests/route-characterization.test.js` |

## status (retired)

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/ai-status` *(retired)* | Already covered | `tests/server.test.js` |
| GET | `/api/agy-status` *(retired)* | Newly covered | `tests/route-characterization.test.js` |

## setup-checks

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/setup-checks` | Already covered | `tests/server.test.js` |
| POST | `/api/setup-checks/retest` | Already covered | `tests/server.test.js` |

## onboarding

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/onboarding-checklist` | Already covered | `tests/server.test.js` |
| POST | `/api/onboarding-checklist/ack` | Already covered | `tests/server.test.js` |

## safety (retired)

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/safety/acceptance` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/safety/acceptance` *(retired)* | Already covered | `tests/server.test.js` |

## backup

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| POST | `/api/backup/export/jobs` | Already covered | `tests/server.test.js` |
| GET | `/api/backup/export/jobs/:id` | Already covered | `tests/server.test.js` |
| GET | `/api/backup/export/jobs/:id/download` | Already covered | `tests/server.test.js` |
| GET | `/api/backup/export` | Already covered | `tests/server.test.js` |
| POST | `/api/backup/restore/dry-run` | Already covered | `tests/server.test.js` |
| POST | `/api/backup/restore/apply` | Already covered | `tests/server.test.js` |

## diagnostics-bundle

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| POST | `/api/diagnostics/bundle` | Already covered | `tests/server.test.js` |

## demo

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/demo/status` | Already covered | `tests/server.test.js` |
| POST | `/api/demo/provision` | Already covered | `tests/server.test.js` |
| POST | `/api/demo/reset` | Already covered | `tests/server.test.js` |
| DELETE | `/api/demo` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/fixtures` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/terrariums` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/baseline` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/observations` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/sensors/history` | Already covered | `tests/server.test.js` |
| GET | `/api/demo/setup-checks` | Already covered | `tests/server.test.js` |

## config

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/config` | Already covered | `tests/server.test.js` |
| POST | `/api/config` | Already covered | `tests/server.test.js` |

## observations

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/observations` | Already covered | `tests/server.test.js` |
| GET | `/api/caretaker-note` | Already covered | `tests/server.test.js` |
| POST | `/api/caretaker-note` | Already covered | `tests/server.test.js` |
| POST | `/api/observations/delete` | Already covered | `tests/server.test.js` |
| POST | `/api/observation/edit` | Already covered | `tests/server.test.js` |
| POST | `/api/observation/reanalyze` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/analyze-latest` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/feedback` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/feedback/batch` *(retired)* | Newly covered | `tests/route-characterization.test.js` |

## report (retired)

> **Retired.** Report generation and catch-up routes were retired in Project Ecdysis EX-01; `/api/context-dump` migrated to diagnostics.

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/report` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/report/save` *(retired)* | Already covered | `tests/server.test.js` |
| GET | `/api/suggest-photo` *(retired)* | Already covered | `tests/server.test.js` |
| GET | `/api/last-sighting` *(retired)* | Newly covered | `tests/route-characterization.test.js` |
| GET | `/api/list-reports` *(retired)* | Already covered | `tests/server.test.js` |
| GET | `/api/unconfirmed-sightings` *(retired)* | Already covered | `tests/server.test.js` |
| GET | `/api/context-dump` *(migrated)* | Already covered | `tests/server.test.js` |
| POST | `/api/generate-report` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/catch-up` *(retired)* | Already covered | `tests/server.test.js` |

## uploads-residents

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| POST | `/api/upload` | Already covered | `tests/server.test.js` |
| POST | `/api/residents/:residentId/photo` | Already covered | `tests/server.test.js` |
| POST | `/api/residents/:residentId/photo/score` *(retired)* | Already covered | `tests/server.test.js` |
| DELETE | `/api/residents/:residentId/photo` | Already covered | `tests/server.test.js` |
| GET | `/api/uploads` | Newly covered | `tests/route-characterization.test.js` |
| POST | `/api/uploads/score` *(retired)* | Already covered | `tests/server.test.js` |

## trends

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/trends` | Already covered | `tests/server.test.js` |
| GET | `/api/environment-events` | Already covered | `tests/server.test.js` |

## baseline-care

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/baseline` | Already covered | `tests/server.test.js` |
| GET | `/api/baseline/export` | Newly covered | `tests/route-characterization.test.js` |
| POST | `/api/baseline/reconcile` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/baseline/reconciliation/accept` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/baseline` | Already covered | `tests/server.test.js` |
| POST | `/api/care-sheet/generate` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/environment-targets/generate` *(retired)* | Already covered | `tests/server.test.js` |
| POST | `/api/care-profile-targets/generate` *(retired)* | Already covered | `tests/server.test.js` |

## timelapse

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/timelapse-candidates` | Already covered | `tests/server.test.js` |
| GET | `/api/timelapse-candidates/ffmpeg-list` | Newly covered | `tests/route-characterization.test.js` |
| GET | `/api/timelapse/render-status` | Already covered | `tests/server.test.js` |
| POST | `/api/timelapse/render` | Already covered | `tests/server.test.js` |
| GET | `/timelapse.mp4` | Already covered | `tests/server.test.js` |

## terrariums

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/terrariums` | Already covered | `tests/server.test.js` |
| POST | `/api/terrariums` | Already covered | `tests/server.test.js` |
| PATCH | `/api/terrariums/:id` | Already covered | `tests/server.test.js` |
| DELETE | `/api/terrariums/:id` | Already covered | `tests/server.test.js` |

## sensors

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/sensors/latest` | Already covered | `tests/server.test.js` |
| GET | `/api/sensors/map` | Already covered | `tests/server.test.js` |
| PUT | `/api/sensors/map` | Already covered | `tests/server.test.js` |
| GET | `/api/sensors/scan` | Already covered | `tests/server.test.js` |
| POST | `/api/sensors/history/exists` | Already covered | `tests/server.test.js` |
| GET | `/api/sensors/history` | Already covered | `tests/server.test.js` |
| GET | `/api/sensor-trends` | Already covered | `tests/server.test.js` |

## diagnostic

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| POST | `/api/diagnostic` | Newly covered | `tests/route-characterization.test.js` |
| GET | `/api/diagnostic` | Newly covered | `tests/route-characterization.test.js` |
| GET | `/api/diagnostic/:id` | Newly covered | `tests/route-characterization.test.js` |
| DELETE | `/api/diagnostic/:id` | Newly covered | `tests/route-characterization.test.js` |

## images

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/api/images/uploaded/:filename` | Already covered | `tests/server.test.js` |

## static-html

| METHOD | PATH | Coverage | Test source |
| --- | --- | --- | --- |
| GET | `/style-guide` | Already covered | `tests/server.test.js` |
| GET | `*` | Newly covered | `tests/route-characterization.test.js` |
