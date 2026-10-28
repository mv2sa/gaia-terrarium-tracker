---
project: "Arcadia"
description: "Polished, isolated, deterministic full-dashboard demo and E2E scenario."
status: complete
availability: "partial"
availability_note: "Isolated synthetic Demo Mode remains; historical AI reports, sighting confirmations and analysis showcase surfaces were retired."
current: "Merged in PR #195"
next: "Regular maintenance"
updated: "2026-10-27"
---

# Project Arcadia - Implementation Plan

> **Partially retained — availability assessed 2026-10-27.** Session-scoped synthetic Demo Mode
> remains implemented in `routes/demo.js` and the demo-scoping adapters. Historical analyzed
> observations, AI reports, last-sighting and confirmation surfaces below were retired, not restored
> by the current demo. The original plan and delivery history remain unchanged below.

## Problem and goal

Arcadia is currently a thin Demo Mode scaffold rather than a convincing product showcase. It
has one generic enclosure, one analyzed observation, one caretaker note, three sensor rows, a
fixed 2026-01-01 date, an inline synthetic placeholder image, a hard-coded frontend report, and
demo-only empty states for important surfaces such as Last Sighting and confirmations. Most
normal dashboard APIs are not demo-aware, so the current implementation cannot support a
complete writable demo without duplicating live routes or risking a fallthrough to real data.

Project Arcadia will turn Demo Mode into a polished, isolated, resettable full-dashboard
showcase for commercial keepers and serious hobbyists. Arcadia is the enclosure; Godofredo is
a fictional crested gecko whose husbandry, observations, telemetry, reports, and keeper
workflow are synthetic but biologically credible. The implementation will reuse the normal
application routes and services against a demo-scoped workspace, replace every external
camera/Pi/LLM interaction with deterministic demo adapters, and commit reviewed synthetic
images with explicit provenance.

The target is not to copy Gaia's records. Gaia is only an aggregate depth benchmark: a
multi-week history, rich baseline, varied observations, telemetry, reports, and media make the
real dashboard feel coherent. Arcadia must tell a distinct story with equivalent feature
coverage and polish, without copying or committing any real animal record, prose, image, or
sensor value.

## Confirmed product decisions

| Decision | Choice |
| --- | --- |
| Scope | Full dashboard showcase: Reports, Observations, Trends, Residents & Care, and relevant Settings |
| Demo identity | Arcadia is the enclosure; Godofredo is the resident |
| Biology | Real species (crested gecko), fictional individual, credible synthetic husbandry |
| Audience | Commercial keepers and serious hobbyists evaluating the full product |
| Story | Distinct from Gaia, with equivalent depth and feature coverage |
| Images | Curated synthetic/offline-generated assets committed with provenance |
| AI behavior | Every visible AI action receives a deterministic fake response |
| Sandbox behavior | Demo edits, notes, confirmations, and settings persist until reset |
| Isolation | One sandbox per authenticated session; shared/invite-gated account sessions remain separate |
| Auth requirement | Arcadia fails closed when Local Auth is disabled |
| Workspace lifecycle | Delete on logout or after 24 hours idle; enforce a 100 MB hard cap |
| Dates | Rolling timeline ending near today, generated from a fixed scenario seed |
| History depth | One rolling year, with high-resolution detail for the most recent 45 days |
| Chart runtime | Version-pin and serve Chart.js locally; no CDN dependency for Arcadia Trends |
| Deployment | Repository implementation and managed-deployment readiness; no live deployment |
| Tracking | This file is the canonical plan and ADR-style decision log |
| Test role | Canonical full-stack/E2E scenario; focused unit tests retain small builders |
| Test profiles | Named deterministic happy-path and failure/edge-state profiles |
| CI posture | Browser/visual suite burns in first, then its critical journey becomes blocking |
| Prior-year comparison (ARC-023) | Seed only provenance-tagged prior-year rollup evidence totals, so the yearly comparison card populates honestly without generating a second full year of raw history |
| Execution mode (ARC-024) | Autopilot fleet after PR 0 freezes shared contracts, with one integration owner and dependency-safe parallel waves |
| Demo API namespace (ARC-025) | Retire fixture-shaped `/api/demo/*` reads; that namespace keeps authenticated lifecycle, status, provenance, reset, and fixture metadata only, so populated surfaces exercise the same scoped routes as live enclosures |
| Infrastructure controls (ARC-026) | Hardware and global operational controls explain and reject under Arcadia while keeper workflows sandbox or simulate; sensor assignment, registry, backup/restore, Oracle, and benchmarks never reach real control planes |
| Timelapse (ARC-027) | Simulate rendering against a committed short demo clip rather than spawning `ffmpeg`, preserving the media workflow without touching camera roots or runtime encoders |

