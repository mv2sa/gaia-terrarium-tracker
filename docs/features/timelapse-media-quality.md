# Timelapse media quality and the isolated quality cache — EX-09 contract

Records the deterministic timelapse image-quality contract delivered by Ecdysis
[EX-09](../projects/project-ecdysis.md) and the derived cache that accelerates it. The
[EX-09 feasibility record](../projects/ecdysis-ex09-feasibility.md) owns the keep/remove verdicts;
this file owns the retained behavior and the isolation boundary.

## Retained measurements

One bounded analysis raster per frame (`bounded-inter-area-1920-v1`, `INTER_AREA`, long edge
1920, one OpenCV thread) yields six deterministic measurements plus one raw decision:

| Measurement | Definition | Range |
| --- | --- | --- |
| `focus_score` | `cv2.Laplacian(gray, CV_64F).var()`, rounded to 4 decimals | `>= 0` |
| `detail_score` | `mean(abs(cv2.Laplacian(gray, CV_64F)))`, rounded to 4 decimals | `>= 0` |
| `saturation_mean` | `mean(HSV saturation channel)`, rounded to 4 decimals | `0..255` |
| `brightness_mean` | `gray.mean()`, rounded to 4 decimals | `0..255` |
| `underexposed_pixel_pct` | `mean(gray < 40) * 100`, rounded to 4 decimals | `0..100` |
| `condensation_pct` | `min(100.0, max(whole, bottom_third * 1.8, corners * 2.5))`, rounded to 4 decimals | `0..100` |
| `out_of_focus` | raw unrounded focus `< 25.0` (never derived from the rounded metric) | boolean |

`detail_score` is the global edge energy of the canonical raster and is the **clarity/crispness
ranking metric**. It is also the fog signal: diffuse glass fog scatters light and removes
high-frequency detail. Measured archive separation: fogged frames `1.6–6.1`, clear frames
`10.7–59`.

`saturation_mean` detects monochrome IR/night-vision frames (`0–1` versus `46–78` for color).
`brightness_mean` detects genuinely dark frames and is immune to the fog inversion that made the
retired `underexposed_pixel_pct` darkness gate select fog.

`condensation_pct` measures saturated specular highlights with regional pooling for localized mist
droplets and lower-corner glass fogging. It is retained as a **measurement only and is not used for
frame exclusion**: it is blind to diffuse fog (fogged frames read `~0.04%` while clear frames read
`~3%`).

Frames that cannot be decoded or that change while measured report `unavailable` with a bounded
reason (`file_unavailable`, `file_changed`, `decode_unavailable`) and `metrics: null`. A frame is
never reported as measured from a partially read file.

## Coverage UI — #917

The [coverage contract](timelapse-coverage.md) owns the additive status shape and final accounting.
The player pairs **Selected photos** (admitted sources, compared with observed inventory when known) with a
separate **Encoded video frames** count. Neither label promises unique-source completeness. The
actual admitted photo bounds stay visible, using camera filename dates and clocks without browser
timezone conversion. Filename minute/second precision is preserved without inventing absent seconds.
Date-only bounds explicitly say “date only”; missing bounds and unknown
timestamps are disclosed, never replaced by generation time.

**Selection details** is a native, initially closed disclosure: available source bounds, inclusive
requested dates and daily clock window, range exclusions, considered count, historical exclusions, quality exclusions,
unavailable photos, Daily Best alternatives not selected, dates that cannot be grouped, and unknown
timestamp counts. Sampling is intentional and is not described as bad quality. Older quality
fixtures default sampling and timestamp exclusions to zero. Available counts describe sources observed
in a completed, bounded inventory before range filtering, not an atomic selection/publication snapshot.
The admitted selection is fixed for this video; later arrivals need another render. Output frames can
repeat or blend photos.

Global inventory is optional. When `available` and `excludedRange` are null, the player retains the
exact selected count, admitted bounds, encoded count, requested range and quality accounting. It
says **Archive availability unavailable** without a denominator, percentage or invented archive
bound. `archive_budget` explains “Inventory scan limit reached”; `unavailable` (or an unknown reason)
explains “Inventory could not be completed”. Raw reason/error strings never appear. Unknown global
metadata is not unknown video coverage: entirely absent coverage still uses the older-video notice.

