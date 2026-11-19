---
project: "Timelapse Storage"
description: "Earlier storage refusal and explicit smaller-render recovery without losing source photos."
status: active
availability: "current"
availability_note: "Approved storage feedback and smaller-render recovery are deployed in verified 3.16.25; physical Owner UI acceptance remains."
current: "#1111/#1112 source is focused-verified and independently reviewed; earlier 3.16.25 recovery UI Owner checks remain separate."
next: "Hold uncommitted before full CI. On Owner direction, approve the preview, run the exact gate, then prepare commit and merge."
updated: "2026-11-18"
---

# Timelapse Storage — execution tracker

## Objective and authority

Issue #1087 requests earlier low-storage feedback, an explicit smaller-render recovery action,
and an assessment of whether the storage requirements are proportionate. The Owner chose earlier
warnings and smaller-render recovery rather than automatic daily scheduling, then authorized
in-depth planning, implementation, verification, independent review, source delivery and deployment.
The Owner also authorized an isolated feature branch/worktree and safe cleanup of that clean,
provably merged lane. Existing unrelated projects and operational holds remain unchanged.

The observable outcome is a storage-constrained keeper seeing actionable feedback before avoidable
photo evaluation, using the existing explicit mode/range controls without silent changes to the
requested selection. Originals and the previous successful video survive refused/failed attempts.

App-only deployment follows reviewed, gated source delivery and an approved visual preview. The
parent will confirm the live restart immediately before applying it. Deployment health is distinct
from physical Owner acceptance. No migration, raw-photo deletion, retention policy, new scheduler,
hardware/provider activation, platform modification or unrelated cleanup is authorized.

## Investigation and requirements assessment

- Daily Best is one qualifying photo per date, not an automatic daily generation job.
- Private snapshot staging currently follows full quality selection. It uses the temporary-storage
  filesystem, which may differ from both original-photo and saved-video filesystems.
- The existing shared staging cap is 4 GiB. Available-space checks retain
  `max(1 GiB, 10% of filesystem capacity)` and deliberately over-reserve during copying.
- Generating a video adds temporary/output bytes; it does not reclaim originals. Deleting an
  existing generated video is not a guaranteed remedy for temporary-storage pressure.
- Earlier checks must not estimate Daily Best from unfiltered All Photos bytes. Exact selected-source
  checks and write-time checks remain necessary even after an early storage-floor probe.
- Measurement unavailability, actual insufficient headroom, quota/write errors and cleanup failures
  must not be presented as interchangeable operational diagnoses.
- Defaults and safety accounting are not weakened merely to suppress the error. Any proposed change
  requires measured justification and independent review.

### Read-only deployed storage observations

The healthy running application identifies version **3.16.24**, revision
`c6db33e4c8a3766acade9bf2351227f664c4fb07`. A bounded, read-only Node `statfsSync` query
inside that application observed temporary storage with **489,997,189,120 total bytes** and
**47,182,659,584 available bytes**. The existing percentage rule requires
**48,999,718,912 reserve bytes**, already greater than available space before any snapshots.
Consequently a smaller date range or Daily Best cannot pass that observed storage floor.

Original-photo storage had **7,937,302,376,448 total bytes** and
**3,959,372,460,032 available bytes**. The output filesystem reported the same capacity as
temporary storage, with **47,182,532,608 available bytes**. Distinct device identities do not
establish independent underlying capacity (container overlay and bind mounts can share storage).
These are instantaneous observations, not quota visibility or guaranteed future headroom.
No photo contents, private names, environment values or credentials were collected or changed.

This is concrete evidence for reviewing the unbounded percentage reserve, not authorization to
discard safety headroom. Independent advice must incorporate the observation before the contract
is frozen. Retain both the former rule and the rationale/evidence for any reviewed replacement.

### Final measurement-informed policy decision

