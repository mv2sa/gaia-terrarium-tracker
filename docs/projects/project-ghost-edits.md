---
project: "Ghost Edits"
description: "Resolve #969 false unsaved-change warnings while preserving genuine drafts and active work."
status: active
current: "PR #976 merged after exact 39-command gate; immutable 3.16.4 identity reserved for source 55319e6a, publication pending."
next: "Gate and merge release reservation, verify dual-GHCR publication, review target-bound rollout and deploy image-only slice."
updated: "2026-10-20"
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
| GE-04 Merge, owner-verification deployment and cleanup | In progress | Source PR #976 merged; 3.16.4 reserved, metadata gate/publication/target-bound rollout pending. |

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
