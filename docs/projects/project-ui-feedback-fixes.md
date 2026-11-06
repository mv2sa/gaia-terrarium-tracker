---
project: "UI Feedback Fixes"
description: "Responsive UI corrections, genuine 24-hour Overview means, and calmer lifecycle behavior."
status: complete
availability: "current"
availability_note: "Reviewed UI/lifecycle and genuine 24-hour summaries are deployed in 3.16.18; physical Owner acceptance remains separate."
current: "3.16.18 and backward proof remain verified; the preserved maintenance closeout is integrated after source recovery and needs fresh acceptance."
next: "Publish the freshly accepted integrated closeout and retire only owned, merged lanes; preserve physical Owner acceptance and unrelated work separately."
updated: "2026-11-05"
---

# UI Feedback Fixes

## Objective and authority

Deliver the Owner's screenshot-backed UI corrections without regressing already-good mobile
layouts, mislabeling sensor evidence, weakening data protection, or hiding operational warnings.
The Owner authorized implementation, focused and exact-candidate verification, independent review,
necessary PRs/merges, documentation, milestone app-only deployment and safe merged-lane cleanup.
Deployment is not physical Owner acceptance and does not lift unrelated operational holds.

The integration branch starts from `9152f269`. Unrelated primary-checkout loading-splash test edits
and the independent delivery-reliability worktree remain untouched. The parent session owns shared
contracts, documentation, generated assets, integration, final acceptance and delivery.

## Frozen scope and decisions

- Desktop Dashboard Configuration uses its available width through a scoped two-column field
  layout; unrelated shared form grids, persistence and dirty-state boundaries remain unchanged.
- Add / Remove Terrarium panels use equal desktop columns and preserve narrow-screen behavior,
  destructive distinction, data-preservation defaults and capability/demo restrictions.
- Reports uses independent section switches, a prominent left-hand Timeframe, one default-closed
  Measurement details disclosure per comparison card, and no obsolete duration estimate. Primary
  dates/values and comparison limitations remain visible; Markdown and generation semantics remain.
- Trends has one full-width graph per row and a separate full-width responsive insight grid.
- The centered header matches navigation width; the logo-adjacent visible label/name composition
  is balanced without reducing the 72–88px logo or 44px controls.
- Camera modification timestamps say File modified; their basis never becomes capture time.
- Both Overview mean metrics use the trailing 24 elapsed hours. Each selected probe contributes its
  supported-time mean with equal probe weighting. Missing coverage remains explicit; named mode and
  All probes retain latest readings. History loads after fleet first paint and fails independently.
- Document reload eligibility is 12 idle hours, including hidden time. Genuine activity cancels a
  deferred reload before navigation starts. Other idle policies, polling and session security stay.
- The Overview First-run checklist is installation-first-run only, using existing registry authority.
  Established installations retain Setup Validation and source warnings, not a resurfacing onboarding
  card. No persisted completion marker or migration is introduced.

The detailed acceptance contract is [UI feedback refinements](../features/ui-feedback-refinements.md).

## Dependencies and ownership

| Lane | Owned area | State |
| --- | --- | --- |
| Header design | Header CSS/fragments and dedicated geometry smoke | Focused verified; real-font/visual acceptance pending |
| Settings design | Dashboard/manage-card fragments and scoped Settings CSS | Corrected and focused verified; mobile geometry retained |
| Reports design | Reports fragment/CSS, disclosures and estimate removal | Focused verified; style-guide source synchronized |
| Trends/copy design | Trends layout and shared timestamp labels | Focused verified; integrated visuals pending |
| Overview backend | Summary API/calculation, injected history and route policy | Source/test reviews approved; focused strict 100% and hygiene verified |
| Idle lifecycle | Reload threshold/activity and focused regression tests | Focused verified; independent UI/lifecycle review approved |
| Onboarding lifecycle | Registry-bound checklist eligibility and focused tests | Focused verified; reference-authority correction independently approved |
| Overview frontend | Deferred summary rendering and cancellation | Focused verified, including authenticated synthetic-history API journey |
| Integration | Shared docs/style guide/generated output/baselines and final gates | Pipeline and reviewed visuals integrated; candidate freeze and exact acceptance active |

Parallel writers have disjoint paths. Shared fixtures, style-guide examples and final screenshot
updates are integrated only after the relevant writers finish. Reviews are independent/read-only.

## Upstream pipeline prerequisite

The Owner requires the in-progress pipeline efficiency/stability work to land before expensive
final gates. At kickoff, origin/master is `9152f269` and no upstream PR is open; delivery-reliability
changes exist in their separately owned worktree. Do not copy that unmerged work or take over it.
Continue unblocked implementation and focused checks. Before final acceptance, identify the landed
pipeline change, refresh origin, integrate it, reconcile affected tests/configuration, and run final
gates on that exact integrated candidate. If it is not landed, final gates/delivery remain blocked.

## Milestones and evidence

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| UF-01 Contracts and isolation | Complete | Approved decisions and clean integration worktree established; scoped writers dispatched; documentation checks pass. |
| UF-02 Responsive presentation | Focused verified | Desktop/mobile geometry, controls and disclosures pass; independent UI review approved; integrated visuals remain held. |
| UF-03 Historical Overview means | Focused verified | Numerical/source/lifecycle/resource proofs, test hygiene and independent reviews pass; exact integrated gate remains held. |
| UF-04 Calmer lifecycle | Focused verified | Boundary/activity/first-run causal checks and independent UI review pass; exact integrated gate remains held. |
| UF-05 Integrated acceptance | In progress | Pipeline and reviewed visuals integrated; exact staged full local gate and final identity review remain. |
| UF-06 Delivery and cleanup | Pending | Reviewed/gated merge, immutable release, app-only rollout and rollback proof, then safe merged-lane cleanup. |

