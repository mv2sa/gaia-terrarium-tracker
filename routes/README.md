# Route factories

Phase 1 route extractions should add `routes/<domain>.js` files that export an Express router
factory, for example `createSensorsRouter(deps)`. Mount those routers from `server.js` without
changing middleware order, route paths, response status codes, or response bodies.