Independent advice reconsidered its initial keep-default recommendation after the deployed
measurements. The accepted candidate policy is
`max(1 GiB, min(ceil(10% capacity), 4 GiB))` for scratch and output floor checks.
The ceiling applies only to the percentage component; preserve existing explicitly injected
absolute floors, the aggregate staging cap, conservative double accounting and write-time checks.
No new environment/configuration knob or unwritten-allocation counter is introduced.

The observed former floor exceeded available bytes by **1,817,059,328 bytes**. The proposed
floor is **4,294,967,296 bytes**, leaving **42,887,692,288 bytes** above it. Even the conservative
8 GiB double charge for the entire shared staging budget leaves another approximately 31.94 GiB
at that observation. This arithmetic does not cover arbitrary output growth, quotas or external
writers. Parent independently recomputed the exact byte comparisons and 2/8/10/16/32/40/64/256/1024
GiB capacity transitions, exit 0.

The policy intentionally reduces protected headroom above 40 GiB capacity; below that capacity
the former default is unchanged. The 4 GiB ceiling is tied to the existing aggregate permitted
snapshot/derived allocation, not a per-enclosure budget. This bounded tradeoff resolves demonstrated
complete refusal without redesigning concurrency accounting.

The shared public contract is [Timelapse storage](../features/timelapse-storage.md): failure-only,
attempt-scoped allowlisted diagnostics, no fit guarantees, no auto-render and no silent setting
changes. Below-floor, quota, unavailable-probe and cleanup failures lead with their real remedy,
not a smaller-selection promise.

Evidence references: `lib/timelapse-frame-staging.js`, `lib/timelapse-stabilization-status.js`,
`lib/services/timelapse.js`, `lib/server-wiring/timelapse-service-group.js` and `routes/timelapse.js`.
Related #1068 owns action-local accessible error placement; preserve that behavior.

## Dependency-aware execution brief

The parent is the sole integration, shared-contract, documentation and acceptance owner.

1. **TS-00 — contract and baseline.** Independent read-only storage-risk advice and UI/test/delivery
   reconnaissance establish the additive diagnostic shape, refusal timing and recovery semantics.
   Source baseline: `d597a8ed1aeeaa711fda9323eb64caa590d49907`.
2. **TS-01 — backend.** A bounded implementation lane owns staging/preparation helpers, timelapse
   service/wiring, route diagnostic projection and their backend tests. Preserve one render engine.
3. **TS-02 — UI.** After the shared contract is frozen, a designer lane owns browser controls,
   render-status recovery, required fragments/styles, affected frontend/browser tests and previews.
   It may run in parallel with TS-01 because writer scopes do not overlap.
4. **TS-03 — integration and review.** Reconcile actual diffs and focused evidence; inspect the
   synthetic storage-measurement results. Obtain independent code and visual review. Show the actual
   reviewed preview to the Owner before the expensive full gate.
5. **TS-04 — delivery.** Finish feature contract, tracker/index and generated artifacts; run the
   repository's exact integrated full gate, then reviewed PR/merge, immutable app-only release and
   authorized deployment. Verify revision, health and rollback evidence.
6. **TS-05 — closeout.** Retain meaningful evidence and Owner checks. Use the supported documentation
   closeout policy if applicable; remove only this clean, provably merged branch/worktree.

Every writer receives concrete owned paths and focused acceptance commands. Reviewers are
independent and read-only. Terminal summaries are claims until the parent inspects artifacts and
runs acceptance. Native completion notifications drive reconciliation; no polling sessions,
configuration changes or provider-chain overrides are introduced.

## Verification plan and current evidence

The smallest existing backend baseline is:

```sh
npx --no-install jest --runTestsByPath tests/timelapse-frame-staging.test.js \
  tests/timelapse-staging-derived.test.js tests/server/timelapse.test.js \
  --coverage=false --runInBand
```

Parent execution on the baseline passed: **3 suites, 160 tests, exit 0**. Borrowed checkout
dependencies provide focused diagnostic evidence only, not authoritative full-gate acceptance.