### Focused integration evidence

Entries below retain the chronological evidence, including superseded failures. Current state:
UI/lifecycle, backend source and final test corrections are approved. The pipeline prerequisite is
now merged and integrated at `8614c0b0`; the visual completion lane and exact acceptance resume below.

- Parent inspected Trends/caption artifacts and independently ran the two assigned Vitest files:
  34 tests pass. The assigned responsive/layout Playwright files pass all four tests, including
  320–2560px, rotation and enlarged-text geometry. This is diagnostic evidence, not visual release
  acceptance. No telemetry calculation changed.
- Parent inspected Reports artifacts and independently reran 190 frontend tests and seven synthetic
  browser journeys successfully. Switch preferences/payloads, default-closed metadata, visible
  limitations and estimate absence hold. Remaining style-guide and old estimate-only smoke assertions
  are assigned to the same specialist; progress/recovery cadence stays untouched.
- Parent's initial Settings browser run passed 15 of 18 cases. The retained failures led to a true
  fractional content-box measurement and a corrected causal save journey: a temperature save revokes
  reading authority, so Retry must preserve the draft before its successful save. No production save
  behavior or assertion tolerance was weakened. After moving the unchanged desktop CSS into the
  support partial and regenerating served assets, the parent independently passes all 18 cases.
- Parent independently passes all 13 header geometry/picker journeys, including wide-screen caps,
  visible copy alignment, mobile content insets, enlarged text, long names and short landscape.
- Parent independently passes 35 idle-return frontend tests and 13 browser journeys. The document
  threshold is 12 hours while application idle remains four hours; trusted-activity cancellation,
  blocker independence, URL preservation and no repeated reload are covered.
- Parent independently passes 21 first-run frontend tests and two browser journeys. Established
  installs skip retired checklist reads; mandatory initial creation remains. Legacy callers are being
  reconciled to authoritative readiness without suppressing ongoing source/Setup Validation warnings.
- Reports style-guide source is synchronized. Parent independently passes all 19 existing Reports
  progress smoke cases after removing only obsolete estimate assertions; elapsed time, phase,
  recovery and polling behavior remain covered. Visual execution/baseline review remains held.
- Parent independently passes 169 focused Overview backend tests, 53 history/trends tests and the
  two selected route-inventory contract tests. A targeted strict-coverage audit exposed gaps
  (91.09% statements, 84.53% branches across four Overview files); test-only correction is active,
  without ignores or threshold changes. Independent backend review and deferred frontend work proceed.
- The broader legacy smoke run retains six failures: five established-install checklist expectations
  and a test directly provisioning Demo without the corresponding client transition. Those fixtures
  are being reconciled with the actual lifecycle and historical-summary DTO, not by weakening fences.
- Independent backend review requires revisions: composed Pi cancellation/actual-transport ownership,
  cross-level unit compatibility and redacted runtime-versus-unknown-scope status classification.
  Authoritative interval serialization, cache clock behavior, source-admission limits and composed
  acquisition/performance evidence also need completion. Passing unit tests alone are not acceptance.
- The expanded parent-run Overview selection now passes all 205 tests, with 100% statements,
  functions and lines but 99.44% branches in the targeted four-file audit. Production corrections
  are still in progress, so this is not final coverage evidence. The test-only lane preserves those
  cases while splitting the enlarged service test file; the source lane has disjoint ownership.
  A reported temporary API mismatch during rewriting is not a reason to overwrite live work.
- Mechanical test organization is independently verified: all 205 cases still pass, the original
  299-line service-core test file is byte-unchanged, and the new summary service/calculation/route
  files are 641/324/133 lines. No new file-size warning is accepted in place of that split.
- The first backend correction selection independently passes 139 cases. Its oversized test
  monolith was then split into four focused files plus a fixture, preserving all 139 cases and
  keeping each file below 800 lines. Five collected helper modules have scoped 100% evidence;
  a broader 472-case run exposes a mismatched pressure fixture and missing real-wiring/adapter
  coverage. Those are being corrected without accepting that partial run as a full gate.
- Backend re-review still requires three bounded fixes: signal checks after the final awaited cache
  validation; optional envelope accounting through canonical projected pages before accumulation;
  and top-level Pi array row limits before JSON materialization. Additional native-body/source-line
  refusals and a dense default-service/concurrent-latest proof remain in the same reader path.
  The original Pi transport ownership, cross-level units and authoritative-window findings are closed.
- Static cleanup removes an unused public helper export and expresses a browser-only test import
  as an explicit runtime URL. The parent reruns 22 first-run frontend and 18 Settings browser cases
  successfully. Remaining dead-code findings are the three unused backend constant exports; no
  baseline entry or test threshold is used to accept them.

### Real-wiring test lane reconciled

The parent independently runs the expanded 32-suite selection: all 546 cases pass. The mounted
summary API, real canonical/Demo history plumbing, evidence adapters, source revocation and runtime
ownership now contribute Node coverage rather than relying solely on browser/API proof. The typed
503 pressure fixture uses `OVERVIEW_BUSY` and retains its `Retry-After` assertion. The original
299-line service-core test remains unchanged; the new files remain below 800 lines.

