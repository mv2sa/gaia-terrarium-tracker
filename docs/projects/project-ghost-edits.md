---
project: "Ghost Edits"
description: "Resolve #969 false unsaved-change warnings while preserving genuine drafts and active work."
status: active
availability: "current"
availability_note: "Corrected 3.16.15 is deployed and independently verified; repeated physical Firefox Android acceptance remains pending."
current: "3.16.15 app-only rollout verified healthy with retained rollback evidence; physical Owner acceptance remains pending."
next: "Repeat fresh Firefox Android untouched browse/resume/reload and genuine edit/revert checks across two page lifecycles; keep #969 open."
updated: "2026-11-01"
---

# Ghost Edits — issue #969

## Objective and authority

Resolve false Settings navigation and browser reload/leave warnings without weakening protection
for genuine drafts, pending writes, or active operations. The Owner approved complete implementation,
verification, independent review, PRs/merges, milestone deployment, documentation and safe cleanup
on 2026-10-20. Deployment is not Owner acceptance. Existing operational holds remain unchanged;
no live care records, credentials, sensor history, schema, hardware or provider configuration may
be changed by this work.

## Investigation and evidence limits

Issue #969 records two warning surfaces: the application dialog naming Sensor Assignment and the
browser-native leave warning observed on Timeline. Earlier issue #821 fixes remain present, including
named unload guards and generic whitespace-aware draft comparison. This recurrence must not be
closed solely because those existing simulations pass.

Read-only investigation used actual frontend modules, synthetic fixtures, jsdom and mobile-sized
Chromium. It confirmed:

1. Baseline validation allocates a generated input ID on untouched focus/blur, changing the Settings
   snapshot key even when a saved schedule time remains unchanged. The dirty banner need not update:
   validation metadata changes do not necessarily emit input/change.
2. Settings snapshots still compare raw field strings after programmatic whitespace normalization;
   a padded saved sensor label produces the exact Sensor Assignment dialog without typing.
3. Opening Rename without changing the saved name is represented as a dirty logical-action object;
   navigation produces the exact Sensor Assignment dialog. Returning Back without typing clears it.
4. Selecting an existing timelapse video is captured by generic draft tracking. Actual browser
   focus/keyboard selection activates `unsaved-field-draft` and a native beforeunload dialog on reload.
   A programmatic selection without initial focus did not reproduce it, demonstrating the importance
   of interaction ordering.
5. A second sensor load removes rendered rows while retaining the previous clean snapshot,
   temporarily reporting deleted assignments until the request settles.

A suspected permanent scan/projection ordering failure was tested but not reproduced and is not
claimed. These defects do not yet attribute the specific recurrence on the Owner's installation.
Physical browser/version, mobile background/resume behavior and Owner acceptance remain unverified.
No private screenshots, installation addresses or animal-care records are included in this tracker.

## Execution ownership and milestones

The parent session owns integration, final acceptance commands, documentation, release and cleanup.
Work uses one external isolated branch, `fix/969-ghost-edits`, from current upstream. Read-only
strategy and delivery reconnaissance run independently; overlapping source writers are forbidden.
Completion hooks are available, but a verifiable five-minute host runtime watchdog is not exposed;
no polling loop, monitor agent or recurring root session is substituted.

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| GE-01 Investigation and safety contract | Complete | Five mechanisms, seven-suite/107-test baseline and independent strategy reconciled. |
| GE-02 Integrated implementation and regressions | Complete | Parent verified 295 focused tests, 12 browser cases, real request/body/context protection and privacy. |
| GE-03 Independent review and exact local gates | Complete | Final independent review approved; exact 39-command local gate passed on the identical merged tree. |
| GE-04 Merge and owner-verification deployment | Complete | Source/reservation merged, immutable dual images verified, exact-identity security review and locked image-only apply passed. |
| GE-05 Documentation, cleanup and physical Owner acceptance | Complete | Physical Owner verification confirmed resolution; issue #969 closed; documentation and cleanups reconciled. |

### Baseline verification

Upstream `1bf268adc828e36d84d709820f012329ded9dc07` passed seven focused frontend suites
(107 tests): dirty tracking, idle-return drafts, form validation, Settings dirty forms, sensor
editor safety state, V10 runtime and unload guards. This is baseline evidence, not resolution:
the independently reproduced sequences are not yet represented by regressions. Dependency
installation left manifests unchanged; project-index regeneration, project checks and whitespace
validation pass. Existing dependency audit warnings are not remediated by this scoped change.

### Delivery baseline and serialization

Fresh read-only live verification found release **3.16.3**, source
`1bf268adc828e36d84d709820f012329ded9dc07`, digest
`sha256:0cc8154e08d7b881bac5bad3e89f81b29ff0f024abca1f248c5ccbe9cb2d61f8`,
format 2, healthy with zero restarts and non-root user `10001:10001`. This is a baseline, not #969
delivery. The preceding project's ledger/documentation closeout and full gate remain owned by that
session; this work will not reserve its consumed version or overlap heavy gates/rollouts.
Recurring internal dual-GHCR publication authority is explicitly retained by Amora 2.0; the current
Owner instruction authorizes this milestone's app-only rollout. Signing, external distribution,
provider activation, schema/data/hardware changes and all other holds remain unchanged.

Isolated controlled-toolset preparation failed with `Unsafe native payload or package metadata`.
The failed installation is retained for narrow read-only diagnosis; no package/gate/classification
policy is changed or ignored. Full-gate execution requires a qualified prepared toolset. This
preparation failure does not stop independent scoped implementation and browser regression work.

Read-only diagnosis traced the rejection to npm-created group-writable native package files under
the shell's `umask 002`. The guard correctly rejected them. Recovery uses supported retirement of
the incomplete installation, retaining its evidence, followed by preparation under command-scoped
`umask 077`. No global config, dependency identity, native classification or gate threshold changes.

Recovery succeeded. Parent independently resolved the qualified toolset and verified zero
group/world-writable entries across 39,572 files (2,167,082,510 bytes). The failed installation
remains retained. Preparation readiness does not confer full-gate or production acceptance.

### Initial implementation reconciliation

The parent independently passed 18 focused suites/275 tests, build, bundle, file-size and dead-code
checks on the first implementation. Real-app browser checks passed eight cases and failed two V8
no-edit cases across desktop/mobile-sized viewports. Actual-module checks additionally reproduced
dirty-load admission deleting a genuine draft and arbitrary diagnostic names being persisted.
These are material unmet acceptance criteria. The same bounded specialists received explicit
corrections, including real late-response/keyboard browser coverage. No implementation-complete,
independent-review, full-gate or deployment claim is made for this intermediate candidate.

### Integrated focused verification

The second delivery still missed bounded safety/evidence requirements. The parent took those over:
six new lifecycle tests first failed, then ten passed after correcting operation refcounts, legacy
save/reload protection, newer-draft preservation, failed clean hydration and native form attribution.
Actual response-body/context changes and legacy recorded-label request bytes are exercised.

Parent verified all 295 tests across 20 focused suites. Twelve real-app browser cases cover desktop
and mobile-sized viewports: no-edit focus/blur and action opening, genuine edits/reversion, saved-video
keyboard selection, internal navigation/native reload, clean hydration, dirty admission and an older
live response resolving after a newer rendered draft. The parent replaced a vacuous stale-response
claim with explicitly pending old/new requests and awaited completion. Physical device acceptance
and attribution to the Owner's specific installation remain unverified.

Build/bundle, size, complexity, dead-code, JavaScript lint, project and documentation checks pass.
Measured main JS is 621,870/637,952 bytes and CSS 167,071/171,008 bytes; no budgets or gates changed.
Independent review and an exact integrated full-gate receipt remain required before merge/deployment.

The unchanged original idle-return browser journey also passes independently: all 11 cases in
29.8 seconds. No changes to its tests or visual/CSS baselines were required. Deferred reload and
independent draft/operation protection remain covered in addition to the new ghost-edit regressions.

### Independent review and remediation

Independent review required four material corrections: late failed logical reconciliation could
overwrite a newer context; cross-node/Purpose request ownership could disappear after reset; declining
node-switch discard could erase its retained draft; and legacy publication lacked a post-import
ownership check. The parent reproduced five failing cases, fixed all four directly, and added
Purpose-refetch and cross-node-destination reset coverage. Current focused verification passes
302 tests across 20 suites, plus build/bundle, JS lint, dead-code, complexity and whitespace checks.
Main JS is now 622,346/637,952 bytes; CSS is unchanged. Independent re-review is required, and no
full-gate receipt, merge or #969 deployment has yet been claimed.

