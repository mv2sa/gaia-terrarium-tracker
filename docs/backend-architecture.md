# Backend architecture

Companion to [`frontend-architecture.md`](frontend-architecture.md). Read this before adding or
refactoring backend code. It defines dependency direction, module boundaries, runtime contracts,
and the patterns that keep `server.js` a thin bootstrap. Historical extraction evidence lives in
the [Fat Suit tracker](fat-suit/project-fat-suit.md).

## The layers (dependency direction points downward)

```text
server.js                     ← thin entry: build services, compose, gate listen()
  │
  ├─ lib/create-app.js         ← Express app factory (middleware chain, no routes)
  ├─ lib/runtime-context.js    ← createRuntimeContext(): frozen bag threading paths/state/
  │                              services/middleware/routers/schedulers + mount callbacks
  ├─ lib/server-wiring/*.js    ← one cohesive service-construction group per file (plus a pure
  │                              wireServerRoutes() dependency-bag builder), called from
  │                              server.js at its original call-site position (composition root)
  ├─ lib/server-route-wiring.js  ← wireServerRoutes(): delegates cohesive route mounts to
  │                              lib/route-wiring/*.js, in the same fixed order (composition root)
  ├─ lib/route-wiring/*.js     ← one cohesive route/service-mount group per file, invoked from
  │                              wireServerRoutes() (composition root)
  ├─ lib/server-app-runtime.js   ← createServerRuntimeApp(): app.__runtimeContext and
  │                              app.locals wiring (the module-load contract surface)
  │
  ├─ routes/*.js               ← thin express.Router per domain (HTTP shape only)
  │     └─ lib/services/<same-domain>.js   (its OWN service factory; injected or self-built)
  │
  └─ lib/services/*.js         ← business logic factories: createXService(deps) → { fn, … }
        └─ lib/*.js            ← pure helpers/utilities (path-safety, atomic-write, …)
```

**Rule of thumb:** logic flows *up* through injection (deps handed in), never *down* through
imports. A service never reaches back to `server.js` or a route; a route never reaches into
another domain.

## Module boundaries (the rules `check:architecture` should enforce)

`scripts/check-architecture.js` enforces the dependency boundaries and composition-root allowlist.