Strict coverage still exits 1: 99.70% statements, 99.43% branches, 100% functions and 99.75% lines.
Remaining gaps are in the cache reader and Overview service, both owned by the active source-fence
lane. Reconcile that lane and rerun before deciding which causal tests or unreachable-code cleanup
are still needed. This passing functional selection is not strict or integrated release acceptance.

### Final source-fence and coverage evidence

The parent inspects the final source-fence artifacts and independently passes all 145 assigned
correction/Pi/history cases. Canonical bounded pages charge projected-row counts and serialized row
JSON before accumulation; Pi preflights top-level array counts before `JSON.parse`; bounded cache
parsing counts physical lines without a split array and checks raw line size before parsing.
Cancellation disposal remains awaited. Acquisition limits are not peak-memory limits, and canonical
byte accounting is explicitly not SQLite/raw-event/descriptor accounting.

The qualification tests exercise a real Pi client, history reader and summary calculator, plus an
actual default-deadline Overview service with a concurrent latest HTTP read. The parent reruns the
causal assertions: latest succeeds while summary work is active, both metrics retain all 64 probe
contributors, and the summary completes inside the default 15 seconds. The specialist's recorded
run reports 5,157 ms summary / 30 ms latest; these are one representative run, not p95 or throughput
guarantees. Reported RSS/heap deltas remain process deltas, not peak-memory evidence.

The parent removes the unused cache-eviction default and duplicate abort guards, preserving the one
synchronous cancellation check after the last awaited validation. Forty focused service/cache cases
pass. The final test-lane response repeats its prior report without the requested new proofs; after
confirming that session is idle and the expected artifact is absent, the parent adds the two bounded
cases directly. Real shared-queue saturation returns typed retryable pressure, retains four active
ports until settlement and recovers. Revocation during the final awaited validation rejects the late
result and forces a fresh acquisition rather than restoring cache.

The final expanded parent selection passes **34 suites / 569 tests with 100% statements, branches,
functions and lines across all eleven collected backend modules**. No coverage ignore or baseline
exception was introduced. Scoped test lint and diff checks pass. The original service-core tests
remain unchanged. This supersedes the earlier partial coverage results, not the held full gate.

Independent read-only review approves the bounded backend source and retains the prior UI/lifecycle
approval. Test-only pressure/revocation re-review is separate; exact-candidate integration, required
visuals and deployment remain pending. Cheap structural checks pass: zero dead-code findings,
frozen baselines, coverage-ignore policy, architecture, complexity, file-size ratchet, design drift
and byte-identical generated HTML. No full or visual gate, commit, publication or deployment is claimed.

The final read-only pressure/revocation test review also approves both causal tests without a
material finding. A subsequent cheap hygiene audit finds 19 new fixed-sleep/conditional-assertion
violations in the added tests; this is a must-fix local gate, not a coverage or source-approval waiver.
Two disjoint test-only lanes replace sleeps with controlled deadlines and observable settlement.
The parent makes the header's conditional layout invariants unconditional assertions without
changing their applicability or geometry: scoped hygiene and all 13 header browser cases pass.
Observation-write and resident-consumer inventories pass, as do eight server-wiring/runtime cases.

The correction-family hygiene lane is independently reconciled: scoped hygiene reports no
violations, all 48 selected transport/API/Pi cases pass, and explicit test lint/diff checks pass.
The real composed transport path and held-body ownership remain; only deadlines are clock-controlled
and readiness is observed through dependency events. The remaining service-test hygiene lane must
settle before the final aggregate hygiene/coverage rerun.

Both hygiene lanes are now independently reconciled. The global audit checks 1,307 files with zero
new violations; its 238 unchanged comparison-base findings are disclosed, not hidden by a baseline
write. The parent reruns the integrated focused backend selection after all test changes: all
34 suites / 569 cases pass again with 100% across all eleven collected modules. The service test
file is 699 lines and the original 299-line service-core file remains unchanged. Final read-only
test-hygiene re-review is separate; production source and prior approvals are unchanged.

### External prerequisite hold

Final read-only test-hygiene review approves the deterministic waits and unconditional assertions;
no material defect remains in that bounded review. The parent reconciles the unchanged artifacts,
reruns the four-file hygiene check, and verifies the refreshed eleven-module coverage map contains
no uncovered statements, functions or branches. The 569-case aggregate above remains valid.

The final read-only upstream check still returns `9152f2692a90eaa13186067bdc47504f748ba0cc` for
origin/master and no open PR. All remaining delivery work depends on the Owner's explicit pipeline
prerequisite, so execution pauses under genuine-blocker test (a), not because a partial milestone
was mistaken for completion. The candidate remains uncommitted on `omos/ui-feedback-fixes`.

After that fix merges: safely integrate without losing uncommitted/untracked work, refresh the
intentional synthetic visuals and product assets, run exact-candidate full acceptance and final
identity review, then complete source delivery, the authorized internal release/app-only rollout,
verification, tracker closeout and safe cleanup. Physical Owner acceptance and unrelated holds
remain separate. No polling/monitoring session is installed; the resume item is recorded in the
project backlog, with the private execution checkpoint retaining lane, command and artifact details.

### Pipeline integrated and visual acceptance resumed

The Owner confirmed the prerequisite landed. PRs #1034 and #1035 merged as `fd773115` and
`8614c0b0`; the integration branch fast-forwards to the latter. Before integration the parent saves
an owned private archive, path-hash manifest and uniquely identified stash of all 100 candidate
paths. After restoring, 97 are byte-identical; only the expected project index and two visual specs
merge upstream changes. No application source conflict or unrelated primary-checkout edit is absorbed.

