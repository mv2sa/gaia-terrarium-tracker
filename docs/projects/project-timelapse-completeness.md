---
project: "Timelapse Completeness"
description: "Preserve selected timelapse frames and explain rendered range, exclusions, and sampling."
status: complete
availability: "current"
availability_note: "Selected-frame preservation and rendered-range, exclusion and sampling explanations remain implemented."
current: "3.12.7/393cff99 deployed with verified source, health and unchanged mounts/controls; owner acceptance unconfirmed."
next: "Owner verifies a new dated video; retain rollback and let the primary checkout's owner reconcile its staged sensor work."
updated: "2026-10-27"
---

# Timelapse Completeness — execution tracker

## Objective and authority

Issue #917 asks whether timelapses start too
recently or omit available frames. The owner approved the investigation plan and authorized its
implementation, verification, independent review, normal PR/merge workflow, app-only deployment,
and safe cleanup. Production recordings and append-only keeper history remain read-only. No sensor
recovery, backup/storage migration, credential, hardware, platform, or held operation is authorized.

Observable outcome: every admitted source is represented in chronological order under the selected
presentation mode; the UI explains the actual range and distinguishes exclusions from intentional
Daily Best sampling. Output-frame counts alone cannot establish source-frame completeness.

## Investigation evidence and limits

Read-only inspection of the October 11 deployment (3.12.6) established:

- The Gaia archive started June 1, 2026 at 08:00 camera wall time. At selection there were 2,810 owned
  sources through October 10; 105 historical exclusions left 2,705 measured sources, 172 current
  quality exclusions left 2,533 admitted sources. The encoder and MP4 both reported 2,533 frames.
- The first decoded output matched June 1 08:30; the 08:00 source was historically excluded.
  The final selected source was October 10 18:30, but the final decoded outputs matched 18:00.
- Default JPEG concat timing is 25 fps while All Photos assigns 1/30 second per source and requests
  30 fps output. A read-only concat probe found 422 adjacent timestamp collisions among 2,534 input
  packets including the terminal repeat. Selected and output counts can agree despite substitutions.
- Approximate grayscale matching suggested 425 missing source representations and 425 duplicates.
  This is diagnostic evidence, **not an exact identity count**: similar adjacent photos and image
  filters limit that method. Synthetic identifiable fixtures must decide regression acceptance.
- A prior Daily Best render selected 131 dates. Its video was overwritten, so its decoded endpoints
  cannot be established retrospectively. The selector's bounds were June 1 12:30–October 10 16:00.
- The current archive had 22 newer October 11 sources; its first arrived after selection. June 14
  had no source frames and June 13 had a shortened window. These are availability observations,
  not proof of a capture cause. Other-enclosure sources were correctly rejected by ownership.
- Blank ranges are unrestricted. Dates and minutes are inclusive; clock ranges apply every day,
  not just at date endpoints. Camera filename wall time is compared directly without timezone
  conversion. The investigated installation used America/Los_Angeles; this is not a universal default.

The earlier claim that equal selected/output counts ruled out encoder loss was refuted by decoded
endpoint and timestamp evidence. Retention loss and stale output were not found for the inspected
render. Private images, observation records, paths, credentials, and raw transcripts are not retained here.

## Execution brief

- Integration owner and validation owner: parent session. Isolated branch based on `996b22fd`;
  unrelated dirty sensor-recovery work in the primary checkout is preserved.
- Read-only prerequisites completed and reconciled: oracle encoder qualification; explorer
  gate/release/deployment map and bounded toolset failure diagnosis.
- Frozen additive API: [coverage contract](../features/timelapse-coverage.md). Selection accounting
  owns the service/selection helpers and tests; encoder owns concat, routes, preparation passthrough
  and synthetic encoder tests; designer owns public UI and frontend/browser tests. Parent owns
  shared contract decisions, tracker/index, integration, review, and release.
- Acceptance: identifiable synthetic JPEG/PNG fixtures through real FFmpeg for both modes,
  crossfade on/off, singleton/two-frame/long sequences, endpoints, chronology, exact duration/count,
  failure retention and cancellation; focused selector/range/status tests; full exact-candidate
  `npm run ci:all`; independent read-only review before merge/deployment.
