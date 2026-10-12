# Project Fat Suit Phase 2 — ESM migration plan

## Goals and guardrails

- Flip the browser runtime from classic scripts to real ES modules without changing keeper-visible behavior.
- Preserve all browser global contracts inventoried in `docs/fat-suit/browser-globals.md` until their callers have moved.
- Keep the terrarium-scoping fetch behavior locked by `tests/fetch-scope-contract.test.js` before replacing the global wrapper.
- Prefer the existing delegated action infrastructure (`public/app/core/events.js:5-30`) over new inline handlers as each surface migrates.

## Evidence to preserve

- `public/index.html` still loads classic scripts, not modules (`public/index.html:1511-1514`).
- The CommonJS/Jest delegation seam is at the top of `public/app.js` (`public/app.js:1-52`) and the Jest-only export block is near the bottom (`public/app.js:14153-14194`).
- `apiPathForTerrarium()` scopes eligible `/api/*` string URLs and skips non-strings, `/api/terrariums*`, `/api/backup/*`, missing terrarium, and pre-scoped URLs (`public/app.js:1035-1045`). The global wrapper captures `originalFetch` and excludes `/api/demo` plus `/api/demo/*` before delegating (`public/app.js:1208-1213`).
- `window.selectPickerPhoto` is a compatibility export while the picker list already has a delegated `[data-action="select-picker-photo"]` listener (`public/app.js:2530-2533`, `public/app.js:6631-6640`).
- The action router already supports registering `[data-action]` click handlers and compatibility window exports (`public/app/core/events.js:5-49`).

## Compatibility bridge matrix

| Surface | Current caller evidence | Initial ESM bridge | Final migration |
| --- | --- | --- | --- |
| `toggleTreeNode` | Report archive headings use inline `onclick` (`public/index.html:211-227`); function is declared at `public/app.js:13690-13696`. | Export the function from the reports module and assign `window.toggleTreeNode = toggleTreeNode` during bootstrap. | Replace headings with `data-action="toggle-tree-node" data-node-id="..."` and register the action router handler. Then delete the window export. |
| `addLightsRow` | Lighting buttons call it inline (`public/index.html:1120`, `public/index.html:1146`); it is already assigned to `window` (`public/app.js:9976-9990`). | Keep `window.addLightsRow = addLightsRow` from the settings/schedules module. | Change buttons to `data-action="add-lights-row" data-table-id="..."` and route through `events.createActionRouter()`. |
| `addDescRow` | Fog/fan buttons call it inline (`public/index.html:1169`, `public/index.html:1221`); it is already assigned to `window` (`public/app.js:9992-10007`). | Keep `window.addDescRow = addDescRow`. | Replace with `data-action="add-desc-row"`; keep one handler that reads `data-table-id`. |
| `addMistRow` | Rain button calls it inline (`public/index.html:1187`); it is already assigned to `window` (`public/app.js:10009-10024`). | Keep `window.addMistRow = addMistRow`. | Replace with `data-action="add-mist-row"`; remove the export after the HTML ships. |
| `toggleCardDetectionOverlay` | Detection overlay buttons are generated with inline `onclick` (`public/app.js:929`); implementation is `window.toggleCardDetectionOverlay` (`public/app.js:932-943`). | Export a named function and assign `window.toggleCardDetectionOverlay = toggleCardDetectionOverlay`. | Emit `data-action="toggle-detection-overlay"` from `renderDetectionOverlayButton()` and register a delegated handler on observation/upload containers. |
| `removeSensorProbe` | Missing-probe rows emit `onclick="removeSensorProbe(...)"` (`public/app.js:4994`); function is declared at `public/app.js:5008-5025`. | Export it from the settings/sensors module and assign `window.removeSensorProbe = removeSensorProbe`. | Emit `data-action="remove-sensor-probe" data-channel="..."` and delegate from the sensor assignment container. |
| `openImageLightbox` | Some report/photo-picker paths already delegate (`public/app.js:2499-2533`), but generated sighting/observation/upload cards still emit inline calls (`public/app.js:6028`, `public/app.js:6982`, `public/app.js:7643`); function is at `public/app.js:8120-8137`. | Export and assign `window.openImageLightbox = openImageLightbox`. | Convert generated wrappers to `data-action="open-image-lightbox" data-url="..." data-caption="..."` and share the report-content delegated handler. |
| `runDiagnostic` | Retry HTML emits `onclick="runDiagnostic()"` (`public/app.js:11202`); the normal button already uses `addEventListener` (`public/app.js:11252-11293`). | Export and assign `window.runDiagnostic = runDiagnostic`. | Emit `data-action="run-diagnostic"` for retry and register one diagnostics action. |
| `window.fetch` | Global wrapper at `public/app.js:1208-1213`. | Keep an explicit `installScopedFetch(window, getActiveTerrariumId)` in the module bootstrap with the same contract. | Replace ambient `fetch()` calls with an imported API client, then remove the global wrapper only after contract tests move to the client. |
| `window.selectPickerPhoto` | Compatibility export at `public/app.js:6631-6640`; delegated caller already exists at `public/app.js:2530-2533`. | Keep `window.selectPickerPhoto = selectPickerPhoto` for one release. | Remove after generated/external callers are verified absent; the delegated picker path remains the only caller. |

