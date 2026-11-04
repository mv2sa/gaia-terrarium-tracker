# Product screenshots

These are browser captures of the current Gaia Terrarium Tracker UI, not interface mockups.
All records, telemetry, names, and illustrated camera media come from the isolated synthetic
demo fixture. No real installation, animal photo, caregiver record, hardware, or provider was used.

| Image | Dimensions | View |
| --- | --- | --- |
| [Overview](overview.webp) | 1280 × 1060 | Default enclosure card, including source-age limits and navigation |
| [Trends](trends.webp) | 1216 × 2505 | All four full-width chart rows, qualifiers, separate insights and events |
| [Reports](reports.webp) | 1216 × 2423 | Timeframe and section switches, generated result, download action and required warnings |

## Capture provenance

- Source: the UI Feedback Fixes candidate on base `8614c0b0c3c653dba3f6e95b94b30a084615dae6`;
  captured 2026-11-04 UTC. Final delivery identity belongs in the
  [project tracker](../../projects/project-ui-feedback-fixes.md), not a self-referential image commit.
- Runtime: Node 22.22.1, Playwright 1.61.1, Chromium 149.0.7827.55; 1280 × 1060 viewport,
  `en-US`, `America/Los_Angeles`, device scale 1. Self-hosted app fonts and Chart.js were retained.
- Fixture: the same authenticated setup and `POST /api/demo/reset` lifecycle used by
  [`tests/arcadia-browser`](../../../tests/arcadia-browser/), anchored to `2026-07-17`.
- Every runtime data directory was redirected to a new, empty temporary workspace, following
  [`playwright.arcadia.config.js`](../../../playwright.arcadia.config.js). Pi, SMTP, and provider
  configuration were empty; AI execution was disabled. Non-local browser requests were blocked;
  external font requests received empty responses. No installation environment was copied.
- The report was generated through the actual API using the shipped server-computed synthetic
  source fixture: no browser API stubs or fabricated HTML. Its seven-day preset follows generation
  time, independently of the July anchor; the captured period is 2026-10-29 through 2026-11-04,
  in the source fixture's `Etc/UTC` zone. Sparse coverage and unavailable comparisons stay visible.
- Overview is the complete viewport. Trends and Reports start from native full-page PNGs, with
  integer document-box crops `(32, 297)–(1248, 2802)` and `(32, 297)–(1248, 2720)`, respectively.
  The taller images retain complete chart rows and report controls/warnings instead of reusing
  the old short crops. No scaling, compositing or UI retouch was applied.
- Pillow 12.1.1 / libwebp 1.5.0 encoded lossless WebP with `method=6, exact=True`. Decoded RGB pixels
  were independently checked against each source PNG and its documented crop.
- The private capture path-hash manifest has SHA-256
  `3a5a20d0bbf197df7171f8ef37491845bab813b245661565aa6eca6d624b42c6`.
  This identifies capture evidence, not an exact-candidate full-gate receipt.

Current image SHA-256 values:

| Image | SHA-256 |
| --- | --- |
| Overview | `54709479eceb4d467e4d44dbe4a38c94b9ee103613b01881318778b7d64a9140` |
| Trends | `ccb62e284a0387c67d0e675c3b61ed7ce2dfea9f543fd50b783320aebc9fe0c0` |
| Reports | `998b81d122c6e025c55f2534574de55165ebafde65c1e3595015153d8a0c968a` |

## Refresh recipe

Use an isolated test runtime, **never an existing installation**. The existing review command is
a useful starting point and captures fresh Overview and Trends evidence without updating baselines:

```bash
npm run test:ui:review -- --page overview --page trends --viewport desktop
```

For the images above, a temporary Playwright harness outside the repository used the same
fixture lifecycle, with these capture steps:

1. Start `node server.js` on an unused loopback port with Local Auth enabled and all data roots
   redirected to empty temporary directories. Keep Pi, SMTP, and AI/provider configuration disabled.
2. Set up a synthetic account, log in, then call `POST /api/demo/reset` with the anchor above.
3. Block non-local browser traffic. Open `/?terrarium=demo-arcadia&date=2026-07-17&tab=<tab>`
   for `tab-overview`, `tab-trends`, and `tab-reports`, at the viewport/locale/timezone above.
4. Wait for the loading splash to disappear, the active tab, decoded images, and loaded local fonts.
   For Trends, also wait for all four chart instances and `96 usable rows` in the metadata.
5. For Reports, choose `7` in `#reports-timeframe`, activate `#btn-generate-report`, and wait for
   `#reports-result` and `#btn-download-report`. Retain the controls, result and warnings in the crop.
6. Move the pointer away, wait two animation frames, and capture with animations disabled and caret
   hidden. Apply the crops above and encode losslessly, without scaling or compositing.
7. Inspect the images for privacy and legibility; review both landing pages at desktop and narrow
   widths. Shut down the temporary browser/server. Never copy auth state or runtime files into Git.

The temporary harness, account and runtime workspace are not shipped. Captures closed the browser
and owned server cleanly. Dates and freshness labels naturally change on refresh; do not rewrite
them to imply live evidence. Physical-device acceptance remains separate from these synthetic images.
