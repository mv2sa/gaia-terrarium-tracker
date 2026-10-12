# Project Fat Suit Phase 1 extraction guide (superseded)

> **Superseded / historical.** This guide was the operational runbook during Phase 1 route
> extraction from `server.js`. Route extraction was completed in Phase 6 and the runtime was
> subsequently simplified in Project Ecdysis EX-01; see
> [`docs/backend-architecture.md`](../backend-architecture.md) for current architecture. The manifests
> referenced below are preserved as historical delivery artifacts.

Phase 1 moved routes out of `server.js` incrementally. The historical route inventory in
`docs/fat-suit/route-inventory.md` and the middleware contract in `docs/fat-suit/middleware-order.md`
were the manifests preserved during migration.

## Route module pattern

- Add one `routes/<domain>.js` file per domain.
- Export an Express Router factory such as `createSensorsRouter(deps)`.
- Inject every collaborator the handlers need; do not require app-level singletons from inside
  the route module.
- Mount the router from the existing `app` in `server.js` at the same boundary documented in the
  middleware-order manifest.
- Keep `apiMutationGuard` app-level. It relies on `req.path`, so moving it below a router would
  require a deliberate implementation change and tests around `req.originalUrl`.
- Wrap async Express 4 handlers so thrown errors preserve the current status/body behavior instead
  of becoming generic unhandled promise rejections.

## Service module pattern

- Put business logic in `lib/services/<domain>.js`.
- Keep services pure with respect to Express: no `req`, `res`, route mounting, or middleware
  ordering assumptions.
- Inject filesystem, network, clock, logger, and process/env dependencies.
- Cover every statement, branch, and function; `package.json` enforces 100% coverage for
  `lib/**/*.js`.

## Extraction checklist

1. Characterize the current route from `docs/fat-suit/route-inventory.md` and the existing Jest
   route tests before moving it.
2. Identify the exact middleware boundary in `docs/fat-suit/middleware-order.md`.
3. Extract service logic first when useful, then mount a router factory with the same path.
4. Run the route characterization tests unchanged and confirm status/body parity.
5. Keep each new file below the file-size cap; lower any ratchet baseline when `server.js` shrinks.
