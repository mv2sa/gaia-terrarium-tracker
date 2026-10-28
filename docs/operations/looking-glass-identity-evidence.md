# Project Looking Glass — identity evaluation evidence and decision record

> **Retired — documentation reconciled 2026-10-27.** The shadow-only identity evaluation,
> two-image provider transport, fuel ledger and Owner invocation described below were removed
> with the old provider/analysis pipelines. This original decision/evidence record is preserved
> verbatim below; its shipped/posture language refers to that historical implementation, not
> current availability. [Optional Gemini review](../features/keeper-ai-review.md) reviews a bounded
> report evidence projection; it does not restore camera identity evaluation.

## Superseding amendment — 2026-08-06

Identity-pair payloads are version 2: target/reference derivatives are 3200/2560 pixels with 2 MiB/
1.5 MiB bounded JPEG caps. The transport remains exactly two images.

Final operational record for Project Looking Glass (milestone LG-09). It captures the shipped
evidence, the explicit privacy decision, and the keeper decision point. **No enforcement behavior
and no default-mode change is shipped by this project**; the identity evaluation is manual,
Owner-only, consent-gated, provider-pinned, fuel-bounded, and shadow-only throughout.

## Posture

`RESIDENT_EVIDENCE_MODE=shadow` is unchanged. Resident identity evaluation is a separate, dormant,
manual capability. It never runs on the live, scheduled, or catch-up path; it makes no automatic
provider call; and it changes no keeper-facing default. The generic Oracle rejection of multi-image
Ollama requests is untouched — only a typed `resident_identity_v2` pair is exempt.

## What shipped (LG-01 through LG-08)

| Module | Role |
| --- | --- |
| `lib/llm/identity-image-budget.js` | Role-aware private image derivatives with strict byte/dimension caps and cross-role cache isolation; originals never mutated or upscaled. |
| `lib/llm/identity-payload-plan.js` | Deterministic reference eligibility and ranking, and one immutable typed payload plan with opaque role ids. |
| `lib/llm/identity-execution-policy.js` | Dedicated identity fuel policy (manual-only, daily cap, minimum interval, counts failures, serialized against other Oracle work) plus the Owner-authorization and consent gate. |
| `lib/llm/identity-pair-transport.js` | Dormant, strict, typed Ollama `resident_identity_v2` pair transport; the generic multi-image rejection is left intact. |
| `lib/llm/identity-capability-sweep.js` | Keeper-triggered low-to-high pair capability sweep with a fail-closed capability signature over the model-listing/endpoint-derived digest, the Node runtime, the context size, the prompt-schema version, the payload-budget version, and the limits version. |
| `lib/llm/resident-identity-v2.js` | Prompt, output schema, and strict normalizer; a positive requires a sent reference, a matched cue pair, medium/high confidence, and no contradiction. |
| `lib/llm/identity-shadow-evidence.js` | Additive privacy-safe shadow-v2 evidence: only salted/HMAC references and safe scalars — no images, paths, names, cue prose, endpoint, prompt, or raw quality metadata. |
| `lib/services/identity-shadow.js` | Manual, Owner-triggered, shadow-only orchestration of one evaluation; not on the live/scheduled/catch-up path. |
| `lib/services/identity-shadow-store.js` | Durable atomic fuel ledger and append-only shadow-v2 evidence log under `notesDir/auth/identity-shadow/` (already excluded from backups and diagnostics). |
| `routes/identity-shadow.js` + `lib/route-wiring/identity-shadow-routes.js` | Owner-only HTTP surface and its composition-root wiring; gates on a freshly-recomputed, resource-qualified capability signature and re-checks consent at egress. |
| `lib/llm/identity-replay.js` | Private, immutable development/holdout replay harness and cluster-aware aggregate reporting over shadow-v2 evidence. |

## Operational evidence

- Evaluations that reach an evidence-producing outcome (an abstention or a completed assessment)
  persist only privacy-safe shadow-v2 fields (salted `frame_ref` / `enclosure_ref` / `resident_ref`,
  ordinal outcome/confidence, generic cue families, an unresolved-conflict count, and a validated
  provider token and 32-hex model signature that are each nullable — the model signature is null only
  when live model resolution fails). Denied, rejected, and transport-error paths persist no evidence at
  all.
  No raw content is written to the shadow-v2 evidence log (the role-budgeted image derivatives are
  written only to the private Oracle derivative cache, under the same auth path that backups and
  diagnostics already exclude).
