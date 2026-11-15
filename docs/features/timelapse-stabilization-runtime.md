# Timelapse stabilization runtime contract

Production integration follows the qualification history in
[Project Timelapse Stabilization](../projects/project-timelapse-stabilization.md).
The Owner requested a **default-on** render option; this supersedes the initial proposed
default-off UI, not the preservation, qualification, or failure contracts.

**Selective automatic stabilization:** the Owner approved default-on attempts with whole-job
original-framing fallback when supported competing motion makes alignment ambiguous, including
localized foreground motion. The active v5 policy uses balanced whole-scene evidence rather than
the earlier perimeter experiments. This is not a guarantee of improvement on every render.

The original v5 qualification remains 11/12 under its earlier requirement to align the
camera-plus-foreground case. A separate Owner-approved selective acceptance verifies 12/12 by
requiring exact original rasters, identity transforms, and a full viewport for that ambiguous case;
the old failure and fixtures are not relabeled. Prior automatic-admission failures remain historical
evidence. Release still requires integrated review and exact full local acceptance.

## Observable behavior

- Timelapse & Capture includes a native, accessible **Stabilize timelapse** switch beside the
  existing render options. It is on unless the current browser saved an explicit Off choice for
  that enclosure. Both Daily Best and All Photos support it.
- Render POST accepts omitted `stabilize`, `true`, or `"true"` as on, and `false` or `"false"` as off.
  Other values are rejected before preparing media. The source-photo FFmpeg-list download is unchanged.
- Off runs the existing selection, snapshot staging, concat timing, and encoder path without an
  alignment worker, extra raster decoding, derived reservation, or alignment verification pass.
- On attempts bounded geometric alignment after ordinary selection and safe private staging.
  It never changes frame eligibility, chosen photos, order, timestamps, duration, cross-fade,
  deflicker, or the keeper's resolution option to improve an alignment result.
- Unsupported alignment uses every original staged snapshot in the ordinary render. A result must
  disclose original framing; it never implies improvement merely because the switch was on.

The real 30-day Gaia pilot bypassed with insufficient correspondence support. Its before/attempt
videos were byte-identical. Synthetic qualification does not establish usefulness for every real
enclosure, physical camera stability, or animal welfare.

## Admission and pixel integrity

The estimator retains one fixed first-frame reference, an orientation-preserving similarity model,
and the qualified numerical/crop gates. It does not chain references, synthesize missing content,
use biological inference, or silently drop a difficult frame.

Before accepting nonidentity corrections, the [whole-scene motion admission policy](timelapse-stabilization-motion-admission.md)
samples fixed reference features across the full image, retains their identities, and examines
candidate support and persistent competing similarity models. Weak, unavailable, non-finite,
insufficiently distributed, or unresolved competing evidence rejects the whole job. Neither the
largest texture population nor the smallest-motion model is presumed to be background.
Corrections need two validated nonidentity comparisons; a two-frame moving job therefore bypasses.
All-identity plans retain source snapshots without claiming that stabilization was applied.

This is geometric evidence from one tracker, not an independent sensor or semantic hardscape
detector. Camera motion and coherent foreground motion can be observationally ambiguous; the
selective contract permits abstention rather than guessing. The final valid viewport stays inside
every frame's observed support and retains at least 90% of the original area; encoding dimensions
round inward, never pad. Nonidentity rendering uses exact-coordinate bilinear sampling; numerical
and pixel tolerances remain unchanged. Blanket fallback on all useful camera cases is not accepted.

## Private snapshots and shared storage budget

Only the existing verified snapshot copies reach the alignment worker. A later replacement of a
live original cannot become a fallback source. Snapshot and output files are private, regular,
single-linked files checked through bounded descriptor reads and hashes; file identity is rechecked
before accepting results and encoding. Unsafe ownership, changed snapshots, and failed cleanup fail
closed rather than rendering from suspect files.

Original and derived allocations share one staging factory and reservation counter. The aggregate
4 GiB cap and [bounded available-space reserve](timelapse-storage.md#bounded-reserve-policy) apply before derived allocation. A lease
retains its charge until its owned directory is actually removed. Original cleanup owns all child
leases; repeated or differently ordered cleanup must not release a charge twice.

An admission/grant handshake supplies bounded decoded dimensions to Node, which computes and
reserves the worst-case derived allowance. The worker writes no derived frames before the grant.
Uncompressed PNG output is limited per frame and cumulatively, with actual length checked before
writing. Decoding and rendering remain incremental; the worker does not retain the whole raster
sequence. No transform cache, new mount, backup category, or persistent sidecar is introduced.

## Lifetime, fallback, and cancellation

One alignment worker per factory runs without an unbounded queue. A fixed 120-second absolute
deadline spans admission, planning, and staging; a five-second stall watchdog cannot extend that
deadline. Protocol records, aggregate output, stderr, frame count, and decoded pixels are bounded.
The worker imports production vision modules, never qualification scripts or test fixtures.
Alignment currently refuses more than 300 selected frames because its dimension-admission record
is bounded; the normal renderer still includes every selected frame. The 10,000-frame protocol
ceiling is an outer safety limit, not a promise that every permitted range will align. Resource
refusal is a whole-job fallback, never silent frame exclusion.

Busy/unavailable workers, unsupported geometry, resource refusal, ordinary worker failure, or
timeout may fall back only after the child is stopped/reaped, partial derived files are cleaned,
and the original private snapshot lease is verified. User cancellation never starts a fallback
render. Failed cleanup retains ownership/reservation and blocks another job until resolved.
The job owns its controller through cleanup; a disconnected browser or early cancellation response
does not admit an overlapping replacement job.

## Public result and user preference

The `stabilize` choice and `stabilization` result are separate. Public results are null or a bounded
object containing only `status`, `reason`, `alignedFrames`, and `retainedArea`. Paths, identities,
matrices, and worker payloads are not public diagnostics.

- A running job exposes pending/off, never a previous job's aligned/bypassed outcome.
- A terminal result is associated with the committed video only after successful publication.
- Cancellation, failure, restart, deletion/replacement, or discovery of a different video clears
  the association. No persistent result is invented for an older file.
- Status polling cannot overwrite a browser's saved preference. Cross-tab updates received while
  locked are applied when the controls unlock.

UI behavior and grounded result copy are covered by the
[Timelapse media-quality contract](timelapse-media-quality.md#cinematic-cross-fade).

## Release evidence

Acceptance requires default-on and stored-Off UI tests, unchanged Off-path encoder/selection
evidence, actual worker/controller round trips, shared reservation and cleanup fault tests,
tamper/partial-output rejection, timeout/reaping/cancellation tests, exact diagnostic/video
association, frozen independent admission controls, and measured runtime/resource limits.
Source photos and unrelated data must remain unchanged. Independent review and exact full local
release acceptance apply to the integrated candidate before PR merge and app-only deployment.
The project tracker carries concrete run/PR/deployment receipts; this contract is not a claim that
unverified implementation has shipped.
