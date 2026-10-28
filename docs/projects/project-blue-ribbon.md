---
project: "Blue Ribbon"
description: "Photo award scoring and ranking hardening."
status: complete
availability: "retired"
availability_note: "AI photo award scoring, ranking and report-photo selection were removed; local timelapse quality selection remains separate."
current: "Historical photo-award scoring upgrade completed; scoring/ranking runtime later retired in Ecdysis EX-01."
next: "None. Preserve historical scoring evidence; no current photo-awards implementation."
updated: "2026-10-27"
---

# Project Blue Ribbon — Tracker

> **Retired — availability assessed 2026-10-27.** Photo awards, AI score/ranking logic and the
> report-photo picker described below were removed with Ecdysis EX-01. The original shipped
> record is retained verbatim, not a statement of current availability. Daily Best and local
> blur/darkness/condensation checks are retained [media-quality tools](../features/timelapse-media-quality.md),
> not photo awards or resident/welfare assessments.

## Historical delivery record

> **STATUS: ✅ DONE / CLOSED (2026-07-12).** Scoring system upgraded to 5 dimensions, V1 backward compatibility verified, 100% Jest/Vitest code coverage preserved, and all linters passed. No open project scope.

Picture uploads scoring and ranking hardening for Terrarium Tracker review awards.

## Current status

- **Execution phase:** Implementation finished.
- **Git Branch:** `project-blue-ribbon` committed in worktree `/home/keeper/blue-ribbon-worktree`.

## Goal

Harden and refine the photo award scoring system for keeper-uploaded images. Move from the simple 3-dimension layout to a 5-dimension system to allow more granular differentiation of scores and prevent a high-score bias that makes picking winners difficult. Preserve safety constraints and maintain full backward compatibility with V1 observations.

## Decisions to resolve

| Decision | Status | Notes |
| --- | --- | --- |
| Scoring dimensions | Decided | 5 dimensions: Composition, Nature Beauty, Coolness, Lighting/Atmosphere, and Subject Visibility. |
| Subject classification | Decided | Subject Visibility evaluates clarity/focus of either primary resident animal, CUC, or plant life to avoid bias. |
| Weights | Decided | Equal weighting (0.20 each) to distribute influence evenly across all factors. |
| V1 Compatibility | Decided | Auto-detect version based on schema or properties, preserve existing totals, and prevent UI rendering crashes on missing properties. |
| Cache invalidation | Decided | Upgrade rubric key to `upload_award_v2` to force prompt and score re-evaluation. |

## Peer review summary

Claude Opus 4.8 reviewed the implementation plan. Incorporated findings:

- Prevent frontend crashes due to missing V2 fields in V1 scores by adding validation and conditional rendering inside the photo picker.
- Explicitly separate `lighting_atmosphere` and `subject_visibility` metrics in both the UI and AI prompts.
- Avoid penalizing healthy natural cryptic/hiding behavior in the AI scoring prompt safety rubric.
- Coordinate Python Daily Report compilation to parse and compute scores utilizing identical formulas.
- Update end-to-end integration and service test mocks to prevent failing coverage checks or schema validation.

PR Reviewer findings incorporated:

- Enforce strict V2 validation at runtime on fresh AI responses by requiring an explicit `version === 2` and a boolean `care_safe` safety verdict, rejecting V1 payloads or unsafe/staged photos before they can reach the cache.
- Refine the Composition rubric to exclude focus, lighting, and subject clarity, preventing overlap and double-counting with other V2 dimensions.

## Definition of done

- [x] Project tracking document (`docs/projects/project-blue-ribbon.md`) updated.
- [x] V2 normalization and backwards-compatible scoring logic implemented in `lib/photo-awards.js`.
- [x] AI prompt updated with 5-dimension rubric and cache key changed to `upload_award_v2` in `lib/services/uploads.js`.
- [x] Daily report photo compilation script updated in `scripts/daily_report_pkg/media.py`.
- [x] Frontend photo picker and details rendering updated in `public/app/features/report-photo-picker.js`.
- [x] 100% test coverage preserved across unit and integration tests.
