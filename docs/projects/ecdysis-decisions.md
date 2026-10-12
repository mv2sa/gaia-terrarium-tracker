# Ecdysis decision ledger

This is the compact, exhaustive planning record for the 100-decision interview sourced from
issue #595. It is a sibling to the [Project Ecdysis tracker](project-ecdysis.md), not a current feature
contract. The original interview alone neither authorizes implementation nor reserves a release.
Later explicit owner overrides are recorded separately below; they are not delivery evidence.

## Reading the ledger

- **Keep** retains the capability in the proposed future scope.
- **Remove** retires it from the proposed active product surface.
- **Refine** retains a narrower or changed form stated in the row.
- **Superseded** replaces the earlier interview choice with the later stated choice.
- **Conditional removal** applies only to the named retired path and preserves the named path.
- The reason column reproduces only reasons supplied in the interview. **Not supplied** means no
  rationale has been inferred.
- The [revisit outcomes](#revisit-outcomes-and-overrides) override ambiguous shorthand in the
  numbered rows.

## Decisions 1–13: environment and charts

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 1 | Current temperature | Keep. | It is the most valuable data. |
| 2 | Current humidity | Keep. | Not supplied. |
| 3 | Temperature history | Keep. | Not supplied. |
| 4 | Humidity history | Keep. | Not supplied. |
| 5 | Target bands | Keep. | Not supplied. |
| 6 | Out-of-target duration | Keep. | Not supplied. |
| 7 | Temperature gradient | Keep. | Not supplied. |
| 8 | Humidity spread | Keep. | Not supplied. |
| 9 | Room comparison | Keep. | Not supplied. |
| 10 | Stale readings and gaps | Keep. | Not supplied. |
| 11 | Period comparison | Keep. | Not supplied. |
| 12 | Schedule overlays | Keep. | Not supplied. |
| 13 | Caretaker chart markers | Remove. | They are unused. |

## Decisions 14–34: camera, images, and automated analysis

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 14 | Camera capture | Keep. | Not supplied. |
| 15 | Image history | Keep. | Not supplied. |
| 16 | Analyze Latest | Remove. | The analysis is not useful. |
| 17 | Automatic AI photo analysis | Remove. | Not supplied. |
| 18 | Last sighting | Remove. | It is unreliable. |
| 19 | Automatic sighting | Remove. | Not supplied. |
| 20 | Sighting confirmation queue | Remove. | Not supplied. |
| 21 | Photo identity | Remove. | Not supplied. |
| 22 | Resident sighting and activity history | Remove. | Not supplied. |
| 23 | Mind Eye changes | Remove. | They do not lead to a useful decision. |
| 24 | Plant trend | Refine: track visible growth or loss, not plant health. | Not supplied. |
| 25 | Visual wetness | Refine: track drying after misting. | Not supplied. |
| 26 | Activity scores | Remove. | Not supplied. |
| 27 | Insect analysis | Remove. | Not supplied. |
| 28 | Concern detection | Remove. | Not supplied. |
| 29 | Analysis overlays | Remove. | Not supplied. |
| 30 | Uploads | Keep and consolidate into the unified timeline. | Not supplied. |
| 31 | Upload AI | Remove. | Not supplied. |
| 32 | Photo awards | Remove. | Not supplied. |
| 33 | Report photos | Remove. | Not supplied. |
| 34 | Timelapse | Keep only the FTP-backed path. | Not supplied. |

## Decisions 35–48: care and enclosure setup

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 35 | Free-text caretaker notes | Keep. | Not supplied. |
| 36 | Caretaker checkboxes | Remove. | Not supplied. |
| 37 | Resident roster | Refine: provide individual care history, including weights. | Not supplied. |
| 38 | Resident lifecycle | Keep. | Not supplied. |
| 39 | Manual care profiles | Keep. | Not supplied. |
| 40 | AI care draft | Remove. | Not supplied. |
| 41 | Target reconciliation | Remove. | Not supplied. |
| 42 | Direct targets | Keep. | Not supplied. |
| 43 | Lighting setup | Keep. | Not supplied. |
| 44 | Mist and fog setup | Keep. | Not supplied. |
| 45 | Fan setup | Keep. | Not supplied. |
| 46 | Plant inventory | Refine: keep it as a list. | Not supplied. |
| 47 | Substrate | Keep. | Not supplied. |
| 48 | Cleanup crew | Keep. | Not supplied. |

## Decisions 49–61: reports and AI configuration

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 49 | Daily reports | Remove. | They are not read. |
| 50 | Weekly reports | Remove. | Not supplied. |
| 51 | Monthly reports | Remove. | Not supplied. |
| 52 | Quarterly reports | Remove and replace with downloadable evidence covering a selected period of up to one year. | Not supplied. |
| 53 | Yearly reports | Remove. | Not supplied. |
| 54 | Seasonal diagnostic | Remove; external AI remains the user's choice. | External AI is the user's choice. |
| 55 | Report compilation | Remove. | Not supplied. |
| 56 | Editing generated reports | Remove. | Not supplied. |
| 57 | Regenerating reports | Remove. | Not supplied. |
| 58 | Report archive | Remove from the main UI. | Not supplied. |
| 59 | Download section choices | Superseded: offer individual choices and remember preferences instead of the original standard download without checkboxes. | Not supplied. |
| 60 | Oracle settings | Remove. | Not supplied. |
| 61 | AI instructions | Remove. | Not supplied. |

## Decisions 62–84: sensors, support, and access

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 62 | Sensor assignment | Keep. | Not supplied. |
| 63 | Sensor scan | Keep. | Not supplied. |
| 64 | Sensor rename | Refine: support prior names; first verify the owner-reported current blockage. | The owner reports that the current flow is blocked; the report is not yet verified. |
| 65 | Sensor purpose | Keep. | Not supplied. |
| 66 | Sensor calibration | Keep. | Not supplied. |
| 67 | Sensor connection changes | Keep. | Not supplied. |
| 68 | Sensor reassignment | Keep. | Not supplied. |
| 69 | Remove sensor assignment | Keep. | Not supplied. |
| 70 | Setup validation | Refine to reduce clutter. | Less clutter. |
| 71 | Camera prefix | Keep. | Not supplied. |
| 72 | Backup | Keep. | Not supplied. |
| 73 | Restore preview | Keep. | Not supplied. |
| 74 | Restore | Keep. | Not supplied. |
| 75 | Support bundle | Keep. | Not supplied. |
| 76 | Onboarding | Keep. | Not supplied. |
| 77 | Checklist | Keep. | Not supplied. |
| 78 | Demo | Keep. | Not supplied. |
| 79 | Privacy explanation | Refine: make it short and clear. | Not supplied. |
| 80 | AI consent | Remove after AI processing is retired. | Not supplied. |
| 81 | Authentication | Keep. | Not supplied. |
| 82 | Account administration | Keep. | Not supplied. |
| 83 | Account recovery | Keep. | Not supplied. |
| 84 | Passkeys | Keep gated; activation is not authorized. | Not supplied. |

## Decisions 85–100: enclosure navigation and timelapse controls

| # | Capability | Recorded outcome or refinement | Supplied reason |
| ---: | --- | --- | --- |
| 85 | Enclosure switcher | Refine so the active enclosure is clearer. | Not supplied. |
| 86 | Add enclosure | Keep. | Not supplied. |
| 87 | Remove enclosure | Keep with safeguards; deletion of enclosure data is not authorized. | Not supplied. |
| 88 | Force Recheck | Conditional removal: remove AI/report rechecks only; preserve intake and recovery rechecks. | Not supplied. |
| 89 | Blur and dark filtering | Refine into separate 0–100 sliders; higher values exclude more; default to slightly more exclusions than today. | Not supplied. |
| 90 | Image downscaling | Keep. | Not supplied. |
| 91 | Daily-best image | Refine to local image-quality selection only, with no AI or sighting inference. | Not supplied. |
| 92 | Timelapse dates | Keep and investigate a suspected historical cutoff without assuming a bug. | The owner suspects a historical cutoff, but no bug is confirmed. |
| 93 | Daily time filter | Keep. | Not supplied. |
| 94 | Video retention | Refine: browse previous generated videos and delete a generated video only; preserve every original. | Not supplied. |
| 95 | FFmpeg export | Refine to make external use easier. | Easier external use. |
| 96 | Baseline export | Remove. | Not supplied. |
| 97 | Themes | Keep. | Not supplied. |
| 98 | Icons | Keep. | Not supplied. |
| 99 | Units | Keep. | Not supplied. |
| 100 | Edit generated observation | Remove. | Not supplied. |

## Revisit outcomes and overrides

These refinements record the controlling interpretation at the original planning checkpoint.
The explicit 2.4.0 overrides below supersede only their named constraints; neither section alone
claims delivery.

| Area | Controlling planning outcome |
| --- | --- |
| Overview | Show all enclosures' readings and each latest camera thumbnail, with reading freshness and thumbnail freshness represented separately. |
| Unified timeline | Bring camera entries, manual entries, and notes into one timeline with independent filters; retain full originals. |
| Resident weights | Record weights manually per resident with date and time, decimal grams, and an optional note; provide a graph and an accessible table. Corrections are append-only amendments with provenance. Preserve enclosure/resident isolation and include the data in backups and export. This is only a bounded child of #597; special-needs tracking, medications, reminders, correlations, and a new unit UI remain outside Ecdysis, and #597 stays open. |
| Plant and wetness evidence | Any investigation is local-only and evidence-first for visible plant growth/loss and drying after misting. Evaluate lighting, weather, condensation, camera changes, and varied enclosures. Unreliable results must be unavailable rather than scored. This work is independent of Bioactive setup and may be retired if useful reliability cannot be demonstrated; the investigation does not guarantee implementation. |
| Bioactive setup | Use one enclosure-level Bioactive checkbox to group Plants, Cleanup Crew, and Substrate. Existing enclosures default on; newly created enclosures default off. Turning Bioactive off is non-destructive. Include applicable inventory in export. |
| Data Report export | Export one enclosure over custom dates spanning no more than one year for dual human and AI diagnostic review. Preserves 100% of current telemetry metrics, coverage, and event disclosures without loss of fidelity. Historical telemetry queries strictly from the local server sensor authority database (`sensor_canonical_events`), eliminating Pi network queries for events. Offer individual sections for targets, schedules, residents, profiles, notes, weights, sensors, plants, cleanup crew, and substrate. Initially select every applicable section and remember later selections per enclosure. Omit obsolete AI sections. |
| Historical AI archive | Keep archived AI reports and observations downloadable from the future Settings > Data & Support archive, but do not retain them in active product UI. |
| Evidence handling | Do not place raw private images, animal-care records, installation evidence, credentials, or personal paths in public documentation or issues. |

## Approved 2.4.0 execution overrides

The user explicitly approved the combined feedback, whole-process shutdown and EX-04 plan after
deployed **2.3.1 / c4e0a7f** (feedback wording “3.2.1” refers to that baseline). Execution has begun,
not shipped; **2.4.0 is unreserved**. The original 100 rows and prior revisit text remain historical
records. These bounded choices override them only where explicitly stated; no implementation
convenience or inferred rationale broadens the authorization.

| Area | Explicit owner decision / controlling bound |
| --- | --- |
| Overview reading choice | Shared per-enclosure named-probe or mean selection supersedes the delivered EX-03 no-mean restriction. Mean retains range/count/partialness and individual named readings, excludes reference/faulty/stale/incompatible data, and never silently substitutes for a missing selected probe or becomes a welfare verdict. |
| Weight units | Per-animal g/oz/lb/kg preference explicitly supersedes only the prior “new unit UI outside Ecdysis” restriction. Retain immutable entered value/unit and exact canonical grams; factors are oz 28.349523125 g, lb 453.59237 g, kg 1000 g. No floating-point persistence; changing preference is not a correction. |
| EX-04 continuity | Resident/date/time/optional-note/provenance scope, append-only corrections and source-pair reopening; one effective projection for graph/table/export, exact backup/restore and archived history. Preserve lifecycle/restore concurrency, arbitrary enclosures and demo isolation. No medications, reminders, diagnosis or EX-06 redesign. |
| Clock | Browser-local 12-hour default with 24-hour option, presentation only; backend/stored timestamps, native inputs and export semantics unchanged. |
| Idle return | Actual reload after more than four hours of interaction idle on return, excluding background polls; remove only date and protect drafts, dialogs, writes and historical editing. |
| Evidence metadata and Notes | Concise metadata with accessible details, no false capture time/offset or hidden stale/error state; Notes-filter toggles must not spuriously load/show the editor or lose drafts/generation fencing. |
| Theme identity | Selected enclosure controls shell/header; Overview cards retain their own enclosure themes. Gradient text excludes emoji; contrast, forced-colors and accessibility remain acceptance criteria. |
| Checklist | 1200ms versus Overview 4000ms is an investigation hypothesis, not a confirmed live cause; controlled reproduction, error distinctions and accurate fleet-scope wording are required. |

The [2.4.0 tracker section](project-ecdysis.md#release-240--authorized-execution-not-delivery)
records all nine feedback items, phase ownership and remaining evidence. At least three reviewed
implementation PRs plus one reservation feed one integrated version/deployment. Exact full gates
before each merge and visual acceptance remain mandatory. No format bump, migration or data
rewrite is authorized; additive compatibility proof is still required. Broader #597 and later
EX-05 through EX-12 work remain outside scope.

## Approved EX-05 and seven-feedback overrides — 2026-09-08

After 2.4.1 and closeout PR #664, the user explicitly approved full EX-05 plus the seven-feedback
plan through reviewed/gated PRs and merges, one combined release/deployment, required service
restarts, postchecks and closeout. Implementation is in progress, not shipped. These dated overrides
supersede only the named earlier constraints; the original 100 decisions, revisit outcomes and
2.4.0 authorization remain historical records. EX-06 through EX-12 are not authorized.

| Area | Approved override / controlling bound |
| --- | --- |
| Daily weight authority | Replace date/time measurement semantics with ledger v2 `measured_date`, one current reading per resident/day. No synthetic midnight or timestamp compatibility conversion; explicitly refuse legacy runtime/restore. Preserve exact decimal values/units/canonical grams, optional notes, append-only corrections/provenance, occupancy-day eligibility, stale-write fencing and exact retries. Preferences remain v1. |
| Correction and history | Correct selects a date through direct lookup, including beyond the first page; retain all-history bounds/total. Remove the visible measurement table/card/caption and unhelpful manual-measurement/CSV paragraph, superseding the visible-table requirement, not accessibility. Accessible date/value/provenance remains through Correct/details. |
| Weight actions | Weight history is the last button on active/archived resident cards. Mobile Close aligns its actual left/right edges with body actions; an empty draft-status span is hidden, populated status stacks above Close. Refresh on open/actions; Retry appears on failure rather than a routine Refresh control. |
| Overview choice | Preselect the actual named probe used by Overview; no opaque Default option. Loading does not save or dirty settings. A saved missing selection remains unavailable; means remain explicit, not silent fallbacks. |
| Bounded cutover reset | User permits resetting the single existing reading rather than conversion, only after an exact private fingerprint recheck and verified byte-exact private backup; any drift blocks reset. This supersedes the prior no-rewrite restriction only for that one-record cutover, not general deletion, automatic restore or migration. No reset is claimed performed. |
| Bioactive persistence | Top-level baseline `bioactive` boolean: missing existing/restored means effectively on, genuinely new occupied/resident-less creation persists false before epoch calculation. Never materialize the legacy default on reads. Preserve explicit restored/reattached intent and pending recovery; reject present non-booleans. |
| Bioactive applicability | Preserve drafts, unknown fields, substrate/plants/cleanup-crew inventories and backup data. Off deletes nothing and makes no organism-absence/activity inference. Existing exports retain inventory under “Bioactive off — retained inventory; not presented as active.” No EX-06 report redesign. |
| Setup and Privacy | Compact success while keeping failure/unavailable/freshness visible. Privacy remains truthful information about local data, downloads/sharing, optional email and no active AI processing. Coordinate existing Help controls with #589; its broader tooltip work is not a prerequisite. |

The reason supplied for the bounded reset is to avoid converting the single existing reading;
other rows record explicit requested outcomes without inventing additional rationale. The
[execution checkpoint](project-ecdysis.md#ex-05-and-seven-feedback-execution--approved-2026-09-08-not-delivered)
separates starting-baseline and separate-checkout test results from pending integrated acceptance.
No new release version, delivery, live UI verification or broader #597 scope is implied.

## Change control

Future issue links may replace the EX planning identifiers in the tracker after issue creation. Any
change to a numbered outcome or revisit override must record the owner-supplied change and its
reason, if one is supplied; do not infer rationale or rewrite this ledger to match implementation
convenience.