| Layer | MAY import | MUST NOT import |
| --- | --- | --- |
| `lib/services/*.js` | `lib/*` non-service utilities (`fs`/`path`/`crypto` via params preferred) | `server.js`, `routes/*`, **another `lib/services/*`** (get it injected instead) |
| `routes/*.js` | `express`, its **own** matching `lib/services/<same-name>` factory, shared route helpers | `server.js`, **another route**, a **non-matching** domain's service |
| `lib/*.js` (non-service utils) | other `lib/*` utilities | `server.js`, `routes/*`, `lib/services/*` |
| **Composition root** — `server.js`, `lib/create-app.js`, `lib/server-route-wiring.js`, `lib/server-app-runtime.js`, most of `lib/route-wiring/*.js`, most of `lib/server-wiring/*.js` (see [Composition-root map](#composition-root-map) for the plain-utility exceptions) | anything (that's their job) | — |
| Frontend `public/app/features/*` | its own submodules, `public/app/domain/*`, the seam | **another feature's internals** (talk through `appContext`) |
| Frontend `public/app/domain/*` | nothing app-specific (pure logic) | DOM, `appState`, features |

Current facts that anchor these rules: `lib/services/*` import **0** other services and **0**
`server.js`/`routes`; each `routes/X.js` imports only `lib/services/X`; only the composition-root
files listed above are allowed to wire everything.

## Composition-root map

Composition-root files may wire domains, but each extracted file owns one cohesive construction or
mount group and preserves the original execution order. `scripts/check-architecture.js` defines
the authoritative `COMPOSITION_ROOT` set. Pure builders that do not access services stay ordinary `lib/*` utilities.

`lib/route-wiring/*.js` — extracted from `lib/server-route-wiring.js`; each exports one
`mountXRoutes(deps, registerApp)` (or equivalent) function that `wireServerRoutes()` calls at the
route's original mount position:

| File | Exports | Mounts |
| --- | --- | --- |
| `arcadia-route-deps.js` | `createArcadiaRouteDeps` | Demo/Arcadia-scoped route dependency bundle (plain `lib/*` utility — not in `COMPOSITION_ROOT`) |
| `backup-diagnostics-routes.js` | `mountBackupDiagnosticsRoutes` | Backup/restore + diagnostics routes |
| `camera-live-routes.js` | `mountCameraLiveRoutes` | Live camera snapshot proxy route (Project Iris) |
| `demo-config-routes.js` | `mountDemoConfigRoutes` | Demo lifecycle + configuration routes |
| `media-care-routes.js` | `mountMediaCareRoutes`, `createImagesRouterMount` | Timelapse/images + care routes |
| `observation-intake-routes.js` | `mountObservationIntakeRoutes` | Raw camera history and caretaker notes |
| `overview-timeline-routes.js` | `mountOverviewTimelineRoutes` | Overview/Timeline services, scoped media routes and disposable read-model lifecycle |
| `passkey-reauth-wiring.js` | `createPasskeyReauthRouter` | Authenticated passkey re-auth composition for Owner operations |
| `residents-media-routes.js` | `mountResidentsMediaRoutes` | Resident photos, uploads and Data Report |
| `setup-safety-routes.js` | `mountSetupSafetyRoutes` | Setup validation and onboarding (legacy filename) |
| `terrarium-sensor-routes.js` | `mountTerrariumSensorRoutes` | Terrarium registry + sensor routes |
| `uploads-mount.js` | `createUploadsRouterMountFactory` | Upload router mount (photos/timelapse ingestion) |
| `machine-routes.js` | `mountMachineRoutes` | Isolated sensor machine-auth plane |
| `protected-resident-profile-routes.js` | `mountProtectedResidentProfileRoutes` | Protected resident profile operations |
| `passkey-registration-wiring.js`, `passkey-signin-wiring.js` | `createPasskeyRegistrationRouter`, `createPasskeySigninRouter` | Gated passkey ceremonies |

`lib/server-wiring/*.js` — extracted service factories called from `server.js` at their original
construction sites. One file, `route-wiring-deps.js`, is a pure **dependency-bag
builder** instead: it takes already-constructed service groups and explicit runtime paths/state,
then assembles the nested shape `wireServerRoutes()` expects. It does not construct services or
reach back into `server.js`:

| File | Exports | Builds |
| --- | --- | --- |
| `runtime-constants.js` | `createRuntimeConstants` | Path/env-derived constants requiring explicit NOTES_DIR (pure factory; also a plain `lib/*` utility, not in `COMPOSITION_ROOT`) |
| `route-wiring-deps.js` | `buildRouteWiringDeps` | The `wireServerRoutes()` dependency bag, reshaped from already-built service groups (pure builder; self-requires only plain `lib/*` utilities, never `lib/services/*` — plain `lib/*` utility, not in `COMPOSITION_ROOT`) |
| `care-baseline-config-group.js` | `createCareBaselineConfigGroup` | Manual care, baseline and config services |
| `timelapse-service-group.js` | `createTimelapseServiceGroup` | Raw-frame timelapse and local quality runner |
| `media-sensors-group.js` | `createMediaSensorsGroup` | Uploads, raw observations, sensors and demo camera adapter |
| `registry-baseline-group.js` | `createRegistryGroup`, `createBaselineResidentGroup` | Registry and baseline/resident helpers |
| `baseline-activation-group.js` | `createBaselineActivationGroup` | Baseline activation service |
| `protected-resident-profile-group.js` | `createProtectedResidentProfileGroup` | Protected profile services |
| `diagnostics-observability-group.js` | `createDiagnosticsObservabilityGroup` | Shared redacted diagnostics logging |
| `sensor-authority-group.js` | `createSensorAuthorityGroup` | The single BW-07 sensor-authority service (config, lazy store opener, credential-secret deleter) injected into the machine routes and the runtime |

Keep wiring files cohesive, side-effect-free at module load, and under the size gate. A wiring module may self-require an unchanged plain `lib/*` export;
retain cross-file forward references at the `server.js` call site, and use explicitly injected closures where construction order matters.

## The service-factory pattern (follow it exactly)

Every unit of backend logic is a factory that takes its dependencies and returns functions:

```js
// lib/services/example.js
'use strict';
function createExampleService(deps) {
  const { fs, path, notesDir, logger = console, /* …injected helpers/clocks… */ } = deps;
  function doThing(args) { /* pure-ish body; only touches injected deps */ }
  return { doThing /* , … */ };
}
module.exports = { createExampleService };
```

Non-negotiables:

- **No module-level side effects** and **no direct references to `server.js` globals** — every
  path, clock (`nowMs`/`dateFactory`), `fetch`/`spawn`, and cross-domain helper is **injected**
  via `deps` (this is what makes the logic unit-testable without real I/O).
- **Single source of truth:** move a helper's *definition* out of `server.js`; never leave two
  copies. If `server.js` still needs it, destructure it back out of the service object.
- **Named imports only** (`const { createXService } = require('./lib/services/x')`) so `knip`
  can see usage — the dead-code baseline is empty and blocking.

## Fail-soft reads and the `strict` convention

Several low-level readers **degrade quietly by default**: `loadRegistry()` returns an empty registry
when the file is absent, unreadable, or unparseable, and `findLatestImage()` returns `null` when it
cannot walk the media archive. That default exists for compatibility and availability — a dashboard
should keep serving rather than 500 because one archive directory is unreadable.

Note the default is quieter still than that suggests: structurally invalid but *parseable* JSON is
returned unchanged, because shape validation happens only on the strict path. What happens next
varies by consumer, which is precisely why it is hard to reason about — some *filter* the entries
they cannot use, yielding a silently empty or partial fleet; some **throw** (`getRegistryTerrariums`
on a `null` registry); and some **preserve or coerce** bad data rather than dropping it, so
duplicate ids survive and a non-boolean `has_camera` or non-string `camera_prefix` can be
misclassified as camera capability.

Quiet degradation is **not categorically safe**, and it is not a property of "rendering" versus
"status" code. What matters is whether the caller can tell degraded data apart from real data. If
it cannot, an empty result is indistinguishable from a healthy-but-empty one, and a broken mount or
corrupt registry renders as "nothing configured" or "no frames" — an infrastructure fault presented
as an all-clear. On a welfare surface that is the worst available failure mode, and it is not
hypothetical: a UI that treats a failed registry load as an empty one silently skips every
enclosure-scoped check it would otherwise run.

The convention is an **additive, opt-in `strict` option**. Defaults never change, so existing
callers are untouched; a caller that must distinguish *empty* from *broken* asks for it:

```js
loadRegistry({ strict: true })              // lib/services/registry.js
findLatestImage(prefix, { strict: true })   // lib/services/timelapse.js
```

Rules for anything that adopts it:

- **Only a positively identified `ENOENT` means absence.** Never gate a strict path on
  `fs.existsSync()`: it answers `false` for `EACCES` and `ENOTDIR` too, which silently converts a
  permission or mount fault into "not there".
- **Forward `strict` down the whole chain.** A strict entry point that calls a non-strict helper
  is not strict; the helper will swallow the fault before it can surface.
- **Validate structure, not just parseability.** Valid JSON with an invalid required shape, or with
  malformed entries, is still corruption — though a legitimately empty collection is not, so
  `{ "terrariums": [] }` and an absent file both stay valid. Consumers that *filter* malformed
  entries (`getRegistryTerrariums`, `cameraOwnersFromRegistry`) turn corruption into a silently
  smaller fleet, and a missing enclosure looks exactly like one that was checked and found fine.
- **Time is not trustworthy input.** Comparisons against clocks and `mtime` must fail toward
  rechecking, never toward "clear" — a future-dated file or a backward clock step must not pin a
  fresh/cached result.
- **Callers decide the blast radius.** A strict failure should degrade to a *per-item* fault
  (`unavailable`, a per-camera warning) rather than failing an entire page, unless nothing on that
  page can be trusted without it.

## Stateful singletons (never fork these)

Some state must exist exactly once. It is created once and threaded by reference — do not create
a second instance in a service:

- `backupExportJobs` (Map) + `cleanupBackupExportJobs` → `app.locals.*` and `runtime.state`.
- `diagnosticsLogRing` → one bounded, redacted, in-memory instance in `runtime.services`; only the
  backup/diagnostic operational loggers and scoped HTTP capture write to it. Requests whose
  non-demo scope cannot be proven never enter the global ring.
- `backupExportState`, `setupRetestBuckets`, `piClient`, and shared render state retain one owner.
- Durable registry, resident lifecycle, protected-profile and legacy feedback recovery must reuse
  their existing locks/journals. Retiring active feedback endpoints does not discard pending work.

## Multi-Terrarium Integration & Path Resolution

To support monitoring multiple enclosures under a single server instance, all configuration and observation data are partitioned by `terrarium_id` under the notes directory.

### Directory Layout

```text
terrarium-notes/
├── terrariums.json                 <-- Master registry of all enclosures
├── terrarium-a/                         <--- Enclosure A (T1) Root
│   ├── config.json
│   ├── enclosure_baseline.json
│   ├── enclosure_baseline.txt
│   ├── observations/
│   ├── photos/
│   └── sensors/
│
└── terrarium-b/                         <--- Enclosure B (T2) Root
    ├── config.json
    ├── enclosure_baseline.json
    ├── enclosure_baseline.txt
    ├── observations/
    ├── photos/
    └── sensors/
```

### Context & Path Resolution

- **API Requests**: API endpoints accept a `?terrarium=<id>` query parameter (defaulting to the `default_terrarium` from `terrariums.json` if absent).
- **Real camera media**: `GET /api/images/timelapse/<path>` is an exception to the
  default fallback. It requires an explicit `?terrarium=<id>`, resolves a regular
  non-symlink file inside the configured timelapse root, and serves it only when the
  current registry's filename classifier assigns that frame to the exact requested
  terrarium. Unowned, ambiguous, and cross-terrarium frames fail closed with structured
  `CAMERA_FRAME_OWNERSHIP_REQUIRED` responses. Committed Arcadia demo assets continue to
  use `/api/images/timelapse/demo-asset/<id>`.
- **Path Scoping**: Runtime constants require an explicit `NOTES_DIR` (rejects missing/blank values with `NOTES_DIR_REQUIRED`); pure tools import static resident constants directly without constructing runtime paths. All service paths (observations, photos, sensors, configuration) are resolved dynamically relative to the active terrarium directory:
  `const getTerrariumDir = (id) => path.join(NOTES_DIR, id);`
- **Historical archive** routes (`/api/archive`, `/api/archive/download`) were retired in KA-06;
  raw files remain untouched on disk. See the [Data Report](features/data-report.md#historical-original-file-archive).
- **Repository-owned executables**: retained Python image-quality/EXIF and FFmpeg commands run
  from approved executable sources, never executable code in the notes tree. Inject explicit
  paths and processes. Local quality checks do not infer resident identity, sightings or welfare.
- **Historical analyzer decisions** (retired computer-vision runtime) remain in the [Mind Eye tracker](projects/project-mind-eye.md).
  Learned state must never be merged into keeper-authoritative baselines; retirement does not
  authorize rewriting old analyzer state or observation records.
- **Executable-source contract**: `lib/source-ownership.js` inventories every live child-process
  target and repository maintenance tool. Its contract test rejects unclassified process calls,
  unapproved platform executables, and source outside the repository or below a live/demo data
  root. The read-only operator diagnostic is documented in
  [`operations/source-ownership.md`](operations/source-ownership.md); it is never run on a hot
  request path.

### Retained evidence and recovery

Raw camera history enumerates original frames, not inferred observation rows. Demo reads use the
separate injected `demoCameraFramesForDate(tPaths, date)` adapter returning `{ path, mtime: Date }`
without falling back to real camera roots. Uploads store originals without provider queues.
Data Report and Reports retain deterministic telemetry; optional, default-off [Gemini review](features/keeper-ai-review.md) uses explicit requests, not the historical AI pipeline.
Scheduled work includes sensor-history sync, demo cleanup and the local [weekly report sweep](features/weekly-reports.md).
The retired provider and analysis schedulers remain historical.

## Module-load contract (tests assert this — do not break it)

`require('../server')` must return the `app` with, unchanged:

- `app.locals.backupExportJobs` (+ `cleanupBackupExportJobs`)
- `app.__runtimeContext`
- Shared backup state and retained baseline normalization/activation contracts

EX-01 explicitly retires `app.__oracleRuntime` and `app.__automation`; they must be absent, not
empty compatibility stubs. Historical extraction decisions remain in the Oracle/Fat Suit trackers.
Startup recovery must complete before serving: preserve registry, lifecycle, protected-profile and
legacy feedback transaction recovery even when their former interactive producers are gone.

Side-effect gating stays as-is: the scheduler + `listen()` run only under
`require.main === module`, and `TERRARIUM_HELPERS_ONLY` / `JEST_WORKER_ID` suppress side effects
so the module is safely `require()`-able in tests. `tests/server-wiring-contract.test.js` guards
this — keep it green.

## Middleware & mount order (order is behavior)

Express matches routes in registration order. The machine-auth plane mounts first — before CORS,
parsers, and browser auth/scoping — emits no CORS headers, and accepts no session/cookie authority.
The rest is fixed in `lib/create-app.js` + `lib/server-route-wiring.js` (domains via `route-wiring/*`):

```text
machine auth (POST /api/node/v1/sensor-batches, /api/node/v1/credentials/proof) → cors
 → diagnostics capture → backup/restore json → json → mutationGuard → auth routes → localAuthGate
 → terrariumScoping → arcadiaScopePolicy → authorizationGate → domain routes → image routes → static
```

Never reorder auth/gate/static relative to routes when adding a mount.

### Centralized authorization (A2-07)

`lib/authorization.js` is the pure Owner/Keeper/Demo capability matrix and route-policy
classifier. `lib/middleware/authorization-gate.js` is only the Express adapter. Local Auth remains
the active session authority; this slice does not cut over to Better Auth or migrate roles.

- legacy `admin`, `owner`, or missing/blank role values normalize to Owner;
- Keeper is limited to the retained terrarium, manual care, Data Report, upload and observation workflows;
- system/config/setup, sensor hardware, backup/restore, support diagnostics, and destructive registry actions are Owner-only;
- retired archive paths remain fail-closed under Owner/Demo authorization;
- unknown or corrupt non-empty roles fail closed;
- disabled Local Auth bypasses this gate, preserving the existing development mode;
- active Arcadia scope has effective Demo role semantics. The gate consults the frozen Arcadia
  route declaration so existing Arcadia responses remain unchanged while undeclared demo routes
  fail closed before a real handler can run;
- every registered API method/path must appear in the centralized policy table. The route-inventory
  contract test prevents a new API registration from silently bypassing authorization.

The gate is deliberately after `arcadiaScopePolicy` (so Arcadia owns its existing response
payloads) and before all registered domain routes. The retired AI execution gate is not mounted.

### Local Auth store is single-writer (one Node process)

`lib/local-auth.js` persists all accounts, sessions, and reset tokens in a single JSON file
(`NOTES_DIR/auth/local-auth.json`) via an atomic write-temp-then-`rename` with **no cross-process
lock**, and the invitation/activation store (`NOTES_DIR/auth/auth.db`) is a SQLite database
serialized only by `BEGIN IMMEDIATE` + `busy_timeout`. This is safe for the single-container,
single-`node server.js` deployment the app targets: within one process every auth mutation is
synchronous, so the invited-account `activate()` cross-store saga can never interleave with another
request or the reconciler.

It is **not** safe to run two writer processes (or replicas) against the same `NOTES_DIR`:
concurrent writers can lose a `local-auth.json` last-writer-wins `rename` and race the cross-store
activation between the SQLite ledger and the JSON account. Before enabling multi-user login
(`AUTH_V2_INVITED_ACTIVATION`) beyond a single process, keep the auth writer to exactly one process,
or move accounts to a real transactional store with row-level locking. The cross-transaction
activation-consistency reasoning lives in the Project Stargate tracker
(`docs/projects/project-stargate.md`).

## Coverage rules

Backend core requires **95%** on all metrics; glue retains [separate minimums](agent/validation-evidence.md#one-node-corpus-explicit-risk-based-coverage-contracts). New backend
logic needs real tests via the **public** service API with injected fakes (never spawn real
subprocesses or hit the network). **Do not game coverage:** a blanket `/* istanbul ignore next */`
before a factory or whole function is forbidden (a Phase-6 PR was caught doing this). Only narrow,
individually-justified per-branch ignores on provably-unreachable defensive code are allowed.

## Playbook — add a new backend endpoint

See the [endpoint playbook](agent/adding-an-endpoint.md) for step-by-step guidance on creating a service, wiring routes, configuring authorization, setting scope, and adding tests.

## Gates (all blocking, run before handoff)

`npm run ci:all` is the pre-merge full gate. `scripts/local-ci/command-manifest.js` is the command
source of truth; parity checks multiplicity and blocking/unconditional workflow validation.
Size + knip baselines only shrink: fix new violations rather than grandfathering them.

EX-02's in-progress candidate policy consolidates the Node corpus into `npm test`, preserving
strict backend coverage and the existing expanded aggregate thresholds. `test:coverage:js` is a
compatibility alias, not a second integrated run; focused backup/wiring/vision/Arcadia commands
remain available. Frontend, Python, browser, structural and lint assurance remain separate, and
all three visual suites block. Fast commit checks do not replace full-gate acceptance.

See [validation evidence](agent/validation-evidence.md) for the Linux x64/CPython 3.14 toolset API,
explicit preparation, exact-candidate receipts, external private Git snapshots and current gaps.
Stage commands are diagnostic, not full-gate proof; tooling-only work needs no app restart.