The landed tooling retains exact full acceptance and all four blocking native-inventory visual
commands. The old prepared toolset still verifies; no dependency manifests changed upstream.
The stronger hook check identifies a group-writable shared Git config. With the Owner's explicit
permission, the parent removes only that write bit, verifies content unchanged, and runs official
checkout preparation. The owned reporter scratch parent becomes private. Delivery doctor now marks
all prerequisites, hooks, scratch and toolset ready; no configuration content or global settings change.

The visual lane changes only three approved goldens (Reports desktop/tablet and Arcadia desktop
Trends) and the three synthetic product WebPs. All reached comparisons match; acceptance is not
claimed because four mobile guide tests stop at the old 47,000px finite height bound and the first
reports cannot be written through the then-group-writable scratch parent. The measured mobile guide
is 47,541px. Existing budget policy permits finite measured headroom for required UI content, so a
bounded follow-up raises only that document-height guard to 52,300px (10% rounded headroom), without
changing screenshot crops, origins, masks, tolerances, other viewport bounds or production styling.
The follow-up must execute the missing comparisons and complete the native inventory normally.

Independent image review approves the inspected desktop/mobile layout pairs, Reports goldens and
complete synthetic product captures without a material defect. The parent verifies all image hashes
and decoded WebP RGB equality against the documented PNG crops. Capture provenance and the Trends
alt text now describe four full-width charts. This is diagnostic visual/source evidence, not the
staged exact-candidate gate, physical-device acceptance or deployment proof.

The focused mobile completion passes four tests / twelve comparisons, including both previously
unexecuted case IDs. The only additional golden is the intended Reports mobile control layout;
independent before/after image review approves it without clipping or unrelated mobile regression.
The finite-bound comment preserves the old measurements and new 47,541px measurement/rationale.

The canonical standard visual process subsequently exits with **80 tests passed** and a successful
native full inventory: **29/29 registered cases, 214 comparisons, zero failed comparisons**. The parent
observes completion without polling, preserves and verifies the native report, and checks that the
reviewed mobile golden's bytes are unchanged. This completes that diagnostic command, not the four-
command exact-candidate visual stage or a full-gate receipt. The final gate will execute all four
visual commands on the frozen staged candidate.

The designer's final handoff is reconciled. The parent independently reruns all four selected mobile
tests successfully (twelve comparisons), verifies the reviewed mobile golden hash and preserved
29-case canonical report, and retains the unchanged source/crop/tolerance contracts. No specialist
writer remains. The application candidate is now being frozen for staged preflight and exact full
acceptance. This tracker deliberately does not pre-claim that future gate; its receipt and verified
delivery evidence will be retained outside the application tree and appended at lifecycle closeout.

### First exact gate and bounded static-evidence transition

The first authoritative run, `adb8c1a0-dd89-4c19-b86f-7867afecb681`, exits 1 on candidate tree
`c4e1b293654d6b35efe512bad8f2335fb8f0ca46`. Thirty-four commands pass; the Node corpus fails and
the eight browser/visual commands are not started under fail-fast policy. Node reports 21 failed,
19,230 passed and 36 skipped cases. The native terminal record confirms clean consumer cleanup,
no retained active lock and no acceptance receipt. This is a failed full run, not partial acceptance.

Two failures are strict inventory expectations: the seven approved UI smoke specs increase the
browser-only count from 35 to 42. The bounded two-test correction retains exact equality, screenshot
exclusion and all 49 native visual cases. The parent inspects that delta and passes all 46 selected
inventory/isolation cases, scoped hygiene and diff checks independently.

The other nineteen failures are one source-binding issue. The approved Overview endpoint changes
`lib/authorization.js` and `lib/arcadia-contract.json`, both intentionally included in the BW-C20
reviewed source closure. Static audits correctly refuse the stale tuple; no native citation or writer
source pin is implicated. The Owner explicitly authorizes a narrow evidence refresh after independent
assessment, without activating adapters, changing backup policy, migrating data or lifting any hold.

The permitted implementation is limited to the expected auth/care digest literals in the static
writer-disposition metadata and their source-binding canary. All fifteen reviewed selections are
computed from actual candidate bytes: only seven fields change (v6/v6_birth auth and v7–v11 care).
Historical 9152 bytes/digests, the immediately preceding reviewed basis and the new reviewed candidate
must remain distinct; no hybrid input set may be relabeled historical. Source-closure membership,
hash rules, native citations, writer pins, selection flags, workflows and negative refusal behavior
remain unchanged. Independent review of the implemented transition and focused canary passes are
required before another exact gate. Static source review does not renew historical execution receipts,
prove signed enrollment, or confer production admission.

A separate late restore-job cleanup warning in the Node log is being traced before rerunning the
corpus, rather than suppressing it or treating a passing individual test as cleanup proof. No backup
runtime behavior or held operation is changed by this diagnostic work.

The teardown trace confirms an inherited but acceptance-fatal fixture ownership defect: the shared
server helper removes its temporary tree without stopping the runtime's registered restore TTL
producer. `unref()` does not cancel that callback, and Jest makes post-test logging an unsuccessful
process exit. The fixture-only repair must await existing lifecycle shutdown before either cleanup
hook removes data, preserving visible failures or uncertain drain state. The parent passes the two
existing lifecycle/runtime suites (46 cases); the new shared-fixture ordering proof and affected
server family remain required. Production restore timers and backup policy stay unchanged.