## Ordered migration

1. **Lock contracts.** Land fetch-wrapper contract tests and a browser-global smoke test that asserts every compatibility export exists after bootstrap.
2. **Introduce the module bootstrap.** Keep the public script URL stable if possible, but load it with `type="module"`. Import existing extracted modules from `public/app/domain/*`, `public/app/features/*`, and `public/app/features/core/*`; install all compatibility bridges above before initialization.
3. **Move global state behind bootstrap-owned accessors.** Keep `getActiveTerrarium()`/`getTerrariumIdFromUrl()` behavior unchanged, but pass active terrarium access into API/fetch helpers instead of reading ambient globals inside leaf modules.
4. **Reports tab first.** Migrate report archive `toggleTreeNode` and report image lightbox actions. This tab already has delegated report media handling, so it exercises the action router with low data-integrity risk.
5. **Observations, sightings, and uploads.** Convert generated lightbox and detection-overlay inline handlers to `data-action`. Verify observation rendering, upload previews, detection overlay toggles, and lightbox history/back-button behavior.
6. **Settings tab schedules.** Migrate `addLightsRow`, `addDescRow`, and `addMistRow` buttons. Then migrate generated row delete buttons away from inline `this.closest('tr').remove()` as cleanup, even though they are not named globals.
7. **Settings tab sensor assignment.** Migrate `removeSensorProbe` to delegated action after schedule rows are stable; this path writes sensor assignment state, so keep the existing confirm dialog and save flow unchanged.
8. **Diagnostics tab.** Migrate the retry `runDiagnostic` inline button to `data-action` and keep the existing normal button listener.
9. **Photo picker compatibility.** Once delegated selection is the only observed path, remove `window.selectPickerPhoto`.
10. **API client.** Extract `apiPathForTerrarium()` and the demo/backup/terrarium exclusions into an imported API client. Run the fetch contract tests against the client, then stop replacing `window.fetch`.
11. **Remove the delegation seam and duplicates.** Delete the CommonJS `__domain`, `__features`, and `__core` require seam (`public/app.js:1-52`) after every imported helper has a direct ESM import. Remove the bottom `module.exports` test seam (`public/app.js:14153-14194`) by moving pure helper tests to their source modules or importing the ESM bootstrap in Jest. Delete inline duplicate helper bodies only after their module tests and browser behavior tests are green.
12. **Asset follow-up.** Stay on native modules from `public/` for the flip. Reassess a Vite production bundle only after the runtime is stable.

## Rollback switch

For the flip PR, keep rollback operational rather than relying on browser cache behavior:

1. Preserve the last classic runtime as a temporary `public/app.classic.js` or build artifact outside the size-ratcheted files.
2. Add a single deployment flag such as `FRONTEND_RUNTIME=classic|module` that selects either the classic script shell or the module shell in Express' SPA fallback.
3. Keep `Cache-Control: no-store` on HTML/JS/CSS (`server.js:12952-12954`) so changing the flag and restarting immediately moves clients back to the classic runtime.
4. Remove the classic fallback only after the module path has survived production use and the inline-handler migration is complete.