- Deployment cadence: one integrated app-only milestone after reviewed/gated merge; verify source
  revision, health and rollback reference, then provide owner checks. Deployment is not acceptance.
- Monitoring: OMOS logs confirm qualified status transport, enrolled parent/children and a
  300,000-ms backstop. Cold-start unrelated lanes are not covered; a timed check has not yet been
  observed. No recurring prompts, monitor sessions, config edits or provider reordering are used.

### Implementation qualification and preparation

The independently checked 90-test baseline passed three focused selector/Daily Best/route suites.
An earlier focused invocation accidentally let Jest consume test paths as ignore-pattern arguments
and timed out running unrelated suites; its result is not acceptance. Explicit `--runTestsByPath`
and the ignore override last fix that diagnostic invocation without changing repository policy.

The encoder contract uses image `option framerate 30000`, durations derived from rounded absolute
microsecond boundaries, two terminal look-ahead source repeats, and the exact expected output cap.
Successful exit must also report a valid exact terminal frame count and `progress=end` before
publication. Padding is not source selection. At one source per 30-fps output frame, All Photos
cannot promise a visibly resolved 10-ms dissolve without changing duration; preserve source IDs
and existing duration rather than manufacturing extra transitions.

The first selection implementation independently passed 73 tests across four suites. Integration
inspection found two must-fix concerns despite those passes: invalid explicit dates were normalized
to unrestricted selection, and globally counting availability removed the existing range-pruning
guarantee, making narrow renders fail on more than 100,000 out-of-range entries. That consequence
came from the parent's initial enumeration instruction, not a hidden specialist change. Restore
bounded selected-range behavior and distinguish unavailable global metadata from empty availability;
never weaken the prior large-archive acceptance test. Encoder and UI work remain independent.

Independent advice confirmed the correction: authoritative range-pruned selection retains its
original entry/depth budgets and zero-out-of-range-read default; render preparation explicitly
opts into a separate bounded inventory probe. Global counts/bounds are nullable if budget/fault
or in-range identity/membership reconciliation fails, while selected counts/bounds stay exact.
Unrestricted/clock-only traversal reuses its inventory. Cancellation propagates, partial counts
are discarded, and inventory is described as observed rather than an atomic publication snapshot.
Invalid explicit limits must fail before archive work and return HTTP 400, never normalize to all.
The parent amended the shared contract; selection and UI owners are correcting their existing lanes.
The active encoder owner will receive the route/preparation amendment after its terminal handoff,
not through a second overlapping writer. Missing filename seconds retain minute precision.

The selection correction independently passed 108 focused tests and lib lint. The original
`timelapse-archive-bounds` pruning test file is byte-identical to `origin/master`; optional inventory
failures, races and cancellation, precision and fail-closed service ranges have dedicated cases.
The corrected UI independently passed 52 frontend tests, six timelapse browser cases without
snapshot updates, frontend build, documentation and bundle checks. Measured JS is 500,586/510,976
bytes and CSS 146,571/156,672 bytes; no budget changed. Desktop/mobile known, unknown-old-video,
and unavailable-inventory screenshots are undergoing separate read-only visual inspection.

Exact-gate outer scratch is private disk-backed storage with safe ancestry. An initial candidate
parent under an existing group-writable cache directory was rejected during preflight and the new
empty child removed; no existing cache directory permissions were changed. The runtime logs
still establish enrollment/arming, not an observed timed surveillance tick; do not overstate it.

The encoder lane independently passed 176 tests across five suites, including 36 real-FFmpeg
synthetic tests through the production list/encoder. The matrix verifies JPEG and derived PNG
identities, endpoints and order; All Photos 2,533-source exact identity sequences; Daily Best
37-source fractional-duration and 100/131-source minimum-duration cases; and failure retention.
Host FFmpeg is 8.0.1; qualification against the deployment's Bookworm FFmpeg remains owed.
Integration corrections are queued in the same encoder session: raw HTTP invalid-range rejection
before render mutation, explicit render-preparation inventory opt-in, and rejection of records
after terminal progress. No current encoder claim discharges these requirements.

