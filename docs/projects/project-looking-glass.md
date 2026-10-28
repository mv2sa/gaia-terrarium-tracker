---
project: "Looking Glass"
description: "Fuel-bounded, reference-linked LLM resident identity evaluation."
status: complete
availability: "retired"
availability_note: "Shadow resident-identity evaluation and its provider transport were removed; no current identity-evaluation capability."
current: "Historical shadow-only identity evaluation retired with the old provider/analysis pipelines; original delivery evidence retained."
next: "None. Any future resident-identity evaluation needs separately authorized implementation."
updated: "2026-10-27"
---

# Project Looking Glass — Tracker

> **Retired — availability assessed 2026-10-27.** The identity-pair transport, manual shadow
> evaluation service and fuel/evidence stores described below are absent from the current runtime.
> No host-memory wiring or activation can make this retired implementation available. Current
> optional Gemini review is not image identity evaluation. Original decisions and delivery evidence
> remain verbatim below; their shipped/current/next wording is historical, not an active work plan.

## Superseding amendment — 2026-08-06

The authorized two-image Ollama identity pair targets 3200 pixels for the current frame and 2560 for
the reference, with bounded 2 MiB and 1.5 MiB JPEG caps. Retry budgets remain smaller; generic
multi-image Ollama support remains disabled.

Fuel-bounded, reference-linked LLM resident identity evaluation. This project improves how the
keeper-configured LLM decides whether a known resident is visibly present in a frame, by comparing
the target frame against existing keeper reference photos under a strict, low-fuel, shadow-only
contract. It does **not** build a new computer-vision model and does **not** change the deterministic
CV overlay.

**Invoke by name:** say "Project Looking Glass" to start. The executing agent must first read this
tracker, `AGENTS.md`, `docs/agent/review-planning-guide.md`, `docs/backend-architecture.md`,
`docs/operations/resident-evidence-shadow.md`, and `docs/beta-privacy-notice.md`.

Scope owner: **Oracle** (LLM routing/automation). Related: Mind Eye resident-evidence shadow/replay
contracts — Looking Glass reuses their privacy posture but must never access, tune on, or rerun the
frozen Mind Eye `resident-parity-v1` split.

## Problem

Resident identification is bundled into the broad "analyze everything" vision prompt
(`lib/services/uploads.js` `composeVisionPrompt`), so identity gets diluted attention and can be
asserted from motion, position, background, or species expectation rather than a concrete comparison
against a reference photo. The deterministic overlay is changed-pixel motion only
(`vision/runtime.py` `_motion_regions`, labeled "Changed pixels"), which is accurate for an active,
high-contrast resident and weak for a still or camouflaged one. The keeper wants more precise
identity confidence for real residents using the reference photos already collected, without the cost
and risk of a new detector.

## Goal

Ship a **typed, reference-linked, fuel-bounded, shadow-only** LLM identity-comparison capability
(`resident_identity_v2`) that:

1. compares a single target frame against eligible resident reference photos;
2. requires a concrete cue visible in both the target and a specifically-sent reference before any
   positive match, and abstains otherwise;
3. works within the configured local Ollama model (`qwen2.5vl:7b`) as a strict two-image pair, with
   an empirically-selected image budget, without relaxing generic multi-image behavior;
4. keeps every image call Owner-authorized, consent-gated, provider-pinned, and rate-bounded;
5. is evaluated in shadow against a new private label protocol before any keeper-visible or
   enforcement change is even proposed.

## Non-goals

