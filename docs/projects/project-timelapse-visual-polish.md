---
project: "Timelapse Visual Polish"
description: "Consistent Timelapse action links and compact, balanced collapsed date-range controls."
status: active
current: "Owner quiet window confirmed; unchanged CLI tests now have headroom; Gaia composition and 3.13.3 reservation await exact validation."
next: "Validate the integrated candidate, merge, verify applicable hosted checks and deliver the immutable 3.13.3 visual source."
updated: "2026-10-12"
---

# Timelapse Visual Polish — execution tracker

## Objective and authority

Issue #925 records the owner's mobile report: Timelapse action links styled as buttons retain
inconsistent underlines, and the closed optional date/time range has excess space below its label,
including during rendering. The owner requested fixes in a clean worktree. Continue the standing
review/gate/delivery workflow for the approved visual slice; do not change encoder, selection,
quality, stabilization, data, sensors, care tools or held operations.

Observable outcome: button-style links look consistent with native action buttons, while closed
range cards hug a balanced, comfortably tappable native summary in every render state. Expanded
fields and values, keyboard disclosure and generation/download parameters remain unchanged.

## Execution brief

- Clean isolated branch `omos/timelapse-visual-polish` starts from current `621de457`.
  The primary checkout's nine staged sensor-recovery files and the separate Keeper Reports
  worktree remain untouched. Parallel projects retain their existing ownership and holds.
- Parent owns integration, this tracker/index, independent validation, release and cleanup.
  Designer owns bounded Timelapse CSS/markup, related feature copy, synthetic browser/unit tests
  and legitimate visual baselines. No overlapping source writers.
- Private owner screenshots contain camera imagery: reference only, never committed or uploaded
  to the issue. Repository regression artifacts must use synthetic/demo fixtures.
- The deployed backend reports 3.12.7/`393cff99`. Screenshot footer wording appears older than
  the current selection-accounting UI; this is a freshness hypothesis, not a dismissal or proof
  of the layout cause. Unauthenticated asset requests return login HTML, not CSS/JS, so they
  cannot establish actual client asset versions. Deployed source inspection is read-only.
- Require before/after computed decoration and range geometry in idle, preparing/evaluating,
  encoding, ready, error and cancellation states. Preserve a minimum 44px target, native marker,
  focus and Space/Enter interaction, wrapped labels and entered values after close/reopen.
- Validate mobile 320/390/412 and desktop 1440. Inspect available additional browser engines
  when practical; do not claim physical-phone qualification from emulated viewport tests.

## Evidence path

1. Reproduce on a freshly loaded isolated app with synthetic data. Check computed `text-decoration`
   for Open/Download/File List versus native buttons, including interaction states.
2. Measure the closed card, summary and rendered text bounds; detect hidden-content reservation,
   unbalanced target space and parent-grid stretching through dynamic status changes.
3. Add regressions that fail before the correction. Update intentional synthetic screenshots only
   after the geometry and interaction assertions establish the fix.
4. Parent independently inspects artifacts and reruns focused tests/build/budgets, then requests
   read-only visual/code review and the repository's exact full local gate before normal delivery.

Focused commands include the timelapse/settings Vitest suites, `npm run build:frontend`,
`npm run check:bundle`, `npm run check:docs-size`, the timelapse smoke cases and relevant style-guide
visual cases. `npm run ci:all` remains the integrated blocking gate; borrowed dependencies and
focused passes are diagnostic only. Preserve current DESIGN intent, feature references,
style-guide examples and legitimate baselines rather than reducing accessibility to satisfy size.

## Milestone ledger

| Milestone | State | Evidence / next step |
| --- | --- | --- |
| VP-00 reproduction and qualification | Complete | Underlines reproduced; large gap not reproduced in fresh source and Owner confirms full page reload removed it on Firefox Android. |
| VP-01 bounded UI correction | Complete | Parent verified 35 unit tests, 14 mode/state/browser cases, build/budget/style/HTML checks and four style-guide cases. |
| VP-02 reviewed repository delivery | In progress | Reviewed source and focused evidence; fresh integrated exact gate, linked PR and merged-tree verification remain owed. |
| VP-03 visual deployment and handoff | Pending | App-only reviewed/gated slice under standing visual-delivery authority; holds and rollback preserved. |

## Reproduction and integrated candidate evidence