Independent static screenshot inspection found no material visual issue in known range, unknown
old-video and incomplete-inventory desktop/mobile states. It does not establish interactions or
keyboard accessibility; the browser tests provide that separate evidence. Independent read-only
code review of stable selection/UI is in progress and excludes the active encoder scope until its
terminal handoff, preventing approval of a moving candidate.

The first independent code review found one must-fix UI regression: hiding the player before the
Generate POST meant a rejected request hid a valid retained video until reload. The parent
confirmed the code path and requested hiding/reset only after successful server acceptance, with
400/busy/network failure regression tests. Approval remains pending that correction and final
encoder review. Two non-blocking follow-ups are retained below rather than silently expanding scope.

Extracting the production encoder moved its approved FFmpeg execution callsite. The parent found
the source-ownership inventory still named the old route location, observed the inventory contract
fail, changed only its callsite/source pointers to the shared encoder, and independently passed
all 11 source-ownership tests. No executable privilege or allowlist was broadened.

All writer lanes are terminal and reconciled. The encoder/route correction independently passed
239 tests across six suites; raw invalid ranges fail closed, inventory enrichment is explicit,
and records after terminal progress cannot certify an encode. The downloaded list carries portable
cap instructions. The parent ran all 36 real-FFmpeg identity tests inside the pinned Bookworm
runtime image, with read-only source/dependency mounts, no network and disposable synthetic
scratch: all passed, including both source formats, modes, crossfade states and long sequences.
The live application was not restarted or used to generate recordings during this qualification.

The rejected-Generate regression has five before/after witness cases (reported failing before the
fix, passing afterward). Parent inspection and a 130-test frontend run verify preserved prior
video/coverage/selection on 400, 409, 503 and network failure, with reset only on server acceptance.
An older stabilization-footer fixture still expected footer quality while mounting the new full
coverage panel; it now explicitly exercises the panel-absent footer fallback without removing its
quality assertion. Normal panel behavior is separately covered. Final build/bundle checks passed
at JS 500,591/510,976 bytes and CSS 146,571/156,672 bytes. Full-gate and final review remain pending.

Final independent read-only review approved the integrated 53-file candidate with no must-fix
issues. The parent also passed 79 uploads/shutdown/source-ownership integration tests. The first
full exact-candidate run on tree `e7952fa49d525954e99d97ecbad6e4c7f074916b` failed: the rename
inventory rejected this new tracker's hardcoded repository URL, and dead-code analysis reported
five new exports. The Node run passed 13,272 tests but failed the same live rename-inventory test;
2,496 frontend and 1,063 sensor tests passed. Late browser/visual gates were not reached, so this
is explicitly failed evidence, not acceptance. Preserve the issue identity through the project
context/session link and remove the redundant hardcoded URL; correct export visibility/syntax,
without adding baseline exceptions, dummy uses or gate waivers. A fresh full run remains required.

The parent independently passed the corrected rename checker and 44 rename tests. Export cleanup
removed genuinely unused visibility, used one supported literal helper export declaration and
named real-test imports; the used range error constant remains shared with the route and actual
response assertions. No route behavior or static-analysis configuration changed. Dead-code analysis
reports zero findings against its unchanged empty baseline, and 192 focused tests passed. All four
style-guide browser cases also passed without baseline updates. The fresh full gate must still run
every declared command; previous partial passes are not a reusable acceptance receipt.

Initial private toolset provisioning failed when GCC temporary writes hit `/tmp` user quota, not
because the compiler was absent or the mount was noexec. A controlled compile in private disk
scratch succeeded. The incomplete toolset was explicitly retired, preserving diagnostics. A first
programmatic retry failed before preparation because its execution wrapper omitted UTF-8 output;
the corrected retry retains official preparation checks and uses process-local umask `077` and
disk-backed subprocess scratch. No dependency, policy or user configuration was changed.

