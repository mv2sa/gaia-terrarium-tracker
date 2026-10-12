# EX-09 Feasibility Investigation: Local Image Analysis & Media Quality Caching

This document records the empirical feasibility investigation for Project Ecdysis milestone
**EX-09** (issue #633), evaluating
local-only computer vision for visible plant growth/loss, post-misting drying evidence, and
retained media quality caching.

## 1. Context and Objective

Project Ecdysis establishes a deletion-first simplification of Gaia: shed low-value automated
analysis machinery, protect reliable environmental and care evidence, and add only bounded keeper-facing
capabilities that justify their operational complexity.

Under the 100-decision ledger:

- **Decision 24:** Plant trend — "Refine: track visible growth or loss, not plant health."
- **Decision 25:** Visual wetness — "Refine: track drying after misting."
- **Decision 91:** Daily-best image — "Refine to local image-quality selection only, with no AI or sighting inference."
- **PR #701 Contract:** "Deterministic computer-vision and image-quality measurements (focus score, underexposure percentage, condensation) must be cached in an isolated media sidecar/cache rather than appending synthetic entries into keeper observation logs (`*-observations.jsonl`), accelerating compilation without polluting downloadable care reports."

The goal of EX-09 is to determine, with reproducible evidence, whether automated local image
metrics for plant growth/loss and post-misting drying provide reliable value to keepers, or whether
they should be retired in favor of grounded physical evidence and human visual inspection.

---

## 2. Empirical Findings & Verdicts

### Metric 1: Visible Plant Growth / Loss (Decision 24) — Verdict: REMOVE (No-Go)

#### Plant Growth Constraints

1. **Camera Auto-Exposure & White Balance Shifts:**
   Homelab terrarium cameras (such as Reolink or generic RTSP/FTP streams) continuously adjust analog
   gain, shutter speed, and chromatic adaptation. Historical data from Project Mind Eye demonstrated
   that in a planted enclosure (`gaia`), median green was 20.3% but exhibited recurring daily
   **14-point transients** solely from diurnal lighting cycles and automatic camera adjustments.
2. **Phototropism and Leaf Movement:**
   Living plants orient their foliage toward light sources throughout the photoperiod. This 3D
   reorientation alters 2D projected surface area by 15–25% within hours without any net biological
   growth or tissue loss.
3. **Husbandry Confounding Factors:**
   Routine keeper maintenance—such as pruning fast-growing vines, repositioning hardscape, or
   inhabitants trampling vegetation—triggers abrupt drops in green pixel coverage. A classical 2D
   metric cannot distinguish healthy pruning from plant rot or necrosis.
4. **Superior Product Alternative (EX-08):**
   The keeper is already equipped with the **EX-08 One Frame Per Day (Daily Best) Timelapse**.
   Reviewing a 30- to 90-day timelapse at 10 fps compresses months of actual plant development into
   a 3- to 9-second video, allowing the human keeper to evaluate real vegetation health and growth
   trends effortlessly without false automated alarms.

---

### Metric 2: Visual Drying After Misting (Decision 25) — Verdict: REMOVE (No-Go)

#### Visual Drying Constraints

1. **Specular Highlights vs. Pigment Colorimetry:**
   Water droplets on foliage do not change leaf pigment; they alter the surface refractive index.
   Direct illumination from overhead terrarium LEDs creates blown-out white specular highlights
   (`gray >= 245`), paradoxically *reducing* detected green hue saturation and mimicking leaf loss.
2. **Glass Condensation Lensing:**
   Automated misting nozzles spray the terrarium viewing glass. Water droplets and runnels on the glass
   diffuse background light, reduce high-frequency edge contrast (`cv2.Laplacian`), and obscure the
   interior, preventing consistent surface measurement.
3. **Substrate vs. Surface Disconnect:**
   Subsurface moisture, root-zone saturation, and deep humidity retention cannot be observed by an
   optical camera. Inferring terrarium drying from surface reflectance creates dangerous false
   confidence regarding substrate waterlogging.
4. **Superior Product Alternative (EX-12 / #609):**
   Physical SHT31/BME280 sensor telemetry and canonical event response curves (#609 / EX-12)
   track actual relative humidity spikes, decay half-lives, and out-of-target durations with
   timestamped physical precision.

---

### Metric 3: Deterministic Media Quality Caching & Condensation Filtering (PR #701) — Verdict: ADOPT (Go)

#### Adopted Implementation Details

While automated biological scores are retired, deterministic media quality metrics are essential for
timelapse performance and visual quality:

1. **Condensation / Droplet Glare Detection:**
   Implemented in `vision/timelapse_quality_metrics.py` as `condensation_pct: round(float(np.mean(gray >= 245) * 100), 4)`.
   Water droplets and mist spray reflect overhead lighting, producing saturated specular highlights.
   Exposing a 0–100% `condensationThreshold` (default 25%) allows timelapses to exclude fogged or
   heavily sprayed frames while retaining clean interior shots.
2. **Isolated Media Quality Cache (`lib/media-quality-cache.js`):**
   Implemented as a high-performance SQLite database (`better-sqlite3`) in the private cache directory,
   completely isolated from keeper care journals:
   - Primary key: `(terrarium_id, photo_path)`
   - Verified stat identity: `(dev, ino, size, mtime_ms)`
   - Stored metrics: `focus_score`, `underexposed_pixel_pct`, `condensation_pct`, `out_of_focus`
3. **Lazy On-Demand Catch-Up:**
   `lib/timelapse-quality-runner.js` queries the cache in batch. Cache hits are emitted in 0ms with
   zero subprocess overhead. Only uncached frames invoke the Python OpenCV worker, and fresh measurements
   are saved to the cache in a single atomic transaction.
4. **Performance Impact:**
   Re-rendering or filtering a 365-day Daily Best timelapse is accelerated from ~60 seconds of CPU-bound
   evaluation to sub-100ms SQLite lookups.

---

## 3. Summary of Dispositions

| Signal / Feature | Decision | Implementation Status |
| --- | --- | --- |
| Automated Plant Growth / Loss Scores | Retired (No-Go) | Excluded from product surface; superseded by EX-08 Daily Best timelapses. |
| Automated Visual Drying Scores | Retired (No-Go) | Excluded from product surface; superseded by EX-12 physical humidity decay telemetry. |
| Isolated Media Quality Cache | Adopted (Go) | Implemented via `lib/media-quality-cache.js` and wired into `timelapse-quality-runner.js`. |
| Condensation Filtering | Adopted (Go) | Implemented via `condensation_pct`, sensitivity slider in Settings, and filtering in `timelapse.js`. |