The helper-only repair is independently reconciled: one memoized async teardown awaits the actual
runtime's idempotent shutdown promise, then removes the fixture only for a drained result. Both old
unawaited deletion hooks are gone. Real-lifecycle regressions hold in-flight work to prove deletion
waits, and preserve the fixture on failed or timed-out shutdown. The parent passes 68 selected
fixture/backup/lifecycle cases and all 308 cases in the eighteen-suite server family. No production
timer, logger, TTL, backup semantics or forced-exit policy changes. Aggregate hygiene will be checked
after the separate source-evidence writer settles.

The authorized source-evidence implementation is independently reconciled against the parent's
pre-change computation: all fifteen static audits are valid and exactly seven expected fields
transition. The two-file delta preserves the old care literals, separately pins historical 9152 and
prior-reviewed 8614 source bytes, and never executes historical JavaScript. Current positives,
independent authorization/Arcadia tampering, static limitations and workflow-selection guards are
tested. The parent passes all four selected C20 suites (103 cases), explicit lint and diff checks.
Global hygiene checks 1,332 files with no new violations and no baseline write.

All repair writers have stopped. The new frozen candidate requires independent review of these
implemented evidence/fixture/inventory deltas, followed by another exact full gate. Prior application
source and visual approvals remain evidence for unchanged bytes, not a substitute for that gate.

### Second exact gate: Node accepted, historical smoke fixtures refused

The repaired tree `3756102b722786d2523137ddb9f2f98ed7662bd0` receives independent review approval.
Full run `b4498d5e-ecf8-4cb1-a0d8-d53cb1206fd9` passes all 19,240 Node cases and both the strict
backend and expanded coverage policies. The prior source-binding, inventory and teardown failures
are resolved. Thirty-eight commands pass, including the other three browser commands; the smoke
command fails three cases and the four visual commands are not started. Terminal cleanup is certain,
and there is no acceptance receipt. Passed commands do not make this a successful full run.

Two failures are legacy mean-cohort mocks without the saved historical-summary key/DTO, still
expecting the old latest-mean exclusion copy. They must model the actual selected historical cohort,
coverage and exclusions while retaining latest All probes and source warnings.

The composed failure reproduces independently of the controlled gate. Its synthetic Pi server
provides latest readings but returns a generic object for the history endpoint; bounded history
correctly requires a top-level array and refuses that payload. This latest-only fixture must return
a valid empty history array, not fabricated measurements or a broader source allowlist. The repaired
test must require exact Pi history provenance with null/unavailable metrics and retained saved cohort.
These are separate, bounded fixture-only lanes; no production parser, source policy or UI changes
are authorized by their failures. Full four-worker smoke diagnostics will precede the next exact gate.

Both fixture lanes are now independently reconciled. The mocked mean state has a matching saved
summary key and valid partial historical DTO, a held response proving latest-first loading, separate
metric coverage/contributors, keyboard-accessible exclusions, and unchanged latest All probes. The
parent passes all sixteen mocked-state cases without adding visual-comparison registrations.

The composed synthetic Pi child now explicitly selects Pi history and returns `[]` for that
endpoint. No historical measurements are invented. The test requires exact `pi_sensor_history`
provenance, `no_supported_data`, null/unavailable metrics with zero support and two expected probes,
and the original window identity. Both actual latest probes and the unavailable-source saved-cohort
retry journey remain asserted. Its preparation helper polls observable response status within the
same bound instead of sleeping. The parent passes all five composed journeys and scoped hygiene.
Only test fixtures/assertions change; production sources, source-evidence bindings and visuals stay
unchanged. Complete smoke qualification and independent review remain separate from full acceptance.

## Related visual assets still owed

After the upstream prerequisite, refresh intentional style-guide/application baselines and the three
synthetic product-tour WebPs with their capture provenance. The existing Trends crop predates the
one-chart-per-row layout and must not cut a chart or remove required qualifiers merely to preserve
old image dimensions. Use the existing isolated authenticated Demo lifecycle and local fonts/media;
never capture real installation records or photos into Git. Review screenshot differences and keep
all established visual tolerances unchanged. This work belongs to the same integrated candidate,
not an additional foundation-only release train.

- The established-install Setup Validation geometry check originally counted the deliberately retired
  hidden first-run shortcut. It now independently asserts that shortcut is hidden and checks every
  visible action against the unchanged 44px requirement, with a nonempty-action guard. The parent
  passes the focused category journey; the full legacy rerun awaits the new historical-mean fixture.
- After historical fixture reconciliation, the parent independently passes the six-file Overview
  frontend selection (117 tests) and all 38 selected browser cases (34 EX03 plus four summary
  journeys). The summary journey includes authenticated application APIs with synthetic Demo JSONL,
  not only a stubbed DTO. Near-zero/full coverage formatting preserves small gaps rather than
  rounding partial evidence into an unqualified 100% label. No legacy latest value is a placeholder.
- The parent independently passes all 30 feedback, draft-ownership and composed browser cases.
  Demo reset/ABA uses the actual exported production entry flow; the Explore Demo button click
  itself is not established by that case and remains distinct from the final Arcadia journeys.
- The first UI reviewer attempt ended without a usable report because its configured provider quota
  was exhausted. No review is claimed and no model/configuration was changed; the required read-only
  UI review was routed to the available independent oracle. Backend findings remain must-fix.

### Frontend footprint audit

