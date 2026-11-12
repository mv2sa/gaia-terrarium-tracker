# lib — domain and service layer

`lib/` holds the app's business logic. `lib/services/<domain>.js` exposes `createDomainService(deps)`;
pure helpers live directly at `lib/*.js`. Read
[`docs/backend-architecture.md`](../docs/backend-architecture.md) before changing either: it owns the
dependency direction, the service-factory pattern, and the module-load contract.

## Non-negotiable rules

- A service imports `lib/*` utilities, never `server.js`, `routes/*`, or another `lib/services/*`
  (get collaborators injected). `scripts/check-architecture.js` enforces this.
- No module-level side effects and no `server.js` globals: inject paths, clocks, `fetch`, and `spawn`
  through `deps` so the logic is testable without real I/O.
- Backend core requires **95%** Jest coverage; reviewed glue retains its separate minimums. Test the public API;
  blanket `/* istanbul ignore */` and baseline grandfathering are forbidden.
- Persisted `*-observations.jsonl` and the resident note/length ledgers are append-only: preserve
  unrelated fields and blank or unparseable lines verbatim. Rewriting tools are dry-run by default,
  atomic, idempotent, and require an explicit apply flag.
- Use generic resident fields (`resident_sighted`, `resident_notes`); never encode one resident or
  species as universal behavior. Sensor history and calibration stay keyed by `(terrarium, label)`.

## Where to look

| Concern | Contract | Source | Focused tests |
| --- | --- | --- | --- |
| Service factories | [`docs/backend-architecture.md`](../docs/backend-architecture.md), [`lib/services/README.md`](services/README.md) | `lib/services/*.js` | `tests/services-*.test.js` |
| Route/server wiring | [`docs/agent/adding-an-endpoint.md`](../docs/agent/adding-an-endpoint.md) | `lib/route-wiring/*.js`, `lib/server-wiring/*.js` | `tests/server-wiring-contract.test.js` |
| Observations, notes, measurements | [`docs/features/resident-notes.md`](../docs/features/resident-notes.md), [`docs/features/resident-lengths.md`](../docs/features/resident-lengths.md) | `lib/observation-*.js`, `lib/resident-note-*.js`, `lib/resident-length-*.js` | `tests/resident-note-*.test.js`, `tests/resident-length-*.test.js` |
| Auth (Local Auth + Better Auth v2) | [`docs/features/auth.md`](../docs/features/auth.md), [`docs/backend-architecture.md`](../docs/backend-architecture.md) | `lib/local-auth*.js`, `lib/auth-v2/*` | `tests/auth-*.test.js`, `tests/auth-v2-*.test.js` |
| Backup, restore, recovery | [`docs/backup-restore-semantics.md`](../docs/backup-restore-semantics.md) | `lib/services/backup.js`, `lib/restore-job/`, `lib/sensor-recovery-runtime/` | `tests/backup-*.test.js`, `tests/restore-*.test.js` |

Run one file: `npx jest tests/<name>.test.js --coverage=false --runInBand`. The full gate is
`npm test` (strict `lib/**` + `routes/**` coverage).