Required new evidence includes early rejection before quality work, exact selection admission,
safe/public diagnostics, unchanged source/old-video bytes, concurrent/falling-space behavior,
unavailable measurement and quota errors, cancellation/cleanup ownership, confirmed alternative
submission, preserved drafts/range, stale-scope suppression and keyboard/mobile recovery.
Use controlled synthetic inputs and injected filesystem statistics; never fill live disks or
mutate real photos to reproduce pressure.

Final acceptance is `npm run ci:all` with the repository's qualified worktree-private toolset and
verified private SSD scratch. All blocking browser/visual commands remain required.
Initial read-only doctor reports missing worktree toolset/hooks and an active shared heavy-run
admission; do not clear another run's locks. These preparation concerns do not stop planning or
focused implementation.

### Implementation and focused evidence

The backend implements the shared bounded reserve, non-allocating early scratch/output probes,
selected-source admission, failure-only sanitized diagnostics and actual-directory pre-encode
recheck. Copy-time accounting and the 4 GiB shared cap remain unchanged. Output floor checks
conservatively include outstanding scratch commitments because device identities alone cannot
prove independent backing storage.

Narrow Node write boundaries distinguish scratch concat-list, output directory/publication,
quota and exhausted-space faults without interpreting arbitrary FFmpeg errors as an errno.
The concat scratch directory is captured immediately for cleanup even if writing its list fails.
Failed concat cleanup retains a per-enclosure retry handle and blocks a replacement for that
enclosure until the retained cleanup succeeds. Failed cleanup after publication does not claim
the previous video was the only artifact retained.

Parent acceptance passed **12 suites / 398 tests**, exit 0: existing staging, derived, isolation,
stabilization status/integration/runner, route/controller/demo/server tests plus the two new storage
and HTTP-storage suites. A later focused rerun of those two new suites passed **56 tests**, exit 0.
Server wiring passed **8 tests**; architecture, complexity, file-size and zero-finding dead-code
checks passed. Explicit test-hygiene inspection of the two new test files found zero violations.
These are focused diagnostics, not a full-gate receipt.

Synthetic evidence includes the exact observed filesystem geometry, rounded reserve transitions,
floor/selection separation, unknown observations, actual write quota/exhaustion, output-specific
failure/recheck, retained-video bytes, after-publication cleanup, and selection-mode isolation:
four eight-byte candidate photos exceed a 20-byte cap as All Photos, while Daily Best stages
two eight-byte winners. A decreasing-availability model admits a 150,000-byte lease but refuses
after 65,536 bytes are copied when conservative remaining headroom fails; the reservation is
not silently discounted for materialized bytes.

### Runtime/delegation limitations

The fixer launch was rejected before admitting a writer because its selected model did not
support the configured preset variant. No child execution or overlapping fallback writer
was enrolled. The parent completed the bounded backend scope without changing model policy.
The standard independent-review lane subsequently exhausted its provider account quota without
usable review. Retained-session continuation also encountered a location-mismatch rejection;
the independent storage/data-integrity replacement exhausted the same account pool without
usable review. The retained advisor was moved into the approved worktree through the official
session API to reconcile the location mismatch; native lifecycle now marks it running, but no
terminal backend review is yet available. Do not send another live prompt or treat that bookkeeping
as proof that a review instruction was accepted. These runtime failures are not successful review
evidence and do not waive review or acceptance.

Native read-only specialist status capability is unavailable on this host; terminal notifications
and explicit error evidence are available. No periodic monitoring coverage is claimed. Host/client
code, model chains, cooldowns, user configuration and retries remain unmodified.
The client currently exposes no native external-gate wait source. Shared heavy-run admission
belongs to another live validation process; do not reclaim it or launch competing heavy work.

### Initial UI qualification and independent review

The parent inspected the designer's actual UI/artifact diff and independently passed **153 tests**
across six focused Vitest files, **12 tests** across the existing error-placement and new storage
browser specifications, frontend build, unchanged bundle budgets, design and documentation-size
checks. The routed DESIGN pointer was consolidated without adding a ratchet exception.
Measured main JS is **766,618 / 782,336 bytes**, CSS **194,350 / 210,944 bytes** and Chart runtime
**208,522 / 229,376 bytes**. This evidence covers the initial preview, not later amendments.