The production frontend build passes. A diagnostic rebuild of pinned base `9152f269` with the same
installed dependencies/native loader measures 632,152 bytes for main JS and 169,853 bytes for CSS;
the candidate measures 645,529 and 172,313 bytes. Growth is 13,377 bytes (2.12%) and 2,460 bytes
(1.45%), respectively. The import graph grows from 199 to 202 modules for the focused summary
contract, markup and request coordination. No dependency, inline image, chart runtime, provider SDK
or duplicate historical calculator is added; obsolete estimate/latest-mean rendering is removed.

The old ceilings fail on this intentional growth. After the like-for-like audit, the budgets become
710,656 JS bytes and 190,464 CSS bytes: the next KiB boundaries above measured output plus 10%.
Historical rationale remains in `.bundle-budget.json`. This budget update does not establish exact
controlled-candidate acceptance, relax visual tolerances or remove required copy/accessibility.
Remeasure if review changes the frontend, then run the qualified integrated gate after the upstream
pipeline prerequisite. The vendored Chart.js ceiling is unchanged.

After the role-less reference and response-body ownership corrections, the parent rebuild measures
645,762 JS bytes: 13,610 above the pinned base (2.15%), and 233 above the earlier candidate snapshot.
CSS remains 172,313 bytes. The same 710,656/190,464 ceilings still provide at least 10% headroom;
`check:bundle` passes, and the final measured rationale is synchronized without changing quality gates.

Independent UI/lifecycle re-review approves both corrections after inspecting the real-factory and
native-stream causal regressions. Parent-owned 22-test/two-browser first-run checks and 93-test/five-
browser summary checks pass. This is UI-only approval, not backend or integrated release acceptance.
The official private toolset setup completed successfully; an independent read-only delivery doctor
reports every prerequisite, hook, scratch and toolset ready. No expensive full gate has run.

The actual Explore Demo button journey now independently passes both selected composed browser
cases: a trusted click produces one successful provision response, no real enclosure-create POST,
the pending trusted Demo registry and draft-protection checks, the real discard confirmation, and
reset within Demo scope. The name field is populated with synthetic text so validation geometry is
settled before clicking; this is not a claim about a fresh blank wizard's first pointer interaction.

### Follow-up observation, outside this delivery scope

The composed fixture exposed a blank required-name blur-validation shift that can move the Demo
button between pointer-down/up. The validation implementation and wizard styling are unchanged by
this slice; no production workaround was added. Investigate the fresh blank-wizard click separately
before changing that form's validation policy. The completed actual-click proof above covers the
settled-field/discard-confirmation path rather than hiding or weakening the validation behavior.

- Project-index, documentation budgets and Markdown lint pass. No expensive final gate, upstream
  publication, merge, release or deployment is claimed.

## Evidence requirements and limits

Use scoped Jest/Vitest/browser checks while building. Validate formulas with uneven sampling and
coverage, independent metric failures, gaps and identity changes. Prove real/demo isolation, unknown
scope rejection, stale selection/ABA/restore fencing, bounded acquisition and latest-first behavior.
Exercise 320/390px mobile, tablet and breakpoint edges, wide/ultrawide desktop, short landscape and
200% text. Intentional mobile changes are limited to requested controls/copy/disclosures and header
text alignment; do not rebaseline unintended mobile drift.

The integrated exact candidate must pass `npm run ci:all`, including every blocking visual suite.
Focused checks and borrowed dependencies are diagnostic, not full acceptance. Record actual commands,
exit statuses, candidate identities and independent review before publication. No device reload cause
is claimed proven from the source audit alone; physical return/resume and visual acceptance remain
separate from synthetic and deployment health evidence.

## Holds and exclusions

No sensor schema migration, data rewriting, Pi/hardware activation, AI/provider activation, global
form-grid redesign, general setup-validation cache unification, host/client fork or configuration
change. Preserve all unrelated project and operational holds. Capture only synthetic/public-safe
fixtures and sanitized delivery evidence, never private screenshots or raw care records in Git.

## Accepted source and operational delivery — 2026-11-04

This append supersedes the pending-state narration above without rewriting its historical bytes.
UF-02, UF-03 and UF-04 meet integrated acceptance; UF-05 is complete. UF-06 has verified source,
reservation, publication and app-only runtime delivery, with fresh backward evidence and the final
administrative handoff recorded separately below. Physical Owner acceptance is not inferred.

### Exact acceptance and independent identity review

- The final authoritative `npm run ci:all` exits 0: all **43 commands pass**, run
  `46956f77-a62b-4702-96e9-d2f5f14c7509`, fingerprint
  `326d1f6ab5f521a88c4c8abfae8f74516e9622fcdf09b3e28b3ed26d702e8eb8`.
- Accepted tree `7d47707b5c089b8f78eaa6541c5f8226023e797e` has comparison base
  `8614c0b0c3c653dba3f6e95b94b30a084615dae6`. Receipt bytes remain unchanged at SHA-256
  `f9cde2e0803e4cfb46beeb878ac65fef8d5b9f1e8cd87430ea9cad4ff62f4c39`; cleanup is confirmed clean.
- All **19,240 Node cases** and strict/expanded coverage policies pass. Smoke has **338 passes**
  and one unchanged skip. The other three browser commands pass. All four blocking visual commands
  complete **49/49 native cases and 280 comparisons**. No thresholds, inventories or safety guards
  are waived; the earlier failed runs remain documented above.
- The 117-path source commit `4d65eff6db97b8d9587ab023390c8264f92aac3e` contains that exact tree.
  Fresh independent commit-bound review confirms the tree, parent, receipt, full outcomes and identity.
  Actual terminal review text and provenance are retained privately, without invented code-host approval.

