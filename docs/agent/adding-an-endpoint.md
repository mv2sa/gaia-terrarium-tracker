# Playbook — add a new backend endpoint

Step-by-step developer and agent playbook for adding a new backend endpoint, extending [`docs/backend-architecture.md`](../backend-architecture.md).

## Procedure

1. `lib/services/<domain>.js` — `createDomainService(deps)` with the logic; inject all I/O.
2. `tests/services-<domain>.test.js` — drive the public API with fakes to genuine 100%.
3. `routes/<domain>.js` — thin `createDomainRouter(deps)`; import only `express` + your service.
4. Wire it at the correct point in the mount order — inside the relevant existing
   `lib/route-wiring/<group>.js` file if your route belongs to one of the current groups, or
   directly in `lib/server-route-wiring.js` if it doesn't fit any group yet; construct the
   service once (in `server.js`, or in the relevant `lib/server-wiring/<group>.js` file) and
   inject it.
5. **Classify it in `lib/authorization.js`.** Add the exact `METHOD /api/path` to the route policy
   table under the group whose classification it actually needs. Prefer joining an existing group
   over widening a broader one: an Owner-only endpoint that also carries provider, sensor, or
   safety state must not be opened up just because one narrow field on it is keeper-relevant —
   add a narrow route that returns only that field instead.
6. **Decide the scope deliberately.** A route that answers a question about the *installation*
   rather than one enclosure should be install-wide, and must also be listed in
   `INSTALL_WIDE_API_PATHS` (`public/app/core/browser-compatibility.js`) so the client's scoped
   `fetch` wrapper does not append a terrarium the server ignores. That list is matched by **exact
   string**, so a request built with a query string is not exempted by listing the bare path.
   Fleet-loading clients call per-terrarium routes once per
   enclosure, so putting an install-wide value on one of those yields N copies that can disagree
   mid-restart.
7. Run the [blocking gates](../backend-architecture.md#gates-all-blocking-run-before-handoff). If a shared singleton is involved, thread the one instance — don't fork.