The Owner explicitly authorized a one-off Azure GPT-6.1 Sol override for independent review after
the configured review providers were quota-blocked. Saved model policy and budgets remain unchanged.
Independent code review approved the integrated precommit candidate with no material findings;
its attempted Jest rerun was permission-denied, so the parent executions above remain the test
evidence. Independent visual review inspected eight actual synthetic desktop/phone/enlarged-text
images, found no must-fix issue and noted that screenshots alone cannot establish scrolling or
saved-video separation. Parent browser tests separately established those interactions.
Neither review grants full-gate, committed-head, deployment or physical-device acceptance.

### Owner preview amendment

The Owner reviewed the actual independently inspected preview and requested removal of everything
after the Storage details disclosure because source mode and date controls are already available.
This supersedes the initial duplicated Use Daily Best / Adjust date range actions, sampling
qualification paragraph and trailing saved-video note. Retain action-local guidance, available/
reserve observations and expandable details; use the existing explicit controls rather than
another mode-confirmation workflow. Safety, data preservation, honest operator guidance and
no-auto-render requirements remain unchanged.

The same designer session owns this bounded amendment and its focused tests/previews. Initial
visual approval was not granted; obtain approval of the amended preview before the expensive gate.
Retain the earlier qualification as historical evidence, not acceptance of the revised UI.

### Amended preview accepted and delivery preparation

The parent reconciled the minimal-panel implementation and independently passed **155 tests**
in six focused Vitest files, **13 tests** in the two scoped browser specifications, frontend build,
bundle, design and documentation-size checks. The panel ends at the native Storage details
disclosure; the duplicated actions, trailing notes and confirmation scaffolding are absent.
Measured main JS is **764,455 / 782,336 bytes**, CSS **194,060 / 210,944 bytes** and Chart runtime
**208,522 / 229,376 bytes**. No budget was raised or unrelated baseline refreshed.

Fresh independent source review approved the amended precommit candidate without material findings.
Independent visual review inspected eight fresh desktop/phone/enlarged-text images and approved
the revision for Owner inspection, with screenshot scope limits explicitly retained. The Owner
then approved the actual minimal preview. This completes the visual dependency before full CI;
it is not physical-device, live storage, committed-head, release or deployment acceptance.

Shared heavy-run admission became clear and upstream remained at the original base. The first
setup wrapper refused unsafe optional-tool input ancestry before provisioning; task-owned private
copies allowed the documented controlled-toolset preparation to complete. Hook verification then
exceeded a foreground timeout before writing generated shims. Process/artifact inspection confirmed
no remaining Node consumer and no generated shim directory; a bounded-background continuation
completed with hooks and dependencies independently verified ready. No user configuration,
tracked hook source, dependency manifest or gate policy was changed.

Structural preflight passed architecture, complexity, zero-finding dead-code and project-doc checks.
Explicit new-test hygiene identified three conditional assertions in the UI tests; the same
designer owns a test-only correction preserving the approved production UI. These findings are
must-fix before the full gate, not a reason to grandfather or bypass it.

The test-only correction is now reconciled: immediate enclosure hiding, cancellation completion
and new-attempt completion have isolated unconditional witnesses; stale-poll cases use fresh
parameterized fixture state. The parent independently passed explicit four-file test hygiene
with **zero violations** and the six-file Vitest selection with **158 tests**, exit 0.
Production/visual bytes remain unchanged, so the Owner's minimal-preview approval and browser
evidence remain valid. Architecture, complexity, zero-finding dead-code, source lint, file-size,
project-doc and whitespace preflights pass. Final acceptance and immutable-head review remain
the source-delivery boundaries, not these focused checks.

The pinned dependency installation emitted inherited deprecation/security warnings, including
Multer 1.x. No dependency upgrade is included here; retain that warning as a separate follow-up
for a scoped dependency/security assessment rather than silently widening this storage change.

### Exact-gate admission and local checkpoint

