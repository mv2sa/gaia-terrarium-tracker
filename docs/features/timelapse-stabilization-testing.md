# Selective timelapse stabilization — delivery checks

Use these checks against the current live release 3.12.6 (revision `b7b952d2356d35c03db980c0b36f5265fa9e4d02`).
Default On means attempt supported alignment, not a guarantee that every generated video changes.

## Preference and controls

1. Open Settings → Timelapse & Capture for an enclosure with a camera.
2. Confirm **Stabilize timelapse** starts On unless that browser saved Off for this enclosure.
3. Turn Off, reload, and confirm the choice persists. Another enclosure retains its own preference.
4. Confirm keyboard operation and that controls are disabled during a render.

## Matched rendering

1. Choose identical enclosure, dates/times, mode, quality settings, resolution and cross-fade for
   both runs. Use at least three selected frames.
2. Render Off, retaining a separate copy if needed. Do not overwrite a video you need to keep.
3. Render the same selection On and inspect the result text:
   - **Stabilized · N frames aligned · X% image retained:** a correction was applied.
   - **Original framing kept · no framing shift detected:** no correction was applied.
   - **Original framing used · alignment unavailable:** the whole job used original staged frames.
4. Compare fixed enclosure structures. Plant and resident motion must not be presented as camera
   correction. Keep real comparison footage private; synthetic acceptance does not prove benefit
   for every enclosure.

Frame selection, chronology, timing, quality filtering, cross-fade and original photo bytes stay
unchanged. The manual FFmpeg list still contains original photos, not aligned derived files.

## Cancellation and bounds

- Cancel before publication; the previous video should remain and stale success text should not
  appear. Retry after cleanup completes. Do not modify originals to simulate faults.
- A nonidentity two-frame job falls back because correction needs two validated comparisons
  against the fixed first reference. Identity-only jobs preserve original framing.
- Alignment currently refuses more than 300 selected frames; the ordinary render still includes
  all selected frames. Resource refusal, timeout, weak support and competing motion can also cause
  whole-job fallback. No selected frame is silently omitted.
- Competing motion may cause fallback even when genuine camera movement is present. This is the
  Owner-approved selective behavior rather than guessing which physical structure is background.

## Evidence and reproduction

Run the repository's exact `npm run ci:all` with a prepared private toolset as described in
[validation evidence](../agent/validation-evidence.md). Focused developer checks include:

```sh
npm run test -- --runTestsByPath tests/timelapse-stabilization-real-worker.test.js
python3 -B -m pytest vision/tests/test_timelapse_stabilization_worker_protocol.py -q
```

Focused checks are not full release acceptance. The project tracker records exact gate, source,
qualification, merge and deployment evidence. Earlier failed qualification receipts remain retained;
the original 11/12 result is not rewritten as if the original usefulness requirement passed.
