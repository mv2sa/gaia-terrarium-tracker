---
project: "Keeper AI"
description: "Deterministic reports and optional provider-aware evidence and grounded-care assistance."
status: active
availability: "partial"
availability_note: "Provider choice deployed in 3.16.27; KA-03 (#34), KA-04 (#46/#47), KA-06 (#48), #49, and KA-05 implemented on master track; live qualification pending."
current: "KA-05 Grounded Diagnostic Troubleshooter implemented and hardened (async sensor tail, Fleet cancellation/check parity, 32 KiB cap, Settings/evidence UI fixes)."
next: "Complete later live provider qualification and operational rollout; keep #1049 open."
updated: "2026-12-14"
---

# Project Keeper AI — Execution Tracker

## KA-05 post-merge hardening (2026-12-14)

Closed the eight post-merge review findings from PR #58 without changing `package.json`, frozen
`lib/authorization.js`, or BW-C20 pinned files: enforced the 32 KiB projection cap across the
combined facts and mandatory symptom/runbook block (`413 PROJECTION_TOO_LARGE`), replaced full-file
synchronous sensor cache reads with bounded 64 KiB asynchronous tail reads, included Fleet Review
`reviewed_items` and per-enclosure `checks.sensor_source` results (with bounded fallback for
timed-out enclosures and reference zones), read snake_case `backupScheduler.inspectStatus()` error
codes, added caller-isolated cancellation to `fleetReview.getSnapshot({ signal })`, cleared stale
Settings sections with explicit `sectionId: null` for `settings_setup`/`settings_camera`, and
invalidated aborted `{ loading: true }` evidence cache entries on fact switching.

## KA-05: Grounded Diagnostic Troubleshooter (2026-12-14)

Implemented the final core Keeper AI capability (KA-05) on top of Gaia 3.23.0 (`d6429ec`) without
modifying `package.json`, frozen `lib/authorization.js`, BW-C20 pinned files, or sibling-lane
services. Five read-only, timeout-bounded deterministic diagnostic collectors cover `sensors_pi`,
`camera`, `reports`, `timelapse`, and Owner-only `backup_diagnostics`, emitting normalized `D-*`
facts and closed-enum `SYM_*` symptom codes (never raw logs, stack traces, internal paths, URLs,
hostnames, or credentials) matched against the deeply frozen `gaia-runbooks-v1` catalog (21 curated
runbooks). Optional strictly grounded AI synthesis and step prioritization under
`POST /api/keeper-ai/troubleshooter/{inspect,prepare,explain,evidence,close}` (classified in
`lib/keeper-ai/authorization-policy.js`) pins exact snapshot hashes, refuses provider calls with
`409 NO_MATCHING_RUNBOOK` when no curated runbook matches, rejects shell commands, arbitrary config
edits, invented root causes, welfare/actuation directives, and ungrounded quantities whole-response,
and expands every validated `step_id` strictly from the server-owned runbook catalog. The Reports
workspace renders the System troubleshooter collapsed at rest and auto-expands with heading focus
when launched from Fleet Review Tier-1 source-fault alerts, Data Report / Weekly failure banners,
Timelapse errors/storage recovery, Overview live-camera fatal fallback, or Settings Support &
Diagnostics, with a local scripted synthetic demonstration in Arcadia Demo Mode. Detailed contracts
live in [`docs/features/keeper-ai-troubleshooter.md`](../features/keeper-ai-troubleshooter.md).

## Reports and Weekly mobile UX polish (2026-12-13)

Polished Reports and Weekly Reports mobile layout and interaction hygiene on top of KA-06 (#48,
`fea843a`): tightened card/form spacing across narrow and desktop viewports, unified Keeper AI
naming, hid Keeper AI synthesis controls and empty Saved Keeper AI reviews when `keeper_ai` is Off
while keeping already-saved items readable read-only, removed redundant Selected enclosure readouts
and full scope dropdowns (following the header enclosure with a compact Room Reference toggle only
when configured), added live running indicators for auto-triggered on-demand and weekly reports,
and refreshed the matching `/style-guide` examples and visual baselines. Next are Wave 3 follow-up
hardening and later live provider qualification; keep #1049 open.

## KA-06: Legacy historical analysis archive retirement (2026-12-13)

Retired the legacy Settings Historical analysis archive UI (`#historical-archive-section`,
`public/app/features/settings/archive.js`, archive styles, and `/style-guide` example), unmounted
`GET /api/archive` and `GET /api/archive/download`, and removed `routes/archive.js`,
`lib/services/archive.js`, and `lib/historical-archive-files.js` on top of KA-04 (#46, #47).
Hardened the SPA fallback in `routes/static.js` so unmounted `/api/*` GET requests return 404 JSON
with `Cache-Control: no-store` instead of falling through to `index.html`. Frozen
`lib/authorization.js`, `package.json`, Arcadia demo reject boundaries, raw `*-observations.jsonl`,
legacy report/diagnostic files on disk, and Blue Whale backups remain untouched. Next are Reports
and Weekly mobile UX polish, pre-C15-b hardening, and later live provider qualification; keep #1049 open.

## KA-04 PR 4B: Optional read-only AI fleet briefing (2026-12-13)

Opt-in read-only cross-enclosure AI fleet briefing is implemented on top of KA-04 PR 4A (#46,
`0fa1893`) without modifying queue mutation authority, `lib/authorization.js`, or `package.json`.
Endpoints under `POST /api/keeper-ai/fleet-briefing/{prepare,generate,evidence,close}` are
classified in `lib/keeper-ai/authorization-policy.js`, pin exact SHA-256 `fleet_snapshot_hash`
snapshots with registry-version invalidation, enforce provider schema validation plus bidirectional
post-derivation grounding and unconditional electrical/plumbing safety wording guards, and render
in-memory briefings in Reports only when `keeper_ai` is enabled and explicitly requested. Detailed
contracts live in [`docs/features/keeper-ai-fleet-review.md`](../features/keeper-ai-fleet-review.md).
Next are KA-06 (legacy historical archive retirement) and later live provider qualification; keep #1049 open.

## KA-04 PR 4A: Deterministic fleet review queue and basking probes (2026-12-12)

Deterministic rolling-24h fleet triage, explicit `(terrarium, label)` `baskingProbes` separation
(excluded from ambient temperature and relative humidity cohorts, 24/7 basking overheating checks
split by day/night phase with 30-minute lights-on warm-up grace on low temp only), Buzz source-fault
projection without duplicating Overview banners, local-only backup-excluded team review state, and
Reports/Settings/Overview UI are implemented and documented in
[`docs/features/keeper-ai-fleet-review.md`](../features/keeper-ai-fleet-review.md). Frozen
`lib/authorization.js` and `package.json` remain untouched. Next are KA-04 PR 4B (optional read-only
AI fleet briefing), KA-06 (legacy historical archive retirement), and later live provider
qualification; keep #1049 open.

## Post-3.22.0 reconciliation (2026-12-11)

KA-03 (#34, `5439632`) merged on master (included in 3.22.0 at `ddc5e79`). Next are the KA-04 deterministic fleet
review queue and basking probes, followed by live qualification. Keep #1049 open.

## Weekly AI enrichment, saved on-demand reviews, and quiet badges (2026-12-10)

Remaining KA-03 source scope is implemented on top of the merged deterministic weekly baseline
(`2cc9d9d`, PR #1172) without altering deterministic report calculation, `lib/authorization.js`,
`lib/create-app.js`, or primary observation/sensor records. No live provider calls or deployment
are performed during source delivery.

- **Per-scope Owner opt-in and provider-bound standing consent:** Stored privately under
  `NOTES_DIR/auth/keeper-ai-weekly-consent.json` (backup-excluded, restore-refused) with per-scope
  `.consent-binding.json` tokens so deleted/recreated scopes cannot inherit consent. Default off for
  all enclosures and reference zones; enabling authorizes the latest due week and future Saturdays.
  Recipient changes pause scheduled sends until reconfirmed (including switch-back round trips).
  Scheduled notes require separate per-scope Owner confirmation and are loaded in memory inside the
  supervised projection worker using the saved week's exact exclusive cutoff.
- **Shared turn engine, quota waiting, and manual retry:** Weekly enrichment shares the report
  projection (extended with canonical typed four-window comparison facts), provider admission and
  allowance coordinator, and five-part safety validation. Local pre-dispatch deferrals wait
  automatically for capacity or next allowance day (including durable `countTokens` checkpoints for
  `daily_limit = 1` on counted providers). Remote provider errors (including HTTP 429), rejections,
  storage errors, and interrupted in-flight dispatches require explicit Owner or Keeper manual retry
  under unchanged Owner standing consent.
- **Saved on-demand reviews and quiet badges:** Explicit per-answer Save persists one validated
  answer, its redacted question, provenance, and frozen cited evidence under
  `<scopeId>/.keeper-reports/ai-review-*.json` (max 12 unexpired saves per scope, 12-week expiry
  from generation, no early deletion, backup-excluded, atomic ENOSPC-isolated publication). Saved
  reviews and weekly AI sidecars remain readable when AI is disabled, the provider key is deleted,
  or `keeper_ai` is off. Successful runs complete silently; failures, allowance waits, and paused
  consent appear as quiet text badges in Overview and Reports. Live provider usefulness remains a
  separate Owner qualification step.

## Weekly report history and calendar comparisons (2026-12-02)

The Owner resumed the deterministic portion of KA-03 and added one-month and three-month
comparisons. The [weekly report contract](../features/weekly-reports.md) defines the complete
local dates, separate immutable history, scoped access and reference-zone workflow. The worker
computes historical baselines from retained readings, including those older than the 12-week
artifact retention window. Weekly reports are independent of provider configuration.

The archive is a read filter on the existing Reports collection. Its Saturday timer uses the
application lifecycle and the same sweep as startup. The existing backup writer and authorization
source audits continue to recognize their approved inputs.

Focused synthetic evidence includes month-end and leap-year clamping, DST weeks, restart and
overlap handling, storage failure isolation, and a real supervised V10 read of all four periods
for both an enclosure and a reference zone. The shared sensor reader now admits a reference zone
as the primary report scope. A cold-start smoke check reads saved weeks for both scope kinds through the
application HTTP routes. Browser checks cover reference selection, missing history and exact Markdown
downloads on desktop and at 320px with 200% text.

Review reproduced a lost Saturday sweep during manual generation and missing historical
comparisons after sensors were disabled. Regression tests overlap a manual job with the
scheduled worker, verify both scope kinds and all four windows from synthetic V10 history,
and exercise shutdown, unavailable history, and disabled live reads.

Independent review reproduced six further cases. Regression coverage now exercises worker memory
held by a saved-report reader, a delayed Saturday tick, an untyped legacy room, disabled room sensors
beside an enabled enclosure, a real registration beginning with `demo-`, and instrumentation gaps in
an otherwise empty historical window. The cold-start browser fixture reads all four real scopes.
Comparison history and Markdown preserve the recorded gap reason, count and timestamps.

A second review found incorrect Pi feed selection, simultaneous gap markers lost during
timestamp grouping, an on-demand scope mismatch for the legacy room, and a missed week after
a publisher exited with its lock held. The startup test checks distinct configured Pi feeds
through the saved and on-demand HTTP routes. The V10 worker test checks simultaneous markers
from two producers. A process-exit test verifies that startup retries the interrupted Saturday
after the publication lease expires, even when another Saturday is already due.

A third review identified a cycling room read presented as current, ambiguous probe labels in
the download, a history cutoff presented as the report instant, and a private staging file left
after a publisher exited. Regression cases cover dated room captures, literal labels across all
four periods, a DST week with a later generation-time reading, and real process exit after the
full artifact was staged. A concurrent sweep preserves active staging and the manual report.

Review on the integrated master commit also exercised the worker's intermediate files and
per-probe observation times. A killed publisher and a concurrent sweep now have regression
coverage using the default spool location, separate processes and a previously saved week.
A held manual worker verifies that a queued Saturday keeps its due date and records its actual
generation time. The saved readings retain each probe's capture time. Comparisons reject
physically invalid values and empty probes, and disabled scopes include the history cutoff.

Review of supervised Pi and V10 reports found an exact-midnight reading in the closed week's
rolling view. Regression coverage checks the reported sample count, last value and the final
supported interval independently. Cache tests distinguish failed reads, damaged files, partial
measurements and absent history after disabling sensors.
The supervised export also tests schedule edits immediately before, at and after midnight.
Configuration changes and schedule-response evidence use the same exclusive cutoff.
Cache acquisition tracks faults on the selected dates for both disabled scopes and offline
Pi fallback. Synthetic cases verify that damage on adjacent dates leaves an intact period
readable, that recovered measurements appear in a partial sensor section, and that half an hour
of readings remains half an hour of coverage across a 169-hour week.
A mixed-role Pi feed verifies that reference-tagged probes remain attributable and that the
enclosure-to-room difference uses only enclosure probes on the enclosure side. The schedule
warning displays the eligible Friday edit in the installation timezone.
Review also exercised weeks with only neighboring cache rows, malformed probe maps and
conflicting measurements at the final timestamp. Regression cases check the saved sensor
status, the surviving probe means and the last accepted sample in the rolling export.
The supervised worker also verifies that a probe first observed at the Saturday cutoff stays
out of the preceding week's inventory and download. Empty rows and instrumentation gaps
retain their evidence without borrowing probe labels from neighboring weeks.
The supervised Pi fixture uses the hub's half-open text query and mixes legacy local timestamps
with offset-bearing records. A UTC host and a Los Angeles installation now produce the same
Friday observations and final coverage interval across the fall clock change.
Review found that the Pi's text query could omit an eligible Friday sample stored with a
Saturday UTC date. The worker now reads all possible written dates for the requested instants
from the hub and its daily cache. Regression cases cover both ends of the period, offset-based
cache damage attribution, and the last eligible observation in the saved report.

This source candidate covers deterministic generation and browsing. Scheduled provider consent,
enrichment, saved on-demand reviews, notifications, deployment and #1049 acceptance are separate.
KA-00/KA-01 climate drift and rapid changes, and the #1165 manual reload and Prepare fixes,
remain recorded in their milestone entries.

## Shared delivery ownership transfer (2026-11-16)

The Owner pauses the Keeper/C12 source session before another full gate and transfers its frozen
source to the existing Deployment efficiency integration owner. There is one combined candidate and
one serialized pipeline schedule, not an additional immediate full-CI run. The source checkout and
original Keeper/C12 archives remain unchanged recovery evidence.

The receiver independently verifies the binary patch and per-path manifest, all 165 path hashes,
sizes and Git blobs, clean working/index identity and reconstruction of frozen tree
`80c6b7f646c9a24b72885c87948cfce63e409b1a` at base `b455b2ad`. The 162 non-overlapping paths
are imported byte-for-byte without changing any of the receiver's 61 delivery paths. The execution
and rename inventories are explicitly unioned and the project index regenerated from all trackers.
Unchanged source/UI reviews remain applicable; material integration seams receive independent review.

Final source style-guide evidence passes **91 tests, 31/31 registered cases and 237 comparisons**,
with `complete: true`. The three reviewed Settings PNGs are byte-preserved. No full gate ran on that
final source tree, and no full receipt, commit, push, PR or deployment is claimed by this transfer.
Earlier failed runs remain historical evidence. Combined exact-candidate acceptance and source
delivery remain pending; no restart, live migration, provider request, credential inspection,
production-data mutation, image release or new C20 authority is granted.
Parent focused integration replay passes 150 inventory/outgoing/staged-doc tests and 146 historical/
current C20 tests. Historical positives remain pinned data; five actual-current care tuples still
refuse and ten unaffected selections accept. This does not refresh runtime bindings.
The first complete combined gate attempt then fails one delivery-inventory assertion and two short
Reports cursor-sampling cases; no receipt or source publication results. The
[pipeline tracker](project-pipeline-strengthening.md#combined-full-gate-failure-and-bounded-follow-up)
retains the exact run, passing stages and bounded repair obligations.
The repaired combined attempt passes all Reports cases but stops on three provider-choice fixture
clock failures after UTC midnight. A four-line test-only clock injection passes all 41 focused
provider/state cases and independent review; [the pipeline record](project-pipeline-strengthening.md#utc-day-fixture-correction-2026-11-17)
retains diagnosis and pending exact acceptance. Runtime quota policy is unchanged.

## Combined remote-source authorization (2026-11-16)

The Owner subsequently asks the C12 integration session to pull in this Keeper AI session and
**commit to the remote, with no deployment**. This supersedes the earlier pre-commit/full-CI stop
for the combined source candidate only. Required exact local acceptance, independent integration
review, staging, commit and push are now in scope; no image release, deployment, runtime restart,
production migration/cleanup, credential inspection or provider request is authorized. Source
publication does not enable AI or establish native provider, biological or physical-device acceptance.

One parent integration owner preserves the original 116-path Keeper handoff and 29-path C12
checkpoint, then integrates their byte-verified source into `feat/keeper-c12-integration` on
`b455b2ad`. The retained Keeper lane remains a recovery source, not a second writer. Its 115
non-index paths are copied byte-for-byte; the shared project index is regenerated from both
canonical trackers. Incoming 3.16.26 publication/apply-refusal history and ledger bytes remain intact.
Only the existing two Blue Whale tracker/index conflicts require deliberate reconciliation.

The C12 driver is reviewed and actual tiny native calibration passes, but full representative
qualification remains capacity-blocked and explicitly incomplete. Publishing the reviewed research
tooling does not mark that milestone qualified or relax its original workload, limits or operational
holds. Keeper's prior focused and visual evidence remains scoped evidence; the combined exact local
gate and post-integration review are pending at this checkpoint, not inferred from copied artifacts.

Combined staged preflight additionally exposes the project-doc reader's default 1 MiB Git-output
buffer on the retained Blue Whale tracker. A bounded validator correction admits up to 16 MiB,
keeps staged-index rather than worktree truth, and reports overflow without dumping tracker content.
Parent passes 67 focused validator/hook tests and the actual staged-docs gate; history, metadata
validation and index checks are not weakened. No project history is removed to satisfy the gate.
The combined runtime boundary and preserved design assets are independently approved, and the
controlled package/lock-matched toolset is prepared and independently verified before full CI.

The first admitted combined full-gate run stops at its structural barrier, before Node, Python,
browser or visual execution. Tracking the imported files exposes a 125-line native-grounding
validator against the unchanged 120-line function cap, plus an unclassified intentional legacy-v1
backup fixture. The correction extracts the existing source-validation block into a private helper
without changing validation order or semantics, and classifies exactly that frozen-format test
occurrence. Parent passes 158 grounding/provider tests and 126 rename/legacy-restore tests; no
complexity exception, rename exclusion, archive-format change or weakened assertion is introduced.
The retained failed run is not a full-gate receipt; exact combined acceptance remains required.

The next combined full run passes structure and lint, then reports **33 Node failures across 12
suites** (23,387 Node tests pass). The failures are retained and grouped before another full run:
strict browser inventories need the added Keeper care identity (51 visual cases, 31 style-guide,
49 active smoke specs); the C12 tool reader must recognize the pinned 124,674,920-byte Node binary;
the outgoing-commit reader has the same 1 MiB tracker-buffer defect as the staged reader; and C20
historical positive tests incorrectly use today's changed package/ownership source inputs.

Focused correction evidence passes **103 browser-inventory tests**, **45 C12 tool-binding tests**
under both ambient and controlled Node, **83 outgoing-context/hook tests**, and **179 retained/current
C20 tests**, including unchanged C07/C09 compatibility. Validation uses the repository's required
command-local `umask 022`; a separate ambient fixture-startup refusal is not relabelled as a passing
run. The Node-only tool-file bound is finite at 160 MiB; Restic's 100 MiB tool bound and all workload,
RSS, duration, capacity and trace limits remain unchanged. The outgoing reader stays bounded at
16 MiB and still reads the actual pinned outgoing commit, never its HEAD/worktree substitute.

C20's runtime auditor and every frozen tuple, source inventory and descendant record remain
unchanged. Tests load exactly two hash/size-pinned predecessor blobs as data for genuine historical
positive controls, layer the existing mutation canaries on that view, and restore the filesystem
reader afterward. A separate actual-current matrix proves five changed care tuples remain refused
and ten unaffected selections remain accepted. This is not a new C20 source descendant or operational
qualification. The two changed contract inputs are the newly declared migration/dependency package
metadata and ownership-inventory registration. Current C20 care-source recognition remains held.
Exact hook-native composition and final complete local acceptance remain required before publication.

The subsequent full Node collection passes **23,441 tests** and its backend/expanded coverage
policy. Browser qualification then finds five smoke failures: three stale expectations for approved
provider-aware wording and two genuine fresh-state settings errors. Both real backup journeys reach
their final assertions but observe `GET /api/keeper-ai/settings` returning 500. Independent diagnosis
and a zero-write empty-state reproduction identify the new provider-state fallback passing numeric
milliseconds to the legacy store's production Date-based day resolver.

The independently approved one-line correction adapts only that legacy clock to `new Date(clock())`,
matching the existing Google adapter and v2 day contract. New numeric-clock/Date-resolver and
Date-clock compatibility tests preserve read-only defaults, both provider views, pending-migration
refusal and allowance semantics. Parent passes **95 focused state/route/offline tests** and all
**five previously failing browser cases**, configured for four workers (three observed for the three
spec files). The real C07/C09 console-error guards, exact consent selectors and timeout budgets stay
unchanged. Successful C07 synthetic source/custody roots are verified absent after drain. Earlier
failure evidence remains retained. These repairs still require final exact combined acceptance;
neither the passing earlier Node collection nor the focused browser subset is a full-gate receipt.

Visual-stage preflight passes Arcadia (two tests/six comparisons), Evergreen (13 tests/12 comparisons)
and Settings (14 tests/48 comparisons). The style-guide command passes 88 tests and fails only three
expanded Keeper Settings goldens that predate the approved provider-choice and care-qualification
controls. Independent comparison of all six old/current images confirms the added content explains
the height change without clipping, overlap, hidden controls or a new design direction. Designer
regenerates exactly the 320px, 390px and desktop expanded-state PNGs; parent verifies every new PNG
is byte-identical to the independently reviewed actual capture. No UI, spec, geometry, keyboard,
touch-target assertion, screenshot tolerance or deadline is changed, and the pre-update goldens remain
privately retained. Three targeted comparisons pass; the full style-guide inventory and final exact
combined local gate still decide source acceptance.

## Provider choice and grounded-care implementation (2026-11-16)

The Owner approved the planned Google/OpenAI provider choice, grounded species research,
saved-sheet comparison and structured durable research provenance. Both credentials are retained
with one explicit active provider and no fallback. The
[implementation contract](../features/keeper-ai-provider-care-contract.md) is the shared boundary
for this slice and narrowly supersedes historical Google-only/no-search restrictions below.

**Explicit stop:** finish implementation, focused verification, independent review and actual
visual previews, then stop before full commit CI. No full `ci:all`, commit, push, PR, release,
deployment, credential inspection or live provider request is authorized in this execution.
The previous operational, data, hardware and platform holds remain unchanged.

The integration owner retains one isolated candidate based on `0efbcff9`. The dirty, unmerged
earlier care lane is a read-only recovery source, not acceptance evidence or authority to overwrite
newer shared files. Its prior test counts do not qualify this candidate.

| Unit | Ownership | Current state and required evidence |
| --- | --- | --- |
| CP-1 Contract | Parent integration owner | Shared contract frozen; exact provider semantics, care content, source presentation and provenance lifecycle recorded. |
| CP-2 Provider/care backend | Parent after bounded specialist handoffs | Provider/care and offline migration/cleanup are implemented, fixture-tested and independently approved; production use remains held. |
| CP-3 Provenance/Save | Persistence specialist, completed by parent | Eight focused suites/73 tests plus explicit selected-test-source lint pass; independent security delta review approves. |
| CP-4 Interface | Designer | Parent passes 550 frontend cases and 12 synthetic browser journeys; client and clean responsive/200% visual reviews approve. |
| CP-5 Integration | Parent integration owner | Integrated focused backend coverage and cheap structure/lint/wiring checks pass. No full-gate receipt claimed. |
| CP-6 Review/preview | Independent reviewers and Owner | Findings closed; Owner accepted synthetic previews and the offline policy. Independent review approves the final offline implementation delta. |

Research content remains a cited species-level reference, not an assessment of an individual
animal. Comparisons are read-only AI assessments with Supported/Conflicting/Unresolved meanings,
not certification. Clinical treatment is excluded. Normal baseline Save alone persists accepted
text and normalized provenance; comparison verdicts, raw metadata, widgets, transcripts and keys
are never added to care records. Content/species edits detach citation spans and retain origin
links without relabeling edited text as freshly grounded.

Source research independently verified the initial OpenAI mini/Astra capability limits against
official model pages. Runtime composition, account availability and biological usefulness are not
established by documentation. Dependencies were installed only in the owned lane for focused
development; no host hooks/configuration or production dependency upgrade is part of this slice.
The dependency audit reports 47 advisories, including two critical; remediation is separate scope,
not permission for forced upgrades or weaker validation.

### Focused integration checkpoint

Two incomplete persistence handoffs were reconciled rather than accepted as completion. The parent
completed actual HTTP tests at the 16 MiB baseline-only envelope and one byte below/above it,
including case-insensitive route matching, no source byte/mtime changes on refusal, no outbound
request, and unchanged 100 KiB rejection for unrelated routes and non-POST baseline requests.
The same focused run proves ordinary Save/load, immutable origin hashes and edit detachment,
normal archive export, restore dry-run and actual apply into a synthetic new enclosure. Its exported
baseline bytes are repackaged in a v1 test manifest to exercise the existing legacy restore path;
this is not selective-v2 restore acceptance. No real care records or deployment are involved.
All four selected suites pass **48 tests**. The repository's explicit test-source lint engine also
passes the three changed test files and their helper closure; default ESLint intentionally ignores
tests and is not treated as evidence for them.

The initial backend recovery regressed the newer report projection worker/lease and preparation
diagnostic contracts. Parent acceptance reproduced twelve failures in three suites. The corrective
lane restores those contracts and is still completing provider state/integration; its focused
progress is not final acceptance. Native OpenAI transport passed four preliminary tests, but parent
inspection found incomplete counting/usage, model-reasoning and cancellation/attribution checks.
Those issues are under correction. No preliminary green subset is a full-gate receipt.

### Integration and review corrections

The parent completed provider-service dispatch after the backend lane twice omitted the provider
state/integration requirement. Google and OpenAI have separate private model/key/receipt records
and review contexts; one shared admission/cooldown object and durable allowance cover both.
Provider switches disable enablement and advance both epochs. Omitted legacy settings selectors
remain Google; report/care actions use only the active provider. The report consent manifest now
identifies that provider, including locally handled turns. Care v2 adds explicit typed draft versus
view-only disposition; the browser never guesses adoptability from natural-language analysis.

Independent transport review found and drove fixes for native reasoning envelopes, count-endpoint
parameter boundaries, rejected-output usage retention, inherited registry entries, late transport
settlement and the asynchronous admission/dispatch boundary. The final scoped review approves the
adapter/coordinator delta. Parent independently passes **26 tests** including actual held stream
cancellation and shared-coordinator refusal until settlement, plus exact pinned-predecessor
credential-deletion refusal for valid, malformed and missing canonical v2 state. This is not live
provider qualification; native citation-coordinate semantics and biological usefulness remain
unqualified.

Security review exposed a default-production authority path omitted by the initial legacy tests.
Reads and Save now normalize/detach metadata in that path as well. Persisted offsets always use
canonical sheet bytes; only native-result conversion rebases them once. The bounded Save parser
runs after origin and sign-in checks but before body-based enclosure scoping. New body-only Save
fixtures prove secondary scope, malformed/unknown/demo refusal and a blank-query refusal in both
cutover modes. Invalid bodies return static private-data-free responses. The reviewer confirmed
the original five issues fixed before identifying the subsequently corrected scope regression.

Migration review additionally found that prepared v2 must block all legacy-store entrypoints,
not only recognized symlinks; that is corrected. Migration now derives normalized state and its
fingerprint from the same captured legacy bytes. New-state transactions use the existing anchored
cross-process filesystem lock. **An unchanged legacy runtime cannot honor this new lock.** The
Owner has been asked whether existing-state migration must be offline after stopping the old
runtime, or remain blocked for a later decision. Request-time exclusivity is not claimed or
qualified, and no live migration is authorized or performed.

The Google Search Suggestions sanitizer requires `parse5`, already present at 7.3.0 in the
installed development closure. It is now explicitly declared as a direct dependency rather than
relying on a transitive development dependency; no SDK or browser dependency was added.

### Current pre-CI evidence and remaining work

The final focused integrated Keeper/provenance run passes **69 suites / 1,290 tests**, with selected
production coverage **97.93% statements, 96.83% branches, 99.06% functions and 99.33% lines**.
The default 95% thresholds remain unchanged. This diagnostic selection is not the repository's
full local gate, and it does not issue a full-gate receipt. This includes explicit OpenAI
environment and supported key-format masking. Backend evidence remains valid while remaining
client-only corrections settle.

Independent final provider review closes captured-state validation, legacy care activation and
comparison whitespace findings. Existing legacy data now refuses implicit preparation/recovery;
only the internal explicit stopped-runtime operation can cross that boundary, and HTTP never
supplies the attestation. No operational entrypoint is delivered before the pending Owner policy
decision. Fresh empty state can initialize canonical v2. Existing Google reports remain available
without falsely qualifying care.

Like-for-like frontend builds used a disposable archive of `0efbcff9`, the same installed closure
and Node 22.22.1. Main JS measures **824,800 versus 779,936 bytes** (+44,864 / 5.75%); CSS measures
202,480 versus 199,428 bytes. Both builds have 24 assets and identical vendored Chart.js SHA-256
`48444a82d4edcb5bec0f1965faacdde18d9c17db3063d042abada2f705c9f54a`.
The main ceiling is 908,288 bytes (next KiB above final measurement plus 10%), with historical
budget rationale preserved. No required UI, source presentation, safety wording or test was cut.
The disposable archive was removed after measurement; reviewed synthetic captures/logs remain.

The explicit test-source lint engine passes all **27 changed backend test files** and their helper
closure. Architecture, file size, complexity, dead-code, test hygiene, documentation budgets,
project metadata, scoped JavaScript lint, build, bundle, design and generated-HTML checks pass.
Parent-related visual qualification passes **16 tests / 39 comparisons**, with no existing goldens
changed. The style guide's measured mobile height is 53,164px, versus the old 52,300px limit;
the finite bound is now 58,500px (measured height plus approximately 10%). Desktop/tablet bounds,
capture geometry, assertions and screenshot thresholds are unchanged. The command exits 1 because
the reporter intentionally refuses incomplete global inventory (12/31 cases); there are zero failed
comparisons or inventory anomalies. This is focused evidence, never a complete visual-gate pass.

Final independent client review found three genuine edge cases not covered by the initial green
tests: inactive-provider catalogs cleared from the active provider's envelope; primary-first DOM
ordering falsely treated as a relevant edit; and paid completed/pending comparisons lost when
adding an unrelated profile rebuilds the cards. All three are corrected and independently approved.
Real-roster and real Add Care Profile composition tests cover completed and held results, stable
identity order, relevant ABA, and focus/scroll preservation. Parent acceptance now passes
**16 frontend suites / 550 tests**, final build/bundle checks and **12/12 browser journeys**.

The final wiring selection also passes **six suites / 194 tests**. It caught a composed-inventory
omission: runtime care authorization existed, but its policy table was not spread into the inventory.
The inventory now includes those same Owner-test and Keeper-research classifications; role checks
were not weakened. Focused CSS and generated-page HTML lint pass.

A final lock audit found the shared synchronous helper's ordinary contention path could block
the event loop for ten minutes. Keeper now uses its immediate-refusal path and deliberately treats
**every existing lock as reserved**, including dead or unknown recorded owners. Online reclamation
is disabled: review reproduced a delayed-reclaimer/successor/third-entrant race in the generic
helper. Keeper's controlled interleaving regression proves no live successor displacement or third
writer entry. Seven write/fsync/rename/marker fault cuts preserve the allowance and keys, leaving
only readable state or explicitly recoverable pending migration. The lock-only review approves
this fail-closed consumer. Abandoned Keeper locks require exclusive offline cleanup.

The Owner accepted the reviewed synthetic UI previews without conditions. This is visual acceptance
only: it does not qualify native provider behavior, biological guidance or actual mobile hardware,
and does not authorize full CI, commits, migration or deployment.

**Earlier Owner-held remainder (superseded by the approval below):** decide the offline existing-state migration/cleanup policy and its
operational entrypoint. No offline command, live
migration, restart, real provider request or production-data operation has been authorized or
performed. No full `ci:all`, commit, push, PR, release, merge or deployment was run. The dirty
uncommitted implementation lane is retained; there are no merged branches to remove.

**Follow-ups, not silently absorbed:** the generic shared-lock reclamation race may affect other
consumers and warrants a separately scoped recovery-protocol fix/audit; Keeper avoids that branch.
The dependency audit still reports 47 advisories including two critical, without forced upgrades.
Native citation-index semantics, live account capabilities, biological usefulness, selective-v2
restore and real Android Firefox/Tailscale interaction are not qualified by this synthetic slice.
Delayed duplicate terminal notifications were observed and ignored after reconciliation; no host,
client, agent prompt, model chain or plugin configuration was modified to work around them.

### Approved offline continuation

The Owner subsequently approved implementing and testing the recommended offline migration and
abandoned-lock cleanup policy: stop the legacy application before adopting its state, preserve
credentials and allowance, and refuse online recovery. This settles the earlier pending policy
decision; the original asynchronous decision card is superseded by the explicit chat approval.
It does **not** authorize running the operation on production, stopping/restarting services, live
credential inspection, full commit CI, commits or deployment.

The continuation adds a dry-run-default, explicit-path offline procedure and a focused disposable
fixture evidence path. Its exclusivity boundary must account for modern legacy-state writers as
well as canonical v2 writers. An operator's stopped-runtime confirmation is a precondition, not
programmatic proof that an unchanged old runtime cannot run. Independent safety review is required
before the pre-CI handoff is complete.

### Offline continuation — verified pre-CI stop

The approved continuation is implemented and independently approved. Its
[operating runbook](../operations/keeper-ai-state-migration.md) documents the default read-only
preview, explicit absolute notes path, stopped-runtime attestation, prepared-state recovery,
explicit abandoned-lock cleanup and additional PID-namespace attestation. These flags attest
operator prerequisites; they cannot establish that an unchanged old runtime is stopped.

One non-reclaiming private maintenance gate serializes apply operators. Both modern legacy
mutations (including charges) and v2 transactions check it before and after canonical-lock
acquisition. Only an opaque, inode/token-bound owned capability permits offline migration.
Canonical cleanup uses bounded, anchored, no-follow identity/metadata reads and requires `ESRCH`;
expired leases and start-tick mismatches never establish abandonment. UID/private-mode checks
are repeated before destructive steps. Unexpected/unsafe maintenance gates require manual
exclusive recovery, never automatic reclamation or recursive cleanup.

The parent completed CLI corrections after two incomplete handoffs. Independent review found
one final same-inode permission-change gap; the fix and canonical/auth-directory regressions
are verified. The final source/runbook review approves with no remaining scoped must-fix.
All writer and review lanes are terminal and reconciled.

Final evidence:

- **57 offline tests across three suites** pass: real second-CLI exclusion, the actual cleanup
  window, modern charged-writer refusal, namespace enforcement, live/unknown PID refusals,
  symlink/hardlink/oversized/ownerless metadata, changed permissions, cleanup/release faults,
  corrupt-state refusal and disabled two-provider byte-identical idempotence.
- **72 integrated focused suites / 1,341 tests** pass with collected statements/branches/functions/
  lines **96.54% / 95.12% / 99.13% / 98.59%**. Collection covers `lib/keeper-ai/**/*.js`,
  `lib/services/keeper-ai.js` and `lib/care-profile-provenance.js`; it is not repository-wide
  acceptance. The initial 120-second tool-bound attempt was interrupted; the bounded rerun
  completed successfully. Private log: `/tmp/opencode/keeper-offline-final-coverage.log`.
- A subsequent test-hygiene correction moves the cleanup-window charge assertion outside its
  conditional interception and asserts the exact captured refusal. The affected safety suite
  passes **24 tests** afterward; production code and integrated coverage collection are unchanged.
- Selected-source lint passes all three new offline test files. Scoped production ESLint,
  test hygiene, dead-code, file-size, complexity and architecture checks pass.
- Source-ownership and server-wiring selection passes **four suites / 79 tests**.
- Offline-maintenance frontend copy passes **four tests**. The refreshed build, bundle,
  design and generated-HTML drift checks pass: app **825,095 / 908,288 bytes**, CSS
  **202,480 / 210,944 bytes**, Chart.js **208,522 / 229,376 bytes**. The earlier 824,800-byte
  app measurement above and in the budget rationale is the pre-offline-copy checkpoint;
  maintenance refusal copy adds 295 bytes without increasing the ceiling.

The command is **implemented/tested, not production-operated**. No real notes or credentials,
provider calls, runtime stops/restarts, full commit CI, commits, pushes, PRs, merges or deployment
were performed. The uncommitted implementation and dirty recovery source are preserved.
This pause honors the explicit stop before full commit CI, not an unresolved implementation
decision. The previously recorded provider/biological/mobile/restore and dependency-audit limits
remain; focused evidence does not waive the full release gate.

> **Implementation availability — assessed 2026-10-27.** Deterministic Reports and bounded,
> optional Gemini evidence review/follow-ups are implemented (`routes/diagnostic.js`,
> `routes/keeper-ai.js`, `lib/services/keeper-ai.js`). Review defaults off and requires setup,
> validation, enablement and explicit send consent. Proposal/future-tense sections below preserve
> earlier planning, not the availability of these delivered slices. Later roadmap items and Owner
> acceptance remain separate; this assessment is not fresh deployment verification.

## Owner usability and grounded care execution (#1049, 2026-11-07)

The Owner authorizes the six-item implementation through focused and exact integrated verification,
independent review, necessary PRs/merges, documentation, app-only milestone deployment and safe
owned-lane cleanup. Existing source/data, provider, hardware, recovery and platform holds remain.
The independent usability milestone precedes the separate Care Profiles capability. The
[usability contract](../features/keeper-ai-usability.md) and
[care contract](../features/keeper-ai-care-profiles.md) hold feature-specific requirements.

| Item | Current evidence and outstanding acceptance |
| --- | --- |
| B01 preparation failure | Closed six-reason diagnostics and action-local draft-preserving recovery implemented; 48 backend and 329 Reports tests pass. The exact Owner incident code remains unobserved; browser recovery and normal preparation pass with synthetic data. |
| I02 Reports controls | Eleven native switches remain selected according to existing scoped preferences under a closed disclosure; closed/all-off payload and zero-side-effect browser checks pass. |
| B03 Overview loading | Distinct Loading/Unavailable states and scoped thumbnail veil implemented. The two enlarged-text failures were 300ms font-transition measurement races; native settling retains the 1px gate. Parent rerun passes 11 browser cases with zero measured pending/settled/refresh drift. |
| I04 Overview details | Four new closed detail sections plus the separate Probe coverage & exclusions control are implemented. Parent rerun passes 80 focused unit checks, including pre-job append and uncommitted refresh truth; both review findings are corrected. |
| I05 header centering | Text-column/subtitle centering passes desktop, tablet, narrow/large-text, ultrawide and short-landscape geometry and keyboard checks; logo/picker/status/date behavior is preserved. |
| F06 Care Profiles | Implemented in an isolated lane. Parent verifies 53 Keeper suites / 1,141 tests and strict 100% coverage of all collected new/shared backend paths; pre-rebase frontend and three-size native browser checks pass. Independent security/compatibility review approves. Post-rebase full acceptance, live Gemini and Owner checks remain. |

Only three Reports style-guide goldens changed after independent image comparison; all 16 focused
visual tests pass, while the partial canonical command correctly refuses complete inventory
acceptance. The final gate must execute the full visual inventory. No threshold was relaxed.
Independent usability review approves the inspected candidate but final exact-head review remains;
its two changed-path refresh findings were promoted to must-fix acceptance work, not deferred.

The first heavy exact run passed 20,827 Node tests and strict/expanded backend coverage but failed
two frontend cases, so it created no acceptance receipt and did not start downstream browser gates.
The pending-history assertion now expects Loading, and foreground fleet failure/deadline stops
live-camera feeds and pauses automatic monitor restart while retaining recorded evidence; background
failure preserves live reads. Parent rerun passes 79 focused cases and all 200 frontend files /
3,641 tests (statements/branches/functions/lines 95.22/88.62/97.22/98.23%). Final independent delta
review and the exact full gate remain required; partial evidence does not authorize delivery.

The next exact run passed all 3,641 frontend tests and the six report-liveness profiles, including
the annual 843,264-event fixtures, but failed five Node cases in four unchanged gate/isolation/auth
suites. It created no receipt and did not start the eight downstream browser/visual commands.
Isolated reproduction passed the three timeout cases; the two native-isolation cases refused
admission before launch under the focused runner, which lacks the coordinator's controlled snapshot.
That refusal is not native acceptance or a reproduction of the full-run watchdog/child-exit failure.
The complete gate is being rerun without concurrent heavy care checks; no deadline, assertion,
coverage threshold or protected check is waived, and held pipeline/recovery work is untouched.

The isolated rerun cleared those five failures but encountered one unchanged backup-capture quota
test timeout. A reviewed test-only correction removes two unnecessary native snapshots and service
constructions from already-mocked missing-manifest refusals. Paired test doubles avoid opening a
writable fixture database; source-byte identity and all five setup/cleanup call counts are asserted.
The native quota/positive controls, all refusal outcomes and the 5,000 ms deadline are unchanged.
Parent validation passes 42 tests (one existing skipped case), strict 100% coverage of all three
capture modules and a 3,968 ms quota-case measurement. No production backup/schema behavior or
operational hold changed. The exact integrated gate remains the delivery requirement.

### Delivery gate scope decision (2026-11-08)

The subsequent exact run passed the corrected backup case but failed two unchanged timing cases:
encrypted-dataset namespace materialization at the default 5-second test budget and the native
public-closeout composition at its 280-second work watchdog. It passed 20,825 Node cases, the
frontend stage and report-liveness profiles; eight browser/visual commands remained unstarted and
no full receipt was issued. This is not evidence of an application feature regression or permission
to bypass any gate.

Read-only real-toolset profiling took 26,452 ms. Its two full fingerprints took 10,928 and 11,172 ms;
qualification accounting covered 55,726 files and 2,293,710,549 bytes. The native proof repeats
candidate/toolset capture across integrity fences. No fixed CPU/memory quota or OOM was found in
the inspected process ancestry. These measurements identify a concrete cost center, not the exact
cause of every timeout.

Further work is a separate CI/native-performance qualification scope, not another feature patch.
Owner scope approval is required before expanding into traversal/discovery/orchestration changes.
Keep current deadlines, fresh-content integrity fences, coverage, cleanup and protected checks.
All source changes remain local; no source PR/merge, release reservation, publication or deployment
has occurred. Held source recovery, backup/data, hardware, signing and namespace operations remain
held. The approved UI/care delivery objective remains owed once exact acceptance can be established.

The Owner subsequently authorized isolated CI performance qualification and measured traversal,
native-discovery or qualification-orchestration fixes. Keep fresh content hashes, integrity fences,
coverage, existing deadlines, cleanup and protected checks; no client forks, model/configuration
changes or held-operation recovery are authorized. Work stays in a separate external worktree and
integrates through reviewed, pinned changes at a deliberate checkpoint. Local source checkpoints
are continuity records, not a full-gate receipt, release or deployment acceptance.

The isolated CI candidate retains invocation-local read-buffer reuse, precomputed root matching,
and guarded native canonical-path checks under the controlled Linux/x64/glibc loader. Manual path
traversal, fresh hashes, all filesystem observations, identity fences and resource limits remain.
Matched warm comparisons preserve every capture/group digest, count and classification/execution
identity. The two large fingerprint calls average 23,905.5 ms before and 21,622 ms after (about 9.5%
lower); total qualification savings are smaller and variable. Cold-to-warm timings do not establish
a twofold optimization.

A temporary fixed-file, instrumented native diagnostic passed under the original per-scenario
280-second work and 299-second hard deadlines. Its staged tree was
`462a0dff060cc85d2f13e4c873743d05d777bee4`; the complete native-file command took 328,644 ms.
Before/after snapshot verification and origin recapture passed, and the driver observed positively
confirmed transitive termination before releasing consumers, cleaning scratch and unlocking.
The diagnostic explicitly reported no full run, receipt publication or authority. Its temporary
runner mode, profile and unit-test files were removed before the CI checkpoint; qualification
evidence is retained privately. The permanent candidate then passed 157 focused tests, strict 100%
fingerprint coverage and static checks.

CI checkpoint `316c47424a94ab7638db6783ebf4c7db9b39720e` is locally integrated into the UI lane as
`f3d4e0863780b09832c77fbe915a6b226867b44c`, after UI checkpoint
`ceed6c51ea6165abc3f438903b11a76083faac79`. This is source continuity, not delivery. The complete
integrated gate must still establish acceptance; no source PR/merge, release or rollout is claimed.
Production encrypted-restore code remains unchanged. Its real diagnostic retained all 133 fsyncs,
verified all 130 added payloads and confirmed cleanup; variable opening timings do not authorize
mocking durability, reducing the namespace control or changing production restore behavior.

The first complete UI+CI gate (`83323679-6e70-4905-8d98-7bfe2981e17c`, tree
`acc0956e8dae07474cc89dc30e8067f246fd7277`) failed: 20,834 Node cases passed, 21 cases across
eight suites failed, and 36 existing cases were skipped. Failures comprise 17 default-deadline
test/hook timeouts, one native closeout watchdog refusal and three observation-lock child exits.
The frontend and six report-liveness profiles passed; eight downstream browser/visual commands
were not started. The coordinator reports certain cleanup and no full receipt. The isolated native
qualification does not substitute for this failed integrated run.

Failure classification and CI orchestration review are active before another full run or code
change. A subsequent read-only host measurement found high I/O pressure, with no CPU throttling
or OOM in the inspected ancestry. That supports a contention hypothesis but does not establish the
cause of every failure, including the observation-lock child exits. Focused Keeper/auth/append-lock
reproduction retains all deadlines and concurrency assertions. No source publication, deployment,
production restore change or operational-hold release is authorized by these partial results.

All eight failing test files are unchanged from the baseline; Keeper preparation-feedback changes
are the only feature-adjacent production delta among the failure paths. The append workers reported
`OBSERVATION_LOCK_BUSY` at their existing bounded acquisition limit, not a torn-row assertion.
Focused four-file reproduction passed Keeper acceptance and concurrent append-lock tests but still
timed out in the two auth/report lifecycle suites. Serial execution of those two complete suites
then passed all 16 tests, with the previously failing cases measured at 4,670 ms and 2,274 ms under
their unchanged 5,000 ms limits. These results localize scheduling sensitivity; they do not create
full acceptance or prove that one scheduling change resolves every failure.

The next bounded diagnostic compares the complete native file alone, a fixed native/append-lock/
restore-publication/Keeper cohort, and its complete non-native companion files on one frozen
integrated candidate. The existing four-worker instrumentation, native watchdogs, inner stress
concurrency, fresh source checks and transitive cleanup remain. Temporary diagnostic selectors are
fixed internal modes, not persistent public options, and must be removed before the final source
commit. Any permanent scheduling repair must follow causal evidence, independent review and the
complete source-bound gate; partial outcomes cannot be combined into a release receipt.

All three controlled conditions passed on the same integrated temporary tree
`e5e68c8eadc5de2a9040fa6d48a7a86746b8f4c7`: native-alone took 299,149 ms, the fixed cohort
285,058 ms, and the companion files 45,826 ms. Parent validation confirms identical candidate
identity, closed non-authority flags, source recapture and transitive cleanup. The cohort did not
degrade, so these results do not justify a permanent native-suite scheduling partition or establish
complete acceptance. A best-effort I/O-priority preflight was permitted, but no priority-wrapped
qualification or host configuration change was performed.

The Owner then requested a pause before the next full gate. No gate is running and no subsequent
full run, publication or deployment has begun. Local changes and private evidence remain preserved;
temporary diagnostic source must be removed before final committed-source qualification. The
remaining UI and care delivery objective is paused, not completed, and all operational holds remain.

Care qualification also found and corrected a legacy-state read-order defect: new tool-token
accounting was validated before missing legacy fields were normalized. Genuine old serialized state
now keeps its report receipt, enablement and usage without a disk rewrite on read; malformed values
remain rejected. Mandatory authority epochs, original workspace identity, async repair clearance,
HIGH/key/model/native-cap receipt binding, source/widget validation and manual Save boundaries have
regressions. The final 1,141-test scoped run includes the existing Keeper report corpus and has no
uncovered statements, branches, functions or lines in its thirteen collected backend paths.
Native browser checks prove scriptless Search Suggestions with isolated external popups, exact
two-operation/four-status-read accounting, and manual draft/Save/comparison journeys at three sizes.
Neither mocked provider transport nor Chromium viewport checks establish live Gemini behavior or
physical Android/tablet/foldable Owner acceptance.

The Owner selected Google Search grounding, one species per explicit action and HIGH care thinking,
without an application token cap, while preserving the existing shared daily HTTP-call ceiling.
After reviewing the terms, the Owner interpreted explicit individual-result copy/save and intended
profile sharing as permitted and authorized that limited use. This is not written Google permission
or a legal certification. Native source/presentation qualification, attribution, no automatic
collection/crawling, manual Save, no assignment/target changes and no report-contract weakening
remain required.

No production change is claimed at this stage. The prior production identity is 3.16.20 /
`469ebb6e5239acbb1b87f78544a0d3ef13953f6b`; physical Owner and native Gemini acceptance are separate
from synthetic tests and healthy deployment. Unrelated primary-checkout work remains untouched.

## 30-day generation failure and durable correction (#983, 2026-11-07)

The Owner authorizes the approved scoped implementation, focused and exact integrated verification,
independent review, necessary source and reservation PRs/merges, documentation, milestone app-only
deployment and safe owned-lane cleanup. Physical Owner acceptance remains separate. Existing
provider/hardware, schema/data, recovery and namespace holds remain unchanged.

### Incident evidence and scope

Read-only runtime inspection confirms version **3.16.19 / f2f1a0ed** and two short report HTTP 500s
consistent with the reported attempt. The affected enclosure's previous completed 365-day snapshot
passes the running image's full validator, and its encoded bytes remain unchanged during inspection.
Current retained occupancy authority also validates and resolves an active context for both the
incident instant and the inspection instant; this is not proof of unchanged historical authority bytes.
Private evidence retains the exact metadata and sanitized operational observations, not raw care data.

The originating exception remains unconfirmed. The compiler converts errors to a generic response,
the shipped worker uses a silent logger, and error IPC discards unclassified causes. Existing healthy
runtime and synthetic successes do not establish this incident's cause. The resident-save release
changed no report-backend source; production resident-enabled qualification remains a relevant gap.

Keep the single compiler and publication owner. Add bounded, closed-schema internal failure evidence
before the first exception is lost, retain public contracts, and fix only the reproduced throwing path.
Do not introduce report history, failed-attempt persistence, metadata endpoints, automatic POST retries,
shorter-range workarounds, sampled evidence or a backup-policy change. A derived latest report remains
excluded from backup/restore; independent Markdown download is distinct from restart durability.

### Execution and acceptance

| Step | State | Required evidence |
| --- | --- | --- |
| RF-01 Isolated reproduction | Complete | Same shipped compiler reproduces the missing resident-photo formatter; source-bound private probes preserve the prior slot and primary sources. |
| RF-02 Safe diagnostics and targeted fix | Implemented; focused checks pass | Existing pure formatter injected; first originating classification, bounded IPC and settled parent logging implemented. Independent review/strict qualification remain. |
| RF-03 Durable integrated regression | Focused verified | Native HTTP failure/save/restart/transport/uncertainty flow and independent-browser exact-download/restart checks pass; source bytes remain unchanged. |
| RF-04 Independent review and exact gate | Exact acceptance pending | Production re-review approves the bounded-IPC correction; focused strict coverage and cheap checks pass. Exact integrated full acceptance and final identity review remain. |
| RF-05 Delivery and closeout | Pending | Reviewed source/reservation merges, immutable app-only deployment, fresh compatibility/rollback evidence, verified revision/health and safe merged-lane cleanup. |

The parent owns integration, contracts, documentation and acceptance. Diagnostic source and independent
test lanes must have disjoint write ownership. Preserve unrelated primary-checkout work. The first
writer failed to initialize twice with an Antigravity auth-vault ownership refusal and produced no
source artifacts; no model order, authentication store or platform configuration is changed to bypass
that refusal. Read-only runtime investigation and readiness continue independently. This is an
infrastructure limitation, not a report root cause or acceptance result.

### Root cause and focused correction evidence

The failure is reproduced through the shipped compute path with the incident clock, 30-day range and
all eleven sections. Baseline resident normalization calls `residentPhotoRelativePath` for retained
reference-photo metadata, but the supervised worker omitted that dependency. The restricted first
frame list initially exposed its report-model caller; adding the known baseline-resident helper to
the private source-frame allowlist identifies `baseline-residents.js:86`. A synthetic regression then
fails with the exact missing-function error before the fix. This is no longer an unclassified hypothesis.

The correction injects the existing resident service's pure path formatter into the read-only worker,
retaining no photo-reader or writer dependencies. All four supported reference slots, active/archived
rosters, foreign/traversal exclusions and unchanged input data pass focused tests. No photos, care
records, occupancy periods or primary ledgers are rewritten.

The actual candidate library overlay on the existing immutable image, under the application UID with
read-only source mounts and no network/publication, completes and fully validates the same real-input
30-day/all-section report. The parent independently repeats that result with explicit range/section
assertions and confirms the existing latest-slot bytes remain unchanged. Private scratch and the
ephemeral container are retired only after observed settlement. This is focused functional causality
evidence, not live deployment or physical Owner acceptance.

The [bounded diagnostics contract](../features/report-failure-diagnostics.md) records the failure
origin/privacy/ownership design. Focused new diagnostics and resident-photo checks pass 69 cases;
the unchanged baseline passes 79. Native failure-to-save/restart/transport checks are being completed,
with real directory-handle sync fault injection rather than a facade that was not exercised. No
failed or partial test run is promoted to acceptance.

Official isolated toolset provisioning is complete. New-checkout write modes were normalized only in
owned source/metadata, preserving bytes and executable bits. That necessary mode change invalidated
the first manifest fingerprint, so the supported retirement/re-preparation path was used rather than
editing readiness or receipt evidence. Hook preparation and passive readiness then pass. Validation
scratch uses an existing safe disk-backed mount; no live data permissions or user config changed.

### Integrated focused qualification and review

The parent passes **1,074 cases across 74 report suites**, including the complete native durability
sequence. The initial scoped strict audit exits unsuccessfully at 99.6% statements/99.09% branches;
that result remains partial coverage evidence, not acceptance. Focused adversarial received-JSON cases
cover the gaps, and redundant child-level first-cause guarding is removed because compute already
owns single notification. A final eight-suite/173-case selection passes with **100% statements,
branches, functions and lines** across the diagnostic utility, IPC and child entry. Compute, supervisor,
spool and worker-entry coverage from the unchanged aggregate remains complete.

The new independent-browser journey passes: exact prior Markdown download after a real worker 500,
complete 30-day save/download, actual application-process restart/new PID, then a separate browser
context restoring the same snapshot by GET with zero POSTs. The native sequence additionally verifies
unchanged primary bytes, lost-response read-only recovery and actual post-rename directory-handle
sync failure remaining uncertain. These are synthetic/native and controlled-input proofs, not physical
Owner acceptance or deployment verification.

Independent review identifies an incoming-IPC resource regression introduced during diagnostics:
normalization discarded oversized data before the received-object budget check. The correction
reconstructs a descriptor-only closed JSON shape and charges original UTF-8/escaping/punctuation
before discarding fields. Oversized/malformed packets cannot provide cause metadata or release
admission before actual child exit. Production re-review approves that correction. Identity/sequence
tests now reach those guards with valid packet shapes rather than failing earlier on an unrelated
forbidden field. No raw-error serialization, new public code, budget relaxation or baseline exception
is used.

Helper readiness/control deadlines and parent exit/close ownership are qualified independently.
Normal restart waits for supervisor shutdown; abnormal outcomes preserve fixtures rather than falsely
claiming every descendant settled. Existing conservative redaction of long allowlisted codes remains a
diagnostic-fidelity follow-up, not a reason to weaken the global redactor.

Size, complexity, architecture, observation-write inventory, dead-code, coverage-ignore, documentation
and test-hygiene checks pass. No full-gate receipt, source merge or new image is claimed at this freeze.

### Exact-gate discoveries and bounded remediation

The first exact attempt uses a safe but rotational scratch filesystem. Filesystem-heavy legacy
capture, restore and coordinator cases exceed their unchanged five-second limits; a sensor-authority
suite passes only after 574 seconds. The parent identifies the correct running owner before sending
the supported interrupt, then confirms native terminal-aborted state, owner absence and certain
cleanup. Its incomplete command outcomes are not acceptance. An owned unused retired toolset is
preserved in a private, content-compared archive before reclaiming fast-disk headroom; active tools,
live data, config and unrelated artifacts remain untouched. The same three suites pass 114 cases on
SSD with their limits unchanged. This is evidence for storage-sensitive qualification, not a global
timeout or CI waiver.

The second SSD attempt exposes two direct assertions. Invalid custom report ranges return 500 rather
than 400 because the newly closed IPC map check compares prototypes from different JavaScript realms.
A foreign-realm JSON regression fails before the correction; the descriptor-only parser now accepts
inert Object roots across realms while retaining own-field, class/accessor and original-byte bounds.
The actual API again returns `DATA_REPORT_RANGE_INVALID` / 400. The focused strict selection passes
175 cases with 100% on all axes after the correction.

The independent isolated-server fixture also loses its seeded setup token after a first-attempt port
collision: its failed supervisor deletes the owned workspace before exit, while the existing retry
reuses those missing paths. A controlled occupied-port regression reproduces the token-hash mismatch
without exposing token bytes. The fixture-only repair recreates the requested roots and token after
the failed attempt settles and before retry, preserving the existing three-attempt limit. All 26
isolation cases pass. Production authentication, security policy and gate deadlines are unchanged.

The obsolete second attempt is safely interrupted and native cleanup is confirmed before preparing
the corrected integrated candidate. Both failed/aborted attempts remain retained; no passing portions
are combined into acceptance. Independent review approves the bounded corrections. A new frozen
candidate identity and fresh exact full gate remain required before publication.

### Native recovery qualification evidence

The third exact attempt completes its Node corpus with **19,842 passed, one failed and 36 skipped**.
The sole failing real case is the native source-push recovery verification-after-persist cut: its
worker refuses before reaching the cut. The nested failure outputs from validator self-tests are not
additional failing repository cases. The parent verifies the running owner before interrupting the
already-failing gate and confirms terminal-aborted state and certain cleanup. This remains missing
full acceptance, not permission to publish.

A first standalone reproduction stops earlier because borrowed checkout dependencies resolve an
unsafe group-writable Husky bridge. The qualified toolset's bridge is private and pinned; primary
dependencies are not repaired or modified. In a verified external SSD snapshot with the qualified
dependency copy and controlled runtime, the exact single cut case passes, followed by the entire
16-case file through the official expanded-instrumentation diagnostic. These focused results do not
identify the original intermittent refusal or substitute for the integrated gate.

The fixture previously omitted typed source-refusal categories from its status projection. Bounded,
fixture-only evidence now retains that category and a first fatal static stage/name/code through the
existing injected factory, supervision and verifier boundaries. Private companion records never
include error text, stack, cause objects, paths, credentials or care data; diagnostic failure cannot
change the original refusal. The cut-wait failure also reports the existing bounded lifecycle
phase/effect/witness projection. Eighteen focused privacy/noninterference cases pass. Companion reads
use opened-file identity/permissions and a hard byte bound; the missing-native-binding refusal proves
actual worker capture/readback, typed category and exact closed fields. All 16 native cases pass the
official instrumented diagnostic after these corrections, and independent review approves the
test-only delta. The originating intermittent gate refusal remains unclassified. A fresh exact gate,
committed-head/receipt review, source delivery and deployment remain outstanding.

No approval expiry, resource timeout or production recovery defect is inferred from aggregate suite
duration. Cut waits, approval lifetime, one-push/no-replay assertions, native ownership checks and
security guards remain unchanged. Repeated specialist initialization failures retain the same
Antigravity vault-lock limitation; no provider, model policy or platform configuration is changed.

## Structural Reports liveness execution (#983, 2026-11-01)

The Owner approved implementation, focused and exact integrated verification, independent review,
necessary PRs and merges, documentation, milestone app-only deployment and safe merged-lane cleanup.
The parent remains the integration and acceptance owner. An isolated branch starts at `b55a0f2e`;
the primary checkout's unrelated loading-splash edit and the independent header-logo lane remain
untouched. The authenticated issue body and nine comments were read and reconciled before execution.

**Fixed outcome:** progress appears early and remains observable while actual acquisition continues.
The prior Owner rejection of 2% for approximately one minute followed by 80% at 1m16s remains failed
acceptance: fast polling of an unchanged percentage is not success. Qualification must distinguish
receipt delivery latency from time to first actual history checkpoint and gaps between real work
checkpoints, with changing nonterminal scan cursors during healthy dense acquisition.

**Approved implementation:** a fixed repository-owned supervised child process performs history
acquisition, computation, prior-artifact decoding, full validation, serialization and compression.
The parent alone owns canonical scope, admission, progress receipts, restore fences and asynchronous
descriptor-anchored publication. Prepared complete JSON bytes are streamed without cloning or
rebuilding the large report graph on the HTTP thread. Verified request-scoped history sessions reuse
descriptor metadata. Browser progress and latest-report retrieval have independent bounded flights;
explicit saved-report recovery retains matching-save and commit-race precedence.

**Unchanged contracts:** existing report/API/artifact formats, complete evidence and exact Markdown,
arbitrary scopes, Demo isolation, lineage, primary-source bytes, 2-second background reads,
10-second manual checks and the 20-minute browser deadline. No timer-driven percentages, automatic
POST retries, report scheduler/history or silent in-process production fallback is authorized.
High-cadence annual history must be qualified without indiscriminately removing resource bounds.
AI/provider, sensor/hardware, recovery and authoritative schema/data operations remain held.

**Evidence and delivery:** focused tests precede independent integrated/security review and the exact
`npm run ci:all` candidate gate, including every blocking visual suite. The new liveness gate must
exercise real application/worker/history wiring, large previous snapshots, held latest bodies,
worker stalls and publication failures. No release acceptance, merge or deployment is claimed yet.
App-only rollout still requires fresh target-bound compatibility and rollback evidence; no older
approval, pin or seal is reused. #983 also includes separate Keeper AI failures and stays open until
its applicable Owner acceptance is complete; this Reports slice does not silently absorb them.

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| RP-01 Contracts and baseline | Complete | Parent baseline: 104 backend and 149 frontend tests pass; read-only boundary review reconciled and private toolset verified. |
| RP-02 Supervised execution | Merged and gated | Source PR #1031 matches the independently reviewed exact full-gate tree; global strict backend coverage passes. |
| RP-03 Verified history sessions | Merged and gated | Consistent snapshot/descriptor sessions, complete annual replay and exact SQL parity pass in the blocking gate; no schema/data migration. |
| RP-04 Independent browser flights | Merged and gated | Frontend/browser/visual gates pass, including real held-response recovery and exact Markdown downloads; copy-only baselines reviewed. |
| RP-05 Integrated liveness acceptance | Complete for synthetic qualification | All 43 blocking local commands pass, including ordinary/annual real-process liveness and all four visual suites; device acceptance remains separate. |
| RP-06 App-only delivery and cleanup | Deployed and operationally verified | Source #1031 and reservation #1032 merged; 3.16.17 dual images, exact app-only rollout and fresh backward-compatibility proof pass. Owner device acceptance remains separate. |

### Structural slice qualification checkpoint (2026-11-02)

The parent independently verified 345 frontend cases after adding real snapshot-preparation and
bounded-capacity receipt handling. The original acquisition replay was rejected when an annual label
still selected 30 days, a warm-up replaced the prior slot, and optional timing allowances hid initial
timeouts. Those allowances are removed. A separate test-owned application process now prevents the
client's large JSON decoding/GC from contaminating the measured HTTP event loop.

Native annual acquisition exposed repeated enclosure-wide sorting against the existing label-first
index. The shared canonical reader now merges bounded per-label candidates using that same index;
no authoritative schema or data migration occurred. Internally widened support-day/end-boundary
queries are split without shortening the selected evidence period. The authentic annual path then
established continuous cursor progress but exposed child heap exhaustion; those failed runs remain
failed evidence, not product acceptance.

The lossless JSON path now serializes once. A synthetic annual calibration measured 1,342,171,088
peak heap bytes and 1,865,822,208 peak RSS bytes, establishing the worker's 1664 MiB heap plus 640 MiB
external/native reservation. Report byte limits, evidence and deadlines are unchanged. Both actual
365-day and inclusive 366-day high-density replays pass with the measured default, complete saves
and strict receipt/work-progress predicates. Final integrated strict coverage, independent exact-head
review and the full local gate remain pending; no source merge or new rollout is claimed.

The Owner separately approved removing only group/world write from the Docker CLI plugin directory;
its mode changed from 0775 to 0755. Plugin/config bytes, containers and data were untouched. Independent
passive readiness now exits successfully with zero blockers; target-bound compatibility and rollback
probes remain mandatory before the authorized later image-only rollout.

### Final integration freeze checkpoint (2026-11-02)

The parent verified 247 focused backend cases with strict 100% coverage on the worker, supervisor,
spool, composition, codec, asynchronous publication, held-wire and widened-range modules. Repeated
native migration setup in two callback unit tests exceeded their unchanged five-second deadline;
those callback tests now use injected reader ports, while real SQLite snapshot, production child and
annual qualification remain separate blocking evidence. Complexity, architecture, file-size,
lint/test-hygiene checks and worktree-private toolset diagnosis pass. The production frontend build,
bundle budget and design check pass without changing layout or design intent.

Independent correctness and security reviewers approve the production implementation subject to the
exact full local gate and final candidate binding. The production container reports approximately
11.45 GB available memory at this checkpoint, above the measured aggregate reservations; this is a
read-only capacity observation, not a live annual report acceptance claim.

The shared history query now enumerates labels from retained events and merges using SQLite-equivalent
binary timestamp ordering plus rowid. A native comparison covers equal/near timestamps and an event
label absent from producer metadata. Its newly extracted source remains bound in the canonical
BW-C20 writer inventory. Reviewed byte/AST/list pins change only for that explicit inventory delta
and already-bound source changes; a removal canary preserves fail-closed eager closure. Frozen
loader/call-site checks are not relaxed. Final source-proof tests remain required after the last byte
fix. Legacy Data Report/structured GET progress and retrieval epoch/scope lease checks are preserved.
The final source-proof rerun passes 150 cases across the five binding/import/disposition suites;
the native widened-window seam test preserves each boundary event exactly once. The parent also
verified all 13 style-guide cases after the two waiting-copy expectations and three Reports PNGs
were synchronized. Independent crop review confirms the intended text-only change; geometry,
colors, spinner, meter and visible focus treatment remain unchanged.

The first exact full-gate attempt stopped in the structural stage: Knip reported unused exports and
glob-discovered liveness entries, and two new browser cases had conditional assertions. Later test
stages were not reached and no successful receipt was issued. The repairs declare the actual profile
entry points, remove genuinely unused exports, and require the manual-check assertions unconditionally
through a transparent transport barrier over complete real server responses. No baseline exception,
ignore, skipped assertion or timing allowance was added. The parent independently verifies both live
browser cases, including exact downloaded Markdown and one POST while latest/POST EOF is held.

A later full run passed structural/lint checks and all six blocking real-process liveness cases,
including complete 365/366-day saves with no progress timeouts. The Node corpus passed 18,681 cases
but failed 18 assertions across nine suites, so the run still produced no acceptance receipt. The
repairs preserve the original uncertain-publication and restore-status contracts, restore legacy
400/503 error classification without exposing raw errors, synchronize frozen care canary literals,
and update exact command/spec inventories for the added blocking profile and smoke suite.

The API fixture now uses a real synthetic loopback Pi HTTP server: a parent-only fetch mock cannot
intercept a correctly isolated child. The parent independently verifies its 18 cases, the 80 command
inventory/isolation cases, and 90 compatibility cases without weakening their original assertions.
The shared publication classifier is independently approved; unproved commit outcomes remain
uncertain, never a fabricated definite failure. The exact repaired candidate still requires a fresh
full gate and review binding before any source delivery.

The next full run passed 18,714 Node cases and all six blocking liveness cases, but an unchanged
protected-restore test exceeded its original five-second deadline under full-suite load. It passed
three unchanged investigator reproductions and an independent parent reproduction (1.623s); its
direct backup fixture excludes the report worker. No restore source/test change or deadline waiver
was applied, and isolated passes do not constitute full-gate acceptance.

Global coverage inspection also found a dead hot-progress reader closure and untested clock/fence
arms. The closure was removed and public-factory tests were added. Service-contract review then
removed a permissive injected-executor fallback that could claim a save without the parent
publication coordinator, plus a malformed-decoder fallback that could synchronously read a large
old slot. Injected executors now fail closed unless those capabilities are present; the real
production group exposes both, and absent-executor pure compiler tests retain their existing path.
Negative tests prove that malformed collaborators cannot publish, claim saved, or invoke the old
synchronous decoder. Independent review approves these contract changes; complete native publication
and annual integration cases remain unchanged and blocking.

The following full run passed all 18,731 Node tests, including the inherited restore case, and all
six liveness cases. It nevertheless failed the unchanged strict coverage gate at 99.97% backend
branches. The remaining gaps were the host-directory fallback under the controlled environment and
pure legacy Data Report weight-rendering arms previously exercised through an API path now running
in a child. Focused factory tests exercise absent environment input, empty and invalid ledgers, an
empty-note measurement, and omitted length output while preserving original source bytes. Only tests
and this evidence record change for those final gaps; production code and coverage thresholds do not.

That full run subsequently passed all 18,735 Node cases, with service and route coverage complete,
but exposed one remaining literal timezone default in the execution group (99.98% backend branches).
The environment test now explicitly removes and restores both timezone and host-directory inputs,
and checks their actual child environment/IPC values. The same run's annual cases passed; a 30-day
case failed only because one-second HTTP sampling missed its shorter calculation phase. The profile
now proves actual worker acquisition/calculation/assembly emission and order from real IPC while
retaining all independent HTTP freshness, cursor, timeout and completion assertions. No work is slowed
to force a phase to appear, and polling cadence, budgets and source-owned progress remain unchanged.

The standard isolated-process-group recovery completed the next full attempt without losing its
coordinator: all 18,738 Node cases and all six liveness cases passed. The strict 99.98% backend branch
result localized the remaining gap to the public prepared-artifact store wrapper's alias/default and
limit forwarding, not the report worker or publication I/O. Direct public-store tests now cover those
arguments with complete valid artifacts and unchanged source bytes; the full gate must still pass
before source delivery. No threshold, deadline or protected check is relaxed by process recovery.

### Source delivery and integrated release reservation (2026-11-03)

The exact full `npm run ci:all` gate passes all **43 blocking commands**, including strict global
backend coverage, ordinary and high-density annual real-process liveness, frontend and Python checks,
browser suites and all four visual commands. Acceptance run **b0fa1ce5-b74b-44e0-be9a-259097194ce1**
has fingerprint `d1eb44bfadd4e8931e53384ddbbf1305e561c1d93952eb9f55a3394d145c3da5` and retained
receipt SHA-256 `420ecd2bf93612f9aa88944cc3b11afc25c634ff1c2407d606cac761698e23da`.

Independent read-only approval is bound to source head
`b7766034a2f0aeda027663515cc9a9fa7a0d0966`, tree
`f50e2d6d347d3cf6af14a214c1c10ccc82c0a844`, and base
`00c45bcd92f8c27bf3e3446840e5f2e26cc46621`. Guarded push and PR creation are verified. Source
**PR #1031** merged as **ea5e16c65b9976adbb8eade120591a52a72278a6**, with exactly that accepted
tree and expected base; the source-delivery journal verifies the merge and permits release handoff.
Remote checks/statuses were observed empty, branch protection unavailable on the private plan, and
the documented exact local-independent-review policy was used without bypassing protected checks.

The primary checkout is fast-forwarded on `master`, preserving its unrelated loading-splash edit
byte-for-byte. Only the provably merged Reports branch and clean source worktree were removed;
the independent header release worktree is retained. Its existing **3.16.16** lane is not altered.
The integrated Reports release therefore uses **3.16.17**, reserved for merged source
`ea5e16c65b9976adbb8eade120591a52a72278a6`. The official reservation CLI first verified both tags
unused and then appended one ledger entry. This reservation must still pass its own review/gates and
merge before rehearsal/publication; no new image or deployment is claimed at this checkpoint.

Image-only rollout will use fresh target-bound compatibility, tooling and rollback evidence. It
does not lift provider/AI, hardware, recovery or authoritative-data holds and is not Owner acceptance.
The broader #983 issue remains open for its separate Reports-device and Keeper AI acceptance.

### Reports 3.16.17 deployed; physical acceptance remains separate (2026-11-03)

Reservation **PR #1032** merged as `a63f68b10ff76bc215d2879491924480b2d30b3d`, exactly matching
the independently approved reservation tree `3e75bd0a7140a12167289e1f6fbc7adcdaa38abd` on base
`ea5e16c65b9976adbb8eade120591a52a72278a6`. Its own **43-command** full gate passed with run
`d8d86287-9a70-41ed-b8dc-bfef1cea3000`, fingerprint
`de924efd8a917b7898b4388b2603af772c8c8f9a8cd793d9d7508f7bd458dbe7` and receipt SHA-256
`826ff08cd4dd0b7ab5ab1439f590f706c62e435db2882f9d380f42ede67d3cae`.
The verified merged tree and parent match the reviewed candidate; the source-delivery journal
records a verified reservation merge and unblocked release handoff. The primary checkout is current,
with its unrelated edit preserved; merged source/release branches were removed without forcing.

The official **amd64/arm64 OCI rehearsal** passed archive metadata verification and removed its
disposable output. The unchanged dual-publication script then published **3.16.17** in both namespaces;
read-only dual-image verification and published runtime metadata checks passed. The immutable identity is:

| Artifact | Digest |
| --- | --- |
| Both namespace indexes | `sha256:491a0a9479400028f715d9c9e0a5f1185c97a35461d04e825c85cad1bdfce94d` |
| `linux/amd64` manifest | `sha256:3e4381affa6ec5e7b614388491bf9c7d13cdb94426f1f2c9494a625317f51926` |
| `linux/arm64` manifest | `sha256:3d5188a1deb1b09699c02da47ce837724e4f83ef9de301b10ee3a6aee1182b66` |
| Selected amd64 config | `sha256:5b1035585ff33f5fecaad28e3bf8376e422445924253fa1d1e09b69b25f8e2ff` |

The image embeds version **3.16.17**, source revision
`ea5e16c65b9976adbb8eade120591a52a72278a6`, and app data format **2**. The selected deployed
reference uses the existing supported `terrarium-tracker` namespace; both namespace digests identify
the same verified image. This is not a project rename or a lift of any cutover hold.

Fresh source/target compatibility probes were read-only, format-2 compatible, migration-free and
pending-free. An initial apply refused **before consuming approval or writing the environment** when
the bound compatibility state hash advanced. Its plan and unused approval remain retained. Fresh
read-only probes agreed on the new hash; a new plan received independent security re-review before
approval and apply. No state hash, policy, gate or live data was edited to force acceptance.

The successful target-bound plan is
`d6fa2a6c3e9457d749fad8aed24875aeb6a3fa9604b5faeb51f0ea0ddb752982`, with implementation hash
`aab8f20afe02e8d94728a4a648e93deaf59f574bd2469698b6c5e23e0d75fae4` and retained independent
forward-review SHA-256 `70abeb719c4d49dbc88ec59dd44ffc244101e8f203cfe99b617f50a8d5983301`.
Apply and a separate `deploy verify` both returned **verified** for the exact index/manifest/config.
Live `/api/version` independently returned **3.16.17 / ea5e16c6 / format 2**; the app is healthy,
running as **10001:10001**, with **zero restarts** and bridge MTU **1280**. Only
`TERRARIUM_IMAGE_REF` changed: comparison against the retained environment preimage confirms all
other bytes are preserved, alongside the unchanged runtime envelope and all nine mount boundaries.

A fresh **post-apply read-only backward-compatibility probe** against source **3.16.15 / c893ee22**
passed, with its exact source image, private environment preimage and scoped review retained.
No rollback or additional runtime restart was performed. A rollback authorization is short-lived;
any later rollback still requires fresh observation-bound approval rather than reusing stale authority.

**Owner device acceptance is still required:** repeat the same 365-day report with all 11 sections
on the physical device; confirm early server-owned progress changes during acquisition, complete
saved output and exact Markdown download, no normal-use BUSY during ordinary concurrent browsing,
and preservation of the previous saved slot if a run fails. Do not induce failure by changing real
care data or retrying POST automatically. The measured synthetic 365/366-day saves and recovery
tests establish qualification, not the Owner's device result. **#983 remains open** for that result
and the separate Keeper AI concerns. Provider/AI, hardware, recovery, migration, authoritative-data
and unrelated operational holds are unchanged; the independent header **3.16.16** lane is preserved.

## 3.16.12 Reports correction deployed; Owner acceptance pending (#983, 2026-10-26)

Source PR **#1002** merged as `9aff5c11ef6cfb3d29368b2cc20ebfdcfccaa59d`, tree
`f68a0568127158b7dac261e3163ab4b24c9ae56a`, matching the independently reviewed, exact full-gate
candidate. It maps acquisition receipts to static copy, validates cursor dates even without first-run
range/timezone bounds, cooperatively yields during large report processing, keeps generating progress
below 100%, and adds the non-blocking version-only footer below `<main>`. Sync/async parity, dense
90-day synthetic processing, barrier mutation, fresh import ordering, and restored-cache paths are
covered. These tests do not prove the cause of the Owner's earlier live delay.

Reservation PR **#1003** merged as `73239adc376dacd6a4e3f769ae9d8f2f8184a89e`, tree
`c4c92f243d4e26dd09c8fd8f5da05992de8fcd88`, matching its separate exact full-gate candidate. Its
39-command receipt is run `787a55ee-87cc-433f-b379-a2acf416f8ad`, SHA-256
`e8e3b976293bd9ca339417e46d6b1f1df106155aca269a3c119582d4dc9b6085`. Both full gates included all
three blocking visual commands. Hosted source run `40261880904` executed zero steps because of GitHub
billing and remains **NOTPASS**. After that disclosure, the Owner explicitly authorized exact local
evidence for **3.16.12 only**; this is not a general hosted-CI waiver.

The official non-publishing amd64/arm64 OCI rehearsal passed; its disposable digest
`sha256:d6dff8e22a24f472d2ebc9f746b50be8eedb01994be10463daedbd665afc5d13` was never used for deployment.
Official dual-namespace publication and the parent's independent dual-image/metadata checks passed.
Both GHCR namespaces resolve to index
`sha256:47cc73cf699ba7d01d2c82ddc63ffd3b456736ff3de1c81a8129c9ff7db3e3c7`, with runnable children
amd64 `sha256:16f6aea65bb40267ddf41358690a5eebdfde866348e7c8cb771a9f630ceea6c1` and
arm64 `sha256:d93ef0026c273905acd9d55261081e1134908fc5183432c04bf0ab246a7a632e`, data format **2**.

Fresh technical preparation, captured live 3.16.11 baseline, seven-leaf pins derivation, evidence,
identity, and single-use admission controls were independently tested and reviewed. No prior approval,
seal, identity, journal, or environment backup was reused. The reviewed **23-file** manifest is
`9056ae5267cca3849719a145d077c7d4949fd24a5352df75f8eedc44b999489b`; fresh approval is
`9e9c29683167fa373e0d49dd1e12ae67b13ab800f6aec0b8d94d53267574d098` and consumed parent seal is
`13a9e01a8fa3a9d9b5ec9f9c9c27489cd0f2c45a1500d47edae09881b61e1031`. Admission rechecks all artifact
hashes, immutable anchor and seven-leaf derivation immediately before execution. A final-helper
synthetic pre-up SIGKILL rehearsal passed 3/3; it is not a live recovery qualification.

Under the Owner's fresh conditional app-only authority, the outer-locked dry-run passed with unchanged
environment bytes and an unconsumed seal. The single apply
`2026-10-26T04-20-52-634Z-13240cb58298f71b` then completed with `applied:true`, `health:true`, retained
evidence and released locks (report SHA-256
`13faeefad94b58bf2780c87f24cbd665f0d11b1afc3f6d6e2a2cd7e836059174`). Independent postchecks passed
**101/101**, zero failures (result SHA-256
`ba8572441ed6036dbbae0b52c5ab125e243153d39c4e1326dcc553f2a0706e6a`): live version/revision/digest and
format match, user is `10001:10001`, health is healthy with zero restarts, nine mounts and protected
fingerprints are preserved, one network remains at MTU **1280**, and all twelve checked shipped source
files match reserved Git blobs. A separate opaque byte comparison confirmed only
`TERRARIUM_IMAGE_REF` changed; all other environment bytes were preserved and no values were printed.
Rollback identity **3.16.11 / 2228db23 / format 2** and private transaction evidence remain retained.

Source and reservation branches were removed only after merged-ancestry proof. The unrelated dirty
primary checkout was preserved, not checked out, stashed, reset, or built. No live report or private
care/key/transcript was inspected, no provider call or Pi/hardware operation occurred, and no
backup/recovery activation or data/schema rewrite was performed. **#983 remains open** for the Owner's
affected-device reload, version-footer check, and 90-day Reports verification; deployment health is
not product acceptance. This evidence closeout requires its own review and exact gate before merge.

## Owner-rejected 3.16.11: acquisition progress and deployment version (#983, 2026-10-25)

The Owner rejected **3.16.11** after a 90-day Reports run remained indeterminate at 1m1s and 1m30s,
then jumped to 91% / “Calculating report…” at 1m59s. The deployment's health does not establish
product acceptance; issue **#983 remains open**. Code review identified two candidate contributors:
the browser's exact acquisition-action allowlist misses several emitted receipt forms, and large
post-fetch history/telemetry scans include synchronous work that can starve the 2-second read-only
progress poll. The live request was not instrumented, so these code paths do not by themselves prove
the cause of the Owner's timing.

The approved correction is in implementation: add bounded event-loop yields through report-path
post-fetch processing while preserving synchronous compatibility results; map known receipt actions
to static copy while showing dates only from validated `cursor_date`; and add a global app-shell footer
below `<main>` showing only the installation version from `/api/version`. The version API remains
install-wide, and failed/invalid reads leave the footer hidden. No report/care records, provider, Pi,
hardware, backup/recovery, or schema/data rewrite is involved.

Owner acceptance remains separate. Source validation, publication, and deployment each require their
own applicable review and exact gate; the prior 3.16.11 authority does not authorize a new release or
deployment. On 2026-10-25 the Owner explicitly selected **Authorize publish and deploy** for 3.16.12,
conditional on all required gates, independent reviews, rehearsal, and fresh target-bound safety
checks. This authorizes only the app image update, not Pi/hardware, private care/report/key/provider
access, backup/recovery activation, or data/schema changes; prior approvals and seals are not reused.
Keep **#983 open** until the Owner verifies the affected device and accepts the result.

## 3.16.11 guarded corrective delivery (#983, 2026-10-24)

Reservation PR #1000 merged as `26c2b2c165bab50489de41ac5e76bb65cb7478c0`, tree
`d97685bffe12083a81138501a60711b17a895966`, matching the exact **39/39** local-gated reservation
candidate (run `890796d0-f996-4476-929a-e88f4aaaf431`, receipt SHA-256
`1f7b5edae975ad5bce4c65dadc5e73edfe74e36263e2fccb710694ef3283ad71`). Its push-triggered hosted run
`40157526282` completed as **NOTPASS** with zero steps across all four jobs; no hosted pass or code
failure is inferred. The merged source and reservation branches were removed only after merged-ancestry
and clean-worktree verification, without touching unrelated primary-checkout work.

The official non-publishing amd64/arm64 OCI rehearsal passed for reserved source
`2228db231f48f205eea973aea8b0f495106f92e4`. Fresh publication of **3.16.11** then passed the official
dual-image and published-metadata checks, repeated independently by the parent. Both GHCR namespaces
resolve to index `sha256:9e7536f567bea71b59f2a310e4cbc618a56e401368cfb5216017db6426cd0a07`, with
runnable children amd64 `sha256:72b9724ad40c93eefc6d8bd7e41f218b08b1cb9f9f0e27de5a352dfd12fe6735`
and arm64 `sha256:0ed19564e86d76c68ba0b331ecac555892141dac0bdc21ec80015cdd9dd144c8`, data format **2**.
The rehearsal digest `sha256:cae386b004cafb76147b3fbdf21c3a2a287358685c0b9fbcbedba6d79c81e175` was
disposable only and never substituted for published identity.

New private preparation, live `3.16.10` baseline capture, pins, evidence, identity, security approval
and parent workflow seal were derived for `3.16.11`; no `3.16.10` approval, identity, seal, journal or
environment backup was copied. The first preparation test run failed one stale `3.16.10` regex while
the guard rejected with `3.16.11`; that failed log is retained separately, and the corrected suite
passes **257/257 with zero skips** under `umask 002` (including two live read-only checks).

Independent actual-target security review (`sec-1`) approved the 21-file manifest
`9e6182184469ec26b2e9bf0eb41b0376562e77350920c7fef96cbb60ebdbc843`, identity
`c00d901f423e0cf2ff3d2341963bde22ad9356861f227adade5ea30a3c3f8d92`, pins
`ec3cbac137ca58d7593a89fb730df0ecd151b10dfba6c8b1d13bdcb9e7550dea`, and baseline
`e12c96c8e4230437f7f328a52e5d056411fffc517bb16a1db8a4d9dadab5c314`, with exactly seven permitted pin
leaves changed against immutable anchor
`563b91e72f76e2e76553235a0f641763c728ffc7bafa9dfd880031435d0aaa68`. Fresh approval
`4b2003510378e373ead20e7244c895b6b9038ada5bcdedfc8c7c8b156f3b3cfc` and parent seal
`71ef297aab85f96abe67e19cf4befa7c36e762e7469ef4301d836a8462fe37cf` operate under the explicit Owner
guarded-deployment authority; review and seal alone grant no authority. Strict verification and all
21 reviewed file hashes were rechecked before sealing and again immediately before apply.

The outer-locked dry-run passed, then the single completion-owned apply (`2026-10-25T03-39-58-224Z-652635b86c8471a5`,
checked at `2026-10-25T03:40:10.212Z`, report SHA-256
`92c86e3df3c3ee544043d2cdfa141cb2aa70e9823e2151af893256826f6c4f11`) completed with `applied:true`,
`health:true`, `evidenceRetained:true` and `lockReleased:true`. The repeatable allowlisted postcheck
passed **83/83 checks with zero failures** (result SHA-256
`555177aeaa49c59758bcc6e4d84c4753cf7f63ee498c5c9475c9e145ca032cca`): live `/api/version` reports
**3.16.11 / 2228db23 / format 2**, container runs healthy with zero restarts as `10001:10001`, nine
mounts, matching mount/port/restart/protected fingerprints, and one network at MTU **1280**
(`ea7a49a694bb5377a86297b2758e137b14aaea240a74d9f431275a4ded518ba3`). All three shipped source files
hash-match reserved Git commit `2228db23`: `lib/media-thumbnail-worker.js`
(`961c6c876a7ff72b1bb2307db4f93e5e4b757e002f36bf29543263d22196a3ce`), `lib/source-ownership.js`
(`cc88af33586c9fc1d6edb661c6e93a76a6c159cce9a364c208c36a8a0f25b2eb`), and
`public/app/features/reports/recovery.js`
(`a3f57b970d9c5d960b978c3b767cb530418972fc3630102b23951773d89a9593`). Only the `TERRARIUM_IMAGE_REF`
line changed by the transaction's opaque byte comparison; no environment values were read or printed
by the postcheck. Rollback target **3.16.10 / 505928d4 / format 2** (`sha256:4c1e9fdca1f29ef0cc5bc353648c11ad0a08f203528a391cfb976cd3cf26c88f`)
remains locally retained with the mode-0600 backup and journal.

**Owner acceptance remains separate; issue #983 stays open.** The Owner's reported live cause remains
unclassified, and this closeout requires its own independent review and exact gate before merge. No
live report was generated or inspected; no private care/report/transcript/key access, provider call,
AI enablement, Pi/hardware/backup/recovery activation, or data/schema rewrite occurred.

## Owner-rejected 3.16.10: progress diagnosis in progress (#983, 2026-10-24)

The Owner rejected 3.16.10 after a 30-day Reports run remained at a dash at 1m0s and showed 80% / “Calculating” at 1m9s. The deployment remains healthy but is **not accepted**; issue #983 stays open. Neither health checks, image identity nor synthetic tests substitute for that acceptance.

An unmerged frontend correction now paints a current, validated generating receipt before an optional latest-report body settles. A loopback HTTP regression exercises the production request decoder, progress validation and DOM, including held/successful/failed latest bodies; it confirms saved-snapshot precedence, saved-only 100%, and that later polls still join the existing worker. Independent Oracle review approved this frontend phase. Focused tests passed 74/74, plus design, docs-size, project-docs and Markdown checks. This establishes first-paint priority only: while latest remains held, the same worker still delays subsequent progress reads.

The Owner’s reported cause remains **unclassified**. Numeric acquisition progress is preserved through the producer, record and DTO, so “percentage withheld until ledger seal” is disproved. The earlier timing profile used injected Pi history, excluded 30-day runs, and did not exercise a representative saved slot or independent client event loop. A dedicated `REPORT_V10_PROFILE=1` run (Jest coverage disabled and in-band) now passes through a real V9→V10 migration, the V10 authority group, canonical `selectedSource: 'server'` history, real diagnostic service/latest store, and loopback POST/progress routes. With four synthetic series at five-minute cadence, it seeded **73,728** events over 32 days and read **141,288 canonical rows across 143 pages** for the 30-day report. The independent worker observed **21/21** exact-scope/reportId progress reads under 2 seconds (maximum **1,309.2 ms**), first current receipt at **1,684.4 ms**, and maximum successful-receipt gap **2,309.3 ms**; there were **zero timeouts**. The profile recorded **292** V10 opens/closes and **292** each of `quick_check` and `foreign_key_check`. It observed acquisition/calculation phases and real cursors, generated a **147,733-byte** Markdown report with all eleven sections, and confirmed the exact latest slot/report ID plus terminal `saved` progress; generating receipts never reached 100%. A separate labeled sensitivity control injected one 2.5-second stall after a real V10 quick check and produced one sampler timeout. This shows the fixture can detect that controlled stall; it does **not** establish the Owner’s cause. The default coverage/four-worker suite logs timing without enforcing machine-dependent bounds and uses a 60-second sampler deadline; strict request/receipt bounds and the sensitivity control are opt-in. No failure was reproduced in the unforced synthetic profile, so no backend optimization or change is justified by this evidence.

Only a synthetic report and temporary synthetic V10 database were generated; no live or private report/care data, database, or credential was inspected, and no provider/Pi/hardware operation occurred. The first exact integrated gate ran all **39/39** manifest commands successfully but failed its final candidate-integrity comparison. Source and dependency digests stayed unchanged; the toolchain digest changed from `1e93d3d2` to `5d3cdf83`. During the run, **27** Python bytecode files and two `__pycache__` directories appeared in the prepared Venv. Oracle traced the likely writer to the media-thumbnail worker launching raw Venv Python with `-I` but without `-B`; `-I` ignores Python environment bytecode flags, while startup `.pth`/Pillow imports can write caches. The worker now passes `-B`, the source-ownership/argv contracts and raw test helpers match, and a no-pip Venv `.pth` regression proves isolated startup runs without generating `__pycache__`. The exact focused thumbnail/source-ownership suite passes **117/117** under `umask 002`; the verified toolchain digest stayed `5d3cdf83` before and after. This corrects the cache side effect but the full gate has not yet been rerun; the first run remains failed evidence, not acceptance. The candidate has not been committed, opened as a PR, merged, reserved for release or deployed. Owner acceptance and all existing operational holds remain separate.

### BW-C20 care-digest reconciliation (2026-10-24)

The next exact full-gate attempt passed **31 of 39** manifest commands before the Node command failed
11 assertions across three Blue Whale BW-C20 audit suites; browser and visual stages were not reached.
This was a stale source-bound contract pin, not a Reports or backup runtime failure. The BW-C20 care
executable inventory includes `lib/source-ownership.js`, so the reviewed `-B` invocation change
re-bound the care digests for v7–v11. Parent recomputation yielded all five updated care digests, and
a `HEAD`-byte control reproduced every prior digest. Exactly five `careContractDigest` literals and
five matching `baselineCareDigest` canaries changed; no other contract digest, version, selection,
reviewed hash, assertion, or tamper canary changed. The four focused disposition, weight-preference,
Keeper-binding and care-closure suites now pass **93/93** under `umask 002` with the prepared toolset.
Authorities enrolled against the prior source bytes fail closed; this binding refresh does not imply
migration, re-enrollment, or backup/recovery authorization. The failed gate remains failed evidence;
the subsequent exact-gate result is recorded below and does not relabel that failure.

### Exact integrated gate result (2026-10-24)

The exact `DESIGN_REVIEWED=1 npm run ci:all -- --force --scratch-parent "$HOME/.cache/gate-tmp"`
run passed **39/39** commands on staged candidate tree
`795b415e484e0c571a7e7424d194af984998e05e`, run
`69dd064a-125f-48a3-a599-46a10d4cfdd1`. Receipt SHA-256:
`75acedba36be4953de12e183a044785c8f83c1877fd118ac59d3909ad7040075`; toolchain digest
`5d3cdf835848845b5afe508415c596984d8200f4e7902b16cf61a49c599a70cb`; dependency digest
`1e6d88b5a3492bd44e4c6cc95de1f420cd57ed32e8583c3bb1ff156c768b10de`. The private receipt binds
that exact tree. This local source-validation pass does not establish live Reports behavior, Owner
acceptance, or deployment; #983 remains open and the prior failure evidence remains unchanged.

### Source PR #999 merged; 3.16.11 reservation candidate (2026-10-24)

Source PR #999 merged as
`2228db231f48f205eea973aea8b0f495106f92e4`; its tree
`01fc1125d4b49befca10ef698ddc12209a9c2081` exactly matches the final 39/39 local gate candidate.
That gate passed in run `f2a50793-3179-4979-9b52-f1028f61a86d` with receipt SHA-256
`70d018b7bf5fd73fb785fbf575d03abc10f543b1605233fc4d28c0bbda88ec39`. The push-triggered hosted
run `40152711457` completed as **NOTPASS**: all four jobs had zero steps and no logs were available;
the API did not expose a reason. No hosted pass or code-test failure is inferred from that
pre-execution result. The exact local gate remains the required source acceptance.

For the separate release-reservation PR, the official CLI dry-run confirmed version **3.16.11** was
absent from the ledger, `v3.16.11` was absent on origin, and both GHCR namespace tags were absent.
The explicit apply appended exactly one ledger entry for merged source `2228db231f48f205eea973aea8b0f495106f92e4`
at `2026-10-25T02:02:37.171Z` by `keeper-reports-983`; all preceding ledger bytes are unchanged.
The first exact gate on reservation tree `7e667c5b45c9d3a59967b3c0ef838e2e0c147e32` failed one Node
test: the frozen rename inventory counted 20 repository-URL occurrences in this tracker against the
expected 19, because the new section added a hyperlink. Only that redundant link was replaced with
plain PR text; inventory and test requirements are unchanged, and the failed run is retained as failed
evidence, not a pass. This reservation is present in the pending candidate, not yet merged, and no image has been published. Its independent review,
exact gate and PR merge remain pending before non-publishing multi-architecture rehearsal and
publication. Fresh target-bound review and guarded app-only deployment remain separate; no live or
private data, provider, Pi/hardware or backup/recovery operation occurred. #983 remains open.

## 3.16.10 guarded corrective delivery (#983, 2026-10-24)

The Owner's fresh **Proceed guarded deployment** decision covered source merge, a new release and
publication, and guarded app-only deployment after the required checks and actual-target review.
Source PR #996 merged as `505928d47c83c413412592317d7903996bb0ace5`, tree
`4419e0fcf3e5a012141837e1b20bcca90b33fe5b`. Reservation PR #997 merged as
`a9e455f4e5bb99edb8feda58b14f94862cb4655f`, tree `4142aff7541baa8f756b0f184f6cea5e5045c069`.
Both merged trees equal their independently reviewed, exact **39/39** local-gated candidates. Their
source/reservation branches were removed only after merged-ancestry verification; the same isolated
worktree is retained for this closeout, without touching unrelated primary-checkout source edits.

The official non-publishing amd64/arm64 OCI rehearsal passed. Fresh publication of **3.16.10** then
passed the official dual-image and metadata checks, repeated independently by the parent. Both
namespaces resolve to index `sha256:4c1e9fdca1f29ef0cc5bc353648c11ad0a08f203528a391cfb976cd3cf26c88f`;
the runnable children are amd64 `sha256:5ab019730026f5dfab66a365f8e7052cb1949b9aedb83796e0d53a2a09535a0b`
and arm64 `sha256:0ee8071c5fb093c697764451fa44ae90dffd0a6cf8948bf6df99c17f3cf0c62c`. Labels identify the
reserved source and data format **2**. The actual published index differs from the rehearsal index;
the rehearsal digest was never substituted for publication identity.

New private preparation, baseline, pins, evidence, identity, security approval and parent seal were
created for this target; no 3.16.9 authority/approval/identity/seal was reused. Final preparation tests
pass **257/257 with zero skips** under execution umask 002. Two preparation cases are live read-only,
not networkless. The first full preparation attempt failed only two stale version-regex assertions;
the intended guards rejected correctly. Test-only corrections, focused checks and the fresh full pass
are retained separately from that failed evidence.

Independent actual-target security review approved the exact 21-file manifest
`49e8d1460f8ac64ec1463218b6eae2075fd6bad8c7d5f17509cd08dff715580a`, identity
`3ba88ac183ca567ae150b7881bcfcbb48ad2bd98cef21d2d560f5fef829d560b`, and pins
`773d92d0d994f0d4c89a0a9bfb404651e7088908b6653347f9cde95e76542983`. Exactly seven permitted pin leaves
changed; every protected toolchain input stayed pinned. Fresh approval
`783692ab030f94f75e8f5e92213f6e84a63b9eb3110b847b9c7ff41026a8d279` and parent workflow seal
`c8d739b535ed6391c2e52e0c837834f9618c22080d0449d25f3d1cab9a841c87` bind those bytes under the explicit
Owner authority. Review and seal alone grant no authority. The parent rechecked all reviewed hashes
and the immutable predecessor-pin anchor before each required boundary; strict verification passed
before sealing and again before apply. The immutable target was locally pulled and its identity,
labels and format verified before application recreation.

The outer-locked dry-run passed, then the single completion-owned apply at
`2026-10-24T02:48:12.293Z` completed with `applied:true`, `health:true`, `evidenceRetained:true` and
`lockReleased:true`. The live version API reports **3.16.10 / 505928d4 / format 2**. Deployment metadata
records healthy, zero restarts, `10001:10001`, nine mounts, matching protected-boundary fingerprints
and one unchanged network. Only the image-selector environment-file line changed; unrelated bytes
were preserved by the reviewed opaque comparison, never exported or printed. The rollback target
remains the locally retained **3.16.9 / 2ce6b7c9 / format 2**, index
`sha256:00f2944ab972d09d3813c3dfc891fed01554f91681c615e14d803926c7ac446d`, with the private backup and
journal retained. No rollback or data restoration occurred. The namespace verifier's old-namespace
alias of the new digest is not a deployment rollback target.

The independent allowlisted postcheck passed **81 checks with zero failures**, and the parent
independently repeated all 81 successfully. Its metadata-only result hash is
`13924e74469ee9ef975ed577575c137ea5ef6b3c70550da2e4ef08a1f90b21b3`. It confirms live identity, health,
zero restarts, user, mounts, port/restart/protected fingerprints and the one network's MTU **1280**.
Both shipped corrective files hash-match the reserved source: telemetry
`1d8a032fc6cc91fe530c998323a3c346fbdac4d84d865768a430b58e4ec14841` and browser progress
`a11a86ff82cf2ca9529a7893334666a246ee78b6b5453546361b188f3c0d45a0`. The postcheck intentionally did
not read the private pre-deploy environment backup, so it does **not** independently prove byte
preservation; that remains enforced by the reviewed transaction's opaque comparison. This closeout
text requires its own independent review and exact gate before PR merge; source/reservation receipts
are not inherited as acceptance of new documentation.

Supplementary hosted source/reservation CI runs `40050735697` and `40053853821` were both refused
before execution by account payment/spending limits: all four jobs have zero steps and the GitHub
annotations confirm the refusal. Both remain **NOTPASS**, not hosted successes or gate waivers. The
repository's mandatory exact local gate remains enforced; no test, threshold, inventory or gate was
weakened to deliver the correction.

**Product acceptance is still unresolved; issue #983 remains open.** The Owner must check the affected
device's 30-day report, truthful latest/history labels, direct server percentage, real cursor and
elapsed time, saved-only 100%, background/resume recovery and exact download. The restored backend
15-second latest budget does not cap stale browser-visible 2% after unsuccessful delivery, and the
rejected live run's transport cause remains unclassified. No live report was generated or inspected
by agents. No provider call, private care/report/transcript/key inspection, AI enablement, unrelated
configuration/prompt/service change, Pi/hardware/backup/recovery activation or data/schema rewrite
was performed. All unrelated operational holds remain.

## 3.16.10 corrective release reservation (#996 source, 2026-10-24)

After the corrective source PR handoff, the Owner explicitly authorized its merge, a fresh release
and publication, and guarded app-only deployment after the required checks and fresh target-bound
review. This authority does not reuse the prior 3.16.9 target approval or lift unrelated holds.

Source PR #996 merged as `505928d47c83c413412592317d7903996bb0ace5`. Its merged tree is exactly
`4419e0fcf3e5a012141837e1b20bcca90b33fe5b`, matching the independently reviewed and exact-gated
corrective candidate. Fresh source requalification passed all **39/39 commands**, fingerprint
`36b7cae57f3c1e5f9539bcba3d2b5a5cbbfc6361a34f390c46408d77d81202db`, run
`97dd96f8-0523-4eda-9da2-8223b619fccd`. A prior receipt-reuse probe unexpectedly started a full rerun
under a different invocation environment and was interrupted by its outer timeout; that interruption
remains failed evidence, not a reused pass. The subsequent completion-owned exact run passed.

The supplementary post-merge hosted CI run `40050735697` failed before execution: all four jobs have
zero steps, and GitHub's annotation reports the account payment/spending-limit refusal. This is
**NOTPASS**, not a hosted success. No PR checks are configured for this repository; master was
independently confirmed unprotected, and the exact local 39-command policy remains the merge gate.

The parent positively established ledger uniqueness, absence of the matching origin Git tag, and
absence of the proposed image tag in both namespaces. This is stronger than treating the reservation
CLI's exit status as availability: its existing-tag path only warns. The official CLI dry-run then
passed, and one explicit apply appended **3.16.10**, bound to source
`505928d47c83c413412592317d7903996bb0ace5`, reserved at `2026-10-24T01:39:25.560Z` by `mv2sa`.
All preceding ledger bytes remain unchanged. The reservation candidate requires its own exact gate,
independent review and PR merge before non-publishing rehearsal and immutable image publication.

Allowlisted read-only live identity still reports 3.16.9, source `2ce6b7c9`, format 2, healthy with zero
restarts, user `10001:10001` and nine mounts. This is rollback/baseline metadata, not product acceptance.
The new private preparation contains only copied code/tests with unfinalized zero target placeholders;
no old approval, identity, seal, journal or environment snapshot was copied. Fresh actual-target
security review, approval/seal, strict locked dry-run/apply and independent postchecks remain required.
No new image has been published or deployed at this reservation checkpoint. Issue #983 remains open
for Owner/device/Pi/provider acceptance; no private care/report/transcript/key inspection, provider
call, AI enablement, unrelated config/prompt/service change, hardware/recovery activation or data/schema
rewrite is included. Only the app image/reference replacement is operationally authorized.

## Owner-rejected initial acquisition correction (#983, 2026-10-23)

This corrective milestone supersedes any interpretation of the earlier deployment-health records as
product acceptance; all historical release evidence below is retained unchanged. The Owner reported a
30-day report still at **2% after one minute**, then **80% / calculation at 1m16s**, and explicitly
rejected **3.16.9** as a passing solution. Issue **#983**
remains **open**, with failed acceptance recorded separately from deployment health and synthetic gates.

Source tracing identified a concrete omission: normal report latest acquisition called the sensors
service with fresh `noCache` semantics but without the existing **15-second report Pi timeout**.
Structured progress publishes 2% before this serial read and 5% before history starts. The corrective
call now passes that existing budget through the real sensors/Pi factories; timeout still produces
explicit **latest unavailable**, while historical evidence is acquired independently. Cache freshness,
transport/body ownership, ignored-abort and late-settlement handling are preserved; no outer race,
retry, concurrency change, percentage rescaling or generation-POST cancellation is added.

The browser now maps only exact allowlisted acquisition actions to static reviewed latest/history
copy. Real cursor metadata alone supplies the scan date; delayed latest text cannot replace confirmed
history work. Percentage and elapsed-time behavior are unchanged. Successful repeated 2% receipts,
failed/held delivery after one 2% receipt, and admission rejection have separate synthetic regressions.
No new visible warning/receipt-age threshold, diagnostic surface or artificial percentage motion is
introduced. Failed progress reads can still retain old confirmed work: the backend budget does **not**
bound stale browser-visible 2% or identify the rejected run's actual transport/delivery cause.

Focused parent validation passed **167 backend tests across eight suites**, plus **189 frontend tests
across four suites**. After review, the real-factory regression expanded from six to eight cases,
while all 31 new frontend cases remain. Backend evidence includes a missing-option red test before
implementation, fetch/body timeout boundaries,
ignored abort, late fulfillment/rejection, successful independent history and shutdown ownership.
Design, docs-size, architecture, size, frontend build and bundle checks pass. Independent Oracle Gate2
approved the five-path implementation with no material findings. Additional parent evidence passes
**49 tests across four suites** for the eight-case latest regression plus real history chunks,
reference containment, restored-cache fallback and source-attempt handling. The frozen synthetic
30-day complete model and Markdown hashes match pre-correction source `8c9bb42a` exactly; slow success
before the deadline preserves fresh captured readings and heater state. All **17 Reports progress
browser smoke cases** pass against the isolated synthetic server. Final integrated review and the
exact candidate gate are mandatory before PR handoff, with final receipts recorded in the corrective
PR rather than inherited from 3.16.9; none establishes live acceptance.

The initial corrective exact-gate run failed the frozen rename inventory because this new section
duplicated an already-retained issue URL. Only the redundant new hyperlink was removed; existing
issue links, historical release records and all inventory/test requirements remain unchanged. That
failed run is retained as failed evidence; it does not qualify the candidate or its skipped late gates.

Only the explicitly authorized isolated correction worktree is used; unrelated primary-checkout work
is not touched. No private care/report/transcript/key inspection, provider call, AI enablement,
configuration/prompt/service change, Pi/hardware/recovery activation or data/schema rewriting occurred.
Any later publish/deploy needs fresh source/ledger/actual-target review and the guarded app-only chain
under actual user authority; prior 3.16.9 target approval is not reusable. Owner/device/Pi/provider
acceptance remains separate and unproven.

## 3.16.9 guarded delivery closeout (#983, 2026-10-23)

This section supersedes the historical pending reservation/qualification status recorded below; that
original text is preserved verbatim as durable history.

The parent observed the actual guarded app-only deployment at `2026-10-23T03:33Z` to target **3.16.9**
from source `2ce6b7c98d93e1310003a12715f7c9301cee3de6`, index
`sha256:00f2944ab972d09d3813c3dfc891fed01554f91681c615e14d803926c7ac446d`, data format **2**.
Published children are amd64 `sha256:7546749be27b4c86afb221c5c78b2e1bfe1a24c11e537f7b8571878c9796a4a1`
and arm64 `sha256:ffed54708035e91d09706897900c9084b7bd335b586ad2009519579fe14bef88`. Both GHCR
namespaces and platform metadata were verified and the rehearsal passed. Publication Oracle Gate 2
returned APPROVE, which is not deployment authority.

Source PR #993 merged as `2ce6b7c98d93e1310003a12715f7c9301cee3de6`; reservation PR #994 merged as
`2118d41bf1974c0b5635efb14f986ee81ea737cf` with tree
`95a0fc85ed9605d8ae01106efbe1cbf6fac09613`. The exact local gate passed **39/39** with receipt
`33cb894de645eb6b3c4bfaca232ee905dce0c15cfc1c492f32bdcd6b793d6a6b` and log
`591dde816e89157e20055e2f979aadc35d2e8b9cde483ab543cf22dc4a51e7c3`. Hosted run `39886362265`
was refused before any step by the account billing limit, so it is **NOTPASS**, not a hosted pass.

Fresh target-bound security review (sec-1) returned APPROVE conditioned on parent tests; all
conditions were satisfied: parent **257/257** tests with zero skips, **10/10** independent
verification tests, and reviewed hashes unchanged with no synthetic residue. Identity
`645c2628a19c40356503c2e11d73b3f77dea32c7ef1112ed99e704185c8fa094`, approval
`5f15709921ffef2410f28c78087fda8842096e80b145c25e710037f2bd9cb9a9`, and the parent seal
`a520a9f7119d684d92b6dc2c40c5f3de0c579d4ca926d3328c58873c243138d7` operate under the existing
Owner app-only authority; review itself grants no authority. The strict reviewed-hash/preflight chain
passed before locked dry-run and again before apply; the transaction reported `applied:true`,
`health:true`, `evidenceRetained:true`, and `lockReleased:true`.

Independent postcheck `7eee79844778bb74b2fca5f5d288763e80600d9f67248fe7d3e05ef9c96ca54e` passed
target/API/source/format, reporting healthy with zero restarts, `10001:10001`, and nine mounts. Mount,
port and restart-policy fingerprints match the preserved baseline and the stable network fingerprint
is unchanged; there is one network at MTU **1280**. All **19** changed shipped `lib/`/`public/` files
hash-match the reserved source, and the opaque environment comparison shows only the
`TERRARIUM_IMAGE_REF` line changed with all unrelated bytes preserved; no values were printed. The
rollback image remains locally inspectable at **3.16.8** / source
`4b161aabb1e1fd8d59202b3c1e18a196036a8c32` / index
`sha256:004d4390aae1d08b434a3be0fb680dc2ce956346e9b68a2eb9488dfc8575b039` / format **2**, with the
private mode-0600 backup and journals retained. No rollback rehearsal occurred.

This closeout record requires its own exact local gate and independent Oracle review before PR
merge; it does not inherit acceptance from the reservation tree. Primary `master` fast-forward and
merged-lane cleanup must preserve the seven unrelated tracked and four untracked changes captured
before closeout. No forced cleanup or replacement of unrelated work is authorized.

**Owner handoff — issue #983 must remain open.** Owner checks are separate: reload and generate the
14-/90-day reports; confirm factual elapsed time, monotone direct server percentage, silent passive
read retention and saved-only visible 100%; then on the affected device verify keyboard recovery,
background/resume and the exact download. Keeper validation v4/prompt v6 require the Owner
compatibility test of the exact saved key/model after cooldown, with explicit enablement only after
success, and reported presets, follow-ups and same-finding citations within actual quota/headroom.
No provider call, key or private report inspection, or AI enablement occurred, and real
Pi/device/provider acceptance remains unproven. All unrelated operational holds remain unchanged.

Nonblocking follow-ups: a separate hardening change for mutable-tag metadata verification, and future
cleanup of test temporary directories.

## 3.16.9 release reservation (#993 source, 2026-10-22)

Source PR [#993](https://github.com/mv2sa/terrarium-tracker/pull/993) merged as
`2ce6b7c98d93e1310003a12715f7c9301cee3de6`; its tree matches the gated source tree from
`6c70cf0c5bc8789d324c4bba508453289f7680b1`, and source branch/worktree cleanup was completed only
after merged-ancestry and clean-worktree verification.

The official release-ledger CLI dry-run verified 3.16.9 was unreserved and that the matching Git tag
and both GHCR namespace tags were absent. One explicit `--apply` appended exactly one entry for
version **3.16.9**, source revision `2ce6b7c98d93e1310003a12715f7c9301cee3de6`, reserved at
`2026-10-22T21:45:59.043Z` by `mv2sa`. No image was published. The reservation branch still needs
its own gate, independent review and PR merge before image publication/deployment. Issue #983 remains
open for owner-controlled acceptance.

## 3.16.8 Reports progress and citation follow-up (#983, 2026-10-22)

The Owner-approved follow-up preserves the idle 14-day/90-day calibrated estimate but replaces
active remaining-time claims with factual elapsed time. Reports display the validated cumulative
server percentage directly and monotonically; passive progress-read failures silently retain the
last confirmed phase, percentage and cursor. Only a matching durable save shows 100%, visibly before
the progress panel hides. The existing 0–80/80–92/92–99 phase bands remain unchanged. Saved report
bytes, authorization, scope/identity, read-only single-flight checks, no duplicate/aborted POST and
manual saved-report recovery are preserved.

An injected synthetic Pi history reader exercises the real SensorsService, structured telemetry,
report route, progress GET and durable report store without live data or network calls. With four
probes at 90 days, 15-minute cadence took about 3.0s end-to-end and observed a ~383ms maximum progress
GET; at one-minute cadence the report saved in ~37.8s with a ~1.19s maximum successful GET, zero
2-second GET timeouts after calculation and comparison-row yields, and 0–80/80–92/92–99 progress.
A 14-day/one-minute run completed in ~7.3s with a ~181ms maximum GET. Before the yield changes the
90-day dense case recorded five GET timeouts and a ~4.7s uninterrupted calculation/comparison span.
CPU profiling identified repeated metric parsing, timezone-boundary and lineage work; it did not
reproduce the Owner's 3:12/12-second live split or establish the deployment history source.

The synthetic Keeper regression confirms that an exact scalar token may add its validated pinned
evidence ID only to the finding containing it; unknown declarations/tokens, unsupported quantities,
units and indices, and top-level citation scope remain closed. The validation contract advanced to
v4 and prompt provenance to v6; old receipts require the Owner-controlled compatibility test and
explicit enablement. No provider call, private-response inspection/capture, key access or AI
enablement occurred.

| Workstream | State | Evidence / remaining boundary |
| --- | --- | --- |
| Reports loading UI | Implemented / focused checks pass | Reports Vitest 216/216, browser smoke 24/24, build/bundle/design checks pass; exact integrated gate and independent review remain. |
| Synthetic responsiveness profile | Implemented / focused checks pass | Real-factory Pi path only, injected zero-latency data; 14d/90d and 1-minute 90d cases pass after yields. Canonical server source and live deployment timing remain unclassified. |
| Same-finding citation normalization | Implemented / focused checks pass | 195 targeted Keeper tests pass; actual Owner rejection remains uninspected and unclassified. |
| Integrated review, gate and delivery | Source PR #993 merged; reservation pending | Source gate/reviews pass; 3.16.9 is reserved for the merged source and awaits its own gate, review and PR merge. |
| Owner/device/provider acceptance | Separate / pending | #983 remains open; physical-device and real-provider checks are Owner-controlled. |

The first exact `ci:all -- --force` attempt stopped before validation because the candidate was not
staged. After staging the complete candidate, the exact run passed **926 suites / 16,461 tests** but
failed strict backend branch coverage at **99.99%** and the dead-code ratchet (three newly unused
exports); the integrated review also found stale active-ETA examples in `/style-guide`. No baseline or
threshold was changed. The exports are removed, both scalar-inventory branches are covered, and
`/style-guide` now shows waiting, elapsed and saved-only completion states. Its focused visual suite
passes **13/13** with the dead-code, design, HTML-drift and whitespace checks passing. The corrected
staged candidate then passed `DESIGN_REVIEWED=1 npm run ci:all -- --force`: **926 Node suites / 16,463
tests passed**, **1,063 Python tests** passed, all **266 smoke cases** and **95 blocking visual cases**
passed, along with strict backend coverage and the dead-code, design, docs, architecture and bundle
gates. Independent integrated and security reviews approve. Source PR #993 later merged with a tree
matching the gated source; the 3.16.9 reservation and remaining release boundaries are recorded above.
Image publication, deployment and owner/device/provider acceptance remain pending.

## Post-3.16.7 progress and quantity feedback (2026-10-21)

The Owner reported substantial 14-/90-day progress stalls, unhelpful unavailable-status warnings,
internal row-count copy, and a Keeper quantity rejection. The Owner approved three user-facing
phases (history 0–80%, calculation 80–92%, assembly/save 92–99%, durable save 100%), a real date
cursor, bounded initial-query activity, a sustained-failure warning threshold and approximate
remaining-time estimates based on observed ranges (14d about 30–45s; 90d about 3–4m). These are
estimates rather than promises or measurement coverage. No duplicate report POST or pre-save 100%
claim is allowed. The Keeper AI collapsed Settings card was 26px taller than sibling disclosures;
the dedicated fix normalizes the collapsed height to 68px while retaining a tested 44px hit area.

Read-only recon confirms the default Pi V5 history endpoint is an unpaginated JSON array ordered by
lexicographic local-ISO timestamps with exact half-open `[start,end)` bounds; it exposes no cursor,
and the Node client lacked a timeout. The canonical server source already supplies an actual page
cursor. The client polled progress only for failure recovery, not during a healthy POST. Backend
work is therefore constrained to truthful progress from the existing canonical cursor or bounded
adjacent local-midnight Pi range chunks with preserved boundary semantics; no fabricated cursor or
incomplete history may be presented as done. Status polling must be read-only and single-flight;
brief misses retain last status and only sustained failure produces a warning.

The screenshot's `quantity/UNSUPPORTED_QUANTITY` code alone cannot identify the rejected claim and
the response remains private. Parent synthetic producer tests reproduced one false rejection: a
clamped window's trusted `effective_days` was visible in evidence but absent from the closed scalar
map. It is now annotated only on trusted producer window paths, with mismatched values still
rejected. Other unknown numeric claims remain fail-closed; no provider/key/private report inspection
or provider calls occurred.

Three non-overlapping lanes own Reports backend progress, Reports UI polling/copy/estimates and
Keeper Settings visual state; quantity grounding is a separate synthetic fix. Parent owns the
shared progress API contract, integration, tests/reviews/gates, docs and delivery. Existing request,
save, authorization, retry/uncertainty, animal-data, hardware/schema/recovery and AI activation
holds remain unchanged. No real report/database/Pi data or provider state was inspected. The prior
Keeper/Reliability worktree was removed after merge; the primary recovery edits/artwork remain safe.

Parent verified a follow-up percentage defect in the first chunk implementation: each chunk event
was supplying chunk-local bounds to the date-ratio calculation. A synthetic 90-day range therefore
reported 79% after its first three-day chunk. The current lone backend writer is correcting progress
against the whole requested civil-date range, including aligned enclosure/reference chunks; no
unverified ETA or fake cursor is being accepted. A duplicate backend attempt was explicitly cancelled
and is terminal; its partial work was retained for the single owner to reconcile. Frontend ETA
copy also awaits the final backend cursor contract. No exact gate for this work has passed.

Parent verification of the two completed sublanes: the collapsed-card test reports 68px matching
peer disclosures at 320/390/1280 with a 44px hit target, and expanded content is unchanged; focused
Vitest (2) and responsive visual (6) checks pass. The Keeper quantity regression now annotates the
real `effective_days` value only on trusted producer window paths. The exact synthetic five-day claim
is accepted while six days remain rejected; all **787 Keeper tests** and focused 100% backend
coverage pass. The source still never observes an actual private rejected response, so any other
`UNSUPPORTED_QUANTITY` may remain a legitimate model-output rejection. Reports backend and UI lanes
remain active on disjoint paths pending exact focused and integrated acceptance.

GitHub tracking issue: [#877](https://github.com/mv2sa/terrarium-tracker/issues/877)

## Reports progress integration review (2026-10-21)

The final whole-range correction now calculates chunk progress against the full selected civil-date
range, not each local chunk. A synthetic 90-day scan advances from 5% after the first three-day
chunk to 80% only at full-range completion. Enclosure/reference reads proceed together per chunk;
reference failure discards its partial rows but retains all enclosure data and keeps progress
monotone. Focused progress/chunk tests pass **62/62**; the broader core Reports suite passes
**199/11 suites**, adjacent progress/recovery/latest suites **309/22**, and the final Reports browser
smoke **24/24**. Architecture, complexity, size, documentation-budget and project-index checks pass;
the only size warnings are existing over-cap files, including `lib/services/sensors.js` (965 lines).

The first independent integrated review approved the core chunk, saved-only completion, polling
identity, and Keeper grounding/accordion behavior, but requested two corrections before approval:
align the feature contract with the approved three-phase/date-cursor/approximate-ETA behavior, and
preserve the normal 10-second budget when a manual or latest-inclusive recovery check runs during a
pending generation POST (only background progress-only checks may use 2 seconds). The feature
contract is corrected in this candidate; the manual-check deadline fix and regression are still in
progress. A low-priority limitation remains: before a saved snapshot provides the installation
timezone, a first-run report cannot date-bound cursor refinement, so it retains the calibrated
countdown and eventually says “Still working…” rather than inferring a range. No exact integrated
gate, merge or delivery has passed for this follow-up; no live/private data or provider was accessed.

The review corrections are now parent-verified. The Reports contract states the three public phases,
real whole-range civil-date cursor, saved-only 100%, approximate remaining-time behavior, waiting
meter, 15-second outage threshold and read-only/single-flight recovery rules. A manual or
latest-inclusive recovery check now retains the 10-second deadline during an in-flight POST; only
background progress-only checks use 2 seconds, and an upgraded worker extends its existing deadline
without opening another request. The exact five-file Reports Vitest suite passes **224/224**; the
integrated Reports smoke passes **24/24** after this correction; frontend build and bundle checks
pass. The Pi chunk regressions were split into a separate **557-line** suite, restoring the preexisting
fallback suite to **417 lines**; both files remain below the soft cap and the split acceptance passes
**62/62**. Independent delta re-review and the exact full gate are still required before PR/merge.

The independent delta re-review is now approved: both required corrections are verified, the feature
contract and index match the candidate, and the test split preserves all cases. The first-run
timezone/date-bound refinement remains a low-impact follow-up; real Pi load, physical Android
behavior and actual provider qualification remain unclaimed. Only the exact integrated full gate is
pending before the source PR; release reservation/publication and guarded image-only deployment are
subsequent authorized milestones, not yet complete.

The first exact `npm run ci:all -- --force` attempt did not pass: all **925/925** Node suites and
**16,453** tests passed, but the strict backend branch aggregate was **99.98%** because the new
progress-enabled internal Pi-client timeout path lacked direct coverage. A synthetic injected-client
regression now exercises both local timeout calls. The next exact run reached **99.99%** and isolated
one newly added default-parameter branch in `loadPiWindow`; the function's only internal call always
supplies its options object, so the unnecessary default was removed rather than weakening coverage.
The final focused Pi/progress tests pass **63/63**, and a targeted `sensors.js` coverage probe no
longer reports line 610. These two failed full-gate attempts remain failed evidence, not acceptance;
the exact integrated full gate is being rerun on the corrected candidate.

The third exact full-gate attempt confirmed `sensors.js` at 100% but still stopped on the backend
aggregate at **99.99%**: the strict civil-date parser had uncovered invalid-calendar and
non-string-bound fallback branches in `report-work-pipeline.js`. Deterministic regression cases now
prove both cases preserve the existing timestamp fallback. The expanded focused Reports/backend set
passes **311/311** across 23 suites, and its targeted coverage map exercises all **270/270** branches
in `report-work-pipeline.js`. The one-line internal-default removal is independently approved.
These are focused checks, not full acceptance; the corrected staged candidate still needs the exact
integrated gate before merge.

The fourth exact attempt passed all **925 Node suites / 16,455 tests** and both backend/expanded
coverage policies. It still failed full acceptance because the parent omitted the required
`DESIGN_REVIEWED=1` assertion, so structure failed and later gates were not admitted. This is an
orchestration error, not a waived gate or a product failure. The parent confirmed the unchanged
cross-cutting design guide, feature contract, guide examples and reviewed visual assets, then passed
the full diagnostic structure and lint stages with that assertion. A fresh exact integrated run is
required with the explicit reviewed-design assertion; no code or threshold was changed for it.

The reviewed-design exact run passed Node coverage and the early gates, then failed **two of 266
smoke cases** in the older Overview idle-navigation suite. Those assertions required navigation to
abort generation POSTs, contradicting the approved detach-without-abort contract already covered by
the Reports suite. All other **264 smoke cases** and the Arcadia/Evergreen browser commands passed;
the failed run is not full acceptance. A test-only correction is preserving stale success/error,
guard-release, single-attempt POST and exact-download assertions while checking the intended
transport boundary. No production behavior is being changed to satisfy an obsolete expectation.

The corrected Overview idle suite passes **11/11** in the parent run and has independent approval:
the Reports-owned guard clears on exit, while the separate fetch/reload guard remains until the
un-aborted POST settles; all guards then clear. Stale success/error and exact active-download
assertions are preserved. Two newly added GET-signal checks were removed on review because they
were tautological; the existing held-progress-GET Vitest regression remains the cancellation proof.
The smoke changes are test-only; all three blocking visual commands are being preflighted before a
fresh exact integrated run.

All three blocking visual commands passed the parent preflight without baseline updates:
**80 standard**, **2 Arcadia** and **13 Evergreen** tests. The Overview idle smoke suite passed
**11/11** again after removing the misleading GET assertions. This closes the known focused
verification gaps, not the exact-candidate gate: the final staged source/test/documentation tree is
being qualified again with the reviewed-design assertion before any commit or release.

## 3.16.8 qualified source and release reservation (2026-10-22)

[Source PR #990](https://github.com/mv2sa/terrarium-tracker/pull/990) merged as
`4b161aabb1e1fd8d59202b3c1e18a196036a8c32`; its tree exactly matches qualified tree
`acc8f18ff15479c698783ae46704892457cad1ea` from head
`57c9de875e64facc7f1f1e09513c022451b8ed91`. All **39 exact local commands** passed, including
strict backend/expanded coverage, **266 smoke cases** and **95 blocking visual cases**. The official
coordinator verified receipt reuse after commit. Receipt SHA-256:
`521d9be2289ddb1f53b5339b06172ce4e10306e881dcbae5eb3ef7c4a4e74d65`; full-gate log SHA-256:
`4ab45ac909dc831c6ef5de5bd850437ee748e4547dad0000cdff1a74abf06ee2`. Earlier failed runs remain
failed evidence. Independent integrated, corrective, quantity and accordion reviews are approved.

The source-bound [hosted CI run](https://github.com/mv2sa/terrarium-tracker/actions/runs/39737758041)
was refused before execution: all four jobs contain zero steps, and the annotation explicitly cites
account payment/spending limits. It is not a hosted pass or a code-test failure. Remote `master`
remains unprotected with no PR checks; no applicable protected check was bypassed. Local exact
acceptance remains mandatory under repository policy, and hosted billing remains an external limit.

The primary checkout was fast-forwarded to the verified source merge while preserving its unrelated
recovery changes and artwork. The proven-merged source branch was deleted locally/remotely; the
isolated worktree continues on the reservation branch. Official dry-run and apply verified both
version tags absent and appended exactly one **3.16.8** reservation for the actual merged source,
preserving all previous ledger bytes. This reservation still needs independent review and exact
qualification before merge/publication. Live remains **3.16.7**, application format **2**.

| Milestone | State | Evidence / next boundary |
| --- | --- | --- |
| PF-01 Truthful progress and Keeper corrections | Merged | Three public phases, whole-range real date cursor, approximate ETA, bounded polling/manual recovery, accordion and trusted-window quantity regressions. |
| PF-02 Independent review and source qualification | Complete | Scoped reviews approved; all 39 commands passed; source merge tree equals the qualified tree. |
| PF-03 Reservation and immutable publication | Complete | Reviewed/gated reservation #991 merged; both published namespaces and platform identities independently verified. |
| PF-04 Guarded image-only delivery and cleanup | Delivered / closeout | Fresh baseline, target-bound security approval/seal, locked dry-run/apply and independent postchecks pass; gated closeout and clean-lane removal remain. |
| PF-05 Owner verification | Separate / pending | Keep issue #983 open; physical-device progress/ETA and actual-provider reliability are not established by synthetic tests or deployment. |

Private preparation derives a new image-only draft from the prior reviewed lineage without modifying
old evidence, live configuration or data. No final identity/approval/seal is reused. Publication,
fresh target-bound security approval and the existing Owner app-only authority must precede apply;
deployment does not constitute Owner acceptance. No private provider/report/key inspection, remote
model request, AI enablement, schema/data rewrite or unrelated hardware/recovery activation occurred.

## 3.16.8 publication, guarded delivery and Owner handoff (2026-10-22)

[Reservation PR #991](https://github.com/mv2sa/terrarium-tracker/pull/991) merged as
`62078070bfd24f6116abee6b2cbbe7c6a68411c6`, matching qualified tree
`5293dc07e842477481c05b57562401b28131fb5a` from head
`6b9bba7cc9cfe7e5daabcef59fd0146c2b2b4d9f`. Its **39 exact commands**, **266 smoke cases** and
all **95 blocking visuals** passed, and the official coordinator verified receipt reuse. Receipt
SHA-256 `bdcb93f3270294acdb3aef948c3067220f99f096e5bb2158b0befeacd609fd8b`; log SHA-256
`80891d0c43b86b0281e394192cd2ae5a6a54397a28e50b6156d4d1fcca4dcd56`. Its source-bound
[hosted run](https://github.com/mv2sa/terrarium-tracker/actions/runs/39742854917) was also refused by
the explicit account-billing limit before execution, not a hosted pass.

The normal publisher built the reserved application source `4b161aab`, not the dirty primary
checkout. Parent independently verified `ghcr.io/mv2sa/terrarium-tracker` and the Gaia namespace:

- Version **3.16.8**, revision `4b161aabb1e1fd8d59202b3c1e18a196036a8c32`, application format **2**.
- Index `sha256:004d4390aae1d08b434a3be0fb680dc2ce956346e9b68a2eb9488dfc8575b039`.
- amd64 `sha256:098f2549cab4ea396e454607d27398807f35c6878397b4484c73350ff9b5f45b`.
- arm64 `sha256:932a5c3b59eac9a3a872775929d7d82d7abe4dc91ae5d6422035ecd01053c9ee`.

The new private rollout retained the old evidence/rollback lineage. Parent reran all **257** tests
with **zero skips**, strict fresh 18-field baseline agreement, and the exact seven allowed pin-leaf
changes. Final independent target-bound security review approved the actual helper, envelope, pins,
baseline and identity hashes. Identity SHA-256:
`1623f9ad04527750b36dce79091106c9b039a4847c5a24c3e65cf45c0795a0d0`. Only after terminal review
approval did the parent record a new process seal under the existing Owner app-only objective;
review output itself granted no authority. Unchanged reviewed hashes, strict preflight and the seal
chain passed immediately before locked dry-run and again before apply. The transaction changed only
the immutable image-reference line and recreated the app; its evidence and locks settled cleanly.

Independent parent postchecks confirm the actual target digest is running **healthy**, with **zero
restarts**, user **10001:10001**, **nine mounts**, and **one network at MTU 1280**. Mount, port and
restart-policy fingerprints match the fresh baseline; all **17 changed shipped source files** match
the reserved Git source. An opaque byte comparison confirms only the image-reference line changed
and all unrelated environment bytes are preserved. Raw environment values were never displayed or
retained in the verification record. Postcheck SHA-256:
`5dc40e37db893c48d54d6e75395c639ecb9a8823bcf703aa85b6dc5b5e6bc2e6`.

Rollback **3.16.7 / `6fd2aee181ab6516d22f96a317b5000e7430960a` / index
`sha256:d32107f2eadb090d5bfd2ecc7e397f6100ff7a15cc240ed6da84d6fa93b67590`**, format 2, remains
available with the private mode-0600 pre-deploy environment backup and journals. No rollback rehearsal,
schema downgrade, data restoration, provider call, private key/report inspection, automatic AI
enablement, hardware/recovery/backup activation or other held operation occurred. Primary `master`
is current with unrelated recovery edits/artwork preserved. Both proven-merged branches are deleted
locally/remotely; the clean closeout lane is removed without force only after review, exact gate and
merge. The reviewed scripts do not consume the process seal; parent workflow enforces that record.

**Owner checks remain separate; issue #983 stays open:** reload, generate the reported 14-/90-day
ranges, check the actual date cursor/three phases and approximate remaining time, then on the affected
device check keyboard recovery, background/resume, saved snapshot and complete exact download. Check
the normalized Keeper Settings disclosure and the reported presets/supporting facts using existing
matching validation; this release does not request a redundant test. Other unsupported quantities
still reject. Report static diagnostic/validation-state codes and usage only, not keys, private
report values, raw rejected responses or transcripts. Deployment and synthetic tests do not establish
physical-device, real-Pi performance or actual-provider acceptance.

Two separately scoped follow-ups remain non-blocking: first-run reports lack installation-timezone
bounds until a saved snapshot is known, so their calibrated countdown is not date-refined; the
test-only shared rollout fixture should be hash-pinned or privately copied in a future rollout.
Neither authorizes unrelated implementation or changes to the current production/operational holds.

## Post-3.16.6 validation, token and progress recurrence

The Owner reports another required saved-model test despite no intentional settings change,
question turns hitting the input-token limit, and excessive progress explanations. The corrective
scope is matching-receipt persistence, bounded request overhead with unchanged grounding safeguards,
short ordinary status copy, and stronger range-based waiting activity: 3 days 60%, 7 days 50%,
14 days 45%, 30 days 40%, decreasing for longer ranges. The Owner subsequently chose the selected
model's advertised input capacity instead of the application's fixed 16,000-token ceiling, with
the daily request cap unchanged and larger per-request inputs explicitly acknowledged. These are waiting-display targets, not
fabricated measured coverage or elapsed-time predictions; completion still requires a saved report.

The Owner chose an isolated worktree, preserving unrelated primary-checkout recovery edits/artwork.
Designer owns Reports UI/tests and related style-guide examples; backend discovery is read-only
until the validation/token cause and acceptance path are established. Parent owns integration,
contracts, final validation and delivery. Controlled toolset preparation owns only private worktree
metadata/dependencies. No private key/report/transcript inspection, provider compatibility call,
automatic AI enablement or unrelated operational/configuration change is authorized.

Evidence must distinguish identical saved-model validation surviving reopen/restart/editorial changes
from legitimate key/model/grounding incompatibility, and initial/follow-up request budgets must be
tested against assembled synthetic producer requests. Progress tests cover each requested range,
actual server-work handoff, cancellation/re-entry, keyboard recovery and saved-only completion.
Real-model/token qualification remains separately Owner-controlled; mocks do not prove it.

Parent reproduced the existing pre-clear receipt behavior and request-history growth with synthetic
fixtures; neither proves which live failure the Owner encountered. The 3.16.6 compatibility-v3
migration intentionally required one test, but editorial/input-budget/UI changes must not require
another. The corrected receipt/history candidate passed 759 Keeper tests with 100% focused backend
coverage before the model-capacity extension. It retains validation through sizing/transport failure,
keeps admitted retests disabled, preserves identical-key saves, and sends a separate bounded recent
conversation window without deleting the visible transcript or changing pinned evidence.

Reports runtime passed 204 focused frontend tests, 22 browser journeys, build/bundle checks and
the initial ten-case style-guide run. Independent review found two unsynchronized style-guide strings;
their correction and exact three-image refresh are being validated. The expanded Reports smoke
file is being split mechanically, retaining every case rather than accepting a new size warning.
The controlled toolset and twenty real synthetic-thumbnail tests are parent-verified. No failed,
blocked baseline or mocked provider measurement is represented as full-gate or Owner acceptance.

The completed model-capacity and final receipt-classifier candidate passes all **777 Keeper tests**
and 100% focused backend coverage in the parent run. A closed Google HTTP credential/model rejection
(401/403/404) invalidates a matching receipt in either phase; generic application authorization and
count parsing/transport/quota errors do not. Fresh actor/key/model/configuration/restore fences win
over stale completion. The selected cached model limit is used for sizing, generation usage checks,
Settings and prepared-review limits; the former 16,000 value is only the catalog eligibility floor.
Daily request accounting, one count plus one generation, output limits and compatibility v3 remain
unchanged. Initial and follow-up over-cap tests use synthetic provider counts, not actual qualification.

Independent backend review found two must-fix edge cases: an identical-key save with no usable
revision must take the normal revision-creation path, and preparation must re-resolve model capacity
after its asynchronous report read so a catalog refresh cannot publish a stale limit. Both are being
corrected without receipt invalidation merely for a capability change. The earlier fixed recent-turn
window was proposed under the former 16,000 cap; after the Owner chose model-supported capacity,
parent and advisor superseded it in favor of preserving all bounded committed redacted conversation
history. No older-model memory is silently removed and no extra provider count is introduced.

Parent verified the final backend correction with **779 passing Keeper tests** and 100% focused
coverage, lint, architecture, complexity and dead-code checks. Missing key revisions are repaired
only by explicit key-save operations; post-await catalog reductions/removal are reflected before
preparation can publish a context. Full committed conversation reaches the provider through all ten
follow-ups; failed sends append nothing, and oversized inputs still stop at the true model ceiling
without another sizing call. The temporary two-exchange helper is removed, including its staged
artifact. Final independent correction review remains required before full-gate acceptance.

Both mechanical UI/smoke splits are independently reviewed with all original assertions/cases
retained: Keeper review 681/227 lines (107 cases), Reports workspace/progress 267/412 lines (22
cases). Parent complete focused UI runs retain 297 Keeper and 204 Reports cases. A final static
Keeper guide example is being synchronized to the model-capacity display; no capture bounds or
pixel thresholds are changed.

Final independent backend correction review approved the actual source and reproduced both edge-case
fixes, stale-completion fences and full-history continuity: eleven exact count/generation pairs,
twenty-two synthetic dispatches/ledger charges, no hidden history trimming, no extra count and no
automatic enablement. Parent matched the reviewed hashes and reran all 69 correction cases. Final
guide/assertion review approved the model-capacity example; all three Keeper cases pass with their
original, byte-identical baselines because the changed disclosure text is hidden until opened and
guarded by exact assertions. Reports baselines remain the reviewed refreshed versions. All scoped
reviews are reconciled; the audited staged candidate still requires exact full-gate acceptance.

The Owner subsequently explicitly removed the separate ten-follow-up ceiling: questions may
continue within daily provider request quota, actual model input capacity and the existing
context-byte/expiration bounds. Status, preparation and turn metadata use explicit JSON `null`
for the absent independent follow-up cap; UI captions show the notes choice, not a remaining count
or an "unlimited" claim. Legacy server zero remains recognizable. Full committed history, one count
plus one generation, actual quotas, output cap, authorization and restore fences remain enforced.
Parent verified **785 backend cases with 100% focused coverage**, **362 Keeper frontend cases**,
**20 Keeper browser cases** and the paired null protocol. Scoped amendment review independently
exercised 25 follow-ups through the production client with injected HTTP responses and exact
dispatch/ledger accounting; no actual private provider qualification occurred.

The first exact run on tree `c5aaeaf2d34f378900fc3d2b5062305b467d42db` failed four neutral-theme
screenshots; it is not acceptance. The same four failures reproduced in focused execution while
all contrast, token, focus and relative-layout assertions passed. Immutable original and changed
guide measurements proved a 1/16px capture-origin phase shift after the intentional Reports copy
change, not a neutral-component redesign. The spec reuses the unchanged capture-origin helper
at the original measured phase, preserving subject markup, all computed styles, dimensions,
visible relative geometry and focus, and restoring preceding spacing afterward. No neutral
baseline, tolerance, mask or capture bound changed. Independent review approved the correction;
parent's combined neutral/style-guide check passes **15/15** without updates. A fresh exact run
of the amended candidate remains required; the prior failed run remains retained evidence.

The final Reports runtime, feature contract, exact guide copy and all three fresh Reports PNGs have
independent code/static-visual approval. Keeper capacity/question/request-limit feedback and the
mechanical smoke split are independently approved; parent checks retain 297 Keeper frontend cases,
204 Reports frontend cases and 22 Reports browser journeys. All newly split smoke files are below
800 lines. Final backend review is in progress; exact integrated qualification, merge and deployment
have not yet happened for this correction. Existing matching validation must survive the update.

| Milestone | State | Evidence |
| --- | --- | --- |
| KP-01 Recurrence and decisions | Complete | Synthetic receipt/history probes; Owner chose range-based activity and model-supported input capacity with request caps unchanged. |
| KP-02 Implementation and focused checks | Complete | 785 Keeper cases/100% focused coverage; frontend/browser/visual evidence, null-cap protocol and below-budget splits. |
| KP-03 Independent review and exact qualification | Source complete | All amended scopes approved; corrected exact run passes all 39 commands and merge tree matches the gated tree. |
| KP-04 Guarded app-only delivery and cleanup | Delivered / closeout | Reviewed image-only apply and independent postchecks complete; gated closeout and clean-lane removal remain. |
| KP-05 Owner/provider acceptance | Separate / held | No private key/provider qualification or physical-device acceptance claimed; no automatic AI enablement. |

### KP-03 qualified source merge and 3.16.7 reservation

[Source PR #987](https://github.com/mv2sa/terrarium-tracker/pull/987) merged as
`6fd2aee181ab6516d22f96a317b5000e7430960a`, exactly the qualified tree
`b959320cd86ab66d7b80ef1550b07d02763ac8bb` from head
`3f515299fe34ed8f9d34d93958d7e21e1c497818`. All **39 exact local commands** passed, including
**264 smoke cases** and all blocking visual suites. The official coordinator verified receipt reuse.
Receipt SHA-256: `dda8904acafdc955410e4dee21b804cfb568f9668a8dc2c26e22aeff0f8d3c48`;
full-gate log SHA-256: `e59323a482912bf71068f5710102f98648fc347e036eada3537fb5e20c9ffeac`.
Earlier visual and preflight failures remain failed evidence, not retroactive passes.

Parent verified the actual merge tree and fast-forwarded primary `master` while preserving unrelated
recovery edits/artwork. The proven-merged source branch is deleted locally/remotely; the external
worktree continues on the reservation branch, with no forced removal or loss of user work.
Official reservation dry-run and apply confirmed both 3.16.7 registry tags were absent and appended
exactly one ledger row for the actual merged source above, preserving every prior ledger byte.

The reservation requires its own independent review and exact gate before merge/publication.
Live remains 3.16.6 until guarded apply. Application format stays 2; no provider/key inspection,
private model test, automatic enablement, schema/data rewrite or unrelated hardware/recovery/backup
operation occurred. This update retains compatibility v3, so a matching saved-model receipt does
not require another test. Owner/provider and physical-device acceptance remain separate.

### KP-04 verified publication and guarded preparation

[Reservation PR #988](https://github.com/mv2sa/terrarium-tracker/pull/988) merged as
`fa43e76c24ca9e2592325b819f365b2e37e0da8e`, exactly the reviewed and gated tree
`fab48767155bfe1f4dd0d49382ce23b3352f2041` from head
`69e9aeadb1152769a46aa1ac21244d20b8378ab8`. All **39 exact commands** passed and the official
coordinator verified receipt reuse. Receipt SHA-256:
`340fa28b54b3d6bffd52b006059ee897b5439248b75b9f8bd652acfc1f70f8d3`; log SHA-256:
`4d9f5360c5ae302d9df70bdb47853edf44545fac3183dc5bfbdba1686c728566`.

Normal publication built only the reserved source `6fd2aee1`, not the dirty primary checkout.
Parent independently verified both `ghcr.io/mv2sa/terrarium-tracker` and
`ghcr.io/mv2sa/gaia-terrarium-tracker`, platform parity and source/version/format labels:

- Version **3.16.7**, source `6fd2aee181ab6516d22f96a317b5000e7430960a`, application format **2**.
- Index `sha256:d32107f2eadb090d5bfd2ecc7e397f6100ff7a15cc240ed6da84d6fa93b67590`.
- amd64 `sha256:f7a0636ec5035e8f88f9218ace7df85ce5062651d1c68416437e2fdfbccb2d8b`.
- arm64 `sha256:93ba1106525e2ef937a7a532b1f39ff7e8fc84433056bddaf4e5fcc4955a223b`.

The reviewed image-only preparation is derived in a new private directory, with prior delivery
evidence/lineage preserved. Parent verified all **257 networkless rollout tests**, private permissions,
strict fresh 18-field baseline agreement, exactly seven allowed pin-leaf changes and non-zero target
agreement. Hash-bound unsigned identity is
`e1950190a7b88e18b5d572fbee9f9f673788e32485af67dce670587371fb5a66`; helper
`cd307df11ed795452dce32e6e74c71c85ac09b66c6dfdbca1dd3c2bc149f81ad`; envelope
`0712442347279c1baf2dfcd658692a38496a57022231b45b3f93e1630d3a2a81`; pins
`54835ac8ba85b9976162c1696e9a8d614d73faf2183c482bf246d5f93fe4352e`.
Independent target-bound security review approved the exact hashes and actual 3.16.7 target only.
Parent recorded the process seal under the existing Owner app-only authorization after terminal
approval; strict baseline/pin/evidence checks and the exact identity hash passed immediately before
locked dry-run and apply. The transaction changed only the immutable image reference and recreated
the app. No private model qualification, AI enablement or unrelated operation was authorized by the
review itself. Deployment is verified below, not Owner/provider acceptance.

### KP-04 independent delivery verification and closeout

Parent post-apply verification, independent of the apply helper, confirms **3.16.7**, source
`6fd2aee181ab6516d22f96a317b5000e7430960a`, index
`sha256:d32107f2eadb090d5bfd2ecc7e397f6100ff7a15cc240ed6da84d6fa93b67590`, format **2**.
The canonical app is healthy with **zero restarts**, user **10001:10001**, **nine mounts** and
**one network at MTU 1280**. Mount, port and restart-policy fingerprints match the fresh baseline.
All **22 selected shipped production/guard/style files** match the actual reserved Git source.
An opaque environment comparison proved that exactly one image-reference line changed and every
unrelated byte was preserved. No raw environment or credential was displayed. Private transaction
and deployment journals, postchecks, security approval, process seal and mode-0600 pre-deploy
environment backup remain retained outside the worktree.

**Rollback:** 3.16.6 / `a4767dd9a80432a6c0261361b6b6f4838f8ff0ff` /
`sha256:239ad795419e9461fc016200aaad52e14deb9da4ff0e0eec835ab5c5a427340f`, same application
format 2. No schema downgrade, data restoration, hardware/recovery activation or private provider
call occurred. Primary `master` is current with unrelated recovery edits/artwork preserved. Proven
merged source/reservation branches were removed locally/remotely; the remaining clean closeout
lane is removed without force only after its independent review, exact gate and merge.

**Owner acceptance remains separate; no redundant model test is requested by this release:**

1. Reload the app. Confirm saved key/model choices and a previously matching compatibility-v3
   validation remain available. Ordinary reopen, identical-key save and this update must not force
   a new test. A different key/model or an actual compatibility rejection still requires one.
2. Check the reported presets and longer same-snapshot follow-ups within the actual remaining
   provider-request quota/model capacity. There is no independent ten-question ceiling; each
   remote count and generation still consumes a provider request. Inspect important supporting facts.
3. On the affected physical device, check short status copy, range-based waiting motion, no backward
   handoff to server work, keyboard **Check saved report**, background/resume and exact download.
4. Report only static diagnostic/validation-state references and usage counts, never keys, rejected
   raw model responses, private report values or transcripts. Agents have not qualified a real
   provider or enabled AI; healthy deployment, mocks and screenshots do not establish those checks.

The first exact visual failure and later preflight formatting/generated-artifact failure remain
failed evidence. Source and reservation later passed all 39 exact commands without skipped gates,
new ignores, weakened contrast/pixel thresholds or budget changes. Neutral-theme source/baselines
are unchanged; only verified capture-origin normalization corrected their rendering phase.
Unavailable five-minute host-watchdog coverage remains disclosed; no polling loop, recurring root,
host/client fork, model reorder or unrelated configuration change was substituted.

## Recurring Keeper and Reports reliability correction (2026-10-21)

Tracking issue: [#983](https://github.com/mv2sa/terrarium-tracker/issues/983).

The Owner approved implementation, verification, independent review, necessary PRs and merges,
documentation, app-only milestone deployment and safe cleanup for the latest release feedback.
The parent remains the integration and final-validation owner. An external worktree based on
`a5449139` preserves unrelated recovery edits and artwork in the primary checkout.

**Observable outcomes:** matching setup survives reopening/restart and unrelated changes; genuine
compatibility changes explain the required test beside enablement; success says only **Keeper AI
enabled.** Background report observation never steals keyboard activation of **Check saved report**.
Initial report waits show honest bounded activity, and actual work supplies cumulative progress.
Useful preset answers and follow-ups resolve typed, explicitly cited saved facts without requiring
the model to reproduce floating-point literals or weakening unsupported-claim checks.

**Scope and holds:** no provider calls, private key/state/report/transcript inspection, automatic
AI activation, hardware or recovery activation, schema migration, history rewriting, new retention
or unrelated operational changes. Actual-model synthetic qualification needs separate Owner
authorization; production/provider and physical-device acceptance are not established by mocks,
coverage, screenshots or deployment health. Any genuinely changed grounding contract requires one
explicitly explained compatibility test; editorial/UI changes alone must not invalidate a receipt.

**Ownership:** designer `ses_ea2fd19bfffez7jwuhsl3vbIkS` owns Keeper setup and Reports browser
interactions/tests; fixer `ses_ea2b4a905ffefZ5Z56KLbPSC7c` owns the bounded timezone-cache
optimization/tests; fixer `ses_ea2ab079bffeJ32EHCkrRR5SQj` owns Keeper typed grounding,
validation compatibility and backend tests. Independent frontend reviewer
`ses_ea2b4a847ffeLyP3HfnKzlO1v1` owns read-only review, not implementation. The Owner stopped
the initial oracle task; it remains stopped. Parent owns shared contracts, documentation,
integration, exact gates, delivery and cleanup; no parallel writer shares an owned source path.
Private rollout draft fixer `ses_ea2a92c9bffeC7h5kb88pmwSqK` owns only new private preparation
artifacts based on the previously reviewed image-only path. Final target identity, independent
security review, exact gates, source merge and immutable publication must precede any apply.

**Evidence and returning-offender analysis:** parent independently passed 264 tests in five UI
suites, frontend build/bundle and all 36 focused browser journeys. Independent review subsequently
found a re-entry failure notice hidden inside a hidden progress container; correction and regression
evidence are required before approval. The prior tracker explicitly documented the polling keyboard
race but only synchronized its test; this correction exercises activation across the real timer
boundary instead. The adjacent pre-existing acknowledgement-reset-on-focus race is a scoped
follow-up, not silently included in this slice.

Parent independently passed 96 unchanged report/timezone baseline tests. Synthetic 30-day,
one-minute, four-probe profiling reproduced timezone formatter cache thrash: 20.530 seconds total
and 6.622 seconds maximum event-loop lag; an in-memory prototype gave 5.669 seconds and 1.534
seconds with identical complete report content except the save timestamp. Production optimization
initially passed focused tests and 100% module coverage, but parent edge probes exposed a valid
maximum-date regression; remediation remains required. These measurements do not establish the
exact live one-minute/1% failure. An acquisition-index improvement requires schema migration and
stays held; no database changes are included.

**Remediation checkpoint:** parent inspected the re-entry correction and independently passed 175
tests in three UI suites, build/bundle and 20 Reports browser journeys. Passive failed/malformed
progress/latest reads now retain visible static uncertainty feedback and keyboard recovery.
Independent UI re-review is running. Parent independently verified the timezone correction with
57 tests and 100% coverage on all module axes, including restored numeric coercion and valid
TimeClip bounds. The final synthetic report took 6.033 seconds with 1.676 seconds maximum lag;
complete report parity holds against the retained prototype except the save timestamp. Independent
timezone review `ses_ea2a3f90affeZJxk7gnDFGrfe7` is read-only. These remain focused evidence,
not full-gate, production performance or Owner acceptance.

Independent UI re-review confirmed the re-entry visibility fix but rejected repeated-outage
behavior: identical passive failures rewrote the live region every retry, and a successful progress
read followed by a failed latest read hid/showed the notice again. The designer is correcting
idempotent publication and full-check-success clearance with multiple-cycle regressions; passing
single-failure tests does not establish stable outage behavior or real screen-reader acceptance.

Parent independently verified the outage correction with 178 tests, build/bundle and all 20 Reports
browser journeys; repeated failures now write/show the passive notice once and clear it only after
a complete valid check or manual takeover. Final independent UI re-review is pending. Independent
timezone review approved the exact corrected module after 57 focused tests and extensive synthetic
Intl comparisons across supported timezones. Its limits include future timezone-data assumptions,
sparse-throughput trade-offs and one tested engine; it does not establish live performance.

Final independent UI review approved the corrected source; parent verified the reviewed recovery,
progress and shell hashes and reran all 121 focused recovery/error cases. A test-only split is
preserving every case while bringing the 910-line latest-snapshot suite below the soft cap; it does
not alter the approved production UI. Production JavaScript lint passed; repository policy ignores
these test files in ESLint, so ignored-file warnings are not claimed as test lint coverage.

The test-only split is parent-verified: 54 existing latest-snapshot and 14 new interaction cases
remain 68 tests, with all four Reports suites still passing 178 tests. Files are 589 and 370 lines;
the production UI hashes remain approved. Private rollout draft preparation is parent-verified:
15 files have mode 0600 beneath private mode-0700 directories; syntax, draft checks and all 251
networkless tests pass. Required final identity is absent, so strict verification fails closed as
expected rather than conferring deployment readiness. Exactly seven permitted pin leaves changed.
Independent preparation security review `ses_ea2935e2fffeAaxU40iJm7Rqzp` is read-only; final
target-bound review remains required after actual source merge and immutable publication.

Independent security review approved preparation only. Finalization must explicitly reject all-zero
target revisions/digests in helper, envelope and strict verifier and verify their mutual target
agreement; no placeholder identity or dry-run result establishes readiness. The inherited helper
processes full container configuration transiently for opaque invariants, including environment
values; no raw environment is displayed or retained. Private evidence wording is being corrected
to reflect that distinction and the actual metadata-only baseline capture. Strict final verification,
actual evidence binding and new target-bound security approval remain mandatory before apply.

Parent inspected the corrected private evidence, verified unchanged helper/envelope/pin hashes,
and reran draft verification plus all 13 preparation tests successfully. The verifier's only code
change is accurate unsigned-identity output copy; strict verification still refuses missing identity.
The required non-zero target guards and cross-target agreement tests are explicitly queued for
atomic final binding once the merged source and published digest exist. Nothing was deployed.

**Grounding checkpoint:** parent inspected the shared scalar inventory, rendering, projection and
compatibility artifacts and independently passed all 703 Keeper tests in 35 suites, with 100% on
all focused backend coverage axes, architecture and complexity. The production-shaped preset
fixtures remain hand-authored provider responses, not actual-model reliability proof. Parent
counterexamples then established two must-fix defects despite those passing checks: a valid hourly
reference sentence was rejected before expansion, and a malformed nested reference was accepted
with an unexpanded marker. Independent grounding reviewer `ses_ea289ecd0ffeqa5e7yx0cqREfw` is
read-only; correction waits for its terminal findings so no reviewer observes an overlapping writer.
Two newly oversized Keeper UI test files are being split without altering approved production UI.

Independent grounding review requested changes on six material boundaries; parent reproduced the
findings: duplicated hourly inventory dropped six previously retained profiles, valid hourly
references failed, attached units/digits bypassed raw-equivalent checks, malformed nested/extra
markers escaped, abbreviated labels were ambiguous, and prompt/version provenance drifted.
Correction now owns inline scalar annotations in the original JSON hierarchy, bounded transient
inventory derivation, strict reference boundaries, matching hourly tuples, singular version
definitions and prompt v5 provenance. Parent preserves the approved separate compatibility identity
rather than reinstating retests for every editorial prompt change; semantic contract changes must
advance compatibility explicitly. Seeded tests, supported-unit rendering and both literal/reference
producer journeys are required. General natural-language entailment remains unproved. The older
raw letter-prefixed-number guard gap is a separate follow-up, not silently included here.

The grounding correction stopped on a provider quota error after partial edits. Parent preserved
the work, confirmed the native retained session was idle, inspected artifacts and ran the focused
acceptance: 19 failed / 6 passed, including an incomplete scalar-export/validator interface and
tests still assuming retained inventory metadata. Supported retained-session recovery started a
new generation with unchanged scope and acceptance commands; no model order, configuration,
cooldown, host/client code or private-data authority changed. UI copy clarification proceeds
independently after static visual inspection found an unnecessarily duplicated prerequisite/error.

Parent inspected the copy-only clarification and passed 95 Settings tests, build/bundle and five
browser journeys. The error now names the failed enable action and required model test while
persistent help and exact enabled-success copy remain unchanged. Scoped independent delta review
and static screenshot re-inspection are pending; no physical-device/screen-reader pass is claimed.

Independent UI delta review approved the clarified copy/guard/test hashes. Parent verified the
three changed production source hashes and reran 95 Settings tests; static re-inspection found the
206-by-342 error crop readable without clipping/overlap. This crop does not prove whole-page
placement, physical touch or screen-reader behavior; broader browser evidence remains separate.
One-off merge preflight confirms remote `master` is still `a5449139` and reports unprotected.
The rulesets endpoint is unavailable under the repository subscription, not a newly granted waiver.
Baseline hosted CI run `39544404016` failed with all four jobs at zero steps; its annotation explicitly
identifies billing/spending-limit refusal. It is not a code-test failure or hosted pass. The exact
local full gate remains mandatory, and any newly applicable protected checks must still be honored.

The recovered grounding candidate passed parent-run 717 tests and focused 100% coverage. Parent
restored the oversized-record fixture's exact two-fact assertion, verified old/new 19-fact ID parity
with all six hourly profiles at 30,501 prompt bytes, and reproduced valid hourly acceptance plus
boundary/marker rejections. Independent re-review confirmed the original six corrections but found
three new false rejections: lost hourly window/count/duration fields, mixed literal/reference lines,
and ASCII-hyphen ranges. Those require producer-pool parity and mixed-prose regressions before
approval. Actual provider token counting remains Owner-controlled, not simulated proof.

Parent independently reproduced the style-guide desktop failure at 31,601px versus its old
31,600px finite bound. The reviewed enablement example is retained without cropping or lowered
assertions; desktop headroom is now 34,800px (~10.1%), with mobile/tablet bounds unchanged.
Designer final baseline validation is running. This is measured artifact headroom under repository
policy, not a quality/coverage waiver. Controlled thumbnail-worker prewarming passed 20 real
synthetic-image tests; legitimate interpreter bytecode changed the captured toolchain digest to
`bc1cb11453cb2f243c89b89d196d08b37a3db923a652459dc619ac7d5914fa3d`, preserving all bytes
and dependency identity without exclusions. Full integrated qualification remains owed.

The host flagged an ambiguous completion origin on the active grounding lane. A single native
status check confirmed it busy; source ownership remains reserved, with no replacement writer,
progress-prompt replay or provider-order change. Unavailable periodic watchdog coverage is not
claimed to be repaired by this check.

Parent verified the final producer-compatibility correction with 730 Keeper tests and focused
100% backend coverage. All four formerly rejected producer-window/count/duration sentences,
mixed literal/reference hourly lines and hyphen ranges now pass; prior boundary and tuple negatives
remain enforced. The 19-fact/six-profile parity fixture still has zero omissions. Actual provider
token qualification is held; assembled-request and 16,001-token pre-generation rejection tests are
networkless evidence only. The untracked 1,463-line grounding test corpus was not included by the
tracked-file size checker and is being split without changing production code or dropping cases.
Final grounding review follows that split rather than accepting a mid-write test artifact.

All 10 style-guide visual tests pass in the parent run. Independent code/capture-budget review and
static visual inspection approved the exact style-guide and three full Keeper baseline hashes;
preceding pixels and tight heading/unrelated baselines remain unchanged. Source routing now points
to the shipped optional on-demand Keeper review rather than describing it as merely proposed.
Feature contracts record prompt v5, reference syntax/boundaries, compatibility classification,
whole-fact omission limits and the unproved natural-language interpretation boundaries.

The grounding corpus split is parent-verified: 50 cases remain across 390/557/453-line suites and
a 98-line shared helper; all 730 existing Keeper tests and focused coverage were preserved. Final
independent grounding review approved the backend/tests/feature contract and reproduced trusted
number/unit/date/clock/name/tuple parity across eight producer-shaped facts. Parent then closed
its bounded unsupported-unit follow-up: references with unknown recorded units now reject before
display instead of silently rendering bare numbers. Three new negative cases plus clarified ISO
prompt wording pass all 733 Keeper tests with 100% focused coverage and source lint; the small
delta has independent review pending. No real provider/key/report qualification was performed.

The final unit-guard/prompt delta is independently approved. Parent matched the reviewed source
hashes and reran all 70 delta cases; the complete focused Keeper corpus remains 733 passing tests
with 100% coverage and source lint. Unknown-unit references now fail closed, while recorded
known units, counts, date/clock ranges and hourly tuples remain valid. No implementation writer
remains active. Exact staged-candidate qualification is the next gate, not already established.

The working dependency link now selects this worktree's independently verified controlled
toolset rather than borrowed dependencies. Earlier focused evidence remains diagnostic; exact
integrated `npm run ci:all` acceptance must bind the staged final candidate and controlled inputs.

Exact-candidate preflight audited and staged 52 in-scope files. The staged design, project/docs,
size and complexity checks pass, including all newly tracked test/helper files. Knip then identified
six unused extraction exports with an empty baseline; a bounded mechanical cleanup is removing
only unused exports/imports/helpers, preserving test cases and runtime guards. No baseline or gate
exception is authorized. The full release gate has not yet run and no source was pushed or deployed.

Parent reconciled the mechanical export cleanup: helper/guard bodies are unchanged, private unit
tests now use the public extractor API, all 733 Keeper cases retain 100% focused coverage, all 20
Keeper browser journeys pass, and Knip reports zero findings with its zero-entry baseline intact.
The final scoped candidate is being re-staged for its first exact integrated full-gate run; earlier
focused checks remain diagnostic and cannot substitute for that receipt.

The first exact full gate failed on candidate tree `67664b12364db239a209ae7599f60f4268906ed6`:
the new issue link made the frozen retained-internal repository URL count 10 rather than 9.
The Node corpus completed with 16,377 passing cases and that one inventory failure; later browser/
visual stages did not establish acceptance. Parent changed only that manifest row's exact count
and rationale, preserving its `retained_internal` classification and every rename/operational hold.
The EV-04 checker and all 48 focused rename tests pass with 151 files / 179 manifest entries /
399 unique occurrences. This is not full-gate success; the corrected integrated candidate requires
a fresh exact run before source commit/push/merge or deployment.

**Validation preparation:** this worktree's controlled toolset prepared successfully and parent
independently resolved 39,574 fingerprinted files / 2,167,085,421 bytes. Dependency digest:
`1e6d88b5a3492bd44e4c6cc95de1f420cd57ed32e8583c3bb1ff156c768b10de`.
Borrowed dependencies support focused diagnostics only, never exact integrated acceptance.

| Milestone | State | Required evidence / next step |
| --- | --- | --- |
| KR-01 Reproduce and baseline | Networkless complete | Synthetic timing and producer counterexamples established; actual-model qualification stays held. |
| KR-02 UI and report responsiveness | Focused / reviewed | Parent checks and independent UI/timezone approvals; exact integrated qualification still owed. |
| KR-03 Typed grounding and setup continuity | Focused / reviewed | 733 passing focused cases, producer/receipt parity and independent final/delta approvals. |
| KR-04 Integrated qualification | Source complete | All 39 exact local commands pass; independent approvals and merged-tree equality verified. |
| KR-05 Merge and app-only deployment | Complete | Source/reservation merged; immutable dual image and reviewed image-only apply independently verified. |
| KR-06 Documentation and safe cleanup | Closeout | Evidence retained; source/reservation branches removed; clean closeout lane removal follows its gated merge. |
| KR-07 Owner/provider acceptance | Separate / held | Owner-authorized synthetic model qualification and physical-device checks. |

**Monitoring limit:** completion hooks work; exposed tools cannot establish a five-minute host
watchdog. No recurring root sessions, monitor agents, polling/sleep loops or host/client changes
substitute for that unavailable coverage.

### KR-04 source merge and 3.16.6 reservation

[Source PR #984](https://github.com/mv2sa/terrarium-tracker/pull/984) merged as
`a4767dd9a80432a6c0261361b6b6f4838f8ff0ff`, exactly the qualified source tree
`7f8a59cc4a267260ffafb78b92be20a8575e8c5f` from commit `72ec7eb96f0a52488b9edb4134f6e81fc649c14e`.
The parent exact run passed all **39 commands**, including 255 smoke journeys, all browser suites
and all three blocking visual suites. The official coordinator independently verified receipt reuse.
Receipt SHA-256: `7570242b25287bee9a0c6736749a3b90338420a7c8ef6e46695099c93e346afd`;
log SHA-256: `6e86baa47a62ee838168b82260ae7e3ba4ef6e03354d583256f7b1c46143bddc`.
The earlier failed run remains failed evidence. Hosted billing refusal is not a hosted pass or
local waiver, and any applicable protected checks remain mandatory.

Every local source author/committer uses the prescribed command-scoped identity. Parent verified
the merge tree, fast-forwarded primary `master` without disturbing unrelated recovery edits/artwork,
and removed the proven-merged source branch locally/remotely. The external worktree continues on
the reservation branch; no dirty worktree or unmerged user branch was removed.

Official reservation dry-run verified both namespaces had no 3.16.6 tag. Apply appended exactly
one ledger entry for the actual merged source above, preserving every prior ledger byte. This
reservation candidate still requires independent review, its exact full gate and merge before
normal dual-image publication. Live baseline remains 3.16.5; source merge is not deployment or
Owner/provider acceptance. Final non-zero target binding, strict verification, security approval,
image-only apply, revision/health/rollback evidence and gated closeout/cleanup remain owed.

### KR-05 verified 3.16.6 deployment and closeout

[Reservation PR #985](https://github.com/mv2sa/terrarium-tracker/pull/985) merged as
`1daefd70957dc0ecedde9ee1543901aa04149ca0`, exactly gated tree
`e5fe11aedff30d1085b86da23254b44c84b90682` from commit `03c159ef59b70d944246fa73121844da34822538`.
Independent reservation review and all **39 exact local commands** pass. Receipt SHA-256:
`50b5c41d0f0ec289c4fe5325237d76afaf5482a07d22a723fa023e1f777f4800`; log SHA-256:
`eec7362425ab174065153727cc857cd678cd64903256ddff906c799e05b41d48`.

Normal publication built only the reserved merged application source `a4767dd9`, not the dirty
primary checkout. Parent independently verified both `ghcr.io/mv2sa/terrarium-tracker` and
`ghcr.io/mv2sa/gaia-terrarium-tracker`, platform parity and source/version/data-format labels:

- Version **3.16.6**, application source `a4767dd9a80432a6c0261361b6b6f4838f8ff0ff`, format **2**.
- Index `sha256:239ad795419e9461fc016200aaad52e14deb9da4ff0e0eec835ab5c5a427340f`.
- amd64 `sha256:15756102febc27c8826a4ec42e92e9aa1001a046f7fb63074176d397b1d998b9`.
- arm64 `sha256:29206975e51fe7c89cfebdc72a7fdc1063ff6ceeded0fb02633932b504d9010f`.

Parent independently verified strict finalization and all **257 networkless rollout tests**. Final
security review approved only the actual target and hashes; zero placeholders now reject before
network/mutation and helper/envelope/identity targets must agree. Exactly seven allowed pin leaves
changed; lock, compose, checker, binary and YAML pins stayed fixed. Hash-bound unsigned identity
`45262d5008b14bd55aff5aca8d43dfefc472ff993b1107dfda9bea9d98c956ce`, helper
`7d1497678c0406686c55fe55dc86f0853c5ee4250853c52863a3f9ac18d64364`, envelope
`06261d340c8ed7320f63fd569c04af276fcf6d0b8af75792bc52472355c11487`, and pins
`6cb53a2098446ff31cae12f8addfc1ca5fa4d17d69edf08295338decab3094be` remain retained privately.
The parent recorded the execution seal from the actual Owner app-only authority after the terminal
security approval. Strict live preflight and the exact identity hash passed immediately before
locked dry-run/apply; the helper changed only the immutable image reference and recreated the app.

**Independent post-apply verification:** public version/source/format match; canonical container is
healthy with zero restarts, user `10001:10001`, nine mounts and one network at MTU **1280**.
Mount, port and restart-policy fingerprints equal the fresh pre-apply baseline. All **19 selected
shipped source files** match the actual reserved Git source. Opaque environment comparison verified
one image-reference line replacement and every unrelated byte preserved; no raw environment or
credential was displayed. Private deployment and transaction journals, pre/post evidence and
mode-0600 environment backup remain retained.

**Rollback:** 3.16.5 / `ef1c6bc0087da7ae1d70acc1daa7e643049dc4fa` /
`sha256:766a498a65106a7371d961e35468f5eb307a4a1faded1b4c74d0b3aefd140517` is the verified prior
same-format image. No data restore, schema downgrade, hardware/recovery activation or AI enablement
occurred. Primary `master` is current with unrelated recovery edits/artwork preserved. Proven-merged
source and reservation branches were removed locally/remotely; this clean closeout lane is removed
only after its independently reviewed exact-gated merge, without force.

**Owner/provider acceptance remains separate and the project is paused for it:**

1. Reload Settings and confirm saved choices work without a paid catalog refresh; the prerequisite
   and failed enable action are explained beside the switch, and enabled success is concise.
2. Wait for any cooldown, then Owner-test the saved key/model once for the materially changed
   compatibility v3 contract and explicitly enable only after success. Do not remove/re-enter a key
   merely for an ordinary reopen. Agents have not inspected or used the private key.
3. Check the four reported presets plus comparison/vet handoff and a same-snapshot follow-up; inspect
   supporting facts. Real-model reliability and exact token headroom are not established by mocks.
4. On the affected physical device, generate a 30-day report, check meaningful activity/work progress,
   keyboard **Check saved report** across polls, background/foreground recovery and exact download.
5. Report only success or static diagnostic codes/references and usage counts, never keys, rejected
   raw responses, private report values or transcripts. Deployment is not Owner acceptance.

The first exact-gate inventory failure remains failed evidence; subsequent source and reservation
gates passed without thresholds, ignores or skips added. Hosted billing refusal is not a hosted pass.
Source/progress timings remain synthetic measurements, not a claimed live one-minute root cause.
Unproved sentence entailment, lookalike annotations, legacy literal-number/sign gaps and the
separately tracked acknowledgement-reset-on-focus issue remain explicit limitations/follow-ups.
Unavailable five-minute host-watchdog coverage remains disclosed; no polling loop, recurring root,
host/client fork, model reorder or unrelated configuration change substituted for it.

Closeout qualification retained two failed runs: the first needed one Markdown blank line; the
second lost a test-side baseline GET socket in the 1280px persistence journey (254 smoke cases
passed). Both viewport journeys subsequently passed together, but this does not establish the
transport root cause or turn either failed gate into acceptance. Test-only failure diagnostics now
record supervisor exit/liveness and a fresh unpooled version probe under a two-second absolute
deadline and 2,000-byte response cap, preserving original assertions and retry policy. Six synthetic
diagnostic cases and five existing lifecycle/collision cases pass in the parent run. The diagnostic
delta is independently reviewed; full four-worker smoke and fresh exact closeout qualification
remain required before merge. Production code and the healthy deployed image remain unchanged.

## #968 — approved sprout icon refresh (2026-10-20)

The Owner selected **1 · Polished sprout** after comparing five concepts and refining the
sprout, mushroom and roly-poly. This approves the balanced leaf pair, seed-shaped face and
small smile, not a wider Gaia identity change. Implementation, verification, independent review,
PR/merge, documentation, app-only milestone deployment and safe cleanup are authorized.

**Observable outcome:** Reports and Settings display the same friendly decorative sprout at
existing heading sizes; Settings heading reconstruction never restores the robot. Preserve
accessible heading names, collapse behavior, layout, enclosure themes and all Keeper functionality.
No provider calls, key/model changes, AI enablement, data rewriting, hardware operations or
unrelated held deployment operations are included.

**Ownership:** parent owns integration, documentation, exact gate, release and cleanup.
Designer `ses_ea41c9f31ffeVsDIAH8MiNTJIA` owns the bounded icon implementation and frontend/visual
tests. Read-only delivery explorer `ses_ea4008515ffeHdR2RPerLa6PMt` and visual observer
`ses_ea4008506ffekpCzv0jkMesooX` own advice only. Independent code review follows the final
alignment correction. The external branch preserves all unrelated primary-checkout changes.

**Evidence:** unchanged focused baseline passed 59 tests in three suites. Parent independently
verified the corrected implementation: 130 tests in four suites, frontend build/bundle, 71 visual
cases and whitespace checks. Three full Keeper baselines changed intentionally; six tight heading
baselines make compact glyph changes observable. Shared CSS preserves the initial appearance
pixel-for-pixel; ordinary HTML builds reject stale icon copies without rewriting source/output.
Controlled toolset preparation succeeded after preserving the parent's timed-out, terminated
preparation artifacts; the exact integrated `npm run ci:all` remains required. Independent code
review `ses_ea3f76503ffe0x3xrnxJic4Fp4` is read-only. Private rollout draft preparation
`ses_ea3fd6c71ffeacV5PVz8v83ruD` has no publication, approval or production authority.
Independent screenshot inspection found no material visual defect; small facial detail and
physical-device/screen-reader acceptance remain limits.

**Monitoring limit:** completion hooks are available; exposed tools cannot confirm the requested
five-minute host watchdog. No polling loop, recurring session or host customization substitutes.

| Milestone | State | Evidence / next action |
| --- | --- | --- |
| KI-01 Owner visual selection | Complete | Polished sprout selected in this parent conversation. |
| KI-02 Implementation and focused evidence | Complete | Corrected canonical glyph, source-parity checks and visual evidence verified. |
| KI-03 Independent review and exact gate | Complete | Independent source/delta approval; all 39 exact local commands pass. |
| KI-04 Merge and app-only deployment | Complete | Source/reservation merged; 3.16.5 reviewed image-only apply and independent live checks pass. |
| KI-05 Documentation and safe cleanup | Closeout | Evidence recorded; source/reservation branches removed; clean worktree removal follows gated closeout merge. |

Prior model retest/explicit enablement and real-device Keeper acceptance remain separate; the icon
refresh must not silently resolve or remove those obligations.

### KI-03 source merge and release reservation

[PR #979](https://github.com/mv2sa/terrarium-tracker/pull/979) merged as
`ef1c6bc0087da7ae1d70acc1daa7e643049dc4fa`, exactly the gated tree
`5b49b6b8d26f113962bdb2690cfd35e9bb2be373` from source commit
`f7fdc801233eb4bd5b370ce3e84aea5efe348ae5`. All local author/committer identities follow
the prescribed command-scoped identity. Primary `master` was fast-forwarded with unrelated
dirty sensor-recovery files and artwork untouched. Both merged source/integration branches
were deleted; the clean external worktree continues on the reservation branch.

The first gate was interrupted at 30 minutes and exposed an obsolete smoke-test robot assertion.
The one-line replacement asserts `data-icon="keeper-ai"`; decorative semantics and all behavioral
checks remain. Independent delta review approved it; 19 focused Keeper browser cases passed.
The fresh exact gate passed all **39 commands**, including 248 smoke cases, every browser journey
and all three blocking visual suites. No exclusions, budgets or thresholds changed.

Receipt SHA-256: `aa1407a0177403c62184fde428cabbdf9e8991588427ccd3f1ab2094a9e271ab`.
Full-gate log SHA-256: `e1b6a6764928fe440c9787d4f3d2b7d1f90c49ac3ba929127eb1743cae4d9a8c`.
Private artifacts are retained; no live records, environments or transcripts are published.
Hosted CI is tracked separately; its baseline billing failure executed no job steps and is not
local acceptance or a hosted pass. No protected checks are bypassed.

Official reservation dry-run/apply verified both registries had no 3.16.5 tag and appended one
ledger entry for the actual merged source above, preserving prior ledger bytes. Reservation
review/full-gate/merge must complete before normal dual-image publication. The private draft
passed 251 parent-run networkless tests and exact seven-leaf protected-pin comparison; it has
placeholder target identity only. Final target, fresh live baseline and new independent security
approval must precede locked image-only apply. Existing operational holds remain unchanged.

### KI-04 verified 3.16.5 milestone deployment

[Reservation PR #980](https://github.com/mv2sa/terrarium-tracker/pull/980) merged as
`7c6371ea876f81de7af2ae0e0e80837db18a179d`, matching gated reservation tree
`197a18ccd87aefb594391f84d5010b3f44d2beda` from commit
`67c1ed95a355bec22dc8fe62ca459ff5413151d4`. Independent reservation and exact inventory
reviews approved the candidate; all **39 local commands** passed. Receipt SHA-256:
`84dfb69aaabf0f0591991055a5350711f7dbd842309da79f26146cfdd1d7f40b`; log SHA-256:
`85e9d4a6de2f4787c8c54ba39edcd58696e6c4c61a35f538158cb85c34bd9446`.

Normal dual-GHCR publication built only the reserved, merged application source, never the dirty
primary checkout. Parent independently verified both namespaces, image labels and platform parity:

- **Version/source:** `3.16.5` / `ef1c6bc0087da7ae1d70acc1daa7e643049dc4fa`, format **2**.
- **Immutable index:** `sha256:766a498a65106a7371d961e35468f5eb307a4a1faded1b4c74d0b3aefd140517`.
- **linux/amd64:** `sha256:f255638faf8de7e86b76b1e59fb1171f4c7b69518d22fb542d2c885ce6a67bf6`.
- **linux/arm64:** `sha256:c8b82952f631688792ee3cc5960dd94176e10b1a6d7b8838ff2131b0cc92127c`.

Fresh official baseline capture verified live 3.16.4 without changing production. Parent inspected
the finalized helpers and reran **251 networkless tests**, syntax and preparation checks, all passing
with zero skips. Exactly seven permitted toolchain-pin leaves changed; enforcement, outer lock,
compose/checker/binary/YAML pins stayed unchanged. Independent security reviewer
`ses_ea36f81ffffeMMChKTDCKD0iNa` approved only the actual new identity and artifact hashes:

- **Identity:** `b25f3ede614b01c3e2575e099c6d0a43d68eb53e15a37f84e078455caa956ed2`.
- **Helper:** `4e7c87cef9b0ecfa59ebec2ca343732c25e42d84279e3f3cab6a4ee595309044`.
- **Envelope:** `bf05531e32051bac85c40f1eaaf9beb942c8f699e8553a17556833a3af5e7b96`.
- **Pins:** `dac8311dafa08c6fa19d0e8892d2ec21d32627c0a1e561401d19521df4aa26a3`.
- **Fresh baseline:** `8f91129a343bb2aee8f7bf628d50955c74e9b415d8b150ece7bb00fac2fec4ff`.

Parent recorded a new seal from actual Owner milestone authority and independent review. Locked
dry-run and apply passed, changing only the immutable image reference and recreating the app.
Review/seal remain retained process evidence, not authorization inputs consumed by the envelope.

**Independent post-apply evidence:** public metadata reports 3.16.5 / `ef1c6bc0`, format 2.
Canonical app is **healthy**, **zero restarts**, user `10001:10001`, **nine mounts**, one existing
network and MTU **1280**. Mount, port and restart-policy fingerprints match the fresh baseline.
All four shipped icon-bearing assets match the source byte-for-byte. Opaque environment comparison
verified exactly one image reference replacement and every unrelated byte unchanged; no raw
environment or care data is published. Verification SHA-256:
`50736181275fa38bfd3075a5c73d72de2f13a434fb8dab9bc1836d8fabdd473e`.

**Rollback retained:** prior 3.16.4, source `55319e6a6e00d88ee4895dd65510941a4f297d77`, index
`sha256:b61c3623fab5e7113e1649aa489721e1424536ee605f0c836cf21d5a8bb385d6`, with private
mode-0600 opaque environment backup and transaction journal. This is same-format image rollback,
not data restoration or schema downgrade. All unrelated operational holds remain unchanged.

Primary `master` is updated with all unrelated sensor-recovery edits and artwork preserved.
Only proven-merged source/reservation and temporary integration branches were removed. This
closeout's clean worktree/branch will be removed after its independently reviewed, gated merge;
no force is permitted. Private gate, rollback, publication and rollout evidence remain retained.

**Owner checks (no provider request needed):** reload; confirm the same smiling sprout beside
Keeper AI in Reports and expanded/collapsed Settings; check desktop and narrow mobile sizing;
switch an enclosure theme and confirm inherited heading color and readable outlines. Labels,
focus/collapse behavior and all AI controls should remain unchanged. Visual selection preceded
implementation; deployment is not physical-device or screen-reader acceptance. Prior model
retest/explicit enablement obligations remain separately Owner-controlled.

## Keeper AI setup and conversation correction (2026-10-19)

The Owner approved implementation, verification, independent review, necessary PRs/merges,
documentation, milestone app-only deployment and safe cleanup for this feedback. Parent remains
integration and final-validation owner. An external worktree preserves unrelated primary-checkout
recovery changes and artwork. No provider calls, private key/report/transcript inspection, AI
activation, hardware/recovery activation, migrations or unrelated operational changes are authorized.

**Observable outcome:** a saved setup remains usable after reopening; required retests and cooldowns
are explained beside their controls; valid recorded quantities are accepted without weakening
quantity/citation/policy checks; concise answers help identify the next saved evidence to inspect;
follow-up loading, results and failures remain visible at the action rather than the card's top.
Remove availability-check/retry boilerplate, retain manual-only sends, improve restart CTA and spacing.

**Shared contract:** Owner-only cached model GET exposes the same four sanitized candidate fields
as explicit discovery, only for the current key revision, with zero provider dispatch. Status/settings
add a closed validation reason and account-scoped remaining cooldown. Discovery, synthetic testing
and review requests still count toward the daily cap; key removal cannot bypass the runtime pause.
Changed response validation requires a new Owner synthetic test and explicit enablement, not silent
activation. Existing keys, usage, arbitrary enclosures and immutable pinned evidence remain protected.

**Lanes:** backend setup/quantity implementation `ses_ea8bfc4d2ffe6Xy2eRGMuTxQ0J` owns Keeper
backend helpers/service/router and tests; designer `ses_ea8bfc4c6ffeltXye8JycPOj1r` owns Keeper
browser sources, generated assets and frontend/browser/visual tests. Read-only quantity analysis
`ses_ea8bfc4bbffemk8wPdyudQeXhx` and delivery reconnaissance
`ses_ea8bfc412ffes88JZfJVIOQJOx` are reconciled. Independent frontend reviewer
`ses_ea8a70a9fffeLQsdEJ2my7edLW` is active; backend review follows terminal remediation.
Parent owns feature contracts, tracker, composition reconciliation, final gates and delivery.

**Evidence:** unchanged focused baseline passed four frontend suites / 235 tests and four backend
suites / 55 tests. Parent inspected implementation artifacts and reran backend acceptance (five
suites / 177 tests plus lint/architecture) and frontend acceptance (six suites / 277 tests, build,
bundle, 19 browser journeys and six selected visuals), all passing. Three intentional Keeper
style-guide baselines changed. Borrowed dependencies establish focused evidence only; controlled
toolset preparation is running separately. Full integrated acceptance is not yet established.

Parent networkless probes reproduced a numeric source-name false rejection and two false accepts:
an incorrect unit inside parentheses and a Unicode minus before a positive recorded reading.
Read-only producer-backed analysis also found missing timer-duration and daily-consistency mappings
and ambiguous numbered minimum headings. These are must-fix now, not permission to mine arbitrary
metadata or relax citation/numeric checks. The private Owner response's exact cause is unestablished.
The validator remains a bounded lexical/quantity guard, not proof of natural-language entailment;
synthetic compatible answers do not establish provider reliability or physical-device acceptance.

**Monitoring:** completion hooks are available, but exposed tools do not establish the requested
five-minute host-watchdog coverage. No recurring sessions, monitoring agents, polling loops or
OpenCode/OpenChamber modifications substitute for unsupported coverage.

**Owed next:** quantity correction and its negative controls, independent review/remediation,
exact integrated `npm run ci:all`, normal immutable reservation/PR/merge/publication, reviewed
topology-preserving image-only deployment, version/health/rollback evidence and safe cleanup.
Real Android/screen-reader/provider acceptance remains explicitly separate and Owner-controlled.

**Review and preparation checkpoint:** independent frontend review rejected the first candidate:
an independent Settings action aborted a slow saved-catalog read, leaving a false loading message
and disabled model controls. Parent inspected the actual lifecycle and reran 277 passing tests;
those tests lacked action-during-cache-read coverage. The designer is correcting the read ownership
and adding the regression before re-review. A matching model receipt must also not become reusable
merely by switching away and back; the backend correction includes explicit invalidation coverage.
Controlled preparation stopped on missing system ShellCheck. Preserved caller-owned tool binaries
are available for supported explicit preparation; no privileged command or gate waiver is used.
Private delivery-preparation lane `ses_ea8a255d8ffeN4ufBnutZM6dlA` owns only a new draft evidence
directory, never repository source or production state. Parent independently verified the live
3.16.1 version/revision/format and healthy canonical application. Target reservation, final identity,
review, full-gate, merge, publication and apply are still outstanding.

Supported retirement preserved the incomplete toolset after checking no preparation/full-gate locks
or live consumers. Fresh preparation under local umask `0077` succeeded with preserved explicit
ShellCheck/Hadolint inputs. Parent independently resolved 39,572 fingerprinted files / 2,167,069,318
bytes, toolchain digest `c3c34220696281fbc3f6db2890b1bd637227483dec56b337391cc3b1136c5547`
and dependency digest `1e6d88b5a3492bd44e4c6cc95de1f420cd57ed32e8583c3bb1ff156c768b10de`.
This is verified preparation, not product acceptance; the exact integrated gate remains owed.

Parent inspected and independently verified the designer's cache-read ownership correction: six
frontend suites / 286 tests, build/bundle and 19 browser journeys pass. The 320px/200%-text journey
now performs a daily-limit save during the held cached GET, releases it, verifies usable model
controls and retained save feedback, and proves no provider catalog POST occurred. Independent
re-review and synthetic screenshot inspection are active; real device/screen-reader acceptance is
not claimed. The full frontend coverage run is separate from this focused evidence.

Independent screenshot inspection found the daily-cap error and restart action visible at the
composer without overlap. A whole-page downscaled image initially looked too small; parent verified
its dimensions and supplied an unscaled 290px-wide crop. Re-inspection found readable wrapping and
no material clipping/overflow in the visible region. This static evidence does not establish unseen
content, live focus/scroll, real mobile touch, screen-reader announcements or provider behavior.

Independent frontend re-review approved the corrected candidate without material findings. Parent
verified the reviewed setup hash `8d7da53b62189ebe3a801142dcf2833565578247b404b1bdae0df824fbc974b1`
and reran its 25 focused feedback/race tests successfully; prior unchanged browser/build evidence
remains valid. A non-blocking inherited authorization-detail wording mismatch is retained, not a
reason to expand this slice. Backend remediation/review, integrated qualification and delivery remain.

Parent's broader frontend command passed 182 files / 3,069 tests and all configured coverage
thresholds (95.17% statements, 88.48% branches, 96.79% functions, 98.17% lines). The reviewed setup
hash is unchanged. This diagnostic command is not the exact integrated full-gate receipt.

Private rollout preparation produced a draft 3.16.2 helper/envelope against live 3.16.1, an exact
18-key sanitized baseline, documented derivation and seven-leaf toolchain-pin changes. No executable
identity, approval or seal exists. Parent inspected files/modes and passed both syntax checks; the
first parent networkless test command timed out at 120 seconds before suite acceptance. A bounded
600-second rerun and independent security preparation review `ses_ea88c9db5ffeY2KWgP4VGI3huH`
are underway. The timeout is not relabeled as success or a product failure; deployment remains held
on reviewed target identity, exact local acceptance, merge and immutable publication.

Independent security review approved private preparation only, with no material findings. Parent
reran three syntax checks, verified helper/envelope/baseline/pins hashes and confirmed no final
identity/seal/approval exists. Finalization must restore mandatory identity verification in the
preparation verifier, audit that verifier and its tests, replace draft target constants and wrong-target
sentinels, regenerate pins/evidence, rerun networkless acceptance and obtain target-bound review.
The draft verifier's optional-identity mode is not final deployment acceptance. The parent test rerun
is still outstanding; existing primary recovery edits remain opaque and untouched.

**Backend and delivery preparation reconciliation:** parent inspected the quantitative/state artifacts
and passed five focused suites / 97 tests, lint, complexity, file-size and architecture checks. The
broader parent command passed 36 suites / 719 tests and established 100% on every coverage axis for
the seven changed backend helper/service/router/policy modules. The production fixture uses actual
telemetry, climate comparisons and configuration-change producers without hand-filtering sections;
all six exact presets plus a follow-up pass through mocked provider service requests. These are
hand-authored deterministic responses, not actual Google reliability or Owner-data acceptance.
Prompt v4/schema v2 requires a new Owner test and explicit enablement; same-model saves preserve
valid receipts, while model A-to-B-to-A does not revive an invalidated receipt. Independent backend
review `ses_ea8bfc4bbffemk8wPdyudQeXhx` is underway.

The parent private networkless rerun passed all 183 deployment/preparation tests in 180 seconds and
the preparation verifier passed; the initial 120-second timeout remains incomplete evidence. No
real envelope or apply ran. Final target binding, required identity verification/audit, target-bound
independent review and the gate/merge/publication chain remain prerequisites for deployment.

**Independent backend review requested changes at source checkpoint `afff4a51`:** explicit units
still disappeared across Markdown markers, Unicode range dashes and hyphenated unsupported units;
the new quantity-word rule also rejected syntactic numbered mean/maximum headings. Parent
networkless probes reproduced all parser cases even though the two existing suites passed 27 tests.
The producer fixture's sanitized evidence lacked raw lineage, so its claimed `series_changed`
comparison was actually `series_continuity_unavailable`, and the cited comparison belonged to the
stable probe. Its report period and spread-statistic prose also needed correction. Passing coverage
did not establish those assertions. The backend writer is correcting the three enumerated findings
with full-prose-location negatives and raw producer continuity assertions before re-review.
No release was reserved or published, and the checkpoint is not final acceptance.

Parent inspected the review correction and reran five suites / 104 tests, then 33 Keeper suites /
679 tests with 100% coverage for the changed quantity guard. Lint/complexity/architecture passed.
The fixture now asserts genuine upper-probe `series_changed`, stable lower-probe continuity and the
selected report period before creating responses. Parent removed one remaining fixture-only decimal
rounding step so the response uses the exact recorded delta. The grown false-rejection suite crossed
the 800-line soft cap; a test-only split will preserve every case before final backend re-review.

The mechanical test split is parent-verified: 24 false-rejection cases plus nine delimiter/heading
cases and the producer journey remain 34 passing tests across three suites; both split files are
below 800 lines and the size gate has no new warning. Final independent backend re-review is active
on quantity-guard hash `d23cce9999b49f57859567a26ccc3b5b6699a27c6397a9606a924503b6309470`
and producer-journey hash `b94e0131c4315519fa9d1147f56af6f416e4504659bdf1d24a0b27598ce9d200`.

**Final bounded backend review approved:** a remaining missing-evidence fixture finding omitted its
continuity citation. Parent corrected that test-only finding to cite both the gap and comparison,
say source **or** calibration history changed, and inspect the recorded limitation. Parent reran the
34 cases, then the final producer journey, and confirmed unchanged runtime hash plus fixture hash
`a187c1bd04b67b2ae5f93e4406d1db6dc0fb85b51d40b73549ea45687a5eb7f6`. Independent confirmation
approved the full bounded backend review without unresolved material findings. All implementation
and review lanes are reconciled; exact full-gate, release and delivery evidence remain outstanding.

The normal reservation dry-run confirmed both registry tags absent and reserved **3.16.2** for
reviewed source `e721fd098c4242db987359567e4fb809841b0a10`. Reservation is not publication or
acceptance. The complete candidate, including the ledger and this evidence, proceeds to the exact
integrated gate; no application restart or provider call has occurred.

**First exact integrated run failed final identity verification:** all 39 commands passed, including
234 smoke journeys, the four browser commands and 66 + 2 + 13 visuals, but toolchain identity changed
before receipt publication. Parent compared retained run `a3ce31cd-afe6-489c-90c2-6d05b2dfb977` with
a fresh capture: candidate tree `3af949adb48b14004372e734a80edd9cf9e88024`, source, policy,
dependencies, environment and comparison base were unchanged; only toolchain digest changed from
`c3c34220696281fbc3f6db2890b1bd637227483dec56b337391cc3b1136c5547` to
`778f6260605116851b6cef7fbf8f3233d7f73cfc3a03cc40d168831f4c0ecf0b`. No acceptance receipt exists;
retained command success is diagnostic, not permission to merge. Read-only drift investigation is
underway before a fresh exact run. The primary checkout and reviewed application source remain
unchanged, and no provider, publication or deployment operation ran.

Read-only diagnosis traced the drift to 27 generated Pillow/distutils bytecode files (766,730 bytes)
inside the fingerprinted prepared Python venv. The real composed-thumbnail test selects the raw
interpreter, whose child environment does not retain the launcher's bytecode suppression. The gate
correctly detected this first-use toolchain mutation. Parent retained the generated files rather than
deleting or excluding inputs, then reran all 20 real-worker tests through the prepared interpreter:
the complete toolchain digest stayed `778f6260…` before and after. A fresh full run will fingerprint
that now-stable complete toolset; no receipt bypass, hash exemption, gate/host patch or unrelated
thumbnail production change is introduced. Durable raw-worker bytecode isolation is a separate
follow-up, not silently absorbed into Keeper delivery.

### Correction 3.16.2 integrated acceptance and publication

The second exact local run passed **all 39 commands** at candidate
`a52107d1928ec6fdaec1d76aa5bb0a2a376bf8e0`, tree
`039c90a00998f52750126c2e88b7def927481edf`, receipt
`a87c9973-e6f2-42eb-9c31-e25185fdc58c`. Parent verified receipt freshness, machine/boot,
all command outcomes and complete candidate identity before push. Node passed 917 suites /
16,309 tests with strict backend/expanded coverage (eight existing skipped suites / 29 skipped
tests remain explicit). Frontend passed 182 files / 3,069 tests and its coverage contract. Browser
counts were smoke 234, Arcadia 2, Evergreen 12 and Owner transitions 7; blocking visuals 66 + 2 + 13.
The first run remains failed evidence, not promoted or waived.

[PR #972](https://github.com/mv2sa/terrarium-tracker/pull/972) merged normally at
`c5fbb6961192b406d99329ec48de82f63df3556b`. Parent verified its tree equals the gated candidate;
the branch is unprotected and no required checks were reported or bypassed. Hosted CI run
**39378284463** created no executable steps because account payments/spending limits blocked its
jobs. This is unavailable hosted evidence, not a passed job or ignored product regression.

Normal immutable dual-GHCR publication and independent metadata/platform verification produced
**3.16.2**, reserved source `e721fd098c4242db987359567e4fb809841b0a10`, format **2**, index
`sha256:bc2946db14f2402cd1c17a83b5953573b139c8d4b4146cd970dab5ccbfcc6d0c` in both namespaces.
The deployed baseline remains healthy **3.16.1** until final target-bound approval and locked apply.
The primary checkout was fast-forwarded without touching its recovery edits/artwork; the provably
merged source branch was deleted locally/remotely. This same session's external worktree now owns
delivery-documentation closeout. Private target finalization is in progress, not deployment evidence.

### Correction 3.16.2 deployed; Owner acceptance remains separate

Parent verified the final closed rollout identity
`21e2638c4b924f150bba57f886cfbbce1ade388c809517e9974f69b70cd86698`, all evidence hashes and
mandatory missing-identity rejection. All **184 networkless rollout tests** passed. Independent
security review approved that exact identity, conditional on parent acceptance. Parent retained the
approval and execution seal under the verified outer lock, then ran the existing envelope's locked
dry-run and apply. Dry-run made no apply and reported a healthy baseline with released lock; apply
reported healthy target, retained evidence and released lock. No privileged command, topology change,
provider request, private AI transcript/key inspection or unrelated activation occurred.

Independent parent post-apply checks confirmed public version **3.16.2**, reserved source
`e721fd098c4242db987359567e4fb809841b0a10`, data format **2** and published index
`sha256:bc2946db14f2402cd1c17a83b5953573b139c8d4b4146cd970dab5ccbfcc6d0c`.
The canonical application is healthy with **zero restarts**, non-root user `10001:10001`, **nine
mounts** and network MTU **1280**. Mount, port and restart-policy fingerprints match the preserved
baseline. A private byte comparison confirms only the `TERRARIUM_IMAGE_REF` assignment changed in
the environment file; no environment values were printed. Rollback evidence, the mode-0600 original
environment backup, journal, deployment record, approved identity and execution seal remain private.
Known rollback is **3.16.1**, source `98d27aba308a2dab5ba83ced49d989fff7162c3d`, index
`sha256:7ec61e15110992f7d552b567829f80717774bba6cf45603d64ab19e4389ca169`.

**Concrete Owner checks (not performed by this delivery):**

1. Reload the app. In Keeper AI Settings, confirm saved model choices appear without a paid refresh,
   the selected model dropdown responds, and retest help explains the changed response contract.
2. Wait for any displayed account cooldown, test the exact saved key/model, and explicitly enable
   only after success. Navigate away/back; a matching successful test should remain recognized.
3. Review the initial pattern/change/priority presets and then the gaps/comparison presets. Check
   supporting facts and whether plain-language interpretation identifies useful saved evidence to
   inspect. Record only a static rejection reference if validation rejects a real response.
4. On a physical mobile device, send a follow-up. Confirm loading and the question appear beside
   Send, the reply appends above the composer, and feedback remains reachable without a jump to the
   card's top. Scrolling away while waiting must not pull the keeper back.
5. Check a cooldown or daily-limit outcome appears at the active Send controls rather than above
   the conversation. The question remains available on failure; restart is a visible secondary CTA.

These checks do not authorize sharing private keys, raw rejected responses, care records or
transcripts with agents. No live Google compatibility/reliability, real Android/iOS interaction or
screen-reader pass is claimed. Deployment is not Owner acceptance. All unrelated operational holds
remain intact. Documentation closeout and safe clean-worktree removal follow without another restart.

The first documentation-closeout gate failed on the exact rename inventory: adding the PR 972 link
increased this tracker's retained repository-URL count from six to seven. Parent reproduced the
one-count drift and updated only the measured manifest count and rationale; no rename activation,
classification change, threshold relaxation or historical evidence deletion occurred. Focused rename
checks and independent inventory review precede a fresh exact documentation gate. Runtime deployment
and its already verified acceptance remain unaffected.

After inventory correction, the next closeout gate failed one mobile Reports smoke assertion: a
manual saved-report check expected the pending-request warning, but the observed status remained
the latest-snapshot message. The other 233 smoke journeys and Node/frontend checks passed; that
run remains failed evidence and cannot authorize closeout merge. Parent reran both targeted journeys
successfully, then ten repeated desktop/mobile cases with four workers, all passing. Read-only
inspection of the retained trace is underway to distinguish scheduling/test focus from a product
defect; no assertion weakening or unexplained automatic retry is introduced. Deployed runtime source
is unchanged by this documentation slice.

Retained trace inspection established that a scheduled background check disabled the recovery button
between focus and Enter; no user-initiated check ran, and the hidden initial snapshot message remained
untouched. Official Playwright actionability guidance confirms keyboard APIs do not wait for enabled
state. Parent's initial enabled/focused preconditions passed repeated cases, but independent review
showed those checks alone cannot eliminate the intervening timer window. The bounded test-only
correction now waits for a completed successful background read to end observation before each
keyboard activation and proves the explicit read actually ran. It retains the same keys,
status/download/request-count assertions and production recovery behavior. No runtime fix, test skip
or relaxed assertion is indicated by this trace.

Parent verified the completed-read correction with all 14 Reports browser journeys, then 15 repeated
desktop/mobile/held-background cases at the existing assertion timeout. Independent re-review approved
the synchronization without material findings; parent reran the three affected journeys successfully.
The fixture records completed response status only, and exact extra-read counts now establish that
each keyboard action ran. The new held-read case proves the control remains disabled until the
background read finishes. No product or deployment change was made. The corrected complete closeout
candidate now proceeds to a fresh exact gate; prior failed closeout runs remain failed evidence.

## Reports range, progress and resume regression follow-up (2026-10-19)

The Owner authorized implementation, verification, independent review, necessary PRs/merges,
documentation, milestone app-only deployment and safe cleanup for the new Reports feedback.
The parent session remains integration and final-validation owner. Unrelated primary-checkout
recovery changes and artwork remain untouched in the primary checkout; this slice is isolated.

**Outcomes:** dense 90-day and one-year reports generate, save and reload; progress becomes visible
during request/acquisition and advances proportionately through downstream work; app switching or
response loss has a usable, truthful recovery path without refresh or automatic repeat generation.
Preserve scope/account/evidence identity, prior snapshots on definite failures, atomic publication,
full-period calculation correctness, exact completed Markdown and primary-source bytes.

**Evidence so far:** planning-time synthetic four-probe, full-schedule factory runs produced roughly
74 MiB at 90 days and 267 MiB at 365 days, above the 32 MiB store cap; event-response occurrence
details dominate. These are synthetic reproduction measurements, not inspection of live Gaia data
or an accepted compacted-size result. Code inspection confirms acquisition fill is forced to zero
until task inventory sealing. The physical Android transport failure cause remains unconfirmed;
network loss, lifecycle events, suspension and background completion require separate tests.

**Work graph and ownership:** read-only contract/risk review and delivery/toolset reconnaissance
run first in parallel. Backend size/progress implementation and browser recovery/interaction work
follow the agreed shared contract with disjoint write ownership. Parent owns feature contracts,
tracker and composition reconciliation. Independent final read-only review and parent-run focused
checks precede the exact integrated `npm run ci:all`, normal release/merge/deployment and cleanup.
Contract review `ses_eab405e0dffeA84hJF6my2srBk` is reconciled. Storage implementation
`ses_eab3a4f6dffewgjOTPySXGJ7q0` owns the store/codec and dedicated storage tests; backend
`ses_eab39f21dffeX2WzvwYQC2Xtqx` owns progress, request-status identity, service/route/Demo
wiring and their tests. Browser preparation `ses_eab3ad333ffeIZANiOXICtxaku` is read-only
until its implementation handoff. Delivery reconnaissance `ses_eab403d70ffeewNJl1II5hZnwp`
is checking the existing locked rollout procedure. No writer shares another lane's owned paths.

**Reviewed implementation decision:** preserve the complete public v1 report and all derived event
observations; use versioned reversible private artifact compression with legacy plain-JSON reads,
encoded and decoded resource bounds, and unchanged atomic/security behavior. The prior proposed
observation omission is not a faithful complete-evidence representation. Manual attempts use the
existing opaque `reportId`; saved/synthetic envelopes gain optional `report_id`, and exact v2 status
distinguishes generating, saved, failed, uncertain and unknown. Retain bounded terminal metadata,
not report history. Recovery only uses GET and matching identity; neither old snapshots nor absence
prove that a disconnected attempt succeeded or stopped. Weighted scan-position progress deliberately
supersedes the old acquisition-zero policy; stage counts and durable-only completion remain truthful.

**Safety and limits:** prefer lossless compaction before sampling; never silently discard source
records or present sampled evidence as complete. No arbitrary limit increase, weakened gate,
automatic POST retry, fake completion or claim that an old latest snapshot proves a lost request
succeeded. Estimate labels and weighting may replace the prior zero-fill policy as approved by the
Owner; 100% still requires durable save. No provider calls, AI activation, hardware/recovery
activation, migrations, private-data inspection or unrelated backup/configuration changes.

Completion notifications are available; exposed tools do not establish five-minute host-watchdog
coverage. No recurring sessions, monitoring agents, polling loops or host patches substitute for it.
Implementation, exact gate, independent final review, merge, deployment and physical-device
acceptance are outstanding; historical receipts below do not establish this candidate's acceptance.

**Focused baseline/tool preparation:** the unchanged Reports source at `382fe2a2` passed four
backend suites (68 tests) and three frontend suites (144 tests), using existing primary dependencies
for diagnostics only. The isolated worktree's first controlled preparation failed closed on npm
native artifacts extracted group-writable under inherited umask `0002`; independent read-only
diagnosis identified mode `0664`, not a source defect or waived check. The parent verified no
executable/cwd toolset consumers and no preparation/full-gate locks before supported retirement
and fresh preparation under a subshell-local `0077` umask. Partial tools are retained, not deleted.
An ignored borrowed-dependency link enables focused lane checks only; it is not full-gate evidence.
Fresh controlled preparation succeeded and the parent independently resolved the pinned toolset
(39,572 fingerprinted files). Final exact-candidate validation remains outstanding. The private
rollout-preparation lane `ses_eab2f92b7ffeLwe4p8106avn74` owns only a new delivery directory,
not repository source or deployment state; target identity/evidence and apply remain gated on
review, exact local acceptance, merge and immutable publication.

**First lane reconciliation:** parent reran storage acceptance (four suites / 58 tests and targeted
ESLint, passing), but inspection found the purported dense fixture used unrecognized schedule keys
and did not prove the original 32 MiB failure. The storage lane is correcting that evidence and
legacy decoded-bound handling before acceptance. Parent frontend acceptance passed eight suites /
240 tests, build/bundle checks, 13 Reports browser journeys and scoped Reports visuals. Independent
read-only frontend review `ses_eab215e0cffeIwRy4254OtZki6` and broader frontend coverage are underway.
These results are focused evidence only, not the integrated release gate or physical Android proof.
Independent frontend review requested changes: an early unknown receipt could abort a healthy
not-yet-admitted POST, a single failed progress check stopped future observation, and a saved receipt
whose slot was later replaced had no no-refresh exit. All three are must-fix for this slice. The
designer is correcting them with explicit in-flight state, bounded continued GET observation and
truthful superseded-slot recovery. Earlier passing focused checks did not cover these defects and
are not promoted to final acceptance. No second POST is automatic on any recovery path.
Parent backend acceptance passed eight suites / 254 tests and lint, then independent backend review
requested six corrections: authoritative envelope identity only, fenced recovery/replay reads,
durable success that cannot become a definite failure after notification errors, one strict ID
parser, malformed scan callbacks holding progress, and admitted status before asynchronous replay
reads. Parent probes reproduced conflicting nested identity acceptance and malformed callbacks
advancing acquisition from 17% to 60%. The backend lane is correcting all six before re-review.
Broader frontend validation initially failed five tests (3,012 passed): two fixture contracts needed
request-ID echoing and view-scoped spinner assertions. Parent corrected those narrow tests and reran
both suites successfully; the failed broad run remains failed evidence, not coverage acceptance.
Private deployment preparation passed parent syntax/preparation checks and 177 networkless tests;
security review then found a local-wall-clock timestamp mislabeled UTC. The delivery lane must
recapture actual UTC metadata and regenerate its pinned audit before approval; no rollout ran.
The capture correction is parent-verified and independently approved for preparation only:
machine UTC `2026-10-19T16:04:55.791Z`, baseline hash `19710058`, pins hash `1d0cdff3`.
Twelve timestamp/preparation tests passed after the correction; unchanged helper/harness evidence
is reused. Actual target-bound review, identity, gate/merge/publication evidence and apply are
still outstanding. Independent screenshot inspection found no material clipping/readability issues
in the three updated Reports baselines; collapsed disclosures and physical Android remain outside
that visual evidence. Parent browser remediation checks passed five suites / 241 tests and
build/bundle; independent re-review is in progress.
Frontend re-review approved the prior corrections but found optional AI review could silently stop
pending-request polling. Parent added two regressions (both failed before correction), removed the
single pending-recovery review-busy early return, and reran the two new cases with snapshot/Keeper
composition suites successfully. Ordinary hydration still protects pinned AI reviews; pending GET
reconciliation now follows the same snapshot-publication hook as a completed POST. Final narrow
independent re-review is underway; this does not activate AI or perform provider calls.
Final frontend re-review approved the bounded recovery/pinning correction without material findings.
Parent verified the new tests against the actual files and accepted two copy-only clarifications
without changing interaction or visual intent. Backend/storage remediation and their independent
reviews, the exact integrated full gate and the delivery chain remain outstanding.
Final frontend coverage passed all 182 files / 3,037 tests and its configured coverage thresholds.
Storage remediation passed parent four-suite / 59-test acceptance, targeted lint and 100% across
all codec coverage axes. Parent strengthened the real-producer tests with once-only acquisition,
baseline-byte preservation and complete serialized round-trip assertions; seven dense-range tests
passed. Parent-measured logical/encoded sizes were 35,889,379 / 967,169 bytes (90 dates) and
78,860,674 / 2,037,777 bytes (366 inclusive dates), both exceeding the former plain 32 MiB limit
while retaining all evidence under the encoded cap. These are synthetic fixtures, not private Gaia
data or universal size/performance guarantees. Independent storage review is in progress.
The logical HTTP response remains complete; browser memory/transport cost and an older binary's
inability to decode new private artifacts are explicit limits, not claims of compression solving
every resource bound. App rollback preserves primary data; old readers may show latest unavailable.
Independent storage review approved the production codec/store behavior but required annual-density
evidence and explicit rollback guidance. Parent raised the 366-date case to the same eight daily
fan cycles and hourly readings as the 90-date fixture, added the decoded-ceiling assertion, and
reran all seven range-storage cases successfully (103 seconds). That annual fixture measured
128,544,822 logical bytes and 3,378,589 encoded bytes with complete identical readback. The earlier
78.9 MB annual result above is retained as lower-density evidence, not the final dense acceptance.
The feature contract now documents the derived-only one-way format, old-reader failure, re-upgrade
or manual-under-old-limit regeneration, and absence of a downgrade tool. Storage re-review is pending.
Storage re-review approved both corrections; parent confirmed the reviewed codec/store hashes and
reran codec coverage successfully. Frontend and storage reviews are complete. Backend safety
remediation is the remaining implementation dependency before integrated qualification.

**Non-blocking follow-ups retained, not silently implemented:** measure peak memory/event-loop
blocking and browser transport cost for very large complete reports; consider HTTP response
compression without changing the logical evidence contract. Optional stricter single-member gzip
decoding and near-V8-limit error categorization remain separate codec hardening. Private delivery
review also retained old canonical test-fixture leftovers and the existing restore-sandbox Compose
label overlap for final topology assessment; do not remove or activate those unrelated resources.
Backend remediation passed parent nine-suite / 276-test acceptance and lint; its independent
re-review is in progress. Integrated structural checks found a newly oversized Demo policy helper
and three unused exports. Parent extracted duplicated scope/context construction and removed only
unused exports, with the parser's existing public-boundary test routed through the service export.
Complexity, architecture and dead-code checks now pass, as do the three focused backend suites and
frontend view-model checks. No ratchet, baseline, threshold or product behavior was weakened.
Backend re-review confirmed the six earlier corrections and found two remaining classifications:
rejecting a persisted-ID replay overwrote its original saved outcome, and known pre-publication
`REPORT_SAVE_FAILED` was downgraded to uncertain. Parent added real-store replay and publication
fault regressions (two failed before the fix), preserved the recovered saved receipt before replay
rejection, and restored the definite known-failure classification. New and existing focused service
tests now pass; final backend re-review is pending. The oversized new protocol suite is being split
mechanically without dropping cases so untracked code also meets the existing size cap.
Final independent backend review approved the receipt fixes and confirmed all earlier findings
resolved; parent reran the approved new and existing focused service checks. Application review is
complete across backend, storage and browser lanes. Only test-layout reconciliation precedes staging
the exact integrated candidate; the full gate and all release/deployment steps remain owed.
Test-layout reconciliation passed: all 38 protocol cases remain passing across the two suites
(662 and 734 lines), with no production changes or relaxed assertions. Parent reran both suites,
targeted lint and whitespace checks. All writer lanes are now reconciled; the exact staged candidate
is ready for the full repository gate. Release reservation, PR/merge, publication, deployment and
safe cleanup remain outstanding and will not inherit earlier candidate receipts.
The first exact integrated gate failed and remains failed evidence: the Node corpus reported
912 passed suites, eight skipped suites, one failed suite; 16,242 passed tests, 29 skipped tests
and one failure. The mounted-server test still expected legacy `idle` for an unknown exact request;
parent updated it to assert the full v2 unknown identity/scope envelope. The same run exposed
uncovered defensive branches in changed backend modules. Those test gaps are being closed under
the unchanged strict 100% contract before a fresh full gate; no release or deployment is accepted.
Focused closure added null/malformed-progress, invalid Demo scope and generation-boundary tests.
It also exposed a lost-progress ownership bug: the fallback handler omitted the admitted generation
identity, leaving completed work visible as generating. Parent passed that identity explicitly and
made the shared ledger the sole source of saving-stage counts, removing redundant fallback policy.
The new tests pass; 99 explicitly selected backend suites / 1,488 tests now establish 100% across
all coverage axes for the four affected modules. A preliminary diagnostic invocation accidentally
overrode Jest browser exclusions and failed; it is not acceptance evidence. The corrected explicit
path run is the focused evidence. Independent review of the narrow ownership correction precedes
the fresh exact integrated gate; prior failed full-gate evidence is retained unchanged.
Narrow re-review confirmed cleanup but identified a second lost-metadata defect: compilation and
admission used different ledgers, so fallback saving reported acquisition units and regressed.
Parent retained the admitted request's execution ledger through compilation and saving, independent
of observable map entries. Real-pipeline removed/partial metadata traces now prove nondecreasing
fill, saving 1/2 work items, durable saved 2/2 at 100%, terminal saved and complete cleanup.
Both regressions failed before correction; the final explicit focused run passed 99 suites /
1,490 tests with 100% on all coverage axes for five affected modules. Final narrow re-review is
pending before the second exact full-gate attempt; no prior failure has been waived.
The owned-ledger re-review is approved without unresolved findings; independent probes confirmed
normal, removed and partial metadata preserve one execution ledger, truthful stage counts,
monotonicity, durable-only 100% and cleanup. Parent reran the approved boundary/receipt cases,
targeted lint and complexity checks. The corrected exact candidate now proceeds to a fresh full gate.
The second exact run passed the complete Node corpus (915 suites / 16,259 tests, eight suites and
29 tests skipped) and strict backend/expanded coverage policy, but failed two of 231 smoke journeys.
Both used old mocked report envelopes without request identity in the Overview idle/race fixture.
Parent updated the shared fixture to return actual v2 request-correlated status/envelopes and reran
both unchanged behavioral journeys successfully; no production change or assertion was removed.
That full run remains failed evidence (229 smoke journeys and the other three browser commands
passed); visual completion and the fresh exact integrated receipt are still required.
The reviewed runtime source is frozen at `98d27aba308a2dab5ba83ced49d989fff7162c3d`.
The normal reservation dry-run confirmed both registry tags absent and then reserved **3.16.1**
for that exact source. The source checkpoint is not full-gate acceptance; the complete integrated
candidate, including the reservation and this evidence, must pass before push/merge/publication.
No application restart, provider call or private-data inspection has occurred.

### Integrated acceptance, merge and publication (2026-10-19)

The third exact local run passed **all 39 commands** at candidate
`da09b4b9f66ea300c82313491e753cc41fa43b4c`, tree `fed4b783168a9f431a2b20f10ecda58d14c41910`.
The parent verified the receipt status, all command outcomes and exact HEAD tree before push.
Node passed 915 suites / 16,259 tests and both coverage contracts (eight existing skipped suites /
29 skipped tests remain explicit). Frontend passed 182 files / 3,037 tests; smoke 231, Arcadia
browser 2, Evergreen browser 12 and Owner transitions 7 passed. Blocking visuals passed 63 + 2 + 13.
The two earlier failed full runs remain failed evidence rather than waived or relabeled success.

[PR #966](https://github.com/mv2sa/terrarium-tracker/pull/966) merged normally at
`ec8fab3903a2be29aef8da44723219409bc10aba`. The parent verified the merged tree equals the gated
candidate and no required branch checks were reported. Hosted CI run **39311199321** did not start
any job because GitHub reported an account billing/spending-limit failure; it is unavailable hosted
evidence, not a product test pass or ignored regression. The Owner's standing local-authoritative
policy applies; no protected check was bypassed.

Normal dual-image publication and independent verification produced release **3.16.1**, source
`98d27aba308a2dab5ba83ced49d989fff7162c3d`, format 2, index digest
`sha256:7ec61e15110992f7d552b567829f80717774bba6cf45603d64ab19e4389ca169` in both GHCR namespaces.
The primary checkout was fast-forwarded to the merged master without changing its existing recovery
edits or untracked artwork. The provably merged source branch was deleted locally and remotely;
this session continues on a delivery-documentation branch for final evidence and cleanup.

Target-bound private rollout finalization is underway. The live baseline remains healthy 3.16.0,
source `0e8cab93291f4b3f8d415bf28dbf3ebb6a458a78`, digest
`sha256:f325cab767dd19abea5f0a02c247e93175f8affef6b1b1e827f503e477fae419`.
Read-only Compose planning selected only the canonical application container, not the existing restore sandbox;
the sandbox and all unrelated operational holds remain untouched. Deployment is not yet claimed.

### Reports 3.16.1 deployed; Owner verification remains separate (2026-10-19)

Final target-bound security review approved the exact rollout identity
`640c34fb4dde54ff42c7c720972276c9807f3d68143d7dc8ae411d9f4253a322` after independently checking
the source, 39-command receipt, merge-tree identity, both registries, reviews, preserved baseline
and seven-leaf pin derivation. Parent reran all **183 networkless deployment tests**, retained the
bound approval and execution seal privately, then ran the existing outer-locked dry-run and apply.
Dry-run reported no apply, healthy baseline and released lock. Apply reported successful execution,
healthy target, retained evidence and released lock. No privileged retry, Compose topology change,
provider call, primary-data inspection or unrelated operational activation occurred.

Independent parent post-apply checks confirmed:

- Public version endpoint: **3.16.1**, source `98d27aba308a2dab5ba83ced49d989fff7162c3d`, format **2**.
- Running index digest matches `sha256:7ec61e15110992f7d552b567829f80717774bba6cf45603d64ab19e4389ca169`.
- Container healthy, **zero restarts**, non-root user `10001:10001`, **nine mounts**, network MTU **1280**.
- Mount, port-publication and restart-policy fingerprints exactly match the preserved baseline;
  two-file Compose provenance remains unchanged. The restore sandbox remains running, unchanged.
- Private byte comparison confirms only `TERRARIUM_IMAGE_REF` changed in the environment file.
  Unrelated backup/recovery settings remain opaque and preserved; no environment contents were printed.
- The mode-0600 pre-deploy environment backup, deployment journal, evidence, approval and seal remain
  retained privately. Known rollback is **3.16.0**, source `0e8cab93291f4b3f8d415bf28dbf3ebb6a458a78`,
  digest `sha256:f325cab767dd19abea5f0a02c247e93175f8affef6b1b1e827f503e477fae419`.

Rollback preserves primary data but an older binary cannot decode newly compressed derived report
snapshots; retain them for re-upgrade or explicitly regenerate a report within the older limit.
There is no downgrade tool. Large logical HTTP payload/browser-memory cost remains a documented
follow-up rather than a claim that on-disk compression solves every resource bound.

**Concrete Owner checks (not performed by this delivery):**

1. Generate a 90-day report with the desired sections, then the one-year preset (or a custom range
   up to 366 inclusive dates). Confirm the report saves, downloads complete Markdown and reloads
   after refresh without regenerating. Draft edits must not relabel the saved snapshot.
2. Confirm requesting/reading stages show immediate activity and estimated progress that advances
   during history acquisition. Completion must be confirmed only after a saved result.
3. On physical Android, switch to another app while generating, then return. Confirm progress
   resumes or **Check saved report** reconciles the exact request without refresh or an automatic
   repeat generation. A genuinely unknown outcome must explain its uncertainty and require explicit
   acknowledgment before another manual attempt.

These are Owner acceptance steps, not prerequisites for the already authorized reviewed deployment.
No physical Android, live private Gaia generation, actual screen-reader or AI/provider acceptance is
claimed. Hosted CI remains unavailable due the confirmed billing failure, not passed. All unrelated
operational holds remain in place. The delivery-documentation PR and clean worktree cleanup follow.

## Reports reliability execution brief (2026-10-18)

The Owner approved the consolidated Reports plan through implementation, independent review,
exact-candidate local gates, necessary PRs/merges, documentation, milestone app-only deployment and
safe cleanup. This newly scoped work includes [#945](https://github.com/mv2sa/terrarium-tracker/issues/945),
the reported Gaia 90-day generation failure and actionable error messages. Historical exclusions of
issue #945 below describe earlier deliveries and are preserved; they do not prohibit this approved slice.

**Observable outcomes:** supported 90-day reports generate correctly without regressing 30-day
reports; cumulative progress reflects real work; failures provide safe, actionable explanations and
truthful saved-state guidance. Constant-speed animation is not a goal.

**Owner reproduction:** 30 days succeeds; 90 days fails after 50%, during or after room-reference
work, with the generic generation error. The last polled stage is not proof of the failing operation.
The root cause remains unconfirmed. Initial helper checks reproduce large percentage jumps, while
the pre-execution focused baseline passed 43 backend and 82 frontend tests; those checks do not
establish balanced pacing or reproduce the Owner's failure.

**Dependency and ownership:** one parent integration owner first establishes a synthetic real-producer
failure/progress trace and the shared error contract. Backend correction/accounting and frontend
error UX may then proceed in disjoint ownership lanes. Independent read-only review precedes the
exact integrated `npm run ci:all` gate. Release/deployment follows normal immutable reservation,
publication, reviewed topology-preserving image-only rollout and revision/health verification.

**Fixed acceptance:** no truncation, weakened validation, arbitrary timeout/size increases, artificial
delays, time-derived percentages, fake ETAs or extra history scans solely for smoothing. Unknown
totals cannot invent completion; 100% requires confirmed durable publication. Preserve previous
same-scope snapshots, exact Markdown, scope/account identity guards and explicit uncertain-save
reconciliation. Test representative sparse/large and asymmetric reference histories. Physical
Android background/resume evidence remains separate from desktop simulation and deployment health.

**Boundaries:** no paid/provider calls, key inspection, AI activation, report-history expansion,
Raspberry Pi/hardware/recovery activation, migrations or care/sensor data rewrites. Preserve the
current backup topology/settings as opaque operational boundaries and MTU at or below 1280.
Primary-checkout staged recovery edits and untracked artwork are preserved in place; implementation
uses an isolated worktree. Keeper model retest/manual enablement remains Owner-controlled.

**Monitoring limitation:** completion notifications are available, but the exposed host tools do not
establish five-minute runtime-watchdog coverage. No recurring root sessions, monitoring agents,
polling loops or agent configuration changes are introduced as a substitute.

**Milestone ledger:** implementation, focused validation and independent code review are complete;
exact full gate, merge, publication and deployment are not yet complete. The live preflight remains healthy
3.14.1, source `b9d19432496b394beb085e898b3f00d3ebf33f16`, format 2. No live report generation or
private-data inspection has been performed by this slice.

### Diagnosis and implementation contract (2026-10-18)

Parent-run synthetic factory reproduction confirms a 30-day success and 90-day failure when a
historical probe has temperature readings but no humidity samples: the active/archive classifier
dereferences the missing metric's `last_sample.ts_ms` immediately after the room-reference analysis
checkpoint. Separate statistics reproduction succeeds with 43,200 samples but overflows the argument
stack with 129,600 samples. These are confirmed code defects, not confirmation of live Gaia's exact
data or cause; no private records were inspected. Correct actual extrema/counts, rather than merely
a successful HTTP status, are required because calculation errors can otherwise degrade fail-soft.

Independent diagnosis/contract review approved finite historical timestamp handling and bounded-arity
extrema while preserving existing evidence, classification and validation. Progress will use a
discovery-first inventory of actual enabled operation checkpoints: acquisition reports real row
counts with unknown total and holds confirmed fill; once inventory is known, completed tasks advance
the cumulative fraction. No calendar-span weighting or extra history scan is introduced. Missing
browser percentages hold prior fill; only confirmed durable publication permits 100%.

Error review distinguishes known pre-publication failures from uncertain saves and unknown request
outcomes. The latter require checking the saved report before another manual generation, without
claiming the server stopped or the prior saved slot was preserved. Parent baseline checks passed
116 tests across seven telemetry/progress suites using the successfully prepared isolated toolset.
Backend and frontend implementation now proceed in disjoint ownership lanes; integrated acceptance,
review, full gate and deployment remain outstanding.

### Focused verification and review remediation (2026-10-18)

The first integrated review requested changes, and the parent broader run recorded five failed
suites rather than treating 1,018 passing tests as acceptance. Corrections restore safe descriptor
fallback and poisoned-descriptor isolation, separate stage-local counts from the global task fraction,
credit actual collectors after return, preserve remaining ambient/event work on fail-soft primary
failure, and reuse prepared analysis inputs. The history loader is one opaque operation rather than
invented or double-counted reference-source work; an override has one actual opaque completion.

The parent closed the remaining strict-coverage and volume-test gaps directly after the bounded
backend remediation still failed its coverage command. Latest focused acceptance passed **69 suites /
1,065 tests**, with **100% statements, branches, functions and lines across all ten checked backend
modules**. A populated **129,600-sample, 90-day** synthetic report reaches real validation, durable
publication and readback with exact sample counts/extrema and available evidence. A **130,000-gap**
test verifies exact gap count, maximum and total beyond the former argument-spread failure range.
Immutable service trace snapshots additionally verify exact global fractions, stage-local counts,
no denominator growth, monotonicity and durable-only completion on normal, skipped and unavailable
paths; the parent reran the affected 23 tests after that test-only strengthening.

Frontend error/recovery verification passed 165 focused tests plus 15 unchanged seam checks, build
and measured bundle budgets. Reports browser acceptance passed 11 journeys and the three scoped
Reports visual cases passed after review of exactly three intentional baseline updates. The initial
screenshot mismatches remain failed evidence, not passes. Independent image inspection confirmed
readable long references; missing controls in error-node-only crops are not evidence of missing
application actions, which the keyboard browser journeys exercise at 320px with 200% text.

Independent re-review and final integrated frontend/browser checks are in progress. These focused
results are not the exact full-gate receipt, publication, deployment, live Gaia acceptance, physical
Android suspension/resume or actual screen-reader proof. No gates, limits or validation were waived;
no provider calls, private record inspection or unrelated operational changes occurred.

### Independent code approval; integrated gate pending (2026-10-18)

Final re-review approved the remaining bounded corrections without unresolved material findings.
Source-attempt credit now distinguishes actual calls from Demo or missing-reader skips, while an
invoked source that fails still receives its completed-attempt checkpoint. Both structured and legacy
ambient execution reuse the same prepared inputs, with public-factory tests proving once-per-source
preparation, sync/async parity and isolated ambient failure without repeated acquisition.

Final focused backend acceptance passed **70 suites / 1,074 tests**, retaining strict **100% across
all ten checked backend modules**. Full frontend acceptance passed **180 files / 2,958 tests** and its
declared coverage thresholds; Reports smoke passed **11/11** and Reports visuals **3/3**. Parent also
reran the final source-attempt/coverage/fail-soft cases (**19 tests**) and targeted lint after review.
These are code/focused evidence, not full-release acceptance. The exact integrated full gate and
immutable release/deployment chain remain required; live Gaia and physical Android checks remain
Owner verification rather than claims derived from synthetic tests.

### Immutable source and 3.14.2 reservation (2026-10-18)

The reviewed application source is frozen at `e02a5d44209f1f0f918ee4785243138d089b2b4c`.
The normal release-reservation tool first completed a non-mutating dry run, confirmed the new tag
absent in both GHCR namespaces, then appended **3.14.2** for that exact revision to the durable ledger.
The source checkpoint and reservation/documentation checkpoint remain in one integrated delivery
branch; the final candidate still requires its exact full local gate before push and normal merge.
Publication must build that reserved source, not an uncommitted checkout or a later documentation
revision. Publication and deployment have not occurred; the known healthy rollback remains 3.14.1.

### Integrated gate recovery and upstream reconciliation (2026-10-18)

The first exact integrated attempt at `06e7fe2b` failed and remains failed evidence: the Node corpus
reported six failed suites, 12 failed tests, 893 passed suites, 16,035 passed tests and 29 skipped
tests. One deterministic failure came from the new issue reference: the retained-internal rename
inventory expected four tracker URLs rather than five. That inventory entry and rationale were
corrected without changing its classification; the normal checker and targeted real-repository
regression passed.

An independent read-only environment review recommended process-local fixture validation rather
than weakening checks. The parent reran the unchanged permission and timeout suites sequentially:
108 tests passed and one remained skipped, with the existing deadlines intact. No backup
implementation, live records, retention, credential or deployment settings were changed for this
diagnosis. The original failing gate was not promoted to a pass.

While validation ran, upstream milestone PR #957 merged at `222a6daa`. Its separate owner-reviewed
C08-a delivery includes explicit permission-fixture modes and split negative scenarios under
unchanged deadlines, with its own recorded 39-command acceptance. It was merged unchanged into the
Reports integration branch. The only conflict was resolved by preserving the complete upstream
release-ledger prefix and retaining the original 3.14.2 reservation verbatim after it. No backup
implementation investigation or held production operation was performed by this Reports slice.

The original **3.14.2 → `e02a5d44`** reservation remains immutable, unused and unpublished. It will not
identify the corrected/integrated candidate or inherit that candidate's acceptance. A fresh release
identity will be selected through the normal workflow only after the corrected source passes its
exact gate; the upstream 3.15.0 reservation is also preserved. Current live preflight still reports
healthy 3.14.1, format 2; no Reports deployment has occurred.

### CLI qualification correction reviewed; fresh gate required (2026-10-18)

The second exact gate at `97c15b5e` cleared the inventory and permission-fixture failures but still
failed six migration-CLI cases at their default five-second deadlines; 903 suites and 16,123 tests
passed, with 29 tests skipped. That run remains failed evidence. An unchanged Babel-instrumented
CLI-only diagnostic passed all 14 cases, while pairing it with the large-report suite reproduced
three CLI timeouts. These focused probes establish context sensitivity, not a measured CPU or I/O
cause, and their global-coverage rejection was never described as gate acceptance.

The bounded correction changes only the CLI test: fixture construction, real preflight and already-V9
preparation are isolated in scoped hooks. Every hook and body retains its default five-second limit.
Fault injection, exact error classification, permission repair and clean recovery of the same failed
fixture remain together in a single five-second body. Separately timed setup increases the aggregate
workflow allowance; it is explicitly not an unchanged aggregate five-second SLA. The original usage,
`runIfMain`, fixture helpers and entire six-case SIGKILL suffix remain byte-identical to the baseline.

The successful CLI workflow is now three independent cases, with actual CLI dry-run output feeding
the token into apply and verify-forward on the same fresh database and backup path. Setup checks
actual CLI apply success and V9 schema, and already-V9 fault cases assert their real V9 premise.
Independent read-only security/test review approved the correction without material findings.
Parent final acceptance passed all **16 CLI cases** (exit 0, 10.207 seconds) and all **25 paired
instrumented cases** (57.732 seconds), with no test or hook timeout. The focused wrapper still exited
1 solely because repository-wide coverage was incomplete; that is not a full-gate pass.

No production migration, hardware, private data, configuration, scheduler or timeout policy changed.
The corrected, reviewed test and documentation bytes must now pass a fresh exact integrated gate
before any push, merge, publication or deployment. The unused 3.14.2 reservation remains unchanged.

### Capture correction and integrated handoff (2026-10-18)

The third exact gate at `0b57fb67` passed 904 Node suites / 16,131 tests, with eight suites and
29 tests skipped, but failed two Keeper visual captures; it is not full-gate acceptance. Controlled
comparison isolated the preceding Reports section's effect on Keeper's fractional capture origin,
without changes to Keeper content, styles, fonts or relative geometry. The independently approved
test-only wrapper at `1f3495ff` normalizes the measured capture phase, enforces subject invariants and
restores the page in `finally`. Parent qualification passed six focused and all 63 visual cases;
no golden, threshold, viewport or mask changed for this correction.

The Reports delivery handoff established a new sole integration owner. Staged reconciliation with
upstream `d09a0fa7` preserves incoming Keeper production bytes, its reviewed goldens, the Reports-only
shared style-guide changes, and the reviewed CLI setup isolation plus upstream's transaction fixture.
The complete incoming ledger prefix and immutable 3.14.2, 3.15.0 and 3.15.1 reservations are preserved.
Fresh controlled-snapshot visual qualification against the incoming goldens and the exact integrated
39-command gate remain required before push, merge or publication. The original 3.14.2 remains unused;
live Gaia and physical Android acceptance are still Owner-only, not established by synthetic evidence.

Owner-independent controlled snapshot qualification completed at candidate HEAD `00b4fc30` (tree
`87c9e997d63a251f48dc2839318909d54a52f530`, base `8fbfb3ef`): 25 focused tests, 6 focused visuals,
and 63 main + 2 Arcadia + 13 Evergreen visual cases all passed with exit 0; invariants, cleanup and
readmission passed, with no full gate run yet. The fresh live baseline was independently verified
healthy on release 3.15.1 (source revision `7cf90c074bee5b83ba7544464835db47049a03d7`, multi-arch
index `sha256:d2b582f2c0e7953093717f9a5c685d3af11764f4b167c38b93d698b6ee33f800`), running as
non-root `10001:10001` with 9 mounts and zero restarts. The original 3.14.2 reservation remains unused.

### Source gate passed; fresh 3.15.2 identity reserved (2026-10-18)

Integrated source `50117129808908c29ca2bca5358851e25eb14141` passed the exact 39-command full gate
in run `702c8e7e-1aa0-4a84-9806-8bb3e37aaf2e`, tree `d063a381dde86d757272030fb2cb60f2af0a2bfd`
(2,578.171 seconds). Independent receipt verification matched the candidate fingerprint, source,
comparison base, dependencies and toolchain, with all 39 commands passing. Node acceptance passed
908 suites / 16,172 tests (eight suites / 29 tests skipped); frontend passed 181 files. Functional
browser suites passed 229 + 2 + 12 + 7 cases and visual suites passed 63 + 2 + 13 cases.

The official dry-run/apply workflow confirmed both registry tags absent and reserved **3.15.2**
for that exact accepted source. The original 3.14.2 reservation remains immutable and unpublished.
The final ledger/documentation-inclusive tree still requires its own exact gate before push and
normal merge. Publication, reviewed image-only rollout and Owner acceptance have not occurred.

### Reports reliability rollout 3.15.2 deployed; backup topology and settings preserved (2026-10-18)

The Owner-authorized image-only Reports reliability rollout was executed and verified under outer
transaction locks, deploying release **3.15.2** (format 2, source revision `50117129808908c29ca2bca5358851e25eb14141`,
multi-arch index `sha256:f804c09f77aebe8629102bc3d6ad605e500e9d127a5dbef0f8a36c58bde0ac34`).
The rollout trusted and preserved the existing application baseline **3.15.1** (source revision
`7cf90c074bee5b83ba7544464835db47049a03d7`, index `sha256:d2b582f2c0e7953093717f9a5c685d3af11764f4b167c38b93d698b6ee33f800`).
No rollback was needed; guarded rollback to 3.15.1 was retained. No recovery overlay was restored,
backup internals were not inspected, and no data was rewritten.

**Publication, verification and merge:**

- Multi-arch publication to both container registry namespaces was verified independently: amd64 platform
  `sha256:81efa432699ced1088cfaa5dd9104d21d9affe2acee5787475e806c7c41565db`, arm64 platform
  `sha256:9311153ec644b75ba9ed9ce7784ef21a4ad4158d673cecc990dace4bebb86ca4`.
- Application source `50117129` passed its complete local 39-command gate in run
  `702c8e7e-1aa0-4a84-9806-8bb3e37aaf2e` (2,578.171s, tree `d063a381...`). The final ledger commit
  `fc4c7786` passed the 39-command gate in run `2ce53b10-f28c-4bf5-98c6-ab6972b68e34` (2,025.914s, tree `00f0d4ab...`).
  Push hook verification passed all 39 commands in run `600c45f1-38ae-421e-8e13-250fc7b10fcd` (2,003.235s;
  receipt retained in delivery artifacts).
- Application PR #961 merged normally as `084904d4ae54ee56b13558eaeab6a5ccbe02a8a0`, exactly matching
  accepted tree `00f0d4abf8aff3702cf410dc6b3205dd0ad0bb21`. Issue #945 is closed as an implemented
  delivery, not Owner acceptance. Master `protected: false` and empty required checks were verified;
  no check was bypassed. Hosted CI run 39150520661 failed before execution (all four jobs 0 steps)
  due to an explicit billing/spending-limit block; local acceptance remains authoritative.

**Private execution tooling:**

- Literal retargeting derived from historical sources was verified with all 171 networkless synthetic
  test cases passing with zero failures and zero skips. Rejected preliminary preparation was quarantined
  under private storage.
- Corrected baseline, toolchain pins and identity were independently reviewed and approved
  (`APPROVE_BOUND_IDENTITY` `a474f69f84e541d6e38f29009494147ff2dd6b2d76e438c97dce22eadbd06f49`), binding
  helper SHA-256 `8c22afa1d78628e2ea3380393af47cb0767d331d08c04c43ab38fb22b8d580eb` and envelope
  SHA-256 `ba7c287c7cf6f7f8ce65eabb1e934a7ded27475596c56b7a0a9e95cb7a5ef0e3`.
- Locked non-mutating dry run and apply both confirmed `health: true`, `evidenceRetained: true`,
  and `lockReleased: true` under outer transaction locks.

**Post-deployment independent verification:**

- Local container is healthy on **3.15.2** (format 2, source `50117129`), running as non-root user
  `10001:10001` with zero restarts. Parent post-deploy source parity matched 15 production JavaScript files
  against source revision `50117129`.
- Exact nine mounts preserved with fingerprint `0b90abbac27d539394386959300237b9c743a6de2f45d4132000bb7bda34ec82`.
  Two-file Compose provenance (`docker-compose.yml`, `docker-compose.internal.yml`), port publication (3003)
  and restart policy (`unless-stopped`) remain intact without the recovery overlay.
- Network MTU 1280 was verified. Full protected Config, HostConfig and environment preservation were
  verified by the reviewed envelope. Primary working tree preserves all 9 staged recovery files and
  untracked artwork in place, fast-forwarded to `084904d4`.
- Retained baseline 3.15.1 (`7cf90c07`, index `sha256:d2b582f2c0e7953093717f9a5c685d3af11764f4b167c38b93d698b6ee33f800`)
  remains available for rollback. The original 3.14.2 reservation at `e02a5d44` remains unused and
  unpublished; never repointed.
- No agent called external providers, inspected keys, auto-enabled AI features, or altered hardware,
  recovery, schema, or care records.

**Operational status & Owner verification checks (pending):**

- Deployment is complete and healthy; deployment is not Owner acceptance. Live Gaia 90-day generation,
  physical Android suspension/resume and real screen-reader announcements are not verified by synthetic tests
  and remain pending Owner verification.
- **Owner checks on deployed instance:**
  1. In Reports, verify supported 90-day generation completes on live Gaia data with realistic progress
     accounting and actionable error guidance on failure.
  2. Test physical Android background suspension and resume behavior during report generation.
  3. In **Settings -> 🤖 Keeper AI**, verify saved-key card status and Google data-use disclosure.
  4. Retest the saved model on prompt v3 / schema 2, and explicitly enable only after confirmed success.

## On-demand review and follow-ups execution brief (2026-10-15)

### Keeper-only rollout 3.15.1 deployed; backup topology and settings preserved (2026-10-18)

The Owner-authorized image-only Keeper rollout was executed and verified under outer transaction locks,
deploying release **3.15.1** (format 2, source revision `7cf90c074bee5b83ba7544464835db47049a03d7`,
multi-arch index `sha256:d2b582f2c0e7953093717f9a5c685d3af11764f4b167c38b93d698b6ee33f800`).
The rollout trusted and preserved the separate backup workstream's current baseline **3.15.0** (source
`0a30bf52280e522eab575d8ac717849a73eed567`, index `sha256:d5e742f023e546bb8edc4fd68aa03727f93a0856bc25e76cc064241689f2610a`),
not the earlier 3.14.1 release. No rollback was needed; guarded rollback to 3.15.0 was retained.
No recovery overlay was restored, backup internals were not inspected, and no data was rewritten.

**Publication, verification and merge:**

- Multi-arch publication to both GHCR namespaces (`ghcr.io/mv2sa/gaia-terrarium-tracker` and
  `ghcr.io/mv2sa/terrarium-tracker`) was verified independently: amd64 platform
  `sha256:7ef38c28fb3af295971baf7bde9054c51356291d2d0ad9b93e4188ddd16fece9`, arm64 platform
  `sha256:32ee9b967d25432d119d7ac8db67e99c28dc1368c1e72be7a53bdb8eef69f967`. Non-publishing
  reserved-source OCI rehearsal passed.
- Application source `7cf90c07` passed its complete local 39-command gate in run
  `e2154e4e-8b87-4400-b0c4-8527860be8ab` (2,710.140s, tree `1b185c8f...`). The final metadata
  commit passed the 39-command gate in run `31a4b203-ebeb-4b04-9f23-29312ea48082` (2,695.690s, receipt
  SHA-256 `1bf15d18a0df373e7d2733cc113b3f2eea64ce62d33ec50ea98c152e0ff6dc2f`).
- PR #958 merged normally as `0faa40b4047d6a2f92b80706bd004be9ab9ddbad`, exactly matching accepted tree
  `6317ee666a67d77cb14fb96ff935817a22be6bea`. Master `protected: false` and empty required checks
  were verified; no check was bypassed. Hosted CI run 39105901974 failed before execution (all four jobs
  0 steps) due to an explicit billing/spending-limit block; local acceptance remains authoritative.

**Private execution tooling:**

- Literal retargeting derived from original historical sources was independently reviewed and sealed
  (identity SHA-256 `3ec5e1c59db76660aca9715227e0b1c8e503e4cb33d91d6406e73ea53312ba61`, helper SHA-256
  `482911f8959d63aa543b18c889be3964aeb173ee91f946c215cf0f297162deca`, envelope SHA-256
  `e813ad8337dd910b23325229ef67b7d2ebb72a7d339da3b8d7011f6b7634c4b6`).
- All 171 networkless synthetic test cases passed (220,261.32 ms, zero failed, zero skipped).
- Locked dry run and apply both confirmed `health: true`, `evidenceRetained: true`, `lockReleased: true`.
  All 83 protected toolchain inputs, engine pins and outer lock pins remained unchanged.

**Post-deployment independent verification:**

- Local container is healthy on **3.15.1** (format 2, source `7cf90c07`), running as non-root user
  `10001:10001` with zero restarts. Source parity matched all 11 changed files against review hashes.
- Exact nine mounts preserved with fingerprint `0b90abbac27d539394386959300237b9c743a6de2f45d4132000bb7bda34ec82`.
  Two-file Compose provenance (`docker-compose.yml`, `docker-compose.internal.yml`), port publication (3003)
  and restart policy (`unless-stopped`) remain intact without the recovery overlay.
- Target-expected and observed protected Config/HostConfig representations matched
  (`fc0d1cdac67b183db352469b28a391282a5fd76be1eee4a3eadb4d37e71ca93e`).
  Network metadata matched (`ea7a49a694bb5377a86297b2758e137b14aaea240a74d9f431275a4ded518ba3`) and MTU 1280
  was verified.
- Byte-level `.env` comparison proved only `TERRARIUM_IMAGE_REF` changed; all unrelated bytes were preserved
  and no raw environment variables were emitted. Apply transaction `2026-10-18T07-46-05-212Z-2c0ad2b1c60ccfbf`
  completed at 07:46:38Z.
- No agent inspected keys or call counters, called Gemini, auto-enabled features, or altered Pi/hardware,
  recovery, schema, or care records. Upstream C08 baseline was adopted unchanged; Owner's decision to
  decline unrelated test repairs was honored.

**Operational status & Owner verification checks (pending):**

- Deployment is complete and healthy; deployment is not Owner acceptance. Real screen-reader announcements
  remain an unverified non-blocking follow-up. Hardware/Pi, recovery, schema, CV, data-rewrite and
  Save/history holds remain active. Issue #877 stays closed; issue #945 is outside this corrective scope.
- **Owner checks on deployed instance:**
  1. Reload application in browser.
  2. In **Settings -> 🤖 Keeper AI**, verify saved-key card displays compact status, remove action, and
     accessible Google data-use disclosure. Existing key and call counters remain intact in storage.
  3. Refresh candidates if needed, select/save a compatible model if required, and wait for any cooldown.
     Test the exact saved model against prompt v3 / schema 2, then explicitly enable only after success.
     No key re-entry is required to test.
  4. In Reports, test a preset question, verify grounded facts and follow-up turns, and check physical
     mobile controls and layout.
  5. If rejected, report only the static diagnostic reference code; do not capture private keys, raw
     responses, or report transcripts.

### Post-3.14.1 Owner acceptance findings: corrective slice in progress (2026-10-17)

The Owner completed release testing and reported an absent Settings heading emoji, redundant disabled
key-entry controls after saving a key, distant success/error feedback, a synthetic model test that
failed quantity validation before passing on retry, and repeated `quantity/UNSUPPORTED_QUANTITY`
rejections across preset report questions. Screenshots establish the Settings usability defects;
they do not expose the rejected payload or establish the exact live numeric failure.

**Approved outcome and evidence path:** show compact saved-key status and removal, with connection
controls restored only after removal; preserve accessible Google data-use information; place clear
feedback beside the relevant action; and accept supported, explicitly cited recorded quantities
without admitting invented values, conversions, incorrect units/signs, or unsafe care claims.
The Owner authorized implementation, independent review, exact local validation, normal PR/merge,
documentation, app-only milestone deployment, and safe cleanup. Deployment is not Owner acceptance.

**Ownership and dependencies:** one parent integration owner owns contracts, tracker/index,
verification, delivery and cleanup. Designer owns Settings browser sources, action-local feedback,
focused UI/browser tests and relevant visual assets. Backend Fixer owns quantity extraction,
validator citation consistency, synthetic-test schema alignment and backend regression tests after
read-only Oracle diagnosis. Independent review follows reconciled implementation. The separate
backup workstream and primary checkout's staged recovery changes/artwork remain untouched.

**Baseline findings:** networkless parent reproductions confirm an exact numeric answer cited through
`approved_source_views` is rejected by a redundant finding-only check, while adding that citation to
a finding passes. Exact canonical `millimetres`, temperature IQR and cadence-minute facts also fail
the current closed extraction map. Oracle additionally identified producer-backed telemetry,
container-inheritance and chronology gaps for bounded regression coverage. These establish false
rejection paths, not the cause of any particular private Owner response. No raw provider payload,
key, care record or private transcript is captured.

**Acceptance and holds:** run focused backend/UI/preset-and-follow-up journeys, mobile/keyboard
checks, independent read-only review, and the full exact-candidate `npm run ci:all` gate before merge.
Use the existing release ledger and dual-image publication checks; preserve the current backup
topology/settings under the reviewed image-only deployment boundary and retain verified rollback.
No agent provider calls, key inspection, automatic activation/retries, Pi/hardware operations,
recovery/schema activation, care/sensor rewrites, CV, Save/history expansion, or issue #945 work.
Completion hooks are available; periodic five-minute host-watchdog coverage is not exposed and
cannot be independently verified by this session. No monitoring sessions or polling loops are used.

**Verification progress (not release acceptance):** parent independently passed 59 Settings unit
tests, frontend build and bundle limits, followed by 14 Keeper browser journeys and three
style-guide viewport baselines. Independent visual review found the mobile test-failure notice
below the viewport despite those passing tests; Designer is correcting visibility and adding a
viewport-bound acceptance assertion. Those initial browser passes do not establish that correction.
Controlled-toolset preparation initially failed on missing explicit lint-tool paths, then on
group-writable dependency payloads from ambient umask `0002`. Both incomplete toolsets were retired
through the supported lifecycle. Re-preparation with command-local umask `0022` and the existing
trusted binaries succeeded; the parent independently resolved its pinned identity. No gate,
dependency pin, user configuration or permission invariant was weakened.

The revised Settings candidate independently passed 67 unit tests, 16 Keeper browser journeys,
frontend build/bundle checks and three style-guide viewport baselines. Independent screenshot review
resolved the initial mobile visibility finding using a 320px viewport, computed 32px root font,
retained Test focus and measured outcome bounds below the sticky header. Independent code review
then found stale enabled-success feedback after retesting disables AI; a bounded state/copy and
realistic-mock correction remains required before acceptance. Real screen-reader announcement
behavior is unverified and retained as a follow-up, not claimed from DOM assertions.

Parent verification of the corrected backend passed all 607 Keeper tests with 100% statements,
branches, functions and lines on the three changed backend files, plus complexity/dead-code and
architecture guards. The parent rejected overly broad clock-label admission and then added a
failing counterexample for genuinely nested untrusted profiles/bins before closing that bounded
guard directly. Production-computed telemetry now exercises initial and follow-up responses for
all six preset intents. A test-only split is required to meet existing file-size limits without
dropping evidence; independent backend review and the exact integrated full gate remain pending.

Independent backend review requested changes for two additional counterexamples: new minute-unit
matching misread numbered `Min temperature` headings, and hourly profiles' complete 24-label set
incorrectly authorized invented schedule times. Parent reproduced both. The bounded correction keeps
recorded schedule clocks separate from exact bin/statistic/value/unit measurement tuples, accepts
only a closed standalone hourly measurement clause, and preserves unsupported-minute rejection while
recognizing statistical list headings. Oracle independently checked same-sentence piggybacking and
cross-bin/statistic borrowing; those are explicit regression cases, not accepted limitations.
The prompt must describe the accepted clause and advance to v3 (schema remains v2), preserving keys
and counters while requiring a new Owner model test and manual enablement. Re-review follows those
corrections; no deployment or private compatibility test has occurred.

The v3 backend candidate independently passed 155 focused tests and the complete 775-test
Keeper/continuity subset across 34 suites, with 100% statements, branches, functions and lines on
all four changed backend files. Complexity, dead-code and architecture checks passed. Parent's
original static counterexamples now accept statistical `Min` headings and reject invented
lights-on times even when an hourly profile is cited. Independent security re-review is pending.
The Settings re-review confirmed stale enable-success removal but found that pre-dispatch cooldown
or busy failures can leave AI enabled; generic failure copy must not claim AI is off, and unavailable
canonical status must remain explicitly unknown. A state-neutral copy and pre-dispatch regression
correction is underway, preserving the visual design and existing per-action feedback.

Release preflight independently verified that the stock selected BuildKit builder can execute
the deployed image's arm64 Python import set using its bundled emulator: a non-publishing,
cache-only build printed `KEEPER_PREFLIGHT_ARCH=aarch64`. No privileged binfmt registration,
builder reconfiguration, host/client modification or application restart was performed. This is
infrastructure preflight only; the eventual reserved source still requires normal dual-image
publication and exact metadata verification after code review, local full-gate acceptance and merge.

**Integrated candidate ready for the full gate:** independent backend security review approved the
four frozen production files, independently reproducing real-producer empty-bin, cross-bin/statistic,
unit/sign, repeated-clock and schedule-piggyback boundaries. Parent retained the real-producer
empty-bin case as a passing regression without changing production code. Independent UI review
approved the state-neutral outcomes after testing cooldown/busy rejection while enabled and
unrecoverable canonical status. Parent matched all reviewed production hashes and independently
passed the 74 combined Settings/feedback tests, build/bundle, design/baseline, documentation and
size checks. The final parent rerun passed all 16 Keeper browser journeys and three style-guide
viewport baselines. The exact integrated full gate is next; no commit, merge, release reservation,
publication or deployment is claimed by this entry.
Screen-reader announcements remain an explicitly unverified non-blocking follow-up; live model
compatibility and enablement remain Owner-only after delivery, never inferred from mocked tests.

**Full-gate attempts and validation admission:** both full attempts against candidate tree
`3ae9c0df6c45d511dff1b8e05c67b2d0cf294fab` failed and remain failures. The first used the preparation
umask during validation, masking deliberately insecure permission fixtures, and encountered disk
timeouts. Normal validation umask with private scratch preserves those fixtures; all 79 affected
focused cases passed unchanged on tmpfs. The second full attempt cleared those failures but hit an
unchanged camera test's 20ms/30ms wall-clock assertion and a Blue Whale snapshot comparison whose
filtered lock entries still affect retained directory sizes on tmpfs. Parent reproduced the directory
metadata difference with synthetic files, and the camera plus Keeper unit suites passed together
(104 tests). Another active full validation was independently identified on the host; it is left
untouched while a one-shot kernel exit notification defers this session's next heavy run.
Read-only Oracle review supports a quiet, normal-umask, private disk-scratch preflight and complete
fresh full gate. No tests, timeouts, fingerprints, coverage thresholds or backup implementation are
changed or waived; passing portions of failed runs are not combined into release acceptance.

**Owner scope decision and blocked handoff:** the separate validation process and its known workers
exited. With normal umask and private disk-backed scratch, the quiet focused preflight still failed
`tests/materialize-edges.test.js:311` at its unchanged 60-second limit (78 other tests passed).
The Owner explicitly selected **Keep Keeper-only scope**, declining unrelated test/fixture repairs.
This session therefore does not alter the restore, Blue Whale snapshot or Overview timer tests,
does not retry the full gate blindly, and does not push, open a PR, merge, reserve or publish a
release, or deploy without complete acceptance. The reviewed Keeper implementation and documentation
are retained as a local checkpoint in the isolated corrective branch; primary's unrelated work is
preserved. Resume only after the gate owners resolve the unrelated blockers, with a fresh exact
full run before delivery. Deployment tooling is privately derived, synthetically tested and
derivation-reviewed only; real release pins/identity and apply authority remain unsealed.

**Upstream-qualified unblock, without expanding Keeper scope (2026-10-18):** after local checkpoint
`484ae423`, upstream PR #957 merged normally as `222a6daa`. Its gate-owner fixes establish actual
insecure permission fixtures, await existing rejection assertions, and split the compound restore
edge/capture cases while preserving original assertions and deadlines. The upstream PR records an
independently reviewed **39/39** exact gate, run `ba19adc9-751d-4b0e-926e-2b36613c448d`, accepted
tree `d47ab0436abf997993352d73def3a8e2da1d0914`. This session integrates that accepted baseline
unchanged; it does not author the unrelated repairs the Owner declined. All eleven reviewed Keeper
production hashes remain identical. A refreshed focused preflight and complete exact integrated
gate remain mandatory; the earlier failures are retained, not retroactively passed.

The separate upstream release reservation is **3.15.0**. Keeper must use the next appropriate unused
patch verified by the official reservation workflow, not the earlier unreserved 3.14.2 assumption.
Pending private deployment placeholders are not a release identity and cannot authorize execution.
Current backup topology/settings and all operational holds remain unchanged.

**Qualified application source and 3.15.1 reservation (2026-10-18):** the parent independently verified
the complete **39/39** local gate for application source `7cf90c074bee5b83ba7544464835db47049a03d7`,
accepted tree `1b185c8fcc3054bc5c0a264c041874b648fa323f` against upstream `222a6daa`, in run
`e2154e4e-8b87-4400-b0c4-8527860be8ab` (2,710.140 seconds). Every exact command passed, including
all three blocking visual suites. The accepted receipt SHA-256 is
`a3723b82f7e70a0f3839d18cedc9bbddaabc0dd1a224ec2c675f178cc8cce463`; it is distinct from both
retained failed attempts. All eleven independently reviewed Keeper production hashes remain intact.

The official release CLI checked Git tags and both GHCR namespaces, then reserved **3.15.1** for
that exact qualified application source with format **2**. Parent verification confirmed the ledger
append preserved all historical bytes verbatim. The reservation and this evidence update remain in
the same integrated corrective branch; a fresh exact gate must cover these final metadata bytes
before push and normal PR/merge. Reservation is not publication, deployment or Owner acceptance.
The application source stays pinned to `7cf90c07`, not a later ledger or documentation commit.

No provider calls, key inspection, automatic enablement or unrelated repairs were performed.
After a reviewed, gated and merged release is actually delivered, prompt v3 requires a fresh
Owner-controlled saved-model test and explicit enablement. Current backup topology/settings and all
operational holds must remain intact; pending private helper placeholders are never execution pins.

### Keeper-only rollout 3.14.1 deployed; backup topology and settings preserved (2026-10-17)

The Owner-resumed image-only Keeper rollout was executed and verified under outer transaction locks,
deploying the already reviewed, gated, merged and published release **3.14.1** (format 2, source revision
`b9d19432496b394beb085e898b3f00d3ebf33f16`, index
`sha256:96d468a93deceada117f97515ac96d9c190f66abc7aeabfa842d9e61e59bd129`). The rollout trusted and
preserved the separate backup workstream's current topology and settings without restoring the old
recovery overlay, inspecting backup internals, activating recovery or Raspberry Pi hardware, rewriting
care or sensor data, or altering agent configuration.

**Private tooling and verification:**

- Independent Oracle approval bound execution helper
  `42177dfd87d3f70414c976c8ed4697fa12b9bdcff4dd5952d7584c27b88e2c4c` and envelope
  `6e7760a2f6a40c021d897c3a89a74fd5811983b74ad788c031cad6619de6ac2c`. All 171 synthetic test cases
  passed in `final-171-acceptance.log` (176,413.459681 ms, zero failed, zero skipped).
- Historical 89- and 90-test candidates were rejected by independent counterexamples. The parent took
  ownership of the boundary and rollback core: resolving Moby CPU thermal-throttle conditional masks
  (20 paths preserved via public OS metadata without copying running values), pinned Engine build 29.1.3
  Ubuntu 4.1, pinned Compose canonical whole-JSON dollar decoding inversion once before comparison,
  Linux-only `ArgsEscaped` exclusion and empty volume zero-entry equivalence, and automatic IPAM
  request equality preserving allocated subnet and gateway.
- The old 10-mount guard and 3-file overlay were not restored; the verified rollout preserved the current
  two-file Compose provenance (`docker-compose.yml`, `docker-compose.internal.yml`) and nine mounts.

**Execution and independent live verification:**

- Apply executed detached from 2026-10-17T21:29:46Z to 21:30:13Z (exit code 0, identity SHA-256
  `18c496313f3aaa0d1fd1d0a05b16b8f90effef5ac1b1be6a61cb57dc7fb511ee`). Envelope output confirmed:
  `applied: true`, `dryrun: false`, `health: true`, `evidenceRetained: true`, `lockReleased: true`.
- Clean-environment post-deploy inspection confirmed the running container is healthy on **3.14.1**
  (format 2, source `b9d19432496b394beb085e898b3f00d3ebf33f16`), running as non-root user
  `10001:10001` with zero restarts.
- All nine persistent mounts are preserved with exact fingerprint
  `0b90abbac27d539394386959300237b9c743a6de2f45d4132000bb7bda34ec82`. Port publication (3003) and
  restart policy (`unless-stopped`) are preserved.
- Complete network metadata hashes match before and after apply (`beforeNetworkSha256 == afterNetworkSha256`),
  and MTU 1280 is preserved. Complete Config and HostConfig protected representations matched
  (`expectedProtectedSha256 == observedProtectedSha256`).
- On-disk mutation was strictly limited to the single `TERRARIUM_IMAGE_REF` assignment in `.env`,
  preserving all unrelated bytes; no environment values or keys were exposed.
- Source parity confirmed 23 of 23 changed production files match the reserved 3.14.1 source tree
  against baseline `482cffcd` with zero mismatches.
- Primary checkout staged recovery files (nine entries) and artwork `new.svg` (bytes, mode 33204, owner
  1000:1000) were verified completely preserved pre- and post-apply.
- Rollback baseline (3.14.0, revision `482cffcd`, image index `sha256:112fb0a4`) was retained guarded
  and not applied.

**Operational status & boundaries:**

- Deployment to 3.14.1 is complete and healthy; explicit Owner retest of the saved key/model against v2 prompt/schema,
  manual enablement, and physical mobile verification remain pending. Neither Owner acceptance nor live
  Gemini response generation is claimed by this deployment step.
- Application keys and counters were not inspected or edited by agents; no live provider API calls were
  made. Persistent mount identities are unchanged; private state contents were not dumped or rewritten.
- Existing operational holds remain strictly intact: issue #877 closed, issue #945 excluded, all
  Pi/hardware, recovery/schema, data rewrite, CV, and future Save/history expansion holds preserved.
- Base checkout at apply was `fe206c8e`. The delivery branch incorporates upstream through
  `f5365b6770f89c2fc519c6e3845348e4fad50a8b` unchanged, without reviewing or modifying the separate
  backup implementation. Branch/worktree cleanup remains parent-owned after the documentation PR merges.
- Full 39-command repository gate for this documentation PR is pending; historical hosted CI run
  39004099834 remains recorded as a billing block before execution.

### Keeper-only rollout resumed; backup topology remains authoritative (2026-10-17)

The Owner clarified that a separate backup-overhaul workstream owns the current backup topology and
explicitly selected **Resume rollout** in a fresh isolated worktree. This supersedes the earlier
deployment hold only for a reviewed Keeper application-image change that preserves the current
backup mounts and settings. It does not authorize recovery-mount restoration, backup implementation
investigation, activation, data rewriting, Raspberry Pi operations, or changes to agent configuration.

Fresh allowlisted app inspection still reports healthy 3.14.0 at the previously verified source and
image identity, with zero restarts and user `10001:10001`. Its Compose provenance names the base and
internal files, without the recovery overlay. The existing nine mounts, port publication and restart
policy are recorded as opaque fingerprints for preservation, not as defects to repair. The old
10-mount admission and forced recovery-overlay composition are not an appropriate rollout contract
for that current baseline. A separately reviewed envelope must instead prove preservation of the
current topology before and after the image-only change, reject concurrent drift, retain transaction
locks and guarded rollback, and expose no keys, environment values or private records.

The target remains the already reviewed, gated, merged and published 3.14.1 application source;
deployment has not yet occurred. Owner-only model retesting and explicit enablement remain separate.
Primary's staged recovery files and artwork remain untouched; all unrelated operational holds remain.

### Publication 3.14.1 verified; deployment held on mount drift (2026-10-17)

Reservation PR #952 merged normally as `7b850a22eea032681ae067e73fb2109b248a4d41`, matching accepted
candidate tree `1a4f4ef925c3db3437d5f57859e8c1c09d26edca`. All 39 local gate commands passed in run
`8be49145-5448-4f39-884f-2c0ae4f7cdbe` in 1,877.671 seconds. An initial gate run
`d6079d83-0262-4620-b924-ecebedf77586` on the same candidate tree failed only the `test` command, in
`tests/blue-whale-bw-c20-durable-qualification-trace.test.js:91` (expected `COMPLETE`, received
`INCOMPLETE`). It is recorded as failed and was not waived. An isolated six-test run and an unchanged
full retry (`8be49145-5448-4f39-884f-2c0ae4f7cdbe`) then passed, with no changes to tests, integrity
checks or pins.

Release **3.14.1** (format 2, source revision `b9d19432496b394beb085e898b3f00d3ebf33f16`) was published
to both GHCR namespaces (`ghcr.io/mv2sa/terrarium-tracker` and `ghcr.io/mv2sa/gaia-terrarium-tracker`).
The parent independently ran `verify-dual-image` and `verify-published-metadata`, confirming:

- Multi-arch index: `sha256:96d468a93deceada117f97515ac96d9c190f66abc7aeabfa842d9e61e59bd129`
- amd64 platform: `sha256:142146489b8a51750742e79c07c9545323b38f7c8029821f84639fee40efe9eb`
- arm64 platform: `sha256:cd22385f7e989a5ea10f183996b8c8fe25c63f5fc285014c8ce57fec3518f6b8`

**Deployment status: NOT DONE.** A non-mutating fresh dryrun failed with `ENVELOPE_EXECUTION_FAILED`.
Independent review confirmed a separate hard block: the live running container has nine mounts,
whereas the reviewed baseline specifies ten mounts (the target `/data/sensor-recovery` mount is absent
on the running container). The cause, intent, or prior operation is unknown; no narrative or intent is
assumed. The current live public instance remains healthy on version **3.14.0**, source revision
`482cffcd65f4ce63645ed743414c679a6de9d0a3`, format 2, image index
`sha256:112fb0a4ae9b36f9a6acfd559e49906df9eb72336d47e05d6ae8b34fed066000`, running as user
`10001:10001` with zero restarts and nine mounts. All toolchain binary, compose, checker, and helper
hashes match; the 10-mount guard was not weakened; no apply, provisioning, chown, recovery activation,
Raspberry Pi, schema migration, computer vision, or care/sensor data rewriting was attempted. Missing
dormant mount restoration touches the HELD sensor boundary outside image-only approval and requires an
explicit Owner decision under separate review. The Owner chose **Keep deployment held**; no restoration
review, mount repair or deployment is authorized by that decision.

**Operational status & boundaries:**

- Explicit Owner retest of prompt/schema v2 and manual enablement remain required only AFTER deployment;
  keys and counters were not read or changed by agents.
- The primary checkout was fast-forwarded to `master` `7b850a22` with before and after states of all nine
  staged entries/hashes and new `.svg` bytes/metadata preserved exact. Merged PR #951 and PR #952 local
  and remote branches were deleted.
- The closeout branch and worktree remain active pending gate and documentation PR; cleanup cannot be
  claimed until completion.
- Existing operational holds remain strictly intact: issue #877 closed, issue #945 excluded, all
  Pi/hardware, recovery/schema, data rewrite, CV, and history expansion holds preserved.
- Hosted application CI run 39004099834 (billing block) was not passed; reservation run status is not
  invented.

### Owner-feedback corrections accepted and merged; release 3.14.1 reservation (2026-10-17)

Application PR [#951](https://github.com/mv2sa/terrarium-tracker/pull/951) merged normally as
`b9d19432496b394beb085e898b3f00d3ebf33f16`. Its tree is exactly the accepted candidate tree
`0ebcc82be0dd76cc6b0a9a495a222b0c4b73cf0f`, against comparison base `bff9e698`. All 39 local gate
commands passed in run `4c65f483-dfc1-4dcd-bfdc-741a44abf096` in 1,895.953 seconds; the parent
verified the authoritative `current.json` acceptance receipt before merge. Focused verification
passed: 588 backend tests with strict 100% full coverage across all 28 Keeper suites, 295 frontend
tests in nine files, all 12 Keeper browser journeys, seven style-guide visual checks, and 50
networkless rollout fixture tests with independent reviews approved.

Hosted master CI run 39004099834 failed before execution: all four jobs have zero steps, with an
explicit annotation that jobs were not started because account payments failed or spending limits
need to be increased. It is recorded as blocked before execution, not passed or waived; local
39-command exact-candidate validation remains the repository's authoritative gate per contract.
Master `protected: false` and required checks empty were verified before PR #951 merge. The earlier
full gate run interrupted during Node tests after upstream PR #950 was not success; it is recorded
truthfully as incomplete without deleting history, while run `4c65f483` provides complete acceptance.

Release **3.14.1** is reserved for merged application source `b9d19432496b394beb085e898b3f00d3ebf33f16`
by `mv2sa`. Publication has not started; deployment is not done. This is an app-only release; v2
prompt and schema receipts require an Owner retest and explicit manual enablement in protected
Settings. The Owner's configured private key and call counters remain intact in server storage and
are never inspected or modified by agents; no live provider calls occurred. The verified rollback
baseline remains 3.14.0 (`482cffcd65f4ce63645ed743414c679a6de9d0a3`, multi-arch index
`sha256:112fb0a4ae9b36f9a6acfd559e49906df9eb72336d47e05d6ae8b34fed066000`). Existing operational
holds remain active: issue #877 stays closed, issue #945 (loading balance) is excluded, and all
operational holds (Raspberry Pi/hardware, recovery/schema migrations, data rewrites, computer vision,
history expansion) remain strictly in force.

### Owner-feedback corrective slice (2026-10-16; in progress)

Owner acceptance testing found malformed checkbox/switch geometry, inconsistent setup affordances,
and repeated rejected report answers despite a successful synthetic key/model test. The earlier
delivery receipts remain evidence of the previous candidate, not acceptance of these corrections.

**Approved outcomes:**

- Reports description spans the card width. Unconfigured copy becomes
  **Keeper AI is not available, set it up in Keeper AI Settings.**
- Keeper Settings uses the standard initially collapsed card. Remove the ordinary configuration-loaded
  banner and the candidate-access/no-fallback sentence from the setup step, retaining mandatory data-use consent.
- Repair native checkbox and switch geometry, label spacing, keyboard focus and visible disabled states
  across key consent, note inclusion, send consent and enablement. Enablement still requires a saved key,
  selected model and exact successful synthetic validation.
- Disable new-key entry while a key is saved; explicit removal clears and unlocks it. Saving a new key
  triggers one catalog refresh after consent/storage, not on typing or Settings entry. Keep model selection
  disabled until candidates are available; loading, empty and failed-catalog states offer an explicit retry.
- Successful model testing produces a current-context success toast. Explain/test request accounting:
  a single catalog page plus token counting and generation totals three provider HTTP requests, not three
  reviews or an assumed three-call synthetic test. Pagination and failures remain counted.
- Use visible change-question buttons and intent-focused choices with explicit expected outcomes.
  Preserve the factual-veterinary handoff boundary and report-scoped, page-only conversation lifecycle.
- Diagnose schema, citation, quantity, policy and truncation rejection separately through safe static reason
  codes; never display raw rejected output or log private prompts, responses or credential material.
  Establish a successful evidence-grounded initial answer and follow-up without weakening safeguards.

**Execution and verification:** one parent integration owner; Designer owns browser sources and UI tests;
Oracle provides read-only backend diagnosis before bounded implementation. Capture realistic computed
report fixtures, successful and adversarial response paths, exact per-action request counts, and mobile
320px/200%-text control dimensions. Then run independent review, the exact integrated local full gate,
normal PR/merge, authorized app-only release verification and safe cleanup. No live provider calls or
use of the Owner's key by agents are authorized by this slice. Existing token/daily/turn limits, privacy,
authorization and veterinary boundaries remain fixed. Issue #877 stays closed; #945 and all unrelated
operational holds remain excluded. Primary's nine staged recovery files and artwork stay untouched in
the separately approved clean worktree workflow. No production changes or new acceptance are claimed yet.

**Focused corrective evidence:** parent inspection reproduced legitimate rejection of canonical humidity
percentage-point deltas, canonical `grams` readings and numbered-list syntax. Bounded repairs now pass
540 Keeper tests across 27 suites with 100% statements, branches, functions and lines across the new
backend; complexity, dead-code, architecture and coverage-ignore checks also pass. The UI passes
280 focused tests, build, bundle/design and source lint checks. Browser control-geometry and visual
verification plus independent integrated review remain in progress. The exact prior live rejection
reason remains unknown; static diagnostic pairs will make any new rejection distinguishable without
exposing raw responses. New v2 prompt/schema receipts require an Owner retest and explicit enablement
after deployment, while preserving the saved key and allowance; no agent may perform those actions.

**Corrective backend review closure:** independent review identified four must-fix defects in the
first corrective candidate: overly broad ordinal stripping, coercible diagnostic fields and scope
leakage, inaccurate non-STOP finish categorization, and omitted chronology/continuity instructions.
All four were corrected and independently approved. Parent acceptance passes 588 Keeper tests across
28 suites with strict 100% backend coverage, plus a separate rerun of all 68 focused closure tests.
Only true field/newline Markdown markers are stripped, unit-qualified unsupported quantities still
reject, diagnostic fields must be primitive strings and belong to a validation-only error code, and
only `MAX_TOKENS` is labeled truncation. Literal ISO chronology and uncertainty guidance are restored.
This is backend closure evidence, not full-candidate acceptance or live-model compatibility proof.

**Final UI acceptance findings (open):** the focused browser and style-guide runs passed, but persisted
320px/200%-text geometry exposed a missing-consent error squeezed into an excessively tall flex row.
The UI lane is correcting error placement and adding an available-label-width assertion. Independent
protected-setup review also found that status-check 401 and evidence-lookup 403 responses retained a
previously valid protected conversation when cached client identity had not yet changed. Those read
paths must invalidate the active context/transcript on confirmed authority loss, preserve stale-response
guards, and keep a missing fact as a local lookup error. Parent reran 283 focused frontend tests; their
success does not close these new counterexamples. Full-candidate acceptance remains pending both fixes,
independent closure review and the exact integrated full gate; no corrective deployment is claimed.

**Final focused UI evidence:** the bounded consent-error placement and protected-page invalidation fixes
are implemented. Parent independently reran 295 frontend tests in nine files, all 12 Keeper browser
journeys and all seven style-guide cases successfully. Real-form assertions cover square 18×18px
checkboxes, 38×21px switches, separated labels, 44px-or-larger touch rows and full available label width
at 320px/200% text. Status/evidence denials clear the active review while stale denials preserve its
replacement; missing-fact errors remain local. All 12 normal visual baselines are byte-identical;
only the three intentional Keeper baselines differ from the prior release. The finite style-guide
height bounds retain measured headroom without cropping examples or weakening screenshot thresholds.
Independent final UI closure and exact full-candidate gates remain required before delivery.

**Independent acceptance and integration:** final backend and protected-UI closure reviews approved the
bounded fixes; parent browser, visual and focused evidence above remains valid. The first full run
passed 15,478 Node tests but failed the explicit design-review signal; no failed check was waived.
After guide/asset review the flagged design check passed. The flagged rerun survived a server restart,
then was deliberately interrupted when `master` advanced through unrelated PR #950. Its completed
28 checks passed, but it is not a full-gate receipt. The integrated candidate must include that upstream
work unchanged, regenerate only the shared project index and pass a fresh exact-candidate gate before
merge or publication. The separately derived app-only rollout copy passed all 50 networkless fixture
tests under parent rerun and independent baseline-only review; actual release identity, publication
verification and fresh locked admission remain prerequisites, not implied by that tooling approval.

### Exact delivery, release 3.14.0 and deployment verification (2026-10-16)

PR #947 merged normally as `482cffcd65f4ce63645ed743414c679a6de9d0a3`, exactly matching accepted tree `dbebf43ccebdbfd3617d40d45fdaa6837a445a27` with local gate `f4900a03-6bc9-4599-a5f6-38e6f64dc9ae` (39 passed commands in 2,217.509 seconds). Release-reservation PR #948 merged normally as `9c397bc0bb28d512212b4872d72184cdc5390414`, matching reservation tree `c106814d18c88de97c4a41ff680c9142e6043acb` with local gate `4f9d1ce4-8f19-4432-a2d6-e5552a6b89f5` (39 passed commands in 2,137.98 seconds). The release reserves immutable application source `482cffcd65f4ce63645ed743414c679a6de9d0a3`, not the later documentation commit. Hosted master CI run 38889854482 failed before execution across all four jobs due to an account payment/spending-limit block with zero steps run; it is not passed. The earlier upstream trace-qualification failure remains recorded; an unchanged-candidate full rerun passed without a waiver or BlueWhale source changes.

Both GHCR namespaces were verified for 3.14.0 (format 2):

- Multi-arch index: `sha256:112fb0a4ae9b36f9a6acfd559e49906df9eb72336d47e05d6ae8b34fed066000`
- amd64 platform: `sha256:9c611ea7c97bd837de57876e1a293af189603a51764577648930b12357f9fe45`
- arm64 platform: `sha256:5f87429897cb6070c7274de4ef7e92c00a29595f3f6a3212ff7217028ba916bb`

The rollout envelope was derived strictly from the reviewed 3.13.5 baseline using the unchanged canonical helper; historical originals remained untouched, all 50 networkless fixture tests passed under independent parent rerun, and Oracle APPROVE controls remained unchanged. Tooling validation enforced identity tool SHA matching rather than timestamp expiry, and wrapper receipts retained HASH shape only so that actual gate, merge, publication, and review contents were verified by the parent before apply.

The locked apply executed with `imageReferenceOnly` and `appOnly` flags (`applied: true`, `dryrun: false`, `health: true`, `evidenceRetained: true`, `lockReleased: true`). The verified 3.13.5 rollback baseline (`f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`, index `sha256:be8d0768f6ecf0aff283a692f3139d87d97e045f5eb7aad886f9c91eb6226be1`) is retained. Only the image-reference line changed; unrelated environment bytes remained identical under the verified wrapper controls, without exposing `.env` contents. All nine staged recovery files and brand artwork were preserved before and after primary fast-forward and apply. Network configuration (Tailscale-compatible MTU 1280), exposed ports, and 10 container mounts remained identical. No Raspberry Pi or hardware operations, schema migrations, data rewrites, credential rotation or computer vision activation occurred.

Independent live parent verification confirmed:

- The local endpoint reports version **3.14.0**, source revision `482cffcd65f4ce63645ed743414c679a6de9d0a3`, and format 2.
- Container is healthy with zero restarts, running as non-root user `10001:10001` with 10 mounts intact.
- Production source parity: all 48 changed production files in the running container match their git SHA-256 hashes against reserved source `482cffcd` (48/48, zero mismatch).
- Live auth Keeper state file is absent, confirming `configured: false` and `enabled: false`.
- The feature is disabled by default; deployment does not constitute Owner acceptance. No agent performed live Google calls or handled live keys.

**Owner verification and operational checks (pending):**

- **Settings -> Data & Support -> Keeper AI:**
  - Review Google's current data-use disclosures and the mandatory key-storage confirmation before entering a private key; saving it must not activate AI.
  - Select compatible Google model from catalog (e.g. `gemini-4-argon`); execute synthetic test against Google with exact stored key revision and model; manually enable only after successful synthetic test.
- **Reports workspace:**
  - Confirm *"AI can make mistakes. Check important findings against the evidence."* and the monitoring-not-veterinary-advice reminder remain visible.
  - Choose existing report; verify exact save and export parity against deterministic baseline.
  - Test pre-flight snapshot manifest, explicit consent dialog, generated insights, grounded facts, and ephemeral follow-ups (native ESM page-memory DOM state; refresh or discard cleanly terminates review session).
  - Verify turn cap (maximum initial turn plus 10 follow-up turns) and positive integer daily call cap (default 20 calls/day, single outbound request globally, 30-second account cooldown).
  - Verify zero outbound calls occur in disabled state before activation.
  - Verify Demo workspace uses synthetic local fixtures only (zero key reads, zero outbound calls).
  - Physical Android keyboard and mobile reflow require human physical verification (not claimed tested by agent).

**Closeout status:**
KA-00 AI projection completion and KA-02 on-demand review are delivered in 3.14.0 (disabled by default; Owner activation pending; AI Save and saved history held as future contracts). Branch and worktree cleanup is currently pending and will be completed by the parent after this closeout PR merges. The parent full gate is required for this documentation PR; no self-pass is claimed.

### Implementation accepted and merged; release preparation (2026-10-16)

PR [#947](https://github.com/mv2sa/terrarium-tracker/pull/947) merged normally as
`482cffcd65f4ce63645ed743414c679a6de9d0a3`. Its tree is exactly the accepted integrated tree
`dbebf43ccebdbfd3617d40d45fdaa6837a445a27`, including upstream PR #946 without changing the
reviewed Keeper implementation. All 39 local commands passed in run
`f4900a03-6bc9-4599-a5f6-38e6f64dc9ae` in 2,217.509 seconds, against comparison base `b4d5a9e3`.
The parent verified the exact receipt, tree and command statuses before merge. All 218 smoke cases
passed, as did the other browser suites and all blocking visual suites (63 core, two Arcadia,
13 Evergreen); strict backend coverage, frontend coverage, Python, structure and lint gates passed.
Independent integrated closure and mechanical-extraction reviews approved the implementation.

Hosted [CI run 38889854482](https://github.com/mv2sa/terrarium-tracker/actions/runs/38889854482)
failed before execution: all four jobs have zero steps, with an explicit account payment/spending-limit
annotation. It is not passed; local exact-candidate validation remains the repository's authoritative
gate. No protected check was overridden or disabled.

Release **3.14.0** is being reserved for exact merged source `482cffcd65f4ce63645ed743414c679a6de9d0a3`;
publication and deployment are not yet claimed. The release-specific rollout envelope preserves the
historical wrapper and uses the same unchanged canonical helper, while pinning the actual 3.13.5
baseline. Parent inspection and all 50 networkless fixture tests passed; independent operational
review approved the bounded baseline-only derivation. Hash checks enforce identity, not timestamp
expiry; receipt-content verification remains parent-owned. Fresh locked admission, immutable image
verification, health/revision checks and rollback evidence are still required before cutover.

The feature remains disabled by default. Owner-private key entry, exact key/model synthetic validation,
explicit activation and human acceptance remain separate. Issue #877 stays closed; #945 and all
unrelated operational holds remain excluded. The primary checkout's unrelated staged files and artwork
have been preserved. KA-00's AI projection and KA-02 implementation are merged; deployed outcome is pending.

The Owner authorizes this integrated milestone delivering KA-00 AI projection completion and KA-02
on-demand Gemini review with meaningful insights and page-only follow-ups UI in a single, useful PR.
App-only reviewed, gated, merged slice deployment is authorized. API key entry, model selection from
the Google catalog, synthetic validation testing, and provider activation remain strictly the Owner's
responsibility in protected Settings; no agent performs live calls or handles live keys.

**Settled decisions and operational boundaries:**

- **Issue #877 closed:** Tracking issue #877 was owner-closed on 2026-10-14 and remains closed.
  Subsequent roadmap obligations continue within this active project tracker without reopening #877.
- **Scope holds preserved:** Issue #945 (loading balance) is excluded from this slice. All other holds
  remain active: no Raspberry Pi or hardware operations, no disaster recovery or schema migrations,
  no care or sensor data rewrites, no host or OpenCode agent models changes, no OMOS changes, no
  background cron pipelines, no persistent conversation history or retention expansion, no retired
  computer vision subtracks, no autonomous device actuation, and no multi-provider routing tables.
- **Model selection & protocol:** Configured exclusively in Owner Settings from compatible Google
  catalog models (no report picker, no silent fallback). Active model identity is pinned per review
  session. Synthetic test against Google with exact stored key revision and model must succeed before
  enabling. Desired candidate is official paid `gemini-4-argon`
  (`https://ai.google.dev/gemini-api/docs/models/gemini-4-argon`); never invent model IDs. Calls use
  stateless `contents` with `store: false` logging override per official `/api/generate-content`
  (logging override only, no zero operational retention claim) and structured request config
  `generationConfig.responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: <JSON schema> } }`.
  No remote chains or tools.
- **Copy & provenance:** Provider terms accepted by Owner at key entry; review UI removes provider
  retention boilerplate. Standard copy: *"AI can make mistakes. Check important findings against the
  evidence."* and *"Gaia Terrarium Tracker provides environmental monitoring support, not veterinary
  advice."* UI shows accessible provider (`Google`) and model provenance directly without generic placeholders.
- **Ephemeral session lifecycle & limits:** Pinned immutable redacted report projection in server memory
  (never parse rendered Markdown / recompute raw math). Session bound to exact same account, workspace,
  and enclosure (no role bypass). Enforce current authorization every turn with post-await checks;
  key/model changes revoke. Native ESM page-memory DOM state (no browser storage); refresh/close ends review
  with best-effort `DELETE` cleanup, plus 30-minute idle and 2-hour lifetime fallback expiry. Maximum initial
  turn plus 10 follow-up turns. Ceilings: 16,000 input tokens, 2,000 generation tokens including thinking
  exact (Argon documentation warns low max output can truncate reasoning; never raise cap or fall back;
  incompatible models rejected). Previous Q/A is untrusted context. Notes opt-in before prepare and fixed
  per review; no photos or private paths. Strict whole-response 5-part schema, citation, and safety
  validations on every turn. Explicit AI Save and saved history deferred in this slice; retains 12-week
  roadmap future contract without activating retention. Configurable positive integer daily cap
  (default 20 calls/day; unlimited held as future option); every outbound Google HTTP request counts;
  current-day durable aggregates only; single outbound request globally; 30-second account cooldown;
  no hidden retries. Demo uses synthetic fixtures only: zero key reads, zero outbound calls.
- **Ownership lanes:** Backend fixer (`lib/keeper-ai/**`, `lib/services/keeper-ai.js`, `routes/keeper-ai.js`,
  tests), Designer (`public` sources, styles, review UI, mobile reflow), Docs lane (owned paths), Parent
  (integration, validation, read-only review, PR merge, app-only release).
- **Verification gates:** Mock Google contract + 100% backend wiring tests; real UI journey (prepare
  manifest display -> explicit consent -> initial turn -> validated insights -> evidence inspection ->
  follow-ups on desktop and mobile keyboards at 320px); strict secret, auth, snapshot, race, privacy,
  and cap gates; full `npm run ci:all` passing on integrated candidate before merge.

### Focused verification checkpoint — not delivery acceptance

The integration owner independently ran 122 backend tests with 100% coverage of the new Keeper AI
modules, the server wiring checks, and 118 focused frontend tests. Frontend build, bundle, design,
size, complexity, and architecture checks passed. Controlled toolset preparation succeeded after
supported explicit lint-tool inputs and a private process-local umask; no host configuration or gate
policy changed. Artifact review nevertheless found authorization/scope, provider accounting, and
safety-contract gaps missed by those tests. Independent security review and corrections remain owed;
the full integrated gate, final review, merge, deployment, and cleanup have not yet occurred.

Independent security review reproduced credential resurrection during asynchronous requests,
opted-out note leakage, missing target evidence, unsafe response acceptance, incomplete request
accounting, and body-decode timeout failures using synthetic data only. All 13 findings are must-fix
within this milestone, including the errors, Demo isolation, state-read and model-selection findings.
Correction ownership is separated: service/state/auth and HTTP composition; Google transport and
token accounting; deterministic projection/redaction and safety validation; and Designer-owned UI.
The integration owner will rerun the adversarial regressions and obtain an independent re-review
after all corrected writer lanes are reconciled. The deployed 3.13.5 application remains untouched.

### Restart recovery and parent-owned Demo lane (2026-10-16)

After the host restart, the Owner explicitly requested parent takeover of live Demo-session
revalidation. The host reported the retained session idle; its partial changes were preserved and
independently inspected. Current trusted session identity replaces stale request session tags before
the existing read-only Demo-workspace check, including between provider dispatches and publication.
The parent replaced a hand-copied wiring fixture with an actual server-composition test: activating
Demo during token counting prevents generation and leaves validation unset. The focused wiring/Demo
checks passed, as did all 520 Keeper tests with strict 100% new-backend coverage before that stronger
wiring fixture. All eight updated mocked browser journeys also passed. Independent closure review
is running; the exact integrated full gate and delivery steps remain owed. No provider was activated.

### Independent closure approval (2026-10-16)

The independent Oracle closure review approved the five final bounded findings: fresh production-wired
Demo workspace revalidation, clinical versus factual-handoff classification, whitespace-safe lexical
checks, post-turn authentication-loss invalidation, and canonical selected-period projection priority.
The parent reran 520 tests across 26 Keeper suites with 100% statements, branches, functions and lines
across the new backend modules, plus server wiring, architecture and coverage-ignore checks. The three
original baseline-bound files remain byte-identical to `6117424a`; no new native-pilot or digest
authorization is claimed. All eight mocked Keeper browser journeys passed after the final UI fixes.
This approval does not assert live Google compatibility, complete natural-language safety, full-gate
success or delivery. Exact-candidate `npm run ci:all` acceptance and remaining release steps are next.

### Full-gate iteration evidence (2026-10-16)

The full snapshot run with a test-compatible process-local umask passed all 15,400 Node tests
(855 passed suites; five skipped suites and 19 skipped tests) and strict backend coverage. It still
failed the structure stage on four new over-cap functions; no full-gate acceptance receipt was issued.
The initial private-umask run had masked deliberately exposed permission fixtures and was not accepted.
Transport parsing, response-schema checks and the Demo authorization decision were subsequently
extracted into cohesive helpers without changing APIs, error codes, raw-response guards or callback
timing. Parent-focused verification passed with 100% coverage, and the complexity, size, architecture
and dead-code checks passed. The exact integrated full gate must run again on these final bytes.

### Takeover checkpoint (2026-10-16)

The Owner requested the original parent resume after a model fallback. Before acceptance, the parent
is auditing fallback edits for privacy/safety regressions, broad suppression of browser errors, and
changes to pinned reviewed source-binding tuples. Prior focused passes are not independent approval
of those edits. Read-only lanes cover safety/source bindings, UI request lifecycle, and controlled
gate execution. Production remains unchanged. The exact integrated full gate, independent final
review, PR/merge, app-only deployment, revision/health checks and safe cleanup are still owed;
Owner-only key entry, synthetic validation and manual activation remain unchanged.

The parent independently verified the restored original authorization/source-binding bytes, 267
authorization/canary tests, 23 new audit regressions, 201 focused UI tests, eight mocked Keeper browser
journeys and seven style-guide visual checks. Actual generated reports with four to eight probes now
produce bounded projections with explicit omissions. Final independent review and typed-fixture
alignment remain in progress; these focused results do not replace the exact integrated full gate.

## Reports feedback execution brief (2026-10-15)

The Owner authorizes this bounded refinement through implementation, tests, independent review,
normal PR/merge, documentation, app-only deployment and safe cleanup. Earlier receipts below remain
historical evidence; they do not establish acceptance of this new candidate.

**Observable outcome:** opening Reports restores the enclosure's latest completed server-saved
snapshot without regeneration. The tab ends after climate/reference **What changed** cards, while
complete evidence remains in the exact Markdown download. Generation shows a cumulative,
left-to-right fill rather than stage-local resets or indeterminate bouncing. Limited recorded
periods remain useful and visibly qualified rather than hiding every available value.

### Settled scope and boundaries

- Remove **Saved configuration changes**, section inventory, full-details disclosure and inline
  Markdown viewer from the tab. Remove their rendering work, not merely their visible containers.
  Preserve the eleven section choices, climate/target summaries and complete downloaded evidence.
- Use real acquisition/calculation checkpoints and work counts, with monotonic cumulative
  workflow progress. Unknown totals hold the confirmed fill and show ongoing work. No elapsed-time
  percentage, fake ETA, artificial delay or second history scan just to count work.
- Prefer existing complete-date comparisons. When fewer than two supported complete dates exist,
  use distinct installation-local date windows clipped to the report interval, including partial
  dates. Show actual endpoint bounds, values and support/coverage. One window has no invented
  delta. Missing continuity stays unverified; changed producer/calibration stays non-comparable.
  Partial measurement/time coverage remains visible and is not a trend or causal conclusion.
- Keep one private server-saved complete deterministic report per canonical registered scope,
  including its exact Markdown. Owner/Keeper generation uses an authenticated mutation operation;
  latest retrieval and legacy generation remain read-only. No report history, schedule or AI.
  Preserve the previous slot on definite pre-publication failure. Distinguish post-publication
  durability uncertainty explicitly; reconcile by validated latest retrieval, never automatic
  generation retry or a false saved/previous-preserved claim. A restart preserves completed
  snapshots, not unfinished generation. Derived artifacts are excluded from backups and restore.
- Scope/account/workspace transitions must never expose another scope's saved result. A same-scope
  prior result remains downloadable during regeneration or failure. Draft choices do not relabel
  its recorded date/range/name/units. Demo uses synthetic responses without real persistence.

### Ownership, evidence path and delivery gates

Parent owns integration, shared HTTP/DTO contracts, documentation, independent acceptance,
release and rollout. Disjoint specialists own comparison/model/export logic, progress/acquisition
work, durable storage/routes/authorization, and frontend/design. Heavy validation stays serialized;
no root sessions or monitoring agents are created. Completion hooks are supported; the host does
not expose authoritative five-minute watchdog coverage, so that coverage is not promised.

Baseline is merged source `ab377aac`. Unrelated staged recovery source/tests and artwork were
returned to the primary checkout with exact blob/content verification before task edits; primary
`master` was fast-forwarded without including that work in this candidate. Focused model, storage,
authorization, backup-exclusion and frontend/browser checks precede the independent integrated
review and exact `npm run ci:all` gate. Review must cover failure/concurrency/restore boundaries,
partial dates/DST, source preservation, hydration races, no-reset progress, and exact download
parity. Intentional style-guide/mobile baselines move with the UI. Merge, immutable publication,
reviewed locked app-only rollout and actual revision/health verification remain separate gates.

### Focused verification and correction checkpoint

Parent independently passed **815 tests across 48 focused report/diagnostic suites**, with strict
100% statements, branches, functions and lines across report context, latest storage and persisted
response validation. Separate comparison/progress checks cover canonical supported intervals,
lineage, partial dates/DST, legacy compatibility and cumulative work progress. These checks overlap;
their counts are not summed as a repository total.

The complete native production report now passes the save/read boundary, including formatted saved
configuration values, Fahrenheit telemetry and registered room-reference evidence. Read validation
uses the same value formatter as the producer, accepts its bounded unavailable-reference reasons,
and preserves optional legacy endpoint fields without manufacturing data. A producer reason guard
keeps reference scopes and deselected sources explicitly not included; registered reference-scope
generation and exact latest readback are tested with real loader metadata shapes.

Parent also passed **172 focused frontend tests**, the frontend build and measured bundle gate,
**all eight Reports browser cases** and **three Reports visual cases** with the official prepared
toolset, `CI=1` and isolated servers. The unmocked browser case saves a complete synthetic report,
reloads it without another POST and downloads its exact Markdown. Browser checks cover delayed
and background completion, scope/history races, retained downloads after failure, keyboard access
and 320px at 200% text. Independent visual inspection passed all six desktop/tablet/mobile/large-text
captures; only the three intentional Reports baselines changed. Static images do not prove progress
motion or screen-reader behavior, and these are not physical-device acceptance claims.

Independent comparison/progress, storage/security and integrated source/UX reviews approve their
corrected scopes. Exact `npm run ci:all` acceptance still precedes release. Both newly oversized test
files were split without dropping cases or assertions; the parent preserved all 172 focused frontend
cases and 28 backend route/service cases. No size/dead-code baseline is relaxed.
The private app-only execution envelope was independently reviewed and its final mechanical
admission-order correction was verified with a failing-old/passing-new regression and **79**
synthetic helper/envelope tests. No live deployment step has run at this checkpoint.

### Immutable source reservation

Reviewed application source is frozen at **`f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`**, tree
**`d5c9c90f5429aa7a6d2c22beb587c7f6c5d1bb8c`**. The official reservation utility ran dry, checked
both GHCR namespaces and then appended **3.13.5** for that exact source. The original ledger prefix
is byte-identical. Data format remains **2**. This reservation is not publication or deployment;
it will not be retargeted if production code needs another correction. The integrated
ledger/documentation candidate still needs exact full local acceptance and normal merge.

### Full-gate corrections and bounded audit maintenance

The first complete execution did **not** pass: a restrictive parent-process umask changed deliberate
permission-test fixtures into private modes. Focused reruns with the normal test umask and safe
private scratch clear those failures; no permission guard, assertion or threshold is relaxed.
The failed run remains failed evidence, and complete acceptance is still required.

One independent static audit failure was caused by the reviewed Keeper authorization delta:
`GET /api/reports/latest` and `POST /api/reports` join the existing Keeper policy. The research
auth-source contract hashes the complete authorization file, so only the `v6` and `v6_birth` auth
digests change. Independent raw-byte recomputation and review justify updating precisely those two
literal evidence fields. Parent verification preserves every other source/AST/citation pin and all
21 writer-class definitions; the full fourteen-selection test is unchanged, and a negative canary
still rejects an altered auth digest. The focused audit/authorization/exclusion set passes **140**
tests across five suites. This is evidence maintenance, not Blue Whale admission, promotion,
enrollment rebinding or a new writer class. All Blue Whale operational holds remain in force.

The audit metadata lives under `tools`, which the release build excludes. The immutable
**3.13.5 → `f6bbb0a7`** reservation remains unchanged; publication must build that exact reserved
source, not relabel a later amended checkout. Additional test-only work closes new composition and
service error-path coverage: parent verification passes **630 tests across 49 suites** with strict
100% coverage for the diagnostic service/router, and **134 tests across 21 suites** with strict
100% coverage for application/restore/registry composition. The composition test reads the actual
production restore fence and callback, including epoch increments and prior-callback preservation;
it does not substitute a copied implementation. Another exact integrated gate remains required.

### Browser gate closure

The normal-umask full run passed **813 Node suites / 14,567 tests** and **174 frontend files /
2,658 tests**, but failed six smoke checks; it remains failed evidence. Two legacy Reports smoke
fixtures now return canonical saved/absent envelopes and assert fresh saved targets, range metadata
and exact Markdown instead of the removed detail UI. Their busy, abort, history and stale-result
checks remain intact.

The other four failures were unchanged Timelapse style-guide content captured at a different
fractional document origin after the preceding Reports example changed height. A test-only capture
adjustment preserves the subject's DOM, computed/pseudo styles and relative geometry; production,
goldens and comparison tolerances are unchanged. Parent independently passed **all 33 focused
Reports/Overview/Settings browser cases**, then **all 14 Settings cases** against exact baseline
assets with the same corrected test. Both runs used the officially admitted toolset and isolated
runtime directories. The final integrated candidate still requires exact full-gate acceptance.

### Complete visual-suite closure

The next full run passed all **210 smoke cases** but exposed two Data Protection element-capture
differences in the complete visual suite. Independent old/current rendering confirmed identical
Data Protection DOM, resolved styles and relative geometry; preceding Reports content changed only
the fractional document origin. A bounded test helper restores the measured capture origin without
restyling the subject and restores its temporary preceding-flow adjustment in `finally`.

Parent independently passed **all 63 visual cases**, reran the same helper against exact old and
current assets at desktop/mobile/tablet widths, and verified all **185 visual golden files** remain
byte-identical. No screenshot tolerance, production code or golden was changed. This closes the
focused visual gap; the corrected integrated candidate still needs exact full-gate acceptance.

**Holds retained:** no provider/AI activation, Pi/hardware operation, recovery/schema/migration,
care/sensor-history rewrite, credential change, retention expansion or GC. Deployment is not Owner
or physical Android acceptance. No full-gate acceptance, release publication or deployment result
is claimed at this checkpoint.

### Test-only EX03 transport race closure

Parent causal investigation and verified private `parent-results.json` receipt resolved the
intermittent EX03 composed smoke reset as a narrow Playwright `APIRequestContext` keep-alive
connection-pool boundary race. Playwright reused a socket idle for ~6,000.45 ms; the matching server
socket's 6,000 ms idle timeout fired ~3.18 ms after dispatch, producing an `ECONNRESET`
before request parsing. Server connection handling, lifecycle and shutdown remained healthy with no
source or application error; fixture shutdown did not initiate the reset.

The permanent correction is strictly test-only: `tests/helpers/ex03-inventory-transport.js` sets
`Connection: close` exclusively on the two eight-request original-inventory GET batches and uses
ordered `Promise.allSettled` settlement so all concurrent tasks resolve before propagating failure.
Ordinary API requests retain their normal reusable transport. No retries, timeout changes or relaxed
assertions were introduced; all status, SHA-256 inventory, cursor, stale-URL, scope-isolation and
Pi-count assertions remain intact. Temporary diagnostic files were archived privately (manifest
SHA-256 `f5f4606d91e04c2e4578ce56a8e256429857c47a3e1d23f6aaa0c9376d5cc2c2`) and removed.
`tests/helpers/ex03-composed-fixture.js` and `tests/helpers/ex03-composed-server.js` are restored
byte-identical to HEAD. Application source is completely untouched and remains frozen at immutable
**`f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`** (reserved as **3.13.5**); all **185 visual goldens**
remain unchanged.

Parent verified the fix with **6 passed unit tests** (`tests/ex03-inventory-transport.test.js`),
the whole EX03 spec at **20/20 passed** (four repeats across four workers with zero retries), and the
full smoke suite at **210/210 passed** (four workers, zero retries). All failed full-gate evidence
is preserved; exact `npm run ci:all` has not yet passed. Publication and deployment remain pending.
All operational holds and separate Owner/physical Android acceptance remain retained; no full-gate
acceptance, release publication or deployment result is claimed at this checkpoint.

### Upstream integration and pre-delivery gate status

The initial full gate run **`78cc262e-bed7-4a6f-93b7-21389394e431`**, candidate tree
**`2d3ba00e88aa9ac23fffb9060e3142aa3a107e19`**, failed `npm run check:deadcode` because the new
inventory transport test imported transitive `playwright` rather than the declared `@playwright/test`
package. Before fail-fast aborted the run, Node passed **814 suites / 14,573 tests** (5 suites and
17 tests skipped), and the completed frontend and Python commands passed. Lint, vision pytest,
browser and visual stages did not run after fail-fast. This run remains failed evidence; no
acceptance receipt is claimed.

The test-only import was corrected to declared `@playwright/test`; parent verification confirmed the
6-test inventory suite and `npm run check:deadcode` pass with no dead-code baseline or rule relaxed.

Upstream PR #942 (`875d8490`, Blue Whale v11) merged on remote during gate execution. Normal task
integration preserves all v11 metadata and retains the reviewed application source freeze at immutable
**3.13.5 → `f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`** exactly. The new upstream care executable
closure hashes `lib/authorization.js` and `lib/arcadia-contract.json`. Parent's independent raw
SHA-256 reconstruction of all 15 selection tuples exactly matched upstream when substituting only
those two modified files. Narrow integration evidence maintenance updates precisely two authorization
and five care literal digests; every other tuple, inventory, citation, AST pin and all 21 writer
identities are preserved, with raw proof verified in private `upstream-audit-raw-proof.json`.

Parent independently passed **93 tests across four focused audit/closure suites**, including positive
selection checks and authorization/Demo-contract byte-drift canaries. The new canaries live in their
own focused file; the upstream writer-dispositions test stays byte-identical and below the soft cap.
An exact final integrated gate
remains required. All operational holds and separate Owner/physical Android
acceptance remain retained; publication and deployment remain pending.

### Collector comparison snapshot correction and gate status

The integrated full gate run **`d62b933f-16d6-4dee-97c3-8ce753c5c5b9`**, candidate tree
**`4983fef6632d576fe81f42f4aac0e9f1891966e6`**, failed two newly integrated upstream weight-preference
process/collector suites at import. In coordinator comparison base snapshots, `git diff HEAD`
includes the intentional deletion of `public/app/features/reports/evidence.js`; the collector assumed
every modified path exists on disk. Node passed **827 suites / 14,812 tests** (2 suite failures, 5
suites and 17 tests skipped); all structure, lint, frontend and Python commands (including vision
pytest) passed, while browser and visual suites did not run. Actual failure evidence was archived
privately and remains failed evidence.

A narrow tools/test-only collector correction records explicit legitimate Git deletion tombstones
with their HEAD preimage SHA-256 included in the aggregate. Missing required inventory/observer entries
and unreadable or arbitrary missing inputs continue to fail closed; dangling symlinks and permission
errors are strictly refused. No application source was modified, the removed viewer was not restored,
no audit inventory or gate was weakened, and the source freeze at immutable
**3.13.5 → `f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`** remains exact and unchanged.

Parent verified **11 collector tests** and lint pass. Independent read-only review approved the
bounded collector diff with no material findings. Parent then passed both affected suites in the
official isolated comparison-base snapshot: **68 passed tests, 2 skipped**, with the removed viewer
absent and post-run source/dependency integrity verified. This focused result is not full-gate
acceptance; the complete exact integrated gate remains required. All operational holds and
separate Owner/physical Android acceptance remain retained; release publication and deployment
remain pending.

### Overview-idle smoke clock correction and gate status

The full gate run **`169af05a-13e3-4ac8-81b4-a0d096d4fa1b`**, candidate tree
**`4d4c30ed9d0ebbaa73d8ebca9a0c843ef04bb2f6`**, failed two `overview-idle` smoke cases with
`clock.pauseAt Cannot fast-forward to past`. Across the run, smoke passed **208 cases** (2 failed),
while Arcadia (2), Evergreen (12) and Owner (7) browser checks passed; all repository structure, lint,
Node, frontend and Python commands passed. Node reported **829 passed suites / 14,880 passed tests**
(5 suites and 19 tests skipped). Visual suites did not run, and no acceptance receipt is claimed;
failure evidence was archived privately and remains failed evidence.

Root cause analysis identified a test harness race: the test read `Date.now()`, then dispatched
`pauseAt(currentNow + 50)`. Under concurrent gate load, Chrome DevTools Protocol (CDP) dispatch delay
can exceed 50 ms, making the target timestamp appear in the past relative to the browser clock.
Because Playwright's officially documented `clock.pauseAt` advances and pauses directly, the permanent
correction is strictly test-only: parent changed only `tests/smoke/overview-idle.spec.js` to audit
`initialActivity`, jump directly via `pauseAt(initialActivity + exact 4h)`, and assert that evaluated
`Date.now` equals the target timestamp. Original assertions—including exact 4-hour no-reload,
+1 ms single reload, URL parameter preservation, navigation guard and loop prevention—remain intact.
No arbitrary timing margin, retry loop, timeout relaxation or application change was introduced.

Application source remains frozen at immutable **3.13.5 → `f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`**
without alteration. Parent independently passed the complete 11-case overview-idle spec four times
across four workers with zero retries (**44/44 passed**) in the official isolated snapshot, with
post-run source/dependency integrity verified. The exact integrated full gate remains pending. All operational
holds and separate Owner/physical Android acceptance remain retained; release publication and
deployment remain pending.

### Exact acceptance, merge, and immutable publication (3.13.5)

The final integrated **39-command** local gate passed in run
**`8868e592-4118-41f9-88f8-01f6f3d78267`**, candidate tree
**`0de5e9ade9c97944da1bd95b43fb9ad059b80fc0`**, in **2,177.995 seconds**. Parent inspected the
official receipt, every command status and toolchain reuse before proceeding. The full Node corpus
reported **829 passed suites / 14,880 passed tests**, with **5 skipped suites and 19 skipped tests**;
all **210 smoke cases** passed, and all visual suites passed (**63** core, **2** Arcadia, and **13**
Evergreen visual checks). All repository structure, lint, frontend and Python commands passed cleanly.

Integration **PR #943** merged normally as
**`7d9db3aaef664bd41cea1099b29705fd21873cee`**. The actual merged tree exactly matched the accepted
candidate tree `0de5e9ade9c97944da1bd95b43fb9ad059b80fc0`; the merge completed with no admin override
or check bypass. Hosted **CI run 38816378603** failed before execution across all four jobs due to
an account payment / spending-limit block with zero steps run. It is **not passed**; local acceptance
is the authoritative gate, and this records the hosted constraint rather than a general waiver.

The official publisher built detached reserved source
**`f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`** for **3.13.5**, format **2**. Both GHCR namespaces
(`ghcr.io/mv2sa/terrarium-tracker` and `ghcr.io/mv2sa/gaia-terrarium-tracker`) were verified:

- Multi-arch index: **`sha256:be8d0768f6ecf0aff283a692f3139d87d97e045f5eb7aad886f9c91eb6226be1`**.
- amd64 platform: `sha256:13ebb2d100d6a9605eb329056a66e7e8ad779f1bd079190a198fd5e3c6ef1e87`.
- arm64 platform: `sha256:de68fe530019f591f1f2fdb2ccae46b341914f4cdb824420248b336757af0329`.

Parent verified **36 production file hashes** against reserved source `f6bbb0a7` in a temporary
networkless container, and confirmed the intentional deletion of `public/app/features/reports/evidence.js`
(the removed inline viewer is absent).

### Locked app-only cutover and post-deployment verification (3.13.5)

Operational evidence retains the three review attempts; the final admission-order finding was closed
by parent mechanical regression proof, not a fourth review. The envelope/helper suite passed **79**
synthetic tests. Preflight failed closed before any deployment mutation when the root-owned `curl`
binary differed from its recorded hash. Independent package verification matched its exact bytes to
`curl 8.18.0-1ubuntu2.8`. Only the private curl pin was refreshed; all other pins, wrapper code and
helpers remained unchanged. The failed preflight receipt was preserved, and 79 regression tests plus
a fresh locked dry run passed before apply.

The locked apply executed with `imageReferenceOnly` and `appOnly` flags:

- Target reference updated to `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:be8d0768f6ecf0aff283a692f3139d87d97e045f5eb7aad886f9c91eb6226be1`.
- Rollback target is verified 3.13.4 index `sha256:541575499ec020ec59b2176a76a4f4504b42a5a085d376ea60bbc148128f0624`.
- Unrelated `.env` content bytes remained identical; file permissions stayed mode `0600` with a single hard link.
- Both transaction locks were released, and execution evidence was retained.
- Primary checkout state preserved all nine unrelated staged recovery files and artwork.

Independent post-deployment verification confirmed:

- Local and external endpoints report **3.13.5**, source revision **`f6bbb0a75c0da1b575e7df095107c7f766bdc3fc`**, and data format **2**.
- The container is **healthy with zero restarts**, running as user `10001:10001`.
- All **ten mount destinations and modes**, exposed ports, network bindings and Tailscale-compatible **MTU 1280** remain intact and unchanged.
- Live inspection matched all 36 production file hashes against `f6bbb0a7` and confirmed the inline viewer remains absent.

**Operational boundaries preserved:** no Pi or hardware operations, no provider or AI activation,
no recovery/schema/migration execution, no care or sensor history rewriting, no credential rotation,
and no retention expansion or garbage collection.

**Owner verification and holds:** check saved snapshots after refresh and on another device, with
the exact Markdown download and no regeneration; confirm the tab ends after **What changed** and
progress fills cumulatively; inspect honest partial values for short/sparse ranges, including narrow
layouts and background/resume on physical Android. These human checks remain separate. Deployment does not claim
Owner acceptance. Documentation acceptance is recorded separately in its PR receipt; tracking issue #877 was owner-closed on
2026-10-14 while subsequent roadmap obligations continue in this project tracker.

## Reports diligence delivered as 3.13.4 (2026-10-14)

### Reviewed source, exact acceptance and normal merge

All eight findings below are repaired and independently approved by GPT-6.1 Sol: security review
covered DD-01/02/03/06; production integration review covered DD-04/05/07/08. Corrections also
preserve known partial target bounds in structured Markdown and suppress a contradictory supplied
real-room context in trusted Demo. These source reviews are not themselves deployment evidence.

The final integrated **39-command** local gate passed in run
**`fdf40301-71e7-4e1e-ab56-1d2a4b77ff09`**, candidate tree
**`9edfe84f0e4f847073aa11215d61b693a1f7b8ce`**, in **1,713.528 seconds**. Parent inspected the
official receipt, every command status and normal receipt reuse before committing. The full Node
corpus reported **795 passed suites / 14,161 passed tests**, with **5 skipped suites and 17 skipped
tests**; this is not a zero-skip claim. Strict backend coverage and all three blocking visual
commands passed without weakened thresholds, altered baselines, deleted guards or relaxed timeouts.

An earlier run passed its individual commands but was rejected by the coordinator after isolated
Python imports wrote **27** bytecode files (**766,514 bytes**) into the fingerprinted toolset. That
run remains failed evidence. Parent hashed the exact files and ran the triggering 20-test suite
with stable before/after candidate identity, then reran the unchanged candidate. All generated
runtime bytes remained fingerprinted; no exclusion, permission workaround or production edit was
used. Both accepted and rejected evidence are retained outside removable worktree metadata.

Repair **PR #938** merged normally as
**`f3121502a8caadcb31d0da313433a1672026380b`**. The actual merged tree exactly equals the accepted
tree above and the predicted merge tree. Reserved application source
**`f18316f74a9b5b1f4ef0bb9eb2aeb4069174ce2c`** is an ancestor; its immutable reservation was not
retargeted. This merge used no admin override or required-check bypass.

Hosted **CI run 38600856026**
failed before execution: all four jobs have zero steps and an account-payment/spending-limit
startup annotation. It is **not passed**. The exact local gate is the required pre-merge evidence
for this bounded delivery; this records the actual hosted limitation, not a global CI waiver.

### Immutable publication and actual app-only cutover

The official publisher used detached reserved source `f18316f7` for **3.13.4**, format **2**.
Parent independently reran both official publication verifiers and pulled the immutable index:

- Both GHCR namespaces: **`sha256:541575499ec020ec59b2176a76a4f4504b42a5a085d376ea60bbc148128f0624`**.
- amd64: `sha256:cba379fb86c3825ba3852d0abbc3006342193b5042bd16baae5b5ab24d0bf412`.
- arm64: `sha256:ccefd581a1eec50e793c7f41d1104276370b3b612d05443b9190d28b2886f733`.

A networkless, read-only, volume-free temporary container matched **37 production-file hashes**
against the reserved Git source, covering the original refinement and all diligence repairs.
The publisher's own trap cleaned its detached build source. The unchanged script was invoked with
Bash because its tracked mode is non-executable; no permission or repository configuration changed.

Independent Sol operational review approved the private execution envelope after exact-command and
dependency-resolution corrections. Parent independently passed **22** envelope tests, including
the real pinned helper's synthetic apply and verified rollback under one retained exclusive flock;
the underlying unchanged helper also passed **29** safety tests. The envelope pins preflight module
resolution and dispatches outer and nested Compose calls directly to the verified executable.
It retains the existing shared lock through verification/rollback, excludes inherited application
and Compose overrides, and does not create, replace, chmod or reclaim that lock.

The strict locked dry run verified a healthy **3.13.3 / `333b6109`** baseline and an image-reference-only
plan. Approved apply changed only the immutable image reference and recreated only the app using
the existing ordered base/internal/dormant-recovery profile. The actual rollback baseline remains
3.13.3 index `sha256:86eabb70be6ee08c696d1409d8cd865fe00c832c3555606856423e6a37c8c8a2`, not a
same-version namespace alias emitted by compatibility verification. Exact private preimage backup
and transaction evidence were retained; both transaction locks were released normally.

Parent independently verified after cutover:

- Local and external `/api/version` report **3.13.4**, full **`f18316f7…`** source above and format **2**.
- The app uses the exact published index, is **healthy with zero restarts**, and retains
  `10001:10001`, `unless-stopped`, the port binding, network identity and **MTU 1280**.
- All **ten mount mappings and modes** match the pre-deployment baseline, compared by destination
  rather than Docker's incidental list order. All **37 live source-file hashes** match reserved Git.
- Only the image-reference environment line changed; unrelated bytes, owner/group, mode 0600 and
  single-link safety are preserved. Primary-checkout staged Blue Whale bytes and untracked artwork
  remain untouched. No reset, stash, forced cleanup or unrelated configuration change occurred.
- No AI/provider activation, Pi/hardware operation, recovery/schema/migration, private-care rewrite,
  credential change, retention or GC was performed.

### Owner verification remains separate

The corrected application is now actually deployed; this does not assert Owner or physical Android
acceptance. Automated browser/visual evidence is recorded above. OpenChamber had no connected
drivable browser client; an optional ad-hoc synthetic preview did not complete and is not counted
as acceptance. Owner checks on the deployed app:

1. Open Reports and change the header enclosure: old results are invalidated and no independent
   enclosure picker changes the report scope. Generate a report and confirm one honest progress card.
2. At a narrow/mobile width, inspect Day/Night and any configured Basking cards: no horizontal
   overflow, explicit missing bounds and consistent readable values in the downloaded Markdown.
3. Inspect **What changed**, full evidence and download: factual range-scoped changes, explicit
   unavailable/completeness limitations and no execution, causality or welfare-certification claim.

The earlier briefs and receipts below remain historical records. Their statements that deployment
was pending describe those earlier checkpoints; the actual cutover evidence above supersedes them.

## Due-diligence repair and deployment brief (2026-10-14)

The Owner authorized addressing the Sol audit findings and then deploying. The clean repair branch
starts at `356312f3`; the primary checkout's unrelated staged recovery edits and artwork are left
untouched. Parent owns integration, configuration privacy, shared reference identity, documentation,
acceptance, release and deployment. Disjoint specialists own sensor/provenance repairs, Markdown
compatibility/disclosures and the legacy Night-humidity rendering repair. Reviews remain independent.

**Correction to earlier delivery claims:** PRs #936 and #937 merged the refinement and a repository
receipt; they did not deploy it. A fresh version read still reports **3.13.3 / `333b6109`**, predating
the refinement. The historical gate below covered tree `f8b33b6e`, not the later merged tree, which
also contains upstream Blue Whale tools/tests. Runtime paths match that accepted implementation,
but the trees are not identical. The historical "zero skips" wording is incorrect: its Node run
reported five skipped suites and sixteen skipped tests. Hosted workflow `38570856154` did not
execute tests: its jobs have no steps and an account-payment/spending-limit startup annotation.
Neither that hosted result nor the current runtime establishes refinement delivery or Owner
acceptance. Historical receipt text is retained below with these explicit corrections.

| Finding | Required observable repair | Owner / state |
| --- | --- | --- |
| DD-01 | Only documented public configuration paths/shapes and safe scalar values enter projected events, summaries, records or Markdown. | Integrated regressions verified; independent Sol security approval |
| DD-02 | A canonical predecessor contributing to the first date is counted and included in producer/calibration continuity. | Exact contributor/changed/missing predecessor regressions verified; Sol approval |
| DD-03 | Empty canonical reads with progress succeed with zero counts and a nullable timestamp. | Empty and positive first-page regressions verified; Sol approval |
| DD-04 | Legacy single humidity bands apply to both phases; partial known bounds survive structured Markdown with an explicit missing counterpart. | Frontend and export parity verified; Sol approval |
| DD-05 | Latest and historical room context share one exact registered reference identity; lookup failures and trusted Demo do not trigger guessed-source requests. | Real-reader and contradictory supplied-context regressions verified; Sol approval |
| DD-06 | Every retained reader mode reports actual reference acquisition identity and available/empty/failed/not-acquired outcomes, without extra reads. | Filesystem, JSON syntax, row-shape and timestamp faults verified without existence guessing; Sol approval |
| DD-07 | Exported humidity/profile helpers accept original argument signatures and preserve legacy output. | Populated legacy byte comparisons verified; Sol approval |
| DD-08 | Empty configuration Markdown retains the 100-event limit and unknown-history qualification. | Empty/unavailable/deselected export regressions verified; Sol approval |

Parent acceptance before release freeze: **48 focused backend suites / 722 tests** passed with
100% statements, branches, functions and lines across all ten functionally changed backend modules;
**152** focused frontend/seam tests and **16** Reports/idle browser cases passed. Build and measured
bundle checks passed at **531,010 / 573,440** main-JS bytes and **157,704 / 171,008** CSS bytes.
Existing source-size warnings remain visible; no new soft-cap file warning, baseline exception,
blanket ignore, weakened coverage threshold, timeout change or assertion deletion was accepted.
Independent Sol reviews approved DD-01/02/03/06 and DD-04/05/07/08 after corrections. This is focused
acceptance, not the full integrated gate, publication, deployment or physical Android acceptance.
The unchanged parameterized app-only rollout helper also passed all **29** synthetic safety tests;
fresh source/image/rollback binding and the shared deployment lock remain prerequisites for apply.

### Immutable repair source and release reservation

Reviewed application source is frozen at **`f18316f74a9b5b1f4ef0bb9eb2aeb4069174ce2c`**, tree
**`8d75d0b452bd16e1aef1cf551609b28b7ead3046`**. The official reservation utility ran dry, checked
both GHCR namespaces and the Git release identity, then appended **3.13.4** for that exact source.
The prior ledger prefix is unchanged. Format remains **2**. This immutable reservation is not
publication or deployment, and it will not be retargeted if another production change is required.
The integrated ledger/documentation candidate still requires its exact full local gate and normal
merge before publication and the authorized, locked app-only rollout. The last verified live
revision remains 3.13.3 / `333b6109`; the new runtime must be verified rather than inferred from merge.

Evidence path: reproduce focused failures before fixes; independently rerun real-reader, projection,
export and UI regressions; preserve strict backend coverage without deleting guards or weakening
assertions; independent Sol re-review; run the exact integrated 39-command local gate once the
production candidate is final; normal PR/merge with applicable protected-check assessment; immutable
release reservation/publication; reviewed locked app-only rollout with a fresh rollback baseline;
verify actual version, revision, source assets, health and preserved runtime/data bindings. Only
then record deployment and give Owner checks. Physical Android and Owner acceptance remain distinct.

No AI/provider activation, hardware/Pi restart, sensor-authority/recovery/schema operation, migration,
care-data rewriting, retention change, credential change or GC is authorized. The existing app-only
deployment authorization does not lift any unrelated operational hold. Completion hooks are active;
the host does not expose verification of five-minute watchdog coverage, so that coverage is not
promised and no polling or monitoring sessions substitute for it.

## Reports refinement execution brief (2026-10-13)

**Authority:** the Owner approved complete implementation, verification, independent review,
necessary PRs/merges, documentation, milestone app-only delivery and safe cleanup for this
refinement. The first delivery's source and operational receipts below remain historical evidence.
The clean refinement branch starts at `ffef585d`; unrelated primary-checkout staged recovery work
and untracked artwork remain unchanged. No private screenshots or care records become fixtures.

**Observable outcome:** Reports follows only the selected header enclosure; one in-card loader
reflects real server work; concise sensor/target cards have no horizontal scroll; numerical
presentation is readable and consistent with Markdown; a factual, date-scoped change summary
replaces prominent retrospective schedule counts without AI or causal/welfare claims.

- Scope: remove the independent Reports picker. Header changes invalidate previous work/results.
  Conflicting or unknown explicit legacy scope must remain visible and blocked until explicitly
  resolved, never silently fall back to real default data. Backend reference compatibility remains.
- Presentation: keep only “Monitoring support, not veterinary advice.” as the compact Reports
  notice; move repetitive explanatory copy into keyboard/touch-accessible information disclosures.
  Missing, unavailable, partial and unconfigured values remain explicit beside their data.
  Day/night and optional configured basking targets reuse the sensor-card pattern and stack on
  narrow screens. Round presentation, not source/calculation values; preserve count, duration,
  temperature/delta, percentage-point, small-nonzero and threshold-direction semantics.
- Evidence: compare supported-time means for the earliest/latest comparable complete local dates
  within the selected period, using canonical supported intervals from the same acquisition.
  Preserve dates, coverage, contributing counts, DST and partial-date semantics. Recorded producer/
  calibration discontinuity blocks comparison; missing continuity provenance remains unavailable,
  not invented certainty. Configured, registered room-reference evidence is secondary context,
  acquired once per required source and never guessed from a setpoint or another enclosure.
- Configuration changes: filter the existing retained change log by valid timestamp and the exact
  half-open report interval. Preserve eligible saved before/after values and selected-section
  boundaries in structured details and Markdown; no report-only latest-15 cut. The source retains
  at most 100 events, so no captured event does not prove no change, and historic completeness is
  unknown. Saved schedule edits are not proof that equipment ran or caused a measured difference.
- Progress: genuine acquisition/calculation/records/formatting boundaries and known completed
  units; indeterminate where the denominator is unknown. No elapsed-time-derived percentages or
  ETA. Keep request identity, cancellation and deadlines; use one live status inside the card.
- Mobile: the reported Android one-second unfocus failure no longer reproduces. Add delayed
  request, hidden/visible, blur/focus and background-completion regressions first; do not introduce
  speculative persistence, job or lifecycle frameworks to conceal an unconfirmed cause.
- Work graph: parent owns contracts, composition integration, documentation, admission,
  independent acceptance, review, release and delivery. Parallel frontend/design and backend
  writers have disjoint paths after baseline and contract freeze. Heavy validation is serialized;
  Agent Enablement admission work remains deferred. No root or monitoring sessions are created.
- Monitoring: completion hooks are available; the host exposes no periodic-watchdog capability
  status, so five-minute coverage is unverified. Do not substitute polling/sleep loops or monitors.
- Evidence path: focused frontend/model/route and scope/unit/continuity/date/selection tests;
  synthetic desktop/mobile/keyboard/background journeys; reviewed intentional visual baselines;
  exact integrated `npm run ci:all`, independent review, protected-check assessment and merged-tree
  verification. Published image/source/health/binding and rollback evidence remain separate from
  local acceptance and Owner acceptance.
- Holds: AI/provider/key activation, weekly/history, fleet/troubleshooter, CV, archive retirement,
  Pi/hardware, sensor authority, recovery/schema, credentials, retention and GC remain untouched.

### Delivered refinement evidence (2026-10-14)

**Exact local acceptance and normal merge:**
The final unchanged 39-command release gate passed under run **`33a9daa8-e50a-4556-b09b-f35701e1f0bf`**,
tree **`f8b33b6ef01b06a1ae416b97038dbd27078dda24`**, with zero skips and all 39 commands passing:

- Node unit and coverage suites: 782 test suites / 13,870 passing tests with strict 100% backend
  coverage across statements, branches, functions, and lines.
- Frontend test suite: 173 files / 2,630 passing tests with v8 coverage (95.09% statements, 88.26%
  branches, 96.87% functions, 98.09% lines).
- Browser suites: 207 smoke tests, Arcadia browser (2), Evergreen browser (12), Owner browser (7),
  Playwright visual tests (63), Arcadia visual (2), and Evergreen visual (13).
- Architecture, complexity (no functions > 120 lines), dead-code (Knip 0 findings), documentation
  context budget (375/375), and JS/CSS bundle ceilings (530.98 kB / 573.44 kB JS, 157.70 kB / 171.00 kB CSS)
  all passed.

PR #936 merged normally as **`a9dd2b352f0d77fe89dc2881686a75e2fc9711b1`**, resolving tracking issue #877.
Application source `ab8fd91fc08bbe1b61491ad5e84c7377bdbf7ab7` is an ancestor. Between the
accepted candidate and merge, no production files differ.

### Owner verification tests for Reports refinement

1. **Header enclosure scoping:** Open **Reports**. Confirm that the report automatically follows the
   active header enclosure. Confirm the separate scope dropdown selector has been removed. Switch
   enclosures using the header enclosure switcher; verify previous report results/work are invalidated
   and the Reports header reflects the newly selected enclosure.
2. **Single in-card progress loader:** Click **Generate report**. Confirm there is only one progress
   indicator located inside the card, showing genuine stage labels and work counts; verify no duplicate
   status appears outside the card, and no estimated time percentage or ETA is displayed.
3. **Target card layout:** Inspect the saved targets section. Confirm that Day and Night targets (and
   basking targets if configured) render as cards mirroring the sensor observation cards. On mobile
   viewports (<=390px), confirm target cards stack vertically without horizontal scrolling or wide
   nested data tables.
4. **Readable numbers:** Confirm air temperatures round to at most one decimal without trailing zeros
   (e.g., 24 °C, not 24.0 °C), relative humidity displays percentage points for deltas, durations display
   in readable hours/minutes, and small values preserve sign/direction (`+<0.1 °C`).
5. **What changed summary:** Inspect the "What changed" section. Confirm it displays factual
   supported-time mean differences between the earliest and latest complete installation dates within
   the selected period, accompanied by dated configuration change events, with no causal or clinical
   claims.
6. **Notice copy & disclosures:** Confirm the persistent disclaimer reads "Monitoring support, not
   veterinary advice." with additional explanatory qualifications accessible through disclosure toggles.

## Current execution brief (2026-10-12)

The Owner authorized implementation, verification, independent review, PR/merge, milestone app
deployment and safe cleanup of the approved **on-demand deterministic Reports workspace**. This
authorization supersedes the earlier planning-only hold for the deterministic KA-00/KA-01 slice;
it does not authorize Gemini, weekly scheduling/history, fleet triage, troubleshooting, historical
archive retirement, CV, sensor-authority changes, recovery, or data migration.

- Observable outcome: Owner and Keeper can select any registered enclosure/reference zone, choose
  existing presets or a custom range up to 366 days and granular sections, read a structured summary
  and full evidence details, and download the same deterministic evidence as Markdown without AI.
- One integration owner: parent session owns contract freeze, shared composition/navigation wiring,
  generated assets, documentation, exact-candidate acceptance, independent review and delivery.
  Backend report and designer workspace lanes have disjoint implementation ownership after discovery.
- Isolation: `omos/keeper-reports` starts at `621de457`; the primary checkout's pre-existing recovery
  edits are preserved. Report reads consume existing sensor interfaces; no storage/authority changes.
- Verification: focused model/export parity and scope/Demo/failure tests; frontend state/navigation
  and browser/visual evidence; final exact integrated `npm run ci:all` before merge. No gate waiver.
- Delivery boundary: reviewed, gated application-only deployment, revision/health and rollback
  evidence; no Pi deployment or changes to existing operational holds. Deployment is not acceptance.
- Runtime monitoring: completion hooks are available; five-minute watchdog qualification is not
  exposed by this session's tool interface and remains unverified. No polling or monitor sessions.
- Frozen contract: [Reports workspace](../features/reports-workspace.md), version
  `keeper-report-v1`, one calculation for structured evidence and Markdown, separate `reportScope`.
- Current state: discovery reconciled; disjoint backend report, designer workspace and mechanical
  shell/navigation writer lanes admitted. Parent retains documentation and final integration.
  Controlled-toolset preparation hit the host temporary-filesystem quota during compilation;
  disk-backed subprocess scratch and a private creation umask resolved the quota and package-mode
  failures without changing gate code or checks. Independent toolset integrity verification passed
  (39,562 files; 2,167,044,850 accounted bytes). Focused tests may borrow existing dependencies;
  only exact coordinator acceptance is full proof.
- Baseline: pinned upstream `621de457` passed nine unchanged reporting suites / 119 tests in an
  isolated source snapshot: telemetry/evidence, event-response, exclusions, daily consistency,
  fallbacks, diagnostic API, historical identity, demo diagnostics and report periods. This is
  focused baseline evidence, not full-gate acceptance of the implementation.
- Owed sequence: reconcile all writers and run their acceptance commands; integrated frontend build,
  browser/visual evidence and full local gate; independent review/corrections; PR/merge/protected-check
  verification; app-only milestone deployment with rollback/health/revision evidence and Owner tests;
  documentary delivery receipt and safe merged-branch/worktree cleanup.
- Integration checkpoint: parent reran six focused URL/shell/seam/scoping suites (43 tests) and
  changed-source ESLint successfully. Artifact review identified a requested-scope entry mismatch
  and duplicated URL/request orchestration in the app shell; the integration lane is correcting
  these before acceptance. The corrected integration passed parent acceptance: seven suites /
  49 tests and production-source ESLint, with scoped form entry/history tests and thin shell wiring.
  Parent also verified the bounded date-error adapter: two focused suites / 17 tests and ESLint;
  only the allowlisted range error code survives a bounded response, never raw exception text.
- Backend checkpoint: parent reran five report/parity suites (80 tests), architecture and source
  lint successfully. Expanded focused behavior checks passed eleven suites / 151 tests, but their
  changed-module coverage remains below the strict 100% contract. Inspection also found the new
  route group absent from the production mount. Independent security/data-integrity review is
  active on stable backend files; mount, complete evidence parity and coverage corrections remain
  owed before final acceptance. The independent reviewer reproduced the missing mount and
  inventory/roster/note parity failures; corrections and a subsequent re-review are required.
- UI checkpoint: parent independently reran four focused suites / 60 tests, source lint and the
  frontend build successfully. Size, dead-code, docs-size, CSS and HTML checks pass. Integrated
  checks identified backend complexity, main-bundle headroom and the summary temperature seam;
  backend/UI corrections are active, including real desktop/mobile browser acceptance. Bundle
  budget adjustment awaits final measurement and waste review, not removal of required behavior.
- Corrected backend acceptance: parent verified 46 suites / 599 tests with 100% statements,
  branches, functions and lines for all nine changed/new backend modules. The real server tests
  prove Owner/Keeper Reports access, unchanged legacy Owner-only boundaries, unknown-scope rejection
  and synthetic Demo isolation. Architecture, complexity and production-source lint pass.
- Corrected UI acceptance: parent verified four suites / 67 tests and all three isolated mocked
  browser journeys (desktop, 320px mobile, retry/scoped navigation/unknown deep link). These exercise
  complete 35-record details, exact download without another generation, and no horizontal page
  overflow. Production acquisition is established by backend tests, not the mocked browser fixture.
  Independent backend re-review and screenshot analysis are active; final header date-control
  adjustment, golden visual review, full candidate gate and delivery remain owed.
- Independent screenshots: desktop and 320px mobile passed visual analysis with no material
  clipping/readability issue. Final header behavior passed parent unit acceptance (four suites /
  75 tests). A browser rerun overlapped the in-progress length-reader refactor and could not boot
  that interim server; it is not candidate evidence and will be rerun after the writer finishes.
- Remaining security finding: canonical length-reader policy errors (unsafe paths/hard links,
  read limits and concurrent changes) must produce unavailable sections with no contradictory
  records. An explicit shared read/model result is replacing the capture proxy; adversarial tests
  and independent re-review remain required. Prior mount/inventory/note findings are resolved.
- Artifact measurement: upstream `621de457` measured 500,591 JS / 146,571 CSS bytes; corrected
  Reports measured 519,749 / 155,378 using the same dependencies. Reviewed waste removal/shared
  helpers add no dependency. The budget records the feature delta and approximately 10% headroom,
  preserving all required evidence, safety copy, accessibility and interaction behavior.
- Frontend corpus: 172 suites ran; 2,543 tests passed and one old four-tab assertion failed.
  The assertion now checks the exact five-tab order and its five-test focused suite passes;
  full frontend acceptance will be established by the integrated gate after production corrections.
- Independent frontend review reproduced a Fahrenheit delta/rate error (fan rebound treated as
  an absolute reading), mixed units on direct event-change fields and humidity changes labeled as
  relative percentages. Explicit measurement/change classification and Celsius/Fahrenheit/percentage-
  point regression tests are being added. Parent independently ran the reviewed ten-suite set /
  123 tests and reproduced the faulty formatter; independent re-review remains required.
- Final corrections: parent verified canonical single-read length reporting (43 focused tests,
  100% length-module coverage) and diagnostic integration (212 tests, 100% service coverage).
  Unsafe paths/read limits/concurrent changes now return unavailable with no partial records;
  source bytes and deliberate external appends are preserved. Deselected records are omitted as
  well as Markdown (25 focused tests; 100% model coverage).
- Independent approvals: security review approves the bounded backend after real-service
  adversarial/deselection reproductions; frontend review approves explicit temperature change/rate
  conversion and humidity percentage-point semantics. Parent reran their acceptance commands:
  seven backend suites / 52 tests and ten frontend suites / 148 tests, all passing. No approval
  covers deployment or substitutes for the full local gate.
- Current state: production writers are reconciled; integrated Reports/Arcadia browser and golden
  visual checks are running. The exact staged full gate, PR/merge, release identity/publication,
  app-only deployment verification, delivery receipt and safe cleanup remain owed.
- Integrated browser acceptance passed the three Reports journeys and both authenticated Arcadia
  journeys after the length-read correction. Final source measurements are 521,046 JS / 155,378 CSS
  bytes; finite budgets retain measured headroom. Standard visuals passed 56 unrelated cases but
  exposed the required showcase's height/ARIA contracts. Measured style-guide heights are
  25,178 / 37,718 / 28,337 pixels (desktop/mobile/tablet); finite approximately 10% capture headroom
  preserves complete examples. Named showcase sections and direct Reports visual baselines are
  being completed, without changing existing pixel tolerances or assertions.
- Final context parity inspection reproduced a regression against legacy export: saved enclosure
  `general_instructions` disappeared when there was no applicable resident/reference scope. The
  existing profiles switch must retain this generic keeper context while resident-linked fields
  remain not applicable. A bounded model/renderer correction and independent re-review are active.
  Two adjacent Data Protection snapshot changes are being independently compared before acceptance.
- Final context verification: parent verified 136 focused tests at 100% model/service coverage.
  Generic enclosure instructions are retained without resident attribution; corrupt reference or
  empty-resident baselines now produce unavailable generic context with identical failure text in
  the section and full Markdown. Proven ENOENT retains N/A, and resident-only sections remain N/A.
  The last bounded security re-review is pending; no further production implementation is planned.
- Visual acceptance: parent verified all seven style-guide tests without snapshot updates,
  including direct whole-widget Reports baselines at desktop/mobile/tablet. Independent image
  review approves all three new baselines and both adjacent Data Protection renders (desktop 1px
  origin/height shift; no content, warning, action or contrast regression). Arcadia's two and
  Evergreen's thirteen visual tests pass unchanged. Mobile evidence tables stay locally scrollable
  and the final column is tested reachable; a stronger scroll cue remains a non-blocking follow-up.
- Candidate freeze: final security re-review approves mixed reference/empty-resident baseline
  failures, successful generic context, ENOENT and deselection. Parent reran its six-suite /
  46-test acceptance plus architecture, complexity, dead-code and coverage-ignore checks. Backend
  and frontend independent approvals, image reviews and intentional baseline acceptance are complete.
  The integrated release candidate will bind one immutable application source and release identity
  before the exact full local gate; nothing is published or deployed by that reservation.
- Release identity: application source `8a44b789504967659fb842fc4bbca57dc1ca556f` is frozen as
  version **3.13.0**, app-data format **2**. The normal reservation utility checked both GHCR
  namespaces and the Git tag, ran dry first, then appended the immutable ledger reservation.
  Earlier ledger bytes are preserved. Publication waits for the integrated exact gate, merge and
  applicable master CI; the source is not rebuilt from a mutable checkout or retargeted later.
- First full-gate result: candidate `dff0f38e` failed the EV-04 rename inventory because four new
  frontend tests duplicated the retained internal app-context namespace literal. Node ran 13,421
  passing tests, one failure and fifteen existing skips; no full-gate receipt was accepted. The
  tests now import the existing runtime-context accessor instead of adding namespace exemptions.
  Focused acceptance passes eleven frontend tests, forty-four rename tests and the real rename
  checker. Production behavior and independent code/visual approvals are unchanged.
- The unused **3.13.0** reservation is retained verbatim and will not be retargeted or published
  from that ungated source. After exact acceptance, the corrected immutable application source
  will receive a **3.13.1** reservation. No image publication or live deployment has occurred.
- Corrected full-gate run: all 763 executed Node suites / 13,422 tests passed with strict backend
  and expanded coverage acceptance (fifteen existing skips); all 172 frontend suites passed.
  The gate reached browsers and found seven outdated smoke expectations: the removed Settings/
  Overview report modal and four-tab single-row navigation. Equivalent Reports idle/busy/cancel/
  stale-session, lengths/preferences and critical-tab checks are being migrated; five-tab text
  reflow retains exact geometry, readable labels, touch targets and no overflow. Other browser
  journeys passed (Arcadia 2, Evergreen 12, Owner 7). No full acceptance receipt was published.
- Deployment preparation remains non-mutating: canonical three-file preflight and pinned rollback
  image availability passed. The reviewed operation holds one shared flock across env/update/up/
  verification/rollback, scrubs Compose overrides and changes only the image reference. A private
  env-only transaction utility passed ten synthetic tests; implementation security review is active.
  No live env, service, authority, credentials or hardware has been changed.
- Smoke migration accepted: parent independently ran all four affected browser files together,
  47 tests passing. Independent review confirms equivalent idle/busy/confirmed-abort/stale-session,
  exact download, length preference/query, no-auto-generation and critical-tab guarantees. Measured
  five-tab reflow is exact (3+2 narrow normal, five wider normal, 2+2+1 at 200% text), with all
  controls/whole-word labels visible, 44px+ targets and no overflow; no production CSS change.
  The foreground tool timeout was not test failure: the original run was allowed to terminate,
  then a bounded background rerun produced the verified complete result. Full gate rerun is next.
- Env transaction implementation is independently approved at its recorded private source hash;
  parent repeated all ten synthetic tests. Capture/prepare buffers remain private, uncertain
  commits stop before `up`, rollback is pinned and the full operation holds one lock. Final runner
  code and exact 3.13.1 source/digest binding remain prerequisites for any live operation.

### Corrected source acceptance and release binding

The exact corrected source tree `191120ea994a1c7900409a1a796a73bb6287fb63` passed all 39 local
commands under run `c17f6f6a-72e2-40de-be9b-0f6509909df1`. Committing the identical accepted tree
produced application source **`4cef1409b72a7bd7ebc1bfdcf4b311d70dc62dbf`**. Evidence includes
763 executed Node suites / 13,422 passing tests (fifteen existing skips), 2,569 frontend tests,
1,063 sensor Python and 517 vision tests, 197 smoke tests, Arcadia 2, Evergreen 12, Owner 7,
and blocking visual stages 63 / 2 / 13. Strict backend and expanded coverage contracts pass.

The normal utility dry-checked and appended **3.13.1** for that exact source, preserving the
complete prior ledger prefix, including unused 3.13.0. This binding is immutable. The integrated
reservation/documentation candidate still needs its own exact gate before push/merge; master CI,
dual-image publication verification, app-only deployment and cleanup remain owed. No live operation
has occurred, and no data format, authority, recovery, credentials or hardware hold is lifted.

### Merge and publication checkpoint (2026-10-12)

PR #926 (linked to the execution session) merged as
`10a8fe27b97aa19ecc850cb8ed7379d0faace736`. Its tree
`810640b11fe935d8e9d3e225e8ce75ac147be4ba` exactly matches integrated head `58e7a002` accepted
by all 39 local commands in run `ee0f656b-25cb-4135-a125-8c4b6dbca12f` (1,720 seconds).
The reserved application source `4cef1409` is proven an ancestor of master.

Hosted CI run 38301684942 (linked in PR #926's evidence comment)
is **not passed**: all four jobs had zero steps and were refused before startup by GitHub's
billing/spending-limit restriction. No hosted test ran or reported a code regression. No master
protected/required check exists. Under the Owner's standing local-authoritative direction, this
bounded delivery continues on the exact local evidence; this is not a global CI waiver or a lift
of unrelated holds. The limitation is also recorded on the PR.

The repository's normal dual-image publisher built the detached immutable source and verified both
namespaces and OCI metadata. Version **3.13.1** / source **`4cef1409b72a7bd7ebc1bfdcf4b311d70dc62dbf`** /
format **2** resolves to index
`sha256:d0295e776f299ec34f19e2e69587887fe367b1a02d288b0cbd1679a53b5027c3`, with amd64 child
`sha256:15787fb6cd2407a7f58ebf26a738c8004d91a33ee37cad250ab17ead7ca1ced2` and arm64 child
`sha256:2e36e6d8224393fd04ae22241ecc6338049ce8d59f66994996c305e703fc1220`.
Parent independently reran both official verifiers and pulled that exact index locally.
The pinned 3.12.7 rollback remains retained; no pruning or live data operation occurred.

The first real-host locked dry run stopped before mutation because Compose interpolation changed
the prospective image while `env_file` still supplied the old mirror. The bounded private runner
is correcting that preview with explicit projected-candidate semantics; actual post-commit render
must match the approved candidate exactly. No live env or service has changed. Final runner review,
dry/apply verification, delivery evidence and safe cleanup remain owed.

### App-only delivery verified (2026-10-12)

The reviewed locked transaction completed successfully: live version **3.13.1**, full source
**`4cef1409b72a7bd7ebc1bfdcf4b311d70dc62dbf`**, app-data format **2**, image index **`d0295e77…`**.
Parent independently verified healthy state, zero restarts, user `10001:10001`, `unless-stopped`,
all ten exact bind mappings/modes, port binding, and actual network MTU **1280**. Only
`TERRARIUM_IMAGE_REF` changed; all other environment bytes, UID/GID and mode **0600** were preserved.

- Original/candidate env SHA-256: `6cb053be0293d9716faa34ba9cb1ff53001f86180b857becaa4d881c423e3cc2`
  / `36fc9c82ed43f85d31601bbfbee5979d5f4e653357472898df294308f5ca7ccf`.
- Exact mount/port/network bindings stayed unchanged, SHA-256 respectively
  `c27020222b540b59271367c93b8d66694a410d624f81e94e17c3775d0d59575b`,
  `9978905a6ba76d0148b02fc53548e7c6f483ab845b3dad9a60c3e2d945328133`,
  `84757f0bc84783ff7dd531d33b3d5a28a97e84fbafb5bf86ba6f6b096e4f5083`.
- Actual raw three-file render binding:
  `3eac94f794d1caa19857f01e64bd285c16fc3c678538c22938645529802a182b`.
  The explicit candidate preview (env-file mirror projection on both checker renders) bound to
  `c5ba86c2f7efea5c5fe748d900888276f3b7a8526da29713d80dfa220773d977`; comparison normalized
  only the image and its mirror, with actual raw image/mirror checks retained.
- The final runner and hash-pinned wrapper received independent preservation-invariant approval;
  parent verified 63 private fixture tests and a real exclusive-flock dry run before applying.
  No root execution, extra Compose override, dependency restart, data/schema rewrite or hold lift.
- Mode-0600 original config and metadata-only deployment receipt remain in private mode-0700
  Git metadata storage. Keep them until the Owner closes the rollback window. Pinned rollback is
  the retained 3.12.7 index `adcfffcf…`, not a mutable tag; no cleanup/GC of images was performed.
- The primary checkout's pre-existing Blue Whale staged changes remain untouched. The delivery
  receipt's own documentation gate/merge and clean merged-Keeper branch/worktree removal remain
  owed; no dirty or unmerged worktree will be removed.

This completes the authorized standalone on-demand app delivery, **not Owner acceptance** and not
the wider Keeper AI project. Gemini/key/enablement, weekly/history, fleet/troubleshooter, CV,
archive retirement, Pi/hardware, recovery/authority, credentials, retention and GC remain deferred
or held exactly as before. Hosted CI remains unavailable as recorded above, never claimed passed.

### Receipt closeout and subsequent runtime (2026-10-12)

The 3.13.1 deployment receipt above is historical evidence, not the current image reference.
The separate [Evergreen corrected-artwork delivery](project-evergreen.md#3132-corrected-artwork-delivery-complete-2026-10-12)
advanced runtime to **3.13.2** / source `8c4a6fe71fb3ee71e1400bfcdbef814e977a0f26`.
The accepted Reports source `4cef1409` is a verified ancestor of that source. Parent rechecked
version/revision/format 2, healthy state, zero restarts, non-root identity and ten mounts after the
host restart. This documentation-only closeout preserves that delivery and requires no rebuild,
redeployment or restoration of the historical 3.13.1 environment. Private rollback material remains
retained; any future rollback must account for the later delivery, not replay the old transaction.

Record exact local-gate and independent-review evidence with the receipt PR before merge. After its
verified merge, remove only the clean merged Keeper receipt branch/worktree; preserve the primary checkout's
unrelated staged recovery changes and untracked artwork. Owner acceptance remains the next product
step; no deferred AI milestone or operational hold is authorized by this closeout.

### Owner tests after authorized app-only delivery

1. Open **Reports**. Confirm the current enclosure is selected, the header day picker is absent,
   and the six presets plus custom range and eleven section controls are available.
2. Generate a short known range. Review exact dates/timezone/partial-date metadata, source status,
   coverage and exclusions. Missing measurements must stay explicit, not read as a welfare verdict.
3. Expand **Full report details** and compare selected notes/measurements with their source records.
   Deselect Notes and generate again: neither the details nor Markdown should include those notes.
4. Download Markdown from the completed result. It must reflect that same generation without
   another progress cycle. Celsius/Fahrenheit readings and changes must use the indicated units.
5. If a reference zone is configured, select it: the header enclosure stays unchanged, and the
   report is labeled ambient/reference evidence with resident-only material not applicable.
6. Change scope or range during a slow request, then generate again. Old callbacks must not
   replace the new result; retryable errors remain visible and no saved records are changed.

These are human acceptance checks, not deployment authorization or veterinary validation. Do not
enable AI, perform restore/recovery, change sensor authority, or operate hardware for these tests.

### Non-blocking review follow-ups

These are retained for a separately scoped UX follow-up, not silently added to this delivery:

- Review generation-cancellation prompts for Back/Forward and header enclosure switching
  (`public/app/core/event-listeners.js`, terrarium-manager lifecycle); cleanup is correct but the
  long-running request may be cancelled without a generation-specific prompt.
- Avoid a redundant same-tab confirmation and update legacy “download” wording during report
  generation (shell tab navigation); no source data or result bytes are corrupted.
- Evaluate deferred object-URL revocation for Safari downloads and avoid preference writes for
  unknown report scopes (`public/app/features/reports/index.js`).

## Historical planning-only execution brief (2026-10-10; superseded for KA-00/KA-01)

**Status:** proposed — awaiting explicit authorization; no implementation has begun. **Authorized
scope:** planning and documentation only. The 2026-10-09 owner decision retained the deterministic
Reports core (KA-00–KA-06) and the bounded, optional Google Gemini interpretation of structured
text/telemetry evidence, and retired the entire frame-evidence CV subtrack (KA-FE0–KA-FE3).
**Holds:** KA-00 contracts, safety copy, structured evidence models, verification fixtures, any
Gemini key/enablement, and all image or raster inputs. **Next allowed action:** obtain explicit
authorization to begin KA-00; do not start implementation from this brief.

- Actual decisions: deterministic evidence is primary and fully functional with AI absent, disabled,
  rate-limited, rejected, or unconfigured; AI only reads structured deterministic projections and
  must cite individual evidence IDs, or the whole response is rejected; animal-welfare guidance is
  monitoring support, not veterinary advice; timelapse stabilization is spun out to
  [its own project](project-timelapse-stabilization.md).
- Contracts: [`docs/safety-confidence.md`](../safety-confidence.md), and the retirement ledger in
  this tracker. Retired CV work is withdrawn, not a stub to build on.
- Focused tests: none yet — this project has no implementation. Existing deterministic report
  behavior is covered by `tests/diagnostic-telemetry-*.test.js` and
  `tests/environment-events-*.test.js`.

## Scope Status and Architectural Separation (2026-10-09 Decision)

On 2026-10-09, the project owner directed: *"scrap this whole CV plan; keep only stabilization into its own
Timelapse improvement project."*

### Architectural Disposition

1. **Active Core Retained (KA-00 through KA-06):**
   Project Keeper AI focuses strictly on the deterministic Reports workspace and bounded optional Google Gemini
   interpretation (reading structured text/telemetry evidence only; zero image, raster, or path inputs).
2. **Computer Vision Roadmap Retired (KA-FE0 through KA-FE3):**
   The entire frame-evidence subtrack—including candidate media quality metrics in care reports, weekly
   sampled-best playback, scene stability classification, and plant/foliage optical coverage—is formally
   **retired and withdrawn**. None of these items remain active milestones, gates, or next steps.
3. **Timelapse Stabilization Spun Out:**
   2D render-stage geometric stabilization for timelapse video generation is separated into its own dedicated
   tracker: [Project Timelapse Stabilization](project-timelapse-stabilization.md). This avoids conflating
   timelapse video smoothing with environmental or animal care reporting.
4. **Research Disposition and Data Protection:**
   Prior benchmark research is treated strictly as exploratory single-scene qualification (e.g. neutral aggregate
   alignment support across 54 of 59 comparisons with 5 method conflicts against 1 reference, and six known-shift
   median 0.17 analysis pixel / worst 2.69 L1 x/y error on 960 long edge). This exploratory analysis serves as
   qualification context only, not accuracy or static-camera proof, and makes no claim that native Observer audits
   are complete or original seal metadata is intact. All raw research artifacts, private image directories, and
   benchmark logs are retained privately rather than destroyed. In accordance with repository contracts, no
   sensitive private paths, real photos, keeper journals, or exact dataset folders are committed to Git.
5. **Proposals Excluded from Next Steps:**
   Green masking, ROI foliage tracking, scene baseline monitoring, report camera quality exposure, weekly CV
   playback, and multimodal image analysis are NOT next steps; they are permanently retired from Keeper AI.

### Retirement Ledger

| Date | Scope Item | Prior State | Action / Current State | Rationale & Destination |
| --- | --- | --- | --- | --- |
| 2026-10-09 | KA-FE0: Private Archive Benchmark | Planned | Retired (Withdrawn) | Owner directive to scrap broad CV roadmap; exploratory benchmark results retained privately outside Git. |
| 2026-10-09 | KA-FE1: Production Frame Evidence & Weekly Playback | Planned (Gated) | Retired (Withdrawn) | Removed from shared report model and Gemini projections. Reports retain structured non-image evidence; camera-frame analysis/playback branch removed from scope. |
| 2026-10-09 | KA-FE2: Scene Stability Classification | Planned (Held) | Retired (Withdrawn) | Scene comparability and camera movement classification retired; render-stage 2D image stabilization transferred to standalone [Project Timelapse Stabilization](project-timelapse-stabilization.md). |
| 2026-10-09 | KA-FE3: Plant Coverage ROI Feasibility | Planned (Held) | Retired (Withdrawn) | Biological optical tracking and ROI foliage coverage completely retired; no production promotion. |

## Architectural Vision and Direction

Project Keeper AI introduces a **deterministic-first Reports workspace** for Gaia Terrarium Tracker,
paired with bounded, optional Google Gemini interpretation. It deliberately does not restore Project
Oracle's provider-routing platform, broad report automation, image-analysis paths, or generated-care
workflows.

The core design principle is **strict separation between deterministic evidence and AI enrichment**:

1. **Evidence is primary and deterministic:** All telemetry summarization, band calculations,
   lights-on/off segmentation, event-response associations, and diagnostic evaluations are computed
   deterministically by server algorithms. Reports and diagnostics remain completely functional,
   informative, and exportable even when AI is absent, disabled, rate-limited, rejected, or unconfigured.
2. **AI is bounded, optional interpretation:** A catalog-selected Google Gemini model configured in Owner
   Settings acts strictly as an analytical reader of structured deterministic projections. It cannot calculate
   new statistics, fetch external data, execute shell commands, alter device configurations, or propose
   un-grounded hypotheses.
3. **Whole-response safety and citation gating:** The AI output must strictly reference individual
   evidence IDs from the projection. If any citation is invalid, if the output schema fails, if
   forbidden safety language appears, or if an unsupported directional recommendation is made, the
   entire AI response is rejected without partial rendering.
4. **Animal welfare and veterinary boundaries:** In strict alignment with
   [`docs/safety-confidence.md`](../safety-confidence.md), Keeper AI provides monitoring support, not
   veterinary advice. Medical, health, diagnostic, and emergency inquiries are refused, with immediate
   referral to a qualified veterinarian and factual summaries of available environmental observations.

---

## Roles and Authority Matrix

Access control enforces strict separation between system configuration (Owner) and daily operational
use (Keeper and Owner).

| Capability / Action | Owner | Keeper | Demo |
| --- | --- | --- | --- |
| Configure, replace, or delete Gemini API key | Yes | No | No |
| Toggle global Keeper AI enablement | Yes | No | No |
| Configure global weekly report schedule & timezone | Yes | No | No |
| Configure daily installation invocation allowance / cap | Yes | No | No |
| Configure per-scope weekly AI enrichment opt-in (enclosures & reference zones) | Yes | No | No |
| Configure scheduled keeper notes inclusion policy | Yes | No | No |
| Invoke on-demand Evidence Review (presets / custom question) | Yes | Yes | Demo synthetic only |
| View deterministic reports, fleet queue, & diagnostics | Yes | Yes | Read-only |
| View completed AI reviews & weekly summaries | Yes | Yes | Read-only |
| Explicitly Save AI Evidence Review (12-week retention, no manual early deletion) | Yes | Yes | No |
| Manually retry failed on-demand invocation | Yes | Yes | No |
| Acknowledge Fleet Review Queue items ("Reviewed") | Yes | Yes | No |
| Invoke Grounded Troubleshooter explanations | Yes | Yes | Demo synthetic only |

---

## Top-Level Reports Workspace (Deterministic Core)

The Reports workspace is elevated to a primary navigation tier as a fifth top-level tab alongside
Overview, Timeline, Trends, and Settings. It consolidates the current deterministic reporting workflow
and provides immediate access to both enclosure-specific and installation-wide evidence.

### Workspace Architecture

- **Fifth Top-Level Tab:** Primary navigation entry in the application layout across all form factors,
  deferring exact route and query identifiers to the implementation contract.
- **Active Enclosure Default:** Automatically preselects the currently active enclosure from the session
  or navigation context.
- **Grouped Scope Selector:** Supports arbitrary facilities with distinct groupings for:
  - **Enclosures:** Active terrariums managing live inhabitants.
  - **Reference zones:** External, ambient, room, or unmanaged reference sensors.
- **Consolidation of Data Report Controls:** Moves on-demand Data Report configuration and export out of
  Settings and Overview modals directly into the Reports workspace, establishing a single authoritative
  reporting surface.
- **Overview Deep Links:** Enclosure cards on the main Overview display explicit shortcuts providing
  scoped navigation directly to the Reports workspace with the target enclosure preselected (deferring
  query/path syntax to implementation contract).
- **Dual Presentation Views:**
  - **Structured Summary:** Visual cards showing headline coverage, temperature/humidity band compliance,
    light-cycle response, and event summaries.
  - **Granular Details:** Full tabular data, sensor coverage metrics, probe inventories, and event-response
    breakdowns.
- **Pure Deterministic Export:** Truthful progress and on-demand generation of complete Markdown reports
  (which can take minutes across large histories) preserving the Data Report's calculated metrics,
  coverage, gaps, exclusions, and schedule associations without calling any external API.
- **Compact Notification Indicator:** A subtle per-account "New" indicator (dot/pill without numeric count)
  appears on the navigation tab and scope list when unviewed weekly reports are ready, clearing upon view.

---

## Provider, Key Lifecycle, and Security Boundaries

Provider integration is strictly restricted to validated Google models to ensure predictable latency,
reproducible outputs, and strict schema compliance without provider-routing complexity.

### Model and Storage Invariants

- **Google-Only Catalog Selection in Owner Settings:** Model selection is restricted to validated
  Google models from the official catalog, configured exclusively in Owner Settings. There is no
  report-level picker, no user-level model selection, no silent fallbacks, and no non-Google providers.
  The active model identity is pinned per dialogue session upon preparation.
- **Candidate Models & Gemini 4 Argon:** The official Google `gemini-4-argon` stable paid model
  (`https://ai.google.dev/gemini-api/docs/models/gemini-4-argon`) is the desired candidate if catalog
  discovery and synthetic testing within token bounds succeed. Never invent model IDs; catalog
  availability is not guaranteed. If `gemini-4-argon` is unavailable or rejected by bounds testing,
  another validated Google-compatible model from the catalog must be explicitly selected and tested
  by the Owner. OpenCode agent models remain completely untouched.
- **Stateless API Protocol & Logging Override:** All calls use official Google `generateContent` with
  stateless `contents` and request `store: false` logging override per official `/api/generate-content`
  (as a logging override only; no claim of zero operational retention by provider). Structured output
  uses request configuration `generationConfig.responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: <JSON schema> } }`.
  Remote chains, Google Interactions, tools, and remote server caches are strictly prohibited.
- **Write-Only Protected Storage:** The API key is entered exclusively in Owner Settings. It is written
  to an auth-protected local server file with `0600` permissions.
- **Key Secrecy Invariants:** The API key is write-only in the frontend. It is never returned in API
  responses, never echoed in error logs, never included in backup archives, and never packaged in diagnostics
  support bundles.
- **No Environment Fallback:** The server does not inspect `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or any
  environment variables. Missing keys in storage mean the provider is unconfigured.
- **Historical Oracle Separation:** Any legacy keys or configurations from Project Oracle are ignored and
  never imported or migrated.
- **Dormant by Default & Activation Authority:** The provider ships disabled. Saving or replacing a key does
  not enable AI. Enablement is blocked until the exact stored key revision successfully executes a synthetic
  structured-output validation call against Google. Agent sessions never perform live API calls or handle live keys.
- **Demo Mode Isolation:** When running in Demo Mode, all AI features utilize local committed synthetic
  fixtures. The server never reads the production key storage and executes zero outbound network calls.

### Feature Boundaries

To eliminate attack surfaces and runaway execution, the integration enforces the following boundaries:

- **Bounded Page-Only Dialogue & Session Binding:** No open-ended freeform chat or unbounded assistant
  memory. Reviews support an initial turn plus up to 10 follow-up turns constrained strictly to the
  pinned deterministic report snapshot. All review operations (`prepare`, `turn`, `evidence`, `delete`)
  are bound to the exact same authenticated account, workspace, and enclosure (with no Owner role bypass).
  Dialogue state uses native ESM page-memory DOM state (no browser storage) and server ephemeral memory.
  Refresh or navigation ends visible context with best-effort `DELETE` cleanup and server TTL fallback.
- **No Tool or Function Calling:** The model cannot trigger external tools, search engines, web scraping,
  or internal server operations.
- **No Autonomous Image Inspection:** Camera frames, photos, and timelapses are never submitted to the
  multimodal API; Google Gemini operates strictly as an analytical reader of structured deterministic
  telemetry projections, and all image/path inputs remain excluded.
- **No Automatic Control Adjustments:** AI recommendations are purely informative; the system cannot
  programmatically actuate outlets, change target ranges, or alter schedules.

---

## Privacy, PII Redaction, and Data-Use Disclosures

### Data-Use Confirmation and UI Copy Standards

When an Owner enters or replaces a Gemini API key, a mandatory confirmation modal appears before storage:

- **Tier Acceptance:** Both paid and unpaid Google API keys are accepted without automated tier detection.
- **Data-Use Disclosures in Owner Settings:** Explicitly informs the Owner of Google's current API terms,
  including operational retention policies and differences between paid and unpaid Cloud projects.
  The app avoids all unsupported legal, privacy, or security claims (e.g. strictly avoids terms like
  "guaranteed private" or "zero retention").
- **Conversational UI Copy:** Provider retention boilerplate is removed from the conversational review UI.
  Instead, review views display standard accessible copy:
  - Accuracy: *"AI can make mistakes. Check important findings against the evidence."*
  - Welfare: *"Gaia Terrarium Tracker provides environmental monitoring support, not veterinary advice."*
- **Provider and Model Provenance:** The review UI displays accessible provider and model provenance directly
  (e.g., "Google Gemini 4 Argon"), with no generic "model configured in Owner Settings" caption.

### Redaction and Sanitization Rules

- **Deterministic Secret, Private-Path, and Common-Pattern PII Redaction:** Prior to serializing any prompt
  or projection, a deterministic sanitization pass strips:
  - Auth tokens, session cookies, passwords, and API keys.
  - Local network hostnames, IP addresses, private system paths, and account identifiers.
  - Email addresses and phone-like patterns.
  - Exact saved labels (enclosure names, probe labels) are preserved as necessary operational identifiers
    rather than generally anonymized.
  - Incomplete Detection Disclosure: Redaction is heuristic and pattern-based; it cannot guarantee the detection
    or removal of all personal identifiers, particularly within freeform keeper text.
- **Keeper Notes Untrusted:** Keeper-authored logbook notes are treated as untrusted text:
  - On-demand reviews: notes are excluded by default and require explicit per-run opt-in by the invoking user.
  - Scheduled weekly reports: inclusion of notes is disabled by default, separately Owner-configurable, and
    requires separate confirmation per scope.
  - Prompts strictly instruct the model never to quote keeper notes verbatim in its response.

---

## Safety Architecture and Evidence Gating

Keeper AI strictly adheres to [`docs/safety-confidence.md`](../safety-confidence.md). AI analysis is
evidence-only interpretation designed to assist human keepers in reviewing environmental trends.

### Medical and Emergency Refusal Protocol

- **In-Scope vs. Out-of-Scope Classification:** Queries requesting medical diagnosis, disease identification,
  injury evaluation, medication dosages, treatment plans, or emergency triage are formally out of scope.
- **Refusal Behavior:** If a custom question or prompt contains health/medical inquiries, the AI layer
  is instructed and validated to refuse diagnostic claims:
  - Emits a standardized monitoring reminder: "Gaia Terrarium Tracker provides environmental monitoring support,
    not veterinary advice."
  - Provides a direct recommendation to consult a qualified reptile or amphibian veterinarian.
  - Factual summaries of recorded observations (e.g. ambient temperature history, basking durations, recorded
    feeding logs) may still be summarized alongside the refusal, noting data limitations.

### Output Constraints and Confidence Representation

- **Forbidden Phrases:** The AI output is programmatically scanned against forbidden setup-certainty and
  welfare phrases:
  - `verified safe`, `certified`, `guaranteed`, `production-ready`, `animal is fine`, `no issue detected`,
    `healthy range`, `normal range`, `safe range`, `unsafe range`, `confirmed absent`, `diagnosed`.
  - Detection of ANY forbidden phrase triggers an immediate whole-response rejection.
- **Review Order Labels:** Findings use only the neutral ordering labels `Review first`, `Review next`,
  and `Context`, never panic, urgency, or welfare-severity labels.
- **Uncalibrated Model Confidence:** Gemini confidence indicators (`High`, `Medium`, `Low`) are explicitly
  labeled as "uncalibrated model confidence" in the UI to prevent false operator certainty.

### Gated Directional Operational Suggestions

The AI may only provide directional recommendations under strict environmental conditions:

- **Directional Environment Suggestions Only:** Suggestions are strictly limited to reviewing possible
  directional adjustments to environmental operations—such as exploring more or less misting, heating,
  lighting, or ventilation. The AI is strictly forbidden from prescribing exact numerical device settings,
  commanding direct hardware actuation, or recommending hardware modifications (such as changing bulb
  wattages, adding heating elements, or altering electrical fixtures). Any suggestions regarding animal
  handling, medical treatment, diet, or feeding are strictly prohibited.
- **Mandatory Gating Prerequisites:** A directional environment suggestion is only valid if:
  1. The enclosure has a keeper-configured, saved target range or schedule.
  2. The recommendation cites explicit, typed evidence IDs from the deterministic projection.
  3. The deterministic evidence demonstrates sufficient temporal coverage (no excessive sensor dropouts).
  4. There are no confounding environmental events (e.g., simultaneous sensor maintenance, recent hardware
     changes, or power interruptions).
- **Whole-Response Rejection:** If Gemini generates a directional suggestion that fails any gating
  criterion, prescribes exact settings or hardware modifications, or touches prohibited domains, the entire
  AI response is rejected and discarded.

### Specialized Outputs

- **Veterinary Handoff Document:** A dedicated report preset generates a factual, downloadable Markdown
  summary accompanied by a complete evidence appendix. It contains zero directional suggestions, zero
  inferred advice, and purely objective historical telemetry formatted for a veterinary clinician.
- **Equal-Period Comparison Preset:** Compares two complete, equal calendar periods (e.g., current 7 days vs.
  prior 7 days) to provide balanced contextual trend analysis without selective windowing.

---

## Usage Accounting, Concurrency, and Throttling

To prevent unexpected billing, token exhaustion, and server overload, Keeper AI implements strict
installation-wide execution limits.

### Configuration and Observability

- **Configurable Daily Call Cap:** The Owner configures an installation-wide daily invocation limit.
  The setting enforces a configurable positive integer cap with a default of 20 calls/day (an "Unlimited"
  mode is held as a future roadmap option, not active in this slice).
- **Comprehensive Invocation Accounting:** Every outbound HTTP request to Google counts toward the daily
  allowance, including catalog discovery queries (`POST /models`), token counting (`countTokens`), synthetic
  validation tests (`POST /test`), on-demand review turns (`POST /reviews/:id/turn`), and any client retries.
- **Token Ceilings and Reasoning Bounds:** Enforces strict token ceilings of 16,000 input tokens and 2,000
  generation tokens (including reasoning/thinking tokens) exact. Official Google documentation warns that low
  maximum output tokens can truncate reasoning in models like `gemini-4-argon`. The system never raises the
  agreed 2,000-token generation ceiling or implements implicit model fallbacks; any model candidate that
  fails synthetic testing or truncates within bounds is clearly rejected.
- **Durable Daily Aggregates (Current Slice):** Usage accounting persists current-day durable aggregates
  (date, call count, prompt tokens, output tokens, thinking tokens) across server restarts. Historical 30-day
  ledger logging is deferred and held for future roadmap milestones.
- **Token and Call Observability:** Owner Settings displays total calls, prompt tokens, output tokens, and
  thinking tokens consumed for the current installation-local allowance day alongside configured limits.
  No financial currency estimates are calculated or displayed.
- **Single Installation Concurrency:** Outbound provider calls are strictly serialized globally to exactly
  one active Google HTTP request install-wide at any given moment. Concurrent calls block and queue.
- **Account Throttling:** A 30-second cooldown is enforced per account between manual AI invocations.
- **No Hidden Provider Retries:** Provider network failures or HTTP errors immediately return an explicit
  failure to the caller. The system never silently burns tokens through automatic background retries.
- **No Role Reserves:** There is no dedicated token allowance reserved for Owners; all accounts draw from
  the same shared daily ceiling.

---

## Detailed Execution Capabilities

```text
+----------------------------------------------------------------------------------------+
|                                    KEEPER AI STACK                                     |
+----------------------------------------------------------------------------------------+
|  Deterministic Foundation (KA-00, KA-01)                                              |
|  - Shared Report Model (Calculators, Gaps, Bands, Event-Response)                      |
|  - Top-Level Reports Workspace & Truthful Progress Markdown Downloads                 |
|  - Grouped Enclosures & Reference Zones                                                |
+-------------------------------------------+--------------------------------------------+
|  On-Demand Review (KA-02)                 |  Weekly Scheduled Pipeline (KA-03)         |
|  - Explicit Click / Presets / 1.5k Query  |  - Saturday 05:00 Local Schedule           |
|  - Projection & Evidence IDs              |  - 7-Day Deterministic + Prior-7d Compare  |
|  - Pre-flight Manifest (Counts & Bounds)  |  - Per-Scope AI Opt-In & Scheduled Notes   |
|  - Strict Whole-Response 5-Part Gate      |  - 12-Week Rolling Retention & Catch-Up    |
|  - Ephemeral Memory (~30m) & 12w Save     |  - Atomic/Transactional Publication/ENOSPC |
+-------------------------------------------+--------------------------------------------+
|  Fleet Review Queue (KA-04)               |  Grounded Troubleshooter (KA-05)           |
|  - Deterministic Triage (Stale / Targets) |  - Subsystems: Pi, Camera, Report, Backup  |
|  - Rolling 24h & Source Faults First      |  - Curated Runbooks & Normalized Facts     |
|  - Basking Probes: (terrarium, label)     |  - Gemini Explains Approved Steps Only     |
|  - Team "Reviewed" State (No Backup)      |  - No Arbitrary Prompts or Shell Commands  |
|  - Optional Read-Only AI Briefing         |  - Ephemeral In-App Guidance               |
+-------------------------------------------+--------------------------------------------+
|  Legacy Retirement & Hardening (KA-06)                                                 |
|  - Remove Historical Archive UI & Dead Routes                                          |
|  - Verbatim JSONL Telemetry Preservation (No Scan, No Rewrite, No Backfill)            |
+----------------------------------------------------------------------------------------+
```

### Capability 1: On-Demand Evidence Review (MVP — KA-02)

The primary interactive tool for keepers to analyze specific enclosure timeframes with meaningful insights
and bounded conversational follow-ups.

- **Trigger:** Explicit user action only (click "Analyze Evidence" on a completed report snapshot).
- **Query Options:** Five curated bounded prompt presets (What changed, Why this appeared for review,
  Missing evidence, Equal-period comparison, Veterinarian handoff) plus custom questions (max 1,500 characters).
  Supports an initial turn plus up to 10 follow-up turns per review dialogue session (max 10 follow-ups).
- **Timeframe Flexibility:** Operates across all ranges supported by the Reports workspace (presets 3, 7,
  14, 30, 90, and 365 days, plus custom date ranges up to 366 inclusive civil dates per authoritative contract).
- **Section Selection:** Standard sections (climate summary, sensor coverage, lighting/misting events) are
  included by default; keeper notes are strictly opt-in per execution before preparation and fixed per review.
- **Single Source of Truth Projection:** The AI projection is extracted directly from the shared structured
  report model. It never parses rendered Markdown or re-computes raw sensor math.
- **Deterministic Evidence IDs:** Every summary claim, table row, and metric in the projection is assigned a
  unique alphanumeric evidence ID (e.g., `E-TEMP-01`, `E-EVENT-04`).
- **Server Manifest & Flow:** Preparation (`POST /reviews/prepare`) first pins the projection on the server
  and returns the server manifest (zero outbound calls). The UI presents the server manifest (scope, date bounds,
  sections, record/evidence counts, compaction/omissions, model provenance, and notes warning). Explicit user
  consent is confirmed before the initial turn request is transmitted.
- **Deterministic Compaction:** When telemetry and historical evidence approach context boundaries:
  - Numeric and structured telemetry summaries compact through a versioned deterministic policy.
  - Keeper-authored items (such as log notes) are never truncated mid-record: whole items are retained or
    whole items are omitted with explicit omission counts and date bounds.
  - Telemetry evidence is never vaguely aggregated away; all compactions and omissions are explicitly reported
    in the projection manifest.
- **Fixed Five-Part Response Schema:** Every turn response must strictly adhere to a validated five-part structure:
  1. `answer`: Direct, concise answer synthesizing independently computed coverage, probe, window, event,
     and target evidence—not report paraphrasing, medical advice, unfounded causation, or new statistics.
     Health, diagnostic, injury, or emergency inquiries refuse diagnostic advice, issue a veterinary referral,
     and summarize available objective observations.
  2. `evidence_backed_findings`: Array of distinct findings derived strictly from the projection. Each finding
     includes individual evidence IDs, an assigned neutral review-order label (`Review first`, `Review next`,
     `Context`), and an uncalibrated model-confidence indicator (`High`, `Medium`, or `Low`). Gated directional
     environment suggestions (if compliant with all prerequisites) may be included as a bounded field associated
     with findings/answer, but do not alter or replace the fixed five parts.
  3. `missing_limited_evidence`: Explicit inventory of missing data, sensor gaps, unmeasured parameters, or
     truncated intervals.
  4. `manual_questions_checks`: Suggested physical or manual inspection checks for the human keeper to verify
     in person.
  5. `approved_source_views`: Evidence IDs that Gaia maps to allowlisted internal source views. The model
     cannot author or return executable URLs.
- **Strict Validation Gating:** If the response violates JSON schema, contains unresolvable evidence IDs,
  uses forbidden safety copy, prescribes exact numerical settings or hardware modifications, or offers
  unsanctioned directional advice, the entire response is rejected.
- **Lifecycle, Ephemeral Storage & Session Binding:**
  - Review operations (`prepare`, `turn`, `evidence`, `delete`) are strictly bound to the exact same
    authenticated user account, active workspace, and enclosure (with no Owner role bypass). Authorization
    is enforced upon receipt and post-await; database restore, key deletion, or model change immediately
    revokes all active sessions.
  - A review session is permanently pinned to its snapshot ID; generating a newer report snapshot does not
    silently substitute evidence into an active review.
  - Client state uses native ESM page-memory DOM state only (no browser storage or disk persistence).
  - Refreshing or navigating away ends visible context with best-effort `DELETE` cleanup; server enforces
    fallback TTL (30-minute idle timeout, 2-hour total lifetime cap).
  - Previous Q/A dialogue history is untrusted context, never facts.
  - Explicit AI Save and saved history are deferred in this slice; retains the original 12-week roadmap
    future contract without activating or expanding retention.

### Capability 2: Weekly Scheduled Reports (KA-03)

An automated background pipeline providing regular facility oversight.

- **Execution Schedule:** Automatically runs every Saturday at 05:00 installation-local time.
- **Deterministic Installation Sweep:** Every configured enclosure and reference zone receives a complete
  deterministic report covering the seven complete installation-local dates preceding the run.
- **Comparative Analysis Windows:** Compare the report week with the preceding week and seven-date windows ending one and three calendar months before Friday.
- **Granular AI Opt-In:** Weekly AI enrichment is disabled by default for all scopes, including newly created
  scopes. The Owner may opt in specific scopes individually (covering both enclosures and reference zones)
  via the Reports workspace.
- **Scheduled Notes Policy:** Inclusion of keeper notes in scheduled runs is disabled by default, separately
  Owner-configurable, and requires separate confirmation per scope.
- **Unified Pipeline Architecture:** Live, scheduled, and catch-up reports execute the exact same codebase,
  ensuring identical data transformations and safety checks across execution paths.
- **History and Versioning:** Maintains a 12-week rolling history per scope. Re-running a report produces an
  immutable new revision without artificial revision limits.
- **Save Capacity:** Each scope supports up to 12 saved on-demand reviews alongside regular weekly reports.
- **Artifact Retention and Expiry:** All generated weekly reports and saved reviews are eligible to be
  pruned at or after 12 weeks from generation. There is no manual early deletion.
- **Exclusion from Backups:** Keeper AI reports, saved reviews, and shared operational acknowledgements
  are derived artifacts and are explicitly excluded from application backup archives. Deleting or disabling
  the Gemini key preserves existing artifacts until their scheduled 12-week expiry.
- **Storage Architecture & ENOSPC Isolation:** By explicit Owner decision, there is no application-level
  byte or free-space quota. Report publication must use atomic or transactional publication mechanics and
  strict `ENOSPC` error isolation, must not mutate primary observation or sensor logs, and must leave existing
  artifacts intact when publication fails. Host storage exhaustion remains an explicitly accepted risk.
- **Failure Recovery:**
  - Runs blocked by daily call caps wait for allowance replenishment.
  - Provider communication failures require manual retry (no automatic retries).
  - Deterministic calculation failures retry on server startup or at the next scheduled cycle.
  - Catch-up sweeps process only the single most recent missing week upon recovery.
- **Quiet Execution:** Successful runs complete silently. Scoped failures are flagged via unobtrusive badges
  in Overview and Reports. Outbound notifications (email/push/webhooks) are explicitly deferred.

### Capability 3: Deterministic Fleet Review Queue (KA-04)

Facility-wide monitoring triage for managing multiple terrariums.

- **Deterministic Triage Engine:** Functions autonomously without requiring AI configuration or execution.
- **Inclusion Criteria:** Surfaces configured scopes meeting specific conditions within a rolling 24-hour window:
  1. *Source Faults (Ranked First):* Expected and configured monitoring sources (sensor telemetry feeds
     and camera capture timestamps) unavailable, dropped, or stale beyond established freshness contracts.
     Unconfigured monitoring sources are marked `Not measured` and do not trigger faults.
  2. *Target Range Deviations:* Sustained or material sensor deviations from configured target ranges.
- **Target Evaluation Parity:** Matches the reading selection logic and probe assignments used by Overview.
  Default thresholds for duration, share, and coverage are frozen following empirical calibration in KA-04.
- **Structured `baskingProbes` Configuration:**
  - Keyed explicitly by `(terrarium, label)`.
  - Supports multiple independent basking probes per enclosure.
  - Evaluated strictly during active lights-on schedules.
  - Evaluated independently from ambient temperature cohorts; excluded from ambient baseline statistics.
  - Never inferred by mux channel, physical port, or text matching on labels.
  - Renaming or reassigning a probe does not silently transfer the basking designation; the basking marker
    becomes unavailable pending explicit review and reselection by the keeper.
- **Shared Team "Reviewed" State:** Keepers can mark an active issue as "Reviewed" with actor and time
  recorded. The issue remains hidden from the active queue until the condition resolves and recurs, or its
  evidence changes materially. The reviewed state is local-only and excluded from backups.
- **User Interface:** High-level summary indicator on Overview; full interactive triage list in Reports.
- **Optional AI Fleet Briefing:** Keepers may click to request an AI synthesis of current queue items.
  The AI acts purely as a reader; it cannot add items, remove candidates, change priorities, or resolve issues.

### Capability 4: Grounded Diagnostic Troubleshooter (KA-05)

Guided diagnostic support for system faults across core technical domains.

- **Covered Subsystems:** Sensors and Raspberry Pi connectivity, camera ingestion and capture health,
  Data Report compilation, timelapse generation, and backup/diagnostics operations.
- **Deterministic Diagnostics First:** Collects normalized system facts, sanitized bounded error codes,
  and approved diagnostic checks useful without AI. Never surfaces or passes raw logs, raw exception
  stack traces/bodies, internal filesystem paths, or credentials to the UI or provider.
- **Strictly Grounded Explanations:** When requested, Gemini interprets the diagnostics under rigid constraints:
  - Consumes only normalized system facts, sanitized bounded symptom codes, and curated Gaia runbook step IDs.
  - Explains and orders approved troubleshooting steps from the official runbook.
  - Strictly prohibited from inventing diagnostic causes, generating unvetted shell commands, or suggesting
    arbitrary configuration edits.
  - If no curated runbook matches the detected symptom, the AI is not called.
- **Access and Display:** Accessible to Owner and Keeper roles; launches from error banners or queue alerts;
  renders responses ephemerally within the Reports workspace.

---

## [RETIRED / HISTORICAL] Deterministic Frame Evidence Foundation and Feasibility Subtrack (KA-FE0–KA-FE3)

> **RETIRED SUBTRACK — 2026-10-09 OWNER DECISION**
>
> On 2026-10-09, the project owner directed: *"scrap this whole CV plan; keep only stabilization
> into its own Timelapse improvement project."*
>
> In accordance with this directive:
>
> - Milestones KA-FE0, KA-FE1, KA-FE2, and KA-FE3 are formally **retired and withdrawn**. No implementation,
>   production promotion, or gate execution will occur under Keeper AI.
> - The active Keeper AI architecture retains exclusively the core deterministic reports workspace and bounded
>   Gemini enrichment (KA-00 through KA-06).
> - Frame geometric stabilization for timelapse playback has been spun out into standalone project
>   [`docs/projects/project-timelapse-stabilization.md`](project-timelapse-stabilization.md).
> - All other CV proposals (plant/foliage coverage, scene stability classification, camera quality metrics in
>   care reports, weekly sampled-best playback, and multimodal image inspection) are completely retired.
> - Historical exploratory benchmark research is retained privately outside Git and is not promoted to production.
>   Sensitive private paths, real photos, raw records, and exact dataset dates/folders are omitted per repository contract.
> - The specifications below are preserved verbatim for durable historical and architectural provenance.

Project Keeper AI previously planned a deterministic frame-evidence subtrack for possible use across shared
reports and auxiliary AI projections, while holding every production use behind a deep benchmark
and explicit promotion decision.

Crucially, **all frame-evidence production capabilities wait on a deep benchmark conducted in KA-FE0
using existing private archive data and frames**—not merely the plant and scene feasibility lanes. There
is no assumption that retained media quality metrics from EX-09 are report-reliable for analytical
reporting without empirical evaluation. KA-FE0 must evaluate candidate metrics, plain-language categories,
sampling cadences, and thresholds against real private archive conditions across diverse enclosures.
**KA-FE1 is strictly gated and held** until an explicit, reviewed Owner promotion decision and formal
tracker amendment.

### Architectural Purpose and Scope Boundaries

- **Assistive Evidence Quality, Not Biological CV:** The frame evidence foundation provides deterministic
  quality evaluation and representative visual continuity for human keeper review and auxiliary structured
  report context. It is strictly not biological computer vision: it performs no resident animal detection,
  health or welfare assessment, behavior or posture scoring, biological growth or tissue-loss modeling, or
  moisture/drying estimation.
- **Support for Shared Reports and Keeper AI:** Once promoted, produces deterministic, plain-language
  summaries for the shared Reports workspace (`KA-01`), feeds the weekly pipeline (`KA-03`), and supplies
  compact structured counts to auxiliary Gemini review payloads (`KA-02`).
- **Gated Production Foundation:** Unlike sensor telemetry, camera quality metrics carry distinct optical
  confounders. All frame-evidence production (KA-FE1) is gated behind KA-FE0's empirical evaluation. The
  shared Reports workspace (`KA-01`), on-demand AI review (`KA-02`), and weekly pipeline (`KA-03`) maintain
  full deterministic core telemetry functionality when camera evidence is omitted, unavailable, or held.

### Source Integrity, Isolation, and Data Boundaries

- **Owned Fixed-Camera Archive Only:** Evaluates images exclusively from owned, fixed-mount terrarium
  camera directories belonging to configured enclosures.
- **Strictly Prohibited Sources:** The pipeline never ingests or processes manual photo uploads,
  reference-zone images (which lack enclosure camera context), demo or live stream fallbacks, files from
  unverified ownership, or symlinked files outside the canonical archive tree.
- **Zero Observations Log Mutations:** Frame evidence calculations execute zero writes, edits, or appends
  to primary observation logs (`*-observations.jsonl`). Telemetry logs remain 100% immutable and append-only
  for human care journals.
- **Isolated Disposable Sidecar:** Deterministic image metrics are stored strictly in the isolated media
  quality cache (an ephemeral or persistent SQLite sidecar database at `TMPDIR/gaia-media-quality-cache` or
  `MEDIA_QUALITY_CACHE_DIR`). Report artifacts are derived, transient (retained for 12 weeks), and
  strictly excluded from application backup archives and diagnostics bundles.

### Candidate Metric Benchmark Evaluation and Retained Profile Reuse

- **Candidate Status of Retained Metrics:** The starting point is EX-09's canonical bounded raster
  (`bounded-inter-area-1920-v1`, `INTER_AREA`, long edge 1920, single OpenCV thread) together with the
  separate `bounded-inter-area-1920-v4` cache/measurement profile and its six retained measurements plus
  raw focus boolean:
  - `focus_score`: `cv2.Laplacian(gray, CV_64F).var()`.
  - `detail_score`: `mean(abs(cv2.Laplacian(gray, CV_64F)))`.
  - `brightness_mean`: `gray.mean()`.
  - `saturation_mean`: `mean(HSV saturation channel)`.
  - `underexposed_pixel_pct`: `mean(gray < 40) * 100`.
  - `condensation_pct`: `min(100.0, max(whole, bottom_third * 1.8, corners * 2.5))`.
  - `out_of_focus`: Raw unrounded focus `< 25.0`.
  They are treated strictly as **candidate metrics** for reporting. Retained quality metrics were
  calibrated for timelapse filtering, not longitudinal care reporting; **there is zero assumption that
  retained quality metrics are report-reliable**. KA-FE0 must empirically evaluate their stability,
  separation, and failure modes across real private enclosure archives before any production adoption.
- **Candidate Plain-Language Categories:** Production presentation categories are candidate definitions
  that must be evaluated during the KA-FE0 benchmark:
  - *Measured / unavailable:* Evaluated slots with decoded frames versus missing or undecodable files.
  - *Color-like vs. IR-like presentation:* Count of color-like frames (`saturation_mean >= 8`) versus
    monochrome/IR-like frames (`saturation_mean < 8`); neither category proves the lighting state.
  - *Dark presentation:* Count of frames meeting dark threshold (`brightness_mean < 30`).
  - *Low-detail presentation:* Count of frames below the candidate detail threshold (`detail_score < 7.5`),
    without assigning fog, haze, obstruction, or another cause.
  - *Out-of-focus:* Count of frames carrying the retained raw `out_of_focus` decision.
  - *Daily-Best representative availability:* Count of calendar days with at least one frame meeting canonical
    Daily Best quality standards.
  Raw numerical scores may appear only in access-controlled local technical details; they do not enter
  general logs or Gemini payloads.
- **Specular-Highlight Invariant:** `condensation_pct` appears exclusively as a technical **specular-highlight
  measure**. It measures saturated pixels with regional weighting; water droplets are only one possible cause,
  and the metric is blind to diffuse glass fog (where historical fogged frames measured ~0.04% while selected
  clear examples measured ~3%).
  It must never independently mean condensation, wetness, drying, surface moisture, or frame exclusion.

### Deterministic Bounded Sampling and Contextual Schedules

- **Candidate Bounded Sampling Policy:** KA-FE0 benchmarks the following proposed cadences rather than treating
  them as production-ready. Candidate selection uses canonical filename time with a stable lexicographical tie-break:
  - *7-day reports:* Hourly nearest to `HH:30` (maximum 168 sampled slots).
  - *30-day reports:* One slot every 3 hours (maximum 240 sampled slots).
  - *90-day reports:* Four slots per day (maximum 360 sampled slots).
  - *365-day reports:* One slot per day (maximum 365 sampled slots).
- **Empty Slot Contract:** An empty sample slot is labeled exactly `no stored frame in slot`. Reports and
  AI prompts must never report or infer camera downtime, hardware failure, network disconnection, or capture
  failure from an empty slot.
- **Retrospective Schedule Context Only:** The current saved lights schedule is applied retrospectively to
  sampled slots as interpretive context only (e.g. contextualizing expected daylight vs. IR presentation). It
  never proves whether physical lights actually operated or caused visual changes.
- **Camera Placement Metadata:** Enclosure camera placement metadata (`inside enclosure`, `outside glass`,
  `room`, `unknown`) affects limitations copy and feasibility eligibility only; it never alters numerical
  quality thresholds or condensation inference.

### Quality Runner Priority, Concurrency, and Busy Fallback

- **Cache-First Lookup:** The sampling engine queries the isolated SQLite media quality cache first. Cache
  hits return immediately with zero subprocess overhead.
- **Interactive Priority:** Uncached frames are measured by the canonical quality runner
  (`lib/timelapse-quality-runner.js`). Interactive keeper timelapse generation maintains strict priority over
  background report compilation.
- **Bounded Admission & Graceful Fallback:** Background weekly and on-demand report jobs wait for a bounded
  admission window for runner availability. If the quality runner remains busy with timelapse work, the report
  job does not block indefinitely; it finalizes the frame evidence section as `unavailable` with an explicit
  reason (`quality_scanner_busy`).
- **Anti-Bias Rule:** Reports must never publish partial, selection-biased frame evidence based only on
  pre-existing cache entries; frame evidence is published either as a complete evaluated sample or as
  explicitly unavailable.
- **Strict Production Gating of KA-FE1:** KA-FE1 (production frame evidence summary, shared report camera
  section, and weekly sampled-best playback) is gated and held. It will not proceed to implementation,
  release, or merge into the production report pipeline until:
   1. KA-FE0 completes its deep benchmark against available existing private data and frames across the
      relevant enclosure, lighting, placement, Bioactive, inventory, and optical contexts.
   2. The benchmark report establishes reviewed error, false-alert, missingness, and abstention bounds for any
      metric, category, sampling cadence, or threshold proposed for promotion.
   3. An explicit, reviewed Owner decision is recorded promoting candidate frame evidence to production, accompanied by
      a formal tracker amendment.
  Core telemetry reports in KA-01, KA-02, and KA-03 do not block on KA-FE1; they operate with camera evidence omitted
  or marked unavailable while KA-FE1 remains held.

### Shared Report Model Integration and AI Privacy Firewall

- **Shared Report Model Component:** Only after KA-FE1 promotion may a Camera evidence section join the shared
  structured report model (`KA-01`), default-on for camera-capable scopes and selectable off during on-demand
  or AI review configuration.
- **Strict Gemini Privacy Firewall:** Google Gemini acts strictly as an analytical reader of aggregated
  counts. The auxiliary projection passed to Gemini contains ONLY:
  - Aggregate category counts (measured, dark, low-detail, out-of-focus, color vs. IR).
  - Representative-day availability counts and sampling coverage percentages.
  - Plain-language data limitations and missing slot counts.
- **Absolute Image and Reference Prohibition:** Under zero circumstances are camera frames, raster images,
  raw pixel bytes, binary buffers, external/internal URLs, local filesystem paths, image filenames, thumbnails,
  or vector embeddings transmitted to Google Gemini or any external provider. Raw score distributions are
  also withheld from AI payloads.

### Weekly Sampled-Best Playback (7-Day Reports)

- **Feature Overview:** Every 7-day report (both scheduled weekly runs and on-demand 7-day reviews) offers
  an embedded **Weekly sampled-best playback** component for quick, scrubbable 7-day visual continuity.
- **Distinct from Full-Archive Daily Best:** Weekly playback selects exclusively from the bounded hourly
  sample (maximum 168 frames), not from the unconstrained full-archive photo store.
- **Canonical Selection Parity:** For each of the seven installation-local dates, a representative frame
  is chosen using the exact canonical Daily Best criteria from `docs/features/timelapse-media-quality.md`:
  - Filter out monochrome IR: `saturation_mean >= 8`.
  - Filter out dark frames: `brightness_mean >= 30`.
  - Apply the existing Daily Best low-detail policy: `detail_score >= max(7.5, 0.45 * dayMaxDetail)`.
  - Rank qualifying candidates by highest `detail_score`, then highest `focus_score`, then path order.
  No secondary focus gate or divergent selection algorithm is introduced.
- **Strict 7-Dated-Slot Continuity:** The playback timeline preserves all seven discrete dated slots. If a
  date has no qualifying frame, missing files, or decode errors, that slot renders explicitly as `unavailable`.
  The timeline never drops, skips, or collapses missing dates, ensuring temporal continuity is never
  misleadingly compressed.
- **Zero Background Video Transcoding:** The feature executes zero background MP4 or FFmpeg encoding,
  avoiding contention with keeper-initiated rendering and derived-video storage churn.
- **Protected Metadata and View-Time Validation:**
  - The saved 12-week report artifact stores only protected relative-source identity metadata
    (`dev:ino:size:mtimeMs:ctimeMs`, relative photo path, date slot).
  - On viewing, the server revalidates current scope authorization, file ownership, and filesystem stat
    identity before issuing temporary, short-lived local media references.
  - Missing or modified original files render the affected playback slot unavailable.
  - Playback images never enter saved Markdown exports, AI payloads, or backup archives.

### Held Technical Feasibility: Scene Stability (KA-FE2)

- **Objective and Scope:** KA-FE2 investigates whether phase-correlation or Enhanced Correlation
  Coefficient (ECC) registration on consecutive quality-qualified frames can reliably estimate 2D optical
  comparability. It is a held technical benchmark, not a production feature.
- **Optical Comparability vs. Physical Motion:** Registration measures 2D image comparability across frames.
  It cannot prove physical camera movement, bracket slippage, or physical terrarium disturbance.
- **Confounding Optical Factors:** The benchmark explicitly accounts for optical confounders that mimic or
  obscure framing shifts:
  - Diurnal lighting cycles, shadow drift, and sunbeam angle transients.
  - Water droplet lensing, mist spray, and diffuse glass condensation.
  - Biological foliage movement (phototropism, circadian leaf folding).
  - Inhabitant movement across the field of view.
  - Camera auto-exposure, auto-white-balance, rotation, zoom, or tilt changes.
- **Controlled Candidate Outputs:** If benchmarked, candidate classifications are strictly limited to:
  - `comparable`: High correlation confidence across static hardscape reference features.
  - `inconclusive`: Optical noise, lighting transients, or obstruction preventing alignment.
  - `possible framing shift`: Sustained 2D translation offset detected across multiple consecutive clear frames,
    with bounded translation vectors and response metrics reported in technical detail.
- **Prohibited Claims:** The system must never claim or infer physical causes (e.g. animal climbing on camera,
  decor collapse, enclosure breach, or human disturbance).
- **Gating and Promotion Invariant:** KA-FE2 is held as a private feasibility benchmark. It stays out of
  production reports, UI views, and Gemini projections until a recorded reproducible benchmark report is
  reviewed and an explicit Owner decision and tracker amendment are recorded.

### Held Technical Feasibility: Controlled Plant Optical Coverage (KA-FE3)

- **Context and EX-09 Boundary:** EX-09 previously retired automated plant growth and loss metrics due to
  severe environmental confounding (daily 14-point transients from lighting and gain, phototropism, pruning,
  and droplet glare). KA-FE3 reopens this domain strictly as a private, controlled feasibility benchmark,
  not as a product promise.
- **Absolute Welfare and Biological Boundaries:** Autonomous claims of plant growth, plant loss, plant
  health, biomass calculation, botanical disease, mold development, surface wetness, drying rate, or
  animal-plant interaction remain strictly NO-GO.
- **Mandatory Setup Prerequisites & Calibration Context:** The benchmark evaluates frames exclusively from
  installations satisfying strict physical, biological, and operational controls:
  1. Bioactive habitat mode effective/on and configured plant inventory. Both are mandatory calibration context
     for any green/foliage method; without this contextual calibration, the system emits NO green/plant output
     (strict abstention).
  2. Keeper-marked, predominantly green target plant species.
  3. Keeper-drawn per-plant polygon Region of Interest (ROI) defining visible target foliage.
  4. Fixed same-phase capture at a benchmark-selected phase derived from saved schedule context; no phase is
     pre-approved before the private data establishes its repeatability.
  5. Rigid, stable physical camera mount.
  6. Explicit keeper attestation of locked camera exposure, fixed white balance, and disabled auto-gain.
  7. Clear optical path (internal camera mount or clean, un-misted viewing glass).
  8. Manual baseline epoch reset initiated after any physical intervention (pruning, glass cleaning, decor
     movement, plant relocation, or camera adjustment).
- **Private Evaluation Workspace:** All evaluation frames remain outside Git in an approved external private
  workspace. Only neutral, aggregated statistical benchmark evaluations are committed after privacy review.
- **Experimental Methodology:** Testing explores multi-stage CV pipelines (such as static hardscape image
  registration paired with Excess Green Index [ExGR], HSV hue/saturation masking, and Otsu adaptive
  thresholding within the keeper ROI). No algorithm is pre-approved.
- **Projected Optical Coverage & Discontinuity Contract:**
  - The metric is formally designated **projected optical coverage** (the percentage of 2D ROI pixels matching
    green foliage thresholds).
  - Every quality- and comparability-qualified data point is folded into the experimental trend.
  - Abrupt drops (including large single-day decreases) are recorded as optical discontinuities within the
    ongoing trend; they must NEVER be labeled as plant loss, plant death, pruning, animal damage, or tissue necrosis.
  - An optical discontinuity does NOT automatically reset the epoch or split the trend; it remains in the
    continuous experimental optical series unless the Owner separately performs the manual epoch-reset workflow.
- **Strict Scope and Abstention:** The benchmark evaluates keeper-marked green foliage only. Variegated,
  red, purple, moss-heavy, or non-green species abstain completely. Without the verified calibration context
  of an effective bioactive state and a configured plant inventory, all foliage analysis abstains and emits
  zero output.
- **Promotion Gating:** The benchmark deliverables report reliability, false-alarm rates, and abstention
  boundaries. Any promotion to product status requires an explicit, separate Owner review, demonstrable keeper
  value, and a formal tracker amendment. Zero plant coverage metrics enter production reports or Gemini AI prompts.

---

## Persistence, Provenance, and Privacy Contracts

- **Explicit Save Workflows:** Saving an on-demand review requires an affirmative confirmation modal on
  every save, preventing accidental persistence of sensitive queries. Saved reports have no manual early deletion.
- **Saved Payload Integrity:** Persists the exact redacted projection sent to Google, the redacted user question
  (for custom queries or selected presets), the validated five-part structured response, execution metadata,
  and token usage.
- **Visual Attribution & Audit Metadata:** All AI-generated content bears a clear, compact visible attribution
  badge: `Keeper AI`. Accessible inspection details and export metadata include:
  - Provider identity (`Google`), model name, and model version.
  - Prompt version and response schema version.
  - Exact generation timestamp.
  - Invoking user display name and assigned role.
  - Generation state: scheduled, on-demand, saved, or exported.
- **All Derived Artifacts Excluded from Backup:** Generated reports, saved reviews, and shared operational
  acknowledgements are local-only and excluded from application backup archives.
- **Zero Secret & Raw Payload Leakage:** Hidden system prompts, developer instructions, raw HTTP request/response
  headers, raw provider response bodies/envelopes, and API keys are strictly excluded from saved artifacts,
  diagnostics bundles, and server logs.

---

## Legacy Oracle Retirement (KA-06)

To eliminate architectural debt and confusion:

- **Historical Archive UI and Route Retirement:** The legacy Historical analysis archive UI, its associated
  routes, and code used exclusively by that active archive surface are removed from the application. Historical
  compatibility readers and data-protection behavior outside that surface remain unless separately reviewed.
- **Immutable Historical Telemetry:** Preserves every historical byte and existing backup/data-integrity
  behavior; raw observation logs (`*-observations.jsonl`) and telemetry records remain 100% untouched.
- **Zero Historical Scanning, Deletion, or Backfill:** The system performs no background scanning,
  parsing, rewriting, deletion, or backfilling of legacy Oracle analysis records.
- **Clean Namespace:** Keeper AI uses dedicated, isolated storage paths and never imports or reads legacy
  Oracle artifacts.

---

## Milestone Ledger

| ID | Status | Deliverable | Acceptance Evidence Path |
| --- | --- | --- | --- |
| KA-00 | Delivered (3.14.0) | Shared deterministic report model and fixtures; bounded typed AI projection, redaction and citation indexing delivered in 3.14.0. | Prior deterministic model/export parity, adversarial reads, strict coverage, independent review and all 39 local gates passed; delivered as 3.13.1/4cef1409, format 2. AI completion accepted in run f4900a03 and merged through PR #947; deployed in 3.14.0 (SHA 482cffcd); container parity and health verified. |
| KA-01 | Delivered; Owner acceptance pending | Top-level Reports workspace, scope selectors (Enclosures vs. Reference zones), Data Report controls migration, and Overview shortcuts. | UI/DOM, desktop/mobile/200% reflow, same-evidence download, visual baselines and independent review pass; healthy app-only delivery verified. |
| KA-FE0 | Retired | [RETIRED 2026-10-09] Deep private-archive frame evidence benchmark harness & candidate metric evaluation across existing private data/frames. | Withdrawn by owner directive on 2026-10-09. Exploratory single-scene qualification retained privately; no production promotion; no pending tasks. |
| KA-FE1 | Retired | [RETIRED 2026-10-09] Gated production frame evidence summary, shared report camera section, and weekly sampled-best playback. | Withdrawn by owner directive on 2026-10-09. All camera evidence and weekly playback proposals removed from active Keeper AI scope; no pending tasks. |
| KA-02 | Delivered (3.14.1; Owner retest/activation pending) | On-demand Evidence Review: catalog-selected Google model, protected key storage, synthetic test, usage accounting, pre-flight manifest, 5-part schema gate, meaningful insights and page-only follow-ups (ephemeral; AI Save/history held as future contract). | Independent review and all 39 integrated local commands passed in run f4900a03; merged through PR #947 as 482cffcd; release reserved in PR #948 (gate 4f9d1ce4 passed). Corrective release 3.14.1 (PR #951/b9d19432, reservation PR #952, closeout PR #953) deployed healthy under Owner-resumed rollout preserving backup topology; container parity, health, and rollback baseline verified. Owner retest of the saved key/model against v2 prompt/schema, explicit manual activation, and human acceptance remain pending; agents do not inspect private configuration. |
| KA-03 | In progress · deterministic source candidate | Saturday 05:00 local weekly reports, prior-week/month/three-month comparisons, and 12-week per-scope history. Per-scope AI opt-in remains planned. | Synthetic cron, DST, month-end, recovery and disk-failure tests, supervised enclosure and reference-zone history reads, and scoped UI checks. CV branch retired. |
| KA-04 | Planned | Deterministic Fleet Review Queue, `baskingProbes` configuration, review state tracking, and optional read-only AI queue briefing. | Triage logic tests, rolling 24h window tests, basking probe separation tests, shared "Reviewed" persistence, and AI briefing tests. |
| KA-05 | Implemented (source candidate; live qualification pending) | Grounded Troubleshooter: 5 read-only diagnostic fact collectors, frozen `gaia-runbooks-v1` catalog (21 runbooks), strict step-ordering AI explanations, Reports UI & 5 launch hooks. | Subsystem diagnostic tests (Pi, camera, report, timelapse, backup); hallucination/shell-command guards; strict `NO_MATCHING_RUNBOOK` provider refusal; frontend Vitest & visual gates. |
| KA-06 | Planned | Legacy Historical analysis archive UI/route retirement, end-to-end integration hardening, security review, and documentation finalization. | Verification of dead route removal; proof of untouched raw JSONL logs; full local release gate pass (`npm run ci:all`). |
| KA-FE2 | Retired | [RETIRED 2026-10-09] Held scene-stability optical comparability benchmark. | Withdrawn by owner directive on 2026-10-09. 2D render stabilization spun out to Project Timelapse Stabilization; scene classification retired; no pending tasks. |
| KA-FE3 | Retired | [RETIRED 2026-10-09] Held plant-coverage optical ROI benchmark. | Withdrawn by owner directive on 2026-10-09. Foliage/ROI coverage tracking fully retired; no pending tasks. |

---

## Milestone Dependency Graph

### Active Milestone Dependency Graph

```text
KA-00: Contracts, Evidence Model & Safety Language
  |
  v
KA-01: Deterministic Reports Workspace
  |
  v
KA-02: On-Demand Evidence Review (Pure Telemetry Projection + Bounded Gemini Reader)
  |
  v
KA-03: Weekly Scheduled Reports (Saturday 05:00 Local Telemetry Pipeline)
  |
  v
KA-04: Deterministic Fleet Review Queue & Basking Probes
  |
  v
KA-05: Grounded Diagnostic Troubleshooter
  |
  v
KA-06: Legacy Archive Removal, Hardening & Integrated Release
```

### [RETIRED] Historical CV Subtrack Graph (Withdrawn 2026-10-09)

```text
KA-FE0: Deep Private Frame Evidence Benchmark [RETIRED]
  |
  +-----------------------------------+-----------------------------------+
  |                                   |                                   |
  v                                   v                                   v
KA-FE2: Scene Stability [RETIRED]    KA-FE3: Plant Coverage [RETIRED]    [Owner promotion gate]
(Render stabilization moved to                                             |
Timelapse Stabilization project)                                           v
                                                                         KA-FE1: Production Frame
                                                                         Evidence & Playback [RETIRED]
```

---

## Non-Goals

The following capabilities are explicitly outside the scope of Project Keeper AI:

- Multi-provider LLM routing, provider fallback chains, or local Ollama execution.
- User-selectable model pickers in report views or arbitrary non-Google provider testing interfaces (Google-compatible catalog selection is restricted to Owner Settings).
- Unbounded freeform chat, permanent conversational memory, or autonomous interactive agents (dialogue is strictly page-only, bounded to an initial turn plus up to 10 follow-up turns per report snapshot).
- Autonomous multimodal image, camera frame, or timelapse video interpretation.
- Frame evidence, camera quality reporting, and weekly sampled-best playback in care reports (subtrack retired 2026-10-09).
- Timelapse video 2D stabilization (moved to standalone [Project Timelapse Stabilization](project-timelapse-stabilization.md)).
- Autonomous biological computer vision (estimating plant growth/loss/health, biomass, botanical disease, mold, visual wetness/drying, animal presence, or resident interaction).
- Green or plant foliage optical analysis, ROI masking, or scene comparability classification (retired 2026-10-09).
- Background video transcoding or MP4/FFmpeg encoding pipelines for report artifacts or weekly playback.
- Submitting camera frames, raster images, raw pixels, URLs, file paths, thumbnails, or vector embeddings to Gemini or external APIs.
- Physical camera disturbance, bracket slippage, or physical movement claims derived solely from 2D optical registration.
- Web search grounding, browsing, or external API tool-calling.
- Automated hardware control changes, relay switching, or schedule manipulation.
- Direct medical diagnosis, veterinary prescriptions, or animal health certifications.
- Outbound notifications via email, webhooks, SMS, or mobile push services.
- Automatic scanning, parsing, migration, or backfilling of legacy Oracle analysis records.

---

## Accepted Risk Ledger

### Active Accepted Risks

| Risk Description | Severity | Accepted Rationale & Engineering Mitigation |
| --- | --- | --- |
| **Google API Terms & Data Retention** | Medium | Paid and unpaid keys are accepted without tier detection. Google may retain payloads for 55 days for abuse monitoring. **Mitigation:** Mandatory confirmation modal at key entry disclosing terms; heuristic secret and PII redaction prior to sending; on-demand notes require explicit per-run opt-in, and scheduled notes require separate Owner configuration and confirmation per scope. |
| **Incomplete PII Redaction** | Low | Pattern-based redaction cannot guarantee removal of all personal identifiers in freeform text. **Mitigation:** Explicit UI disclosure warning keepers not to enter sensitive PII in notes; notes are excluded by default, requiring explicit per-run opt-in for on-demand reviews and separate Owner configuration and confirmation per scope for scheduled weekly runs. |
| **12-Week Fixed Artifact Retention** | Low | Reports and saved reviews are eligible to be pruned at or after 12 weeks from generation with no manual early deletion. **Mitigation:** Every Save is confirmed; artifacts and acknowledgements are excluded from backups and become eligible for automatic pruning after the bounded retention period. |
| **No Application Storage / Quota Cap** | Medium | No application-level byte or free-space ceiling is enforced on report storage. **Mitigation:** Explicitly accepted by Owner; persistence routines enforce atomic or transactional publication mechanics with strict `ENOSPC` error isolation so core observation JSONL is never corrupted. |
| **Uncalibrated Model Confidence** | Low | Model-assigned confidence ratings (`High`/`Medium`/`Low`) do not reflect statistical calibration. **Mitigation:** UI explicitly labels confidence as "uncalibrated model confidence"; forbidden phrase checks prevent overclaiming. |

### [HISTORICAL / RETIRED SUBTRACK] Previously Proposed Frame Evidence Risks (Withdrawn 2026-10-09)

> **HISTORICAL NOTICE — RETIRED PROPOSALS (NOT ACTIVE GATES)**
>
> On 2026-10-09, the entire frame-evidence subtrack (KA-FE0 through KA-FE3) was formally retired and
> withdrawn. The six risk entries below are preserved **verbatim** from the original proposal for
> durable architectural provenance. They do not represent active project risks, requirements, or
> acceptance gates for Project Keeper AI.
>
> The retired branch's backup exclusions also covered weekly playback metadata and media quality
> sidecars, which Keeper AI no longer proposes to produce. Existing Timelapse cache isolation and
> backup exclusions remain governed by the [media quality contract](../features/timelapse-media-quality.md).
>
> **Retirement disposition summary:**
>
> - *Quality Metrics in Reports / Sampling Bias / Disposable Cache / Weekly Playback:* Retired with the
>   withdrawal of KA-FE0 and KA-FE1. Reports retain structured non-image evidence only, and the
>   quality runner is not invoked for reports.
> - *Foliage Detection:* Botanical optical tracking was completely withdrawn with KA-FE3.
> - *Optical Confounders / Scene Stability:* Optical scene comparability tracking was withdrawn with
>   KA-FE2; 2D render-stage video stabilization was spun out to standalone
>   [Project Timelapse Stabilization](project-timelapse-stabilization.md).

| Risk Description | Severity | Accepted Rationale & Engineering Mitigation |
| --- | --- | --- |
| **Unverified Quality Metrics in Analytical Reporting** | Medium | Retained EX-09 media quality metrics were optimized for timelapse frame filtering, not analytical environmental reporting; assuming they are report-reliable risks misleading reporting or false certainty. **Mitigation:** Production deployment (KA-FE1) is strictly gated behind KA-FE0's deep private-archive benchmark; candidate metrics and thresholds must prove reliability before Owner promotion. |
| **Uncalibrated Foliage Detection Without Bioactive Context** | Low | Attempting green/foliage detection on arbitrary or non-bioactive enclosures risks false alarms on artificial decor or bare setups. **Mitigation:** Bioactive effective state and configured plant inventory are mandatory calibration context; without both, the system emits zero green/plant output. |
| **Sampling Bias in Sparse Frame Capture** | Low | Periodic nearest-slot sampling (hourly HH:30, 3h, 4/day, 1/day) reflects available captured frames rather than continuous camera uptime. Empty slots indicate `no stored frame in slot` and must not be interpreted as proven hardware downtime or capture failure. **Mitigation:** Plain-language category counts explicitly state sampled versus unavailable slots; reports and AI prompts never extrapolate continuity or hardware availability over missing frames. |
| **Optical Confounders in Frame Metrics** | Medium | Lighting shifts, overhead misting droplets, glass condensation, and foliage movement confound 2D registration, detail scores, and green-mask segmentation. **Mitigation:** `condensation_pct` is restricted to a technical specular-highlight measure and never implies wetness or drying; feasibility tracks remain strictly held private benchmarks without product promotion or Gemini exposure. |
| **Disposable Media Quality Cache Misses / Loss** | Low | The SQLite media quality cache is ephemeral scratch or persistent sidecar; evictions or cache loss require on-demand re-measurement by the quality runner. **Mitigation:** Weekly and report generation applies a bounded admission window and gracefully falls back to marking frame evidence unavailable if the quality runner is busy with keeper timelapse work, never blocking report completion indefinitely or relying on biased partial cache data. |
| **Weekly Playback Source Invalidation** | Low | Weekly sampled-best playback relies on local relative source files rather than re-encoded MP4 videos. If underlying photo files are moved, deleted, or altered, playback slots become unavailable. **Mitigation:** Playback verifies current scope, ownership, and `dev:ino:size:mtimeMs:ctimeMs` file identity on view before issuing short-lived local media references; missing originals render explicit unavailable gaps without breaking report continuity. |

---

## Deferred Projects

- **Outbound Notification Infrastructure:** Automated email alerts, webhook triggers, and push notifications
  for weekly report availability, fleet queue escalations, or sensor faults are deferred to a dedicated
  subsequent project.

---

## Verification Contract

### Active Verification Standards

Implementation milestones must satisfy the following verification standards:

1. **Deterministic Calculation Parity:** The shared structured evidence model must produce outputs identical
   to existing Data Report calculations for all timeframes, schedules, and probe groupings.
2. **Provider Isolation in CI:** All CI test suites must mock Google Gemini API interactions; zero real
   outbound network requests are permitted during automated testing.
3. **Owner Live Smoke:** First activation in production requires a successful synthetic structured-output
   smoke test executed by the Owner via Settings.
4. **Boundary and Security Audits:**
   - Role-based authorization tests for every new route.
   - Rejection verification for prompt injection attempts and malformed inputs.
   - Schema validation, citation verification, and forbidden-phrase rejection coverage.
   - Concurrency locking tests (verifying exactly one active call install-wide) and rate-limit throttling.
   - Arbitrary terrarium and reference zone scope handling.
   - Timezone transition and daylight saving time (DST) calculations for weekly scheduling.
   - Atomic or transactional persistence verification and `ENOSPC` failure isolation.
   - Strict Demo Mode network isolation.
   - Confirmation that backup and support archives contain zero AI keys, reports, or usage ledgers.
5. **Full Repository Gate:** Integrated milestone releases must pass the complete repository test ladder
   via `npm run ci:all`.

### [HISTORICAL / RETIRED SUBTRACK — NOT ACTIVE GATES] Retired Frame Evidence & Feasibility Verification

The verification standards below belonged to the retired KA-FE0–KA-FE3 proposals and are retained
strictly for historical provenance. They are NOT active gates or acceptance requirements for Project
Keeper AI:

1. **Item 6 (KA-FE0 / KA-FE1) — Frame Evidence Benchmark & Gated Production Verification [RETIRED]:**
   - Deep benchmark across existing private archive data and frames evaluating candidate metrics (`focus_score`, `detail_score`, `brightness_mean`, `saturation_mean`, `underexposed_pixel_pct`, `condensation_pct`, `out_of_focus`), candidate plain-language categories, sampling cadences, and exclusion thresholds.
   - Zero presumption of report reliability for retained metrics prior to benchmark evaluation.
   - Gated promotion verification: KA-FE1 remains strictly held until an explicit, reviewed Owner promotion decision and tracker amendment are recorded.
   - Exact sampling cadence, stable tie-break resolution, DST transitions, and installation-local date handling across 7d, 30d, 90d, and 365d ranges.
   - Enclosure scope ownership filtering and date-tree pruning over large hierarchies (>100,000 unrelated files) without symlink traversal.
   - Parity evaluation with canonical Timelapse Daily Best selection and ranking criteria (`saturation_mean >= 8`, `brightness_mean >= 30`, `detail_score >= max(7.5, 0.45 * dayMaxDetail)`).
   - Plain-language overlapping category counts (measured/unavailable, color-like/IR-like, dark, low-detail, out-of-focus, representative availability) and verified `no stored frame in slot` empty-slot reason handling.
   - Quality runner priority and concurrency: timelapse jobs maintain priority, bounded admission timeout gracefully returns unavailable status on busy scanner, and partial cache hits are never presented as complete evidence.
   - Media quality cache hit/miss semantics, profile ID matching, and stat-identity (`dev:ino:size:mtimeMs:ctimeMs`) invalidation.
   - Weekly playback seven dated slot continuity: missing, unqualifying, or altered frames render explicit `unavailable` slots without compressing temporal continuity; zero background MP4/FFmpeg execution.
   - Media reference security: strictly local, short-lived media references issued only after revalidating current scope/ownership/stat identity on view; zero inclusion of image bytes, URLs, paths, or playback frames in saved exports, AI payloads, or application backups.
   - Camera-less and reference-zone scope isolation: scopes without configured cameras or reference zones omit camera evidence cleanly without error.
   - Byte-identical preservation of raw observation logs (`*-observations.jsonl`).
   - Programmatic inspection confirming zero forbidden safety copy across all frame evidence and playback interfaces.
2. **Item 7 (KA-FE2) — Scene Stability Feasibility Benchmark [RETIRED]:**
   - Synthetic known translation tests and private real image evaluation measuring false-alert and inconclusive rates across diurnal lighting cycles, glass fogging/droplets, and foliage motion.
   - Absence of automated promotion criteria: benchmark results require explicit Owner review and tracker amendment before any production consideration.
3. **Item 8 (KA-FE3) — Plant Coverage Feasibility Benchmark [RETIRED]:**
   - Private train/evaluation split partitioned by enclosure and observation epoch in an external approved workspace.
   - Manually reviewed ROI masks, quality filter failures, no-change negative controls, maintenance pruning, and discontinuity events.
   - Strict enforcement of calibration context: verification that Bioactive effective state (`Bioactive effective/on`) and configured plant inventory are required, and that the absence of either condition strictly results in zero green/plant output (complete abstention).
   - Proposed explicit measured acceptance and abstention criteria reviewed and approved by Owner prior to benchmark execution (without adopting unreviewed exact frame-count or metric thresholds in advance).
   - Rejection of automated biological growth/loss/health, biomass, disease, or animal interaction claims; raw green-mask drops treated strictly as un-attributed optical coverage discontinuities.

## Reports generation durability — delivered correction (2026-11-07, #1045 / #1046)

The incident-scoped engineering and app-only delivery are complete. Project Keeper AI remains active;
physical Reports-device and separate Keeper AI acceptance remain pending, and **#983 stays open**.
Earlier pending checkpoints above are retained as history, not current delivery status.

| Incident step | Verified outcome | Evidence |
| --- | --- | --- |
| RF-01 Origin | Missing worker `residentPhotoRelativePath` dependency reproduced with retained inputs and a synthetic red regression. | Same 30-day/all-section compiler selection before and after the pure formatter injection. |
| RF-02 Correction | Existing pure formatter and bounded first-origin diagnostics delivered without photo/occupancy/care rewrites or public contract changes. | Independent exact-source reviews; privacy, closed received-IPC budget and foreign-realm regressions. |
| RF-03 Durability | Definite failure preserves a valid prior; complete save survives actual process restart; response loss reconciles without POST replay; post-rename sync remains uncertain. | Native HTTP and independent-browser exact-download/restart tests; production restart retains the prior slot byte-for-byte. |
| RF-04 Qualification | Exact full application gate and independent committed-head review pass. | Source run `fcdda87f-48f3-4c6b-9a76-9cb06bf71eae`; fresh reservation run `24b87ef8-e9ea-44d7-8d70-25ddfbdee156`, each with all 43 commands, 19,861 Node passes and 36 existing skips. |
| RF-05 Delivery | Reviewed source/reservation merges, dual-platform rehearsal/publication and verified app-only deployment complete. | #1045 / #1046, immutable release 3.16.20, exact deployment plan and consumed approval below. |

### Source, release and independent evidence

Source #1045 merges as `469ebb6e5239acbb1b87f78544a0d3ef13953f6b`, with the exact reviewed application
tree `d867a1d1bfe9f29c55a5d0c31a5f9d0d23453caa`. Reservation #1046 merges as
`4f3df603ef9c3d82ed85ce7eb1babedcc88a4d1f`, preserving the single canonical **3.16.20** ledger append
bound to that application squash. Actual GitHub merge records, one-parent/tree equality, full-gate
receipts and real terminal independent-review messages are retained privately. Source operations
`7112e9f01065518b0b5744cf047ef30a` and `24aee36b43f83ff41b84ba46cc49cd54` settle verified/released.

The initial eight-check administrative reservation evidence expires after an interrupted local
session before PR creation; it is not extended or reused. Fresh normal full acceptance and a new
receipt-bound review qualify the unchanged reservation. No failed/interrupted run or passing subset
is combined into acceptance. All four required visual inventories complete: **214 / 6 / 12 / 48**
comparisons. Hosted CI remains a manually dispatched receipt verifier, not automatic application tests;
GitHub protection is unavailable on the private plan, so delivery honestly uses the approved
operator-attested local-independent review policy and still rechecks returned requirements.

The official non-publishing rehearsal verifies both `linux/amd64` and `linux/arm64` OCI metadata and
cleans its disposable output/source worktree. Stock BuildKit's bundled ARM64 emulator works without
host binfmt installation; no builder/daemon configuration or shared-image/cache pruning is performed.
The official dual publisher and independent metadata recheck confirm both namespaces share index
`sha256:ba8d20e73eb36b54e586ba96199060dee31a0f9edfb59b8caca5ace45d51ca37`, with AMD64 child
`sha256:dd81992e4279080cf74b5708df77262fa7e01320670047bc51321dfc758e63b7` and ARM64 child
`sha256:230433b483d15d3837205741d8dfb2397766b4f8183e4433932f1d49bbd2f50a`.

### Production verification and rollback boundary

The reviewed ordinary-CLI plan `44e6ef56bf55438c87492714c78836b29df6a101b045697361748cbb9b41f8c1`
binds the existing ordered Compose profile, nine unchanged mount roles and 170-second health deadline.
Actual read-only source/target compatibility proofs agree, require no migration, and have no pending
marker/baseline/database state. Early planning refusals remain fail-closed; bounded diagnostics locate
final live SQLite metadata revalidation, and a fresh stable capture succeeds without relaxed guards,
paused producers, canned proof or promotion of an inert diagnostic plan.

Approval `6f76a48c38b99ef2cc6f058f0478d12448f14f66f7934dd4f1dc91932e21bf51` is consumed only after
fresh preconditions. The durable journal and independent `deploy verify` report **verified**. The
installation runs **3.16.20 / 469ebb6e**, healthy with zero unexpected restarts, using the historical
namespace selected by the [existing `old` repository policy](../features/evergreen-ghcr-cutover.md).
Only the image reference changes; format 2, MTU 1280,
provider/hardware/recovery holds and primary-data semantics remain unchanged.

The prior **365-day / eleven-section** Gaia snapshot fully validates under the deployed image and
remains exactly **3,410,103 encoded bytes**, SHA-256
`ab35502efa2367b227dc65f9d7140e15c1cb0e3ba982b4f1953ff9292b1a6d7b`, across the production restart.
The actual deployed compiler also completes and fully validates the retained-input **30-day / all
eleven sections** request in **7,387 ms**, without POST/publication or replacing that saved slot.
This is generation and preservation proof, not a newly saved production 30-day receipt.

A fresh post-deployment read-only probe at **14:02 UTC** proves the retained **3.16.19 / f2f1a0ed**
image can still read the current format-2 installation, with semantic hash
`f266b6ef2a505bb27ca135022ecc5b1eec106c364b4285a908ac8c31ab38f268`. Rollback is **not activated**;
its separate approval/recovery safeguards remain required. Private operational artifacts preserve
image identities, environment hashes/preimage, mounts, review provenance and verification records.

### Owner checks and remaining limitations

1. Download the current saved report first if an independent copy is wanted; a successful generation
   replaces the one latest slot, and derived reports remain excluded from backup/restore.
2. On the Owner's normal device/browser, generate a **30-day, all-eleven-section** report. Confirm
   authoritative saved completion and download the complete Markdown.
3. Close and reopen Reports in an independent browser/session; reload the same saved report and
   confirm its selection and exact downloaded content without another generation request.
4. Repeat the **365-day, all-eleven-section** acceptance separately. If a response is uncertain, check
   the saved report/progress first rather than replaying POST automatically.

These are physical Owner checks, not claims of completed device or optional Keeper AI acceptance.
No frame-evidence, provider, sensor/hardware, schema, data-repair, backup-policy or namespace cutover
hold is lifted. The earlier intermittent native recovery-test refusal remains unclassified, although
its instrumented corpus and both final full gates pass; bounded fixture diagnostics are retained.

Platform follow-ups remain explicit: Antigravity vault ownership failures block specialist startup,
and replayed completion notices/session restarts complicate orchestration. Official OpenCode and
OpenChamber remain unmodified; only bounded parent recovery is used. Consider upstream fixes rather
than provider-chain reordering or a host fork. Publication also reports **22 existing production npm
advisories, including two critical**; package manifests are unchanged from 3.16.19, and unrelated
forced dependency upgrades are not included. Dependency remediation needs its own reviewed scope.

## Combined correction delivery; wider roadmap remains paused (2026-11-10)

The Owner subsequently authorized the frozen combined candidate through source delivery, image
publication and app-only deployment. This records the admitted Keeper/Reports/Overview correction
slice, not a resumption or completion of the wider Keeper AI roadmap. The existing paused/partial
classification, request-only provider safeguards and separate activation/data/hardware holds remain.
Earlier pause and failed-run checkpoints are retained verbatim as historical evidence.

The delivered corrections include bounded preparation-failure feedback, draft-preserving action
recovery, the scoped Reports disclosure, distinct Overview loading/unavailable states and thumbnail
veil, detail/coverage controls, and header geometry. The reviewed care-source tuple disposition is
retained; no blind source-pin refresh or live provider activation is inferred. Temporary shared
browser instrumentation was removed before final verification. The sub-1,400 ms failed-boot handoff,
at-least-1,500 ms normal splash, strict greater-than-12-hour idle eligibility, four browser workers
and zero retries remain, without relaxed deadlines, assertions or visual tolerances.

The exact combined application run `cb55e5d1-e1f7-4088-af82-cd977d952f3c` passed **43/43 commands**:
21,237 Node tests with 36 existing skips, 354 smoke tests with one existing skip, all 49 visual cases /
280 comparisons, fresh strict/expanded coverage and the remaining frontend/Python/lint/structure
gates. The authoritative source and evidence limits are in the
[integrated delivery milestone](project-pipeline-strengthening.md#verified-integrated-source-and-deployment-2026-11-10).
No focused run, partial visual inventory or old-base receipt was promoted to a new full-gate pass.

PR #1051 produced exact application squash `4ff210e3e4717a615f501ab44f5a981f7b07bd1c`, tree
`b08d423bfd85f92bc6b9fff31a3922cb44fb2a42`, with its sole reviewed parent. Separate ledger PR #1052
reserved **3.16.21** naming that application revision through active v1 acceptance; build identity is
the application commit rather than the ledger-only commit. Both architectures and both publication
namespaces independently verify index
`sha256:e7d52cf577347a1ceb985e20bf836c90b7dc29962f179efa6d646981b24ecc4d`, metadata, attestations and
license labels. The established production namespace remains selected; no public cutover occurs.

The fresh native plan received exact independent review and one-use Owner attestation. Under the
explicitly bounded supervised-call direction, native image-only apply succeeded **2026-11-10 02:35
UTC** and stopped the call group immediately. Consumed approval, protected environment preimage and
the verified durable journal are retained. Native `deploy verify` plus independent API/runtime
inspection confirm **3.16.21 / 4ff210e3 / format 2**, healthy with zero restarts, UID/GID
`10001:10001`, unchanged nine mount roots/ACLs, port 3003 and MTU 1280. Only the image-reference
assignment changed; no sensor-service pause, migration, adoption, scheduling or configuration
activation was performed. The separately authorized prerequisite staging-root repair did not alter
the other seven roots or environment bytes.

Fresh read-only backward probes against retained 3.16.20 still refuse common-cut final revalidation;
no current backward-compatibility result or rollback authority is fabricated. The exact prior
failure predicate, historical network-error cause and original Owner incident code remain
unobserved. These limits are distinct from the successful forward deployment verification.

No live report-generation POST, saved-slot replacement, report-content checksum acceptance, live
Gemini request or new physical-device/hardware acceptance was performed in this delivery. Earlier
3.16.20 saved-report evidence remains historical, not a fresh 3.16.21 claim. Owner read-only
Reports/Overview observation remains appropriate before separately requested generation/provider
checks. Original source lanes, the six dirty handoff edits, protected primary splash test and rebase
backup remain preserved; no broader cleanup or project-resume authority follows from this record.

## Verified source delivery and retained operational holds (2026-11-17)

PR #1105 is merged as `b85c6a323cd1b2ee85aea756d542575b0480a4c3`, with exact accepted tree
`aa32c32ed7c21f9ad037f0313a1fb2b728126b85` and sole parent `b455b2ad`. Full-gate run
`e063d2b5-8d74-4a1d-a2bd-9cd6c457e1a9` passes all 43 commands, including 23,557 Node tests
with backend/expanded coverage, all six Reports cases, browser checks and all four visual commands.
The actual terminal independent review is retained and natively packaged; remote and local immutable
merge identities are independently verified. The automatic native source anchor is registered.

Source availability is not deployment, migration, provider qualification or biological acceptance.
Existing provider/credential/data and operational holds remain. Current C20 pins are unchanged:
five current care tuples refuse and ten unaffected selections accept.

The separate ledger-only administrative candidate passes genuine post-merge checker qualification and
all eight reservation commands, without a full receipt. Its first real v4-hook push ends with an
unknown outcome and retained lock. The remote branch is absent at observation, but official read-only
reconciliation remains inconclusive; that is not permission to retry or unlock. The retained
repository/master scope blocks ordinary source publication, not just that reservation branch.

The Owner separately authorizes preparation of a genuinely full-qualified, independently reviewed
successor on a new branch. This candidate includes the already-owed Keeper, Blue Whale and Pipeline
tracker/index updates alongside the original ledger append, avoiding three additional closeout PR
cycles. Its full acceptance, exact terminal review and inert native recovery plan remain required.
Preparation grants no recovery effect: the exact plan still needs fresh Owner approval. The unknown
predecessor remains preserved; this path does not revive frozen R or F's narrow reservation lineage.
No full-successor gate, push, merge, recovery or operational success is claimed by this record.

## Keeper care activation — migration and restart verified (2026-11-18)

The [verified app-only rollout](project-delivery-top-five.md#verified-v3-delivery-and-app-only-rollout--2026-11-18)
deployed 3.16.27 (`b85c6a32`), but did not migrate Keeper AI state or qualify care research. The Owner
observed the migration refusal in Keeper AI Settings despite enabled AI and experimental visibility.
The existing Reports test result is separate from the care test; the refusal is not a failed live
provider request or a reason to reset a key. The wider roadmap, including KA-03, remains paused.

- [x] **Read-only preview.** Verified the running app version, revision, data format, health and notes
  mount identity. Ran the shipped CLI from the same immutable image as the app user, with only the
  matching notes bind mounted read-only and no network. The CLI exited 0 with `status: dry_run`,
  `migration: legacy`, `canonical_lock: absent`. The offline maintenance gate was absent at preflight,
  and the same app was still running healthy afterward. Local and UTC dates agreed at observation;
  this is not approval for downtime or proof of a later migration window.
- [x] **Offline migration.** After a pinned-image rehearsal, independent review, exact outage
  approval, and Owner confirmation of settled requests and exclusive maintenance, the app drained
  and stopped cleanly. The [runbook](../operations/keeper-ai-state-migration.md) preview was repeated
  with writers stopped and the local and UTC quota dates in agreement. One offline apply then
  verified the committed marker, private v2 state, no remaining migration locks, and equality of
  the private credential, model, report validation, enablement, limit and consumed allowance. No
  raw credential, digest of the credential, or care data was exported. No recovery or cleanup
  mode was used.
- [x] **Restart and runtime checks.** After separate restart approval, the same 3.16.27 container
  started healthy without a sensor restart or change to the automatic restart count. The version
  endpoint confirms the exact revision and format 2. Read-only inspection verifies committed state,
  absent locks, and configured, enabled Google with the report validation still current. Care is
  not yet qualified. Enough shared allowance was available for a synthetic care test at observation.
- [ ] **Owner read-only smoke.** Open a saved Report and an existing manual Care Profile after
  restart. No report regeneration, provider action or Save is needed for this check.
- [ ] **Synthetic Owner care test.** After separate Owner approval and UI consent, run **Test
  native-search care research** once with the active provider and its report-validated model. This
  sends a synthetic species and saves no care sheet. Require a passing care qualification status.
- [ ] **One unsaved Chahoua result.** After separate Owner approval and the UI's per-request consent,
  research the saved species if it lacks matching guidance, or compare the eligible assigned sheet.
  Research sends the saved species; comparison also sends the saved sheet. Check whether citations
  support the claims and distinguish ambient from perch temperatures. Do not stage or save a draft.
  Both actions require at least two remaining shared provider requests at admission and native search
  may incur separate charges. Do not repeat an attempt after an uncertain result without review.

Only the approved Keeper state migration and app stop/start were performed in that maintenance
window. No provider call, care-profile change, source publication, new deployment or full CI formed
part of the migration. No unrelated C12, C20, capture, credential-operation or hardware hold is lifted.

### First live care test and scoped corrective slice (2026-11-18)

After the verified restart, the Owner's separately initiated synthetic care test returned HTTP 500
after 30,285 ms. This matches the Google client's 30-second per-request timeout, but the retained
access record does not identify the provider step or include a safe error code. Rechecking live state
confirmed that migration remained committed, Google Reports remained enabled and validated, and care
remained unqualified. No automatic retry, key or model change, or live Chahoua request followed.

The Owner approved a finite 60-second default for Google care generation only, with existing
deadlines for token counting, Reports, OpenAI and the browser unchanged. The corrective slice also
clarifies the Settings care-test timeout and replaces internal status wording with readable copy.
Only focused synthetic verification and independent review are in scope before full CI. No live
provider request or rollout is authorized in this slice. KA-03 remains paused.

Focused validation passes 293 backend and 78 frontend tests, including a simulated Google care
response after 31 seconds, abort at 60 seconds, and unchanged 30-second count and report deadlines.
The focused backend selection fully covers the Google client; it is not full-gate coverage.
Browser and server care-test timeout cases show possible charges in the visible alert, with no
automatic retry. All three targeted style-guide comparisons pass without baseline updates;
this is not full visual inventory acceptance. The frontend build and bundle, documentation,
architecture, complexity, size, repository test hygiene and scoped lint checks pass.

## Consent and data-flow clarification — source-only candidate (#1124, 2026-11-24)

Independent review and mocked Google and OpenAI token-count and generation requests verify the
disclosure boundary: notes, saved care sheets and general instructions require opt-in, but other
selected fields such as resident origin can still be sent. Redaction is limited. Setup follows
report test, explicit enablement, then separate optional native-search care qualification.
Independent visual review and Owner preview approval cover the expanded Keeper Settings change;
the focused candidate uses only the three intended expanded snapshots (320, 390 and 1280 px).
Exact integrated CI and source merge are pending. No release, public-launch candidate or deployment
is authorized by this milestone.

The timeout correction is already source-merged in #1116 at `24ebcb64`; deployment of that
correction is not verified. The last verified installation evidence above remains 3.16.27.
Issue #1049 remains open for a separate Owner read-only smoke of an existing saved Report and manual
Care Profile, and for live care qualification under separate approval and fresh consent. The
provider retry, unsaved Chahoua trial and KA-03 remain held; no live requests or operations occurred.

## Hosted Report provider expansion — 2026-11-26

The Owner approved Azure AI Foundry, OpenCode Zen, and OpenRouter within each API's limits.
All three target Reports and follow-ups first, with one approved GPT-5.4 Mini route apiece.
Microsoft Foundry's v1 Responses reference, OpenCode's Console inference reference and OpenRouter's
published OpenAPI did not establish exact pre-generation counting. Instead, the Owner approved a
conservative local cap on the entire outgoing payload, with exact counting unchanged on Google and
direct OpenAI. Each provider has separate write-only credentials; no fallback, automatic retries,
or native-search Care for the new providers. Native search, citations, and saved-provenance rollback
need separate qualification before extending Care.

The two-provider private state remains readable on rollback; while a hosted provider is selected,
the old binary sees AI disabled, not an alternative recipient. Preserve shared usage and never
restore old credentials or quota snapshots to make AI work. Source review, Owner visual approval,
and the CI coordinator's grant precede delivery. Live inference, live Care acceptance (#1049), and
deployment are not authorized by this milestone.

Focused source verification exercised mocked provider dispatch, rollback with the predecessor's
reader/writer, and browser setup at 320, 390, and 1280 px. Independent backend and visual reviews
approved after corrections. The Owner approved the synthetic Settings preview and CI handoff;
only the six affected Keeper screenshots were updated. Mocked success is not live provider
qualification. The exact candidate still requires the coordinated full gate.

## Saved Reports reload / Prepare race — source-only follow-up (#1049, 2026-11-27)

The original action-local stale-report recovery remains in place. A synthetic browser reproduced
a distinct race on `ee84102b`: a second Prepare during the main Reports reload sent the old save
time and prevented the fresh response from publishing. The same test passes with Prepare and
inline reload blocked by the current read. A deliberate subsequent Prepare uses the newly
displayed snapshot and unchanged question, preset, and notes choice. The focused run passes four
browser cases and 155 frontend cases, including exact download retention on failure and late
scope settlement. No automatic prepare, report generation, or provider request is introduced.

This slice requires independent review and exact coordinated source acceptance. It does not
close #1049, qualify live Care, authorize deployment, or change the separately held C12 queue item.

## Deterministic rapid changes in Reports — 2026-12-01

This KA-00/KA-01 follow-up calculates temperature and relative-humidity rises and drops from the
same selected-period canonical report series. It works with Keeper AI disabled. The report and its
Markdown cite the measured endpoints, signed change, elapsed time, contributing readings and
evaluated coverage. The [Reports contract](../features/reports-workspace.md#rapid-changes) records
the review thresholds, cadence, continuity, and selection rules.

Synthetic verification compares gradual and rapid series with the same extrema, exercises the
standard 15-minute saved cadence and missing samples, and checks gap, probe, calibration, and exact
period boundaries. It exercises saved snapshot and Markdown parity, empty history, Fahrenheit
display, and retained downloads from older snapshots. Keeper AI review can consume this evidence in
a later milestone. Field calibration can inform future Project Buzz notification work. The
separate offline Reports effort (#1049) owns acquisition behavior.

### Drift and unexpected rapid changes

The Owner prioritized long-term temperature and humidity drift with currently saved target context.
Rapid findings now require a materially larger swing than comparable prior measurements. A recorded
schedule edit limits comparisons to readings collected after that edit. Target excursions
retain their existing reporting rules. Synthetic verification covers 30 and 90 days of gradual
drift, routine misting, a larger response, a calibration boundary and a recorded schedule edit.