The anchor underline defect was reproduced before source edits: Open, Download and FFmpeg list
links inherited native underlines while Reload/Delete did not. The new Timelapse-scoped rule removes
decoration without changing anchor semantics, focus or ordinary text-link styling.

The large reported collapsed-card band was not reproduced in the fresh source. The first private
screenshots and four new cases used Daily Best, so the parent required genuine All Photos selection
and a visible filter panel before accepting the rendering-state reproduction. All Photos now uses
the real select change handler and status renderer, with all six filter controls visible and correct
busy/ARIA state. Seven transitions at 320/390/412/1440 preserve card heights: 64.375px at 320 with
wrapped text; 46px at the other widths, including evaluating at 7%. Firefox 390 diagnostic checks
also pass. WebKit could not launch because host libraries were absent; no dependencies were changed.

The Owner identified Firefox on Android and confirmed the large band disappeared after a complete
page reload. This confirms the fresh-page result, not a precise cache/version diagnosis. The new
CSS is not credited with that pre-deployment improvement. No cache redesign or version diagnostic
was introduced.

A small minimum-target text imbalance was corrected without shrinking the 44px target or replacing
the native marker: normal ink insets improved approximately 14/15px to 14.41/14.59px. The card also
uses start alignment so a grid row cannot stretch it. A clearly labelled synthetic +200px grid
pressure regression establishes that guard: removing only the guard in a private browser stylesheet
variant fails four cases with 56 stress assertions; normal source passes. That stress is not
claimed as the original phone cause. All production bytes were checked against protected backups.

Parent independently passed 35 Vitest tests, all 14 Timelapse browser cases without snapshot updates,
frontend build, bundle budget, changed-partial Stylelint, HTML parity and docs-size checks. App HTML
and runtime JavaScript are unchanged. JS remains 500,591/510,976 bytes; CSS is 146,662/156,672 bytes.
Existing native-range/value/request assertions remain intact. New repository screenshots use only
synthetic/demo content; owner screenshots were never reused, committed or uploaded.

The required style-guide example left only 3px in its former desktop growth guard. Parent measured
24,597/36,478/27,686px at 1280/390/700 and adjusted finite limits to 27,200/40,200/30,600px, roughly
10% headroom. The guard, settled-height capture and content are unchanged; actual page captures are
not enlarged or cropped by this budget adjustment. All four relevant style-guide cases pass.

Independent source/test/baseline review approves the completed candidate with no must-fix findings.
All Photos and Daily Best truly exercise their respective UI composition; the two updated desktop
range baselines differ only by the expected 1px marker/label centering shift, with mobile baselines
unchanged. Independent visual inspection confirms compact Chromium/Firefox All Photos evaluation
and plain action labels. Actual visited-history decoration is not script-verifiable because browser
privacy filters computed styles; the source has no dedicated visited underline. No WebKit or
physical-phone qualification is inferred from synthetic browser captures.

These approvals and focused passes are not exact full-gate acceptance or production delivery.
The Owner's fresh Firefox Android confirmation addresses the originally reported large band;
the new centering/no-stretch hardening is not described as its proven cause.

The final structural precheck initially reported missing local diagnostic dependency resolution
after the writer removed its borrowed symlink, plus one genuine browser-test import mismatch.
Restoring diagnostic dependency visibility removed those package-tool findings. The browser
module is now passed as an explicit served URL to the serialized browser callback rather than
treated as a Node filesystem import. This preserves the exact real renderer without changing
runtime code or Knip configuration. Parent verifies zero findings against the unchanged empty
baseline, architecture parity and all 14 browser cases. Visited-history wording was corrected
to avoid claiming what privacy-filtered computed styles cannot establish.

## Integration boundary and failed gate evidence

The first full local run completed every command but was rejected by the coordinator because
candidate inputs changed. The source/index tree remained exactly `c1c35313`; shared `origin/master`
advanced from `621de457` to the separately merged Reports source `10a8fe27` during validation.
Changing that pinned comparison base invalidates acceptance even when individual tests pass.
No receipt was accepted, and no policy override or grandfathered pass is claimed.

The parent checkpointed the reviewed UI work with normal commit checks, then rebased on the new
Reports integration. Only generated CSS and style-guide capture limits conflicted. Composition
rebuilds CSS from all source partials and measures the combined guide, preserving both projects'
required examples and intent. Re-review and a fresh exact integrated gate remain required before
delivery. The other workstream's checkout, implementation, controls and operational holds are
untouched.

