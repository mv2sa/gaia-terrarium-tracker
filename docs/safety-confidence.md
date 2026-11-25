# Safety and confidence language

Gaia Terrarium Tracker is monitoring support, not veterinary advice. Use app findings as evidence for keeper review, and contact a qualified reptile/amphibian veterinarian for health, injury, appetite, breathing, behavior, or other animal-care concerns.

## Current evidence and historical tiers

Current surfaces present raw photos, manual records and deterministic environmental evidence.
Reports run locally without AI. Optional Keeper AI sends only on explicit request to the selected
Google or OpenAI provider, with no automatic fallback. It can help interpret selected Report
evidence or, where separately qualified, research and compare care guidance using provider-native
search. Results are review aids, not confirmed animal-care evidence. The app does not infer AI/CV
sightings, diagnose conditions, score activity, or automatically change care or enclosure targets.
See [what is sent](beta-privacy-notice.md#optional-keeper-ai-what-leaves-this-installation). Preserve
these tier meanings when reading historical records; retirement does not upgrade a candidate into
confirmed evidence.

| Tier | Use for | Meaning |
| --- | --- | --- |
| Confirmed | Saved manual context; historical keeper-reviewed sightings | A human reviewed or saved the record, not a welfare certification. |
| Candidate | Historical AI/CV proposals and generated suggestions | Unconfirmed historical material, not current truth. |
| Uncertain | Weak, conflicting, or low-sample evidence | Treat as a prompt to inspect, not a conclusion. |
| Unavailable | Missing measurements, no record, or visibility unknown | The app does not have enough evidence to evaluate. |
| Rejected | Keeper-marked false positives or not-applicable candidates | Excluded from confirmed summaries. |

## Statistics and historical detector scores

Use statistical percentages with their measurement/sample context. Historical detector values are
**detector scores**, not confidence percentages. Retained blur/darkness checks describe image
quality only; they cannot establish resident presence, activity, health, or welfare.

Examples:

- `75% calibrated estimate (n=12, 95% CI 50-90%)`
- `detector score 65%`
- `Visibility unknown`
- `No sighting recorded`

## Target and missing-data wording

Use **target range**, **in target range**, and **out of target range** for enclosure telemetry. Avoid "safe range," "normal range," "healthy range," or any wording that implies the app certified animal welfare.

Missing data should stay explicit:

- `Not measured` when the capability is not configured or no measurement exists.
- `No record` when a record was expected but is absent.
- `Visibility unknown` when available camera evidence cannot establish visibility; no automated absence claim.
- `Sensor connectivity status` for Pi/API/probe reachability checks; do not label sensor diagnostics as animal safety or welfare status.

## Manual care and AI-assisted guidance

Saved care profiles and targets are keeper context, not veterinary validation. In optional
native-search care research, check the cited source, species applicability, measurement location and
uncertainty before acting. A native citation does not establish quality or correctness. Comparisons
are read-only assessments, never scores or approval; research does not set targets or save a draft
on its own. Mocked verification is not qualification for live use. Historical generated care sheets,
suggestions, diagnostics and report interpretations remain review aids, not current analysis.
Earlier AI safety decisions remain in the [Oracle](projects/project-oracle.md) and
[Mind Eye](projects/project-mind-eye.md) trackers. Urgent copy states measured facts and uncertainty,
recommends manual review, and directs health/behavior concerns to a qualified veterinarian.

The [Data Report](features/data-report.md) describes schedule-aligned associations, not causation.
Keep coverage, gaps, exclusions, partial periods and unavailable sections visible. SHT31 values are
local air measurements, not surface temperatures; dew point is not surface wetness or drying.

Diagnostics bundles must run logs through `lib/diagnostics-redaction.js` before packaging. Optional feedback notes are user-authored private text and must not be copied into log excerpts; include them only in their explicitly labeled bundle field after redaction policy is applied.

Demo Mode must stay isolated from real care records. Trusted session scope—not an ID prefix—is
authority: registered real enclosures may have arbitrary valid names. Demo sensor/media adapters use
synthetic fixtures and committed assets, never live fallback or provider work. Historical archive
downloads are rejected in demo; original-file bytes are not redacted support bundles.

## Forbidden setup-certainty phrases

Do not use these for computed app states, onboarding, setup validation, restore results, diagnostics, or AI outputs:

- verified safe
- certified
- guaranteed
- production-ready
- animal is fine
- no issue detected
- healthy range
- normal range
- safe range
- unsafe range
- confirmed absent
- diagnosed

This list covers setup-certainty and welfare-language overclaims. A separate, non-legal-overclaim
forbidden-phrase list for beta privacy/data-flow copy (e.g. "privacy policy," "GDPR compliant,"
"your data is safe") lives in `docs/beta-privacy-notice.md`'s "Forbidden beta-privacy phrases"
section, since that concern (data-flow/legal-compliance claims) is distinct from welfare-language
overclaims.