## Live operational contracts

- Demo IDs use the `demo-` prefix. `DEMO_NOTES_DIR` must never overlap `NOTES_DIR`; per-session
  roots reject traversal and symlink components.
- Arcadia requires Local Auth. Lifecycle and scoped requests require the authenticated session;
  auth-disabled, expired, invalid, oversized, or unprovisioned states fail closed. Workspaces are
  deleted on logout or after 24 hours idle and capped at 100 MB before every write/generation.
- `demo-*` IDs are intercepted before real-registry resolution. Missing demo workspaces never fall
  back to a real default terrarium. Normal services use injected demo `tPaths`; sensor history stays
  keyed by `(terrarium, label)` and arbitrary real terrariums remain supported.
- Provision/reset builds and validates a same-filesystem sibling, then atomically swaps it. Reset is
  idempotent and scoped; canonical scenario/assets remain immutable, mutations stay in the sandbox,
  and real observations/notes are never rewritten.
- Demo requests never touch real notes, safety acceptance, backup roots, camera/Pi roots, Oracle/LLM,
  SMTP, or registry state, and never invoke live `fetch`, `spawn`, camera, or `ffmpeg`. All visible
  AI uses one deterministic simulator with demo provenance and live response schemas.
- Backup/restore, Oracle, SMTP, hardware assignment, registry mutations, and other infrastructure
  controls are hidden or explained and rejected; keeper workflows are sandboxed or simulated.

## Delivery record

| Milestone | Outcome |
| --- | --- |
| PR 0 — contract/inventory | Canonical tracker, sanitized Gaia aggregate benchmark, route/storage/action inventories, machine contract, test charter, and before screenshots completed; review findings resolved. |
| PR 1 scenario engine | Complete; deterministic generator and profiles reviewed, future-date and local-anchor findings resolved |
| PR 2 synthetic asset pack | Complete; provenance/hash/media contracts and two-pass visual/biological review pass |
| Local Chart.js runtime | Complete; version-pinned, vendored, real-runtime smoke coverage, and bundle budget |
| PR 3 authenticated isolation | Complete; independent security/correctness review findings resolved |
| Foundation coverage/dead-code cleanup | Complete; scenario/runtime coverage and dead-code gates pass without threshold or baseline weakening |
| Runtime materialization | Complete; full-year sensors, populated uploads, rollup comparisons, and bounded workspaces |
| Canonical Arcadia testkit | Complete; seven profiles, budgets, route-policy coverage, isolation helpers |
| PR 4 fake integrations | Complete; deterministic AI/Pi/camera/media adapters, simulator provenance, persistence, and no-outbound tripwires |
| PR 5 frontend convergence | Complete; normal scoped APIs, server-derived Demo state, writable reset flow, and populated browser journey |
| PR 6 visual and narrative polish | Complete; responsive sticky-stack repair, eight actual-app baselines, design contract, and biological ledger sign-off |
| PR 7 deployment readiness | Complete; all GPT-5.6 Sol findings and follow-up lifecycle findings are fixed, and final security plus seven-persona re-reviews are clean |

Final validation:

| Gate | Result |
| --- | --- |
| Backend Jest | 130 suites and 1,742 tests pass with exact 100% global coverage |
| Frontend Vitest | 70 files and 566 tests pass at the configured coverage thresholds |
| Arcadia contract/API | 23 suites and 375 tests pass |
| Browser and visual | Populated critical journey, corrected session-JSONL Trends baselines, eight Arcadia baselines, nine standard visual tests, and three smoke tests pass |
| Sensor pytest | 40 tests pass with a writable isolated sensor directory |
| Static gates | Design, size, dead code, baseline, coverage-ignore, architecture, complexity, bundle, JS, Python, CSS, HTML, YAML, shell, and Docker gates pass |
| Markdown | Changed Arcadia/design/deployment docs pass; the repository-wide command retains two pre-existing errors in unchanged `project-blue-ribbon.md` |
| Docker readiness | Built image passes auth, provision, normal reads, mutation, reset, timelapse, and exit with `--network none` |
| Final reviews | Initial security and Opus 4.8 findings are corrected; final GPT-5.6 Sol security and seven-persona closure reviews report no remaining material findings |
| Merge | PR #195 merged as `e0011e7` after base-conflict resolution and a final clean code review |

