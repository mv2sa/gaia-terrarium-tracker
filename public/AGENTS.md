# public — browser UI source

`public/` is the shipped browser app. This guidance is deliberately limited to public, technical
file ownership: keep it free of private policy, credentials, personal paths, and any live data.
Read [`docs/frontend-architecture.md`](../docs/frontend-architecture.md) before changing runtime,
design-affecting, or generated files; it owns the source maps and the seams that protect terrarium
data.

## Edit the source, not the generated bundle

- `public/index.html` is generated from ordered fragments in `public/html/` by
  `scripts/build-html.js`. `public/index.css` is generated from ordered partials in `public/css/` by
  `scripts/build-css.js`. Edit the partials and run `npm run build:frontend`; never hand-edit the
  generated files (the drift guards fail on divergence).
- `public/app.js` is the native ES-module entry built by Vite. Keep the single-stylesheet /
  single-entry loading model unchanged.

## Layout

- `public/app.js` — bootstrap/orchestrator; keep it a thin shell.
- `public/app/features/*` — feature view logic; `public/app/domain/*` — pure shared logic.
- `public/app/core/*` — app-shell helpers (events, ports, tooltip, form validation).
- `public/components.js` — shared design-system helpers.

## Checks

- Frontend jsdom coverage lives in `tests/frontend/*.vitest.js`; run
  `npm run test:coverage:frontend`. Do not add new Jest `require()` tests for frontend files.
- Run `npm run build:frontend`, then `npm run check:bundle` for the measured JS/CSS ceilings.
- Keep `tests/frontend/seam-registration-contract.vitest.js`,
  `tests/frontend/global-bridge-contract.vitest.js`, and
  `tests/frontend/fetch-scope-contract.vitest.js` green before changing lifecycle, bridges, or
  terrarium-aware fetch scoping.
- Appearance, tokens, and visual baselines: read [`DESIGN.md`](../DESIGN.md) and use `/style-guide`.