The first integrated `npm run ci:all` invocation refused snapshot admission because a different
live local-CI run acquired shared heavy-run ownership. Available disk/inodes and SSD classification
were sufficient, but shared admission was active. **No application test commands ran and no
full-gate acceptance receipt was produced.** This is an admission refusal, not a test pass or an
application regression. Authoritative process identity confirmed another validation lane owns it;
do not steal or remove its lease, cancel its work or weaken admission.

The reviewed, focused-verified and Owner-preview-approved source can be retained as a local
checkpoint while final acceptance waits. Commit checks and immutable-head review do not authorize
push, merge, image publication or deployment without the mandatory exact full gate. Keep all those
delivery boundaries pending; continue the remaining unblocked checkpoint/review work.

## Milestone ledger

| Milestone | State | Evidence / next step |
| --- | --- | --- |
| TS-00 contract and baseline | Complete | 160 baseline tests passed; deployed measurements and independent advice establish bounded reserve policy. |
| TS-01 backend | Focused verified | Parent implemented after rejected fixer admission; 398 tests pass; independent review pending. |
| TS-02 UI | Focused verified | Approved minimal UI; 158 final Vitest tests, 13 browser cases and explicit test hygiene pass. |
| TS-03 integration and review | Integrated candidate | Frozen reviewed source is composed with BW-C08-a and test maintenance; combined focused checks and final candidate-bound review remain. |
| TS-04 source/release/deployment | In progress | One combined full gate, normal reviewed source delivery and immutable app-only rollout remain; no separate lane gate is claimed. |
| TS-05 closeout and cleanup | Pending | Final evidence and safe owned cleanup follow verified delivery. |

## Combined delivery handoff (2026-11-14)

The Owner requests one combined full-CI candidate with test-artifact maintenance and BW-C08-a,
followed through application deployment. The parent verifies clean source commit
`f2479d197011ea76e60e50cb23ad164c3c2ff155`, tree `7f20b77c65eb689d3d06d73f5959aea2c80543a7`,
on the shared `d597a8ed` base, then imports all production, UI and test bytes unchanged. The only
shared conflict is the generated project index; it is regenerated from the composed trackers.
The approved minimal panel still ends at Storage details, with existing mode/date controls and
all preservation/no-auto-render requirements intact.

Existing exact-source code review, visual review and Owner preview approval remain evidence for
those unchanged bytes, not a combined full-gate receipt. The source worktree remains frozen while
the parent performs combined focused checks, complete acceptance and final independent review.
Deployment uses a new immutable combined artifact after reviewed/gated source delivery, with fresh
cutover approval and retained rollback evidence. Live disk-filling, automatic scheduling, photo
deletion and unrelated backup/key/adoption operations remain outside this authorization.

The parent independently passes the combined focused selection under verification umask `022`:
**398 Timelapse Node cases plus four fixture-cleanup cases**, **158 frontend cases**, and **32 browser
cases** covering both Timelapse specifications, Ghost Edits and unchanged first-paint controls.
Build and bundle checks pass at the previously measured 764,455-byte JS / 194,060-byte CSS output;
no budget is raised and all imported production/UI bytes remain unchanged. Independent integrated
source review approves without material findings. The smoke inventory expectation is synchronized
to the one added recovery spec, retaining the zero-browser-visual-comparison requirement.
The one complete combined gate and normal reviewed source/release/deployment chain remain owed.

### Combined gate guard corrections

Combined run `14ce9131-8c8d-418f-a8ec-3365d10e0462` fails two Node integration guards before browser
and visual execution: a second inventory still expected 46 smoke specs, and the settings CSS
partial had reached 812 lines against its unchanged 800-line cap. The run is not acceptance.

The inventory now expects exactly 47 and explicitly includes the storage-recovery specification.
Designer extracts the exact native-control/validation suffix into a consecutive CSS partial,
leaving 734 and 78 lines. Ordered source bytes and the 194,060-byte generated stylesheet remain
identical; no UI behavior, rule, copy, cascade, baseline or budget changes. Parent passes all
58 cases in the three complete guard suites plus build/bundle, CSS/JS lint, size and hygiene.
Independent review approves the repairs; the Owner-approved preview remains applicable to the
unchanged rendered bytes. Complete revised-candidate acceptance remains required.

