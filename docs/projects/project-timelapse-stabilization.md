---
project: "Timelapse Stabilization"
description: "Default-on selective render-stage 2D stabilization for timelapses using existing frame selections."
status: complete
availability: "current"
availability_note: "Default-on selective render-stage stabilization exists with explicit opt-out/fallback; it is not retired automated CV analysis."
current: "Live 3.12.6 verified (revision b7b952d): default-on selective stabilization shipped; 20 production module hashes match; worker smoke aligned 3 frames."
next: "Keeper refresh and private comparison using the delivery instructions; preserve the unpublished 3.12.5 draft and prior evidence."
updated: "2026-10-27"
---

# Project Timelapse Stabilization — Execution Tracker

## Delivered — default-on selective stabilization in live release 3.12.6

The feature is delivered and live. Current live release **3.12.6** runs at revision
`b7b952d2356d35c03db980c0b36f5265fa9e4d02` as image
`ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:c0b4a188c2fd7a2d05f1c4917ea3018686cc04d783e9fde555a9b651cacc8090`.
The container is healthy, runs as `10001:10001`, has zero restarts, a `1280` network MTU and ten
mounts. The deployment was performed by the release owner; this project did not perform it.

Evidence:

- Feature PR [#911](https://github.com/mv2sa/terrarium-tracker/pull/911) (merge
  `49509348a35e8943e203b43a9d0c0b278ab8a2a8`) carries the original implementation and passed its
  exact local acceptance (39/39 commands, run `ea7e1e87-a63d-41e7-8cc2-aa617d22fc58`, accepted
  tree `c4f7c034ecd7498f40cfb1bbdb46bf144fdf1571`).
- The cumulative 3.12.6 UI release (separate owner) passed its own exact local acceptance
  (39/39 commands, tree `6da36a6ba82ed756b9c8eb654cb607df3dd6943e`, run
  `2c671e7e-760b-4525-b68b-3bef223abd35`); PR #912 supplies the deployed source revision,
  PR #913 merged metadata `f4d8300e`, and PR #914 delivered `c1149bd6`.
- Read-only live verification confirmed 20 production stabilization/CV module hashes match the
  deployed revision and are byte-identical to the PR #911 tree, so the inherited logo changes did
  not alter the frozen CV path.
- A container-local synthetic worker smoke (three generated 640x480 frames, no app API, no
  datastore) aligned three frames with retained area `0.96797` in `0.524 s`, left the staged
  source immutable and removed its own temp. Original photos and the normal timelapse are
  unchanged.

Shipped behavior: the **Stabilize timelapse** switch is native and default-on unless a browser
saved an explicit Off preference for that enclosure. A nonidentity two-frame job abstains (two
validated comparisons are required); alignment refuses more than 300 selected frames while the
ordinary render still includes every selected frame. Frame selection, chronology, timing, quality
filtering, cross-fade and original photo bytes are unchanged, and a no-op result states original
framing was kept rather than claiming improvement.

The earlier failed release **3.12.5** draft never completed acceptance (terminated before an
accepted gate) and is **superseded by the already-live 3.12.6**; no lower rollout occurred or is
planned. The unmerged local branch `omos/timelapse-release-3.12.5` (`e11b228`) and its local-only
ledger entry remain retained, are absent from `origin/master`, and were never published; the
owner decides future cleanup after this archive.

Prior qualification history is retained unchanged below, including the original frozen v5 **11/12**
required-usefulness result and the separate Owner-approved selective **12/12** verification; these
are not rewritten as passes. The four private pilot files were removed after validation and their
links are not reproduced; no live care footage was used in automated delivery checks. Operational checks are in
[timelapse stabilization testing](../features/timelapse-stabilization-testing.md).

## Production integration authorization — default-on render option

After reviewing the private pilot and synchronized comparisons, the Owner approved adding a
stabilization toggle to the Timelapse controls and explicitly requested **default on**. This
supersedes the earlier proposed default-off UX, not the numerical, crop, preservation, or fallback
contracts. The feature runs only during user-requested rendering; it introduces no background scan,
persistent transform cache, live camera control, biological inference, or data rewrite.

The real Gaia 30-day Daily Best pilot preserved all 30 selected frames but bypassed alignment with
`crossfit_insufficient_inliers`: 28/29 fixed-reference pairs lacked support. Both videos were therefore
byte-identical, not evidence of real-scene improvement. The Owner approved the presentation with this
limitation disclosed. The four published pilot files were hash-verified and removed after validation;
original photos, the normal timelapse, and private evidence remain unchanged.

Production acceptance requires a default-on accessible toggle, an explicit off path preserving
existing selection/staging/encoder behavior, bounded worker lifetime and scratch accounting, honest
off/aligned/bypassed results, source immutability, cancellation/failure cleanup, and an in-envelope
coherent moving-layer control before shipping. Alignment failure must use the normal render without
claiming improvement. PR review, exact local release gates, and app-only delivery verification remain
owed under the Owner's standing execution direction.

### Production admission hold and bounded rejection work

The required in-envelope coherent-layer control exposed a false fit before release: an 81%
textured foreground translated by 10 pixels over a stationary dark background/rim was accepted,
and the proposed correction shifted the stationary background by approximately 10 pixels. Parent
reproduction confirmed this behavior. Disjoint samples from the same tracker are not independent
evidence of camera movement. This affects derived presentation only; original source bytes remain
untouched. Default-on activation is held, not silently changed to default-off.

A bounded fixed-perimeter corroboration veto is being implemented and independently qualified.
It uses reference feature masks on unmodified images, retains the existing tracker and numerical
limits, and rejects missing, weak, conflicting, or insufficiently distributed perimeter evidence
before derived output writes. Perimeter location is not a semantic or physical hardscape guarantee;
foreground motion covering every corroboration region can remain observationally ambiguous.
No additional estimator, chained reference, or relaxed inlier threshold may conceal this limitation.
Fresh moving-camera positives and in-envelope foreground/weak-anchor negatives must establish that
the veto is useful and conservative, rather than merely bypassing every render, before release.

The first blind evaluation of 12 frozen release controls passed 10/12. All four in-envelope
foreground/weak-anchor negatives bypassed, both identity controls preserved baseline behavior,
and four of six required camera-motion positives aligned. The odd-sized strut positive bypassed
with `anchor_unavailable`; the 4K tile positive bypassed with `anchor_disagreement`. These are
required-positive failures, not permission to relabel fixtures or relax the admission thresholds.
The current admission guard is not yet release-qualified. Its fixture freeze SHA-256 is
`54e35069cd391c9da7638b565feda927515d7e93cd00d94904faf6fe414a23e8`; candidate freeze SHA-256 is
`16ffe2ca3868da0de205e4ec5f8bf867aae657cc7cb832a1eaf8f2e3bb3ffc1c`. The private result remains
retained as `admission-result-v1.json`; subsequent work must distinguish mechanical corrections
from further algorithm qualification on this now-observed set.

