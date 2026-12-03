# Source navigation

Find the authoritative contract for a domain, the code that actually wires it today, and the focused
check that proves a change. Read [`docs/README.md`](../README.md) for routing, and
[`backend-architecture.md`](../backend-architecture.md) /
[`frontend-architecture.md`](../frontend-architecture.md) for the layer rules. This page only points;
it is not an exhaustive code map.

## Domain rows

| Domain | Authoritative contract | Current source and wiring | Focused check |
| --- | --- | --- | --- |
| Auth, sessions, passkeys | [`features/auth.md`](../features/auth.md), [`gate-ladder.md`](gate-ladder.md) | `routes/auth.js`, `routes/passkey.js`, `routes/invitations.js`; `lib/services/auth.js`; `lib/auth-v2/*` mounted by `lib/auth-v2/auth-v2-mount.js` | `npx jest tests/auth-server.test.js tests/auth-v2-mount.test.js --coverage=false --runInBand` |
| Camera live view | [`features/live-camera.md`](../features/live-camera.md), [`hardware/camera.md`](../hardware/camera.md) | `routes/camera-live.js`, `lib/route-wiring/camera-live-routes.js`, `lib/reolink-client.js` | `npx jest tests/camera-live.test.js --coverage=false --runInBand` |
| Sensors and trends | [`hardware/README.md`](../hardware/README.md), [`operations/sensor-operational-audit.md`](../operations/sensor-operational-audit.md) | `routes/sensors.js`, `routes/sensor-trends.js`; `lib/services/sensors.js`; `lib/trend-window.js` | `npx jest tests/sensor-report-telemetry.test.js tests/routes-sensors-trends.test.js --coverage=false --runInBand` |
| Resident notes | [`features/resident-notes.md`](../features/resident-notes.md) | `routes/resident-notes.js`; `lib/resident-note-ledger.js`, `lib/services/resident-notes.js` | `npx jest tests/resident-note-ledger.test.js tests/routes-resident-notes.test.js --coverage=false --runInBand` |
| Resident measurements | [`features/resident-lengths.md`](../features/resident-lengths.md) | `routes/resident-lengths.js`; `lib/resident-length-ledger.js`, `lib/services/resident-lengths.js` | `npx jest tests/resident-length-ledger.test.js tests/routes-resident-lengths.test.js --coverage=false --runInBand` |
| Overview and timeline | [`features/overview-timeline.md`](../features/overview-timeline.md) | `routes/overview.js`, `routes/timeline.js`; `lib/overview-timeline-*.js`, `lib/timeline-*.js`; `public/app/features/overview/`, `public/app/features/timeline/` | `npx jest tests/overview-timeline-composition.test.js tests/routes-timeline.test.js --coverage=false --runInBand` |
| Backup, restore, recovery | [`backup-restore-semantics.md`](../backup-restore-semantics.md) | `routes/backup.js`, `lib/services/backup.js`, `lib/restore-job/`, `lib/sensor-recovery-runtime/` | `npm run test:backup-restore` |
| Timelapse and stabilization | [`features/timelapse-stabilization-runtime.md`](../features/timelapse-stabilization-runtime.md), [`features/timelapse-media-quality.md`](../features/timelapse-media-quality.md) | `routes/timelapse.js`; `lib/services/timelapse.js`; `vision/timelapse_stabilization*.py` | `npx jest tests/timelapse-stabilization-integration.test.js --coverage=false --runInBand` and `npm run test:vision` |
| Uploads and media | [`features/uploads.md`](../features/uploads.md) | `routes/uploads.js`, `routes/images.js`; `lib/media-*.js` | `npx jest tests/routes-uploads-images.test.js --coverage=false --runInBand` |
| Residents, care, weights | [`features/resident-weights.md`](../features/resident-weights.md), [`features/bioactive.md`](../features/bioactive.md) | `routes/residents.js`, `routes/resident-weights.js`; `lib/services/care.js`, `lib/services/resident-weights.js` | `npx jest tests/routes-resident-weights.test.js --coverage=false --runInBand` |
| Reports and Data Report | [`features/reports-workspace.md`](../features/reports-workspace.md), [`features/reports-latest-snapshot.md`](../features/reports-latest-snapshot.md) | `public/app/features/reports/`; `routes/diagnostic.js`, `lib/services/diagnostic.js`, `lib/report-*.js` | `npx jest tests/routes-reports.test.js tests/report-latest-store.test.js --coverage=false --runInBand` |
| Keeper AI on-demand review | [`features/keeper-ai-review.md`](../features/keeper-ai-review.md) | `public/app/features/keeper-ai/`; `routes/keeper-ai.js`, `lib/services/keeper-ai.js`, `lib/keeper-ai/` | `npx jest tests/keeper-ai-grounding-*.test.js tests/keeper-ai-setup-recovery.test.js --coverage=false --runInBand` |
| Runtime lifecycle and startup diagnostics | [`backend-architecture.md`](../backend-architecture.md) | `server.js`; `lib/runtime-process.js`, `lib/runtime-lifecycle.js`, `lib/runtime-initialization-diagnostic.js` | `npx jest tests/runtime-initialization-diagnostic.test.js tests/runtime-registration.test.js tests/server-shutdown-production.test.js --coverage=false --runInBand` |
| Repository gates and wiring | [`backend-architecture.md`](../backend-architecture.md#gates-all-blocking-run-before-handoff), [`gate-ladder.md`](gate-ladder.md) | `scripts/local-ci/command-manifest.js`, `scripts/check-*.js`, `lib/route-wiring/*`, `lib/server-wiring/*` | `npm run check:server-wiring`, then `npm run ci:all` |

## Generated output vs editable source

`public/app.js` is the editable native ES-module bootstrap/orchestrator, not a generated bundle;
Vite builds it (and its imports) into `dist/frontend/`, which is not committed. The committed
generated artifacts below come from committed, editable sources.

| Generated (do not hand-edit) | Editable source | Builder |
| --- | --- | --- |
| `public/index.html` | `public/html/*.html` fragments | `scripts/build-html.js` |
| `public/index.css` | `public/css/*.css` partials | `scripts/build-css.js` |
| `public/assets/brand/*.svg`, `public/favicon*.png`, `public/favicon.svg`, `lib/generated/gaia-inline-mark.js` | `brand/gaia/*.svg` canonical sources | `scripts/build-brand-assets.js` |
| `dist/frontend/*` (not committed) | `public/app.js`, `public/app/**`, `public/components.js` | Vite (`npm run build:frontend`) |

## Retired runtimes and current Keeper review

- **Retired (automated AI care/report runtime and learned resident detection):** the LLM
  provider-routing runtime (Oracle), the learned computer-vision runtime (Mind Eye, release 2.2.0 /
  EX-01), the AI execution gate, and provider-driven report schedulers. Local image-quality checks and
  timelapse stabilization remain as image-processing tools; they infer nothing about health. `app.__oracleRuntime` and
  `app.__automation` must be absent, not empty compatibility stubs. See the
  [backend architecture module-load contract](../backend-architecture.md).
- **Current:** deterministic Reports plus optional, explicitly requested bounded Gemini review
  ([Keeper AI](../features/keeper-ai-review.md), [tracker](../projects/project-keeper-ai.md)). The
  frame-evidence CV branch remains retired; manual review does not restore automated care or CV.