Provisioning then stopped because ShellCheck was not present in trusted system directories. The
existing caller-owned ShellCheck 0.10.0 and Hadolint 2.14.0 Linux x64 executables were inspected and
supplied through the supported explicit-tool preparation inputs. Re-preparation completed; the
parent independently resolved the prepared toolset and confirmed readiness and cleared locks.
Source-manifest digest: `81eaf6b79efe2d5b11d617b6cda17146087efa2ae2fb1d69990f387bf9b0aa27`.
Toolchain digest: `cce8978ab33f585b699d4300e5f5df9e023a2777aca874402c6a4da6b3f3bbc9`.
Dependency digest: `1e6d88b5a3492bd44e4c6cc95de1f420cd57ed32e8583c3bb1ff156c768b10de`.
This is preparation evidence only; full candidate acceptance remains pending.

## Milestone ledger

| Milestone | State | Evidence / next step |
| --- | --- | --- |
| TC-00 investigation and qualification | Complete | Independent encoder contract and delivery map reconciled; 90 baseline tests passed. |
| TC-01 integrated implementation | Complete | Parent verified 239 encoder/route tests, 108 selection tests, 130 frontend tests and 36 real-FFmpeg Bookworm cases. |
| TC-02 verified repository delivery | Complete | #922 merged as `393cff99`; exact 39/39 local gate and independent review, identical merged tree verified. |
| TC-03 app-only deployment and handoff | Complete | Dual 3.12.7 images verified; app-only deployment healthy, changed source hashes verified; owner acceptance separate. |

## Repository delivery and release checkpoint

The fresh exact candidate passed all 39 local commands, including all three blocking visuals:
run `619ac258-e021-4d2a-a4a7-7f820950845e`, 1,362.876 seconds, tree
`82afac9df0de252ced1447241c85cf6980e7ef49`, comparison base `996b22fd`. Both the implementation
commit `b3a96201` and merged #922 source `393cff99f9f9b93a62282abad97b01ceb1bc3856` have that
identical reviewed tree. The parent verified the merge ancestry and no source change at merge.

Full evidence: 751 Node suites / 13,273 tests passed (five existing skipped suites, 14 skipped
tests), both Node coverage policies passed, 2,496 frontend tests, 1,063 sensor tests, 517 vision
tests, browser cases 193/2/12/7, and visual cases 60/2/13. Independent review approved the full
candidate and the final six-file export/reference delta with no must-fix findings.

This isolated worktree had the normal Husky path configured but lacked its ignored generated
shims, so the initial commit/push did not execute them. The standard repository installer restored
them without changing tracked files. Before PR creation the parent ran the official pre-push API
against the original new-ref update, verified fresh commit-context checks and exact receipt reuse,
and confirmed the candidate fingerprint unchanged. An earlier foreground audit exceeded 120
seconds and was not counted as success; the bounded background audit completed successfully.

Post-merge hosted CI run `38223285333` failed before starting any job. Its annotation states that
account payments/spending limits prevented execution; there is no hosted test result or regression
evidence. This is recorded as blocked hosted execution, not a passed CI run or a blanket waiver.
The owner explicitly authorized exact local validation as the source of truth and non-required
hosted runs not delaying delivery. No branch protection was bypassed; normal merge reported CLEAN.

Release 3.12.7 availability was checked in Git, the append-only ledger and both image namespaces,
then reserved at the verified merged source using the dry-run-first reservation tool. No existing
ledger line was altered. The feature branch was provably merged and deleted locally/remotely;
the same clean integration worktree now owns only release evidence/ledger work. App publication
and deployment are still pending at this checkpoint; they must not be mistaken for acceptance.

## Published and deployed milestone

The normal dual-image publisher built only merged source `393cff99` from the committed reservation,
with amd64/arm64, SBOM and provenance attestations. Parent independently reran both namespace/platform
verification and embedded version/revision/format checks, then pulled the immutable deployment ref.

- Version: **3.12.7**; revision: `393cff99f9f9b93a62282abad97b01ceb1bc3856`; data format: **2**.
- Shared dual-namespace index: `sha256:adcfffcf399c2a8ebd45c73677a546a5ed2673c949968ca0dd0069b48807ef23`.
- amd64: `sha256:cb453be1eb4ccdee05da99e5bec51678d263cb8f531e858f290d8ef6a284ce14`.
- arm64: `sha256:f2af18cba0d70c1a2e2d0c0570bcda8107bc7164e5c2176a420662dd3302970a`.