- The LG-08 replay harness produces cluster-aware, per-enclosure and per-source×illumination
  metrics (denominators, recall, precision, selective and over-negatives false-positive rate,
  positive-abstention, coverage, wrong-resident, and evaluation versus no-observation failures)
  over a **new private** label protocol, computed separately for the development and holdout
  splits. It never reads, reruns, or tunes on the frozen Mind Eye `resident-parity-v1` split, and
  it refuses to publish (`integrity.publishable = false`) on any invalid, contaminated, or
  mismatched input.
- **End-to-end evaluation is currently unavailable.** The production route wiring supplies no host
  memory observer, so every capability-sweep probe records a null peak memory and can never become
  resource-qualified; the evaluation gate therefore always abstains (`capability_unproven`).
  Evaluation is authorized only when the sweep resource-qualifies the exact `lg-pair-3200-2560`
  budget; low-only or partial sweeps abstain. The machinery is proven by tests, not by a live run.

## Shipped state and limitations

The frozen "Confirmed decisions" in the tracker are the project's design contract. This section records
honestly what the shipped code actually enforces, so the closed record is not read as more than it is.

- **Evaluation availability:** unavailable end-to-end, as above (no memory observer wired). Enabling
  it remains a separate, future, scoped proposal — not shipped here.
- **Provider/endpoint:** the runtime uses the *configured* Ollama model (default `qwen2.5vl:7b`) at the
  *configured* endpoint. It does not pin a specific model or guarantee a LAN-only endpoint.
- **Reference eligibility, positive requirement, negative semantics:** these are enforced for the
  *positive* path — a positive match requires a sent reference, an allowed cue enum seen in target and
  reference, medium/high confidence, and no contradiction. Non-positive outputs (`not_matched`,
  `uncertain`, `not_evaluable`) remain shadow-only and never become a stored or keeper-facing absence;
  they are not themselves reference-gated. Slot/life-stage/lighting/misfile suitability is an
  operator/labeling concern, not an enforced runtime check. The schema uses cue *enums*, not free-text
  bounded descriptions.
- **Payload authority:** the payload plan is recomputed *deterministically* at both orchestration and
  transport from the same raw inputs (not a single shared object handed between layers). The retry
  budgets are defined and reserved but no retry dispatch currently uses them.
- **Hosted multi-reference cohort:** not shipped. The replay harness separates only `by_provider`; its
  overall / per-enclosure / per-source summaries pool providers.
- **Emergency low-quality derivative:** no persisted marker distinguishes it, so its exclusion from
  positive evidence is a design caution, not an enforced rule.

## Privacy decision

This expands decision log entry LG-010.

- **Coverage is unchanged.** Beta privacy notice v3 (`docs/beta-privacy-notice.md`) already informs
  the keeper that selected vision images and related telemetry are sent to the configured provider.
- **No notice bump for the second image by itself.** Identity evaluation sends a second selected
  image — the resident reference photo — alongside the target frame to the **same** configured
  provider. The destination, provider, and data category (selected images) are unchanged, so the
  disclosure surface the keeper already accepted does not expand. A version bump is not required for
  the second image alone.
- **Contextual disclosure is required.** The keeper must be told, at the point of use, that identity
  evaluation sends a resident reference photo in addition to the target frame. This is informational,
  not a re-consent event.
- **Changes that do require fresh review and re-consent:** any change of destination, retention, or
  training use; or the introduction of any new or free-tier provider (which this project forbids).
  Such a change requires a notice bump and renewed consent before any dispatch.
- **EXIF stripping is not sensitive-pixel removal.** Derivatives strip metadata, but readable pixel
  content (faces, text, enclosure detail) is not removed. This limitation is acknowledged; consent
  and the Owner-only manual trigger remain the controls.

## Keeper decision point

This is the explicit decision point for the keeper. The machinery is shipped and shadow-only, but
end-to-end evaluation is not yet available (see "Shipped state and limitations"). The keeper decides:

1. whether to run the live capability sweep on their Ollama host to measure *functional* capability
   and review the resulting evidence (this does not, by itself, enable completed evaluations); and
2. only after reviewing that evidence, whether to open a **future, separately-scoped** proposal to
   wire trustworthy host memory observation — which would make evaluation available — and, separately
   again, whether to ever propose a keeper-visible surface. Each such step requires its own review,
   privacy assessment, and consent.

Until the keeper acts, the capability stays dormant and shadow-only. **This project ships no
enforcement, no keeper-facing UI, no integration of identity into observations, reports, alerts, or
enforcement, and no default-mode change.** The only surface is the Owner-only API, which returns the
typed outcome solely to the authenticated Owner who triggered the evaluation. The recommended posture
is to remain shadow-only and gather functional evidence through the manual path before any further
proposal is considered.
