# routes — thin HTTP layer

Each `routes/<domain>.js` exports a router factory, for example `createSensorsRouter(deps)`, and
carries HTTP shape only. Read [`routes/README.md`](README.md) and
[`docs/agent/adding-an-endpoint.md`](../docs/agent/adding-an-endpoint.md) before adding one; the
[backend architecture](../docs/backend-architecture.md) owns mount order and authorization.

## Rules

- A route imports `express` and its own matching `lib/services/<domain>.js` factory only — never
  `server.js`, another route, or a different domain's service. `check:architecture` enforces this.
- Keep middleware order, paths, status codes, and response bodies unchanged when refactoring. Mount
  order is behavior; the machine-auth plane stays first (see the backend architecture).
- Classify every new `METHOD /api/path` in `lib/authorization.js`; the route-inventory contract test
  fails a registration that bypasses the policy table. Decide scope deliberately (terrarium vs
  install-wide) and list install-wide paths in `public/app/core/browser-compatibility.js`.
- Never hard-code a closed terrarium list, and never let an unknown explicit terrarium identifier
  fall back to real default data.

## Where to look

| Concern | Contract | Source | Focused tests |
| --- | --- | --- | --- |
| Auth and sessions | [`docs/features/auth.md`](../docs/features/auth.md) | `routes/auth.js`, `routes/passkey.js`, `routes/invitations.js` | `tests/auth-server.test.js`, `tests/auth-v2-mount.test.js`, `tests/routes-auth*.test.js` |
| Live camera | [`docs/features/live-camera.md`](../docs/features/live-camera.md), [`docs/hardware/camera.md`](../docs/hardware/camera.md) | `routes/camera-live.js` | `tests/camera-live.test.js` |
| Sensors and trends | [`docs/hardware/README.md`](../docs/hardware/README.md) | `routes/sensors.js`, `routes/sensor-trends.js` | `tests/routes-sensors-trends.test.js` |
| Notes and measurements | [`docs/features/resident-notes.md`](../docs/features/resident-notes.md), [`docs/features/resident-lengths.md`](../docs/features/resident-lengths.md) | `routes/resident-notes.js`, `routes/resident-lengths.js` | `tests/routes-resident-notes.test.js`, `tests/routes-resident-lengths.test.js` |
| Backup and restore | [`docs/backup-restore-semantics.md`](../docs/backup-restore-semantics.md) | `routes/backup.js`, `routes/backup/` | `npm run test:backup-restore` |
| Overview and timeline | [`docs/features/overview-timeline.md`](../docs/features/overview-timeline.md) | `routes/overview.js`, `routes/timeline.js` | `tests/routes-timeline.test.js`, `tests/overview-timeline-*.test.js` |
| Timelapse and stabilization | [`docs/features/timelapse-stabilization-runtime.md`](../docs/features/timelapse-stabilization-runtime.md) | `routes/timelapse.js`, `routes/images.js` | `tests/routes-timelapse-stabilization.test.js` |

Run one file: `npx jest tests/<name>.test.js --coverage=false --runInBand`.