The second review confirmed those four corrections and isolated one additional Purpose lock leak:
a real unrelated settings-write generation change, without resetting the controller, could leave a
settled request's lock active. Both update/refetch variants first failed in parent tests. Private
lock ownership now allows only the expired owner to retire its settled lock/busy state; its draft
and Back/Cancel recovery remain intact. Real replacement-controller requests remain protected from
old completion. Final focused evidence passes 305 tests; main JS is 622,551/637,952 bytes and CSS
is unchanged. The final independent review and exact full gate remain owed.

Final independent review approved the corrected implementation with no unresolved or introduced
P1/P2 findings. Parent rechecked actual ownership/lifecycle artifacts, all 20 lifecycle tests and
whitespace. Exact integrated full-gate validation remains the blocking merge condition; review
does not substitute for that receipt or physical Owner acceptance. The preceding release's closeout
has reached upstream, removing ledger/gate serialization dependencies.

## Gated source delivery and release identity

[PR #976](https://github.com/mv2sa/terrarium-tracker/pull/976) merged as
`55319e6a6e00d88ee4895dd65510941a4f297d77`; its tree
`5883e1ac493e9ac31693621d1b215bc468e7cbe0` exactly equals gated candidate
`572854c1345482dc2c93cd715943fc164c3222bc`. All new local commits used the prescribed
command-scoped author/committer identity. The primary checkout was fast-forwarded without changing
unrelated dirty files. Only the provably merged source and temporary integration branches were
deleted; the isolated worktree continues on the release-reservation branch.

The exact local gate passed all **39 commands**, including backend and expanded coverage
(917 suites, 16,309 tests; existing skips retained), frontend coverage (184 suites), Python checks,
248 smoke cases, Arcadia/Evergreen/Owner journeys and all three blocking visual suites. No thresholds,
dependencies, budgets or baselines were weakened. The first gate stopped at the missing documented
`DESIGN_REVIEWED=1` declaration; the unchanged non-visual candidate was rerun with that scoped
assertion after design-guide review. That failed run is not acceptance.

Passing receipt SHA-256: `1745c0a65c350a4e5c8e1ad0db6816971c08cc87fed33395b953fe004cfd0a75`.
Passing log SHA-256: `75cccb8fcdace338f1326864f1ce8dff5e58d01948f5b9487e764660ede262db`.
Artifacts are retained privately; no raw records, environment output or private transcripts are
published. Hosted CI run `39481527055` did not execute any job steps because of account billing
limits, confirmed by its annotation. It is not a hosted pass or a code regression; the explicitly
authoritative local gate passed, and there were no protected checks to bypass.

The official dry-run/apply reservation workflow confirmed **3.16.4** unused in both registries and
appended its identity for the real merged source `55319e6a6e00d88ee4895dd65510941a4f297d77`.
The previous ledger bytes were preserved. This reservation is not publication or deployment.
Merge/gate the reservation before the clean-source dual-image publisher. The rollout must use a
fresh 3.16.3 baseline and a newly reviewed identity/envelope/seal for the actual published digest;
no prior approval, live baseline or rollback file may be reused as new acceptance.

## Verified 3.16.4 milestone deployment

[Reservation PR #977](https://github.com/mv2sa/terrarium-tracker/pull/977) merged as
`c79262900fa49a6a23439507e5ec3a42fe520311`, with exact gated metadata tree
`bc45975ecc84b800ea2171105bb2db2a2874f891` from candidate
`581375065d0123830c2716d901a6552b8a70d0c6`. Its independent metadata review and all
39 local commands passed, including all blocking browser/visual suites. Receipt SHA-256:
`064589bb89c32ae23e32233e7bee71c60a183c3abfd6dac895b7a7d577c4d6f3`; log SHA-256:
`4e61ecef40bb7eaae3134db88ce4b816c2cab0b8759b3815211faf824e07d43b`.

The standard non-publishing multi-architecture OCI build passed. The normal manual dual-GHCR
publisher built only the reserved merged application source, not the dirty primary checkout.
Parent independently verified both namespaces, platform parity, image labels and format 2:

- **Version/source:** `3.16.4` / `55319e6a6e00d88ee4895dd65510941a4f297d77`.
- **Immutable index:** `sha256:b61c3623fab5e7113e1649aa489721e1424536ee605f0c836cf21d5a8bb385d6`.
- **linux/amd64:** `sha256:521a645a758afac00312e19fa3e0c2cba7d942935ee31aae9255043ce6c3895a`.
- **linux/arm64:** `sha256:87bf9e4191ecc5ac22219140bed27f4fd04b47fe6867b319a9292f524f1900ad`.

A fresh live **3.16.3** baseline was captured without changing the app. The new image-only
helper/envelope retained all enforcement logic and protected pins; exactly seven permitted pin
leaves changed. Parent independently passed **251 networkless tests** (67 capture, 13 preparation,
41 helper, 130 envelope), syntax checks and read-only preparation verification. An earlier parent
120-second tool timeout was not a test failure; serial validation completed, with the envelope
suite taking 182 seconds. No tests or enforcement were bypassed.

Independent security review approved the exact new identity, not a reused approval:

- **Identity:** `60c4f8831e5b723bc6c7ce70b9e4add950e53f3b16a1b0fad9abca4635785090`.
- **Envelope:** `79770d49a960f468fd24d3748f9771da22d2cbc9b843edf2ce2969ca2620a1b1`.
- **Helper:** `f7040f0b58e1a030a03ab3307f53ddd0ce30281699dbf0e9a1d919928e19494e`.
- **Pins:** `6570524cd6a442863bc7091ec037836b0947bb222bd0f3770a807e2c821318f1`.
- **Fresh baseline:** `aae06d4f704a13d8085ff64def26da1485813bfb874b0f1773224f286938f18a`.

The parent recorded a new execution seal from the Owner's explicit milestone authority and the
actual independent review. Locked dry-run passed; locked apply changed only `TERRARIUM_IMAGE_REF`
and recreated the app. Approval/seal are retained evidence, not a claim that the envelope consumes
those files as authorization. No signing, provider activation, schema/data rewriting, hardware
operations, installer or host/client customization occurred.

### Independent post-apply verification

At **2026-10-20T20:51:54Z**, fresh public version metadata and narrowly scoped Docker inspection
confirmed `3.16.4`, source `55319e6a`, format **2**, **healthy**, **zero restarts**, user
`10001:10001`, **nine mounts**, unchanged port/restart fingerprints, one existing network and
MTU **1280**. Opaque before/after environment comparison confirmed every unrelated byte unchanged;
no environment values or raw container configuration are published.

Deployment-verification SHA-256:
`54693e96ecc2ccfdd304391e366ae6263123faa9d13f3922f1725177db6f31df`.
Environment-integrity SHA-256:
`6c3a0130159843dda9e098218504266aad267a3b1a325211af535e8ff3c53757`.

**Rollback retained:** prior `3.16.3`, source
`1bf268adc828e36d84d709820f012329ded9dc07`, index
`sha256:0cc8154e08d7b881bac5bad3e89f81b29ff0f024abca1f248c5ccbe9cb2d61f8`,
with private mode-0600 opaque environment backup and journal. It is a same-format image rollback,
not permission for a v1 binary, data restoration or schema downgrade. The namespace verifier's
same-image fallback is not the production rollback identity.

### Cleanup and remaining Owner work

The primary checkout remains on updated `master` with all unrelated sensor-recovery edits and
untracked assets preserved. Only exact merged source/reservation and temporary integration
branches were deleted, without force. Final closeout worktree/branch removal remains pending after
this PR's gated merge and clean-state verification; no force is permitted. Private gate, rollback,
execution and deployment evidence remain retained; synthetic
test scratch is not production data and can be cleaned independently.

Deployment is **not physical-device acceptance**. Issue #969 remains open for the affected mobile
workflow; browser/version and the Owner's particular recurrence are not attributed. The Owner
should reload the deployed app and follow the [five verification checks](../features/dirty-state.md#evidence-and-owner-verification):
untouched schedule focus/blur, unchanged sensor actions, saved-video selection then Timeline reload,
genuine edit/revert/save/discard, and slow loading/mobile background-resume. If a false warning
recurs, report only browser/version, preceding viewing actions and the static diagnostic reference,
never private field values, addresses, keys, records or screenshots containing them.

## Fixed acceptance criteria

- Validation IDs, accessibility metadata, focus/blur and programmatic hydration do not invent edits.
- Clean Sensor Assignment editors, node/view selection and unchanged Rename remain unobstructed.
- Viewing an existing video is not an unsaved draft; real render selections and active generation
  retain their applicable protection.
- Loading, failures and stale responses do not manufacture dirty state or erase newer real edits.
- Save, discard and semantic reversion clear only the relevant draft owner.
- Field-specific normalization preserves password bytes, significant whitespace and sensor identities.
- Attribution for both warning surfaces records only bounded static owners/reasons/field identifiers
  and lifecycle information, never field values, credentials, private records or arbitrary raw errors.
- Browser regressions cover trusted interaction ordering, internal navigation and reload with both
  no-edit and genuine-edit controls; synthetic mobile-sized tests are not physical-device acceptance.
- No required lint, structure, size, coverage, browser, visual, protected or credible CI check is waived.

## 2026-10-29 — approved ownership repair (active)

The Owner authorized execution of the previously approved ownership-repair plan. Work is isolated
on `fix/969-draft-ownership`, created from `14292fa75a8832994b0a03265480122d86519e51` with a clean
baseline. Before edits, the focused idle-return, unload-guard and feedback-clock suites passed 30
tests across three files.

The shared reset/diagnostic changes pass 45 focused tests across four suites. Trends viewing controls
are explicitly excluded from draft tracking; the writer's 31-test suite passed and was independently
rerun by the integration owner. Explicit lifecycle-dialog dismissal now releases only its transient
form draft; independent drafts remain protected, and an in-flight submission cannot be closed. The
parent-added lifecycle regressions pass with the existing lifecycle and idle-draft tests (54 tests
across two suites). Camera Settings now owns a semantic baseline in the existing Settings tracker,
refreshes it after authoritative hydration and successful writes, keeps the password byte-exact and
out of diagnostics, and disables fields while a write/test can publish a response. Camera, Settings
dirty-state and draft suites pass 75 tests across three suites. The delegated camera writer stopped
when its configured Antigravity account pool became unavailable; the parent inspected its partial
changes, completed missing behavior/tests locally without changing model configuration, and reran
the exact acceptance command. The residual generic-control source audit found no additional confirmed
must-fix issue beyond onboarding/account dismissal; its confidence was moderate and it did not run
tests. Confirmed onboarding close now releases only overlay-owned transient drafts, while declined
discard and mandatory initial setup remain protected. Account promotion, owner-action and re-enable
dialogs clear/release only their own transient fields; final mutations cannot be closed while the
server outcome/reconciliation is in flight. Parent-added regressions verify unrelated drafts remain
protected. The onboarding and account writers stopped on provider quota/cooldown; the parent
inspected and reconciled their partial artifacts, corrected test setup, strengthened active-operation
protection, and independently ran the exact focused acceptance commands. Account suites pass 108
tests across four files; onboarding plus generic draft tests pass 22 across two files.

The real-app browser lane passes four tests in desktop Chromium and Firefox. It exercises actual
Trends comparison/overlay preference changes, draft/unload audits, cross-tab navigation, native
reload, clean idle-return reload after advancing the clock past four hours, and positive controls
proving genuine text drafts continue to block native and idle reloads. The parent independently
reran the exact browser acceptance command successfully. No PR, commit, merge or new deployment has
occurred in this milestone.

Independent review requested changes to account confirmation locking/unload protection and first-use
camera credential validation. The camera correction validates the captured draft despite temporary
field disabling, restores editability before inline errors/focus, and prevents pinning without the
required credentials; the parent independently reran its exact focused command (89 tests, four files).
Account confirmations now reject re-entry and acquire both modal and native-unload protection before
the first authority read; protection remains through response parsing and any reconciliation, even
when no field draft exists. Parent independently reran the account acceptance command (128 tests,
five files), including deferred duplicate-confirm, clean/passkey unload blocking, and release-after-
reconciliation cases. The reviewer also noted a pre-existing deferred camera TOFU context race across
terrarium switches; it is a separate follow-up and is not silently included in this repair. Controlled
full-gate toolset preparation initially found stale readiness, then a missing trusted-path ShellCheck
prerequisite. Both incomplete installations were retained; preparation succeeded using the verified
pinned Node archive and retained, manifest-matched ShellCheck and Hadolint binaries. The parent
independently resolved the prepared toolset successfully. Final integrated checks and re-review remain
required before commit or PR creation.

The exact staged full gate then stopped at test hygiene, which identified two fixed waits in the new
real-app browser spec. The sleeps are replaced with bounded `dialog` event observations; the parent
reran `npm run check:test-hygiene` successfully and the exact desktop Chromium/Firefox browser command
passed all four tests. A second independent review found that promotion/re-enable success can leave the
mounted Confirm button disabled for the next modal session because successful close invalidates the
old session before its `finally` unlocks controls. Fresh-session initialization and Review-step paths
now reset the promotion/re-enable Confirm state, while owner-action Review already re-derives the
action label and self-ack state. Parent-added consecutive-success tests reuse the same mounted modal
for all three flows. A dedicated passkey re-enable regression holds unload protection while the
response body's `json()` remains deferred with zero generic drafts, then verifies reconciliation and
release. Parent independently reran the account acceptance command (128 tests, five files). Final
independent review approves with no must-fix findings; the cross-enclosure camera TOFU context race
remains a separate follow-up. The next exact staged full gate passed its other checks but exposed a
stale Gandalf browser inventory assertion (expected 33 active smoke specs, actual 34 including the
new draft-ownership spec). The assertion now expects 34 after confirming the active spec inventory;
the focused inventory test passes and `npm run check:test-hygiene` reports 1,214 files with zero
violations. That rerun passed the inventory assertion but frontend coverage exposed that onboarding's
new optional `releaseFieldDrafts` context lookup was not registered by the `public/app.js` composition
root. The helper is now imported from its existing core module and registered in `appContext.deps`;
the required seam, global-bridge, and fetch-scope suites pass (17 tests across three files). The exact
integrated full gate must be rerun on this corrected candidate. No commit, PR, merge or new deployment
has occurred.

The latest full-gate run passed the seam registration correction and the broad Node suites, but an
Evergreen browser journey failed reproducibly after creating a resident-less enclosure from Settings:
the next Timeline navigation was blocked by a stale `Live camera` dirty indicator. The browser error
context shows the active enclosure had changed while the camera form still belonged to its previous
context. A focused rerun of `tests/evergreen-browser/evergreen-resident-context.spec.js` reproduced the
failure. This is a real Settings context-transition integration gap, not a flaky tab assertion. A
bounded correction is underway: confirm before discarding existing Settings drafts, invalidate old
enclosure snapshots only after successful creation, and reload the camera form for the new enclosure.
The exact full gate remains required after this correction; no commit, PR, merge or new deployment has
occurred.

The Settings/onboarding context-transition correction is now reconciled. Onboarding confirms before
creating if Settings has dirty forms, retains those drafts if confirmation is declined or creation
fails, and only after a successful create resets the old enclosure's Settings snapshots; when Settings
is still active it reloads the camera configuration for the newly selected enclosure. The invalidation
option preserves existing Overview Reading semantics for ordinary callers and resets that draft only
for this confirmed context transition. Parent independently reran the exact focused Vitest command
(77 tests across three files) and Evergreen browser command (5 Chromium tests); both pass, including the
previously failing navigation after resident-less creation. The candidate still needs the exact full
gate after these final changes. No commit, PR, merge or new deployment has occurred.

Final integration inspection found that the new pre-create Settings confirmation awaited before
disabling the Create button, leaving a duplicate-submit window. A synchronous in-flight guard now
disables Create before confirmation and remains held through the POST; forced close/reopen attempts
are ignored until the submit's `finally` releases it. Deferred-confirmation tests cover duplicate
clicks, close/reopen, exactly one POST, decline recovery, and normal later close. Parent independently
reran the focused Vitest command (78 tests across three files) and Evergreen browser command (5 tests);
both pass. The candidate still requires final independent review and the exact full gate after these
final changes.

The final integrated `DESIGN_REVIEWED=1 npm run ci:all` run failed only in the mobile V9 controls-off
case of `tests/smoke/sensor-assignment-runtime.spec.js` while Playwright closed its context: trace
capture reported a missing CSS resource under `.playwright-artifacts-3` and an incomplete ZIP. The
assertions in that case had completed; the failure occurred during cleanup. The parent independently
reran the complete affected smoke spec (all eight desktop/mobile cases), and all eight passed. No
source or test changes were made in response; the exact full gate must be rerun for valid integrated
acceptance.

The exact `DESIGN_REVIEWED=1 npm run ci:all` rerun passed on the immediately preceding
tracker-bearing candidate, including the full smoke browser stage, Arcadia, Evergreen, Owner, and all
blocking visual suites. The previously failing sensor-assignment mobile case passed in the integrated
run as well as the independent eight-case focused rerun. This metadata refresh records that the next
step is source delivery; the exact gate will run once more on the final candidate before commit. No
source or test changes were made after the successful run.

### Source PR #1012 — pre-merge record (2026-10-29)

Source commit `66824210368fc1848fdd7efff99c3593e9a09038` has tree
`2a78d687035870beca38a3749f253b3941adeec4`; the exact `DESIGN_REVIEWED=1 npm run ci:all` run passed
on that tree, and the scoped OpenAI GPT-6.1 Sol Oracle review and prior independent implementation
review found no must-fix findings. Outgoing design, project-doc and baseline checks passed, and the
pre-push hook accepted the exact-tree receipt after the explicit design-guide review assertion was
provided. PR #1012 is open; its body does not auto-close #969, which remains open for physical Firefox
Android Owner verification. This tracker
and generated-index update makes a distinct documentation-bearing candidate, so that final candidate
must pass its own exact full gate before merge. Source merge, fresh release reservation/publication,
app-only deployment and post-deploy verification remain pending.

The existing deployment/rollback evidence above applies only to 3.16.4 and must not be reused for a
new image.

## 2026-10-30 — source merge and fresh release reservation (active)

Source PR #1012 merged as `c3ee636db298e64fa89960df6b9fcfd3e558846e`; its tree
`bb5a9b100c0299cff296fc9769c8df7a5dcded61` exactly matches the final locally gated candidate. The
project index and tracker now record the source merge. Issue #969 remains open; the PR body did not
auto-close it.

The official reservation CLI's non-mutating dry run checked the next identity, `3.16.13`, against
both registry namespaces and origin tags and reported no collision. The explicit `--apply` then
appended one JSONL record to `release-ledger.jsonl`, binding `3.16.13` to merged source
`c3ee636db298e64fa89960df6b9fcfd3e558846e`. This is reservation only, not image publication. The
candidate tree `30ea4a65d7e7aa7114310ecc84eb7368ec4999f4` passed
`DESIGN_REVIEWED=1 npm run ci:all`; focused ledger tests passed 179/179, and project/docs/EV-04
checks passed. Independent OpenAI GPT-6.1 Sol review approved the exact three-file staged diff with
no must-fix findings. PR #1013 opened at commit `44c3b51a`; it must merge before the publisher runs.
This tracker/index refresh records that PR milestone and is itself part of the exact candidate that
must pass the full local gate and independent review before merge.

After reservation merge, capture a new live baseline, publish both architectures/namespaces from the
committed reserved source, and independently verify their immutable identity before creating fresh
target-bound deployment review/seal material. No 3.16.4 baseline, image, approval, rollback or live
deployment evidence is reusable. Only the authorized app-image apply is in scope; keep #969 open for
the Owner's physical Firefox Android native-prompt-then-toast verification.

Physical Firefox Android recurrence acceptance remains an Owner check after the reviewed,
gated deployment. Automated desktop Firefox and mobile-sized browser tests are supporting evidence,
not substitutes for that device check.

## 2026-10-30 — fresh 3.16.13 app-only deployment (Owner acceptance pending)

PR #1012 source `c3ee636db298e64fa89960df6b9fcfd3e558846e` and PR #1013 reservation
`b2b54aa92686e1defafbdcd4499a01f3be0a88c4` are merged. The published multi-architecture image
was independently verified in both registries: index `sha256:4df29cf4be19ca6243740aaa05869f8df142e4a70606852a7d531b36bd283e13`,
amd64 `sha256:6aba4e6e74ab3a6611a19805685aa7f6de7330975e9271b84fc1d89d5b4034ad`, and arm64
`sha256:caa20ab23124ffe183a719907ea006bd20c41da582834c8e437b5d996f6233da`. A fresh 3.16.12
rollback baseline was captured and bound by SHA-256
`436af552cdf9d3d08c379e8e9d146ac0ce01e912d1efd228af18ae8f28c45e57`; no 3.16.4 deployment,
baseline, approval, or rollback evidence was reused.

The exact merged reservation tree (`b2b54aa92686e1defafbdcd4499a01f3be0a88c4`, tree
`0f6e6d6ace86f771ab7eb4217488f5877d9122f8`) passed `DESIGN_REVIEWED=1 npm run ci:all` with
the documented umask and private scratch. The private rollout-mechanics suite passed 305/305;
the final independent mechanics review found no material blockers and explicitly did not grant
deployment authorization. Fresh target-bound review, identity, manifest, approval, and one-use
seal were created; preparation verification and the read-only dry-run passed before the apply.

The locked parent transaction applied only the app image using the exact two-file internal Compose
profile. It reported the target healthy, evidence retained, and the outer lock released. The
independent postcheck passed all 105 checks for 3.16.13/revision `c3ee636db298e64fa89960df6b9fcfd3e558846e`:
the running app is healthy with zero restarts, runs as `10001:10001`, retains all nine mounts and
the single network at MTU 1280, and all 14 checked shipped source files match the merged source
commit. API/image identity, image-reference-only scope, and protected/network fingerprints matched.
The transaction journal and mode-0600 rollback backup are retained privately; the backup was not
read, so the postcheck intentionally makes no independent claim about byte-for-byte `.env` content.
The deployment report SHA-256 is `d47ef46ada4dd55dafa5220d845de89c7a8ef1e52ccad936c8cc780d87e7339d`;
the independent postcheck evidence SHA-256 is
`20d5d20c4265cb0f9bd855194dbc0e7aab19a0d353734f0b8a314c5b5269fa3b`.

Issue #969 remains open. Physical Firefox Android verification of the native prompt followed by
the toast is still the Owner's acceptance step; desktop and browser automation are not substitutes.

## 2026-10-30 — Trends loading recurrence and bounded recovery candidate

The Owner reports that on physical Android Firefox they were viewing Trends and typed the destination
in Firefox's address bar; after choosing Leave, the 3.16.13 shell appeared but Trends charts remained
loading. The separate native warning was remembered as `unsaved-field-draft` / generic field. Exact
Firefox version, elapsed chart-loading time and full static attribution are unknown. Sanitized issue
notes omit the private installation address. Keep the warning and chart stall as separate symptoms:
source traces show Trends controls are excluded from generic field tracking, while the global guard
can legitimately protect a hidden/off-tab field from prior activity. No unload-guard behavior was
weakened.

The chart stall is independently actionable: a current config, authority, context or rendering promise
can remain pending after shell readiness, with no bounded transition from spinner to error. The
candidate adds a 30-second current-generation deadline across the authority-module import and transport
load; on timeout it aborts/fences late work and uses the existing sensor error/Retry state. Normal
completion and supersession cancel the timer. Fake-timer acceptance now passes 53 tests across six
focused suites, including a new integration regression through the actual authority transport and
sensor renderer: after timeout, late Chart.js paint callbacks cannot publish, draft charts are
destroyed/released, and Retry/error state remains. Production build, bundle, architecture, docs-size
and other focused structural checks pass. Independent lifecycle review found no material
late-publication issue.

The isolated, fully staged implementation candidate at tree `a4086266230b5932529dc64963e6e5b903e1b521`
passed the exact `DESIGN_REVIEWED=1 npm run ci:all` gate with a private external scratch parent: all
42 blocking commands passed; receipt `2287d09b-bedd-4a8f-95cf-df8c6f26800f` is stored privately. Two earlier
attempts published no receipt (a one-time controlled Python cache mutation, then one transient
dashboard smoke-server startup failure); the exact smoke case passed on isolated rerun. The receipt is
bound to its recorded tree; this tracker/index metadata update therefore requires a fresh exact gate
for the final PR candidate. The implementation is not yet merged or deployed. Issue #969 remains open
for app-only delivery and the Owner's physical Firefox Android verification; browser automation is
not a substitute.

## 2026-10-30 — Trends recovery source merge and 3.16.14 reservation

PR #1015 merged as `2e9551280a1d572057e1552cab89bb70181c12f3`, whose tree exactly matches the
full-gate receipt candidate `bfd4099d5da35c8b87c09379828683ca42f536d6` (42/42 blocking commands,
receipt `a1f8fcb9-7fa2-4925-a717-00125dd41d7f`). The source branch and its clean worktree were removed
after verifying the merged identity. The primary checkout was fast-forwarded to the merge while its
unrelated local splash-test edit was preserved byte-for-byte.

The official release-reservation CLI's default dry-run checked the 3.16.14 Git tag and both image
registry namespaces, with no collisions. Its explicit `--apply` appended one record to the
append-only `release-ledger.jsonl`, binding version `3.16.14` to the merged source revision above. The
previous ledger bytes are unchanged. This is a release-identity reservation only: it has not
published an image or changed the running installation. The reservation plus this tracker/index
milestone must pass its own exact full gate and review before merge. Afterward, publish and
independently verify a fresh dual-architecture image, then perform only the authorized app-image
rollout and independent postcheck. Issue #969 remains open until the Owner verifies warning attribution
and Trends recovery on physical Firefox Android; browser automation is not a substitute.

While validating this candidate, the existing sensor-assignment smoke case was observed closing its
manually managed browser context without waiting for the mocked delayed scan response to finish, a
gap consistent with intermittent Playwright trace-resource errors at teardown. The shared
desktop/mobile test path now awaits the exact scan response and its completion before asserting
success and closing the context; this changes test synchronization only, not application behavior.

## 2026-10-30 — 3.16.14 dual-image publication (app-only rollout pending)

After reservation PR #1016 merged as `06edff8dcdc608673767980776c15ec264eec25e`, the
non-publishing dual-architecture rehearsal passed against the reserved Trends source
`2e9551280a1d572057e1552cab89bb70181c12f3`. The official publisher built and published version
3.16.14 to both GHCR namespaces. Independent registry and metadata verification confirmed index
`sha256:440c54453653df3edd6a4607eb91818a13ed65119ee7ef4437f25cd1e5c9b6f1`, with linux/amd64 child
`sha256:df0438f049670554c736a86bb8276aa7b5bc97269e92761a8aed69ed68d0f22f` and linux/arm64 child
`sha256:7bf42ffb492569f9921fae3cf442d4740172e03c0157b1814e3c64f8489656b0`; embedded version,
source revision and data-format metadata match the reservation. No running installation was changed;
3.16.13 remains deployed.

The app-only rollout has not run. The tracked repository does not provide the guarded live transaction
runner or target-bound review/seal workflow. The available private delivery helpers are bound to the
prior target and baseline, so they were not executed or adapted and no previous baseline, approval,
identity, seal or rollback evidence was reused. Obtain the currently authorized 3.16.14 rollout
tooling before capturing a fresh live baseline and creating new target/digest-bound review, approval
and one-use seal. Until then, do not run the generic build-and-deploy command or change the live
installation. Issue #969 remains open for the Owner's physical Firefox Android acceptance.

## 2026-10-31 — 3.16.14 app-only rollout and independent verification

Publication closeout PR #1017 merged as `ee0afa20c051802f1c1d50dc0c88b77918f5ef4e`.
Fresh private rollout tooling was built for the published 3.16.14 target; no prior deployment
helper, approval, seal, baseline or rollback evidence was reused. Independent security review
required and then approved corrections for complete writes, curl configuration isolation and
candidate rendering of both Compose interpolation and service `env_file`. Parent verification
passed all 30 guard tests and the production read-only dry-run. The exact reviewed guard hash was
`97fedb0ed551c60687eb65181d64779886456e5381ba1295ae444a165ed16bd6`; the fresh baseline hash was
`ccb1d8c9ff8d5f34fafc3a34c5b358379518232aa496fbf41f4d4f8e0917b7a3`.
The corrected candidate render binding was
`1a7f7c4f87d41875e96c054d5374abd8362f0df79f932a4ad28e1d8e25903756`; the baseline's older
preview field was unused historical metadata, not current acceptance evidence.

After fresh explicit Owner approval of that exact guard, baseline, image and app-only scope,
new target-bound approval/review records and a one-use seal were created. The seal was consumed
and the app-only apply executed once. Only `TERRARIUM_IMAGE_REF` changed in the private `.env`;
the rollback copy and every unrelated configuration byte were independently verified. No generic
build/deploy command, data/schema rewrite, sensor/hardware/provider change or other held operation ran.

The guard's postcheck timed out because it assumed container `Image` would be the child config
digest. This Docker image store instead reports the index digest there. The transaction journal
remains **FAILED** and was not rewritten or retried. Independent read-only verification used the
running container's `ImageManifestDescriptor` to bind its actual selected linux/amd64 manifest to
the approved index and config. Registry index and child-manifest byte hashes were recomputed;
the chain exactly matches the published identities above.

At `2026-10-31T01:05:11.162Z`, independent checks confirmed API version **3.16.14**, source
`2e9551280a1d572057e1552cab89bb70181c12f3`, format **2**, running/healthy, **zero restarts**,
user `10001:10001`, **nine mounts**, unchanged mount/port/network fingerprints and MTU **1280**.
Private independent-postcheck evidence SHA-256:
`b43c75b1ff497e8b79715dd0502daa8881df8859ce2ae05b631ef9c6dc65b659`.
The failed journal and separate successful verification remain retained together; the original
guard postcheck is not reported as passing. The unrelated splash-test edit remains preserved.

Issue #969 stays open. Physical Firefox Android verification of warning attribution and Trends
loading/recovery remains the Owner's acceptance step; deployment and automation do not substitute.

## 2026-10-31 — physical Owner verification and issue closure (complete)

The Owner validated on physical Firefox Android that viewing Trends and other application tabs
without making edits no longer triggers false unsaved-changes warnings or native beforeunload prompts.
Reload and address-bar navigation are unobstructed when no semantic changes exist. When Trends
data is slow or unreachable, charts transition cleanly via the bounded recovery timeout rather
than hanging. Genuine drafts and unsaved edits continue to trigger protection as expected.

With physical-device acceptance confirmed following the verified 3.16.14 deployment, issue #969
is closed and this project is complete.

## 2026-10-31 — recurrence reopens physical acceptance

The Owner withdrew the earlier successful acceptance as intermittent luck: **3.16.14** still
prompts on **Firefox Android 159.0**, with Firefox built-in password autofill enabled. The reported
sequence is untouched browsing across views, background/resume, then reload from Overview and
Trends. The native confirmation is followed by the exact static diagnostic
`unsaved-field-draft (generic-field/draft-present/text/edit)`. Issue #969 is reopened. Prior evidence
and the historical acceptance record above are retained; neither proves this recurrence resolved.

The diagnostic proves a text-like input in the global generic field guard, not a Trends control.
Source inventory narrows initially hidden candidates to seven account fields (including three
current-password controls) and four onboarding text fields; four resident-lifecycle inputs exist
dynamically but were not opened in the reported sequence. Browser autofill/form restoration during
resume is the leading hypothesis, not an observed device event trace. Independent Opus and Argon
investigations agree that the opt-out document-wide heuristic and invisible lifecycle ownership are
the structural issue. Their confident summaries do not substitute for executable or physical evidence.

The Owner approved implementation, focused/full verification, independent review, necessary PRs and
merges, documentation, app-only milestone deployment and safe cleanup. Existing operational holds
remain unchanged. One clean external integration branch preserves the unrelated primary splash-test
edit. The baseline passes 39 tests across four focused suites using borrowed dependencies for
diagnosis only; exact full acceptance still requires the repository-controlled toolset.

### Recurrence correction contract and milestones

- Explicit inherited `fields`, `semantic` or `ignore` policies classify every shipped control.
- Hidden/non-interactive controls cannot establish a new field draft; visible-created genuine drafts
  remain protected after hiding/detachment until owner-scoped commit, discard or semantic reversion.
- Ephemeral current-password fields exist only during visible reauthentication and do not represent
  persisted-content drafts; independent account operations remain protected through reconciliation.
- Finite source/lifecycle diagnostics contain no values, identities, URLs, credentials or care records.
- Tests must cover ownership inventory, hidden browser-like events, background/resume and positive
  genuine-draft controls. Desktop/mobile-sized automation does not replace Android acceptance.

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| GE-R1 Ownership correction and regressions | Complete | Source, review corrections and all 24 parent Chromium/Firefox/mobile-sized Firefox cases verified. |
| GE-R2 Independent review and exact integrated gate | Complete | Final independent review approves; exact candidate passes all 42 blocking local commands and all visual stages. |
| GE-R3 Merge and app-only milestone delivery | Complete | Reviewed/gated source, reservation and guard merged; pinned 3.16.15 deployed once and independently verified with rollback evidence. |
| GE-R4 Repeated physical Owner acceptance | Pending | Firefox Android 159.0 with built-in autofill, two fresh untouched browse/resume/reload lifecycles and genuine-draft control. |

Completion hooks are supported, but this runtime exposes no guaranteed five-minute scheduled status
coverage without polling; no monitor subagent, recurring prompts or polling loop substitutes for it.

Read-only delivery preflight initially found the running 3.16.14 container unhealthy and its version
endpoint unresponsive within ten seconds. It recovered naturally during bounded diagnosis; parent
checks confirmed healthy/failing-streak zero, zero restarts, and the expected 3.16.14 source/format
identity. No restart, live data operation or configuration edit ran. Synchronous CPU saturation was
observed during the stall, but its triggering workload is unconfirmed and is not silently included
in this frontend correction. A fresh healthy baseline remains required before delivery.

### Integrated source reconciliation

The parent inspected and independently verified each completed source lane: 96 core tests across
seven suites, 117 account tests across three suites, and 139 policy/dynamic/lifecycle tests across
six suites. The inventory now uses the actual runtime resolver, scans all 120 shell controls
unconditionally with source/generated parity, and exercises dynamic notes, measurements, lifecycle
and Overview cohort renderers through mocked real feature controllers. Credentials are inert
templates until visible reauthentication, preserve exact bytes, and are wiped/unmounted on step
changes; account operations remain protected independently.

The first core delivery retained legacy ID exclusions and a jsdom-specific bypass; the parent
rejected both despite passing tests. Corrections removed them, added real render-geometry admission,
and exposed finite source/visibility/connected attribution. A later duplication trim removed
accidental bundle growth without changing budgets or required behavior.

Residual asynchronous save callbacks initially rebaselined whole current sections and could erase
newer edits. The parent replaced those callbacks with captured owner/session/value-bound commits:
diagnostics cleans only submitted feedback, timelapse only the submitted control panel after its
current-context response, and restore only its file/mode controls. Seven new regressions include
actual deferred diagnostics decoding and same-count replacement File identity; the associated
four-suite path passes 72 tests. These paths run against synthetic data only, never live restore.

The integrated build passes at **637,475/637,952 bytes JS** and **168,174/171,008 bytes CSS**;
dead-code, architecture, complexity, HTML lint, documentation and test-hygiene checks pass. The
qualified worktree-private toolset and repository hooks are ready, with source manifests unchanged.
Parent browser verification passes all **18 cases** in 2.1 minutes across Chromium, desktop Firefox
and mobile-sized Firefox. They cover synthetic hidden-field/resume events, actual native navigation,
genuine hidden draft retention/reversion and actual lazy credential controller mounting/reopening.
Their synthetic events are not a reproduced GeckoView autofill trace. Independent review, the exact
full local gate, merge and new deployment remain owed at this record.

### Independent review corrections

The first integrated independent review requested four P2 corrections: completion was wired only
to legacy restore rather than the live staged/protected flow; same-target interactions without blur
could retain stale clean baselines; async success retained newer text but failed to advance its
committed baseline; and pending-account/export/lifecycle dynamic inventory states were incomplete.
No P1 or new credential/diagnostic privacy finding was reported. Approval is not yet granted.

Parent regressions first failed for the same-target pointer case and actual diagnostics A/B/C
baseline sequence; an additional no-blur focus case also failed before its correction. New
pointer/focus boundaries recapture only clean state, and successful current-session commits advance
the submitted baseline while keeping differing newer values dirty. The corresponding seven-suite
path now passes 175 tests. The pending-operation selector is intentionally ignored as navigation
context, not persisted content. A bounded live restore/inventory lane and trusted browser gesture
regressions remain underway; no full gate or delivery is claimed for this intermediate state.

The live restore correction now captures the exact file/mode fields on admitted staged/protected
apply and abort, committing only authoritative success and retaining interrupted or pending
completion. The parent verified 273 tests across the associated 12 suites, then added protected
job/context fencing and an actual deferred-context regression; its final five-suite path passes
103 tests. Backup export choices are explicitly ignored as action selection, not content drafts,
without changing their independent active-operation protection. Dynamic inventory now includes
pending account controls, backup choices and lifecycle bodies mounted under shipped fragment roots.
The rebuilt integrated JS is **627,830/637,952 bytes**, with CSS unchanged. Re-review of these four
corrections is underway; exact full acceptance and physical Android validation remain distinct.

The second review confirmed those corrections but reproduced a remaining async-baseline variant:
reverting/refocusing cleanly during response decoding replaced the gesture metadata token and
incorrectly invalidated an otherwise current save. The parent first reproduced the failure, then
separated owner/lifetime tokens from gesture attribution. Ordinary refocus retains the lifetime;
explicit release/reset/teardown and policy/owner/root replacement invalidate it. The final six-suite
path passes 82 tests, including explicit-release fencing and actual diagnostics refocus-before-body
completion. The prior controlled full gate was deliberately interrupted on this source correction
and produced no receipt; two legacy idle-positive fixture failures observed before interruption
were corrected with explicit field policies/rendered injection, without changing their assertions.
The rebuilt JS is **628,201/637,952 bytes**. Final risk-scoped re-review and fresh exact gate remain owed.

The final independent risk-scoped review approved the unchanged production bytes with no remaining
P1/P2 finding; the parent verified its core hash and reused still-valid focused evidence. Parent
browser revalidation passes all 24 cases on the lifetime-corrected source. The fresh full gate then
passed Node coverage (980 suites, 18,190 tests; existing skips retained), but one of 196 frontend
suites failed because an old test required the exact `<form id="baseline-form" novalidate>` tag
without the new policy attributes. The same `novalidate` contract is now asserted through the parsed
DOM, without dropping validation or changing production. No full receipt was published, and browser/
visual stages skipped by the failing gate are not claimed as passing. Final exact acceptance remains
required on this test/documentation-bearing candidate before source delivery.

## 2026-11-01 — gated correction merge and 3.16.15 reservation

The exact final source tree `cee2ad6c991cbeeae9aad21b65bc9cf0548c0a29` passed all **42 blocking
commands** in 39.43 minutes, including frontend coverage, the full Node corpus, Python, browser
journeys and every blocking visual suite. Receipt run `30460d5b-3944-4ca3-8d3e-276521396675` is
retained privately; receipt SHA-256 `ac14c9f06f8b1f0ad838dee7fdd5a967bde4708b6b17daf7a53ae4cc1e88be5e`
and log SHA-256 `2f908afbf66d06b9c09f4341380148f56cb720042f2394278f9cbc22b938590d` bind the evidence.
Final independent Opus review approved the unchanged production bytes with no remaining P1/P2
finding; its terminal report is retained with exact-head local provenance, not a GitHub approval.

[PR #1023](https://github.com/mv2sa/terrarium-tracker/pull/1023) merged as
`c893ee22567fe54ef8a0819f4aa5738eef70ab6c`; its tree exactly equals the accepted source tree.
The merge used the required command-scoped author/committer identity and ordinary pre-push hooks.
GitHub returned no check-runs/status contexts; its private-repository plan exposes neither classic
protection nor rulesets. This is explicit operator-attested local assurance, not a hosted or
protected-check pass. The repository delivery worker strips the design-review assertion and could
not reuse this valid receipt, so standard Git/GitHub handoff retained the same hooks, review and
acceptance rather than altering tooling, policy or configuration.

The primary checkout was fast-forwarded with its unrelated splash-test bytes unchanged. Both
provably merged source/integration branches were deleted without force; the clean external
checkout continues on the release-reservation branch. The official release CLI checked 3.16.15
unused in both namespaces, then appended exactly one reservation for the merged source above.
All earlier ledger bytes are preserved. This is reservation only: no new image is published or
running. The reservation/documentation candidate needs its own exact local gate and independent
metadata review before merge, followed by immutable dual-image publication and fresh app-only
deployment review/verification. Existing operational holds remain unchanged; #969 stays open for
repeated physical Firefox Android 159.0 acceptance with built-in autofill enabled.

The first reservation gate stopped in structure at the rename inventory: the new corrective PR
link raised this tracker's retained internal GitHub URL occurrences from two to three. The exact
manifest count/rationale now includes #1023; no link/history, classification boundary or operational
hold was removed. Parent checks pass the rename inventory and 147 focused release-policy tests.
The four-file reservation candidate requires refreshed metadata review and the exact full gate.

## 2026-11-01 — immutable publication and authorized mount-boundary correction

[PR #1024](https://github.com/mv2sa/terrarium-tracker/pull/1024) merged as
`1b0581c9126ad36934d9280268431633dce7bac4`, exactly matching its gated tree
`4866b5fefb1616e742781a29b3113145d1befafb`. The reservation candidate passed all 42 blocking
commands in 36.80 minutes; receipt run `63b9005a-adb9-4050-9a24-21feb5b2b5c2` SHA-256
`90e216cd9ed7c44612338060fa16e4d7fbb89b5388cbe21b8c20c1ab617b366e`, log SHA-256
`726810a5320f71003b45be85f14ef3472855bde79a3572666ba3934870b3153e`, and independent four-file
metadata approval are retained privately. Reservation/integration branches were removed only after
ancestor proof, and the primary checkout advanced with unrelated splash-test bytes unchanged.

The official dual publisher built only merged source `c893ee22567fe54ef8a0819f4aa5738eef70ab6c`.
Parent registry and embedded-metadata verification confirms **3.16.15**, format **2**, in both namespaces:

- Index: `sha256:58b3f3ed4c3f45ae7e96e05895e697b03d9527c1eaa759b5f32113a9a21c8d02`.
- linux/amd64: `sha256:04645ed8fce24ed9b39028364f576c97e9d4da10d76b85ffd0f17ec5ffe66bcd`.
- linux/arm64: `sha256:afe14a437adc4fbe781c3f0abf20b8e6b85d297b8da9d044986b4a52e912255b`.

Publication is not deployment. Fresh read-only checks still show healthy **3.16.14**, source
`2e9551280a1d572057e1552cab89bb70181c12f3`, non-root operation and zero restarts. The new immutable
image is explicitly pulled, but the deployment planner refused before mutation at its path boundary.
The Owner separately authorized removing only group-write permission from the two Compose files
(`664` to `644`); hashes confirm their contents unchanged. No environment bytes, data permissions,
ACLs, mounts, network or services changed by that permission step.

The remaining refusal applies code/state-directory immutability rules to existing mutable app/media
mount roots. These use ACLs and group/world-write modes for real writers. Removing those permissions
would risk ingestion and record writes, so no data/ACL permission change was attempted. The Owner
explicitly authorized a **bounded repository deployment-tool compatibility correction**: preserve strict
code/config/private-state checks, bind and recheck canonical mount identity, permissions and ACLs,
retain protected-path separation and read-only compatibility probes, and obtain focused/full gates
plus independent security review and merge before the same pinned 3.16.15 app-only rollout. No
OpenCode/OpenChamber/OMOS or other host/client configuration changes are authorized or performed.

The published application source/image stays unchanged. Architecture review and native read-only
ACL-capture preflight precede implementation; fresh target-bound deployment approval and rollback
evidence remain owed. All operational holds remain unchanged, and #969 stays open for repeated
physical Firefox Android acceptance after rollout.

Native parent preflight confirms unprivileged metadata reads across all nine mount roots, including
five foreign-owned private roots and four ACL-backed shared roots. Only verified `ENODATA` is ACL
absence; the collector-owned proc-fd alias requires following that kernel-owned link to obtain the
pinned inode's ACL, while no-follow reads return unsupported-operation errors. No live metadata
was changed. Architecture review approved a separate typed data-boundary validator, unchanged
strict code/config/state primitives, private root/ancestry fingerprints, actual container-root
measurement and non-retryable drift checks at plan/admission/mutation/recovery boundaries.

The first bounded guard delivery passed 119 focused tests but did not yet meet that contract:
parent inspection found fail-open protected-path handling, a fabricated ACL fallback, incomplete
ancestry/schema acceptance, omitted device comparison, duplicate collector behavior and vacuous
phase-injection assertions. The same writer is correcting these before independent security review;
a disjoint disposable-engine lane supplies real mount-object evidence. No guard PR/gate/deployment
acceptance is claimed for this intermediate candidate.

The disposable-engine specialist stopped at `OMOS_INFERENCE_SAFETY_PAUSE`. Native task/session
status confirmed stopped/idle execution; its partial harness changes are preserved. No configured
model chain, retry budget, variant or configuration was reset. Engine acceptance remains owed,
and parent verification resumes only against reconciled production artifacts; the stopped summary
does not establish a real-engine pass or discharge the review requirement.

Parent reconciled corrected guard code and completed bounded retained harness work without
restarting the paused child. Focused deployment suites pass 124 tests; native host/current-container
metadata agrees on all nine roots and four ACL-backed roots. Seven disposable real-engine cases
pass in 135.05 seconds using cached application images and synthetic mounts: mutable ACL activation,
ACL-only drift rejection, retained bind-inode disagreement, original interruption/recovery behavior
and post-start host replacement refusing terminal journal success. No live data, ACL or service
changed. Labeled rehearsal resources under other cache roots were retained without ownership proof.

Independent security review found a leftover raw-error debug hook. It is removed, and the existing
secret-sentinel test checks that setting that flag produces no raw output. Host checks now run after
runtime readiness before terminal success, and review-path separation precedes review retention.
Independent security re-review approves the unchanged guard bytes with no remaining material
findings. Its report and exact code hashes are retained privately. The integrated tool/documentation
candidate still requires its exact full gate and merge before fresh target-bound live deployment.

The first exact guard gate failed only the execution-ownership census: the rehearsal's newly
approved Python transport changed its literal dispatch prefix, and the fixed mount collector's
new module/helper calls were not yet registered. The census is being updated to describe exact
repository-owned invocations and targets; no catch-all prefix, source exclusion or executable
allowance is added. No valid guard receipt was produced. Reviewed guard bytes and native/engine
evidence remain unchanged; focused census checks and a fresh exact integrated gate precede merge.

The next exact gate passed the corrected census but exposed a separate closed delivery-catalog
assertion (13 entries versus the new 14) and three historical care-audit failures. The catalog
assertion now names the exact 14 entries, Python executable and fixed helper. The care authority
transitively byte-binds `lib/source-ownership.js`; no care logic/schema/source membership changed.
Parent recomputation through the unchanged authority with the prior catalog preimage reproduces
all five old care digests and every non-care field unchanged. Independent security review approved
only the five `careContractDigest` literals and five matching static canary expectations, following
the existing Turnkey Delivery/Delivery Lifecycle Hardening precedent. The reviewed current catalog
SHA-256 is `e5961c0084d25fd42a8c740c3c5b87601cb8e02f107252c953fe06996ef71cc6`.

| Selection | Prior care binding | Reviewed catalog-only binding |
| --- | --- | --- |
| v7 | `143cc201a0f8506b815274a6abd84e9cbd85977dce1d0688763ef48d0432e246` | `9ca10b9eff2718b5dd6e65896a1e1d8666a2eb6a0181e1fcaca2db062322ec36` |
| v8 | `5ba7e5f3411b506bc8cfb0740568685f7ae408a9a0edebe95c1be6da0dc6a6c1` | `a9e4f3dbba5f4e296cf240d91454f5d9809082212127f712974a0f6f0c67d3de` |
| v9 | `3aa0bfce029a47034574d6c7e3d94cee9a90db3b05d7115726e955585fa135e2` | `6e08d06d8334c84c60920c1881d14c84a14b7b8ba85b12e7b042c95aa992aaeb` |
| v10 | `8a21dcdbd2aefba19b87b3dbe028c3b0ecaaec9409b99ac66b4086a5f06a9baa` | `066f1a873cde6c5eaa36a8b1ab8d82d0c089955340b2096ab44645fbfffed3bd` |
| v11_weight_preference | `a182a0a32b0142b31c9a36179f1a71b5f50773441c5436f180d99c4d8fd37477` | `91d9ffb221446e7e22c62e0f0547672fe9ba82968f7ba6c46d9f97839a1e352a` |

Parent checks confirm exactly ten literal substitutions across the two approved files, five current
tuples accepted and all five prior tuples refused with `SOURCE_CONTRACT_MISMATCH`. Focused care,
closure, canary and ownership checks pass 229 tests across ten suites. No evidence citation, feature
flag, enrollment record or operational hold changed. The failed gate produced no receipt; the
complete reviewed candidate still needs fresh exact full acceptance before merge and live rollout.

## 2026-11-01 — guard merge and fresh rollout admission

The exact integrated guard tree `d7b13c012f03a927487a320a467551e328d72f28` passed all 42 blocking
commands in 37.93 minutes, including browser and visual gates. Receipt run
`8fbe03c2-2f66-40a4-946a-169de4786c35` SHA-256
`fee484b96aa7da02dc0edc36edf321441ddd3d52f5f67e2e1accecc76a5c2435` and log SHA-256
`cdba54e16744110ee70c652d6d8132dbf01b82211276577430f5792869d911f7` are retained with the actual
security, inventory/documentation and catalog-only binding reviews. PR #1025 merged as
`71fb704086af3771f7d6786e303013ab5fde9a89`, exactly matching that accepted tree. Both command-scoped
commit identities are correct; standard hooks and the local gate receipt were preserved. The primary
checkout advanced without changing the unrelated splash-test bytes, and provably merged guard
branches were removed without force. This tooling merge leaves the published application unchanged.

Fresh planning then refused a group-writable user-installed Buildx binary. The Owner explicitly
authorized only its group-write removal (`775` to `755`); the parent verified unchanged executable
bytes, with no Docker configuration/data/ACL/service changes. Strict tooling checks remain intact.
The next plan reached runtime-envelope verification and refused before retaining a plan or consuming
authority. Read-only diagnosis is isolating that mismatch; no application activation or environment
replacement occurred. A fresh independent target-bound review/approval and runtime verification
remain required, and repeated physical Android acceptance is still separate.

The exact runtime mismatch was only `TZ`: configured `America/Los_Angeles`, running `Etc/UTC`.
The Owner chose to retain Los Angeles and explicitly authorized a narrow same-image baseline
restart, rather than changing `.env` or relaxing drift verification. Independent operational review
approved its pinned current-image/config/environment manifest. Immediate prechecks matched the
manifest, and the fixed Compose command recreated only `app` with `--no-build --no-deps --pull never`.
Parent postchecks confirm healthy 3.16.14, the unchanged source/image/format, zero restarts, non-root,
MTU 1280, only TZ changed in the container environment, unchanged `.env` bytes, and all nine host/
actual-container mount identities and ACLs unchanged. This is timezone reconciliation, not 3.16.15
deployment, and grants no unrelated schedule/hardware/data operation.

The read-only compatibility probe also refuses four historical backup directories beside the
active format marker. The Owner authorized inspection and a narrowly reviewed archive move only
if complete and unreferenced, with no deletion, care rewrite, ACL change or weakened probe. Read-only
inspection and parent hashes classify their 9/12/6/6 files as superseded release/report/telemetry/
browser-test backup and rollback artifacts; no symlinks, special files or pending writes were found.
The active format marker is unchanged. Known repository, environment, service/schedule and mount
references do not use these directories; broader privileged-host reference assumptions remain
explicit. A bounded dry-run/default, same-filesystem rename artifact and synthetic tests are being
prepared for independent review before moving anything. Historical archive bytes and metadata must
remain intact. Fresh 3.16.15 plan/review/one-use approval remains required afterward.

The archive mover passed 23 synthetic tests, then parent review removed its root execution branch.
Independent operational review approved a two-stage operation: initialize only the newly created
empty archive root using a CHOWN-only, read-only-root/networkless helper, then run the fixed mover
as `10001:10001` with all capabilities dropped. A read-only capability check corrected the review's
root-listing assumption; parent-owned emptiness prechecks and non-root postchecks preserve the
invariant without adding DAC capabilities. A shared parent bind keeps renames on one mount.

The full dry-run verified four eligible directories without moving them. The explicit apply then
renamed those directories to sibling `data/evergreen-installation-history`, preserving all 33
file hashes/inodes, ownership and modes. Independent read-only post-verification confirms all
four archived directories match their exact preflight manifests, the active marker is unchanged,
and the original nine mount-root/ancestry metadata and `.env` bytes are unchanged. The first wrapper
attempt had a syntax error before executing any operation; the corrected wrapper performed one
actual apply. No deletion, care record rewrite, existing ACL change or automatic recovery occurred.

Fresh repository-owned planning now passes for 3.16.14 to immutable 3.16.15, format 2. Both positive
read-only compatibility state hashes agree, all nine mutable mount boundaries are bound, and the
configured health deadline is 170 seconds. The exact plan and implementation hashes, independent
target-bound review and one-use approval remain private. Deployment is not yet claimed while that
review is pending; original source/image, environment-byte preservation and operational holds remain.

## 2026-11-01 — reviewed 3.16.15 rollout verified; physical acceptance remains open

Independent security review approved the fresh exact plan and implementation under `image-only-app`.
The retained operator-attested terminal report is bound to that plan; no GitHub or cryptographic
review claim is implied. The repository CLI approved once and applied once, preserving the original
environment preimage and spent authorization. Apply reached terminal `verified`, and a separate
read-only CLI verification plus parent checks confirm:

- **Version/revision:** 3.16.15 / `c893ee22567fe54ef8a0819f4aa5738eef70ab6c`, format 2.
- **Runtime:** healthy, non-root `10001:10001`, zero restarts, original nine bind mounts and MTU 1280.
- **Identity:** the immutable index and selected amd64 manifest match the published proof. This
  engine reports the index in `container.Image`; the selected platform descriptor/config is
  independently verified, not confused with that index. An initial parent check assumed a config
  digest there and was corrected to the existing reviewed containerd identity contract.
- **Configuration:** all non-image `.env` bytes and Compose bytes preserved. The separate earlier
  Owner-approved timezone reconciliation is retained; this image-only update keeps Los Angeles.
- **Recovery:** prior immutable 3.16.14 image, exact environment preimage, reviewed plan/report,
  consumed one-use approval and verified durable journal remain privately retained. No production
  rollback, migration, care rewrite, provider/hardware activation or unrelated held operation ran.

Deployment evidence and hashes remain in the private operation record, outside the cleaned source
worktree. Source/release/guard reviews and exact-gate receipts remain valid for their respective
candidates; final delivery documentation has its own review/gate/merge. Unknown-ownership rehearsal
resources and the unrelated primary splash-test edit are preserved, never force-cleaned.

### Required repeated physical acceptance

Issue #969 stays open. On the physical Firefox Android device, retain built-in autofill and first
load a fresh page showing **3.16.15**. Without opening editors, browse Overview, Timeline, Trends
and Settings; background/resume the app, then address-bar reload Overview and Trends. Repeat this
untouched sequence across **two fresh page lifecycles**, confirming no native leave prompt or
unsaved-draft diagnostic. Pair it with a genuine visible edit: verify reload/navigation protection,
then revert/discard that edit and verify clean reload. Report any recurrence's exact finite toast,
view and lifecycle steps, without credentials, care records or private screenshots.

The parent verified 24 Chromium/desktop Firefox/mobile-sized Firefox browser cases, including
synthetic hidden events/resume, real native navigation, trusted label/keyboard changes and genuine
hidden/detached draft retention. This is not Android GeckoView/password-manager event acceptance;
the original physical input/event source remains a hypothesis until repeated Owner testing.