A support-aware admission v2 revision uses sector-local feature detection and observable patch
eligibility while retaining the same residual, agreement, crop, and default registration limits.
Its first evaluation on 10 new independently frozen controls passes **8/10**: the dim-perimeter
camera-motion positive bypasses, and the 3% stationary-rim/rigid-foreground negative is wrongly
aligned. The latter produces 12 normalized pixels of background error and fails the zero-false-align
requirement. This is a demonstrated failed release candidate, not a subtle successful improvement.
Candidate freeze SHA-256 is `7d5e508902f7bedd7ed9676bd7531bad8c0f84b42322f4a289b4425238064f12`;
fixture freeze SHA-256 is `434d70df7beebff6d72f08ce66fadc2d63ca24e7135872e589d70390426cc8d0`.
The private receipt is retained as `admission-result-v2.json`. No fixture, numerical threshold, or
default was altered after observing this result. Default-on activation remains held; finishing
worker/integration verification does not discharge the admission failure or authorize deployment.

Independent diagnosis confirms that the 4% perimeter band overlaps the moving layer behind the
3% stationary rim. Most selected tracks and their tracking windows follow that layer; the few
stationary contradictions can be diluted by the sector percentile. This is not a remaining
pixel-coordinate error. Automatic admission research stops here pending an Owner scope decision;
no further tuning against these observed controls is authorized by the current toggle-only scope.
Worker security and lifecycle verification remain unblocked and continue separately.

Possible next scopes are keeper-selected reference regions with explicit assumptions and fresh
qualification, or one separately authorized bounded automatic-admission experiment with a stop
condition. Neither default-off nor shipping the failed candidate with a caveat fixes the false
transform. The requested default-on behavior is retained in the unreleased UI; no production
activation, PR merge, or deployment of this failed candidate has occurred.

The Owner subsequently selected **one more automatic experiment**, not keeper-defined regions.
This authorizes one bounded fixed-reference-region/tracking-footprint candidate and independent
fresh qualification, with the existing default-on intent and accuracy/preservation gates unchanged.
Its reference geometry and tracking policy must be frozen before seeing new results. If the new
fresh controls still contain a false alignment, or no useful required positive alignment survives,
automatic iteration stops with that result; it does not authorize open-ended estimator accumulation,
threshold relaxation, fixture relabeling, or deployment of the earlier failed candidates.

The final experiment preregisters eight 2% outer-boundary sectors and reference footprints fully
contained in those sectors, including grayscale resize support. Anchor tracking is single-scale
7×7 Lucas–Kanade with a five-analysis-pixel footprint halo; a bounded, candidate-independent
zero-mean patch search initializes that same tracker. Correlation must be at least 0.90 with at
least 0.05 separation from competing peaks. Every eligible anchor, not merely a percentile, must
agree within 0.75 normalized pixels before the existing crossfit/probe gates. Every sector still
requires three anchors and total support remains at least 30. Global registration, crop, source
preservation, and default-on intent remain unchanged. The new profile/source and ten independent
controls are frozen before evaluation; any required positive, negative, or resource failure ends
this authorized automatic experiment without another tuned holdout or deployment.

### Final authorized experiment outcome — NO-GO

The reviewed footprint-contained v3 candidate passed **5/10** fresh controls. All five required
camera-motion positives bypassed: odd resolution, portrait, heterogeneous perimeter, and dim
regions had `anchor_unavailable`; the 4K positive had `anchor_disagreement`. The three rigid
foreground-motion negatives bypassed safely, and the two identity controls preserved geometry.
Rejecting harmful corrections without providing useful required positive alignment does not meet
acceptance. The Owner's declared stop condition was triggered; automatic iteration has ended.
No post-evaluation tuning, fixture relabeling, default-off substitution, PR merge, or deployment
of the failed production feature follows this outcome.

Final fixture freeze SHA-256:
`d19939a356091c8d1c1b2e5b6b63cc6d32b78cbcf258c6b8ddec41252623b0b2`.
Final candidate freeze SHA-256:
`61efebe8d18466bc230ebc4b3c4625dcf434fb0a226c94dab7321f3f75aaa4ca`.
Final result SHA-256:
`80fa3af110556b2af120e1460d902504bef6532393b182e5e5253b316694f0e7`.
Source/evaluator hashes were rechecked after evaluation; earlier admission failures and their
freezes remain retained. Resource success is not claimed: the required-positive failure already
prevents release, and no successful moving-frame worker resource acceptance was established.

The default-on switch and backend staging/lifecycle/security work remain **unreleased** in the
isolated integration worktree. Focused logic/coverage checks are evidence of those bounded
contracts, not evidence that stabilization qualified. Real Python/Node moving-frame smoke tests
still fail because the active admission path bypasses their fixtures; they were not skipped,
mocked into success, or weakened. Full local release acceptance has not passed for this candidate.
The live app, original photos, ordinary published timelapse, and staged Blue Whale work remain
untouched by production activation.

The remaining Node output-integrity review is approved: full streaming PNG structure/CRC checks
and independently computed retained area preserve the worker limits and ownership contract.
Parent acceptance confirms 128/129 Node runner/output tests pass with 100% coverage of the three
changed runtime modules; the remaining real-worker alignment smoke fails on admission bypass.
The isolated Python protocol tests pass; its unmocked moving-frame pipeline also remains failing.
No full release gate, merge, or rollout is claimed. The dirty, unmerged worktree is intentionally
retained rather than deleted, and automatic research is paused under the final stop condition.

### Renewed whole-scene investigation

After receiving the final NO-GO result, the Owner explicitly reopened iteration: a small camera
angle change should move the whole scene consistently, whereas foreground changes would normally
be more localized, and the installed cameras are not expected to move much. This authorizes a
renewed investigation of that distinction; it does not make prior failed candidates qualified or
permit weaker accuracy, crop, preservation, or release gates.

The first lane is read-only diagnosis of the five now-observed v3 camera-motion refusals and a
bounded whole-scene consistency hypothesis. Treat expected real-scene motion as a testable product
prior, not proof: the retained foreground false-fit controls already used small, in-envelope
displacements. Keep those failures as regressions rather than removing them as atypical. No
additional live-photo inspection, default change, or production activation follows this reassessment.

Reassessment found that unchanged global tracking retained approximately 914–1,000 final inliers
on the v3 positive cases. The narrow-strip validator instead suffered feature starvation,
tiny-patch ambiguity, and some false correspondences. Image-boundary exits were not the dominant
cause. These diagnostics are on observed cases, not fresh qualification or evidence of real-scene
improvement.

