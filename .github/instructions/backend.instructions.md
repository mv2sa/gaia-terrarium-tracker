---
applyTo: "lib/**/*.js,routes/**/*.js,server.js"
---

# Backend instructions

Read `docs/backend-architecture.md` before editing backend code.

- `lib/services/*` factories receive filesystems, paths, clocks, processes, fetch, and
  cross-domain helpers through dependency injection. They have no module-level side effects and
  never import another service, a route, or `server.js`.
- A route imports only Express and its matching service. Composition roots alone wire services,
  stateful singletons, routes, and runtime contracts.
- Preserve `app.__runtimeContext`, backup job/state singletons, and module-load side-effect gating.
  EX-01 explicitly retired `app.__oracleRuntime` and `app.__automation`; do not recreate stubs.
- Move helpers rather than copying them. Retained live requests, scheduled work, backfills and
  durable recovery share implementations; do not revive retired AI jobs or discard pending journals.
- New service behavior needs public-API tests that cover every branch; backend Jest coverage is
  95% for branches, functions, lines, and statements; reviewed glue retains its separate minimums.
- Use named imports/exports visible to dead-code analysis. Do not suppress coverage for whole
  functions or add baseline exceptions.