### TS-04 source delivered, rollout held (2026-11-15)

The combined application source merges in PR #1091 as
`7699060a1a250b9b70656f820386719122e75996`, tree `e2c92824b0eb711f9ceea9085a60916ff2b32b7d`.
Exact combined run `94270bf7-9c19-4b3d-a245-8c2bcd4dfb83` passes all 43 commands, including every
browser/visual command, and actual independent source review approves the accepted tree. The
Owner-preview-approved Timelapse bytes remain unchanged; source qualification is not physical acceptance.

PR #1092 reserves **3.16.25** for that application revision. Both registry namespaces and runnable
architectures are independently verified at immutable index
`sha256:3132a296a471f8b02c567a11963859380b51bd7dd32b5f1146b17944260c72a9`.
The later host deployment-diagnostic source in PR #1094 does not change this image's version or
application revision, and no new build or version is implied by that tooling refinement.

A newly qualified read-only deployment plan establishes positive source/target compatibility and
receives independent review and fresh app-only authorization. Its first apply refuses before
authority consumption, environment replacement or app start: target-leg final verification reports
`metadata-mtime-mismatch`, role `authority-wal`, in run `2696826f-89c6-47b4-b352-8d4fe86fd01d`.
This names a failed stability predicate, not a corruption or writer-identity diagnosis. The original
healthy **3.16.24** application and environment remain unchanged. The conditionally permitted
additional attempt is not admitted because the unused approval has expired; no second apply runs
and no authorization/state workaround is performed.

| Delivery milestone | Latest state |
| --- | --- |
| TS-03 exact source acceptance and review | Complete for the combined accepted source, without changing approved UI or preservation contracts. |
| TS-04 source and immutable release | Complete: attributable application merge, canonical reservation and verified 3.16.25 artifact. |
| TS-04 application rollout | Blocked and unperformed; live remains 3.16.24 pending a fresh reviewed authorization path. |
| TS-05 keeper acceptance | Pending separate Owner checks after an authorized, verified rollout; #1087 remains open. |

Implementation availability in the index is source-backed **current**, explicitly not a deployment
claim. After a future verified rollout, the Owner's read-only checks remain:

1. Confirm the approved Timelapse panel ends at **Storage details** with the intended guidance.
2. Passively open the existing mode/date controls and confirm no render begins automatically.
3. Confirm existing source photos and the prior successful video remain accessible without deleting,
   replacing or rendering anything.
4. Confirm the running release identity, then record separate UI acceptance or an explicit issue disposition.

No automatic daily job, scheduling, live disk-filling fault, retention change, migration or source
photo/video deletion is performed. Original selection controls, earlier refusal and preservation
contracts remain fixed; unrelated backup/key/adoption and C08-b holds are not lifted.

### TS-04 deployed and verified; TS-05 Owner checks remain (2026-11-15)

The separately authorized fresh guarded cycle preserves every earlier plan/state/failure byte and
the original qualified implementation, mount/ACL, environment/render, image and compatibility
boundaries. Its new exact plan receives actual independent review before fresh app-only consent.
Native approval, the first apply and a separate verify all exit 0; the permitted second attempt is
not used. No earlier failed or expired operation is relabeled successful, extended or replayed.

Parent verifies the current application is healthy on **3.16.25**, revision
`7699060a1a250b9b70656f820386719122e75996`, data format **2**, immutable index
`sha256:3132a296a471f8b02c567a11963859380b51bd7dd32b5f1146b17944260c72a9`.
The verified journal, consumed approval and native verification match the exact retained plan and
platform/config identities. Runtime remains non-root `10001:10001`, with nine unchanged bind mappings,
host port 3003 and MTU 1280. Only the image reference changes in the environment; the actual prior
3.16.24 image/config and private environment preimage are retained as separately authorized rollback
evidence. All old failure and expiry records remain intact.