The next hypothesis is [balanced whole-scene sequence admission](../features/timelapse-stabilization-motion-admission.md):
sample the first reference once across a fixed grid, keep raw correspondence identities before
global inlier filtering, and veto repeatable competing scene-scale geometry regardless of its
track-count fraction. Positive support and accuracy gates remain unchanged. The algorithm and
fresh-fixture lanes have disjoint ownership; neither is authorized to tune against the new holdout.
The v3 source bytes were archived before v4 changes; all prior failures remain historical records.

The reviewed v4 candidate passed **9/12** independently frozen controls. All six required
camera-motion cases aligned, unlike v3; four passed all checks. Portrait and camera-plus-localized
foreground cases each exceeded the six-level rendered-pixel tolerance at one pixel, despite
geometric residual p95 below 0.019 normalized pixels and jitter reduction above 99.5%.
The dominant-foreground/weak-rim negative falsely aligned, producing approximately ten normalized
pixels of stationary-background error. This remains a release-blocking false transform, not
permission to remove the extreme negative or infer physical camera movement from broad support.

The v4 fixture freeze SHA-256 is
`6cffc5015e28973ad74114ed4e96bf362ec192b611b919164c6a47614caeea07`;
candidate freeze SHA-256 is
`50ffc7554d33e7689f3bd64f686f0327dc7440c5c3ad2ac985894107e8faf300`.
The private `admission-result-v4.json` is retained with unchanged source/evaluator hashes verified
after evaluation. These scenes are now observed regressions, not fresh qualification for a tuned
successor. Read-only foreground-evidence and pixel-rendering diagnoses have separate ownership;
accuracy, pixel tolerance, source selection, crop, and default-on intent remain unchanged.

Dominant-case diagnosis found zero stationary-rim detections among the 1,000 validation seeds in
every comparison: each large mixed cell's relative contrast threshold omitted the weak background.
Separate observability diagnostics found 13 stationary correspondences across five cells and four
quadrants, sufficient for the unchanged competing-motion floor. The diagnostic used known fixture
geometry only to establish observability; that mask is not used in the candidate.