App-only rollout used the existing ordered base/internal/dormant-recovery Compose profile,
`--no-build --no-deps --pull never --force-recreate app`, after its fail-closed preflight. Only the
immutable image-ref line changed; every other environment byte was proven unchanged. No pinned
Compose image mirror existed, so no Compose file was edited. A private pre-change environment
copy and runtime inventory retain rollback evidence; no credentials or configuration contents are
committed here.

Post-deploy checks established healthy state, zero restarts, user `10001:10001`, all ten mounts
unchanged, identical restart policy, network MTU **1280**, and the version API reporting the exact
version/revision/format. All **17 changed runtime source files** in the running image matched the
Git source hashes for the verified merge. All nine unrelated user working files matched their
preflight hashes. No original recording, keeper history, sensor authority, held operation or Pi
deployment was rewritten or activated. No production timelapse was regenerated for qualification.

The primary checkout's safe fast-forward was refused because staged `sensor-authority-store-v10`
test work overlaps upstream. The parent verified every user-file hash unchanged and left that
checkout on its existing master commit, with private patch backups. Do not force/reset/stash that
work to satisfy housekeeping; its owner must reconcile it separately. The owned feature branch is
already deleted; release-evidence branch/worktree cleanup follows its normal merge.

### Rollback

Retain the previous verified 3.12.6 image at
`sha256:c0b4a188c2fd7a2d05f1c4917ea3018686cc04d783e9fde555a9b651cacc8090`.
If rollback is required, restore only the prior image ref (or the retained private environment
copy after proving no later owner edits), repeat the same three-file Compose preflight and app-only
recreate, then verify 3.12.6/`b7b952d2`, healthy state, zero restarts, mounts, user and MTU. Never use
`compose down`, remove volumes/recovery data, migrate stores, or deploy the Pi for this rollback.

### Owner verification (not yet accepted)

1. Refresh the deployed app and open Settings → Timelapse & Capture. The optional range stays
   collapsed. Existing older videos may honestly show coverage unavailable; restarting the server
   does not invent their source range. Reload does not retroactively repair older encoded videos.
2. Choose **Keep Dated Backup**, leave the range blank and generate a new Daily Best video. Expect
   selected camera-clock bounds/count, separate encoded-frame count and explicit one-per-day
   sampling/quality/historical/unavailable categories. A date with no source is not fabricated.
3. Try a short **All Photos** range. All Photos should present each admitted source once in order;
   the output count equals admitted photos. Filters may intentionally omit sources. Time limits
   apply every day, inclusively through the end minute, in the filename clock without conversion.
4. Download the source list with the same controls: dates, clocks, switches and sensitivities
   match Generate; manual encoding requires the file's cap instructions.
5. A rejected start should retain the prior visible video, coverage and saved choice. A failed or
   cancelled render keeps existing video bytes and never gives it the attempted job's coverage.

Deployment and synthetic/source verification do not imply human acceptance or physical camera,
animal-care, capture-schedule or gap-cause qualification. The admitted-source identity regression is
exact on synthetic fixtures; the original 425-photo live-match estimate remains approximate.

## Scope boundaries

Keep quality thresholds, ownership, arbitrary terrarium support, source immutability, staging safety,
stabilization fallback and cancellation intact. Do not reclassify an unavailable or unparseable
timestamp as valid. Use synthetic fixtures for tests; no production regeneration or deletion is
needed to implement the fix. Adjacent feature requests require separate scope authorization.

## Follow-ups outside #917

- `routes/timelapse.js`: an existing failed/cancelled job can leave its attempted poster on the
  surviving previous video. Bind posters to published artifact identity in a separate follow-up,
  as coverage is now bound; no old-video coverage is fabricated in this fix.
- `public/app/features/core/render-status.js` / `timelapse-player.js`: saved videos without a poster
  show “Camera preview unavailable” even when no poster was expected. Consider a separate saved-clip
  no-preview state; current coverage already says generation details are unavailable.
- `lib/timelapse-archive-availability.js`: inventory budget explanations classify the existing
  enumerator's bounded error text. A structured budget code would reduce future copy coupling;
  current failures remain safe null metadata and do not block requested-range rendering.