Only published current-artifact coverage appears beside a video. Preparation/encoding counts are
labeled **Current render** in the existing status area, never attributed to a surviving older video.
Failed and cancelled attempts keep their own status and do not supply coverage for a retained video.
Older saved videos say their photo range, selected count and encoded count are unknown; selecting one
clears the latest video's poster, generation metadata and results. Switching enclosures clears the
player and selector before loading the new scoped status; stale responses cannot repaint them.

When a clip has no poster, say “No preview image for this video.” This describes only the
image. Playback, camera availability, generation details and source coverage are independent.
Keep playback failures beside the player actions for both the latest and a selected saved video.
Direct recovery to Open or Download for that video. Download FFmpeg File List uses the current
source-photo filters independently of the selected video.
Keep generation, cancellation and storage feedback beside **Generate**. An idle refresh or a
temporary status outage must preserve the current clip, its links and its playback guidance.
**Reload**, a successful metadata load or a source change clears the playback failure. Retire
stale media on loss of access or enclosure scope. If a failure occurs during startup, announce
it only when the page is visible and the same source still needs attention. The exposed player
status owns the result. Keep Open, Download and Reload available. Repeat events for the same
failure leave the region intact. A new attempt can announce the same failure again. Use a
[fallback alert](ui-feedback-refinements.md#transient-results) if the status cannot announce.

The optional custom range retains #916's native, initially collapsed disclosure and 44px targets.
Its summary centers the label inside that minimum target, grows for wrapped/scaled text, and keeps
the native marker and Space/Enter behavior. The closed card never stretches with render-state rows
or reserves space for its hidden fields/help. Timelapse's Open, Download and FFmpeg file-list links
retain native anchors and visible keyboard focus but no underline in any interaction state; ordinary
text links remain underlined. The style guide shows the closed range while evaluating at 7%.
Its help explains inclusive daily clock windows and the camera filename clock. The FFmpeg file-list
link uses the same active mode, range, filter switches, sensitivities and cross-fade settings as
Generate, including values in a closed range disclosure. It refreshes on edits and activation;
output naming, downscaling and stabilization do not change the original-photo list.
Invalid explicit ranges are rejected by render/source-list APIs with a safe structured 400; the UI
never retries them as unrestricted selections.

## Saved-video playback — #1135

Saved-video playback buffering is the default implementation on the timelapse player wherever the
saved-video player is available under existing role and Settings navigation rules (including an
Owner viewing Demo Mode, without querying `/api/experimental-features`), with no experimental
switch, separate play button, or per-enclosure preference. Existing Owner-only Settings visibility
for Timelapse & Capture is unchanged. Idle videos keep `preload="metadata"` so opening Settings
does not eagerly download video bytes. When a user triggers the native Play control on unbuffered
playback, the player aims to buffer 3 continuous seconds ahead from the current position (or the
rest of a shorter clip), waiting at most 7 seconds before continuing when possible.
Already-buffered playback and zero-remaining-duration positions pass straight through. If deferred
playback cannot start (`NotAllowedError`), the player falls back cleanly to native Play
(`Ready. Press Play again.`), clearing that prompt if the player panel is hidden or the source
changes. The extra wait does not guarantee uninterrupted playback.

A mounted, polite live status (`role="status"`, `aria-live="polite"`, `aria-atomic="true"`) stays
visually hidden while idle (reserving no resting layout space) and appears inline beneath the
player metadata while active without covering the video or its controls. The hold uses the current
source without resetting or replacing it. Source changes, Reload, seeking, errors, tab hiding, and
`pagehide` clear pending playback and restore `preload="metadata"`. Programmatic Reload resumes
active playback without re-buffering. Open, Download, speed controls, source coverage, the
Generate-only primary action, encoding and image quality, and the live camera are unchanged.

## Selection contract

Selection behaves differently per mode.

### Daily Best — automatic, zero configuration

Daily Best has no quality-filter controls. Each date's frames are reduced to the day's daylight set
(`saturation_mean >= 8`) and then to the qualifying frames using fixed, validated internal
constants:

- IR / night-vision: `saturation_mean < 8` excluded.
- Fog: `detail_score < max(7.5, 0.45 * dayMaxDetail)` excluded — the absolute floor removes heavy
  fog and the relative guard removes medium haze.
- Dark: `brightness_mean < 30` excluded.

The selector returns the **crispest frame** — highest `detail_score`, then `focus_score`, then path.
There is no time-of-day preference. A date with no qualifying frame is **skipped** rather than filled
with a fogged frame; skipped frames increment `excluded_quality`. The score alone cannot detect fog
on a fully fogged day (every frame scores low), so the absolute floor is what makes such a day skip
instead of showing its least-fogged frame.

### All Photos — per-filter switches and sensitivity sliders

All Photos exposes one switch and one sensitivity slider per filter. A filter's switch makes it
explicitly enabled or disabled; a disabled filter's slider is disabled and its gate is skipped. All
three default to enabled. When every filter is disabled, no quality scan runs and every frame is
included.

Sensitivity sliders (0–100%) map to exclusion thresholds where higher sensitivity demands strictly
higher quality:

- **Blur:** 0% focus floor 0; 35% default 120; 100% focus floor 400.
- **Darkness:** 0% brightness floor 0; 35% default 30; 100% brightness floor 90.
- **Condensation / fog:** 0% detail floor 5.0; 25% default 8.0; 100% detail floor 10.5.

A frame is excluded when any enabled gate holds:

- `saturation_mean < 8` — monochrome IR/night-vision washout (always applied whenever a scan runs).
- `brightness_mean < darkFloor` — genuinely dark frame (darkness filter enabled).
- `detail_score < fogThreshold` — diffuse glass fog, mist, or obstruction (condensation filter
  enabled).
- `out_of_focus` or `focus_score < blurThreshold` — out of focus (blur filter enabled).

Excluded frames increment the reported `excluded_quality` count; the remainder are included in order.

### Cinematic cross-fade — EX-09 delivery record

When `crossfade` is enabled (available in both Daily Best and All Photos):

- `buildFfmpegConcatList` splits each photo into a 70% hold interval (static crisp frame) and a
  30% transition interval.
- FFmpeg encodes with `minterpolate=fps=30:mi_mode=blend:scd=none`, producing smooth linear alpha
  dissolves between consecutive frames without requiring complex multi-input filter graphs or
  temporary intermediate files.

This records the EX-09 implementation. #917's source/encoded-frame accounting and completeness
checks are specified in the [coverage contract](timelapse-coverage.md); encoded frame counts are
not counts of distinct camera photos.

## Stabilization UI contract

**Stabilize timelapse** is a native checked `.switch-input` with `role="switch"` and the shared
On/Off `.switch-state`. It sits beside cross-fade in Timelapse & Capture, visible in both Daily Best
and All Photos, outside the quality-filter block. “Original framing on failure.” explains what happens
if alignment fails. The other options share one cue: “On Generate: downscaling, cross-fade, filters.”
Tapping a filter label toggles only its switch. Preserve the existing forest tokens, 44px row
targets, visible keyboard focus and Generate as the sole primary action.

- Each render sends the root JSON field `stabilize: boolean` to `POST /api/timelapse/render`.
  Checked and absent controls both mean `true`. All render inputs, including this switch, are
  disabled with the existing panel `aria-busy` while a request/render is active.
- The browser remembers the choice at `gaia:timelapse-stabilize:<explicit active ID>`, defaulting
  on unless the stored value is exactly `false`. Missing IDs never use a default enclosure key;
  arbitrary explicit IDs retain their own keys. The normal cue reads “Browser saves per enclosure.”
  If the ID is missing or storage access fails, show “Unsaved. Only in this tab until
  reload.” A failed write keeps the choice in memory for this tab. The next
  successful change restores the normal cue for that enclosure. Storage events synchronize
  idle tabs; updates received during rendering are cached and applied to the switch on unlock.
  Mount/enclosure changes restore only that enclosure's choice; idle status polls never
  overwrite a current choice with server settings. This is not global server configuration and does
  not enter registry, baseline, or backup state. The immediately saved preference uses
  `data-dirty-ignore="true"`; other timelapse drafts and the active-render unload guard stay intact.
- The optional `stabilization` result is separate from the switch: `off` says “Stabilization off”;
  `pending` says “Aligning frames…” only while the job is rendering; `aligned` says “Stabilized”,
  followed only by valid measured nonnegative integer `alignedFrames` and finite `retainedArea` in
  `0..1` (rounded to a percentage). Exception: an exact `alignedFrames: 0` means no correction was
  applied and says “Original framing kept · no framing shift detected”, never “Stabilized”. This
  describes the detected framing result, not a physical camera-stability guarantee.
  `bypassed` says “Original framing used · alignment unavailable”. Allowlisted reasons may explain
  unsupported frames, excessive crop, a busy worker, or timeout in ordinary English; unknown machine
  codes are never printed. Public reason codes are `unsupported_frames`, `crop_budget_exceeded`,
  `runner_busy`, and `timed_out`. Unknown result statuses say “Stabilization result unavailable”. Missing
  results make no enabled/success claim and never reset the switch.
- Result text replaces the previous poll's text, retaining last-generated metadata and quality counts
  without duplication. Active jobs do not show an earlier aligned/bypassed result. Failed/cancelled
  renders, including `status: idle` with `action: Generation cancelled.`, do not show stale alignment
  results. Cancel remains available after scope changes; an unavailable status restores Generate
  unless the current enclosure has no camera. Older polls,
  enclosure responses, and aborted/replaced bindings cannot repaint a newer render state.
- Stabilization does not promise improvement, physical stability, or animal welfare. The real-scene
  pilot used original framing; default-on means attempt alignment with honest fallback, not always
  improve. Original photos and baseline evidence stay read-only.
- The manual FFmpeg file list keeps the ordinary source-photo API and explicitly says: “The file
  list uses original photos. Stabilization applies only to generated videos.” It does not claim to
  download aligned derived frames.

## Isolated media quality cache and progress telemetry

The cache is a **persistent, isolated media sidecar**. It avoids decoding the same unchanged photo
for quality more than once, and it is the only place deterministic quality metrics are persisted.

- **Never keeper history.** Metrics are never appended to `*-observations.jsonl`, never enter a
  Data Report or medical export, and never rewrite original media.
- **Keying.** Rows are keyed `(terrarium_id, photo_path)` and validated against the frame's
  `dev:ino:size:mtimeMs:ctimeMs` identity plus the quality `profile_id`
  (`bounded-inter-area-1920-v4`). Any mismatch is a miss.
- **Location.** Compose binds `MEDIA_QUALITY_CACHE_HOST_DIR` (default `./data/media-quality-cache`)
  to `/data/media-quality-cache`. A native run without `MEDIA_QUALITY_CACHE_DIR` uses a private
  sibling of `NOTES_DIR`, keyed by the normalized notes path. Both stay separate from photos,
  public output, notes, backups, and authority stores. Older Compose layouts without the bind can
  still run with container scratch, but are not durable across container recreation.
- **Safety.** The root must be an absolute, resolved, private (no group/other bits), non-symlinked
  directory, and the database must be a regular file pre-created with `0600` mode (`O_NOFOLLOW`);
  otherwise construction fails closed rather than writing metrics into an untrusted location. An
  existing database is upgraded in place: missing metric columns are added with an idempotent
  `ALTER TABLE` before any read or write.
- **Laziness & Telemetry.** Lookups happen only when a timelapse is prepared. Cache hits are emitted
  without spawning the Python worker; misses are measured by the worker and valid, source-stable
  results are committed before being reported. Cancellation, worker failure or later render failure
  does not undo prior commits. Unavailable frames are not stored as successful evaluations.
- **Retention and reuse.** Valid metrics do not expire by age or depend on the date range, mode,
  filter switches, or sliders. Both accepted and rejected photos retain their measurements; the
  selector keeps applying the current thresholds and Daily Best ranking to those measurements.
- **Explicit reset.** The **Clear quality cache** confirmation names the selected terrarium in its
  title, without repeating the panel's explanation in the body. Clearing affects only that
  terrarium's measurements; it does not start a scan or change originals, generated videos, drafts,
  or keeper data. The next selection that needs quality re-evaluates uncached photos. A conflicting
  scan blocks clearing rather than repopulating the just-cleared cache with late writes.

See [install and rollout](../install.md#timelapse-quality-cache) for host setup and how to keep a
recoverable legacy cache. The application does not automatically adopt unrelated scratch files.