- No semantic CV model, animal detector, or training. (That remains Project Mind Eye's rejected P1.)
- No trusted LLM bounding boxes, crops, contact sheets, or overlay geometry from the LLM.
- No re-labeling of the deterministic `Changed pixels` motion overlay as resident identity.
- No identity-driven reports, alerts, automation, resident-sighting enforcement, or default-mode change.
- No live, scheduled, or catch-up automatic identity calls.
- No rewrite or backfill of historical `*-observations.jsonl`.
- No hard-coded resident/enclosure identity; arbitrary terrariums must fail closed.
- No embedded, silent free-tier, or fallback provider for identity evaluation.

## Confirmed decisions

These rows are the project's frozen **design contract**. For an honest account of what the shipped
code actually enforces at closure — including that end-to-end evaluation is currently unavailable
(no host memory observer is wired, so a sweep cannot resource-qualify) — see the "Shipped state and
limitations" section of [`docs/operations/looking-glass-identity-evidence.md`](../operations/looking-glass-identity-evidence.md).

| Decision | Accepted choice |
| --- | --- |
| Primary evaluator | Configured local Ollama `qwen2.5vl:7b`, only as a typed `resident_identity_v2` operation |
| Generic multi-image behavior | Unchanged: the generic `images.length > 1` rejection stays; only a typed identity pair is exempt |
| Pair shape | Exactly one target + one eligible reference; all generic two-frame requests, all 3+ images, and all Ollama timeline batches remain rejected |
| Pair image budget | Swept low-first by the LG-05 capability-sweep mechanism (target starts ≈1024 px / reference ≈768 px, raised only when a keeper's live sweep proves headroom); no live sweep has run, so the starting values stand; JPEG bytes are not a visual-token/VRAM proxy; `num_ctx` is a fixed 8192 |
| Reference eligibility | Exact terrarium + resident, valid non-symlink scoped path; ineligible if invalid/out-of-scope/symlink; keeper quality outranks AI score; only `excellent` or `usable` keeper-rated references are eligible; a missing photo/path/quality and `needs_replacement` are ineligible regardless of AI score |
| Reference sufficiency | One reference is a bounded pairwise experiment only, never a deployment claim; mismatched slot/life-stage/lighting/misfile ⇒ `not_evaluable` |
| Hosted multi-reference | A separate cohort, reported independently, never pooled with Ollama pair results |
| Payload authority | One immutable payload plan governs prompt, adapter, retry, and validator; opaque role IDs; no role inference from labels or array order |
| Positive requirement | `outcome=matched` + exact sent reference ID + allowed cue enum visible in target and reference + medium/high ordinal confidence + no contradiction |
| Negative semantics | `not_matched` = visible candidate conflicts with the reference, not absence; `uncertain`/`not_evaluable` never become negative observations |
| Rollout | Shadow-only throughout (`RESIDENT_EVIDENCE_MODE=shadow` unchanged); additive shadow-v2 metadata because shadow-v1 promised no extra provider call/image |
| Authorization | Owner-authorized trigger + current consent + explicitly configured provider only; no fallback within a cohort |
| Privacy | Notice v3 already covers a selected image sent to a configured provider, so no bump for a second selected image by itself; record that rationale and add contextual disclosure; any changed destination/retention/training or new/free provider requires fresh review and re-consent; EXIF stripping does not remove sensitive pixel content |
| Fuel | Dedicated identity fuel policy: manual/selected-frame only, small explicit daily cap, minimum interval, counts failures, serialized against other Oracle work |
| Evaluation | New private Looking Glass development/holdout protocol; never touch the frozen Mind Eye split; labels keyed `(frame_ref, candidate_resident_ref)`, latest keeper decision, source/illumination separated, 30-minute episode clustering; include confirmed + missed positives + independently reviewed negatives |
| Shadow evidence | Persist only salted/HMAC references, canonical safe fingerprints, and aggregate outcome/confidence/model signature — no images, paths, names, cue prose, endpoint, prompt, or raw quality metadata |

## Payload budget contract (frozen shape; starting pixel values, raised only by a keeper-run LG-05 live sweep)

| Role | Starting long edge | Starting JPEG cap |
| --- | ---: | ---: |
| Target | 1024 px (swept upward only if headroom proven) | 1.0 MiB |
| Reference | 768 px (swept upward only if headroom proven) | 512 KiB |
| Retry target | one step lower | one step lower |
| Retry reference | one step lower | one step lower |

Preserve aspect ratio and EXIF orientation; never crop, upscale, or mutate originals; strip
derivative metadata; cache privately under the existing Oracle derivative directory with a cache key
that includes source fingerprint, role, budget, and contract version. No persisted marker
distinguishes the emergency low-quality derivative, so excluding it from positive evidence is a
design caution rather than an enforced rule.

## Milestone ledger

Each milestone is one small, independently reviewable PR, developed in a fresh Git worktree, peer
reviewed by `@oracle`, then squash-merged. Every milestone PR updates this tracker and regenerates the
project index.

| ID | Deliverable | Depends on | Exit gate |
| --- | --- | --- | --- |
| LG-00 | This tracker + project index; freeze operation/payload/privacy/label/evaluation/rollback/acceptance contracts | None | `check:project-docs` passes; index in sync; no runtime behavior change |
| LG-01 | Atomic private role-aware image derivatives with strict role/aggregate byte+dimension budgets; identity role cache tag hashed into `createOracleImageDerivative` so equal-budget roles get distinct derivatives | LG-00 | Byte/dimension caps, cross-role cache isolation, original-integrity, path-isolation, fail-closed tests pass; orientation/no-upscale/metadata-strip delegated to the reused `ORACLE_IMAGE_DERIVATIVE_SCRIPT` |
| LG-02 | Deterministic reference eligibility + ranking and one immutable typed payload planner (opaque roles) | LG-01 | Eligibility/ranking determinism, missing/red-only handling, arbitrary-terrarium fail-closed, cap tests pass |
| LG-03 | Dedicated identity fuel policy + Owner authorization + consent recheck + Oracle-serialized isolation; no automation | LG-02 | Cap/min-interval/concurrency + failure-count + no-live/scheduled/catch-up tests pass |
| LG-04 | Dormant, strict, typed Ollama `resident_identity_v2` pair transport | LG-03 | Typed target+reference accepted; all generic pairs, 3+ inputs, and batches rejected |
| LG-05 | Keeper-triggered low-to-high pair capability sweep; model-digest/runtime/context/prompt/payload capability signature; functional vs resource state | LG-04 | JSON validity, target/reference distinction, headroom, warm/cold latency, OOM/truncation handling, signature invalidation tests pass |
| LG-06 | Atomic `resident-identity-v2` prompt + output schema + strict normalizer with distinct single/batch envelopes | LG-02 | Positive requires sent reference + cue pair + med/high + no contradiction; weak/malformed/reference-less abstain; v1 parsing preserved |
| LG-07 | Manual selected-frame integration + additive privacy-safe shadow-v2 provenance; no production batch/live integration | LG-05, LG-06 | Shadow-v2 persists only safe fingerprints; no path/image/name/prose; production paths unchanged |
| LG-08 | Private immutable development/holdout replay harness + cluster-aware aggregate reporting | LG-03, LG-07 | New protocol only; frozen Mind Eye split untouched; denominators/recall/precision/FPR/abstention/coverage/wrong-resident/failure metrics produced |
| LG-09 | Operational evidence, explicit privacy decision record, keeper review, and tracker state | LG-08 | Evidence recorded; no enforcement or default-mode change; keeper decision point captured |

## Dependency graph

| Milestone | Direct dependencies |
| --- | --- |
| LG-00 | None |
| LG-01 | LG-00 |
| LG-02 | LG-01 |
| LG-03 | LG-02 |
| LG-04 | LG-03 |
| LG-05 | LG-04 |
| LG-06 | LG-02 |
| LG-07 | LG-05, LG-06 |
| LG-08 | LG-03, LG-07 |
| LG-09 | LG-08 |

## Risks

| Risk | Control |
| --- | --- |
| Relaxing Ollama by image count leaks into generic requests | Typed `resident_identity_v2` operation only; generic `images.length > 1` rejection unchanged |
| Byte budget underestimates visual-token/VRAM cost | Low-to-high sweep mechanism (LG-05); capability signature invalidates on any capability-signature input change (model digest, runtime, context, prompt schema, budget version, limits version) |
| One reference over-claims identity | Positive requires a sent reference + cue enum in target and reference + medium/high confidence + no contradiction; slot/life-stage/lighting/misfile suitability is an operator/labeling review, not a runtime check; shadow-only; no hosted cohort shipped |
| Background/position shortcut identity | Reference-linked cue required; counterfactual "would this hold if the background were swapped?"; anti-shortcut prompt |
| Free-tier or fallback contaminates evaluation | Provider-pinned cohort; no fallback; a failed dispatch returns a typed `error` status and is counted against the identity fuel budget, never substituted with another provider's result |
| Sensitive image content leaves the install | Consent gate + Owner trigger + configured provider only; EXIF strip acknowledged as insufficient; privacy decision recorded |
| Evaluation bias / sparse labels | New protocol with confirmed + missed positives + independent reviewed negatives, episode clustering, per-enclosure/source metrics |
| Contaminating the frozen Mind Eye split | Looking Glass never reads/tunes/reruns it; separate private manifests |
| Data mutation | Append-only preserved; replay is read-only; additive shadow-v2 only |
| Overlay overclaim | Motion overlay stays labeled `Changed pixels`; no LLM geometry |

## Definition of done

- All ten milestones merge, each updating this tracker and the generated index.
- Ollama `qwen2.5vl:7b` either passes the LG-05 pair capability evidence or remains unavailable for identity.
- Every identity decision is reference-linked or an explicit abstention; negatives never imply absence.
- Identity calls remain manual, Owner-authorized, consent-gated, provider-pinned, and fuel-bounded.
- No trusted LLM geometry reaches overlays; the motion overlay stays `Changed pixels`.
- Shadow-v2 evidence persists only salted references and safe fingerprints; observations stay append-only.
- LG-08 produces per-enclosure/source evidence and LG-09 captures a keeper decision point — no enforcement or default-mode change is shipped by this project.
- Full relevant Jest coverage, vision tests, `check:project-docs`, and focused verification pass on each PR.

## Decision log

| ID | Status | Decision | Rationale |
| --- | --- | --- | --- |
| LG-001 | Accepted | Pivot resident-identity improvement to prompt/LLM comparison, not a new CV model. | Mind Eye P1 detectors were rejected; references + focused prompting are lower-cost and lower-risk. |
| LG-002 | Accepted | Keep the deterministic motion overlay labeled `Changed pixels`; no LLM geometry. | The LLM cannot produce trusted boxes; overstating precision would mislead the keeper. |
| LG-003 | Accepted | Primary evaluator is local Ollama `qwen2.5vl:7b`, only as a typed identity pair. | Lowest fuel and most private; images go to the configured Ollama endpoint (LAN locality is expected but not enforced). |
| LG-004 | Accepted | Do not relax generic multi-image behavior; exempt only the typed identity pair. | Prevents accidental multi-image acceptance for ordinary requests. |
| LG-005 | Accepted | Select the pair image budget empirically from a low start. | JPEG bytes do not predict visual-token or VRAM cost against the fixed 8192 context. |
| LG-006 | Accepted | Reference eligibility is strict and keeper-quality-first; one reference is experimental only. | Avoids misfiled/degraded references producing false identity. |
| LG-007 | Accepted | One immutable payload plan governs prompt, adapter, retry, and validator. | Eliminates transient contract mismatch across surfaces. |
| LG-008 | Accepted | Positive requires a sent reference, a matched cue pair, medium/high confidence, and no contradiction. | Reference-linked evidence is the whole point; abstention is safe. |
| LG-009 | Accepted | Shadow-only with additive shadow-v2 metadata; default mode unchanged. | shadow-v1 promised no extra calls/images; a successor version keeps that contract honest. |
| LG-010 | Accepted | No notice bump for a second selected image to a configured provider by itself; record rationale and disclose. | Notice v3 already covers selected images to configured providers; changed destination/retention/free provider still requires re-consent. |
| LG-011 | Accepted | Identity calls are Owner-authorized, consent-gated, provider-pinned, fuel-bounded, and never automated. | Contains free-tier and privacy risk; keeps evaluation intentional. |
| LG-012 | Accepted | Evaluate under a new private protocol; never touch the frozen Mind Eye split. | That split is one-shot and already evaluated; reuse would invalidate it. |
| LG-013 | Accepted | Close the project shadow-only; record the evidence, the privacy decision, and the keeper decision point in `docs/operations/looking-glass-identity-evidence.md`. | All ten milestones delivered; no enforcement or default-mode change ships, and live evidence is gathered by the keeper via the manual path before any further proposal. |

## Follow-ups (post-closure; separate future work)

The project shipped shadow-only and dormant by design. Enabling end-to-end evaluation, if the keeper
chooses, is out-of-scope future work; it does not reopen the frozen contract above. Tracked here for
continuity (see the "Shipped state and limitations" section of
[`docs/operations/looking-glass-identity-evidence.md`](../operations/looking-glass-identity-evidence.md)):

- **Make evaluation available (the blocker).** Wire a trustworthy host peak-memory observer
  (`shared.observePeakMemoryMb`) through `wireServerRoutes` into `mountIdentityShadowRoutes`, so a keeper
  capability sweep can resource-qualify. Until then every probe records a null peak memory and
  evaluation always abstains (`capability_unproven`). The hard part is not the wiring but defining and
  sampling trustworthy peak VRAM/RAM fail-closed — e.g. an Ollama `/api/ps` `size_vram` wrapper added to
  the shared, SSRF-protected provider and sampled during the probe — and it is only verifiable on a
  keeper's live GPU/CPU host. Recommend an Oracle/council design pass on "what counts as trustworthy
  peak memory" before any code.
- **Keeper operational step.** Even with the above, the keeper must run the live sweep on their own
  Ollama host to produce a proven capability; no live evaluation ships in this project.

Each item is its own scoped change with 100% coverage and Oracle review; none reopens the closed
contract or changes the shadow-only default.