## Acceptance and test contract

Arcadia is the canonical full-stack/E2E scenario, not the universal unit fixture. The shared
`buildArcadiaScenario({ anchorDate, seed, profile, overrides })` API is deterministic and
clock-injected. Named profiles are `showcase`, `pending-review`, `sensor-gap`, `ai-rejection`,
`offline-integrations`, `partial-history`, and `mutated`; they are declarative patches over one
scenario source.

The content contract requires one rolling year, high-resolution recent history, truthful report
cadences, intentional labeled gaps, resident/care/plant/cleanup/enclosure content, telemetry keyed
by `(demo-arcadia, label)`, schedules/targets, semantic IDs, asset provenance, and per-surface
policies. Cross-surface reports, trends, observations, telemetry, notes, confirmations, uploads,
and care actions must agree. Synthetic resident-note beats cover neutral keeper observations across
active and archived residents, with root and revision beats folded into day observations.
Synthetic content is biologically reviewed, hedged, and never diagnostic.
Required coverage includes generation integrity, normal protected APIs, isolation/reset, zero outbound
calls, visible fake AI, populated browser journeys, responsive visual states, local Chart.js Trends,
asset hashes/metadata, and Docker operation with empty real-data mounts.

The critical journey covers Reports, Observations, Trends, Last Sighting, confirmations, uploads,
Residents & Care, relevant Settings, mutation persistence, reset, and failure/empty states. Arcadia
is reserved for contract/E2E coverage; small focused builders remain the right tool for unit tests.

## Validation evidence and close-out

| Gate | Evidence |
| --- | --- |
| Backend Jest | 130 suites and 1,742 tests pass with exact 100% global coverage |
| Frontend Vitest | 70 files and 566 tests pass at the configured coverage thresholds |
| Arcadia contract/API | 23 suites and 375 tests pass |
| Browser and visual | Populated critical journey, corrected session-JSONL Trends baselines, eight Arcadia baselines, nine standard visual tests, and three smoke tests pass |
| Sensor pytest | 40 tests pass with a writable isolated sensor directory |
| Static gates | Design, size, dead code, baseline, coverage-ignore, architecture, complexity, bundle, JS, Python, CSS, HTML, YAML, shell, and Docker gates pass |
| Markdown | Changed Arcadia/design/deployment docs pass; the repository-wide command retains two pre-existing errors in unchanged `project-blue-ribbon.md` |
| Docker readiness | Built image passes auth, provision, normal reads, mutation, reset, timelapse, and exit with `--network none` |
| Final reviews | Initial security and Opus 4.8 findings are corrected; final GPT-5.6 Sol security and seven-persona closure reviews report no remaining material findings |
| Merge | PR #195 merged as `e0011e7` after base-conflict resolution and a final clean code review |

The final remediation hardened Express-equivalent scope matching, active-session binding, demo media,
reports, notes, Trends, uploads, quota and stale-write handling, partial-history coverage, auth
consistency, and reset/exit behavior. Security, Opus 4.8, GPT-5.6 Sol, and seven-persona closure
reviews reported no remaining material findings.

## Deferred follow-ups and known limitations

- Managed deployment is readiness only; there is no live deployment or hosting-operations scope.
- Broader screenshot coverage remains burn-in until independently proven stable; Arcadia browser
  suites initially use one worker.
- Arcadia intentionally uses synthetic evidence and deterministic simulators, not live hardware,
  providers, veterinary advice, or a second year of raw history.
- Infrastructure-only controls remain unavailable by design. New visible actions require an explicit
  policy, simulator/sandbox route, provenance, and fail-closed/no-real-data tests.
- Preserve the scenario source, semantic IDs, fixture budget, asset manifest, and live contracts
  above during maintenance.

## Close-out

Arcadia is complete and merged in PR #195 as `e0011e7`. The durable record is this tracker,
`lib/arcadia-contract.json`, contract tests, scenario/testkit artifacts, and asset provenance.
