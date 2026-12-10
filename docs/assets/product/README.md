# Product screenshots & timelapse

These are browser captures of the current Gaia Terrarium Tracker UI paired with owner-authorized
first-party Cloud Forest photography and a real Gaia Cloud Forest timelapse clip
(`GPL-3.0-or-later`, all EXIF/XMP/IPTC/ICC and container location metadata stripped).
All enclosure records, sensor telemetry, resident names, and care histories come from the isolated
synthetic Arcadia demo fixture—no private care records, credentials, live hardware, or AI providers
were used.

| Asset | Dimensions | View |
| --- | --- | --- |
| [Overview](overview.webp) | 1280 × 1060 | Default enclosure card with real Cloud Forest photography, source-age limits, and navigation |
| [Timelapse preview](timelapse-preview.webp) ([MP4](../../../public/demo/arcadia/media/arcadia-timelapse-clip.mp4)) | 480 × 360 (MP4 640 × 480, 7.47 s) | Real Gaia Cloud Forest terrarium timelapse (inward 4:3 crop, metadata stripped) |
| [Trends](trends.webp) | 1216 × 2355 | Full-width sensor chart rows, qualifiers, insights, and environment events |
| [Reports](reports.webp) | 1216 × 1650 | Timeframe and section switches, generated result, download action, and required warnings |

## Real Gaia Cloud Forest timelapse

[![Looping preview of a real Gaia Cloud Forest terrarium timelapse](timelapse-preview.webp)](../../../public/demo/arcadia/media/arcadia-timelapse-clip.mp4)

*Select the animated preview above to open or download the full 640 × 480 H.264 clip (`arcadia-timelapse-clip.mp4`), also played natively inside Arcadia demo mode.*

## Capture provenance

- Date: captured 2026-12-09 UTC against the isolated Arcadia fixture on `mv2sa/gaia-terrarium-tracker`.
- Media rights & privacy: All 12 Arcadia still photographs (`public/demo/arcadia/media/*.jpg`), the
  real Cloud Forest timelapse (`public/demo/arcadia/media/arcadia-timelapse-clip.mp4`), and the
  looping docs preview (`timelapse-preview.webp`) are owner-authorized first-party Cloud Forest
  terrarium captures licensed under `GPL-3.0-or-later`. Every still is reconstructed from raw RGB
  pixels with zero EXIF/XMP/ICC/IPTC/COM segments, and every video strips container/stream metadata
  and omits reflective/dark night shots; `tests/arcadia/assets.test.js` enforces metadata removal
  and SHA-256 pinning automatically.
- Runtime: Node 22.22.1, Playwright 1.61.1, Chromium 1228; 1280 × 1060 viewport, `en-US`,
  `America/Los_Angeles`, device scale 1. Self-hosted app fonts and Chart.js were retained.
- Fixture: the same authenticated setup and `POST /api/demo/reset` lifecycle used by
  [`tests/arcadia-browser`](../../../tests/arcadia-browser/), anchored to `2026-12-08` for Overview
  (keeping the 21:10 camera beat in the past) and `2026-12-09` for Trailing-24h Trends (`96 usable rows`)
  and 7-day Reports.
- Every runtime data directory was redirected to an empty temporary workspace, matching
  [`playwright.arcadia.config.js`](../../../playwright.arcadia.config.js). Pi, SMTP, and AI
  configuration were disabled; non-local browser requests were blocked. No live installation
  environment or private record was copied.
- Overview is the complete 1280 × 1060 viewport. Trends and Reports start from native full-page
  PNGs, cropped to integer document boxes `(32, 436)–(1248, 2791)` and `(32, 297)–(1248, 1947)`,
  respectively, with no scaling, compositing, or UI retouching.
- Pillow encoded lossless WebP (`method=6, exact=True`) from stripped RGB pixels, and decoded RGB
  pixels were verified byte-for-byte against each cropped PNG.

Current asset SHA-256 values:

| Asset | SHA-256 |
| --- | --- |
| Overview (`overview.webp`) | `3e14f7216b651f928b78e6f174e15f04a233cff90f09d975cf3e8868dbaef9d2` |
| Trends (`trends.webp`) | `db6d496cd04c3e9706bf0286dbea5bbe092d0baf7785e83bbcf4b4cac9c3c4b8` |
| Reports (`reports.webp`) | `3ae4cb23ac95d8410b4396a0986a920aedd78c5f6bfb1d7084d65a4512d22b18` |
| Timelapse preview (`timelapse-preview.webp`) | `85322d93901e5b99a13559772e4289521b76096ac3e31ff212f01c4193becca3` |
| Arcadia timelapse MP4 (`arcadia-timelapse-clip.mp4`) | `73a070774d3c85c2928141bf49d880a2f96425d406ab3c102e6c4ed271ca67cc` |

## Refresh recipe

Use an isolated test runtime, **never an existing installation**. The existing review command is
a useful starting point and captures fresh Overview and Trends evidence without updating baselines:

```bash
npm run test:ui:review -- --page overview --page trends --viewport desktop
```

For the product captures above, run an isolated Playwright harness outside the repository:

1. Start `node server.js` on an unused loopback port with Local Auth enabled and all data roots
   redirected to empty temporary directories. Keep Pi, SMTP, and AI configuration disabled.
2. Set up a synthetic account, log in, then call `POST /api/demo/reset` with anchor `2026-12-09`.
3. Block non-local browser traffic. Open `/?terrarium=demo-arcadia&date=2026-12-09` at 1280 × 1060
   (`en-US`, `America/Los_Angeles`), then navigate across Overview, Trends, and Reports.
4. Wait for the loading splash to disappear, decoded images, loaded local fonts, active Trends
   charts, and the generated 7-day Reports output (`#reports-result`, `#btn-download-report`).
5. Move the pointer away, wait two animation frames, and capture with animations disabled and caret
   hidden. Crop Trends and Reports to their card boxes and encode lossless WebP without metadata.
6. Inspect the rendered images for privacy and legibility, then shut down the temporary browser and
   server without copying auth state or runtime files into Git.