The generated stylesheet now contains all 121 upstream Reports selectors plus the frozen Timelapse
rules. Combined guide heights are measured at 25,722/38,304/28,883px, with finite ~10% limits
28,300/42,200/31,800px; the entire upstream capture/assertion body is unchanged. Both required
showcases and all unique IDs remain present. Four Timelapse guide crops alone were refreshed after
independent comparison showed identical markup, dimensions, local geometry and computed styles,
with only fractional document positions/rasterization changed by preceding Reports examples.
All other 44 snapshots were byte-identical through that refresh; no production style or test
threshold was changed to accept a failure.

Parent independently reran frontend build, HTML/CSS parity, bundle checks, all 14 Timelapse cases
and all seven combined guide cases without snapshot updates: all passed. Integrated JS is
521,046/573,440 bytes and CSS 155,469/171,008 bytes against upstream's reviewed Reports budgets;
this visual slice introduces no application-budget update. Rebase completion, composed-delta
review and fresh full-gate acceptance still precede delivery.

Composed code review and independent eight-image before/after inspection approve the rebase delta:
the same 43 intended files remain, all Reports styles and seven upstream guide assertions survive,
and the four crops differ only by expected sub-pixel rasterization/crop rounding. The 320px label
still wraps without clipping and native link/disclosure behavior is preserved. The parent verified
the rebased commit/tree and a clean worktree. For the repeat exact gate, a standalone validation
checkout with independent Git refs prevents another session's fetch from moving the comparison
base during this run; normal candidate/toolset/receipt checks remain mandatory and unchanged.

## Validation recovery and final release candidate

The independent-ref run exposed a separate toolchain-identity mutation: 27 private Python bytecode
files created during validation changed only the toolchain digest, not source, policy, dependencies,
environment or Git refs. The parent verified the 766,190-byte delta and two stable official captures
after those files existed. The warm official toolset was retained; no cache exclusion, policy change
or fabricated acceptance was used. The likely isolated-child bytecode flag gap remains a tooling
follow-up, not a change in this visual slice.

A subsequent exact run failed six inherited sensor-migration CLI tests at their existing five-second
deadlines under filesystem journal contention. Independent analysis and a focused unchanged pass
found no reproduced correctness defect; fixture setup, FULL SQLite writes and backup fsyncs share
the disk. The first focused command's global-coverage exit was not promoted as acceptance. The
Owner selected a quiet I/O window rather than authorizing fixture changes. In that confirmed window,
the parent reran all 14 cases successfully with their unchanged five-second deadlines; the slowest
case took 685ms, versus 4,533ms during contention. Focused coverage collection alone was disabled
for this diagnostic, not for the exact release gate. No timeout, worker, durability or assertion
change was made; all sensor runtime and fixture sources remain untouched.

While waiting, upstream advanced to the approved canonical Gaia artwork delivery `062e1bc4`
(3.13.2). The Timelapse branch rebased cleanly, preserving that artwork, all Reports code and the
same 43-file visual delta. Application source is now **`333b610956b874bf2cfaa5c197fef5ea27ac28df`**.
The standard utility dry-checked both namespaces and appended **3.13.3** for exactly that source,
with the entire ledger prefix preserved. Existing 3.13.0/3.13.1/3.13.2 reservations are unchanged;
none is retargeted. Reservation is not publication or full-gate acceptance. If source changes become
necessary, this immutable reservation remains retained rather than silently rewritten.

The integrated reservation/documentation candidate still requires independent composition review,
the exact full local gate, normal merge and applicable hosted/protected checks before publication
and app-only deployment. Data format remains 2; no sensor, recovery, authority, care, credential,
storage or hardware hold is lifted. Final deployment must preserve newer merged artwork and Reports,
use verified dual-namespace/multiarchitecture image identity and capture a fresh private rollback
baseline rather than assuming the earlier live image is still current.

## Follow-ups outside #925

At 390/412px synthetic widths, the existing equal-width action row can wrap the Download emoji
above a left-aligned label while Open/Reload stay on one line. This predates underline removal;
it remains a separate responsive-affordance follow-up rather than an unreviewed layout expansion.

## Boundaries and follow-ups

No timelapse generation algorithm or quality threshold changes. Do not hide required copy, shrink
targets, flatten design, replace native link/disclosure behavior or simply normalize screenshots
to accept the reported problem. A persistent frontend-version diagnostic or browser-cache redesign
would be separate scope unless evidence proves it is necessary for this specific correction.