### Source, reservation and published identity

- Source PR **#1036** merges as
  `fbf2af6ad89fcf039bec4514784f33790823532a`, retaining the exact accepted tree and single base parent.
  Source operation `4b9b02d9680c1bb6208d3640a353d9c8` is verified, with release handoff unblocked.
- Reservation PR **#1037** merges as
  `6a181a178cc0fcb4dda4c0ddcee51a4ed59c4fcd`, with tree
  `aff2d2c34c1081dc043c7157e6a8e08b43f1e45b` and the application squash as its single parent.
  Only one canonical 3.16.18 reservation is appended; prior ledger bytes are unchanged. Its eight-command
  `release-reservation-v1` acceptance and fresh independent head review pass. Verified reservation
  merge operation `9e1a8e972062b799b1c116f3cee56788` is the closeout predecessor.
- The Owner authorizes the scoped `local-independent-v1` train assurance because the branch-policy
  lookup returns 403: no required GitHub approvals, CODEOWNERS or check contexts are declared.
  Fresh exact-head reviews, applicable local gates and any returned server requirements remain binding.
- The official non-publishing amd64/arm64 OCI rehearsal passes and cleans its disposable output.
  The unchanged dual-publication script then publishes and verifies **3.16.18** in both internal GHCR
  namespaces, application revision `fbf2af6ad89fcf039bec4514784f33790823532a`, data format **2**.
  Both indexes have digest
  `sha256:ced9e8baa970d4be97e37bc49a40d2777a1b38a623ea280f0c7102e4f9444cd4`; the amd64 child is
  `sha256:1b909e69c25385f0e57bb94bdcb25c828d780a55866cf20f5cdf0a344d09172b`.

### App-only rollout and preserved boundaries

The initial Gaia-namespace plan is retained unapproved: publication in both namespaces does not lift
the namespace-cutover hold. A fresh request/state directory and plan retain the existing historical
namespace. Exact immutable target availability is established locally before planning; no reference,
policy or planner bypass is used.

The replacement plan `a1a48b834bee545275c7f735eb4c1e6be81419f0f2a441b6c9cfe0aefddaa4e2` binds
implementation `aab8f20afe02e8d94728a4a648e93deaf59f574bd2469698b6c5e23e0d75fae4`, nine existing
mount roles, the unchanged non-image envelope and read-only compatible source/target format-2 probes.
No migration or pending marker is present. Independent exact-plan review approves; official approval,
app-only apply and verification all succeed. The parent independently reruns `deploy verify` and checks
the version endpoint and container: **3.16.18**, exact application revision above, format **2**, healthy,
zero restarts, user `10001:10001`, and the historical namespace at the published immutable index.
Only the app is recreated; existing configuration, mount boundaries and network/MTU remain bound.

The explicitly disposable restore sandbox is retired only after Owner authorization, graceful-stop
failure and separately authorized SIGKILL. Its three distinct bind-directory identities pass preservation
checks; no volume, bind-data or image deletion command is issued. Its old image is absent in the
post-check, and prior image presence was not established: no claim of image preservation is made.
Production remains uniquely selected. Private qualified retirement evidence retains this caveat.

No data rewrite, hardware/AI activation, signing, enrollment, backup-policy change, namespace migration
or unrelated operational hold lift is included. Physical mobile/desktop presentation and return/resume
checks remain Owner acceptance, separate from synthetic tests and runtime health.

### Fresh backward evidence and closeout limits

After successful apply and verification, the Owner explicitly authorizes creating an unused,
30-minute rollback token because the supported post-deployment backward-probe command also grants
that scoped capability. A fresh independent `image-rollback-app` review binds the same exact plan
and implementation, distinct from the earlier app-only review. Official `deploy approve` succeeds:
the prior 3.16.17 source image reads the current target's mounted state compatibly, read-only,
without migration or pending markers, format **2**, state hash
`d9625da852aa2df5a7a3d12d31e359f8abad3483d67adff96cc2360309b83e87`.
The authorization is unused and expires at `2026-11-04T08:41:03.303Z`; the deployment journal remains
verified. No recover, rollback, restore or second restart is run. This proves fresh backward
compatibility, not an exercised rollback drill or data-restoration outcome.

| Final milestone | Evidence state |
| --- | --- |
| UF-01 Contracts and isolation | Complete; approved scope and operational holds preserved. |
| UF-02 Responsive presentation | Complete; focused geometry, independent review and blocking visuals pass. |
| UF-03 Historical Overview means | Complete; causal numerical/lifecycle proofs and full acceptance pass. |
| UF-04 Calmer lifecycle | Complete; idle/first-run causal proofs and integrated acceptance pass. |
| UF-05 Integrated acceptance | Complete; exact 43-command receipt and commit-bound review retained. |
| UF-06 Delivery | Complete; merged source/reservation, immutable publication, verified app-only rollout and fresh backward proof. |

The append-only tracker closeout and generated index use the existing bounded acceptance policy
while eligible; if its real window expires, normal full-gate acceptance is required instead. No
timestamp reset, class expansion or mixed-change waiver is permitted. Final lane retirement follows
the verified closeout merge, removing only provably merged, clean, owned artifacts. Preserve unrelated
primary-checkout edits, private validation/review records and the deliberately retained orphan
diagnostic snapshot. A local squash branch that cannot be removed without forcing is retained for
the Owner rather than rewritten merely for tidiness. These cleanup limits and physical Owner checks
do not reopen the delivered implementation or authorize unrelated work.

### Closeout acceptance fallback and bounded fixture authorization

