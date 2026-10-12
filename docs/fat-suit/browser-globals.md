# Project Fat Suit Phase 0 — browser-global inventory

Unique inline-handler globals found: **8**. Total browser global surfaces to preserve for the ESM flip: **10** (the 8 inline globals plus `window.fetch` and `window.selectPickerPhoto`). `public/index.html` currently loads classic scripts, not modules (`public/index.html:1513-1516`), so top-level function declarations are implicit globals today.

## Inline handler global contract

| Global name | Referenced from | Reference lines | Defined in `public/app.js` | ESM bridge note |
| --- | --- | --- | --- | --- |
| `toggleTreeNode` | Inline report tree headings | `public/index.html:211`, `public/index.html:215`, `public/index.html:219`, `public/index.html:223`, `public/index.html:227` | Function declaration `public/app.js:13690-13696` | Bridge `window.toggleTreeNode = toggleTreeNode` before ESM. |
| `addLightsRow` | Settings lighting timer buttons | `public/index.html:1120`, `public/index.html:1146` | Direct assignment `public/app.js:9976-9990` | Already assigned to `window`; preserve as bridge. |
| `addDescRow` | Fog/fan schedule buttons | `public/index.html:1169`, `public/index.html:1221` | Direct assignment `public/app.js:9992-10007` | Already assigned to `window`; preserve as bridge. |
| `addMistRow` | Misting/rain schedule button | `public/index.html:1187` | Direct assignment `public/app.js:10009-10024` | Already assigned to `window`; preserve as bridge. |
| `toggleCardDetectionOverlay` | Detection overlay button emitted by template string | `public/app.js:929` | Direct assignment `public/app.js:932-943` | Already assigned to `window`; preserve as bridge. |
| `removeSensorProbe` | Sensor row remove button emitted by template string | `public/app.js:4994` | Function declaration `public/app.js:5008-5025` | Classic-script implicit global; ESM needs explicit `window.removeSensorProbe = removeSensorProbe` or data-action migration. |
| `openImageLightbox` | Sighting/observation/upload image template handlers | `public/app.js:6028`, `public/app.js:6982`, `public/app.js:7643` | Function declaration `public/app.js:8120-8137` | Classic-script implicit global; ESM needs explicit bridge or delegated action. |
| `runDiagnostic` | Diagnostic retry button emitted by template string | `public/app.js:11202` | Function declaration `public/app.js:11252-11289` | Classic-script implicit global; ESM needs explicit bridge or delegated action. |

Inline `this.closest('tr').remove()` delete buttons in generated schedule rows are self-contained and do not require a named global (`public/app.js:9986`, `public/app.js:10003`, `public/app.js:10019`).

## Terrarium-scoping `window.fetch` wrapper

- The helper `apiPathForTerrarium()` only rewrites string inputs that start with `/api/`, are not `/api/terrariums*`, are not `/api/backup/*`, have an active terrarium, and do not already include `terrarium=` (`public/app.js:1035-1045`).
- The wrapper captures `originalFetch` and replaces `window.fetch` (`public/app.js:1208-1209`).
- It injects the active terrarium query parameter for `/api/*` string URLs, but explicitly excludes `/api/demo` and `/api/demo/*` so synthetic demo workspace calls do not get real terrarium scope (`public/app.js:1210-1212`).
- Already-scoped URLs pass through because `apiPathForTerrarium()` returns unchanged when `/[?&]terrarium=/` matches (`public/app.js:1043`).
- Other code also manually scopes media URLs, for example uploaded images avoid double scoping when `terrarium=` already exists (`public/app.js:8166-8172`) and resident photo URLs append `?terrarium=` (`public/app.js:8441-8445`).

Phase 2 should add contract tests for demo exclusion, backup/terrarium passthrough, already-scoped passthrough, and `Request` object/non-string passthrough before replacing the wrapper with an imported API client.

## Other direct `window.*` assignments made by `public/app.js`

| Assignment | Purpose | Lines |
| --- | --- | --- |
| `window.toggleCardDetectionOverlay` | Inline detection overlay compatibility | `public/app.js:932-943` |
| `window.fetch` | Global API terrarium-scope wrapper | `public/app.js:1208-1213` |
| `window.selectPickerPhoto` | Compatibility hook for photo picker external/inline callers | `public/app.js:6631-6640` |
| `window.addLightsRow` | Lighting repeater inline handlers | `public/app.js:9976-9990` |
| `window.addDescRow` | Fog/fan repeater inline handlers | `public/app.js:9992-10007` |
| `window.addMistRow` | Misting repeater inline handlers | `public/app.js:10009-10024` |
