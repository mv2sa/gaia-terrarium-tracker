# Whole-scene motion admission experiment

This is the v4 experimental admission contract, not a shipped feature or proof of camera movement.
The Owner reopened automatic investigation after the previous candidates failed qualification.
See the [project tracker](../projects/project-timelapse-stabilization.md) for prior results and
the [runtime contract](timelapse-stabilization-runtime.md) for preservation and release requirements.

## Hypothesis

Small camera movement should admit one similarity transform across spatially separated scene
features. Local foreground motion should not require correction of the stationary scene; persistent
competing scene-scale motion should make automatic alignment abstain. Dominant texture is not
automatically background, and small displacement alone does not identify camera motion.

Replace the narrow-border admission experiment with balanced full-frame correspondence sampling
and a sequence-level competing-motion veto. The existing global estimator remains the only source
of published transforms. The veto never chooses a competing transform as a correction.

## Preregistered evidence

- Detect reference features once in a fixed, half-open 4×3 grid on unmodified first-frame pixels.
  The total quota is 1,000: 84 in the first four cells and 83 in the remaining eight.
- Use cell-local GFTT at quality 0.01, the existing minimum-distance rule, analysis long edge at
  most 1,920, and shared 21×21, level-3 Lucas–Kanade tracking. The existing 0.5-normalized-pixel
  forward/backward gate and finite/status/image-support checks remain in force.
- IDs, reference coordinates, and cell assignments are fixed. Every current frame is compared
  directly with that first reference. No chained reference, candidate-dependent initialization,
  candidate-dependent evidence removal, or later-frame reseeding is allowed.
- Admission sees all available validation correspondences before global-fit inlier filtering.
  A low-weight conflicting population cannot be erased by the global fit.

## Positive support and competing motion

For a proposed global transform, candidate-supported residuals must be at most 0.75 normalized
pixels. Require at least 30 tracks, inlier ratio at least 0.65, six represented cells with at least
three supported tracks each, three quadrants, and minor principal spread of at least five
full-resolution pixels. Missing positive support means whole-job bypass.

Fit one alternative similarity on the available tracks with candidate residual above 0.75, using
the existing RANSAC policy and residual threshold, then refine its inliers once. Qualifying veto
evidence requires finite orientation-preserving geometry, at least 12 tracks across three cells
and two quadrants, minor spread of five pixels, and disagreement above 0.75 normalized pixels
at the existing nine probes. There is no minority-fraction threshold.

An alternative with at least 30 tracks across six cells and three quadrants rejects immediately.
Otherwise retain a sticky suspect reference-ID cohort. Two distinct comparisons supporting the
same 12 reference IDs with qualifying spatial coverage reject the job. A disappearing suspect,
later identity frame, or unresolved incompatible cohort cannot erase the earlier counterevidence.
An unresolved suspect at completion bypasses with internal reason `anchor_disagreement`, mapped
to the existing public original-framing fallback. It cannot be reported as clear merely because
the competing population disappears later.

## Sequence completion and resources

All-identity plans preserve the baseline exactly. A correction needs at least two successfully
validated nonidentity comparisons; consequently nonidentity two-frame jobs bypass, while identity
two-frame jobs keep their baseline behavior. Rejection, unavailable evidence, or unresolved
ambiguity restores the whole original sequence, not a subset of convenient frames.

Retain one current correspondence batch and one suspect cohort summary, bounded by 1,000 IDs.
Do not retain per-frame correspondence histories. The lazy planner keeps at most reference/current
decoded rasters; existing per-frame matrices remain the only sequence geometry retained.
The 10,000-frame, five-second frame, 120-second worker, and 256 MiB resource limits remain unchanged.

## Qualification and limits

Freeze the implemented source/profile before fresh evaluation. Tests include useful camera-motion
positives, camera motion plus ordinary localized foreground change, dominant foreground with a
stationary minority, unresolved/persistent competing motion, repeated-texture aliases, identity
behavior, fixed-reference IDs, and bounded state. Representative localized-motion scenes supplement,
not replace, the known extreme negatives. Keep numerical, zero-false-accept, valid-viewport,
source-preservation, and default-on requirements unchanged.

If sampling misses the stationary minority, absence of a competing fit is not evidence that the
scene is stable. A negative accepted under that condition fails qualification; it is not relabeled
as typical camera motion. Real footage without known motion truth may establish usefulness or
bypass behavior, but cannot independently prove numerical accuracy.

Selection, timing, source photos, ordinary Off rendering, and worker ownership remain unchanged.
No production activation follows this experiment without independent review and exact full local
release acceptance.

## V5 sampling-only refinement

The first v4 qualification aligned all six camera-motion positives, but the dominant-foreground
negative was falsely aligned: its 1,000 mixed-cell detections all came from the foreground.
Read-only diagnostics found 13 reliable stationary tracks when examining known background regions;
the large-cell relative detection threshold had omitted them. This is evidence for testing finer
sampling, not authorization to use a ground-truth rim mask in production.

V5 retains the entire v4 sequence policy and shared tracker. Only reference detection changes to
a fixed 32×24 grid over the whole analysis raster. For row-major cell index `i`:

```text
quota(i) = 1 + floor((i + 1) * 232 / 768) - floor(i * 232 / 768)
```

This gives two corners in 232 evenly interspersed cells and one in the other 536, at most 1,000
in total. Half-open edges are integer floors of raster dimensions divided by the sampling grid.
Detect with unchanged quality 0.01 and minimum distance; skip unavailable or empty cells without
redistributing their quotas. Fine cells are sampling opportunities, not mandatory support regions.
Selected coordinates retain canonical 4×3 coverage labels and immutable first-reference IDs.

V5 inherits the immutable v4 profile with a new id/version and `sampling_cols: 32`,
`sampling_rows: 24`. Validate positive integer sampling dimensions divisible by the coarse grid;
explicit v4 continues to use its original detector. The new sampler cannot favor a presumed
background, consult a candidate transform, or reseed after observing motion.

Freeze source/profile and independent scenes before evaluation. A false alignment caused by
missing stationary evidence still fails qualification. Do not change minority support, residual,
probe, crop, resource, or pixel thresholds to rescue the new candidate.

The native implementation evaluates v5 fine cells on original-pixel regions with a four-analysis-
pixel halo and a cell-local mask. This is a performance optimization only if exact ordered corner,
ID, coarse-cell, and quota parity against the full-raster-mask implementation is verified on the
pinned toolchain. No padding, fabricated edge, quota redistribution, or watchdog extension is
permitted. Reject unsupported profile combinations before detection if their maximum telescoping
quota exceeds the lesser of the configured total and 1,000.

## Exact-coordinate rendering correction

The two single-pixel v4 failures were independently traced to OpenCV's approximate bilinear
coordinate table, not transform direction, viewport composition, or the frozen verifier.
The portrait sample differed by 6.097758 levels and the camera-plus-local-motion sample by
6.036685 levels against the unchanged six-level tolerance. Their rendered-frame hashes were
reproduced before diagnosis; the v4 failure receipt remains retained.

The renderer correction samples nonidentity output at float64 source coordinates in chunks of
at most 64 output rows, interpolates the four actual neighboring pixels, and rounds to uint8
once. It preserves identity slicing, source/halo validity, matrix direction, crop geometry and
all numerical thresholds. It does not clamp unsupported coordinates or import verification
code into production. New pixel hashes are expected: this is not a parity-only change, and the
combined sampling/rendering candidate requires a new source freeze and fresh qualification.
