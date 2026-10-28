---
project: "Ecdysis"
description: "Gaia shedding unnecessary complexity."
status: complete
availability: "not-applicable"
availability_note: "Simplification/retirement delivery history, not a single feature; current Reports and optional Gemini review are separate later work."
current: "Closed 2026-09-21 after Gaia 3.0.0/3.0.1 shipped and EX-11 integrated verification passed; follow-up release 3.0.2 deployed 2026-09-22."
next: "Non-blocking follow-ups tracked separately: GitHub Actions billing, a11y gaps."
updated: "2026-10-27"
---

# Project Ecdysis: Gaia shedding unnecessary complexity

> **Historical delivery record — reconciled 2026-10-27.** This completed simplification project
> records retirement of the old automated analysis/report/provider pipelines. Later deterministic
> [Reports](../features/reports-workspace.md) and [optional Gemini review](../features/keeper-ai-review.md)
> are implemented separately; blanket no-report/no-AI language below records the earlier scope.
> Original milestone, planning and delivery narration remains verbatim, including superseded
> incomplete/planned status statements. This notice is not new deployment evidence.

## Historical delivery record

> **Bounded EX-01 Settings followup delivered and verified as 2.2.1.** The original 2.2.0
> closeout landed through PR #644. Followup PR #645 and reservation PR #646 are merged; publication,
> app-only deployment, core health and fresh V10 audits passed. Hosted CI and bounded live read-only
> verification also passed within the limits recorded below. Original authenticated live followup limits
> remain recorded below. EX-02 is delivered and locally verified under explicit user acceptance;
> its closeout landed through PR #649. EX-03 is delivered as 2.3.0 with the deployment limits recorded below;
> bounded user-review polish is deployed as 2.3.1 after PRs #654/#655; bounded post-smoke independently passed.
> Implementation PRs #657/#658/#659 and reservation PR #660 are merged; 2.4.0 is deployed healthy.
> EX-04 is delivered within the recorded limits; read-only postchecks and closeout PR #661 passed/merged.
> Validation-fix PR #662 and reservation PR #663 are merged; 2.4.1 is deployed healthy after the reviewed clean-stop retry.
> Bounded 2.4.1 postchecks independently passed; closeout PR #664 merged, with completion/cleanup recorded in its final comment.
> EX-05, feedback fixes, and post-release polish delivered; release 2.5.3 deployed healthy.
> EX-06 and EX-12 delivered; release 2.6.0 published and deployed healthy with zero restarts.
> Post-release diagnostic precision and smoke stability fixes delivered; release 2.6.1 published and deployed healthy with zero restarts.
> Zero-padding medians fix, strict event bundling, and generation progress bar delivered; release 2.6.2 published and deployed healthy with zero restarts.
> Probe de-cluttering, operational event table, window clamping, and modal stepper layout delivered; release 2.6.3 published and deployed healthy with zero restarts.
> Timeframe filename, stepper rebalancing, dead probe filter, clean event logs, and downstream window clamping delivered; release 2.6.4 published and deployed healthy with zero restarts.
> Privacy card removal, query progress rebalancing, and long-generation warning delivered; release 2.6.5 published and deployed healthy with zero restarts.
> V2 timestamp progress hook, visible generation notice, and in-app navigation guard delivered; release 2.6.6 published and deployed healthy with zero restarts.
> Step indicator replaced by percentage display and streamlined parameters delivered; release 2.6.7 published and deployed healthy with zero restarts.
> Sensor rename fix for prior display names delivered; release 2.6.8 published and deployed healthy with zero restarts.
> 4 GiB timelapse staging budget and user-friendly error copy (EX-10) delivered; release 2.6.9 published and deployed healthy with zero restarts.
> EX-08 timelapse refinements delivered; release 2.7.0 published and deployed healthy with zero restarts.
> User-review UI/UX refinements delivered; release 2.7.1 published and deployed healthy with zero restarts.
> EX-09 delivered through PR #702 at revision `7507ebbdc6f1f45a28475eaa3e801d304da4ccf3`:
> isolated media quality cache and condensation filtering implemented, automated plant/wetness scores
> retired. Pre-deployment verification caught a release-blocking startup defect in that payload: the
> cache root defaulted to `/data/media-quality-cache`, which the sandboxed container user cannot
> create. Fixing PR #704 keeps the cache in writable container scratch and hardens the cache root.
> Release **2.8.0** is published and deployed healthy with zero restarts at corrected payload
> `5d26d348`; see the
> [2.8.0 payload correction and deployment record](#release-280-payload-correction--2026-09-18).
> Post-2.8.0 owner-only cache hardening (PR #706) and 2-year retention pruning (PR #709) delivered; release 2.8.1 published and deployed healthy with zero restarts.
> Cinematic cross-fade toggle, cache-aware telemetry, and regional sensitivity ceilings delivered; release 2.8.2 published and deployed healthy with zero restarts.
> Midday prime-window ranking, real-time encoding progress streaming, and succinct microcopy delivered; release 2.8.3 published and deployed healthy with zero restarts.
> Timelapse fog regression fixed on master at revision `9e62e7bfc159c15bc1e0629c0f8b7b69a3c01318`: diffuse glass fog and monochrome IR frames are excluded by validated `detail_score`/`saturation_mean` metrics, and daily-best now ranks by real clarity; release 2.8.4 published and deployed healthy with zero restarts.
> Timelapse selection reworked on master at revision `0079c83f312beb5965d4da6ee3a8302a269a1af4`: Daily Best returns each day's crispest clear frame (argmax `detail_score`, no time bias), the inverted darkness gate is replaced by a fog-immune `brightness_mean` floor, medium haze is caught by an always-on relative guard, and fully fogged days are skipped instead of filled with fog; release 2.8.5 published and deployed healthy with zero restarts.
> Automatic Daily Best (zero-config, hidden controls) and per-filter All Photos controls delivered; release 2.8.6 published and deployed healthy with zero restarts.
> EX-11 remains planned. Ecdysis is not complete.

Project Ecdysis proposes a deletion-first simplification of Gaia: retire low-value automated
analysis and report machinery, preserve reliable environmental, camera, care, account, backup, and
setup capabilities, and add only bounded keeper-facing evidence that justifies its complexity. The
100-decision source is [issue #595](https://github.com/mv2sa/terrarium-tracker/issues/595). Its
exhaustive transcription and later owner refinements live in the sibling
[Ecdysis decision ledger](ecdysis-decisions.md); this tracker intentionally does not duplicate those
100 entries. [Umbrella issue #624](https://github.com/mv2sa/terrarium-tracker/issues/624) organizes
the live milestone issues without authorizing their implementation.

## Status and release posture

- The initial 2026-09-06 planning record completed documentation and issue organization without
  authorizing implementation, migration, release work, or deployment. The 100-decision ledger and
  later-milestone plans remain preserved as that historical scope record.
- Subsequent user authorization on 2026-09-06 starts **EX-01 only**. Its pre-deletion measurement
  checkpoint and integrated candidate gates passed. Reviewed implementation and reservation PRs
  are merged; release 2.2.0 is deployed with verified core health and bounded read-only smoke.
  Corrected hosted CI passed; PR #644 merged the original closeout as `081127b`. Live authenticated
  manual followup remains explicitly unexecuted, not inferred from the completed bounded checks.
  No subsequent EX milestone ran in parallel under that EX-01 authorization.
- The user subsequently requested the bounded EX-01 Settings followup recorded below. Its source
  changes passed integrated gates and independent reviews; PR #645 and reservation PR #646 merged,
  and release **2.2.1** was published and deployed. Hosted CI and bounded live read-only verification passed;
  authenticated live interactions and destructive care actions were not exercised.
  No later EX milestone or broader care-history redesign was included in that followup.
- The user separately authorized **EX-02 implementation** on 2026-09-07: consolidate duplicate
  validation without reducing assurance, then review, integrate, measure, and complete the applicable
   merge/verification handoff. Final local acceptance and PR #648 merge subsequently completed;
   focused source tests and authorization alone were not treated as integrated acceptance.
- **Gaia 3.0 remains only a proposed product label.** EX-01's followup shipped as **2.2.1**;
  EX-03 polish shipped as **2.3.1**; the current application version is **2.4.1**. This reserves no later version.
- The user authorized EX-01 deployment **after reviewed merge**, subject to the
  required [gate ladder and release procedure](../agent/gate-ladder.md). This is not permission to
  bypass candidate validation, release preparation, backup/rollback safeguards, or deployment checks.
- The label does not imply an app-data-format bump. Any future storage or schema change must be
  separately designed, reviewed, authorized, and proven compatible before it can enter scope.
- EX-01 maps to [issue #625](https://github.com/mv2sa/terrarium-tracker/issues/625); its authorization,
  initial #594 checkpoint and delivery evidence remain below. EX-02 / #626 closeout landed via
  PR #649 at `ef4a3818f79d72f0381d3a163111715b5bb5f20f`.
- The user explicitly authorized the entire prepared **EX-03 implementation**, reviewed PR/merge,
  deployment and tests. EX-03 is now delivered as 2.3.0 after local/hosted validation, published-image
  verification and an explicitly authorized one-time forced-stop deployment. Its shutdown and
  post-smoke limitations remain below. At that delivery checkpoint EX-04 through EX-12 had not started.
- The bounded **EX-03 15-point user-review polish is deployed as 2.3.1 / c4e0a7f** after
  reviewed PR #654, reservation PR #655, exact local gates, hosted success and published-image
  verification. Fresh consent for this transition, separate from the consumed 2.3.0 claim,
  authorized the bounded forced-stop procedure below. Health, audit and independently verified
  bounded post-smoke passed; authenticated live rendering/interactions were not exercised.
  That polish authorization did not activate shutdown work; the later 2.4.0 authorization below does.
- EX-03 closeout **PR #656 merged as `baa5c790eb0061293a2bb81691c1f07fc38abc62`**, the initial
  execution base. The user authorized the approved **2.4.0 feedback, whole-process shutdown and
  EX-04 plan** through reviews, gates, merges, publication, deployment and cleanup: at least three
  implementation PRs plus one reservation, one version candidate and deployment. Feedback PR #657
  has merged after exact full-gate acceptance, followed by shutdown PR #658 and EX-04 PR #659.
  Reservation PR #660 is merged; the exact published payload passed bounded runtime proof on both
  platforms and is deployed healthy as **2.4.0 / c0e8d3e**. The transition from **2.3.1 / c4e0a7f**
  consumed the authorized forced old-process stop. Feedback wording “3.2.1” referred to that older
  deployed version. Independent read-only postchecks passed and closeout PR #661 merged; the
  bounded user-validation fixes below merged through PR #662 after their exact gate. Reservation
  PR #663 is merged and 2.4.1 is published and deployed healthy after a separately reviewed retry;
   bounded postchecks independently passed. Closeout PR #664 subsequently merged as `0fc59497`,
   with completion/cleanup recorded in its final PR comment. Authenticated live UI was not
   exercised by the recorded delivery verification; no additional evidence is inferred from closeout.
- On **2026-09-08**, fresh user approval authorized **full EX-05 plus seven feedback fixes** through
   reviewed/gated PRs and merges, one combined release/publication/deployment, necessary service
   restarts, postchecks and closeout. PR #665 (feedback fixes) and PR #666 (EX-05 setup simplification and bioactive baseline) were merged; post-deployment feedback fixes landed in 2.5.1, 2.5.2, and 2.5.3. On **2026-09-13**, explicit approval authorized **EX-06 and EX-12** (selectable Data Report with custom date ranges up to 366 days, 10 granular section toggles, server authority query path, and event consistency); implementation merged on master at revision `a6d070ee60df73826766f7a5f4c9116bc08af33f`. Reservation PR #674 merged; release **2.6.0** was published to GHCR (dual-image index digest `sha256:355561263e3ce258f518128b69c1637159b9c0b520741fbf19f3ace922291111`), deployed app-only, and verified healthy with zero restarts. Post-release patch fixes (diagnostic target precision, overview modal parity, units, date range pipeline, and smoke test stability) landed on master at revision `1221d6150d8c6cedac6a5a0857518327136322d1`. Reservation PR #676 merged; release **2.6.1** was published to GHCR (dual-image index digest `sha256:4c99a703706c83fba3411ffb73c9ac374188af1da317dad979c56f405f52de0a`), deployed app-only, and verified healthy with zero restarts. Post-release fixes (zero-padding medians fix, strict event bundling, and generation progress bar across all time ranges) landed on master at revision `2fc09dca04a2c0d6fd5d92d1274accbb0af61702`. Reservation PR #678 merged; release **2.6.2** was published to GHCR (dual-image index digest `sha256:3b8304bbc3fe9480f0c51965d48f618c4b199c346aabf23bab9fe6a26f97cd86`), deployed app-only, and verified healthy with zero restarts. Reservation PR #680 merged; release **2.6.3** was published to GHCR (dual-image index digest `sha256:1c89e4579e22138d8250460e4765d1bd016bbad3448a670ac28c2748ed41acdb`), deployed app-only, and verified healthy with zero restarts. Reservation PR #682 merged; release **2.6.4** was published to GHCR (dual-image index digest `sha256:088082f649c2418c24ad11db4fe500b1794e5b3e376b76f3673d6b85d32b4675`), deployed app-only, and verified healthy with zero restarts. Reservation PR #684 merged; release **2.6.5** was published to GHCR (dual-image index digest `sha256:9e12811084cb0a7d83ee9d33e77bb2deaeda57fb1188c7cce247161c7e2f58ff`), deployed app-only, and verified healthy with zero restarts. Reservation PR #686 merged; release **2.6.6** was published to GHCR (dual-image index digest `sha256:75fdf9ded381987f8c31799fe57959e4af59c4fdf8a16da242f7ba91dea1d4f0`), deployed app-only, and verified healthy with zero restarts. Reservation PR #688 merged; release **2.6.7** was published to GHCR (dual-image index digest `sha256:795e8217cae570a18d4c1a5fb51adfddb263d9b394439d4de8866eeb2ce8c692`), deployed app-only, and verified healthy with zero restarts. Reservation PR #690 merged; release **2.6.8** was published to GHCR (dual-image index digest `sha256:eac3bb971d145f517137149df2491e9453f636a5c8263b501e81ee518e690ffb`), deployed app-only, and verified healthy with zero restarts. **EX-08 through EX-11 remain unauthorized**.
- EX identifiers remain concise tracker aliases for the live milestone issues under
  [umbrella #624](https://github.com/mv2sa/terrarium-tracker/issues/624). An issue identifier is not
  a promise of a separate pull request.

## Desired outcome and scope boundary

Ecdysis should leave a smaller, coherent product that protects useful raw evidence and manual care
records while removing active machinery that does not support a useful keeper decision. Deletion is
measured by actual runtime, dependency, artifact, test, and gate evidence rather than asserted
savings. Replacement redesign is not a prerequisite for removing retired paths.

The decision ledger is the authority for individual keep/remove/refine choices and controlling
revisit outcomes. At a program level, the intended work is limited to:

- one safe, integrated deletion milestone that retains archive, backup, camera, and timelapse
  continuity;
- an all-enclosure overview and unified evidence timeline;
- bounded resident care history and manual weight records;
- simplified setup with non-destructive Bioactive choices;
- a selectable, one-enclosure Data Report covering at most one year, with concise and internally
  consistent environmental-event evidence;
- a verified sensor-rename correction, timelapse usability work, and a separate suspected-cutoff
  investigation; and
- a bounded local-image feasibility decision that may end with retirement rather than production
  implementation.

Ecdysis does not absorb the full scope of
[issue #597](https://github.com/mv2sa/terrarium-tracker/issues/597). EX-04 is a bounded care-history
and weights child; #597 remains open for all broader work. Ecdysis also does not activate passkeys,
authorize enclosure data deletion, introduce cloud/AI interpretation, or turn uncertain image
evidence into health, welfare, activity, sighting, insect, or concern scores.

## Source and adjacent-issue ownership

| Reference | Relationship to Ecdysis |
| --- | --- |
| [#624](https://github.com/mv2sa/terrarium-tracker/issues/624) | Ecdysis umbrella. Organizes the milestone issues; does not itself authorize implementation or reserve a release. Gaia **3.0.0 shipped 2026-09-21**; **EX-11 integrated verification completed 2026-09-21** (see below); all milestone issues closed. |
| [#595](https://github.com/mv2sa/terrarium-tracker/issues/595) | Audit and 100-decision interview source. Audit-evidence closure is separate from implementation and must not imply that an EX milestone shipped. |
| [#597](https://github.com/mv2sa/terrarium-tracker/issues/597) | Remains open. EX-04 owns only the bounded resident care-history and weights child described in the decision ledger. |
| [#609](https://github.com/mv2sa/terrarium-tracker/issues/609) | Closed and deployed in 2.1.36. It owns the canonical exclusion and environmental-event evidence pipeline. EX-06 and EX-12 consume that pipeline and must not duplicate its calculators or history loads. |
| [#640](https://github.com/mv2sa/terrarium-tracker/issues/640) | EX-12 owns the Ecdysis follow-up that makes shipped #609 evidence concise, cadence-aware, and internally consistent without weakening its evidence contract. |
| [#242](https://github.com/mv2sa/terrarium-tracker/issues/242) | Existing thumbnail work retains its own ownership. It may start after the deletion baseline and coordinate with EX-03. |
| [#589](https://github.com/mv2sa/terrarium-tracker/issues/589) | Existing Help work retains its own ownership; coordinate existing controls without making a new tooltip system a prerequisite for EX-05. |
| [#593](https://github.com/mv2sa/terrarium-tracker/issues/593) | Supplies the final retained-UI audit at the EX-11 boundary. |
| [#594](https://github.com/mv2sa/terrarium-tracker/issues/594) | Records an early pre-deletion baseline and a final post-deletion baseline. Report measured timings and sizes only; do not claim unmeasured savings. |

### Audit-source closure for [#595](https://github.com/mv2sa/terrarium-tracker/issues/595)

Close the #595 audit evidence independently from delivery by recording:

1. a link to the sibling ledger and confirmation that decisions 1–100 are present once each, with
   supplied reasons preserved and unsupplied reasons identified as such;
2. a link to this tracker and its mapping of the revisit outcomes into EX milestones;
3. an explicit statement that planning completion is not implementation completion; and
4. only sanitized summaries—never raw private evidence.

That closure demonstrates faithful planning capture. It is not acceptance evidence for EX-01 or any
later milestone.

## Work graph

The graph is dependency-based; numeric order is an identifier convention, not a requirement to
create one pull request per issue.

| Node | Depends on | Downstream or coordination |
| --- | --- | --- |
| [Umbrella #624](https://github.com/mv2sa/terrarium-tracker/issues/624) | Planning and issue organization | Tracks the program without authorizing implementation. |
| [Audit source #595](https://github.com/mv2sa/terrarium-tracker/issues/595) | None | Its evidence closure remains separate from every implementation milestone. |
| [Baseline #594](https://github.com/mv2sa/terrarium-tracker/issues/594) | None for the pre-deletion measurement | Its pre-deletion checkpoint gates EX-01; its post-deletion checkpoint follows EX-01 and allows independently owned [#242](https://github.com/mv2sa/terrarium-tracker/issues/242) and [#589](https://github.com/mv2sa/terrarium-tracker/issues/589) to start. |
| [EX-01 / #625](https://github.com/mv2sa/terrarium-tracker/issues/625) | Explicit implementation authorization and the small #594 pre-deletion measurement checkpoint—not completion of the full audit | Its deletion and #594 post-deletion baseline unlock product delivery work. |
| [EX-02 / #626](https://github.com/mv2sa/terrarium-tracker/issues/626) | Separate implementation authorization received 2026-09-07 | Delivered/local verification accepted; closeout landed through PR #649. Historical evidence and comparison caveats remain below. |
| [EX-03 / #627](https://github.com/mv2sa/terrarium-tracker/issues/627) | EX-01/post-deletion baseline and explicit implementation/deployment authorization | Delivered as 2.3.0 after reviewed merges, gates and published-image verification; bounded post-smoke passed, with one-time forced-stop and unauthenticated-only limits retained. Shared thumbnail scope remains bounded to #242. |
| [EX-04 / #628](https://github.com/mv2sa/terrarium-tracker/issues/628) | EX-01 baseline and approved 2.4.0 plan; integrates merged shutdown registration and feedback preferences | Delivered as 2.4.0 within recorded runtime/deployment limits; authenticated live UI untested; remains a bounded child of broader parent [#597](https://github.com/mv2sa/terrarium-tracker/issues/597). |
| [EX-05 / #629](https://github.com/mv2sa/terrarium-tracker/issues/629) | EX-01/post-deletion baseline and fresh 2026-09-08 user approval | Candidate full gate passed; PR #665 merged to master; EX-05 PR pending review/merge before combined release. |
| [EX-06 / #630](https://github.com/mv2sa/terrarium-tracker/issues/630) | EX-01, EX-04, EX-05, their post-deletion baseline, and the canonical output shipped by [#609](https://github.com/mv2sa/terrarium-tracker/issues/609) | Expands the Data Report and coordinates with EX-12 under one integration owner without duplicating #609. |
| [EX-07 / #631](https://github.com/mv2sa/terrarium-tracker/issues/631) | EX-01 and its post-deletion baseline | Verifies the sensor-rename report before any fix. |
| [EX-08 / #632](https://github.com/mv2sa/terrarium-tracker/issues/632) | EX-01, its post-deletion baseline, and the EX-10 finding | Owns retained timelapse workflow improvements. |
| [EX-09 / #633](https://github.com/mv2sa/terrarium-tracker/issues/633) | EX-01 and its post-deletion baseline | Produces a local-image feasibility go/no-go decision; implementation is not guaranteed. |
| [EX-10 / #634](https://github.com/mv2sa/terrarium-tracker/issues/634) | None for read-only or synthetic investigation | Investigated and resolved: code-level cutoff refuted; 4 GiB staging budget and friendly error copy unblock EX-08. |
| [EX-11 / #635](https://github.com/mv2sa/terrarium-tracker/issues/635) | Accepted disposition of every authorized milestone, including EX-12, final retained-UI audit [#593](https://github.com/mv2sa/terrarium-tracker/issues/593), and required candidate gates | Produces integrated release-candidate evidence; release and deployment remain separately authorized. |
| [EX-12 / #640](https://github.com/mv2sa/terrarium-tracker/issues/640) | EX-01 and its post-deletion baseline; coordinate delivery with EX-06 | Refines the shipped #609 event evidence for keeper readability and internal consistency through the same canonical report pipeline. |

The graph retains the original future sequencing options: EX-03 through EX-09 and EX-12 can be
sequenced or combined by shared ownership after EX-01 and its post-deletion baseline, subject to the
explicit dependency arrows. EX-02 now has separate implementation authorization; EX-10 retains its
bounded investigation scope. EX-01 authorization alone starts neither. EX-10 does not presume a
defect, and EX-09 does not presume that local image analysis will ship.

## Milestone ledger

The initial planning ledger marked every milestone **planned / not started**. EX-01 alone is now
**implemented, deployed and verified within the recorded bounds as 2.2.0**, including corrected
hosted CI. PR #644 landed the original closeout; the bounded Settings followup below is deployed as
**2.2.1**, with hosted CI and bounded live read-only verification complete. EX-02 is delivered and
locally verified under separate authorization, with closeout merged via PR #649. EX-03 is delivered
as 2.3.0 within the recorded operational limits; its bounded 15-point polish followup is deployed
as 2.3.1, with bounded post-smoke independently verified and closeout merged through PR #656.
For 2.4.0, feedback PR #657, shutdown PR #658 and EX-04 PR #659 are merged after integrated
acceptance. Reservation PR #660 and closeout PR #661 are merged; 2.4.0 is deployed within the
limits below, with read-only postchecks passed. Bounded validation fixes merged through PR #662;
reservation PR #663 merged and 2.4.1 is deployed within the retry limits below. Independent bounded
patch postchecks passed; closeout PR #664 merged, with completion/cleanup in its final comment.
EX-05 and seven feedback fixes are in progress under fresh approval. EX-06 through EX-12 remain not started.

| ID | Status | Planned deliverable | Acceptance boundary |
| --- | --- | --- | --- |
| [EX-01 / #625](https://github.com/mv2sa/terrarium-tracker/issues/625) | Original 2.2.0 closed out; Settings followup delivered and bounded verification complete as 2.2.1 | Integrated deletion, retained archive/raw media/manual care/Data Report, provider-free runtime, and measured pre/post checkpoint delivered. Followup scope/evidence is recorded separately below. | Original 2.2.0 evidence remains below. Settings PR #645 and reservation #646 merged; local full gates, independent reviews, multiarch verification, app-only deployment, core health, fresh V10 audits, hosted CI run 34085220987 and bounded live read-only verification passed. Live authenticated interactions/deletions were not exercised. Later EX milestones remain not started. |
| [EX-02 / #626](https://github.com/mv2sa/terrarium-tracker/issues/626) | Delivered / locally verified; closeout merged PR #649 | Consolidated Node corpus with unchanged coverage contracts, focused commands retained, all visuals blocking, exact-candidate full-gate reuse and bounded diagnostics retention. | PR #648 merged as `fbe0e7f56ec46f309adcd2d919368783b2bf198a`, tree `5455e917c70fd2fb1368b668810eef02a47780f1`. All 39 commands, post-run integrity and receipt publication passed; reuse, identical-tree commit and real hooked push verified; Oracle final APPROVE. User explicitly accepted local evidence for EX-02 given Actions budget. Hosted run confirmed cancelled, not passed. Closeout PR #649 landed at `ef4a3818f79d72f0381d3a163111715b5bb5f20f` after its 39-command gate. No global policy waiver or speedup claim. |
| [EX-03 / #627](https://github.com/mv2sa/terrarium-tracker/issues/627) | 15-point polish deployed as 2.3.1; bounded post-smoke verified, closeout PR #656 merged | Original Overview/Timeline delivery through PRs #650/#651/#652 retained; polish PR #654 and reservation PR #655 merged, published and deployed. | Canonical acceptance remains: arbitrary enclosures, independent freshness/filters, full originals and retained climate/camera paths; coordinate rather than duplicate [#242](https://github.com/mv2sa/terrarium-tracker/issues/242). Exact local gates, all four hosted jobs, both published architectures, worker/HTTP/startup proofs, live health/audit and bounded post-smoke passed. No authenticated live rendering/interactions claimed for that delivery. Original forced-stop evidence remains; new 2.4.0 feedback/shutdown authorization below does not rewrite historical acceptance. |
| [EX-04 / #628](https://github.com/mv2sa/terrarium-tracker/issues/628) | Delivered as 2.4.0; fixes deployed as healthy 2.4.1; closeout PR #664 merged | Bounded per-resident care history/manual weights, with approved per-animal g/oz/lb/kg preference. The new daily-date feedback override below is in progress, not shipped. | Prior exact gates, published-runtime proofs and bounded postchecks remain valid only for their recorded candidates. Reviewed patch retry clean-stopped the old app before CAS; no forced stop or data restore. Manual UI limits remain; broader #597 stays open. |
| [EX-05 / #629](https://github.com/mv2sa/terrarium-tracker/issues/629) | Delivered / PR #666 merged; 2.5.0 reserved | Full setup/Bioactive simplification, coordinated with merged PR #665 feedback and combined release 2.5.0. | Top-level baseline `bioactive` boolean: missing existing/restored means on; genuinely new means false; preserve reattached intent, drafts, inventories and backups. Off exports label retained inventory, not active. Compact setup success retains failures/freshness; Privacy is truthful information. PR #666 merged at `d597b98e`; release 2.5.0 reserved. No EX-06 redesign. |
| [EX-06 / #630](https://github.com/mv2sa/terrarium-tracker/issues/630) | Delivered as 2.6.0; deployed healthy with zero restarts | Expand the Data Report into a selectable evidence download for one enclosure and custom dates of at most one year. | Primary use case is dual diagnostic review by human keepers/veterinarians and external AI/LLMs. Preserves 100% of current telemetry metrics, coverage, and event disclosures without loss of fidelity. Historical telemetry and events query strictly from the local server sensor authority database (`sensor_canonical_events`), eliminating Pi network latency. Initial selection includes all applicable non-AI sections; later selections are remembered per enclosure; every listed section has deterministic inclusion/exclusion behavior; obsolete AI sections are absent; archived AI downloads remain separate; the canonical [#609](https://github.com/mv2sa/terrarium-tracker/issues/609) output is consumed without reimplementation, and EX-12 is coordinated under the same integration owner. |
| [EX-07 / #631](https://github.com/mv2sa/terrarium-tracker/issues/631) | Delivered / verified | Verify and, only if reproduced, correct the owner-reported inability to rename a sensor to a prior name. | Reproduction confirmed prior-name blacklist. Fixed ownership-aware reservation check in renameLogicalSeries, allowing series to revert A -> B -> A while preventing cross-series active and historical collisions. Logical history, calibration, purpose, and (terrarium, label) identity rules preserved. Focused and full candidate gates passed. |
| [EX-08 / #632](https://github.com/mv2sa/terrarium-tracker/issues/632) | Implemented / verified | One Frame Per Day (Daily Best) quality selection, compilation progress bar, blur/dark sensitivity sliders, video gallery & deletion, and FFmpeg list export. | Implemented Approach A daily selection picking the sharpest daytime frame (disqualifying night frames), fallback for dark-only days, adaptive frame duration (0.1–0.5s), compilation progress bar telemetry & DOM, sensitivity sliders, in-app video deletion, and navigation guard. |
| [EX-09 / #633](https://github.com/mv2sa/terrarium-tracker/issues/633) | Delivered and deployed as 2.8.0 | Run a bounded, local-only feasibility investigation for visible plant growth/loss, drying after misting, and image-quality-only daily-best selection. | Feasibility investigation completed (see [EX-09 feasibility record](ecdysis-ex09-feasibility.md)): automated plant growth and drying scores retired due to diurnal AWB/AE shifts, leaf phototropism, and specular reflections (superseded by EX-08 Daily Best timelapses and EX-12 physical sensor telemetry). Media quality cache adopted as an isolated `better-sqlite3` database in writable container scratch, accelerating timelapse compilation with zero touch to `*-observations.jsonl`. Condensation detection (`condensation_pct`) and a 0-100% sensitivity slider added alongside blur and darkness filters. Merged through PR #702; startup-root defect fixed by PR #704; published, app-only deployed, and verified healthy as **2.8.0** at `5d26d348`. |
| [EX-10 / #634](https://github.com/mv2sa/terrarium-tracker/issues/634) | Investigated / resolved | Investigate apparent historical timelapse date cutoff as a diagnostic, raise staging budget to 4 GiB, and add friendly error handling. | Diagnostic refuted code-level date cutoff. Attributed apparent cutoff to June 1, 2026 FTP inception date and 1 GiB staging ceiling on multi-month ranges (~65 days). Raised staging budget default to 4 GiB, added TIMELAPSE_MAX_STAGING_BYTES env override, and user-friendly error/warning copy. Gates EX-08. |
| [EX-11 / #635](https://github.com/mv2sa/terrarium-tracker/issues/635) | Verified / closed 2026-09-21 (EX-11 lanes A+B) | Integrate and verify the accepted disposition of all authorized Ecdysis work at a production-candidate boundary. | [#593](https://github.com/mv2sa/terrarium-tracker/issues/593) completes the retained-UI audit; focused suites, `npm test`, and `npm run ci:all` pass on the integrated candidate; backup/archive/raw-history, privacy, accessibility, arbitrary-terrarium, and rollback evidence pass; tracker/index/evidence are current. Release numbering and deployment remain separately authorized. |
| [EX-12 / #640](https://github.com/mv2sa/terrarium-tracker/issues/640) | Delivered as 2.6.0; deployed healthy with zero restarts | Make environmental-event reports concise, cadence-aware, and internally consistent while preserving complete detailed evidence. | Availability labels agree with displayed evidence; unsupported checkpoints are omitted; partial and confounded events are explicit; event and transition labels are readable; saved targets include value, applicability, and provenance; cross-probe and sampled-camera wording does not overclaim; deterministic public-API report tests preserve arbitrary labels, escaping, schedule/DST, gap, and #609 evidence semantics. |

## EX-03 Overview and Timeline — phases 2/3 integration acceptance

The user authorized the complete prepared EX-03 implementation, reviewed PR/merge, deployment
and tests. The delivered EX-03 choice was named probes, not enclosure averages; the later explicit
2.4.0 named/mean override below supersedes only that selection constraint. The durable API,
snapshot, media-reference and navigation contract is
[Overview and timeline](../features/overview-timeline.md). Real composition is mounted and verified;
the implementation is delivered as 2.3.0 after the recorded gates and bounded deployment procedure.
The phase checkpoints below remain historical evidence; canonical acceptance is unchanged.

Execution starts from EX-02 closeout PR #649, commit `ef4a3818f79d72f0381d3a163111715b5bb5f20f`,
tree `294f3c482072f95dab9a865a22fccd3b89ae3751`. That prior candidate passed all 39 full-gate commands
in **15m16.603s**; its evidence does not cover new EX-03 work. The initial lane checkpoint reported
49 backend and 47 frontend focused tests; the newer independently verified foundation results are
recorded below. None is integrated acceptance. No cold-speed comparison, final EX-03 full gate,
release reservation or deployment is claimed.

Phase 1 binds real/non-reference and trusted demo fleets independently, uses latest Pi readings
and saved targets without history fallback, preserves all valid caretaker revisions, and builds
bounded disposable timeline metadata rather than rewriting JSONL or rescanning archives per page.
Shared camera/upload thumbnails coordinate only the foundation slice of #242. Optional shared
Help integration does not absorb #589 or introduce a tooltip system. Research selected the existing
**Pillow 12.3.0** decoder in a bounded subprocess, not a new sharp dependency. The approved profile
uses 512-pixel thumbnails at JPEG quality 82, maximum 40 million pixels and 12,000-pixel dimensions,
25 MiB upload / 50 MiB camera input bounds, 2 MiB output, CPU soft/hard limits of 6/8 seconds,
10-second wall timeout and 512 MiB address space. One worker and eight queued references bound
decode admission. Cache storage is private temporary storage with no new mount; originals remain
independently accessible. These are bounded architecture constraints, not a sandbox guarantee.
Timeline indexing reuses existing SQLite for disposable metadata; no JSONL rewrite is introduced.

### Foundation and UI checkpoint — not integrated acceptance

The orchestrator independently verified the following lane evidence. Reported 100% coverage is
for the named focused backend/helper scopes, not the entire EX-03 candidate.

| Area | Focused evidence | Review / integration boundary |
| --- | --- | --- |
| Media HTTP and helpers | 127 tests; helpers at 100% | Foundation verified and now mounted through real composition. |
| Media references | 55 tests; 100% | Approved fresh opaque references, nonrenewable 30-minute lease, no identity coalescing; originals remain independent. |
| Disposable timeline index | 64 tests; all four helpers at 100% | P1 revocation ordering fixed: logical cancellation precedes cleanup; Oracle approved. |
| Overview | 68 tests; 100% | DTO corrected to snake-case and nested `terrarium`, with label/`temperature_c`, `checked_at` and `source_time` contract fields. |
| Timeline API | 87 tests; 100% | Focused API contract evidence, not composed runtime proof. |
| Timeline readers | 109 tests; 100% | EOF regressions covered; security review approved. |
| Thumbnail foundation | Initial 79 tests, then 99 tests; 100% | Initial whole-cache-read/storage-accounting findings were corrected; bounded metadata audit and capacity handling approved. |
| Executable source ownership | 8 tests; architecture guard passed | Fixed thumbnail subprocess/script registered; image bytes remain data, not executable source. |
| Composition | 54 tests; 100% | Mounted implementation verified after complete-root, restore-fence and descriptor-safe cleanup corrections; findings 1–3 approved. |
| Shared camera enumerator | Earlier seven suites / 60 tests at 100%; correction verified by nine suites / 109 tests | Both retained regressions corrected: prune unrelated old date branches before counting and apply caller filename/ownership eligibility before stat. Selected overflow remains explicit; originals and previous videos are unchanged. Orchestrator inspected correction tests; no fourth Oracle approval is claimed. |
| Stable timeline identities/order | 132 tests independently verified | Tied ordering uses stable type/source-hash/scope-identity IDs while generation authorization remains fenced. Media issuance keeps fresh nonrenewing 30-minute leases without coalescing. |
| Frontend | 111 suites / 1,482 tests; 94.22% statements, 86.39% branches, 96.66% functions, 97.52% lines | Earlier 47-test/build checkpoint retained as history; current UI re-review approved. |
| Synthetic UI browsers and visuals | 11 mocked-browser tests and three visual comparisons passed | Mocked-response evidence remains distinct from real-API composition. |
| Real-API browser journeys | Two journeys passed in 16 seconds | Named probes/partial states, 57 timeline entries including 55 note revisions, real thumbnails, original SHA integrity, Keeper access and demo reset with `scope: 'demo'` and no real Pi. Helpers-only startup fixture: not full startup/deployment proof. |
| Frontend artifacts | 354,817 JS / 154,490 CSS bytes | Reviewed JS ceiling 390,300 bytes after measurement; no heavy duplicate code. CSS ceiling remains 155,648 bytes. Prior 351,466 JS / 154,038 CSS measurement describes the earlier build only. |
| Private EX-03 toolset | Ready; Node 22.22.1 / CPython 3.14.4 / Pillow 12.3.0 verified; 17 controlled decoder tests passed | Tool readiness is not a final candidate gate or production-image proof. |
| Standard visuals | 13 passed | Test-only fractional-clip stabilization; existing baselines and comparison tolerances unchanged. |
| Retained functional browsers | Owner 7, Arcadia 2, Evergreen 7 passed | Focused browser evidence, not a substitute for all integrated stages. |
| Arcadia Timeline visual baselines | Two intentional new baselines captured and passed before PR #650 merge | Owner-approved prepared-local capture; no general visual-policy waiver or tolerance change. |
| Structural checks | Dead-code findings 0; size, complexity, architecture and observation-write guards passed | Docs-size checkpoint: DESIGN 399/400, backend architecture 372/380, frontend architecture 317/317. Final staged candidate still needs all gates. |
| Standalone Node diagnostic corrections | 127 legacy-fixture tests passed; Arcadia quota case recovered in 12 tests using disk scratch; 69 targeted backend-gap tests passed | Diagnostic failures are not a passed full Node corpus. Python import failures came from a standalone controlled launcher without snapshot binding, not a production behavior change. |

Backend foundations, real composition and the UI are implemented and focused-verified; both retained
camera regressions are corrected. Original composition findings 1–3 remain approved. The
orchestrator removed the impossible post-checkpoint non-file branch from the recursive timelapse
consumer after the test documented that its iterator emits only checkpoints and files; no coverage
ignore or threshold reduction was used. The targeted 69-test run addresses gaps, not the full corpus.
Timings describe named commands/fixtures, not benchmark improvements. The later PR #650 candidate
completed its local full gate and merge, as recorded below; that evidence does not cover subsequent
corrections. No Controller certificate is claimed; the exhausted EX-01 Controller notice does not
authorize retries or waivers.

### PR #650 merge and runtime/CI correction checkpoint

PR #650 merged at `ba0732f00c16586dd7456bdd75c7cbe2d434db14`, tree
`b13f3389ca5dcf0c58de42452705649d24a42fd4`. All 39 local commands passed in **17m20.699s**:
399 Jest suites / 7,746 tests, strict backend 100%, and frontend 1,482 tests. Unchanged-candidate
reuse took **1m08.742s**, actual hooked push **2m17.715s**, and final implementation review approved.
These remain historical evidence for that tree, not acceptance of the runtime correction.

Hosted run **34145831996 failed**, exposing three host-dependent fixtures, thumbnail execution
selecting the wrong Python interpreter, and missing Pillow setup in the visual job. The worker's
restricted child PATH selected system Python rather than the startup-selected setup-python/venv
interpreter. EX-02's bounded local-only acceptance does not excuse these EX-03 failures.

The corrective implementation resolves the trusted startup interpreter to an absolute executable
before replacing the child environment, retaining a venv's lexical executable path rather than
realpathing it to base Python. Child environment restrictions remain. Visual CI adds Python 3.12
and the vision requirements; host-dependent tests are portable without weakening the strict profile.

| Corrective evidence | Outcome | Boundary |
| --- | --- | --- |
| Runtime/CI focused suites | 146 tests independently passed | Correction evidence, not a full corrected candidate gate. |
| Portable fixture suites | 102 tests passed | Host variation fixed in tests; production safety requirements retained. |
| Thumbnail/interpreter target coverage | 114 tests; target libraries at 100% | Security review APPROVE. |
| Local nonpublishing amd64 image `ex03-runtime-proof:local` | Python 3.11.2 / Pillow 12.3.0, UID 10001; actual Node worker and HTTP success | Oriented 341×512 output, metadata stripped, original hash unchanged, wrong scope denied and cache reuse verified. Not a final release image or full-startup proof. |
| Spacing precision regression | Seven tests passed | Handles the 43.999969 fractional-layout artifact while retaining the 44px requirement. |

The earlier draft **2.3.0 reservation against the pre-correction payload was removed** and preserved
as an external local patch, not committed to the ledger. It did not reserve the old `ba0732f` payload.

### Corrective merge and final reservation checkpoint

PR #651 merged at `a69d4906376f2bfef007764a68418cfada17b346`, exact tree
`e9a9cb9a01869895d3c753708305a0c5f96427f1`. All **39 local gate commands** passed in
**17m37.647s**, with **400 Jest suites / 7,762 tests** and both unchanged coverage contracts passing
(strict backend 100% plus expanded aggregate). Receipt
`32452308-a791-4880-95e8-e348bdacddf8` records that candidate; reviewer and security review returned
APPROVE. These results do not automatically certify later reservation/documentation edits.

Nonpublishing amd64 **and arm64** runtime proofs passed actual Node-worker and HTTP checks using
Python **3.11.2** / Pillow **12.3.0**. These are decoder/runtime proofs, not final published release
images or complete application-startup verification. Hosted run **34150878534 passed** all four
jobs on the exact corrected merge; the earlier failed run remains recorded above.

The **2.3.0 reservation** for corrected revision `a69d4906376f2bfef007764a68418cfada17b346`
landed through PR #652 at `70d01ea105da5e1a154ce949ee82bb1140044f0c`. Its exact tree
`f4e2ade60088156f36054352dacfcd78e16f6bf3` passed all 39 local gate commands in **17m37.170s**
(receipt ID prefix `0960ebbb`). Reservation alone was not release acceptance; subsequent publication
and deployment evidence follows. These timings are candidate-specific, not controlled benchmarks.

### Published 2.3.0 and bounded deployment completion

Implementation PR #650, corrective PR #651 and reservation PR #652 are merged. The immutable
2.3.0 payload is `a69d4906376f2bfef007764a68418cfada17b346`, not the earlier `ba0732f` payload.
Both image namespaces were independently verified against these published digests:

| Artifact | SHA256 digest |
| --- | --- |
| Multi-architecture index / live target | `c2367354547ec758a64338030813db8053619875f0dbf36ae86c7a55bf885069` |
| amd64 manifest | `23b564eea384e069f413ee24c7bf8b2468f84ae283cb98fb0aa66ca9d6a34185` |
| arm64 manifest | `c8b755c43747e2fbc44cd85a548e31238547bb345527149306368eb9f30e9019` |

Both published architectures passed actual Node-thumbnail-worker/HTTP checks and normal-CMD
startup proofs. The arm64 check used QEMU; it is compatibility evidence, not native performance
measurement. Corrected hosted run **34150878534 succeeded in all four jobs**; the earlier hosted
failure remains preserved above. No EX-02 local-only waiver was extended to EX-03.

The initial normal cutover stopped old 2.2.1 with a 60-second timeout and exit **137**. The normal
procedure refused **before changing the environment**. The user authorized restarting the old
application, which restored health and passed integrity checks. Disposable old/new default-PID1
tests both exited **137** after a 10-second stop; `--init` exited **143**, which is not proof that
application work drained. Neither 2.2.1 nor 2.3.0 has a proven graceful whole-application shutdown.

After disclosure of that risk, the user explicitly authorized **one forced stop for this exact
target**. A separate private, exact-target, single-use procedure was security-reviewed; the normal
`FORCED_OR_UNCERTAIN_STOP` refusal remained unchanged. Before environment compare-and-swap,
the procedure obtained fresh SQLite online backups/audit and used a stopped sidecar with **nine
read-only mounts** for integrity, foreign-key and control comparisons, with **zero pending markers**.
It executed only the authorized target tuple. There was no automatic data restore or sensor/Pi
modification. Exit 137 is recorded as **explicitly forced**, never graceful.

| Deployment evidence | Recorded result |
| --- | --- |
| Single-use completion record | `c287bcc80fa14af7f3d4b95ddfc4c3b77d61a8d4a89403bd385b71038eea810d` |
| Postcheck record | `cf34818b2d8c621e0f50258d37878ec7ede74c30a5b7290f98a768181dabb8ea` |
| Procedure status | Passed, with forced exit 137 explicitly retained |
| Orchestrator live checks | 2.3.0 / payload a69d490, exact target digest, running and healthy, zero restarts, UID 10001, app-data format 2 |
| Additional read-only post-smoke | Completed and independently verified within the unauthenticated/read-only boundary below; no authenticated live interaction or care mutation is claimed |

The completed bounded post-smoke receipt is
`1482b03dfcce04b30f7f809dbb11ec710e53790182d439a79871592d568116bc`.
Live checks confirmed **2.3.0 / a69d490**, the exact `c2367354…` index digest recorded above,
healthy status, zero restarts, UID 10001, nine mounts, network MTU **1280**, and app-data format 2.
`/api/version` returned **200**; auth status was enabled/configured with no authenticated session.
Overview, Timeline, original and thumbnail requests without authorization returned **401** with
error-only responses. Six packaged assets matched the expected revision byte-for-byte; five
JavaScript syntax checks passed. No auth session was created and no live care data was written.
Authenticated rendering and post-authentication scope behavior remain manual checks, not executed
post-smoke evidence.

EX-03 is delivered with these limits. **Durable followup:** implement and verify graceful
whole-application shutdown in a separate immutable release; do not generalize this one-time
forced-stop authorization or treat `--init` as a drain guarantee. Retain the prior 2.2.1 rollback
image and private backup/comparison records; any restore requires its own decision.

### Manual followup and closeout boundary

These are instructions for later checks, not claims that they have run:

1. Read Overview for every configured enclosure: verify named probes and independent sensor,
   target and camera states. Confirm source timestamps are distinguished from check times and
   filesystem modification is not labeled capture time.
2. Open an explicitly scoped Timeline, change date/source filters independently, and page through
   results. Open an original through its separate action; thumbnail failure must not hide it or
   automatically download a full-resolution fallback.
3. In **Demo Mode only**, upload a synthetic image and save a synthetic caretaker note. Confirm
   independent filters, earlier-note revision labels and reset/generation fencing. Do not create
   or modify live care records merely to demonstrate these flows.

Bounded post-smoke is complete; the orchestrator owns exact closeout-documentation validation,
final review/PR merge and cleanup. Record
the documentation candidate's gate/PR evidence outside this file as needed to avoid recursively
changing its tested tree; prior receipts do not certify these new edits. Ecdysis remains active,
not complete. EX-04 through EX-12 remain not started and require separate user authorization.

### Bounded EX-03 user-review polish — deployed as 2.3.1; bounded post-smoke verified

After deployed **2.3.0 / a69d490**, the user requested 15 bounded UI refinements:
failure-only retry; graph loading spinner; actual timestamps; toggle behavior; image activation;
no extra CTA; metadata cleanup; status-block cleanup; no Pause control; automatic refresh after
note save; checklist settlement; removal of the Overview Settings link; setup validation matching
Sensors styling; Settings first-card default; and preserved explicit deep links. This is a scope
summary, not a replacement for the canonical feature contracts or authority to broaden them.
All 15 requested points are fulfilled by the reviewed, merged source-only polish; backend
production behavior is unchanged, with six new HTTP regressions retaining the investigation evidence.

| Independently verified followup evidence | Result / remaining boundary |
| --- | --- |
| Frontend Vitest | 113 suites / 1,500 tests passed; statements/branches/functions/lines **94.2% / 86.1% / 96.71% / 97.53%**. |
| Browser journeys | 19 passed, including real-API note save, a five-poll slow build, and deadline/retry-focus behavior. These are test-environment journeys, not live care mutations. |
| Backend regression scope | 143 tests passed, including six new HTTP regressions. No production race reproduced; no backend production changes. |
| Standard visuals | 13 passed. |
| EX-03 component visuals | Three baselines intentionally updated. |
| Arcadia observation visuals | Two intentional polish baselines refreshed under fresh owner-approved prepared-local capture; visual review and repeated comparisons passed. Other Arcadia baselines and tolerances are unchanged. |
| UI review | Earlier ora2 approval was contingent on the exact-candidate gate; that condition and final review APPROVE are now recorded in the merge checkpoint below. |
| Prepared toolset | New default-private toolset ready and independently verified. Disk-backed `TMPDIR` was used only during provisioning through the exported seam; normal capture is unchanged. No quota increase or bypass. |

The **39-file polish PR #654** received final review **APPROVE** and merged as
`c4e0a7f20bb4b635a4fb7ad070f781859f91c967`, exact tree
`8795dfef6a4d48d3f4e43bb7e91789aeedc1727b`. Its **39-command local full gate** passed in
**18m05.501s**, receipt `51c2fbab-9a34-47f4-82be-60e990584326`: **401 suites / 7,768 tests**,
strict backend coverage at **100%**, 1,500 frontend tests and all browser/visual stages passed.
The 19 focused journeys remain supporting evidence, not a substitute for that exact-tree gate.
The two Arcadia observation baseline captures had explicit user approval, visual review and
repeat-pass evidence; comparison tolerances are unchanged. No backend production race was reproduced.

At the earlier reservation checkpoint hosted run **34170872810 was running**, not passed; its
final result is now **SUCCESS in all four jobs**. Reservation **PR #655 merged**, binding the
2.3.1 payload `c4e0a7f20bb4b635a4fb7ad070f781859f91c967`; its own exact local 39-command gate
passed in **18m03.161s**, distinct from polish PR #654's **18m05.501s**. Neither receipt certifies
these later closeout-documentation edits. Reservation alone was not publication or deployment;
the subsequent verification and deployment evidence follows.

Both published image namespaces were verified against the exact 2.3.1 artifacts:

| Artifact | SHA256 digest |
| --- | --- |
| Multi-architecture index / live target | `562ae8896e5773b753907c8dd59a3b130b3563b46df29cf1cd16fb3da5d957d0` |
| amd64 manifest | `33c34156eb6507f42fb25645cef6feb9e252aae6a4ca0ae68e63d797f2a025b2` |
| arm64 manifest | `a04e3d826800c64904701bc3412cd20a35d10d43d8a1374d3252f9454f5a066d` |

Both architectures passed real thumbnail-worker/HTTP, normal-CMD startup and packaged-polish
proofs. The arm64 proof used QEMU: compatibility evidence, not native performance measurement.

After disclosure of the **current 2.3.0 → 2.3.1 forced-stop risk and maintenance-window question**,
the user's new external response was: **“It is authorized anytime for this session”.** This was
new consent for the current transition, not reuse of the consumed 2.3.0 claim. A new private,
exact-tuple, single-use procedure retained the normal forced-stop refusal. Security review approved
the bounded historical-Compose correction: the exact previously saved generated source was verified
through its immutable completion/postcheck/preflight hash chain, not trusted from a live label or
fresh hash alone. Current canonical Compose sources and runtime/config equality remained bound.

Fresh online SQLite backup/audit, preflight and running-source read-only sidecar rehearsal preceded
execution. A **new single-use claim** fenced this transition. After the forced stop, stopped SQLite
integrity, foreign-key/control comparisons and zero pending markers passed through nine read-only
sidecar mounts **before environment compare-and-swap**. Exit **137 was forced, not graceful**;
there was no automatic data restore or sensor/Pi change.

| 2.3.1 deployment evidence | Recorded result |
| --- | --- |
| Single-use completion record | `13ccb18438b39f444c72df5449d841235dd4252ba07697ca5da5bb37cfb52d1c` |
| Postcheck record | `55663b9007bcd14f8b3d4e34655f1401b60ed24d463038343f952a41568e15c3` |
| Canonical audit | OK |
| Orchestrator live checks | 2.3.1 / c4e0a7f, exact target digest, healthy, zero restarts, UID 10001, app-data format 2 |
| Bounded post-smoke | Completed and independently verified; receipt `ccf8859d2e79142566be191fc9d29f8f41c6b7c539cb9778bb8aa757850ff058`; unauthenticated/read-only limits below |

Bounded post-smoke independently confirmed **2.3.1 / c4e0a7f20bb4b635a4fb7ad070f781859f91c967**
at the exact `562ae889…` index digest recorded above: healthy, zero restarts, UID 10001, **nine
mounts**, network MTU **1280** and app-data format **2**. Version returned **200**; auth was
enabled/configured with no authenticated session, and login returned **200**. Protected Overview,
Timeline and media requests returned **401**, with error-only responses.

Ten packaged assets were byte-identical to expected Git content; eight JavaScript syntax checks
passed. Actual module-function checks covered toggles, image activation, hidden Retry, no Pause
and captions; Settings first-card source was present. These are packaged-code/function checks,
**not authenticated live UI rendering or interaction evidence**. No live care writes or session
creation occurred. The normal forced-stop guard and recorded consent/risk limits remain unchanged.

At this historical checkpoint, the exact closeout-documentation gate, PR review/merge and cleanup
were pending, with evidence to be recorded externally to avoid recursively editing the tested tree.
Closeout subsequently merged through **PR #656 / baa5c79**; no additional gate or cleanup receipt
is invented here. Original delivery evidence and operational limits remain intact.

**Manual review, not executed evidence:** check failure-only Retry and focus/deadline behavior,
graph spinner and actual timestamps, toggles, image-click activation with independent originals,
and absence of extra CTA/Pause or redundant metadata/status blocks. Confirm automatic note display
after save, checklist settlement, no Overview Settings link, Sensors-style setup validation,
Settings first-card default and explicit deep links. Any synthetic note/upload or other write for
these checks must be **Demo Mode only**; do not mutate live care data to demonstrate the UI.

Arbitrary-enclosure isolation, append-only care evidence, original-image access, animal-welfare
and data-integrity constraints remain fixed. Prior one-time forced-stop consent is **single-use,
consumed and not reusable**; this deployment used new consent and its own claim, not a global waiver.
This polish followup did not activate graceful shutdown or EX-04 through EX-12. The subsequent
2.4.0 authorization below starts only its specified shutdown/feedback/EX-04 scope; original delivery
history and operational limits above remain intact.

## Release 2.4.0 — deployed within recorded limits; bounded followup candidate

The approved plan combines nine feedback items, whole-process shutdown and bounded EX-04 in
**at least three implementation PRs** (feedback, shutdown, EX-04), followed by **one reservation**
for one integrated version candidate/deployment. All three implementation PRs #657/#658/#659 are
merged. EX-04 integrates the shared clock and shutdown route ownership with accepted final source
gates. Reservation PR #660 merged after its own full gate. The single 2.4.0 payload is published
and deployed within the limits below; no intermediate release occurred. Closeout PR #661 is merged;
the later user-validation fixes and reservation merged through PRs #662/#663 and are deployed as
2.4.1 within the separate retry limits below. Independent bounded patch postchecks passed; the
closeout subsequently merged through PR #664, with completion/cleanup in its final comment.
The orchestrator owns independent validation and integration; proceed autonomously through the
authorized sequence while unblocked rather than introducing discretionary pauses.

### Nine feedback items and approved decisions

| Item | Approved bounded outcome / acceptance still required |
| --- | --- |
| 1. Metadata clutter | Concise metadata with accessible details; preserve real stale/error evidence and never invent capture time or an offset. |
| 2. Notes filter/editor flash | Toggling Notes must not spuriously load/show the editor; preserve drafts and generation fencing. |
| 3. Clock presentation | Browser-local clock, 12-hour default with a 24-hour option; stored/backend timestamps, native inputs, timezone semantics and exports unchanged. |
| 4. Long-idle return | Actual reload on return after more than four hours of interaction idle; background polling does not reset it. Remove only the date selection; protect drafts, dialogs, writes and historical editing before reloading. |
| 5. Selected shell/header theme | Retain the selected enclosure's shell/header theme. |
| 6. Overview card themes | Each card retains its own enclosure theme rather than inheriting another enclosure's identity. |
| 7. Gradient text | Exclude emoji from gradient text; retain theme contrast, forced-colors and accessibility behavior. |
| 8. Shared Overview highlight | Explicit shared per-enclosure named-probe or mean setting, overriding delivered EX-03's no-mean choice. Mean exposes range, count, partialness and individual named readings; exclude reference, faulty, stale or incompatible data. No missing-probe fallback or welfare verdict. |
| 9. Checklist settlement/scope | Investigate the 1200ms checklist versus 4000ms Overview timeout hypothesis with controlled reproduction and distinct errors; it is not a confirmed live cause. Correct fleet-scope wording without hiding failures. |

These decisions are execution scope, not claims of shipped behavior. The
[decision-ledger override](ecdysis-decisions.md#approved-240-execution-overrides) records the explicit
mean-reading and unit-selection changes without erasing the original choices.

### Feedback candidate checkpoint — historical focused evidence

The feedback candidate has independently passed 253 backend tests, 1,526 frontend tests and
21 browser journeys, including five authenticated composed-service cases. The final cross-form
draft correction subsequently passed its 25 focused tests; the integrated gate must cover it too.
Backend review approved the timestamp, ambiguity and configuration-error corrections. Final
frontend re-review approved the state and draft corrections. Thirteen standard visual comparisons pass after reviewing
three intentional EX-03 Photo details baselines and preserving chart baselines through measured
subpixel-origin stabilization; comparison tolerances are unchanged. Measured artifacts before the
last draft-only correction were 372,975 JS bytes and 156,358 CSS bytes. The CSS ceiling is 172,032
bytes, providing approximately 10% headroom for the reviewed controls; JS remains below 390,300.
Mean membership is explicitly keeper-selected; new probes are never silently added. This is
candidate evidence, not a full-gate receipt, merged PR or deployment. Live remains 2.3.1.

### Feedback merge and phase 2 shutdown candidate checkpoint — historical, 2026-09-08

Feedback **PR #657 merged as `96b10f6b9ca6dbffc6dbeb618d64fcaca8bae4e9`**, preserving exact
tree `5cdf0046405f79f1a499a9ef5f13860a9e0fb26f`. Full-gate receipt
`dc6d81ba-72d8-4ecd-ad52-7dbd3b1ebe13` records **39 passing commands**, including all three
blocking visuals. The integration owner independently verified authentic receipt reuse and fresh
outgoing-context checks. This does not claim the original push executed its hook. These results
supersede the focused-only feedback checkpoint above; they do not certify shutdown or EX-04.
The live application remains **2.3.1**, and 2.4.0 remains unreserved.

The shutdown candidate reached local checkpoint `8e6e5eee` after Oracle approval and correction of
all six review findings, including explicit production dependency injection. No governance changes
or gate weakening were included. Integration of feedback merge `96b10f6b` is in progress. The
subsequent Pi timeout lifecycle correction passed **118 focused tests** but still awaits review;
the earlier approval does not cover that new delta. The durable behavior contract is
[runtime shutdown](../features/runtime-shutdown.md).

The prior full Node run covered **412 suites / 8,000 tests** and reported **12 old-fixture failures**.
Those fixture corrections passed **105 focused tests**. Two invariant backend branches were
eliminated and tested without coverage ignores. This is not a claim that the complete current
corpus or integrated full gate is green; both require fresh validation of the final candidate.

Local **amd64** proof image `5420d8e`, built from tree `e4df7490`, independently passed five
bounded cases: idle, care, deferred export, paused Python child, and failure. Only idle used the
normal image CMD; the other four used a preload with modified CMD. This proves neither active
FFmpeg shutdown nor arm64 behavior nor the final combined image. Those limits remain attached to
the evidence rather than being promoted to complete production shutdown acceptance.

At that checkpoint, the next steps were review and the exact integrated full gate for **PR2
(shutdown)**, then integration of **PR3 (EX-04)** with shutdown runtime registration and feedback
clock/preferences. EX-04 backend
and UI candidates are ready with their reviews valid, but are not delivered and their integrated
test gates remain pending. After the implementation merges and final combined proof, make
**one 2.4.0 reservation and deployment**; do not publish an intermediate version.

### Shutdown merge and EX-04 integrated candidate checkpoint — historical, 2026-09-08

Shutdown **PR #658 merged as `208aee33520a4c15479d3976040489f790916041`**, with exact tree
`6fa4d95955ec4979da7efc8e76519b7f9a44102a`. Reviewed source passed receipt
`3956a1de-9f57-46c5-9727-0a3c53d8c2f1`: **39 commands**, **415 Node suites / 8,149 tests**,
and **100% strict backend coverage**, including all blocking visual commands. The integration owner
independently verified receipt reuse and normal hooked commit/push. This follows feedback PR #657,
merge `96b10f6b9ca6dbffc6dbeb618d64fcaca8bae4e9`, exact tree
`5cdf0046405f79f1a499a9ef5f13860a9e0fb26f`, and its 39-command receipt recorded above.
The older five-case amd64 image proof remains bounded to its earlier tree and modified-CMD cases;
neither merge establishes final combined-image, active-FFmpeg or arm64 shutdown proof.

The EX-04 candidate now integrates feedback's shared **12/24-hour display clock** and shutdown
route ownership. Parent integration of PR #658 is in progress with conflicts resolved; final
integrated review and full gate are pending, and **PR3 does not yet exist**. The durable contracts
are [resident weights API/storage](../features/resident-weights.md) and
[resident weights UI](../features/resident-weights-ui.md). Candidate evidence covers:

- Immutable entered **g/oz/lb/kg value/unit pairs** and exact canonical grams, a shared per-resident
  unit preference, archived-resident occupancy checks, append-only corrections and exact retry
  idempotency. Existing records are not rewritten when the preference changes.
- Backup care preimage compare-and-swap tokens, fatal UTF-8 decoding and strict identifier types;
  stale authority is not accepted from a cache. Appends are bounded at **45 MiB**, reads at
  **50 MiB**, with a bounded TTL/hash cache that rechecks current authority.
- UI privacy redaction on **403/reset**, graph and table derived from the same effective-record
  page with explicit partial-history disclosure, and the shared display-clock preference without
  changing persisted timestamps, timezone semantics or source values.

Independent checks passed **155 earlier backend tests** and **172 integrated runtime/backup
tests**. The full frontend run passed **120 files / 1,561 tests**, and **nine API-backed browser
journeys** passed before the latest backend integration; those results do not certify that later
delta. The prior EX-04 Node corpus exposed rename-inventory and wiring-coverage gaps; corrections
passed **107 focused tests**. No fresh complete integrated Node corpus or full-gate success is
claimed at this checkpoint.

The **50,000-record** scale harness measured **36.61s / 13.34s** whole-harness runs, not a production
latency SLA. Approximately **535 MiB** memory includes fixture construction. Exact old-**2.3.1**
synthetic compatibility receipt `run-99a2371ced8c` passed care-byte preservation through startup,
save, export and reread. The old process stopped with **137**, not proven graceful drain; this is
compatibility evidence, not final shutdown or live-care evidence.

At that checkpoint, the next steps were final candidate review and the exact full gate, then
**PR3 (EX-04)**. Follow
with the single **2.4.0 reservation**, publication, final artifact/proof verification and deployment
in the required release sequence. Live remains **2.3.1**; no reservation, publication, deployment or
intermediate release has occurred. Existing compatibility, rollback, review and operational
boundaries remain unchanged.

### EX-04 merge and pending 2.4.0 reservation checkpoint — historical, 2026-09-08

All three implementation PRs are merged: feedback **#657 / `96b10f6b`**, shutdown
**#658 / `208aee33`**, and EX-04 **#659 / `c0e8d3e8119e494da99806414b44feecedb8c48a`**.
The final implementation tree is **`19c88e6eb2628723c51f6917d80f9e4ca0e8e9f2`**. EX-04 source
is merged, not production-delivered; prior candidate-only checkpoints remain historical evidence.

Final EX-04 full-gate receipt **`d7a91295-134d-43dd-adeb-4fd62bf24d52`** passed all **39 commands**
in **20m 27.185s**. Node passed **421 suites / 8,314 tests**, with **100% strict backend coverage**.
Frontend passed **122 files / 1,577 tests**, with **94.46% statement coverage** and all required
thresholds met. All **103 browser tests** and **28 visual tests** passed, including every blocking
visual command. The integration owner independently verified authentic receipt reuse and the
normal hooked push; no partial-run or borrowed-dependency evidence substitutes for this receipt.

The single **2.4.0 reservation entry** was appended with payload revision
**`c0e8d3e8119e494da99806414b44feecedb8c48a`** and
`reserved_at: 2026-09-08T09:38:34.124Z`, after collision checks in both namespaces returned not found.
This is the implementation merge payload, **not** prior head `c5695aba` and **not** a future
reservation commit. The reservation still needs its own review, exact full gate, PR and merge;
implementation acceptance does not certify subsequent ledger/documentation edits.

Final combined runtime proof is active in a separate private lane, with **no result yet**. Earlier
image-proof limits remain unchanged and cannot establish that final proof. After the reservation
and required proofs/gates, publish and verify the final images, then perform the authorized app-only
deployment and postchecks. **Live remains 2.3.1; 2.4.0 is neither published nor deployed.** There is
no intermediate publication or additional reservation. Historical Controller status remains
**failed/exhausted 2/2**, not renewed or certified; EX-05 through EX-12 remain not started.

### Published 2.4.0 runtime and deployment checkpoint — 2026-09-08

Implementation PRs **#657 / `96b10f6b`**, **#658 / `208aee33`**, **#659 / `c0e8d3e`** and
reservation **PR #660 / `0746fc5f80f56e73dd75236956578ffd06fd2365`** are merged. The immutable
payload remains **`c0e8d3e8119e494da99806414b44feecedb8c48a`**, tree
`19c88e6eb2628723c51f6917d80f9e4ca0e8e9f2`, not the reservation commit. Reservation receipt
`c9ec99cc-d4f0-4da3-b34b-109453fd31f4` passed all **39 commands**; exact-payload hosted CI
**34210925081 succeeded**. The earlier implementation receipt and test counts remain above.

Both GHCR namespaces published **2.4.0**, app-data format **2**, with SBOM/provenance and
independently verified dual-image/runtime metadata:

| Identity | Digest |
| --- | --- |
| Shared index | `sha256:114ec1d5eeb1a57cf939cfcdedeaac6921f2349b0156af78e0500c2e8aeb0900` |
| linux/amd64 child | `sha256:d92e17887a5c97b7af1e5264e3c597b7b49d30515c7bf8078a3c1284dcf4b26c` |
| linux/arm64 child | `sha256:b5df5e496062b924b65558dfffc2fef79bc27f13d43842535cb3cb1f63d90997` |

The integration owner independently reran all **ten published-image runtime cases per platform**:
idle, weight write, weight correction, deferred export, thumbnail success/cancellation, active
FFmpeg success/cancellation, explicit failure and deadline timeout. All **20 passed** with actual
architecture and UID checks, matched runtime bytes, captured known PID/start-time identities gone
and stopped namespaces. Production **25s deadline / 35s grace** and failure classifications were
unchanged. **arm64 was emulated**, not a native performance measurement. Only idle used normal
CMD; the other nine cases used deterministic private preload barriers. Known-PID absence is not a
universal orphan-process guarantee; the older local-image proofs retain their own narrower scope.

Security-reviewed private preflight receipt prefix **`555ac3`** preceded the transition. Fresh
protected backup evidence covered **5,729 files / 8,834,068,480 bytes**, including a protected
read-only SQLite online backup. No raw care data, credentials or private host paths are reproduced
here. The parent executed the transition once: the old **2.3.1** process required the authorized
forced stop and exited **137**, which is not graceful drain. Stopped-state read-only integrity
checks passed **before** the environment compare-and-swap. No migration, format change, Pi/hardware,
root change or automatic data restore was performed.

Parent-verified private execution completion
**`afe1cdbb8a05251109e9239f4f47140d123379a04b29e0abda576731f76ce69a`** records `status: passed`,
`forced_old_exit: true` and `automatic_data_restore: false`. The new **2.4.0** app is healthy with
**zero restarts**, **UID 10001**, **format 2**, **MTU 1280** and the verified **nine mounts**.
Jellyfin's media overlap was handled under separate explicit approval: it stopped cleanly with
exit **0**, then the **same container** restarted healthy with zero restarts and unchanged
configuration. This does not authorize future unrelated service interruption.

The parent's latest live `/api/version` postcheck matches the exact payload. Independent read-only
followup passed and was rerun by the integration owner: receipt
`f76fd3754e55acbaf407b18e2d7c5b7b83fdcee7e30d6fcf6f9fc0d6462cd8d1` confirms both services
healthy with zero restarts, exact runtime identity, 212 packaged public files matching the payload,
and 401 error-only responses from protected Overview, Timeline and weight endpoints. Verification
of 742 transition artifact hashes confirms stopped integrity preceded environment CAS. Sensor
continuity is supported by transition evidence, not a fresh live sensor-value audit. OpenChamber browser access was
unavailable because no desktop client was connected: **authenticated live UI was not exercised**.
No account creation, credential extraction or live care writes were used for evidence. The
predeployment synthetic browser journeys passed; they are not authenticated live-UI verification.

EX-04 is **delivered as 2.4.0 within these limits**. This closeout's own full gate, PR/merge and
cleanup remain pending; final external evidence will be reconciled after merge rather than
recursively claiming acceptance for unvalidated documentation edits. Historical Controller status
remains **failed/exhausted 2/2**, not renewed or certified. EX-05 through EX-12 remain not started;
no further milestone is authorized without owner direction.

### Manual UI followup — historical delivery instructions, not executed by agents

Use an existing authorized browser session. Perform weight writes, corrections and test exports
**only in Demo with synthetic data**, never create real care records for testing. Settings changes
below are optional keeper actions, not agent-executed validation; record and restore prior choices.

1. Check browser-local dates/times in 12-hour and 24-hour display modes, including Demo weight
   history. Confirm the same preference is used across displayed times; native inputs and exported
   timestamps retain their documented semantics.
2. In Settings, explicitly discover probes and select a named Overview reading or a keeper-selected
   mean. Check the named members, range/count/partialness and unavailable-state wording; do not
   change real hardware or infer animal health from the display.
3. Toggle Notes without opening or flashing its editor; preserve an existing draft. After more than
   four hours of actual interaction idle, check return/reload behavior and draft/dialog/write
   protection. Background polling must not count as interaction; do not force reload to erase work.
4. Switch enclosures and inspect the selected shell/header theme, each Overview card's own theme,
   and emoji legibility outside gradient text.
5. In Demo only, enter a synthetic weight, switch g/oz/lb/kg display preference, append a correction
   and export it. Check the immutable entered pair, shared unit/clock display, and matching effective
   graph/table page with explicit partial-history disclosure. Do not amend real care data to test.

### Post-2.4.0 user-validation fixes — historical candidate checkpoint, 2026-09-08

The 2.4.0 closeout **PR #661 merged as `221ad8f5e6f916faecad2ce14af1d8865804ed87`**. Subsequent
user validation reported cramped spacing between temperature Save and Overview settings, the
extra Load probe choices action, a manual setup OK result lost on refresh, and silent weight Save
with confusing CTAs/footer. The bounded followup addresses those reports without starting a new
EX milestone. **Live remains 2.4.0**, with no care-data modifications for testing and no patch
reservation or release yet. **2.4.1 is a recommended patch label only**, not a reserved version.

The updated feature contracts remain authoritative: [retained frontend](../features/retained-frontend.md),
[Overview/Timeline](../features/overview-timeline.md), [resident weights API](../features/resident-weights.md)
and [resident weights UI](../features/resident-weights-ui.md). Candidate corrections and evidence:

- On insecure LAN HTTP, `crypto.randomUUID` can be unavailable. Its use outside the save error
  handler reproduces the reported silent weight-save symptom; the original live origin was not captured. The candidate reuses the secure
  `getRandomValues` fallback and exposes failures visibly rather than abandoning the action.
  A real nonsecure HTTP browser case on `gaia-insecure.test`, **without API mocks**, observed two
  POST **201** responses, exact decimal-string preservation and form clearing. The parent
  independently passed all **13 weight browser cases**, including this boundary.
- Probe choices load automatically when their Settings section is visible; no Load CTA remains.
  Available choices do not redefine the saved mean: the keeper-selected cohort is retained and
  newly discovered options remain unchecked. Temperature/Overview spacing and the weight footer
  follow the updated UI contract. Routine actions are Refresh and Close, with contextual Cancel
  during correction rather than a routine New measurement action.
- Successful weight save refreshes history automatically through the saved record even beyond
  the first **100** records. A completed save followed by history-refresh failure is distinguished
  from a failed write; retry/error messaging must not imply the saved record disappeared.
- Manual setup Retest now uses the **same latest-reading freshness projection as GET**, not
  scan-only success. The parent independently passed **120 backend tests**, and Oracle approved
  the backend correction. A bounded live read-only diagnostic observed **two enclosures / seven
  fresh probes** at that check; this does **not** establish the cause of an earlier warning or
  prove that all historical warnings were false or fixed.

The parent passed the full frontend corpus: **122 files / 1,583 tests**. Two inherited cross-node
test failures also reproduced on unchanged base `221ad8f5`; their fixtures now await observable
async completion rather than fixed timer turns. Source-clearance, unresolved-operation and
destination-conflict safeguards remain asserted. The parent also passed **31 related browser
cases**, the **13 API-backed weight cases**, and **16 standard visual tests** on synthetic/prepared
inputs. These overlapping focused counts are not added together as a unique-test total.

Backend and integration reviews approved the candidate before the final test-only insecure-HTTP
additions. Final review reconciliation and the **exact-candidate full gate remain pending**;
neither focused checks nor prepared tools constitute full-gate acceptance. Continue the standing
autonomous release objective for this bounded fix after those gates, including the normal
reservation, publication, artifact verification and deployment safeguards. This checkpoint creates
no new authorization, version reservation, deployment claim or live authenticated-UI proof.
EX-05 through EX-12 remain not started.

### Validation-fix merge and pending 2.4.1 reservation — historical, 2026-09-08

Validation-fix **PR #662 merged as `877976302758cef14e6b8a9157d756cf57eec057`**, preserving exact
tree **`e7af43c41a66629c461b4a4dd3ec18b50af2ed9f`** from reviewed head `209b1ace`. Normal hooks
ran, and the integration owner independently verified authentic reuse of full-gate receipt
**`25c73f7c-0a51-4c31-9b34-37ddbfebda9b`**. All **39 commands** passed: **422 Node suites /
8,345 tests**, **122 frontend files / 1,583 tests**, **108 browser tests** and **31 visual tests**.
Strict backend coverage was **100%** and frontend statement coverage **94.46%**; no threshold,
baseline or fingerprint exclusion was weakened.

An initial all-command pass correctly failed final integrity because Python bytecode caches
changed the prepared toolchain. The diagnostic localized **27 `.pyc` files / 766,730 bytes**,
validated their code against current source, and confirmed stable subsequent captures. Historical
per-file hashes were unavailable; the earlier run was not promoted to acceptance. A fresh complete
gate with unchanged source and all cache files still fingerprinted produced the accepted receipt.

The merged fixes cover real insecure-HTTP weight save, automatic visible probe choices with an
unchanged keeper-selected mean cohort, spacing and contextual CTAs, saved-record history refresh,
and manual setup Retest using the same latest-reading freshness projection as GET. The real-origin
synthetic save evidence remains above. The historical sensor-warning cause is still **unproven**;
fresh probes in a later bounded diagnostic do not establish that every warning was false.

After collision checks in both namespaces returned not found, the parent reserved **2.4.1** via
the existing CLI with revision **`877976302758cef14e6b8a9157d756cf57eec057`**,
`reserved_at: 2026-09-08T22:11:36.887Z`, and `reserved_by: Marcos Santanna`. This identifies the
implementation merge payload, not a future reservation commit. The reservation entry still needs
**review, its exact full gate, PR and merge before publication**. No new receipt is manufactured
for these ledger/documentation changes.

**Live remains 2.4.0; 2.4.1 is neither published nor deployed.** Publication, immutable artifact
verification and a fresh clean-stop transition must follow the applicable release safeguards.
The consumed 2.4.0 forced-stop authorization is not reusable for this transition; failure to prove
the new transition safe remains a blocker, not permission to force it. No care-data modification,
automatic restore, new milestone or broader operational authorization is implied.

### Published 2.4.1 and clean-stop deployment retry — 2026-09-08

Implementation **PR #662 / `877976302758cef14e6b8a9157d756cf57eec057`** and reservation
**PR #663 / `64e6dc596a82ef4cdda1e512d93326c0c12baf93`** are merged. Payload tree remains
**`e7af43c41a66629c461b4a4dd3ec18b50af2ed9f`**. Exact-payload hosted CI **34284555288 passed**.
Implementation receipt `25c73f7c-0a51-4c31-9b34-37ddbfebda9b` and reservation receipt
`a9b4af1e-4072-4128-94ff-1f770b731eca` each passed **39 commands**, with parent-verified authentic
reuse and normal hooks. These are distinct candidate receipts, not interchangeable evidence.

Both namespaces published **2.4.1**, format **2**, with independently verified metadata:

| Identity | Digest |
| --- | --- |
| Shared index | `sha256:0ac52279eb6caba43f85cd4d8345c0b1db02a601612828ba06b500f7b76a7116` |
| linux/amd64 child | `sha256:99c9be4b14e05ce73653d998aeab258ae44196da576fa0854e01103e115507d4` |
| linux/arm64 child | `sha256:165d039c9baf1041b388fb9a37934b7e4468455713113e837b89e0c13306c235` |

The parent independently passed all **ten published runtime cases on each platform**. The arm64
startup diagnostic observed approximately **5.5s** readiness under QEMU; only the private harness
startup bound changed to **120s**. Production **25s shutdown deadline / 35s grace**, outcome
classification and source checks stayed unchanged. arm64 is emulated, not native performance
evidence; only idle uses normal CMD and the other cases retain deterministic preload barriers.

The **first `gaia-241` execution failed** after cleanly stopping 2.4.0: a read-only SQLite check
returned **`SQLITE_CANTOPEN` before environment CAS**. Its claim was consumed and its failure
evidence retained; it was not retried or relabeled successful. Source-copy recovery integrity,
foreign-key and control checks passed. Under explicit recovery permission, the **same old Gaia
and Jellyfin containers** were restored, without configuration change or automatic data restore.

After the user requested verification and deployment following that failure, a fresh **“Yes,
proceed”** authorized the new maintenance attempt. The separately reviewed **`gaia-241-retry`**
adapter demonstrated missing/present WAL cases on disposable fixtures using a read-only source,
stable cold copy and separate working copy; the original database was never opened read-write.
A new capture protected **5,775 files / 8,882,667,520 bytes**. Exact preflight receipt prefix
**`697f624`** was reviewed, and the parent verified **730 artifact hashes** before execution.

The new execute-once completion
**`36b33152389cb7b56020813edf0b694174a356c654f4d7aa4812e063af7d30e7`** passed with
`forced_old_exit: false` and no data restore. The old app exited **0**, with fresh drained/event
and cold-copy proof **before CAS**. This did not reuse the failed claim or the earlier consumed
2.4.0 forced-stop permission. Live **2.4.1** is healthy with **zero restarts**, **UID 10001**,
**format 2**, **nine mounts** and **MTU 1280**. The **same Jellyfin container** resumed healthy
with zero restarts. No raw host paths, credentials or care data are included in this record.

Independent bounded patch post-smoke **passed**, and the parent independently reran
`python3 -I -S -B .local-ci-tmp/gaia-241-retry-private/post-smoke/probe.py` from the primary checkout.
Receipt `post-smoke/run-sbd5uivf/receipt.json` has SHA-256
**`7b2808417e731a4a9814568980e86642df450c0e81d1f3025210ecab57c10778`**; the probe script has SHA-256
**`938f06ae8993b7480f716b7763af1bb6a0b5e1d8071862e12f10cc3a28a2c9b5`**. It verified **751
historical artifact hashes**, the clean old **TERM → die 0 / drained** transition, and actual
stopped-state cold-copy evidence: source unchanged, integrity/foreign-key/control checks passed
before environment CAS and recreation, with no forced exit or data restore.

Current metadata matches **2.4.1 / `877976302758cef14e6b8a9157d756cf57eec057` / format 2**. Gaia
and the **same Jellyfin container** remain healthy with zero restarts and unchanged verified
identity. Unauthenticated Overview, Timeline and weight endpoints each returned **401** with the
exact `{error, code}` response shape, while authentication was configured enabled. All **212
packaged public files** matched pinned Git; **UID/GID 10001**, **nine mounts**, **MTU 1280** and code
aggregate prefix **`d02a9dee`** were unchanged. The initial probe's failed 401 expectation receipt
is retained as history: the test expectation was corrected, not production behavior.

These are bounded read-only checks, **not** authenticated live UI/login, fresh Pi/sensor-value
verification or a new live audit; none of those was performed. This closeout record is ready for
review, but its own full gate/PR/merge/cleanup remain pending. Record final merge/cleanup evidence
in the PR rather than recursively changing the validated tracker. Earlier live authenticated-browser
unavailability is not a performed-UI claim.
The patch fixes were exercised on real insecure HTTP with synthetic data: weight Save is visible
and clears the form on success; choices load automatically without a Load CTA; Refresh/Close,
spacing and saved-history behavior follow the feature contract; Retest and GET share latest
freshness semantics. The historical sensor-warning cause remains **unproven**, not a promise that
all warnings were false or fixed. No new milestone or broader authorization is implied.

### 2.4.1 keeper retest checklist — not completed live-UI evidence

- In an existing authorized session, inspect temperature/Overview spacing, automatic visible probe
  choices without a Load CTA, retained mean membership, and Retest/refresh consistency. Compare
  freshness/error wording rather than assuming a warning is false; do not alter hardware for testing.
- **In Demo only**, use synthetic measurements over the intended browser origin to check visible
  Save success, cleared fields, automatic saved-record history refresh, Refresh/Close and contextual
  Cancel during correction. Never write or amend real care records just to test the patch.
- Check shared 12/24-hour weight/history display and an exported synthetic record's exact entered
  decimal/unit pair. A saved record with a later refresh error must be distinguished from write
  failure. Manual setting changes remain keeper actions, not agent-executed acceptance evidence.

### Shutdown and EX-04 boundaries — historical 2.4.0 contract

Whole-process shutdown must prove admission fencing, actual in-flight settlement even after
response close, registration before deferred work, producer stop, safe disposable cancellation,
and resources closing only after consumers. Repeated signals, deadline/startup races and exact-image
PID1 tests are required; listener-only closure or a helper fixture is not whole-process acceptance.
The old-process transition remains potentially non-graceful until its own evidence proves otherwise.

EX-04 explicitly permits a **per-animal g/oz/lb/kg preference**, superseding the earlier no-unit-UI
restriction. Preserve the immutable entered decimal value/unit plus exact canonical grams:
1 oz = 28.349523125 g, 1 lb = 453.59237 g, 1 kg = 1000 g; no floating-point persistence.
This remains a bounded child of [#597](https://github.com/mv2sa/terrarium-tracker/issues/597).
Records include date/time, optional note and provenance. Corrections append amendments and reopen
the original source pair; changing preference is not an amendment. One effective-record projection
drives graph, accessible table and export. Backup/restore exactness, archived historical records,
resident/lifecycle/restore concurrency, arbitrary enclosures and demo isolation must be verified.
No medications, reminders, diagnosis or EX-06 redesign enters scope. Format 2 remains the baseline;
no bump, migration or data rewrite is authorized, pending additive compatibility proof.

### Review, release and operational authority — historical 2.4.0 scope

Each implementation phase requires Oracle review, remediation and final review approval plus an
**exact-candidate full gate before every merge**, with exact merged-tree reconciliation. Focused
tests or toolset readiness are not full-gate evidence. There is no coverage reduction or visual
waiver; synchronize feature contracts, style guide and intentionally reviewed baselines in their
own implementation lanes. Reserve 2.4.0 only after final integration, then verify published
multiarchitecture images, compatibility and the exact deployment tuple.

The user authorizes app-only maintenance anytime after gates and fresh private backups, one
bounded forced old-process stop if needed, and one proven-compatible image/config rollback.
This does not authorize automatic data restore, Pi/hardware or root/ownership changes, migrations,
or extra cutovers. Existing authenticated browser-session read-only smoke is permitted; do not
create live care writes or change live settings for evidence. Historical EX-01 Controller status
remains **failed/exhausted 2/2**, not reset, retried, waived or certified by this authorization.

Use completion hooks and terminal reconciliation to inspect returned work, evidence and status,
then independently validate it. The source's 120-second monitoring request is not a claim or
promise of unsafe periodic polling of active lanes; bounded execution and dropped-terminal
recovery must prevent silent abandonment. The completed lane, publication and bounded deployment
evidence is recorded above. Read-only followup passed; remaining evidence is this
closeout's gate/PR/merge/cleanup; authenticated live UI remains explicitly untested.

## EX-05 and seven-feedback execution — approved 2026-09-08, not delivered

Execution starts after **2.4.1 closeout PR #664 / `0fc59497`**. Its final PR comment records
completion and cleanup. The earlier pending-closeout wording above intentionally preserves the
frozen tested-tree checkpoint; this update supplies the subsequent outcome without inventing a new
gate receipt, live audit or authenticated-UI result.

Fresh user approval covers the complete conversation plan: reviewed/gated feedback and EX-05 PRs,
merges, **one combined release and deployment**, required service restarts, test instructions,
postchecks and closeout/cleanup. Feedback integrates first; EX-05 can prepare independently but its
final gate follows that merge. The orchestrator owns validation and integration. Each merge still
requires independent review and an exact-candidate full gate, including strict backend coverage and
all three visual suites. Focused results do not replace these requirements. EX-06+ is not authorized.

The [dated ledger override](ecdysis-decisions.md#approved-ex-05-and-seven-feedback-overrides--2026-09-08)
preserves the original decisions and governs these planned contracts:

- **Daily weights:** ledger v2 `measured_date`, one current reading per resident/day, exact decimal
  value/unit and canonical grams, append-only corrections/provenance. Direct date lookup must reach
  beyond the first page; all-history bounds/total, occupancy-day eligibility, stale-write rejection
  and exact retry operation/payload remain required. No invented midnight or timestamp compatibility
  conversion; legacy runtime/restore is explicitly refused. Preferences remain v1.
- **Seven feedback fixes:** remove the visible measurement table/card/caption and unhelpful
  manual-measurement/CSV paragraph; retain accessible date/value/provenance through Correct/details;
  use date-based correction; place Weight history last on active/archived cards; align mobile Close's
  actual edges with body actions and hide the empty status span; preselect the actual named Overview
  probe rather than an opaque Default; refresh on open/actions and show Retry on failure, not routine
  Refresh. Loading choices must not save/dirty; missing saved probes remain unavailable and means explicit.
- **Bioactive:** top-level baseline `bioactive` boolean, missing existing/restored interpreted on
  without materializing a default; genuinely new occupied/resident-less baselines persist false before
  epoch calculation. Reattachment and pending recovery are not new creation. Preserve explicit intent,
  drafts, unknown fields, saved substrate/plants/cleanup crew and backups. Off changes applicability,
  never asserts organisms absent/inactive; existing exports label retained inventory as not active.
- **Setup/Privacy:** compact successful checks without hiding failures, unavailable or stale states;
  truthful informational Privacy copy about local data, downloads/sharing, optional email and no active
  AI processing. Existing Help controls coordinate with #589; a new tooltip system is not a prerequisite.

The user permits resetting **only the one existing reading** at cutover instead of converting it.
This is a bounded exception to the historical no-rewrite authorization, not a general migration or
deletion permission: recheck the exact private fingerprint, retain a verified byte-exact private
backup, and refuse reset on any drift. The reviewed clean-stop deployment and recovery safeguards
remain required. No reset or new deployment is claimed here; private values, hashes and paths are
deliberately excluded from this public record.

| Supporting checkpoint | Evidence and limit |
| --- | --- |
| Parent-verified starting baseline | 181 backend weight/restore/occupancy tests, 62 frontend tests and 64 Bioactive-adjacent tests passed. Baseline evidence, not acceptance of new changes. |
| Separate Bioactive backend checkout | Lane-reported 98 focused tests, 522 backup/restore tests and 24 name-filtered followup tests passed (32 skipped by filter). Separate checkout evidence, not integrated feedback or EX-05 acceptance. |
| Current feedback/EX-05 candidates | Implementation in progress; ongoing writers, final review, exact full gates, combined release/deployment and closeout remain unverified/pending. |

## EX-02 validation consolidation — delivered and locally verified

### Authorization and candidate scope — 2026-09-07

The initial plan limited EX-02 to measurement and a policy proposal, with hook implementation
requiring future authorization. The user has now explicitly authorized the complete validation
consolidation implementation and reviewed merge/verification handoff. This supersedes only that
scope restriction; it does not waive any coverage, product, visual, hosted or release acceptance.
The live application remains **2.2.1**. Tooling changes do not by themselves justify restarting the
application or claiming a new runtime release. No later EX milestone is activated.

The candidate implements one expanded Jest corpus with separate strict-backend and expanded
aggregate evaluation. Backend statements/branches/functions/lines stay at 100%; expanded Node
thresholds stay at 46% statements, 41% branches, 52% functions and 47% lines. Integrated duplicate
wiring, vision-contract, backup/restore, Arcadia and JS-coverage runs are removed, not their tests
or focused commands. Python vision runs once; frontend, sensors and browser validation remain.
All three visual suites become blocking in the local manifest and hosted workflow, retaining
failure artifacts. The historical burn-in policy is not carried forward as a waiver.

Cheap staged-aware pre-commit checks use direct Node checkers. Pre-push validates actual outgoing
commit/base contexts before requiring exact full-gate success, including for non-HEAD objects and
same-tree refs with different histories. Context checks do not become empty after committing.
The [validation-evidence guide](../agent/validation-evidence.md) owns the reusable policy and
completed hook/coverage API details; final Oracle approval and local delivery evidence are recorded below.

### Evidence checkpoint and remaining acceptance

| Lane / check | Reported focused result | Evidence boundary |
| --- | --- | --- |
| Coverage wrapper and aggregates | 53 focused tests passed | Source-level coverage-policy/report regressions; not a run of the full product corpus. |
| Hook/manifest/workflow integration | 111 tests across six focused suites passed; local-CI parity passed | Includes real-Git post-commit/non-HEAD context failures, npm script-shell bypass regressions, command counts and trailing job-policy guards. Not full candidate acceptance. |
| Candidate coordinator | 103 focused tests reported passed | Historical implementation checkpoint before final review; this focused report alone was not proof of the final integrated snapshot or receipt. |
| Baseline full CI measurement | Passed in **26m57.321s** (1617.321265859 seconds) | Clean detached baseline source; shared dependency metadata drift prevents a byte-frozen environment or comparable-savings claim. |
| Historical expanded Node map recovery | 359 suites / 6,694 tests passed in one old-script run | Added reporting only; preserved raw/logical maps before frontend coverage. Backend branches were 23,338/23,343 (99.97%), not 100%; see below. |
| Earlier toolset capture checkpoint | Diagnostic success in **31.757s**, **39,446 logical files / 2,166,308,835 unique bytes**; **27 payloads / 430 runtime seeds** | Includes x64 validation on every native runtime edge. This earlier capture was not prepared-status readiness, integrated acceptance or a receipt hit. |
| Intermediate cold integrated candidate | **30m19.923s**, all stages passed; Node corpus **374 suites / 7,065 tests** | Exact tree `30b84c01e1f97f8b73fa67f3c600f4457e513f66`; post-run source/dependency integrity passed and the coordinator published acceptance. Both Node coverage contracts passed, with strict backend 100% retained. |
| Intermediate unchanged-candidate receipt hit | **1m08.061s** | Same unchanged tree and verified receipt reuse, not a second cold run or evidence for subsequent edits. |
| Bounded browser/visual diagnostics retention | Implemented; 60 focused tests independently verified; ora-1 APPROVE | Gate-evidence/full-gate/stage-runner coverage passed; no remaining must-fix finding for this bounded correction. Not final integrated evidence. |
| Delivered candidate full gate | **15m19.131s**, all 39 commands plus post-run integrity and receipt publication passed | Tree `5455e917c70fd2fb1368b668810eef02a47780f1`; receipt `7ca52ba1-09d5-4f7d-b9c1-8a2b4061f85a`. |
| Delivered candidate reuse / commit / hooked push | **1m07.954s / 0.492s / 2m15.541s** | Unchanged-candidate receipt hit, normal identical-tree commit and real Husky-hook push verified. Earlier unhooked pushes are not acceptance evidence. |
| Final review and merge | Oracle **APPROVE**, no must-fix; PR #648 merged | Review included 16 retained artifacts and `retentionFailed:false`; merge tree equals the locally accepted candidate. |
| Hosted run 34127597719 | Completed / cancelled at owner request | Authoritative run status confirms cancellation on merge SHA `fbe0e7f56ec46f309adcd2d919368783b2bf198a`; not a whole-workflow pass. |
| Closeout documentation | Completed through PR #649 | Commit `ef4a3818f79d72f0381d3a163111715b5bb5f20f`, tree `294f3c482072f95dab9a865a22fccd3b89ae3751`, passed all 39 commands in 15m16.603s; that evidence does not cover subsequent EX-03 edits. |

The focused lane rows are historical checkpoints, not one atomic run on the final candidate.
The implementation baseline is `f8c9e4900b599b215a9a3d617d8da95308b94cae`. The completed integrated
intermediate run and receipt hit apply only to that named tree; the delivered-candidate rows cover
the later implementation tree, not this closeout documentation. Historical EX-01 timings identify a different scope, and the
baseline's dependency drift prevents a controlled apples-to-apples comparison. The cold EX-02 run
at the intermediate checkpoint was not faster than the recorded baseline. The later 15m19.131s
result is also not a controlled comparison; no blanket cold speedup or benchmark reduction is claimed.

Baseline receipts remain under ignored `.local-ci-tmp/ex02-baseline-yQdbWkuG/`.
The hidden installed npm lock changed while all 971 package metadata hashes stayed identical;
the collector could not attribute this to npm bookkeeping versus another actor. The original
Node map was overwritten by later frontend coverage, so exact old counters were recovered once
in a separate clean detached baseline checkout with an independent current dependency copy.
Installed versions matched baseline lock entries, but this is not historical dependency-byte proof.
The known absolute nested self-alias was changed to `.` only in that copy to prevent escape;
the copied dependency inventory then stayed unchanged. Plain worktree removal preserved artifacts.

Counter recovery artifacts are `.local-ci-tmp/ex02-old-node-map-jkpA4sZC/`; the local handoff is
`.slim/deepwork/ex02-coverage-equivalence.md`. Expanded totals were 35,549/36,643 statements,
28,079/29,517 branches, 5,615/5,730 functions and 28,610/29,278 lines. The earlier expanded log
reported six more covered branches (28,085), with the other totals identical. The earlier strict
log reported all metrics at 100%, but the recovered expanded map has five uncovered backend arms:
`lib/baseline-activation.js:26`, `lib/route-wiring/backup-diagnostics-routes.js:46`,
`lib/route-wiring/terrarium-sensor-routes.js:81`, and `lib/trend-window.js:60,63`.
At that recovery checkpoint the cause was unestablished; neither strict-100 recovery nor equivalence
was claimed. There was no retry, threshold reduction or full-CI rerun to obtain those counters.
Subsequent test-only equivalence coverage resolved the five uncovered timezone-sensitive backend
branches for the integrated candidate. Its strict backend gate passed at 100%; this does not rewrite
the historical recovered counters or turn the baseline into dependency-byte-frozen evidence.

### Intermediate full-gate and review checkpoint

The orchestrator ran `DESIGN_REVIEWED=1 npm run ci:all -- --scratch-parent <private-external-parent>`
from a clean validation checkout for tree `30b84c01e1f97f8b73fa67f3c600f4457e513f66`. Every structure,
lint, Node, frontend, Python, browser and visual stage passed, including all three blocking visual
suites. Post-run source and dependency integrity checks passed before receipt publication. The
acceptance record belongs to that worktree's Git-directory evidence store, not to a copied log or
the user's dirty working checkout. A second invocation on the unchanged candidate verified the
receipt hit with the timing above. Neither invocation constitutes final acceptance for later edits.

Oracle review resolved the `DESIGN_REVIEWED` evidence binding, explicit retirement lifecycle, and
Vite/Jiti isolation findings. Bounded **per-command** browser/visual retention is now implemented:
artifacts are captured after each command under `.local-ci-tmp/gate-browser-evidence/<command-id>`
before later Playwright commands clear output. Its cumulative 4,096-entry/256-MiB budget and final
aggregate limits remain unchanged. The gate-evidence/full-gate/stage-runner suites passed 60 tests
under independent verification; ora-1 returned APPROVE with no remaining must-fix for this bounded
correction. This focused evidence does not extend the earlier named-tree full-gate result to later edits.

The intended full-gate receipt is same-machine, same-boot, at most 24 hours old and bound to exact
tracked content/modes/symlinks, dependency content, toolchain, controlled environment, gate policy
and comparison base. The intermediate and delivered-candidate runs exercised snapshot isolation
and post-run acceptance; subsequent edits need their own evidence. Ignored outputs are not included or certified.
Partial staging, dirty tracked files and untracked candidate sources must refuse full validation;
the user's existing tracked `.opencode/.gitignore` edit is preserved, not excluded from identity.
Authoritative validation therefore belongs in an appropriate clean checkout, not a silently
filtered user worktree. No raw environment or user/global configuration changes are part of this work.

The current implemented platform is Linux x64/glibc, Node 22.22.1 and non-free-threaded CPython
3.14, not a portable general-host guarantee. The routed guide records explicit preparation,
the fixed manifest and optional missing-system-tool inputs, and verified external scratch policy.
The earlier PATH/import API gaps are reconciled in source: snapshot PATH includes the prepared
`venv/bin`; the Python launcher validates private `python-source.json` through
`EX02_PYTHON_SNAPSHOT` before admitting the bound checkout import root, rather than trusting
inherited PYTHONPATH. Exact subprocess/source inventory includes both generated launcher branches.
These interfaces were exercised by the intermediate and delivered-candidate full gates. The
implementation is merged; neither prior receipt certifies this later documentation change.

### Local acceptance and merge closeout — 2026-09-07

The normal commit `de7d7dafb3a91213832717022e016703ccb219e7` preserved the accepted tree
`5455e917c70fd2fb1368b668810eef02a47780f1`. PR #648 merged as
`fbe0e7f56ec46f309adcd2d919368783b2bf198a` with that exact same tree. Final local evidence in the
worktree Git-directory store includes receipt `7ca52ba1-09d5-4f7d-b9c1-8a2b4061f85a`, all 39
commands, post-run source/dependency integrity, unchanged-candidate reuse and the timings above.
Generated ignored Husky wrappers were corrected before the real hooked push was verified; earlier
unhooked pushes are explicitly not proof of hook enforcement. Final Oracle review returned APPROVE
with no must-fix after inspecting 16 retained artifacts and `retentionFailed:false`.

The user's subsequent instruction was: “If hosted CI means gh, is probably going to run out of
actions budget, local evidence is fine”. This explicitly accepts the bounded EX-02 local evidence
instead of requiring hosted success; it changes no global CI policy, workflow or future milestone
requirement. Hosted run **34127597719** on merge SHA `fbe0e7f56ec46f309adcd2d919368783b2bf198a`
is authoritatively confirmed **completed / cancelled at owner request**, after visual, Python and
config-lint jobs succeeded while the Node job was active. No whole hosted-workflow pass is claimed;
no further hosted monitoring is required for this acceptance decision.

PR branches and proof refs were deleted. The closeout subsequently passed its own integrated gate
and landed through PR #649; it did not inherit acceptance from the former receipt. EX-03 now has
separate implementation authorization as recorded above; EX-04 through EX-12 remain not started.
Application **2.2.1** remained unchanged by EX-02: this tooling-only
delivery entails no runtime release, deployment or restart. No Controller certification or general
gate waiver is claimed.

## EX-01 execution and initial baseline

Execution order is one integrated deletion milestone: establish the initial #594 measurement and
shared-dependency boundaries; separate the minimum retained archive, media, and Data Report paths;
remove exclusively retired backend/UI machinery and dependencies; integrate retained UI and shared
wiring; then complete retained-behavior tests, candidate gates, and post-deletion measurements before
opening the PR. Review and merge precede the authorized eventual release/deployment procedure.

Independent ownership areas may proceed internally in parallel within EX-01. One integration owner
owns shared contracts and composition roots; validation ownership remains explicit. This does not
start subsequent EX milestones, replacement product work, or parallel execution of the wider graph.
Integration, candidate review, pre/post measurement, reviewed merge, publication and core deployment
verification, bounded read-only smoke and corrected hosted CI completed for original 2.2.0; PR #644
merged that evidence. The user-requested Settings followup below is delivered as 2.2.1 with bounded verification complete.
Later milestones require user selection; nothing starts automatically. Original authenticated live
followup remains separately documented below.

### #594 pre-deletion checkpoint — 2026-09-06

Measured before production-source changes at initial and final SHA
`67417c27e8a66ec926ce401a39d1376659831d5e`, with a clean tracked tree initially, after the build, and
finally. Input hashes remained stable and the build introduced no tracked generated-output drift.
All assigned initial checks passed; this is baseline evidence, not EX-01 delivery acceptance.

| Measurement / command | Initial result |
| --- | --- |
| `npm test` | 439/439 Jest suites; 8072/8072 tests; 100% statements, branches, functions, and lines; measured wall time **645.316947 s** |
| `npm run build:frontend` | Passed; measured wall time **1.570516 s** |
| Isolated `npm ci --ignore-scripts --cache <fresh-temporary-cache>` | Passed; measured wall time **13.092634 s**; dev dependencies included |
| Main app JS / bundled CSS / all built JS | **564095 / 165958 / 793192 bytes**, respectively; all-JS total covers 20 assets |
| Dependencies | **14** direct runtime; **18** direct dev; **971** locked package locations excluding root |
| `npm run check:size` | Passed; 1354 code files checked; **90 warnings** above the 800-line soft cap |
| `npm run check:complexity` | Passed; no new/grown over-cap functions |
| `npm run check:docs-size` | Passed; 4 budgeted and 4 ratcheted documents |
| `npm run check:bundle` | Passed against built output |

Environment: Ubuntu 26.04 LTS, Linux `7.0.0-30-generic`, `x86_64`; Node `v22.22.1`, npm `9.2.0`,
Python `3.14.4`; build output reported Vite `8.1.3`. Commands ran once, sequentially, with install
before build, then Jest and the four checks. Timings are measured wall durations, not tool-internal
timers or repeated-trial medians. Existing build/test caches were not cleared; host load and other
sessions were not controlled. Native toolchain and Python dependency inventories were not measured.

The isolated install copied only the manifest and lockfile into a fresh temporary location, used a
new npm cache, and left checkout dependencies untouched. **Its script-disabled timing is not a
production install or native/full-lifecycle timing**: native-addon setup and prepare hooks did not
run. Network, registry caches, inherited npm configuration, and filesystem state limit comparisons.
The install reported 13 audit vulnerabilities (6 moderate, 7 high) and deprecation warnings; the build
retained a chunk-over-500-kB warning. No audit fix or policy change is claimed. Dependency counts are
package locations, not unique names; artifact bytes are logical output sizes, not HTTP transfers.
Jest coverage does not represent Python, frontend Vitest, browser, visual, or full `ci:all` coverage.
These single-run observations support later like-for-like comparison, not estimated savings.

### Candidate review and full gate evidence — 2026-09-07

The measured staged candidate tree is `3971ac14e740b7856ff962f48d6c968ca4241b3f`, based on
`67417c27e8a66ec926ce401a39d1376659831d5e`. Before this evidence update the worktree matched the
index; `git diff --cached --shortstat` measured 699 files changed, 10617 insertions and 137881
deletions. These are candidate source changes, not deletion of stored keeper records.

Gate 1 Oracle attempt 2 returned **APPROVE** on the corrections tree identified by `88ac9a…`
(review receipt retained by the integration owner). Subsequent mechanical CSS duplicate removal,
navigation-label and documentation-heading corrections were reported as non-behavioral; the final
full gate covered the resulting candidate. At that pre-merge checkpoint the evidence/budget update
still awaited validation-owner inspection and no PR, merge, release or deployment was claimed.
The later release record below supersedes that delivery status, not its measurement limitations.

Final `npm run ci:all` reported overall PASS at `2026-09-07T00:06:40.226Z`:

| Gate | Recorded result |
| --- | --- |
| Structure and lint | Every listed stage passed, including size, complexity, dead code, architecture, observation writes, documentation, HTML drift and server wiring |
| `npm test` within CI | 357 suites / 6624 tests; 100% statements, branches, functions and lines; CI wall time 531.234 s |
| Backup/restore | 522 tests passed, then 24 selected server tests passed; selection excluded 32 tests and one suite, not a claim that these were run by that focused command |
| Arcadia | 20 suites / 287 tests passed; provider-free workspace behavior retained |
| Frontend coverage | 105 files / 1406 tests passed |
| Sensor Python | 808 passed; 91% aggregate coverage; 58 warnings; pytest reported 27.59 s |
| Vision Python | 27 passed; 100% coverage; narrow retained media-quality behavior |
| Browser | Smoke 36, Arcadia 2, Evergreen 7, owner journeys 7 passed |
| Visual | General 10, Arcadia 2, Evergreen 13 passed; actual pass receipts, not warning-only completion |

The validation owner also reported the keeper-continuity focused command green (222 tests).
Archive tests cover Owner-only scoped catalogue/downloads and original-file fidelity; backup/restore
tests retain frozen historical-record and protected-export semantics. Camera history enumerates raw
frames without synthetic analysis rows. Restored uploads retain historical capture times; malformed
JSONL cannot hide the latest valid manual note. Manual care/lifecycle, factual #609 telemetry,
environmental schedules, authentication and reference media remain. No schema migration, data-format
bump, raw-history rewrite, original-image deletion or passkey activation occurred.

### #594 post-deletion checkpoint

Standalone measurements used the same baseline harness recipe on the staged candidate, once and
sequentially, on the same recorded OS/Node/npm/Python versions. The build introduced no unstaged
generated-file changes. Detailed commands, hashes, status/duration receipts and per-artifact hashes
are retained in the ignored execution evidence; review evidence was moved to the designated
temporary review-evidence directory rather than published with private paths.

| Measurement | Before | Candidate |
| --- | ---: | ---: |
| Standalone frontend build wall seconds | 1.570516 | 1.301208 |
| Isolated script-disabled install wall seconds | 13.092634 | 15.420728 |
| Main app JS bytes | 564095 | 320508 |
| Bundled CSS bytes | 165958 | 140948 |
| Vendored Chart.js bytes | 208522 | 208522 |
| All built JS bytes / file count | 793192 / 20 | 491773 / 17 |
| Whole frontend logical bytes / files | 121901057 / 243 | 120724812 / 211 |
| Isolated installed allocated bytes | 329146368 | 327147520 |
| Isolated installed apparent bytes | 267119177 | 265595365 |
| Direct runtime / dev dependencies | 14 / 18 | 13 / 18 |
| Locked package locations / isolated installed locations | 971 / 873 | 970 / 872 |

The only removed direct npm dependency is `undici`; none was added. OpenCV, NumPy and Pillow remain
for retained timelapse quality and JPEG EXIF handling. Existing checkout `node_modules` was not
replaced and still describes 873 installed locations; use the isolated install for lockfile-aligned
dependency evidence. Its audit reported 12 vulnerabilities (6 moderate, 6 high), with no audit fix.

Both install trials copied only `package.json`/`package-lock.json`, used fresh npm caches and ran
`npm ci --ignore-scripts`. **Neither measures native builds or a production/full-lifecycle install.**
Network/cache effects and host load were not controlled. Artifact totals include copied static
files, not just initial browser payload. The reused 531.234-second Jest result ran within CI scratch
and the full gate, whereas the 645.316947-second baseline was standalone: do not claim a controlled
test-time saving. No standalone Jest rerun or estimated performance benefit is recorded here.

Bundle ceilings were lowered, not increased: JS 607232 → 353280 bytes and CSS 180224 → 155648 bytes,
each the next KiB boundary above measured size plus 10%. Chart.js remains at 229376 bytes. Required
retained UI/accessibility behavior was not removed to meet these budgets.

### Scratch staging and post-crash operator review

Retained timelapse staging validates the runtime temporary root against protected stores, uses
exclusive `timelapse-frames-*` directories and descriptor-checked copies, and reserves at most 1 GiB
across active staged-frame reservations in the shared factory. It requires free space after a copy
of at least the greater of 1 GiB or 10% of the filesystem. Failed preparation does not invoke FFmpeg
or overwrite the previous video. Normal cleanup is scoped to the operation's own allocations;
cleanup failure remains visible and must not free a reservation falsely.

There is **no automatic post-crash sweep**. An operator should first stop/quiesce the owning process
and produce a read-only list of candidate directories directly beneath the resolved, validated
runtime scratch root. A prefix or age alone is not ownership proof. Before removing anything,
record the exact allocated path, realpath/device/inode, operation/process provenance, contents and
confirmation that no active process owns it and that it is outside notes, original media, generated
video and backup/restore stores. Remove only an individually verified allocation through the
approved operational procedure; unknown or ambiguous directories remain for human review. Never
use broad temporary-directory deletion, recursive globs, or a whole-root removal as recovery advice.

### Release and core deployment evidence — 2.2.0

- [Implementation PR #642](https://github.com/mv2sa/terrarium-tracker/pull/642) merged as
  `aa618741455c1baab8eb65fa3d323ce425e9fd3d`; its tree is identical to reviewed payload `8ae00bc`.
- [Reservation PR #643](https://github.com/mv2sa/terrarium-tracker/pull/643) merged as
  `b685ffb70b12178ca9ea2954dbd5e2660715988c`. Version **2.2.0** covers EX-01 only and retains
  app-data format **2**. It does not complete Ecdysis or authorize later milestones.
- Dual-namespace publication, independent rehearsal OCI metadata checks and published-image
  verification passed. Both namespaces resolve to the same multi-architecture release digest:

| Image artifact | SHA-256 digest |
| --- | --- |
| Multi-architecture index | `sha256:16644d9d0a6931523fa902f2ba6db1f817dfbe71334c1e18147c82213d0a3b31` |
| linux/amd64 | `sha256:e58a59c2305523c719444bf4fc817f30b62b15581c7892c883f22baf0c79d919` |
| linux/arm64 | `sha256:9a564026af395b6a0199b814d538eae4e2c2ada4d3244e6788ab93c7a6e3dea3` |

The integration owner applied the cutover with a privately validated script. Exactly nine retained
prior source/destination mount pairs were preserved. The retired replay mount and observer tmpfs
were removed from the container configuration without deleting host data; runtime scratch uses
`TMPDIR=/tmp`. No sensor Pi restart occurred.

Post-cutover runtime inspection verified version **2.2.0**, revision **aa618741**, format **2**,
UID **10001**, health **healthy**, restart count **0**, **9 mounts**, network MTU **1280**, and
restart policy **on-failure**. These are core runtime checks, not proof that every authenticated
product journey was exercised.

Fresh coherent SQLite snapshot audits before and after cutover both returned exit **0** with
`findings: []`. V10 parity/control-state evidence was unchanged at SHA-256
`1d045db7df26c5340481e93e171dc84bf1ba68f83b302dceaf42d35c0dbcfc6e`; no pending durable operations
were found. Raw snapshots, operational paths, environment values and private smoke output are not
published here.

The full prior environment and actual container configuration were captured privately with mode
**0600**, alongside the exact previous image digest (abbreviated here as `ad171b0…`). Rollback uses
those protected records to restore the previous runtime/configuration without restoring data; it
also restores the old AI/report behavior and must be treated accordingly, not as equivalent to the
provider-free release. Keep rollback artifacts until the observation period is accepted.

### Hosted CI corrections and closeout

The local full `ci:all` passed every stage as recorded above, including **357 suites / 6624 backend
tests at 100% coverage** and **1406 frontend tests**. Separately, post-merge hosted CI run
**34070179717** failed because a newly added browser test selected the first generic note card
instead of a camera card, then encountered a null image rectangle. No runtime defect was
established by that failure. The test-only correction in
`tests/arcadia-browser/retained-polish.spec.js` uses a camera-specific locator and waits for response,
image and element readiness. It exercises 150 ms network latency and 4× CPU throttling; its setup
helper conditionally checks auth status so repeated runs can reuse initialized auth safely.

A second hosted failure, **34072792290**, was tied to fixture modification-time ordering. A
four-line test-only correction makes fixture mtimes deterministic rather than relying on filesystem
timestamp ties. The integration owner independently ran the corrected browser tests with
`--repeat-each=3`: **six tests passed**. These corrections do not establish a runtime defect or
require a replacement application image.

Authoritative [hosted run 34074401403](https://github.com/mv2sa/terrarium-tracker/actions/runs/34074401403)
completed **SUCCESS** at head `dec57265a0fd05fcfef318d387fddb53b98b2efc`. All jobs were green,
including Node and browser jobs. Hosted visual burn-in warnings are not evidence that every
screenshot comparison passed there; the actual local visual pass receipts remain separately
recorded in the full-gate table above.

[Closeout PR #644](https://github.com/mv2sa/terrarium-tracker/pull/644) was reviewed, approved and
merged as `081127b`. It records completed original EX-01 implementation, deployment and verification
within the stated bounds. Runtime 2.2.0 remains healthy on the correct payload and digest above;
no new image is required for these test/documentation corrections. This does not complete the wider
Ecdysis project or claim execution of the authenticated manual followup.

### Independently verified bounded live smoke

The independent `deploy.py postcheck` passed: **2.2.0**, payload revision **aa618741**, format **2**,
UID **10001**, **healthy**, **0 restarts**, **9 mounts**, and MTU **1280**. A fresh coherent V10
snapshot audit returned exit **0**, empty findings and matching control-state evidence.

The live/login surface returned **200** and auth status reported configured/enabled. Read-only
service inspection found **71 uploads across two scopes**, valid capture dates and no inference
metadata, plus **44 current-date raw frames** backed by existing original files. No retired modules,
analysis/report schedulers or provider processes were present in the inspected runtime.

No existing authenticated login was available to the smoke runner. Auth-bound Data Report, archive
and unknown-scope requests returned **401** at the auth boundary; these are **not live authenticated
acceptance** of downloads, role denials or unknown-scope handling. Synthetic browser/API checks
already passed, but do not replace the authenticated live followup instructions below. No live
care writes, render or restore operation was performed during smoke.

### Manual verification instructions — not completed-test claims

Use the keeper's existing authenticated session; do not publish session tokens or create synthetic
care records in live enclosures. Perform test writes, fault injection, reset and restore exercises
only in Demo Mode or a disposable validation setup, never by applying a restore to the live install.

1. In Camera & Notes, inspect two existing enclosures and historical dates. Check scope isolation,
   raw frame history, retained notes, sensor freshness and uploaded-photo chronology, including
   older/restored photos with their recorded capture time.
2. Read existing manual profiles, targets and schedules. In demo/disposable data only, save/reload
   a test note and manual context; verify isolation and the visible retry for a note-read failure.
3. Download the current-period Data Report from the existing session. Check period/timezone,
   manual context, factual telemetry, exclusions and unavailable states; generated narrative,
   sighting and diagnosis sections must be absent.
4. As Owner, list/download a historical archive original and compare bytes/hash with the source
   through an authorized local read. Using existing authorized Keeper/demo sessions, verify archive
   access is denied. Do not modify live roles or apply a restore to manufacture test coverage.
5. Inspect the existing timelapse status/video read-only. Exercise a limited date/time render,
   filtering and failure cleanup only with disposable media or the isolated demo workflow; preserve
   all originals and the prior video on preparation failure. Check keyboard navigation and that
   retired provider/analysis controls do not return.

### Bounded post-release Settings followup — 2.2.1 delivered and verified

The user's subsequent request is an EX-01 usability/retirement followup, not the start of a later EX
milestone. The focused source receipts below preceded reviewed merge and the release/deployment
safeguards now recorded in the 2.2.1 evidence section. They did not authorize bypassing those safeguards.

| Requested area | Bounded implemented scope |
| --- | --- |
| Settings preferences and status | Merge the temperature preference into the retained Settings flow and remove retired AI setup status. |
| Timelapse | Polish styling and make the retained section open by default; no broader EX-08 redesign. |
| Redundant copy | Remove the Control Panel label, subtitle and redundant upload copy. |
| Camera/Notes and uploads | Polish timeline and uploaded-photo date captions without altering original capture chronology or stored records. |
| Care profile deletion | User chose deletion of unused profiles only: both active and retired resident usage block deletion. Detaching a profile from the selected resident is a separate action and never automatically deletes the profile. |

Security review approved the correction preserving legacy shared care aliases. Removing or
detaching one association must not erase shared keeper-authored care context. This does not
authorize deleting residents, historical records, referenced profiles or enclosure data, and it
does not expand into EX-04 care history/weights work.

Independent focused evidence recorded for this source iteration:

- Setup: **11 tests passed with 100% coverage**, plus **61 regression tests passed**.
- Frontend: **108 files / 1440 tests passed**.
- Care backend: **68 tests passed**.
- Real browser runner: **2 tests passed**; this is test execution evidence, not a claim of live
  production care mutations or completion of the authenticated live followup instructions above.

The final integrated `npm run ci:all` passed every stage on 2026-09-07, including **359 backend
suites / 6694 tests at 100% coverage**, **108 frontend files / 1449 tests**, **42 smoke tests** and
all local browser and visual suites. Independent security, UI and test-isolation reviews
approved the shared-care preservation and scoped recovery corrections. Migration test scenarios
were split into independent cases to retain their existing five-second budgets and all integrity
assertions; no timeout or coverage threshold was increased.

During push verification, one repeated sensor smoke measured a nominal 44 px control at
**43.999969 px**. Focused verification and the complete hook rerun subsequently passed with the
threshold unchanged. This is a recorded test-run discrepancy, not a claimed runtime fix.

#### 2.2.1 release and deployment evidence

- Settings PR **#645** merged as `826bf523c09387677e446f11d65e22dedfe0f39f`.
- Reservation PR **#646** merged as `ecaac54e01f0f9476a44bb804a97558b85ecdf84`.
- Independent non-publishing multiarchitecture rehearsal and the metadata verifier passed before
  publication. Release **2.2.1** was then published in both approved image namespaces.

| Published identity | SHA-256 digest |
| --- | --- |
| Shared dual-namespace index | `a4fa1b2fde2697a571ae3d797ca7a43984d4137f000344ec72a8617a984b5378` |
| linux/amd64 | `fb26915753680be7763af2d09d99ffa96cc95e87d69c8f4abcd8a87cf3c80634` |
| linux/arm64 | `1347bcbfcfebdc2daf5f3328f49ec8d7c37d54f8ee613bd6f3005131768c455b` |

The orchestrator performed the authorized **app-only** deployment. Postcheck verified **2.2.1**,
payload revision **826bf523**, app-data format **2**, UID **10001**, **healthy**, **0 restarts**,
**9 unchanged mounts**, restart policy **on-failure**, and MTU **1280**. Only image identity changed:
no feature flags, mounts or source data changed, and the sensor Pi was not restarted.

Fresh pre/post coherent V10 snapshot audits both returned exit **0** and `findings: []`.
Control-state hash `1d045db7df26c5340481e93e171dc84bf1ba68f83b302dceaf42d35c0dbcfc6e` was unchanged.
The prior **2.2.0** configuration and coherent snapshot remain privately retained under **0700**
directories / **0600** files for rollback. No private paths, credentials or care records are included here.
Original 2.2.0 release/audit evidence and baseline comparison caveats remain unchanged.

[Hosted CI run 34085220987](https://github.com/mv2sa/terrarium-tracker/actions/runs/34085220987)
completed **SUCCESS** at head `ecaac54e01f0f9476a44bb804a97558b85ecdf84`, with all jobs green.
Hosted visual burn-in warnings are nonblocking; they do not replace the separately recorded actual
local visual passes.

The orchestrator independently reexecuted postcheck and bounded live read-only smoke. The runtime
again reported **2.2.1**, payload `826bf523c09387677e446f11d65e22dedfe0f39f`, the published index
digest above, **healthy**, **0 restarts**, UID **10001**, format **2**, **9 unchanged mounts** and
MTU **1280**. A fresh V10 audit returned exit **0**, empty findings and the unchanged control hash above.

Nine deployed HTML/CSS/module/router/setup files matched the release hashes. Read-only inspection
confirmed one unit selector in Dashboard, removal of obsolete headings/disclaimer, initially open
timelapse markup and its style selectors, and the caption and care APIs. A helper exercised with
synthetic injected inputs returned no AI status row while preserving the retained setup checks.
These are deployed-artifact and bounded helper proofs, not authenticated browser interaction claims.

HTTP login returned **200**; gated Settings/assets returned **302** and APIs returned **401**.
Those responses confirm the authentication boundary, **not live authenticated Settings interactions
or live care-deletion behavior**. No live writes, render, delete or restore was performed. Previously
passed synthetic desktop/mobile/API tests supply interaction evidence; manual authenticated checks
remain instructions rather than completed-test claims.

#### Manual refresh and Settings/profile checks

1. Refresh the app in the keeper's existing session, then inspect Settings: temperature units are
   merged into the retained preferences flow, the AI status row is absent, and the themed timelapse
   section starts open. Confirm the cleaned navigation/captions and readable photo capture timestamps.
2. In **Demo Mode**, inspect a shared care profile. Detach it from the selected resident only and
   confirm other associations, shared guidance and history remain unchanged. Detach is not deletion.
3. In Demo Mode, delete a genuinely unused profile after reading the confirmation. Usage by either
   an active **or retired** resident must block deletion. Cancel must make no destructive change.
4. Read live profiles/history without test mutations. Perform a live detach or deletion only for
   genuine keeper intent, never to manufacture release evidence. The earlier Data Report/archive
   followup instructions and their unexecuted-live-test caveats remain applicable.

Implementation, deployment and bounded verification of this followup are complete. This documentation
records the reconciled evidence for closeout review; it does not claim that the evidence PR has merged.
At that followup closeout EX-02 through EX-12 had not started; the later EX-02 authorization above
does not authorize broader care-history work.

## Delivery and review strategy

- Land EX-01 first as one integrated useful milestone. A removal is not complete while shared jobs,
  providers, exclusive dependencies, or dead UI remain, or while retained archive/camera/timelapse
  paths are broken.
- Prefer a few cohesive, independently reviewable batches organized around shared contracts. Do not
  mechanically map one issue to one pull request, and do not combine work merely to reduce a PR
  count when it would obscure data-integrity or rollback review.
- Keep one integration owner for shared contracts and composition roots. Internally parallel EX-01
  ownership follows the boundaries above. Subsequent EX work requires its own scope authorization and
  graph prerequisites; none starts during this milestone.
- During iteration, run focused tests for the touched behavior. Run the full gate at meaningful
  integration and production-candidate boundaries rather than after every small adjustment.
- Existing hooks, checks, coverage, design, accessibility, safety, and data-integrity policy remain
  required until a separately reviewed policy change explicitly replaces them. Ecdysis grants no
  bypass or skip.
- Update this ledger and the generated project index in every future milestone PR with actual status
  and evidence; do not report planned behavior as delivered.

## Validation plan

### Historical planning-only change and current documentation updates

The original planning-only change used the following focused checks; they also apply to bounded
tracker/index updates, with `npm run update:project-index` first after metadata changes:

- `npm run check:project-docs`
- `npm run check:docs-size`
- `git diff --check`

These documentation checks do not establish implementation, product, release, or deployment acceptance.

### Implementation validation boundaries

Select the smallest applicable package-script checks during implementation, then broaden at the
boundaries described above:

| Change area | Existing focused commands to select from |
| --- | --- |
| Deletion and structure | `npm run check:size`, `npm run check:deadcode`, `npm run check:architecture`, `npm run check:complexity`, `npm run check:bundle`, `npm run check:server-wiring`, `npm run check:html-drift` |
| Durable care, archive, and export behavior | `npm test`, `npm run check:observation-writes`, `npm run check:resident-consumers`, `npm run test:backup-restore`, `npm run test:keeper-continuity` |
| Frontend behavior and retained UI | `npm run build:frontend`, `npm run test:coverage:frontend`, `npm run test:smoke`, `npm run test:visual`, `npm run check:design` |
| Sensor rename | `npm run audit:sensor-operations`, `npm run test:coverage:python`, plus the applicable Node/frontend commands above |
| Local image feasibility | `npm run vision:import-check`, `npm run test:vision` |
| Integrated candidate | `npm test` and `npm run ci:all` |

Exact focused test files must follow the files actually changed; this plan does not invent them in
advance. `npm test` and `npm run ci:all` remain required on the integrated candidate. The initial
baseline Jest result above does not substitute for changed-candidate validation or full `ci:all`.

## Data integrity, safety, privacy, and migration constraints

- Persisted observation history remains append-only. Ecdysis performs no in-place rewrite of
  `*-observations.jsonl`; unrelated fields and blank or unparseable lines remain verbatim.
- Weight corrections append amendments with provenance rather than editing prior evidence. The
  storage design must preserve resident and terrarium isolation, decimal values, backup/restore,
  and export before EX-04 can land.
- Code/UI/job deletion is not keeper-data deletion. Historical AI reports and observations remain
  available through the bounded archive download, and backup compatibility is an EX-01 gate.
- Bioactive-off is non-destructive. Enclosure removal gains safeguards but has no authorization to
  delete enclosure data. Timelapse deletion applies only to a generated video and never its source
  frames.
- Unknown explicit terrarium identifiers fail closed; every milestone supports arbitrary
  terrariums and must not fall back to another enclosure's data.
- Image feasibility is local-only, evidence-first, and species-neutral. It must not present uncertain
  output as animal, plant-health, welfare, sighting, activity, insect, or concern truth. Unreliable
  output is unavailable.
- Deterministic computer-vision and image-quality metrics (focus scores, darkness percentages, condensation) must be stored in dedicated media-cache storage. They must never append synthetic records to keeper observation history (`*-observations.jsonl`) or pollute downloadable care reports and medical exports.
- Keep downloadable environmental evidence descriptive rather than diagnostic. External AI use is
  the keeper's independent choice and is not integrated by Ecdysis.
- Public docs, issues, fixtures, and evidence contain no raw private images, care records, live
  credentials, installation paths, or identifying operational data.
- No data-format bump or migration is authorized. If implementation discovers one is necessary,
  stop that scope and add a separately reviewed dry-run-first, atomic, idempotent, explicit-apply
  migration plan before changing data.

## Risks and controls

| Risk | Control |
| --- | --- |
| Deletion severs a shared retained path | EX-01 maps dependencies first, permits only minimal retained-service extraction, and gates on archive/backup/camera/timelapse behavior. |
| Historical material becomes invisible or unrestorable | Keep a bounded Settings archive download and backup/restore compatibility while removing active AI/report UI. |
| Product-label excitement bypasses release or migration review | Treat Gaia 3.0 as proposed wording only; 2.2.0 delivers EX-01, with no format bump or authorization for later work. Preserve reviewed release procedure, rollback records and explicit verification bounds. |
| Ecdysis duplicates prior or external work | Consume the canonical pipeline shipped by #609 through EX-06/EX-12, keep #597 open beyond its bounded child, and retain #242/#589 under their existing ownership. |
| Local image signals overstate confidence | Require varied evidence, local-only execution, unavailable-on-unreliable semantics, and an allowed no-go/retirement outcome. |
| CI simplification weakens assurance | EX-02 delivered with exact-input local evidence, independent review and unchanged thresholds; the owner's bounded local acceptance does not change global CI policy. |
| Suspected defects become planning facts | EX-07 and EX-10 require reproduction or refutation before a fix or bug claim. |
| Audit closure is mistaken for delivery | Keep #595 closure evidence separate from every EX implementation acceptance record. |

## Tracker update contract

At each authorized milestone boundary, update the frontmatter, milestone row, dependency state, and
acceptance evidence, then regenerate `docs/projects/README.md`. Record measured outcomes and exact
checks, not forecasts. Preserve the initial planning-only handoff as history. The current handoff is:
[EX-01 / #625](https://github.com/mv2sa/terrarium-tracker/issues/625) and its bounded Settings followup
were implemented and deployed as **2.2.1** on payload `826bf523`. Integrated local gates,
independent reviews, image verification, core health, fresh V10 audits, hosted CI **34085220987**
and bounded live read-only verification passed. Original 2.2.0 evidence remains preserved.
Authenticated live interactions and destructive care checks were not executed; use the manual
instructions and Demo-only test actions above. EX-02 is delivered and locally verified, with closeout
merged through PR #649; EX-03 polish is deployed as 2.3.1/c4e0a7f with bounded post-smoke and
closeout PR #656 merged. Implementation PRs #657/#658/#659 are merged with exact full-gate evidence.
Reservation PR #660 is merged and 2.4.0 is published and deployed healthy within the recorded
runtime and operational limits. Read-only followup passed and closeout PR #661 merged. The bounded
post-2.4.0 user-validation fixes and reservation merged through PRs #662/#663 after exact gates.
Live is healthy 2.4.1 after the reviewed clean-stop retry; the failed first attempt is preserved.
Independent bounded patch postchecks passed; closeout PR #664 merged as `0fc59497`, with completion
and cleanup recorded in its final comment. Historical delivery verification did not exercise
authenticated live UI. Fresh approval now starts full EX-05 and seven feedback fixes through reviewed,
gated merges and one combined release/deployment/closeout. Feedback PR #665 and EX-05 PR #666 are merged.
Release 2.6.0 was published and deployed healthy with zero restarts. Selectable Data Report (EX-06) and coordinated event report consistency (EX-12) are live. Release 2.6.1 was published and deployed healthy with zero restarts. Release 2.6.2 was published and deployed healthy with zero restarts. Release 2.6.3 was published and deployed healthy with zero restarts. Release 2.6.4 was published and deployed healthy with zero restarts. Release 2.6.5 was published and deployed healthy with zero restarts. Release 2.6.6 was published and deployed healthy with zero restarts. Release 2.6.7 was published and deployed healthy with zero restarts. Step indicator replaced by percentage display and streamlined parameters are live. Release 2.6.8 was published and deployed healthy with zero restarts. Sensor rename support for prior display names (EX-07) is live.
EX-10 diagnostic investigated and resolved: 4 GiB staging budget default, TIMELAPSE_MAX_STAGING_BYTES env override, and user-friendly error/warning copy implemented; code-level date cutoff refuted. Release 2.6.9 published to GHCR (dual-image index digest `sha256:a5ba1e33b98347a9a40d58d0593077142bfbadc4070b2e8c874ec0a9feee8230`) and deployed healthy with zero restarts. EX-08 timelapse refinements delivered: release 2.7.0 published to GHCR (dual-image index digest `sha256:87eea90e72dd4ba45a9fedde9560bae4cee2ac3ee1e7e701d73a39b932333e40`) and deployed healthy with zero restarts. Post-2.7.0 UI/UX refinements for slider value alignment, monotonic progress bar telemetry, duplicate progress text removal, and mobile saved video dropdown layout delivered: release 2.7.1 published to GHCR (dual-image index digest `sha256:08945b53026bf20c3bbf6a7e47bd4fd121bfb379cb35ec2ba28e67c47036835a`) and deployed healthy with zero restarts. EX-09 feasibility investigation resolved: automated plant/wetness scores retired, isolated media quality cache (media-quality.sqlite3) and condensation filtering delivered; release 2.8.0 published to GHCR (dual-image index digest `sha256:0855d71c60b0ec4926d4d618398ec7cef2ddcd3ed287876a2b270a5c826db253`) and deployed app-only healthy with zero restarts after a corrected payload. Release 2.8.1 published to GHCR (dual-image index digest `sha256:97d8fa5d2371c7363299536dba226017c7921727f91d0f3d3aef31f3a20c4a0c`) and deployed app-only healthy with zero restarts; 0600 owner-only DB mode and 2-year retention pruning live. Release 2.8.2 published to GHCR (dual-image index digest `sha256:d91b0036427273ab0281e0b1463f4012dd18ba9b994d168de6ee7bbcac4474d2`) and deployed app-only healthy with zero restarts; cinematic cross-fade toggle, cache-aware telemetry, and regional sensitivity ceilings live. EX-11 remains planned.

## Release 2.8.0 payload correction — 2026-09-18

EX-09 implementation merged through **PR #702** at revision
`7507ebbdc6f1f45a28475eaa3e801d304da4ccf3`, and reservation **PR #703** bound release **2.8.0** to
that revision. The publish path then produced an intermediate image at that revision and pushed the
`2.8.0` tags in both namespaces — index digest
`sha256:d743982028c61e82a76586712c9a413045e95078683b2d67c505a8e378c0d124`. **It was never deployed
to the live installation.**

Pre-deployment verification against the real environment found a **release-blocking defect** in that
payload rather than in any keeper data path. `lib/server-wiring/timelapse-service-group.js` derived
the media quality cache root from `dirname(TIMELAPSE_DIR)`, which with the shipped
`TIMELAPSE_DIR=/data/timelapse` resolves to `/data/media-quality-cache`. In the published image,
`/data` is root-owned `0755` and is **not** a mounted volume, so the sandboxed container user
(`10001`) cannot create that directory:

```text
$ docker run --rm --user 10001:10001 --entrypoint sh <2.8.0 image> \
    -c 'mkdir -p /data/media-quality-cache'
mkdir: cannot create directory '/data/media-quality-cache': Permission denied
```

The app would therefore have failed at startup on `EACCES` during timelapse service construction.
No live container was ever started from that image.

Corrective **PR #704** keeps the cache in container-local writable scratch
(`TMPDIR/gaia-media-quality-cache`), matching the existing disposable-media-cache pattern for
timelapse staging and the overview/timeline thumbnail index, adds the optional
`MEDIA_QUALITY_CACHE_DIR` override for an operator-chosen persistent mount, and makes
`createMediaQualityCache` fail closed on a non-absolute path, an exposed or symlinked root, or a
non-regular database target. It also adds the
[timelapse media quality contract](../features/timelapse-media-quality.md).

Because the intermediate image was never deployed, the reservation was corrected in place rather
than consuming a new version, so no startup-crashing release image remains reachable under a
released tag. Correction **PR #705** repointed the ledger entry to the fixed payload.

| Identity | Revision | Published index digest | Disposition |
| --- | --- | --- | --- |
| Original 2.8.0 attempt (PR #702) | `7507ebbdc6f1f45a28475eaa3e801d304da4ccf3` | `sha256:d743982028c61e82a76586712c9a413045e95078683b2d67c505a8e378c0d124` | Never deployed; superseded before any live cutover. |
| Deployed 2.8.0 payload (PR #704) | `5d26d348b4feef389448eb814d7bd67f73b2428e` | `sha256:0855d71c60b0ec4926d4d618398ec7cef2ddcd3ed287876a2b270a5c826db253` | Published, app-only deployed, and verified healthy. |

## Release 2.8.0 publication, deployment, and verification — 2026-09-18

**PR #704** merged at `5d26d348b4feef389448eb814d7bd67f73b2428e`, and `release-ledger.jsonl` records
that revision for **2.8.0** after correction **PR #705**.

Both GHCR namespaces published the corrected payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:0855d71c60b0ec4926d4d618398ec7cef2ddcd3ed287876a2b270a5c826db253` |
| linux/amd64 child | `sha256:90adf06742c764ac453764c27fea195883e6cc2f185509785db9a26771b7815a` |
| linux/arm64 child | `sha256:c429c8e2a2318deb799135e7db112d8b6048378b9f99c6fe38edd1ab70bae67a` |

Published-image verification confirmed `IMAGE_VERSION=2.8.0`, `IMAGE_REVISION=5d26d348`, app-data
format **2**, UID **10001**, and a working application import of `vision.timelapse_quality_metrics`.
A direct in-image check as the container user proved the corrected cache root is writable, and
`/data` remains correctly non-writable scratch.

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`142,237,696` bytes, SHA-256
`6616905daabf10b5b07ef898acedc3c22c2930065ac6ed43c421f597b3512bd4`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and the prior image digest were retained privately
for rollback.

The previous **2.7.1** process stopped on `SIGTERM` with **exit code 0** and no forced kill — a
graceful whole-application drain, consistent with the 2.4.1 clean-stop evidence. The auth-verified
preflight (`check:compose-env`) passed on the exact `docker-compose.yml` + `docker-compose.internal.yml`
render binding before the cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.0** / `5d26d348b4feef389448eb814d7bd67f73b2428e` |
| Live image | exact `sha256:0855d71c…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the payload above, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**. The
app created its private media quality cache at `/tmp/gaia-media-quality-cache` (`0700`) proving the
startup fix in the real installation.

Deployed packaged assets were compared byte-for-byte against Git rather than trusted from the image
tag. `/app/public/index.html` and
`/app/public/app/features/core/event-listeners.js` each matched the corresponding committed file
with identical SHA-256 digests, and both carry the condensation sensitivity slider markup and its
input wiring (`timelapse-condensation-threshold`, `timelapse-condensation-value`). Those `public/`
paths are unchanged between the deployed payload and current `master`, so the comparison is exact.
This is packaged-artifact evidence, **not** authenticated live rendering.

**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.1 publication, deployment, and verification — 2026-09-18

Release **2.8.1** bundles the post-2.8.0 media quality cache refinements merged into `master`:

- **PR #706:** Pre-creates `media-quality.sqlite3` with `0600` owner-only permissions and `O_NOFOLLOW` so SQLite derives matching modes for WAL/SHM siblings, and refuses non-0600 existing databases.
- **PR #709:** Implements automatic 2-year (730 days) retention pruning on batch writes (`putBatch`) and TTL expiration on read (`get`), bounding cache growth over long homelab deployment lifecycles.
- **PR #710:** Reserved version **2.8.1** at revision `a091028914739034fd8fb1f29cb77c036bdd8a9a`.

Both GHCR namespaces published the 2.8.1 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:97d8fa5d2371c7363299536dba226017c7921727f91d0f3d3aef31f3a20c4a0c` |
| linux/amd64 child | `sha256:a0df0dbbfca6fa3acc5612296dd5a6f5d1841cb028b2e65327fc3d258d29a346` |
| linux/arm64 child | `sha256:2ebcc567619900b3bfb9709eff6b4873fa8ebd0d769e7d39e1508495bffb5014` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`142,589,952` bytes, SHA-256
`77aca90dcbdbaf5a255a5db8f9660b059199e512e93a52db7ca38820c10439e7`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.0** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.1** / `a091028914739034fd8fb1f29cb77c036bdd8a9a` |
| Live image | exact `sha256:97d8fa5d…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.1 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.2 publication, deployment, and verification — 2026-09-18

Release **2.8.2** bundles the timelapse cross-fade, cache-aware telemetry, and regional sensitivity
ceiling features merged into `master` via PR #712 at revision `fe42e69af544488902e05b9da5495f318b937abd`,
bound by reservation PR #713:

- **Cinematic cross-fade toggle:** First-class toggle in Settings > Timelapse; proportional 70% hold + 30% dissolve interval splitting without duration inflation; encoded with `minterpolate=fps=${timelapseOutputFps}:mi_mode=blend:scd=none`.
- **Cache-aware progress telemetry:** Quality evaluation runner detects cached vs uncached frames in batch; progress immediately credits cached frames and displays live transparent status (`all X frames cached` or `X cached, scanning Y of Z new frames`).
- **Regional corner/bottom condensation:** `vision/timelapse_quality_metrics.py` evaluates `min(100, max(whole, bottom_third * 1.8, corners * 2.5))` to catch localized droplet pooling and lower glass fogging.
- **Sensitivity ceilings & 0% fix:** Sliders strictly map to quality thresholds where 100% demands pristine quality (blur floor up to 250, dark ceiling down to 15%, condensation ceiling down to 2.0%). `parseSlider` helper preserves 0% as true 0 without fallback coercion.
- **Cache profile bump:** Quality cache bumped to `profile_id: 'bounded-inter-area-1920-v2'` so rows measured before the regional condensation algorithm change miss cleanly.

Both GHCR namespaces published the 2.8.2 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:d91b0036427273ab0281e0b1463f4012dd18ba9b994d168de6ee7bbcac4474d2` |
| linux/amd64 child | `sha256:bc7bcfe29b1ac5c17baefe57e5b38800c51bf504fa652aca64ad36cdb9b1d99c` |
| linux/arm64 child | `sha256:0bdecd8f86f5cd7f4e4460070ef45535175ed4957b515abc256f4187547fc16b` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`142,880,768` bytes, SHA-256
`b89da4723d4f035c3159febe261aaf4aa4b9244c55ea48fe90d7aba8cbe00301`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.1** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.2** / `fe42e69af544488902e05b9da5495f318b937abd` |
| Live image | exact `sha256:d91b0036…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |
| Packaged assets | `/app/public/index.html` and `/app/public/app/features/core/event-listeners.js` carry the crossfade toggle and slider input wiring |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.2 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.3 publication, deployment, and verification — 2026-09-18

Release **2.8.3** bundles midday prime-window ranking, real-time FFmpeg encoding progress streaming,
and succinct microcopy enhancements merged into `master` via PR #715 at revision
`ad320d5db40dfc978f4c74c594afff4259b4905e`, bound by reservation PR #716:

- **Midday prime-window ranking for Daily Best:** Daytime candidate frames in the prime window
  (10:30–14:30 or midpoint of custom range) are strictly ranked ahead of morning/evening candidates,
  breaking ties with focus score. Eliminates artificial morning/evening mist droplet focus spikes
  (400+ vs ~280 for clean plants) that caused foggy frames to be systematically chosen.
- **Real-time FFmpeg progress streaming:** Passes `-progress pipe:1` to FFmpeg in `encodeFfmpegVideo`
  and parses `frame=N` lines from stdout, advancing `renderState.pct` across 40% to 95% with live
  frame counts (`Encoding video with FFmpeg (X of Y frames)…`), eliminating the frozen progress bar.
- **Succinct microcopy:** Tightened cross-fade, condensation filter, and downscale descriptions in
  `public/html/11-tab-settings-sensors-sighting-timelapse.html` to concise, high-signal phrasing.

Both GHCR namespaces published the 2.8.3 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:3c026c7de4d924ffb653f5fb933d06bd61d5cf9b3f66011798af9ed35fcf7b54` |
| linux/amd64 child | `sha256:2ed0c57a6766c62b5113e301224553105973164258262985e6caf90cd2ae1cc4` |
| linux/arm64 child | `sha256:ed7489eaa6ec15b07db9865e78b54dfb1fd2345ac7a07b629814ef296a3ed5ca` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`143,015,936` bytes, SHA-256
`8f6d46e6c6e88928c2d5d12630881560004b3f6e2c6544fc84fe250b613bda6c`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.2** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.3** / `ad320d5db40dfc978f4c74c594afff4259b4905e` |
| Live image | exact `sha256:3c026c7d…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |
| Packaged assets | `/app/public/index.html` verified for all three tightened microcopy strings |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.3 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.4 publication, deployment, and verification — 2026-09-18

Release **2.8.4** fixes the timelapse frame-quality regression delivered by the EX-09 quality work.
The regression was diagnosed against the live June–September archive and corrected in
`lib/services/timelapse.js`, `routes/timelapse.js`, `lib/timelapse-quality-runner.js`,
`lib/media-quality-cache.js`, and `vision/timelapse_quality_metrics.py`, merged into `master` via
PR #718 at revision `9e62e7bfc159c15bc1e0629c0f8b7b69a3c01318`, bound by reservation PR #719.

- **Root cause.** `condensation_pct` counted saturated specular pixels (`gray >= 245`), so it was
  blind to diffuse glass fog: fogged frames measured `~0.04%` while clear frames measured `~3%`.
  The default filter never excluded fog, the daily-best fallback selected the *foggiest* frame
  (lowest condensation), and high sensitivity excluded clean frames while keeping fog. Evening fog
  also passed the blur (`focus 59–131` vs floors `25`/`35`) and darkness (`12–19%`) gates, and
  monochrome IR night-vision frames passed every gate.
- **Fix.** Two new deterministic measurements on the bounded raster — `detail_score`
  (`mean(|Laplacian|)`) and `saturation_mean` (mean HSV saturation) — plus deterministic gates:
  monochrome IR (`saturation_mean < 8`) and fog (`detail_score < fogThreshold`) are excluded
  alongside darkness and blur. Daily Best now ranks by real clarity with a prime-window preference
  only among comparable-detail candidates, and a fully fogged day falls back to its highest-detail
  frame. Slider mappings were recalibrated to measured distributions, and the cache moved to
  profile `bounded-inter-area-1920-v3` with an idempotent in-place schema migration.
- **Acceptance evidence.** An end-to-end archive run through the real selection code
  (2026-09-10…18, 198 Cloud Forest frames, 18 fogged) included **0** fogged frames in All Photos
  and picked **0** fogged frames for Daily Best; all 9 days picked a clear frame (min
  `detail_score` 13.51).

Both GHCR namespaces published the 2.8.4 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:3ddabda01de9f7ab13eb151e3cfe6a85bb2da2c16091fa829a185877eebda956` |
| linux/amd64 child | `sha256:6d4e356d473d08f284d52def63c9650c08fa7dce41c44430806f0b47996b22e3` |
| linux/arm64 child | `sha256:db7d43dc5fecbd4e00e57edd73f705102fa4fbc7c8c50d1c5b18041685d0bbd9` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`143,175,680` bytes, SHA-256
`d62eb4ecec8e405f35fd76b54f7276d0c18dcd997d96c4d228306f52fa50d3e3`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.3** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.4** / `9e62e7bfc159c15bc1e0629c0f8b7b69a3c01318` |
| Live image | exact `sha256:3ddabda0…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |
| Cache schema | `media_frame_quality` carries `detail_score` and `saturation_mean`; profile `bounded-inter-area-1920-v3` |
| Deployed code | `/app/vision/timelapse_quality_metrics.py` and `/app/lib/services/timelapse.js` carry the new metrics, gates, and `frameQualifies` |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.4 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.5 publication, deployment, and verification — 2026-09-19

Release **2.8.5** fixes the second timelapse selection regression: fog still leaked at some
sensitivities and Daily Best was not the crispest frame of the day. Delivered through PR #721 at
revision `0079c83f312beb5965d4da6ee3a8302a269a1af4`, bound by reservation PR #722.

- **Darkness gate was a fog selector.** It used `underexposed_pixel_pct`, which fog *lowers*
  (haze brightens the frame). At 100% sensitivity only the fogged frames remained "daytime", the fog
  gate rejected them, and the fallback selected them. Reproduced with the real code: 100% settings
  picked the 08:00 fog frame on every sampled day; 50% picked the 18:30 fog on 07/16, 08/05, 09/14.
- **Fallback and nighttime paths bypassed quality** and could return fog directly.
- **Daily Best optimized time-of-day, not crispness.** The noon prime window plus a 90%-of-best rule
  picked a softer midday frame (07/16 picked 13:30 `detail 16.21` while 09:00 measured `17.51`).
- **Absolute fog floor missed medium haze** (07/08 18:30 measured `detail 6.05`).
- **Fix.** Daily Best now returns the **argmax `detail_score`** among qualifying frames with no time
  preference; the darkness gate is replaced by a fog-immune `brightness_mean` floor; an always-on
  relative guard (`detail_score < 0.45 * dayMaxDetail`) catches medium haze; and a day with no
  qualifying frame is **skipped** instead of filled with fog. Adds the `brightness_mean` measurement
  and moves the cache to `bounded-inter-area-1920-v4` with an in-place migration.

### Frame testing (archive replay through the real selection code)

Range 2026-06-01…09-19, **2,329 Cloud Forest frames**:

- **110/110 Daily Best picks are each day's crispest clear frame** — 0 fog, IR, dark, or soft picks,
  0 violations of the relative guard.
- All Photos excludes **184 fog** and **2 IR** frames.
- A 4K timelapse rendered from the new selection contains **0 fog-like frames** (minimum 480-scale
  detail `22.15` against a fog threshold of `< 15`; median `33.5`).
- Visually confirmed picks: 06/01 12:30, 07/16 09:00, and 08/05 09:00 are crisp and haze-free.

Both GHCR namespaces published the 2.8.5 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:3026bd5ad77ece0a5b7ea60f22ca791d27404cbcf5f59db003edb7545d1076eb` |
| linux/amd64 child | `sha256:8eb348098ce870f2410481a21d24f20f53fb0479b326882d54ee3a140cb409ba` |
| linux/arm64 child | `sha256:afe9b9af76890d6c1258f65f0d3c6a19dbfa44305a68190d2a753acaab5efa4a` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`143,654,912` bytes, SHA-256
`da79d67e446266c935093ab64423218b8deebb2a92a51f74cd90c8d21d3eda6a`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.4** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.5** / `0079c83f312beb5965d4da6ee3a8302a269a1af4` |
| Live image | exact `sha256:3026bd5a…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |
| Cache schema | `media_frame_quality` carries `brightness_mean`, `detail_score`, and `saturation_mean`; profile `bounded-inter-area-1920-v4` |
| Deployed code | metrics, gates, `dayMaxDetail` relative guard, and `resolveDarkFloor` present in the image |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.5 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Release 2.8.6 publication, deployment, and verification — 2026-09-19

Release **2.8.6** makes Daily Best completely zero-config and automatic, hiding filter controls in Daily
Best mode, and introduces explicit per-filter enablement switches for All Photos mode (darkness, blur,
condensation). Merged into `master` via PR #724 at revision `35c51d9fa5224ce9d7bb7fa16634f039465e8b01`,
bound by reservation PR #725:

- **Automatic Daily Best:** The filter controls panel (`#timelapse-threshold-controls`) is hidden when Daily
  Best is active, replaced by a clear descriptive notice (`#timelapse-auto-quality-note`). The server
  ignores all filter threshold inputs in `daily-best` mode, using internal validated constants
  (`DAILY_BEST_FOG_FLOOR = 7.5`, `DAILY_BEST_DARK_FLOOR = 30`, `IR_SATURATION_FLOOR = 8`,
  `DAILY_BEST_FOG_RELATIVE = 0.45`) to return the crispest clear frame (`argmax detail_score`) and skip days
  where no frame qualifies.
- **Explicit All Photos Controls:** Replaces the deprecated master toggle with three individual switches
  (`#timelapse-dark-enabled`, `#timelapse-blur-enabled`, `#timelapse-condensation-enabled`). When switched
  off, each slider is disabled (`disabled`, `aria-disabled="true"`, muted styling) and its gate is skipped.
  Disabling all three skips the quality scan entirely.
- **Review Resolutions:** Mode-aware render-status switch restoration (`render-status.js`) ensures Daily Best
  renders do not overwrite user switch states in All Photos mode; `/style-guide` and `DESIGN.md` are
  synchronized with the per-filter pattern within the 400-line ratchet; static markup carries `hidden` and
  accessibility attributes (`aria-describedby`, `aria-controls`); boundary tests pin inclusive gate edges.

Both GHCR namespaces published the 2.8.6 multi-architecture payload with SBOM/provenance:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:80e2a93abd4dbf5c710efe5cfcf1df92c9451f57fc4a069d444207f5ec277237` |
| linux/amd64 child | `sha256:0a4f3bd97069616a00fc9e48eb95dc454fc62071088c34f55554b5c1eb6e3dc0` |
| linux/arm64 child | `sha256:62a2731129e68e6797d789b74267e295b5dffa89131c824fdf8391b9e07ceeee` |

Fresh protected pre-cutover backup evidence was captured from inside the running container using a
read-only SQLite online backup, then copied to a private `0700`/`0600` host directory:
`143,822,848` bytes, SHA-256
`b91f185a6a719ee7b6ea925d0b051c663b7e61f9ed114af75231042fcc22e1de`, `PRAGMA integrity_check` **ok**,
**0** foreign-key violations. The previous `.env` and image digest were retained privately for rollback.

The previous **2.8.5** process stopped on `SIGTERM` with **exit code 0** and no forced kill. The auth-verified
preflight (`check:compose-env`) passed on the exact Compose render binding before cutover.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.8.6** / `35c51d9fa5224ce9d7bb7fa16634f039465e8b01` |
| Live image | exact `sha256:80e2a93a…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| Old-process stop | `SIGTERM` → exit **0**, no forced stop or automatic data restore |
| Data restore | none performed; no schema bump, migration, or observation rewrite |
| Cache DB permissions | `/tmp/gaia-media-quality-cache/media-quality.sqlite3` (`-rw-------`), `-shm` (`-rw-------`), `-wal` (`-rw-------`) all verified `0600` |
| Cache schema | `media_frame_quality` carries `brightness_mean`, `detail_score`, and `saturation_mean`; profile `bounded-inter-area-1920-v4` |
| Deployed code | `DAILY_BEST_FOG_FLOOR`, `timelapse-dark-enabled`, and `timelapse-auto-quality-note` present in the image |

Bounded read-only postchecks confirmed `/api/version` returned **200** with the 2.8.6 payload, and
unauthenticated Overview, Timeline and sensor-trends requests each failed closed with **401**.
**Authenticated live UI was not exercised**; no live care writes, hardware changes or Restore
operations were performed.

## Retained-UI audit (#593) activation and initial scope — 2026-09-19

On **2026-09-19**, the user authorized activation of the **Retained-UI audit**
(issue #593), the prerequisite audit dependency
gating final **EX-11 release readiness**.

The audit evaluates all shipped user-facing surfaces against `DESIGN.md`, `/style-guide`,
feature-specific UI contracts, and representative real-data/Arcadia states:

- **Scope & Matrix:** Covers eight primary surface groups (Shell & Navigation, Overview, Timeline,
  Uploads, Trends, Settings across 6 subpages, Modals & System Dialogs, and Cross-Cutting Edge States)
  evaluated across five standardized viewports (Desktop `1440×900`, Tablet `768×1024`, Mobile Standard
  `390×844`, Mobile Narrow `320×900`, Short Landscape `844×390`) and four interaction conditions
  (keyboard focus, reduced motion, 200% zoom, and >=44px touch targets).
- **Audit Findings Record:** Sibling document [`docs/projects/ecdysis-retained-ui-audit.md`](ecdysis-retained-ui-audit.md)
  tracks the audit matrix, categorized findings inventory, and remediation roadmap.
- **Initial Finding (R1):** Live verification surfaced `FINDING-001` (active timelapse rendering leaves
  controls editable and lacks an abort mechanism). This is scheduled as the first remediation slice
  (**Slice R1**), locking all render inputs and providing a confirm-dialog cancel affordance.
- **Execution Strategy:** The Phase 1 audit sweep runs first across all eight surface groups to produce
  the consolidated findings inventory, followed by a human visual review checkpoint. Remediation PRs
  will merge to `master`; release reservation, publication, and deployment remain separately authorized.

### Remaining follow-ups

1. **Authenticated live UI verified:** On 2026-09-19, authenticated live UI verification confirmed
   the timelapse fog/condensation slider and retained timelapse flows in production.
2. **Keeper feedback incorporated into #593 audit:** Live testing revealed that active timelapse
   rendering leaves all settings controls interactive and lacks an abort affordance. This has been
   recorded as pre-audit finding `FINDING-001` in [`docs/projects/ecdysis-retained-ui-audit.md`](ecdysis-retained-ui-audit.md)
   and scheduled as the first remediation slice (**Slice R1**).

## Retained-UI audit remediation slices — 2026-09-19

Following the Phase 1 audit sweep (PR #728, `3a92d4e1`) and its 21 classified findings, remediation
proceeds in reviewable slices that merge to `master`:

- **Slice R1** (PR #729, `3719c649`): timelapse generation control lock and confirm-dialog cancel.
- **Slice R2** (PR #730, `38e8b567`): modal focus trapping, Escape dismiss, and short-landscape scroll
  containment across the onboarding wizard, Overview Data Report modal, lightbox, caretaker log, and
  resident lifecycle modal.
- **Slice R3** (PR #731, `ae8eccf3`): scoped `>=44px` touch-target sizing for dismiss buttons, settings
  chips, range sliders, checkbox rows, compact selects, and small buttons, with geometry assertions in
  `tests/smoke/sensor-assignment-spacing.spec.js`.
- **Slice R4a** (PR #732, `e2785aef`): visual and token hygiene (`--forest-light` for the emerald fallback,
  spacing/layout literals tokenized), destructive/report button variants, and canonical trends toggle copy.
- **Slice R4b** (PR #733, `79203caf`): `hidden` attribute with `.hidden` JS toggles, delegated
  `[data-schedule-add]` listeners replacing inline `onclick`, and `data-collapsible="false"` on the
  residents section.
- **Slice R5** (PR #734, `926b5705`): the Timeline drag-and-drop upload dropzone (`FINDING-009`) with a
  shared file-list upload path, keyboard activation, and a non-image skip message.
- **Slice R4c** (PR #735, `a4d7888b`): orphaned uploads-gallery dead code removed and non-upload CSS
  rules co-located into the settings, onboarding, and new `24-settings-support.css` partials.

The retained-UI audit is complete: all 21 findings are dispositioned (17 resolved across Slices
R1–R5, 4 recorded as intentionally compliant), every slice merged to `master` with the full
39-command gate passing, and the audit tracker
[`docs/projects/ecdysis-retained-ui-audit.md`](ecdysis-retained-ui-audit.md) carries the final ledger.
The next step is **EX-11 integrated candidate verification**; release reservation, publication, and
deployment remain separately authorized.

## Release 2.9.0 reservation — 2026-09-20

On **2026-09-20** the owner authorized cutting and deploying a pre-3.0 release of the retained-UI
audit work and then executing the structural/budget audit **#594**. Release **2.9.0** was reserved in
`release-ledger.jsonl` at revision `cddcac8230b8b406fdacdc5299c0679b3f631d26` (the audit closeout
payload), shipping audit Slices R1–R5 and R4a/R4b/R4c.

**Deferred and recorded as residual risk:** formal **EX-11 / #635** integrated candidate verification
and **#594** near-budget splits are not part of 2.9.0. #594 executes after this release and precedes an
official **3.0** release.

### Release 2.9.0 publication, deployment, and verification — 2026-09-20

Reservation PR #737 merged as `710ff42d`. Both GHCR namespaces published the 2.9.0 multi-architecture
payload (SBOM/provenance) and the published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:f38604c1c91a1c177f12a0d497d7f583e9e152619897cf4f9580c04dd9f3ff02` |
| linux/amd64 child | `sha256:3abdd2081230ee582a81e40853f29a1b2185c7919b1195146800eae0941411f3` |
| linux/arm64 child | `sha256:c77f4a60c57ae9147ee9732b957450b4d9116bf056901d1334bef4fe47504e1a` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF` to the new gaia digest. The previous `.env` was
retained privately (mode 0600) for rollback; the internal-mode `check:compose-env` preflight passed on
the exact `docker-compose.yml` + `docker-compose.internal.yml` render binding
`a2c33089970f8924a69238f5c438740e28a09ad0dd5a9615f7f0d710beed9668`. The app container was recreated
with `--no-deps --no-build --force-recreate app`; no build, Compose down, volume operation, migration,
schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.9.0** / `cddcac8230b8b406fdacdc5299c0679b3f631d26` |
| Live image | exact `sha256:f38604c1…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"2.9.0","revision":"cddcac82…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup (Local Auth storage ready; backend listening on 3003) |
| Rollback | repin `.env` to `sha256:80e2a93a…` (2.8.6) and recreate |

**Authenticated live UI was not exercised**; no live care writes, hardware changes, or Restore
operations were performed. The owner performs manual Q&A against this deployment.

### Release 2.9.1 reservation — 2026-09-20

Release **2.9.1** was reserved in `release-ledger.jsonl` at revision
`c34cf21db3452788a65c7177673075db7517577b`, shipping the **#594** near-budget audit work:

- `scripts/audit-near-budget.js` inventory command + `docs/agent/near-budget-audit.md` report/cadence (#739).
- Split the three highest-risk test suites into ≤800-line files (#740; 163 tests preserved).
- Extracted `renderSensorTrendCharts` helpers (#742; 117 → 42 self-lines).
- Remaining broad/risky hotspots tracked in issue **#741**.

**Deferred and recorded as residual risk:** formal **EX-11 / #635** integrated candidate verification
remains outstanding and precedes an official **3.0** release.

#### Release 2.9.1 publication, deployment, and verification — 2026-09-20

Reservation PR #743 merged as `e862faff`. Both GHCR namespaces published the 2.9.1 multi-architecture
payload (SBOM/provenance) and the published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:2279838eba99a4c2ff8d326738f6d5f859a0b0061aa9f32e7ccfee00fb21ce64` |
| linux/amd64 child | `sha256:3ee8f46352f2a67bb53e6770ac56420b8ad544f8e193a0d414498af2f2d695f6` |
| linux/arm64 child | `sha256:14bab59c9a8c31a1a8424a954ee56e5aa55f7e1d32f3c6c3d5aa7f523be386bf` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF`. The previous `.env` was retained privately
(mode 0600) for rollback; the internal-mode `check:compose-env` preflight passed on render binding
`5e8b5423d6755a3f98d25a5f2c154151be73fcee5478100eef5685fa55414e98`. The app container was recreated
with `--no-deps --no-build --force-recreate app`; no build, Compose down, volume operation, migration,
schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.9.1** / `c34cf21db3452788a65c7177673075db7517577b` |
| Live image | exact `sha256:2279838e…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"2.9.1","revision":"c34cf21d…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup |
| Rollback | repin `.env` to the 2.9.0 digest and recreate |

**Authenticated live UI was not exercised**; the owner performs manual Q&A against this deployment.

### Release 2.9.2 budget and dead-CSS follow-up — 2026-09-21

Following the #741 / #594 hotspot splits, frontend bundle budgets and dead CSS were audited and aligned with policy:

- **Dead-CSS reduction**: Purged unreferenced gallery cards, unused detection-overlay layer descendants, and retired confirmation selectors across `public/css/07-uploads-gallery.css`, `public/css/06-observations-timeline.css`, and `public/css/08-overlays-toast-sighting.css`. Compiled CSS dropped from 167,606 to 158,178 bytes with zero visual regression across all 42 Playwright visual tests and 97 smoke tests.
- **Bundle ceilings adjusted to policy**:
  - `bundled CSS`: Lowered from 176,800 to **174,080** bytes (170 KiB, the exact policy KiB boundary for measured 158,178 + 10% = 173,995.8 B), enforcing the material reduction rule rather than retaining obsolete slack.
  - `main app JS chunk`: Adjusted to **446,464** bytes (436 KiB, the policy KiB boundary for measured 405,108 + 10%) accommodating legitimate 2.9.2 product additions (audit telemetry, dropzone, restore recovery).
  - `vendored Chart.js runtime`: Reverted to **229,376** bytes (224 KiB). The upstream asset is hash-pinned at 208,522 bytes and does not change; its budget ceiling remains at the recorded policy boundary without artificial expansion.

### Release 2.9.2 reservation — 2026-09-21

Release **2.9.2** was reserved in `release-ledger.jsonl` at revision
`ff10df0dfd064bfad54046fe7e89ecd106444312`, shipping the owner's Q&A fixes plus the full **#741** work:

- **U1**: the Timeline upload dropzone is the single upload affordance (removed the redundant Upload Photo button); progress announced via a live region.
- **U2**: timelapse `Cancel generation` aligned full-width with the action stack.
- **#741 (all)**: function extractions, source-file splits (`settings/sensors.js`, `lib/restore-job-routes.js`, backend/frontend services), 30 test-file splits, 8 Python splits (with a flat/script import-wiring fix), dead-CSS removal (−9,428 bytes), policy-aligned bundle ceilings, and Tier-2 doc relocation.

Inventory after #741: **0 file, 0 function, 0 bundle hotspots**; the 4 Tier-2 docs remain at their shrink-only ratchet (monitored signals, not defects).

**Deferred and recorded as residual risk:** formal **EX-11 / #635** integrated candidate verification remains outstanding and precedes an official **3.0** release. Publication and app-only deployment of 2.9.2 follow the reservation merge.

#### Release 2.9.2 publication, deployment, and verification — 2026-09-21

Reservation PR #756 merged as `14f4ead1`. Both GHCR namespaces published the 2.9.2 multi-architecture payload (SBOM/provenance) and the published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:bd0731d8e1c9681ade3178b1d75036a1284db7e9b82838d10da8dc091c7c4689` |
| linux/amd64 child | `sha256:2bdc0010d1b5e8543337867c9921c3dbde78eb21497a82d72fb3796a52e0e246` |
| linux/arm64 child | `sha256:e9d7a2e8373ed6dbeb334715d171248df0fc75528b1531f21bf8a143344dc6cc` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF`; the previous `.env` was retained privately (mode 0600) for rollback. The internal-mode `check:compose-env` preflight passed on render binding `cc44c5698db3967d8f20f63a8869068606b6ebf4ad13043b5af13ae213fdbacc`. The app container was recreated with `--no-deps --no-build --force-recreate app`; no build, Compose down, volume operation, migration, schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **2.9.2** / `ff10df0dfd064bfad54046fe7e89ecd106444312` |
| Live image | exact `sha256:bd0731d8…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"2.9.2","revision":"ff10df0d…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup |
| Rollback | repin `.env` to the 2.9.1 digest (`sha256:2279838e…`) and recreate |

**Authenticated live UI was not exercised**; the owner performs manual Q&A against this deployment.

### Release 3.0.0 reservation — 2026-09-21

On **2026-09-21** the owner passed Q&A on 2.9.2 and authorized the official **Gaia 3.0.0** release.
Release **3.0.0** was reserved in `release-ledger.jsonl` at revision
`e8843d1ed300b92bd3cfc2ae56b1a6eef0d239a0` — the complete Project Ecdysis state: all feature
milestones (EX-01–EX-12), the retained-UI audit (#593), the full #741 near-budget work, the owner Q&A
UI fixes (U1/U2), and the four-oracle review action items.

Four independent oracle reviews (two goals × two lenses) of 2.9.2 found **no must-fix defects**; the
reconciled action items were applied (#758) and #741 was closed.

**Deferred and recorded as residual risk:** formal **EX-11 / #635** integrated candidate verification
(upgrade/rollback scenarios, retired-job/route checks, #594 post-removal measurements) was **not
executed** before this release; the owner explicitly authorized publishing 3.0.0 based on the
completed audits, four-oracle reviews, and passed Q&A. The owner also deploys the sensor changes to
the Pi separately. Publication and app-only deployment of 3.0.0 follow the reservation merge.

#### Release 3.0.0 publication, deployment, and verification — 2026-09-21

Reservation PR #759 merged as `8fbc7b59`. Both GHCR namespaces published the 3.0.0 multi-architecture
payload (SBOM/provenance) and the published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:8a8173a787df5ce3d2ba5970ef1f878c89087f05cdcdf941cfeb85bd50ca42ce` |
| linux/amd64 child | `sha256:8477bf77ad35b41d396c5c76ff2950d0f940f7dfe8b7a3143c7e8fc34c0976f1` |
| linux/arm64 child | `sha256:4b6e9031646a8981bda190bc1771ceafd95855ea7fe12a4de8dd871fc67f8450` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF`; the previous `.env` was retained privately
(mode 0600) for rollback. The internal-mode `check:compose-env` preflight passed on render binding
`dad06cc52610f2ac2cedcb61afda9121c4f968efb67e4a66c0dd0c4b0d14fa14`. The app container was recreated
with `--no-deps --no-build --force-recreate app`; no build, Compose down, volume operation, migration,
schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **3.0.0** / `e8843d1ed300b92bd3cfc2ae56b1a6eef0d239a0` |
| Live image | exact `sha256:8a8173a7…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"3.0.0","revision":"e8843d1e…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup |
| Rollback | repin `.env` to the 2.9.2 digest (`sha256:bd0731d8…`) and recreate |

**Authenticated live UI was not exercised in this deployment step**; the owner passed Q&A on 2.9.2
and authorized 3.0.0. **The sensor changes are deployed to the Pi by the owner separately** (the
hardened `deploy-to-pi.sh` stops services, copies atomically-ordered modules, runs an import smoke
check, then restarts).

## EX-11 integrated verification — 2026-09-21

Two independent oracle lanes verified the integrated candidate (evidence at revision `cf8a7a2c`; the
subsequent `#763` audit/`.dockerignore`/doc changes are non-behavioral). Both lanes: **PASS**, with the
limits below recorded.

### Lane A — retired surface, upgrade/rollback, #594 measurements

- **Retired-surface sweep — PASS.** `check:deadcode` 0 findings; `check:architecture` passed;
  `check:observation-writes` passed. EX-01 (`aa618741`) deleted 354 paths (`catch_up.js`,
  `scripts/daily_report.py` + `daily_report_pkg/*`, `routes/{oracle,reports,status,feedback,trends,safety,vision-*}.js`,
  `lib/llm/oracle*`, `lib/llm/providers/*`, `lib/services/oracle.js`, …); no current source requires any
  deleted module; no `/api/analyze`; provider names persist only as metadata/redaction. Jobs are only
  sensor-history sync + demo sweep (`lib/schedulers.js`). Focused retirement/rollback suites pass
  (5 suites / 36 tests).
- **Upgrade/rollback — PASS.** Synthetic old workspaces: a format-2 install starts (`appDataFormatVersion:2`)
  and reads old registry/archive/observations fail-soft (blank + unparseable lines skipped); archive
  download byte-identical; startup hash diff shows only a manifest backfill; pre-format-2 installs fail
  closed (`SUPERVISED_MIGRATION_REQUIRED`) with no rewrite. **Rollback proven dynamically:** the previous
  2.9.2 image (`ff10df0d`) starts on the 3.0.0-written workspace, reads all data, and leaves zero file
  changes; `ff10df0d..4e9ace3d` has no schema/format/migration/dependency changes.
- **#594 post-removal measurements — PASS.** Inventory 0 files / 0 functions / 0 bundles; the recorded
  #594 deltas (main JS 564,095→320,508 B; CSS 165,958→140,948 B; direct runtime deps 14→13; build
  1.570516→1.301208 s) remain valid. No controlled test-time or production-install timing is claimed.

### Lane B — cross-cutting behavior, data preservation, accessibility

- **Cross-cutting behavior — PASS.** jest 33 suites / 944 tests, vitest 132 files / 1651 tests, arcadia
  20 suites / 295 tests, smoke 97/97, visual 27/27, arcadia/evergreen browser+visual all pass — covering
  all-enclosure Overview, source-filterable Timeline + uploads, sensor rename incl. A→B→C→B→A revert,
  resident weights, selectable Data Report (≤366 days), Bioactive defaults (missing=on, new=false),
  timelapse quality/Daily Best, and offline/capability-off.
- **Data preservation — PASS.** `*-observations.jsonl` writes only via `lib/observation-log-store.js`
  (allowlist gate); appends are O_APPEND+fsync; rewrites are atomic and preserve blank / non-UTF-8 /
  malformed lines byte-for-byte (proven by `observation-log-store`, `services-registry-observations`,
  `observation-services-coverage`, `backup-export-line-filter`, `restore-apply` tests).
- **Accessibility — PASS with gaps.** Keyboard focus/trap/Escape and touch ≥44px (R3-scoped controls)
  verified; 200% text-scaling verified for Timeline + weight dialog only; reduced-motion verified for
  splash/reveal/dropzone/tray/trends spinner (Chart.js trend animation, toasts, timelapse progress
  ungated); contrast ≥4.5 measured.

### Residual limits (recorded)

Synthetic fixtures (not a real backup restore); no authenticated live UI in these lanes; no
screen-reader/axe audit; no true browser-zoom or coarse-pointer emulation; no network-offline E2E;
sensor-name revert and new-enclosure Bioactive default verified at service/domain level, not browser
level; upgrade diagnostics for a missing marker state dir surface as a raw ENOENT (fail-closed, but
low-signal logging). The Lane A "dead branch" cleanups (dead `/api/oracle` scope exemption, oracle
dataset branches, `catch_up.js` scan globs) were **not** removed because `DESIGN.md:130` and the
`check-observation-writes`/`form-validation` tests still depend on them — recorded as a follow-up.

**EX-11 verdict: PASS** — the integrated candidate satisfies the retained keeper workflows, deletion
boundaries, upgrade/rollback compatibility, and data-integrity invariants, with the limits above
explicitly retained. #635 and #624 are closed on this evidence.

### Release 3.0.1 reservation — 2026-09-21

Release **3.0.1** was reserved in `release-ledger.jsonl` at revision
`992321c07d511b37b337f1942351271cae5f6e15`, shipping the post-3.0.0 review follow-ups:

- **C4** — the hidden file-input `change` handler now shares the dropzone's busy guard (concurrent
  batches ignored; the idle label is restored by its own batch).
- **C5** — `lib/sensor-assignment-domain.js` split (799 → 762 lines) via
  `lib/sensor-assignment-domain-queries.js`.
- **C6** — Python monkeypatch contract fixed **test-side**; `sensors/sensor_daemon*.py` unchanged.
- **C7** — `scripts/audit-near-budget.js` surfaces unreadable tracked files as hotspots.
- Audit function hotspot extracted (`collectFileHotspots` 104 → ~30 self-lines); `.dockerignore` now
  excludes `__pycache__/`; the audit doc command reference was corrected.

**No Pi sensor redeploy is required** for this release: `git diff e8843d1e..HEAD -- sensors/sensor_daemon*.py`
is empty, and the only `sensors/` change is a test file. Publication and app-only deployment follow the
reservation merge.

#### Release 3.0.1 publication, deployment, and verification — 2026-09-21

Reservation PR #765 merged as `19a1622b`. Both GHCR namespaces published the 3.0.1 multi-architecture
payload (SBOM/provenance) and the published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:60ce79375918678e1a1a898900b533fd83bdb062171066035dc2568b7504de99` |
| linux/amd64 child | `sha256:cdd252ddbb27d59f300ba0001a53d11f86719c2d9ed11f399d90a9860a2b85e9` |
| linux/arm64 child | `sha256:91d863d6c945ade44df47dbcb6b2370bdd3d25000902aa2a24ad130f8a324156` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF`; the previous `.env` was retained privately
(mode 0600) for rollback. The internal-mode `check:compose-env` preflight passed on render binding
`a32519d95940a242a100d3930409a559d473d689aad738b260b004451c523e14`. The app container was recreated
with `--no-deps --no-build --force-recreate app`; no build, Compose down, volume operation, migration,
schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **3.0.1** / `992321c07d511b37b337f1942351271cae5f6e15` |
| Live image | exact `sha256:60ce7937…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"3.0.1","revision":"992321c0…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup |
| Rollback | repin `.env` to the 3.0.0 digest (`sha256:8a8173a7…`) and recreate |

**No Pi sensor redeploy was performed or required** (no `sensors/sensor_daemon*.py` change since the
3.0.0 payload).

### Release 3.0.2 reservation — 2026-09-22

Release **3.0.2** was reserved in `release-ledger.jsonl` at revision
`c79b7ea6fd9e77c638af2fd37c9ca1989a6b8ee7` — the post-3.0.1 follow-up that removed the retired
Oracle/AI residue tracked by issue #767 (merged as PR #769). Reservation PR #770 merged as
`5552976009adca639e0b6145ef95c0e417ac5a00`. No schema, format, migration, or dependency change.

#### Release 3.0.2 publication, deployment, and verification — 2026-09-22

Both GHCR namespaces published the 3.0.2 multi-architecture payload (SBOM/provenance) and the
published-metadata verification passed:

| Identity | Digest |
| --- | --- |
| Shared index / live target | `sha256:09824c31e064a82ebc976592da0a4accd6a08703f2f5002dfa889bea0eb5adf5` |
| linux/amd64 child | `sha256:aca8ac6b64a98f3bdf03f1a13acd2e0679661f8d7319c80e5f9ab902e2cae014` |
| linux/arm64 child | `sha256:0176149a71c115c4fe4243fa0e48de397a2f1f18ad204a756965a000873a1701` |

App-only deployment repinned only `TERRARIUM_IMAGE_REF` to the new gaia digest; the previous `.env`
was retained privately (mode 0600) for rollback. The internal-mode `check:compose-env` preflight
passed on render binding `32d8859fbfbb8966622a65f3403c64b783b32ffdfdaa60533f8ba9958748f65e`. The app
container was recreated with `--no-deps --no-build --force-recreate app`; no build, Compose down,
volume operation, migration, schema/data rewrite, or sensor mutation occurred.

| Deployment evidence | Recorded result |
| --- | --- |
| Live version | **3.0.2** / `c79b7ea6fd9e77c638af2fd37c9ca1989a6b8ee7` |
| Live image | exact `sha256:09824c31…` index digest |
| Health | healthy, **zero restarts** |
| Runtime identity | UID/GID **10001:10001**, app-data format **2**, **nine mounts**, network MTU **1280** |
| `/api/version` | HTTP **200**, `{"version":"3.0.2","revision":"c79b7ea6…","appDataFormatVersion":2}` |
| Fail-closed | `/api/overview` **401**, `/` **302** (Local Auth enabled) |
| Logs | clean startup (Local Auth storage ready; backend listening on 3003) |
| Rollback | repin `.env` to the 3.0.1 digest (`sha256:60ce7937…`) and recreate |

**No Pi sensor redeploy was performed or required** (no `sensors/sensor_daemon*.py` change between
`992321c0` and `c79b7ea6`).
