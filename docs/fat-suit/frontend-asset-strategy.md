# Project Fat Suit Phase 2 — frontend asset strategy

## Current state

- Express serves the browser app directly from `PUBLIC_DIR`, which defaults to `public/` (`server.js:303`, `server.js:12957-12961`).
- HTML, JS, and CSS app-shell files get `Cache-Control: no-store, max-age=0` so a Docker rebuild or git pull does not leave the keeper on stale UI code (`server.js:12952-12954`).
- The SPA fallback sends `public/index.html` for unmatched routes (`server.js:12969-12973`).
- `public/index.html` loads classic scripts today: CDN Chart.js, `components.js`, `app/core/events.js`, then `app.js` (`public/index.html:1511-1514`).
- Vite currently proves the extracted module graph only: `npm run build:frontend` runs `vite build --config vite.config.mjs`, output goes to ignored `dist/frontend`, and the only Rollup input is `public/app/module-entry.js` (`package.json:7`, `vite.config.mjs:5-10`, `.gitignore:12`). That bundle is not served by Express yet.

## Option A — native ES modules served from `public/`

Serve the flipped frontend as source modules from `public/` and keep Express' existing static root.

Concrete changes:

1. Change the script loading in `public/index.html` from classic `app.js` to a module entry, for example `<script type="module" src="app.js"></script>` or `<script type="module" src="app/bootstrap.js"></script>`.
2. Convert `public/app.js` into a real module bootstrap that imports extracted modules with browser-valid relative paths.
3. Keep `components.js` and `app/core/events.js` either as classic compatibility scripts until migrated or import them from the module bootstrap after they are ESM-safe.
4. Keep `setAppShellNoCacheHeaders()` unchanged at first; module files are JS and already receive `no-store` through `express.static(PUBLIC_DIR)`.
5. Keep Vite as a build/coverage smoke test until the app needs production bundling.

Trade-offs:

- **Caching:** conservative and already correct for the Tailscale/local caretaker workflow. Every JS module remains `no-store`, so updates are immediate but repeat visits do not get long-lived browser caching.
- **Cache busting/hashing:** not needed while files are `no-store`. If caching later becomes valuable, native modules would need manual versioned filenames/query strings or a manifest.
- **Offline/CDN:** does not worsen the existing offline gap. Chart.js still loads from jsDelivr (`public/index.html:1511`), so fully offline operation still requires vendoring or bundling Chart.js separately.
- **Complexity:** lowest. No new Express asset root, manifest lookup, deployment copy, or HTML transform is required for the Phase 2 behavior-preserving flip.
- **Browser compatibility:** native modules require modern browsers. That is acceptable for the current supported deployment, but older WebViews/browsers would need a bundled/transpiled fallback.

## Option B — Vite-bundled `dist/` served by Express

Promote the Vite build from module-graph smoke test to the production asset pipeline and serve hashed output from `dist/frontend`.

Concrete changes:

1. Change `vite.config.mjs` from the smoke entry to the real app entry and enable manifest output if Express will choose hashed files dynamically.
2. Move production script/style references from `public/index.html` to Vite-managed output, either by letting Vite own the HTML entry or by teaching Express to read `dist/frontend/.vite/manifest.json`.
3. Add an Express static mount for immutable built assets, for example `/assets` or `/dist`, with `Cache-Control: public, max-age=31536000, immutable` for hashed files.
4. Keep the HTML shell `no-store` so clients discover new hashed filenames after deploy.
5. Update deployment to run `npm run build:frontend` and include `dist/frontend` even though `dist/` stays git-ignored.
6. Decide whether to bundle Chart.js from npm or keep the CDN script outside the bundle.

Trade-offs:

- **Caching:** best long-term. Hashed JS/CSS can be cached immutably while `index.html` remains `no-store`.
- **Cache busting/hashing:** Vite solves this with content-hashed filenames and a manifest, but Express must serve the manifest-selected assets rather than hard-coded `public/` paths.
- **Offline/CDN:** bundling Chart.js would remove the CDN dependency and improve offline/Tailscale reliability. Leaving Chart.js on jsDelivr preserves the current outage/offline risk.
- **Complexity:** higher. It adds a build artifact, manifest plumbing or Vite-owned HTML, production build requirements, static cache-policy split, and more rollback cases.
- **Browser compatibility:** better if we choose transpilation/legacy targets through Vite, though that adds plugin/config decisions. Modern-only output is still possible.

## Recommendation

Choose **Option A for the Phase 2 ESM flip**: native ES modules served directly from `public/` with the existing `no-store` policy.

Rationale: Phase 2's main risk is preserving behavior while deleting the classic-script/delegation seam. Option A changes the fewest moving parts, keeps rollback to script tags and `app.js`, and matches the current deployment's preference for immediate app-shell freshness. Revisit Option B after the module boundary is stable, especially if production needs immutable caching, offline Chart.js, or CDN-style asset distribution.