The approved storage feedback and smaller-render recovery are now deployed. The existing panel,
mode/date controls and source-media preservation behavior have not been altered since their accepted
source and preview. No automatic render, live storage-filling fault, source photo/video deletion,
retention/scheduling change, migration or unrelated backup/key/adoption action is performed.

| Final feature boundary | State |
| --- | --- |
| TS-04 source/release/application rollout | Complete: accepted source, verified immutable artifact, fresh reviewed authorization, native apply and separate verification. |
| TS-05 physical/UI acceptance | Pending the Owner's read-only panel/control/original-media checks above; deployment health does not substitute for them. |
| Issue #1087 | Remains open until Owner acceptance or an explicit alternate disposition. |
| Broader operational work | Original-media, backup/key/adoption, C08-b, scheduling and retention holds remain unchanged. |

Project status remains active solely for those separate Owner checks/disposition; source-backed
current availability now also has verified deployment evidence. The primary peer checkout remains
explicitly untouched. No new render is needed to perform the passive acceptance checks.

## Follow-up — quality cache and proof-based size refusal

[#1111](https://github.com/mv2sa/terrarium-tracker/issues/1111) makes quality measurements durable
and additive, with a confirmed clear action for the selected terrarium.
[#1112](https://github.com/mv2sa/terrarium-tracker/issues/1112) uses known required bytes to refuse a
provably oversized request before launching the quality worker. The existing floor, exact staging
admission, and write-time safeguards all remain; uncertain filtered candidates are not counted as
required allocations. The previous #1087 deployment and separate Owner acceptance are unchanged.

- Parent owns integration wiring, storage compatibility, documentation, and acceptance. Separate
  implementation lanes own the SQLite/worker/scoped endpoint, selection and staging preflight, and
  clear-action UI. The storage architecture and later integrated review are independent.
- Evidence target: restart and interrupted-scan reuse, threshold changes with no decoding, scoped
  clearing without data loss, and early refusal with zero worker requests or stage allocations.
  Exercise a large candidate set whose actual Daily Best selection fits, and retain later
  revalidation under falling space and concurrent reservations.
- Delivery boundary: focused checks and independent review are in scope. Full CI, commit, push,
  merge, publication, and live changes are held at the Owner's direction.

Focused source acceptance: **700 Jest**, **82 Vitest**, and **34 worker pytest** cases passed;
the modified Python worker retained 100% branch coverage. The complete settings visual cohort
passed **16 browser cases and 48 screenshot comparisons**, without replacing baselines. Separate
non-root fixture containers reopened the same private cache after an unclosed WAL and retrieved
the same score for the same source identity. The real Node-to-Python contract verifies an exact
descriptor match and refusal for a mismatch. Independent source re-review and synthetic desktop/
mobile visual review approved; Owner visual acceptance and the exact full gate remain held.

The new Compose bind is a topology change on legacy installs; the [install guide](../install.md#timelapse-quality-cache)
documents private provisioning, WAL-safe snapshot transfer where recoverable, a separate
same-image topology checkpoint, and rollback retention. No live storage or media was changed.

### Shared Keeper and Timelapse CI preparation (2026-11-18)

The Owner selected one staged candidate for #1111/#1112 and the reviewed Keeper care timeout fix
on `dba08243`, without starting full CI. The original Timelapse checkout is preserved. The combined
style guide retains both examples, and the project index is regenerated from the current trackers.
The private toolset and hooks are prepared; the read-only resource check reports clear admission
and sufficient SSD space, with quota visibility still unknown. Exact CI and Timelapse Owner visual
acceptance remain separate.

The new Timelapse route changes a shared authorization source hashed by C20. Tests now read the
existing, hash- and size-verified Experimental Features authorization blob for historical positives.
The actual-candidate audit still refuses seven affected selections and admits only the eight
unaffected selections. The six owning and adjacent suites pass 179 focused tests. No C20 runtime
binding, review record, production admission, or operating hold is changed.