The attempted administrative closeout refuses without retaining a specific public reason. Read-only
classification accepts its two-document scope and preserved history; that does not establish which
eligibility/profile condition refused. The administrative window subsequently expires. No timestamp
reset, special receipt, check waiver or class expansion is used: normal exact full-gate acceptance
is required for the outgoing closeout.

The first fallback stops on two new legacy-repository PR URLs in this appended evidence. Their PR
numbers and complete source identities are retained above without those new URLs; the unchanged
rename inventory passes. A subsequent full run fails one unchanged yield-span timing case at
253.93ms against its strict 250ms limit. Focused diagnostics pass; the threshold and source remain
unchanged. The next full run passes all 19,240 Node cases but fails one unchanged frontend account
test before its unload-protection assertions, while preparing the real passkey review step.

Independent diagnosis identifies the real lazy WebAuthn import within the default one-second review
assertion window as a leading explanation, not a proven failed-run root cause. It also confirms that
success-only restoration leaves WebAuthn globals modified if an assertion fails early. The Owner
explicitly authorizes a narrow **test-fixture** repair: await the real import, restore original property
descriptors unconditionally, and retain every real grant/deferred-mutation/reconciliation/security
assertion and existing timeout. No production authentication, vendor, account policy, coverage limit,
timer budget, worker policy or gate change is authorized.

This adds only the named account test's synchronization/cleanup to the documentation closeout.
It requires independent implemented-delta review, the unchanged frontend coverage gate and fresh
normal exact-candidate full acceptance before publication. Earlier application acceptance and valid
deployment evidence remain retained, but passing portions of failed closeout runs are not combined
into a new receipt. No new application rollout follows from this test-only maintenance.

The authorized account-fixture repair receives independent implemented-delta approval and passes the
parent's unchanged frontend coverage gate: 199 files, 3,566 tests, 95.18% statements, 88.51% branches,
97.13% functions and 98.19% lines. A subsequent full run also passes that frontend gate, but two
different unchanged Node cases fail: a whole-test restore deadline and a generic unsuccessful
synthetic coordinator result. The complete files pass independently; neither the slow restore
phase nor the coordinator's original internal error was retained. No infrastructure fault or further
product defect is inferred from those diagnostics.

The Owner separately authorizes targeted **failure evidence only** in those two test fixtures:
sanitized coordinator outcome/category fields and the last synthetic restore phase with elapsed
timing. Every existing safety assertion, deadline, launcher, production path and gate rule must remain
unchanged. No secret-bearing error, environment, request, archive, care record or arbitrary runtime
object may enter those diagnostics, and timed-out work must not emit late fixture logs after teardown.
Independent review and focused checks precede one instrumented normal full run. These diagnostic
additions do not prove a root cause or constitute acceptance; only a complete exact run can do that.

The parent reconciles both diagnostic implementations and passes all **122 cases** across the two
files. Restore output is capped, phase names are allowlisted, late callbacks are fenced, and the
original conflict-creating write and every safety assertion remain intact. The coordinator's original
success assertion is unchanged; a privacy canary rejects raw error text, paths, tokens and arbitrary
command identities. Hygiene, lint, size, complexity, dead-code, rename and documentation checks pass
without changing baselines or budgets. Independent implemented-delta review and the instrumented
exact full gate remain publication prerequisites for this frozen maintenance candidate.

### Preserved closeout integrated after source recovery — 2026-11-05

The maintenance checkpoint `886e867dbf55465d6e2152d2c2845d3aa07175ed`, tree
`715d5a232d7243c2ad14e191b1d5cea2db3192fb`, subsequently passes its full 43-command gate and independent
receipt-bound review. Its normal push is refused before publication because an unrelated ambiguous
PUSH retains repository/base coordination. Those accepted UI artifacts remain preserved; no retry,
alternate journal, old-command replay or lock clearing is used to bypass that dependency.

The separately authorized [Source Push Recovery](project-source-push-recovery.md) project implements,
tests and independently reviews a bounded capability before requesting distinct exact-operation
approval. The approved live successor completes with verified outcome and released coordination,
while both predecessor raw files and their metadata remain unchanged. The prior remote outcome stays
unknown. Normal tooling PR **#1039** then merges as
`c782db4b5b738d40bae6653fcf04d119ca92c95f`; its actual tree and single parent match its accepted pin.

The Owner confirms reusing this clean UI checkout on a **new** closeout branch. The original branch,
commit and historical evidence are retained, including a verified Git bundle. The accepted five-file
patch is applied without committing onto the published tooling base. All three test files and the UI
tracker initially match the preserved checkpoint byte-for-byte; the generated project index retains
both the recovery project and the deployed UI closeout. No production UI or backend source changes.

The original closeout acceptance remains historical because the comparison base and delivery policy
have changed. The new integrated candidate requires the unchanged full gate, independent review and
fresh receipt-bound source delivery before publication. These records are finalized with this
already-required integrated acceptance rather than starting another cycle solely for post-run
metrics. The three fixture repairs retain their original assertions, synthetic conflict write,
timeouts, diagnostic privacy bounds and teardown ownership.

Application revision, immutable image, mounted data, backward evidence and historical image namespace
remain those of delivered **3.16.18** above. No new image publication, deployment, rollback, restore,
restart, migration or physical acceptance is claimed by this test/documentation maintenance. The
resident-save-order checkpoint, unrelated project holds, primary loading-splash edit, stash, retained
backups and deliberately preserved diagnostic snapshot remain outside this integration.