V5 therefore tests the [preregistered fine-tile sampler](../features/timelapse-stabilization-motion-admission.md#v5-sampling-only-refinement)
while preserving v4's sequence admission, numerical gates, and global tracker. Sampling code and
new independent scenes have separate writers. V4 source bytes were archived before edits; its
9/12 result remains a failure record. Renderer pixel discrepancies have a separate read-only
diagnostic lane; no pixel tolerance change or production activation is authorized.

Independent renderer diagnosis reproduced the two exact failures: portrait error 6.097758 and
camera-plus-local-motion error 6.036685 against the unchanged six-level tolerance. OpenCV's
coarse bilinear coordinate quantization accounts for both; estimated geometry and the independent
verifier coordinates are correct. A separate bounded writer replaces only nonidentity sampling
with row-chunked exact-coordinate bilinear interpolation. This changes rendered pixel hashes,
so the combined candidate must be frozen and freshly qualified, not reported as v4 pixel parity.
The sampling, fixture, and rendering writers have disjoint ownership.

The combined, independently reviewed v5 sampler and exact-coordinate renderer passed **11/12**
fresh controls. All five pure camera-motion positives aligned and passed pixel/geometry checks;
the dominant-foreground/weak-rim negative bypassed with `anchor_disagreement`. The remaining
required positive, camera motion plus localized foreground, also bypassed with `anchor_disagreement`.
That refusal is a failed required-positive result, not permission to mark qualification complete.

V5 candidate freeze SHA-256:
`4c9200453210c887d711acbdac4f1047f7e40e93e751abb9423b33b105b57758`;
fixture freeze SHA-256:
`c86b9ddd3c654c815d03b992c3ed970a33ab8a35c6c98649469bfe46902513d3`.
The private result `admission-result-v5.json` is retained and source/evaluator hashes were
verified after evaluation. Sampling optimization preserves exact ordered detections against the
full-raster baseline; reference detection now takes approximately 0.04–0.05 seconds in focused
checks. Those checks do not substitute for actual worker lifetime and peak-memory acceptance.

Read-only diagnosis found 148–155 foreground competitor tracks across eight cells but only two
quadrants and approximately 15% convex-hull area. The valid camera model retains 815–846 supported
tracks across all twelve cells and four quadrants. Existing temporal confirmation therefore rejects
real but localized foreground motion as scene-scale competition. A surrounding-support hypothesis
is being assessed against the converse case of moving foreground enclosing a stationary island;
no new localization policy, weakened gate, or production activation is approved merely by 11/12.
Actual Node/Python worker resource verification proceeds independently using generated snapshots.

Architectural assessment does not authorize an enclosure-based localization exception. A broad
moving layer surrounding a stationary island can produce the same pixels and motion models as
camera movement with counter-moving localized foreground. Hull enclosure, persistent IDs, and
small displacement cannot select the physical background in that pair. The proposed exception
is therefore not implemented; v5's conservative ambiguity bypass remains intact.

Release has a user-owned acceptance decision: permit selective default-on attempts with whole-job
fallback when a supported competing layer exists, or add an explicit background-authority reference
or limited-scene prior. The current 11/12 result is retained as failed required-usefulness evidence;
it is not retrospectively converted into a pass. Resource checks and real multi-frame worker
integration continue independently. Two-frame nonidentity jobs must retain their documented
abstention behavior; successful integration smoke coverage uses three or more frames without
mocking the active admission plan or weakening source/output checks.

### Selective automatic acceptance authorized

The Owner explicitly selected **Selective automatic**: keep stabilization attempts default-on,
but use original framing whenever supported competing motion makes correction ambiguous. This
changes required usefulness in the ambiguous camera-plus-local-motion case; accuracy, zero
negative false accepts, crop, source preservation, timing and resource gates remain unchanged.
No enclosure heuristic or background-authority assumption is introduced.

The original frozen v5 qualification stays **11/12**. A separate selective-contract verification
passes **12/12**, requiring source/rendered RGB hash equality, identity matrices, a full viewport,
and honest `anchor_disagreement` fallback for the approved ambiguous case. Other cases retain
their unchanged frozen acceptance. The private receipt is `selective-acceptance-v5.json`; it
records the original failure hash and does not rewrite candidate or fixture metadata.

Actual Node-controller/Python-worker resource checks pass on six-frame 720p and 4K camera scenes
and a dominant-foreground negative. The 4K worker peaked at approximately **183.5 MiB**, completed
in **10.153 seconds**, and had a maximum observed stall of **2.8 seconds**, under the unchanged
256 MiB / 120-second / five-second limits. Lossless source snapshots match frozen RGB hashes;
encoding-file verification ran twice and staging leases were removed. This proves bounded worker
preparation, not H.264 encoding or live-photo usefulness. Resource receipt SHA-256:
`771fc96295b8cc948c7ae69aecde72a2f761c8e2377abf8dd3d20f0891b5c22f`.

Real multi-frame integration passes 48 Node and 38 Python tests. Three-frame jobs use the actual
shared admission/worker path and produce verified derived files; the original two-frame setup is
retained as an explicit whole-baseline abstention test. No profile override or mocked plan creates
the real-worker success.

The first integrated local gate is not accepted: Node tests passed but strict branch coverage was
99.99%, three worker functions exceeded the complexity cap, and the robustness test file exceeded
the size cap. Integrated review also requires no-op output to say original framing was kept, not
"Stabilized". Bounded fixes have separate ownership; no coverage, size, complexity or release
threshold is waived. Full browser/visual acceptance and publication remain owed after integration.

The coverage, complexity, test-size and no-op-copy findings were closed with focused parent
verification and independent review. The next clean-candidate run encountered write/SQLite I/O
failures in inherited tests that allocated under `/tmp/opencode` rather than the gate's controlled
disk-backed `TMPDIR`. Read-only diagnosis found approximately 7.7 MiB remaining in the user's tmpfs
quota despite larger filesystem-wide free space. Five test scratch sites now honor `os.tmpdir()`,
with unique private children and unchanged cleanup. These test-only changes were independently
reviewed; the previously failing suites pass focused checks. A loaded combined check encountered
a timeout, while the unchanged private-copy suite passed in isolation. No timeout, safety check,
coverage threshold or production Blue Whale behavior is waived; exact local acceptance remains owed.

The durable retry exposed additional recovery/smoke scratch sites with the same quota bypass.
These now honor controlled `os.tmpdir()`; debug browser captures use Playwright-owned output
paths. Parent focused verification passes 50 recovery, 41 sensor, and five smoke lifecycle tests,
and independent review preserves private child ownership, cleanup, and test assertions.
The instrumented qualification child had no explicit temp override and reproduced `errno: -122`
while writing its reconstruction script. It now receives only its already-validated canonical
private scratch directory as `TMPDIR`; shared environment allowlists and sandbox-private `/tmp`
are unchanged. Parent verification passes all 19 instrumented tests. No synthetic source or live
care data is rewritten by these scratch corrections.

With controlled scratch integrated, the next durable gate passed 12,844 tests and failed only
two unchanged 30-second integration budgets. Both reproduce in isolation. Independent diagnosis
identified unnecessary durable schema initialization commits in DLA export/restore targets and
late rejection of an already-occupied rehearsal report destination. Separate bounded writers now
batch code-owned schema creation atomically and preflight occupied report paths. They must retain
foreign-key enforcement, exact schema/identity bytes, nested transaction ownership, rollback,
restore checkpoints, and final exclusive report creation. Full archive/preview/apply and CLI
rehearsal tests remain real; their timeouts and acceptance gates are not raised or waived.

Parent focused acceptance passes 108 schema/export/restore/crash/composition tests; strict schema
coverage is 100% across 75 focused tests. Independent rollback review confirms transaction/header
atomicity and caller-owned savepoints. The combined real archive composition and report-rehearsal
checks pass 18 tests in approximately 26.8 seconds total with unchanged per-test timeouts. The
occupied-report preflight retains valid input records, source hashes, report inode/mode/bytes,
zero database work and final exclusive-create race protection. Its final safety review and the
next clean-candidate full local acceptance remain owed before publication.

The next durable run passed 12,857 tests and failed two five-second V10 store tests. Independent
diagnosis identified approximately 62 separately committed fixture-initialization statements,
not a production store defect. The test fixture now batches only its existing V7 schema, version
and seed rows; real migrations remain outside that transaction. All 19 suite tests pass in
approximately 11 seconds instead of 74 seconds in the focused baseline, without changing
timeouts, synchronization settings, read-only/source-immutability assertions or snapshot cleanup
checks. Final review and exact full local acceptance remain required; no prior failed run is passed.

## TS-00 authorization and execution boundary

The Owner authorized execution of the initial qualification plan, its reviewed PR and local acceptance,
on 2026-10-09. This authorizes synthetic fixtures, a standalone alignment prototype, independent
verification, matched clips, and a documented go/narrow/no-go result only. It does not authorize
TS-01/TS-02, production rendering changes, a UI toggle, persistent caches, or live-photo inspection.
The subsequent delivery request does not turn qualification into production feature activation.

## Current TS-00 outcome — v2.1 passes bounded synthetic qualification

### Publication acceptance

PR #904 carries the complete TS-00 qualification
slice over current Blue Whale source `66fc3784`. Integrated head `4707c57b` / exact tree
`c42ee47bbd343e2f22e98424a1ce75e32ee86d9d` passed all **39 local commands** in run
`56ef17c5-89af-42ab-9aad-b1ab48db71dd`, including every blocking browser and visual stage. Parent
receipt reuse and the actual pre-push hook independently accepted the same candidate. Independent
algorithm, security, fixture, parity, cumulative, and integration reviews approved their bounded
scopes. GitHub Actions are not the acceptance source for this Owner-authorized delivery.

The final tracker closeout changes no production source and receives exact-tree acceptance before
merge; the corresponding final receipt is recorded in the PR. TS-00 completes the authorized
qualification plan only. The repository tools and retained comparison pack are its delivery;
there is no live app rollout, rendering toggle, backup operation, data rewrite, or sensor activation.
TS-01/TS-02 remain unimplemented and require separate authorization.

The first v2 heldout evaluation established correct numerical behavior on all 17 scenes but failed
the 4K memory gate. The approved memory-only correction now passes **17/17 cases** with **exact
source and rendered RGB hashes, matrices, status/reasons, viewports, verifier metrics, and portable
snapshot metadata parity** against that evaluation. The six-frame 4K job remains aligned, with
observed worker peak RSS reduced from 363.58 MiB to **162.30 MiB** under the unchanged 256 MiB gate.
Registration, geometry, crossfit, profile, fixtures, acceptance verifier, and dependency versions
are unchanged. This is a parity/resource verification on an observed set, not a second fresh
accuracy holdout.

- Run: `memory-parity-v21-01`; full scope, both freezes verified, `candidate_passes: true`.
- Candidate v2.1 freeze SHA-256: `592b954a32f110bc85ecb4ca42bd7bdb9ddbcabe493181ae152f3dc4130025dc`.
- Fixture freeze SHA-256: `84424a91940b70b9eea169dd6be318bbf0ba7e02390c2e4beb895b8b3eb25a3c`.
- Summary SHA-256: `98a3876e980a7fb0c6246ab8db2c6941e8942b966cd9bef148cecdb2ced30986`.
- Receipt SHA-256: `832e60b272a7e782d2b61955d404d0e1c5ae5507537eb2d04f16e3d47cc3898b`.
- Reference pixel-parity record SHA-256: `04da0214a003213766579e3dcf41f36b8b2c326dd8e80b59752b07be68283bf1`.
- Parent-integrated vision and runner checks pass **222 tests at 100% statement and branch coverage**;
  Python lint passes with test-file exclusions disabled.
- Updated v2.1 comparison run `comparison-v21-01` produced 35 clips across translation, rotation,
  longer mixed motion, a static-shadow control, and 4K alignment. Parent verification checked every
  clip SHA-256 and equal paired frame counts, PTS, and durations for hard cuts and cross-fades.
  Its receipt SHA-256 is `f6c5f72958b499bbbd48b76c3926eb4f0c9366703c99ce1d69a543a227c09ff2`.
  This five-case subset correctly exits 3 and records only selection success, not full qualification.
- Publication whitespace checking found one trailing blank line in the frozen motif module. The
  format-only correction receives new freeze records rather than overwriting prior receipts.
  Catalog, truth, image, and metadata identities remain exact. Final formatting-only fixture freeze
  SHA-256 is `3f93daa5f89921acd3cf36d70d478b52aa89cbd5a6e6a99149ee707964ed9800`; candidate freeze
  SHA-256 is `a17a83f587f72d850431176a85ffb1e417822e114f61a8d0d1ae020840e2d22b`.
  Run `memory-parity-v21-02` again passes 17/17, with exact outputs and maximum RSS 162.60 MiB.
  Receipt SHA-256 is `0494a18fb4558e19827a6ed02e2eda5e3d505d5ca65729b1f416dddbb07bf525`;
  its summary hash remains unchanged. Exact local publication acceptance remains separate.

The publication candidate integrates `origin/master` `66fc3784` (Blue Whale #901–#903). Its only
shared changed file is the generated project index, which is regenerated from both trackers.
No Blue Whale source is modified by this lane. The old-base gate was interrupted as superseded;
the integrated candidate requires its own full local gate and changed-risk review before push/merge.

**Bounded decision:** the revised candidate meets the frozen synthetic qualification gates. This
does not establish usefulness on arbitrary real enclosures, qualify long 4K sequences, authorize
production rendering/UI work, or replace exact local publication acceptance. The dominant-layer
negative moves outside the supported motion envelope and therefore proves envelope rejection only;
an in-envelope coherent moving layer remains a future fresh-control requirement, not a proven
capability. V1 failure and first-v2 memory-failure records below are retained unchanged as history.

## TS-00 v1 qualification receipt — v1 candidate is NO-GO

### Owner-authorized iteration

Following the v1 no-go explanation, the Owner requested an algorithm iteration. This authorizes
diagnosis and a bounded revised candidate, not production integration. The original 34 cases are
now observed regression inputs; fresh independently generated heldout fixtures must be frozen
before evaluating the revision. Accuracy, viewport, source-preservation, and rejection requirements
remain unchanged. V1 source and evidence are retained privately as `candidate-v1-source` and the
receipts below; a future revision must not overwrite that record or conceal the first failure.

The v2 precision-tracking candidate passed 50 focused tests at full branch coverage. Parent execution
of the observed v1 regression catalog passed 32/34 cases, with 20 aligned jobs; the old rotation and
4K weak-reference cases still bypass. This is regression evidence only, not fresh qualification.
The final accuracy, static no-op, viewport, and rejection gates were not relaxed. Fresh heldout
generation and independent algorithm review remain prerequisites to freezing and evaluating v2.

### V2 first fresh holdout receipt — superseded resource failure, retained

The reviewed v2 algorithm was frozen before candidate execution on 17 independently generated
`heldout-v2` cases. The first full evaluation (`fresh-holdout-v2-01`) passed 16/17 cases. All eight
required moving jobs aligned within the unchanged numerical, valid-pixel, and viewport gates;
all three stationary confounders preserved exact full-canvas identity. All five negative controls
bypassed, and the noise nuisance aligned within its gates. The sole failure was the six-frame
4K aligned job: **363.58 MiB** observed worker peak RSS exceeded the unchanged **256 MiB** budget.
It passed geometric and pixel checks, but that does not authorize relaxing the memory requirement.

- Fixture freeze SHA-256: `84424a91940b70b9eea169dd6be318bbf0ba7e02390c2e4beb895b8b3eb25a3c`.
- Candidate/evaluator freeze SHA-256: `ade419dfb50669fefdbb307ec4a0c13c2aea5ca46b177aeed1d4a2e610b1d107`.
- Full summary SHA-256: `6c8d94e010a782e7c476ba3ee6092c70e964aa332d5b17c2c1cb54a0814de3bf`.
- Receipt scope is full; fixture and candidate verification both passed. Candidate qualification is
  **false**, because one required resource gate failed. The prior v1 no-go evidence is retained.

The subsequent correction was memory-only: retain one fixed reference and one current frame for planning,
then render and stage one frame at a time. It must reuse one admission/geometry implementation,
preserve registration/profile/fixture/verifier bytes, and prove transform and output parity against
the first v2 receipt. A new implementation freeze and complete same-fixture resource rerun are
required. This rerun verifies a mechanical buffering correction, not a fresh statistical holdout
claim or permission to tune the already observed scene set. Production integration remains outside
this milestone.

### Historical publication holds — full local acceptance still required

The reviewed candidate has no full local acceptance receipt yet. Three disk-backed full-gate
attempts exposed unchanged sensor/auth/migration test deadlines under host contention; the
qualification ownership inventory and snapshot-launcher compatibility issues were corrected and
their focused tests reviewed. A fourth, policy-compatible RAM-backed attempt was interrupted when
available host memory fell below 2 GiB, to avoid affecting shared services. Its Node corpus passed
12,050 tests, but browser/visual acceptance did not complete, so it is not a full-gate receipt.
No timeout, coverage,
inventory, or acceptance policy was weakened. No sensor, auth, or migration file was changed.

All qualification evidence below remains valid; commit/push, PR merge, and delivery remain held for
a successful unchanged full gate in a suitable resource window. Private failure logs are retained.
The staged worktree is retained without altering the primary checkout's Blue Whale work.
The Owner requested a further unchanged-policy retry: all 12,050 Node tests passed, while a camera
timeout test exposed an overwritten signal capture during a bounded retry. The test now records
each request's own signal and asserts all three stalled requests are aborted; all 38 focused camera
tests pass without changing production code, retry cadence, deadlines, or coverage policy.
Two further RAM-backed retries still failed unchanged suites; the last failure included native-engine
preflight and 60/120-second multiprocess deadlines, plus frontend acceptance. The latest retained
failure run is `ae637046-ccd5-4788-ba96-e9fd846e876f`. No successful full-gate receipt exists, so the
reviewed work remains staged and unpublished. Further acceptance needs a sufficiently provisioned
validation window/host or separately authorized investigation by the affected test owners; no
Blue Whale scope was absorbed and no acceptance threshold was relaxed.

The 34-case synthetic catalog establishes no stabilization benefit for this candidate. The corrected
complete run (`full-numerical-02`) passes 14 cases and fails 20: all 19 required moving-frame cases
bypass, and `tuning_identity_shadow` applies a non-identity correction and unnecessary crop to a
stationary scene. All nine negative controls bypass correctly. The two nuisance cases also bypass;
the stationary foreground control preserves its baseline through bypass. These finite synthetic
results are not accuracy estimates for real enclosures.

**Historical v1 decision:** do not integrate v1 into production. V1 qualification closed with a no-go result;
TS-01/TS-02 remain planned, unimplemented, and unauthorized. No image-selection rules, source photos,
care records, sensor authority, backups, runtime mounts, schedules, or live services changed. Delivery
is the isolated qualification tooling and evidence, not a live timelapse feature or application rollout.

### Controlled evidence and preservation

- The generator and independent verifier do not import candidate geometry helpers. The verifier
  checks every output pixel in bounded row chunks, known-transform landmark residuals, chronological
  metadata, and exact baseline preservation. Bypassed/invalid alignment metrics are `null` and explicitly
  not applicable; they are not averaged into error or jitter statistics.
- Five representative cases produced 35 clips: hard-cut and cross-fade before/after pairs,
  side-by-side comparisons, and full-FOV baselines. Parent verification checked every clip hash and
  matched paired frame counts, PTS, and durations. `comparison-videos-01` retains the moving-frame
  bypass, static baseline, static-shadow defect, unrelated-view rejection, and 4K bypass examples.
- Original synthetic PNG snapshot hashes and input IDs/timestamps were verified unchanged. Private
  evidence is retained outside Git; reproduction is documented in the
  [qualification contract](../features/timelapse-stabilization-qualification.md).
- The corrected run uses Linux `/proc/self/status` `VmHWM`, measured after exec and staging. Observed
  maximum child RSS was **229.86 MiB**, from the six-frame 4K job, which **bypassed before alignment**.
  This does not qualify 4K aligned rendering or longer sequences. Maximum observed worker wall time
  was **1.120 seconds**; the largest per-job average was **0.187 seconds per input frame**. Neither
  figure is a per-frame watchdog or a general performance guarantee.
- The static-shadow defect retained 95.77% of the original area (`[3, 2, 313, 235]` from 320×240).
  Its measured landmark residual p95 was 0.1004 normalized pixels and residual temporal jitter RMS
  was 0.0563 normalized pixels. Small errors do not satisfy the explicit static no-op contract.
- Independent contact-sheet inspection found no visible improvement, black padding, or obvious
  stretch. Translation before/after panels showed the unchanged fallback. The shadow correction
  was not visually discernible as motion at contact-sheet scale; its failure is numerical, not a
  claim that the video visibly worsened.

### Required moving-frame cases and recorded bypass reasons

| Cases | Split | Reason |
| --- | --- | --- |
| `tuning_trans_025`, `tuning_trans_075`, `tuning_trans_subpixel`, `tuning_rot_025`, `tuning_rot_075`, `tuning_scale_0995`, `tuning_scale_1005`, `tuning_mixed` | Tuning | `estimator_disagreement` |
| `tuning_trans_050` | Tuning | `insufficient_inliers` |
| `tuning_rot_050` | Tuning | `insufficient_matches` |
| `heldout_trans_sinusoid`, `heldout_rot_return`, `heldout_4k_small_mixed` | Heldout | `poor_reference` |
| `heldout_trans_persistent`, `heldout_rot_sinusoid`, `heldout_scale_sinusoid`, `heldout_mixed_sinusoid`, `heldout_mixed_persistent` | Heldout | `estimator_disagreement` |
| `heldout_mixed_return` | Heldout | `insufficient_matches` |

### Evidence identity and superseded measurement

- Corrected summary SHA-256: `b8d3c49195a64258f3dd9df6ff7d59825ab8c4f8032a16030717c2d82e397846`.
- Numeric profile SHA-256: `83f7fb757a34d1452e465a49df853c0f80551c8507f4bda4c027f791026f96ee`.
- Catalog SHA-256: `5d319f166644068e3bcb3ee616c04af2dd6837a0ad874abc5d4b5cfb28c50b7b`.
- Generator SHA-256: `6cbfbd54a24b2057e88dec136dfa8c895380aeb38a8af6572432f052d86c5533`.
- The first run (`full-numerical-01`) is retained as superseded evidence. Linux `ru_maxrss` inherited
  pre-exec parent memory history: an independent reproduction reported 106,120 KiB while the child's
  exec-reset `VmHWM` was 11,624 KiB. **Every first-run RSS figure and RSS-based verdict is invalid**;
  none is used for acceptance. The corrected run kept identical catalog, generator, candidate geometry,
  registration, stabilizer, and numeric profile hashes. Only measurement/reporting was corrected.

### Review, acceptance, and future qualification

Independent geometry and runner-security reviews closed their bounded findings. The final integrated
review and exact local `npm run ci:all` acceptance are recorded with the carrying PR before merge;
GitHub Actions are not the acceptance source for this Owner-authorized delivery. Focused validation
requires 100% statement and branch coverage across vision and all four runner modules.
Parent-focused acceptance passed 131 tests at 100% statement and branch coverage; all newly added
Python files were also linted with test-file exclusions disabled.

A reviewer identified a fixture/candidate pixel-coordinate offset bounded by 0.07 normalized pixels.
It cannot change these verdicts because no moving case aligned. The frozen fixtures were not changed;
coordinate-convention refinement is a follow-up for a new qualification version. The six-intensity
resampling tolerance is an admission gate, not a universal bound on OpenCV rounding. Any future
candidate needs a new freeze, justified interpolation checks, and fresh heldout evaluation; do not
relax this run's gates or retune against its now-observed heldout cases.

## Architectural Vision and Scope

Project Timelapse Stabilization introduces an **opt-in, render-stage 2D stabilization pass** for
timelapse video generation in Gaia Terrarium Tracker. It reduces small apparent 2D framing shifts
between selected photos without altering frame selection, changing image-quality filtering, or
introducing biological computer-vision or physical diagnostic claims.

### Origin and Architectural Separation (2026-10-09 Decision)

On 2026-10-09, the project owner directed: *"scrap this whole CV plan; keep only stabilization into
its own Timelapse improvement project."*

Following this directive:

1. **Keeper AI Scope Separation:** The broader computer vision roadmap (KA-FE0 through KA-FE3:
   private archive benchmarks, camera quality metrics in care reports, weekly sampled-best
   playback, scene stability classification, and plant/foliage optical coverage) was formally
   retired and withdrawn in [Project Keeper AI](project-keeper-ai.md).
2. **Dedicated Geometric Focus:** Stabilization was extracted into this standalone tracker as a
   focused video rendering capability. It operates strictly on derived render copies at video
   compilation time and has zero connection to animal welfare monitoring, keeper logs, or care
   reporting.
3. **Initial scope decision:** Owner approval initially covered scope planning only. The later
   TS-00 authorization above permits isolated qualification; production staging and video pipeline
   modifications remain outside the authorized milestone.

---

## Observable Outcome

When enabled by the user during timelapse export, the feature produces a **visibly smoother timelapse
video** generated from the **exact same frames** selected by the existing Daily Best or All Photos
selection algorithms:

- **Identical Frame Selection:** Zero change to existing quality measurements (`focus_score`,
  `detail_score`, `saturation_mean`, `brightness_mean`, `underexposed_pixel_pct`,
  `condensation_pct`, `out_of_focus`), thresholds, filter eligibility, Daily Best ranking and
  tie-break rules, chosen frame IDs, frame chronology, or timestamps.
- **Small 2D Transform Corrections:** Applies supported small translation, rotation, and scale
  corrections exclusively to intermediate derived render copies during staging.
- **Bounded and Explicit Crop Budget:** Maintains a qualified valid field-of-view (FOV) and
  retained-area budget. Does not introduce black border padding as observed data, does not invent or
  inpaint pixels, and does not silently truncate edge content beyond the approved crop budget.
- **Predictable Fallback:** When stabilization cannot be reliably computed or exceeds the crop budget,
  unsupported frames are preserved unaligned or the entire render gracefully falls back to the
  standard unaligned output with an explicit diagnostic reason.
- **Zero Biological or Physical Overclaiming:** Stabilized alignment is reported as
  "alignment-supported", never "camera verified stable". Diagnostic output reports aligned counts
  and retained viewport area without false confidence percentages or welfare assertions.

---

## Architectural Boundaries and Invariants

### 1. Render-Stage Processing Only

Stabilization executes strictly as an **on-demand render-stage processing step** within the existing
timelapse lifecycle (`lib/services/timelapse.js`, `lib/timelapse-frame-staging.js`). It does not run
as a persistent daemon, background crawler, or scheduled service.

### 2. Fixed Render Reference and Fit Plausibility

- **Fixed Reference Frame:** Uses a fixed render reference frame across the sequence rather than an
  unconstrained drifting chain. The system does not assume or claim that physical terrarium
  hardscape has been verified.
- **Method Support and Disagreement Checks:** Evaluates registration consistency across multiple
  alignment checks. Rejects reflections, non-finite values, singular matrices, and implausible fits.
- **Conservative Fallback on Uncertain Fit:** Refit rejection depends strictly on numerical and geometric
  support under poor image presentation (such as low structural detail, specular glare, or ambiguous
  features), not on detecting physical causes. There is zero new fog or mist inference. When an alignment
  fit is uncertain or unsupported, the frame simply falls back to unaligned presentation.

### 3. Valid FOV and Crop Budget

- **No Black Border Padding:** Video frames never use black padding or artificial border extension
  presented as observed terrarium data.
- **No Inpainted Content:** The pipeline never synthesizes, hallucinates, or inpaints missing border
  pixels.
- **Crop Budget and Valid Viewport Intersection:** The uniform viewport must lie **wholly inside the
  intersection of valid warped pixel supports of ALL rendered frames** (including the identity support of
  any unaligned fallback frames), not a bounding box around masks that could enclose invalid corner pixels
  after rotation. Every published pixel must represent valid observed source data, with no outside border
  padding or inpainting. Both allowed fallback modes (per-frame unaligned presentation or whole-job bypass)
  must enforce a consistent fixed canvas retained area; if the sequence cannot satisfy the qualified valid
  viewport budget, the entire job falls back to the existing unaligned render to prevent unsafe mixed
  framing, with zero frame selection changes. The exact crop budget and bypass policy will be frozen during
  TS-00 qualification evidence before implementation (documentation only; no thresholds chosen in advance).

### 4. Preservation and Fallback Rules

- **Zero Frame Loss:** The pipeline never quietly drops an admitted frame, skips a selected date, or
  substitutes an alternative frame to simplify stabilization.
- **No Selection Warping:** The stabilizer never warps unrelated views, alters chronological frame
  order, or compresses date gaps.
- **No Diagnostic Blame:** Stabilization failures never produce hardware warnings, camera health
  alerts, or bracket-slippage fault notices.
- **Immutable Source Media:** Original photos, historical sensor data, `*-observations.jsonl`, and
  application backups remain completely untouched.
- **Clean Failure and Cancellation:** Aborted, cancelled, or failed render passes publish zero
  partial, corrupted, or orphan video files.

### 5. Staging Integrity and Disposable Cache

- **Stat-Identity Validation:** Staged frames verify source identity (`dev:ino:size:mtimeMs:ctimeMs`)
  before applying transforms, honoring existing staging contracts in `lib/timelapse-frame-staging.js`.
  Original photo files and stat checks are verified before staging AND before encoding.
- **Disposable Transform Cache Keying:** An optional transform cache is keyed by `(terrarium_id,
  source_frame_identity, reference_frame_identity, profile_code_version)` (along with source coordinate
  raster geometry if not already bound to the profile), storing calculated 2D transforms and support
  diagnostics **as values** (never putting output transforms in the lookup key). The cache is optional,
  bounded, and disposable; on a cache miss it recomputes, and on runner busy or failure it falls back cleanly
  to the existing render.
- **Cache Boundary and Media Immunity:** Integrates within existing container cache boundaries rather than
  preselecting a new hardcoded cache path prior to integration (no actual cache creation during planning).
- **Zero Authority Status:** The cache is disposable, excluded from application backups, and sits
  outside keeper data stores. Cache loss or eviction costs recomputation time only and never halts
  rendering.
- **No New Vision Daemon:** Does not introduce a separate vision daemon, background queue, or
  long-running external service.

### 6. Independence from Cloud and Setup Prerequisites

- **Arbitrary Terrariums:** Operates across arbitrary enclosure dimensions and configurations without
  hardcoded terrarium identifiers, camera models, or multiplexer channels.
- **Demo Mode Isolation:** Fully testable in Demo Mode using local synthetic test fixtures with zero
  network access.
- **Zero Cloud or LLM Integration:** Contains zero calls to Google Gemini, cloud APIs, or external
  network endpoints.
- **No Bioactive or Inventory Gates:** Geometric video stabilization requires no Bioactive habit mode,
  plant inventory, or manual ROI definitions.

---

## Explicit Non-Goals

The following capabilities are explicitly outside the scope of Project Timelapse Stabilization:

- **No Plant or Foliage Analysis:** Zero green-mask segmentation, foliage growth or loss tracking,
  botanical health scoring, biomass calculation, or canopy coverage estimation.
- **No Animal or Resident Inference:** Zero resident detection, animal activity tracking, behavior
  monitoring, or welfare inference.
- **No Environmental or Moisture Sensing:** Zero glass condensation tracking, misting detection, or
  surface wetness estimation.
- **No Care Reports or Analytical Metrics:** Stabilization transforms are never published to Data
  Reports, keeper journals, or telemetry exports.
- **No Google Gemini or Multimodal Integration:** Camera frames and transform parameters are never
  submitted to Gemini or any external API.
- **No New Frame Selection Criteria:** Daily Best ranking and selection logic remains strictly
  unaltered; stabilization never acts as a tie-breaker or selection filter.
- **No Physical Hardware Diagnostics:** Does not infer camera mount stability, bracket looseness, or
  physical enclosure disturbance.
- **No Automated Camera Control:** Does not adjust camera settings, pan/tilt/zoom actuators, or
  hardware exposure.
- **No Vision Platform Restoration:** Does not restore Project Mind Eye or create a general-purpose
  computer-vision engine.
- **No Reintroduction of Retired CV Roadmap:** The broader CV proposals retired from Keeper AI remain
  closed and are not reintroduced under this project.

---

## Milestone Ledger

| ID | Status | Deliverable | Acceptance Evidence Path |
| --- | --- | --- | --- |
| TS-00 | Complete — bounded synthetic qualification | V2.1 passes numerical, preservation, and resource gates; delivered as isolated qualification tooling, not a production feature. | PR #904; frozen 17-case holdout and exact memory-parity receipt above; 162.30 MiB aligned 4K peak; 222 focused tests at full branch coverage; 39-command local acceptance and independent reviews; v1/v2 failures retained. |
| TS-01 | Planned | Integrated vertical slice: opt-in render stabilization, fallback, and diagnostic telemetry. | Single production integration owner across worker (`vision/`), staging (`lib/timelapse-frame-staging.js`), and render pipeline (`lib/services/timelapse.js`); opt-in configuration flag; seamless fallback to existing unaligned render on unsupported frames or crop violations; light diagnostic telemetry reporting aligned count and retained area; stabilization-off path preserves exact existing frame selection IDs, ordering, timestamp durations, export options, staging contracts, and encoder invocation unchanged, with byte-identical derived data where current pipeline has a deterministic byte contract (and decoded video/metadata parity otherwise); preserves original photo byte immutability without new quality thresholds or default changes. |
| TS-02 | Planned | Integrated release qualification, visual verification, and UI synchronization. | Visual regression testing across sample timelapses; memory, CPU, and concurrency benchmarking within existing render limits; UI toggle and details integration designed with @designer and synchronized with `DESIGN.md`, `/style-guide`, and visual baselines; full local CI gate pass (`npm run ci:all`). |

---

## Milestone Dependency Graph

```text
TS-00: Qualification, Synthetic Fixtures & Frozen Contracts
  |
  v
TS-01: Integrated Vertical Slice (Render Stabilization + Fallback)
  |
  v
TS-02: Release Qualification & UI Synchronization
```

---

## Known Backend Vision Files and Integration Targets

When implementation is authorized, the following existing codebase components form the integration
surface:

- `vision/timelapse_quality_metrics.py`: Retained Python worker for image metric computation.
- `vision/analysis_profile.py`: Profile definitions and OpenCV worker execution boundaries.
- `lib/timelapse-quality-runner.js`: Subprocess lifecycle and concurrency manager for vision workers.
- `lib/server-wiring/timelapse-service-group.js`: Server composition root wiring for timelapse
  services.
- `lib/services/timelapse.js`: Daily Best frame selection (`pickDailyBestFrames`, ~line 500) and video
  preparation pipeline (`prepare`, ~line 667).
- `lib/timelapse-frame-staging.js`: Intermediate frame staging, stat-identity verification, and
  temporary directory cleanup.
- `public/app/features/core/timelapse-controls.js`: Frontend timelapse controls, filter switches, and
  export configuration.

### Existing Focused Checks for Future Validation

When implementation begins, future validation will use the following existing focused tests before
broadening to the full test suite:

```bash
npx jest --runInBand --coverage=false \
  tests/timelapse-quality-selection.test.js \
  tests/server/timelapse-daily-best.test.js \
  tests/timelapse-frame-staging.test.js \
  tests/timelapse-quality-runner.test.js
npm run test:vision
```

*(Note: These tests validate existing baseline quality and staging contracts. No code or test gates
are executed during this docs-only planning phase.)*

---

## Accepted Risk Ledger

| Risk Description | Severity | Accepted Rationale & Engineering Mitigation |
| --- | --- | --- |
| **Render Staging CPU and Memory Overhead** | Medium | Computing 2D image transforms and warping derived render copies increases staging time and memory use during export. **Mitigation:** Transforms execute only on derived render copies for opt-in jobs; worker execution is strictly serialized within existing timelapse job concurrency limits; uncached transform calculation respects job timeout boundaries. |
| **Crop Budget and Field-of-View Reduction** | Low | Applying 2D stabilization requires cropping borders to a uniform valid viewport, slightly reducing peripheral field of view. **Mitigation:** Strict crop budget ceiling frozen during TS-00; if required crop exceeds budget, the job automatically falls back to unaligned rendering; zero black border padding or invented pixels. |
| **False Registration on Optical Confounders** | Low | Water droplets, changing shadows, or moving residents may deceive naive registration algorithms. **Mitigation:** Multi-check registration plausibility; rejection of singular, non-finite, or implausible fits; fallback to unaligned frames whenever alignment support is inconclusive. |
| **Cache Invalidation on Media Mutation** | Low | Ephemeral transform cache could retain transforms for replaced or modified photos. **Mitigation:** Cache key incorporates terrarium scope, source and reference frame stat identity (`dev:ino:size:mtimeMs:ctimeMs`), registration profile, and stabilizer code version; transforms and support diagnostics are stored as values; any identity change triggers an immediate cache miss and recomputation. |
