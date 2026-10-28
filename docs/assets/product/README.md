# Product screenshots

These are browser captures of the current Gaia Terrarium Tracker UI, not interface mockups.
All records, telemetry, names, and illustrated camera media come from the isolated synthetic
demo fixture. No real installation, animal photo, caregiver record, hardware, or provider was used.

| Image | Dimensions | View |
| --- | --- | --- |
| [Overview](overview.webp) | 1280 × 1060 | Default enclosure card, including source-age limits and navigation |
| [Trends](trends.webp) | 1216 × 649 | Climate charts, target bands, and unavailable room-reference context |
| [Reports](reports.webp) | 1216 × 735 | Generated report summary, download action, and explicit measurement coverage |

## Capture provenance

- Source: `1377d27e56b2560450458b50ccfcd122e5f755d3`; captured 2026-10-28 UTC.
- Runtime: Node 22.22.1, Playwright 1.61.1, Chromium; 1280 × 1060 viewport,
  `en-US`, `America/Los_Angeles`, device scale 1. Self-hosted app fonts and Chart.js were retained.
- Fixture: the same authenticated setup and `POST /api/demo/reset` lifecycle used by
  [`tests/arcadia-browser`](../../../tests/arcadia-browser/), anchored to `2026-07-17`.
- Every runtime data directory was redirected to a new, empty temporary workspace, following
  [`playwright.arcadia.config.js`](../../../playwright.arcadia.config.js). Pi, SMTP, and provider
  configuration were empty; AI execution was disabled. Non-local browser requests were blocked;
  external font requests received empty responses. No installation environment was copied.
- The report used the shipped synthetic Reports response, not fabricated browser HTML or a real
  report. Its seven-day preset follows generation time, independently of the fixture's July anchor.
  The report's sparse coverage and unavailable evidence were preserved, not polished away.
- Lossless WebP encoding only: Overview is the complete viewport. Trends is the viewport crop
  `(32, 395)–(1248, 1044)`; Reports is `(32, 190)–(1248, 925)` after positioning the report result
  190px below the viewport top. Crops remove unrelated page content; no UI pixels were retouched.

## Refresh recipe

Use an isolated test runtime, **never an existing installation**. The existing review command is
a useful starting point and captures fresh Overview and Trends evidence without updating baselines:

```bash
npm run test:ui:review -- --page overview --page trends --viewport desktop
```

For the images above, a temporary Playwright spec/config outside the repository used the same
fixture lifecycle, with these capture steps:

1. Start `node server.js` on an unused loopback port with Local Auth enabled and all data roots
   redirected to empty temporary directories. Keep Pi, SMTP, and AI/provider configuration disabled.
2. Set up a synthetic account, log in, then call `POST /api/demo/reset` with the anchor above.
3. Block non-local browser traffic. Open `/?terrarium=demo-arcadia&date=2026-07-17&tab=<tab>`
   for `tab-overview`, `tab-trends`, and `tab-reports`, at the viewport/locale/timezone above.
4. Wait for the loading splash to disappear, the active tab, decoded images, and loaded fonts.
   For Trends, also wait for all three Chart.js instances and `96 usable rows` in the metadata.
5. For Reports, choose `7` in `#reports-timeframe`, activate `#btn-generate-report`, and wait for
   `#reports-result` and `#btn-download-report`. Scroll the result top to 190px below the viewport top.
6. Move the pointer away, wait two animation frames, and capture with animations disabled and caret
   hidden. Apply the crops above and encode losslessly, without scaling or compositing.
7. Inspect the images for privacy and legibility; review both landing pages at desktop and narrow
   widths. Shut down the temporary browser/server. Never copy auth state or runtime files into Git.

The original temporary command was `node node_modules/@playwright/test/cli.js test
--config=/tmp/opencode/gaia-docs-capture/capture.config.cjs`; scratch files are not shipped.
Dates and freshness labels naturally change on refresh; do not rewrite them to imply live evidence.
