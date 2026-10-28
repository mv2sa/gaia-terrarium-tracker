---
project: "Oracle"
description: "Provider-agnostic LLM routing and automation."
status: complete
availability: "retired"
availability_note: "Multi-provider routing and automated image/report/care generation were removed; optional Gemini review is a separate implementation."
current: "Closed 2026-09-22: the provider-agnostic LLM routing runtime was retired with Project Ecdysis EX-01; remaining Oracle feature/project docs are historical."
next: "None. Historical Oracle docs are retained as decision records only."
updated: "2026-10-27"
---

# Project Oracle — Tracker

> **Retired — availability assessed 2026-10-27.** Oracle's provider adapters, routing, automated
> analysis/report/care generation and operational controls no longer exist. Current deterministic
> [Reports](../features/reports-workspace.md) and [optional Gemini review](../features/keeper-ai-review.md)
> are separate implementations, not Oracle reactivation. The original history below is preserved;
> its present-tense runtime and configuration descriptions are historical only.

## Superseding amendment — 2026-08-06

Native Ollama now uses profile `ollama-native-v2`: context 32768, single-image derivative edge 2560,
and a 12 MiB ceiling. Capability signatures include this profile so prior verification is stale.

API-first LLM provider migration for Terrarium Tracker.

## Current status

- **Foundation phase:** Complete and merged through PR #93.
- **Active follow-up:** Project Oracle — Provider Quality & Routing. **Complete** — all seven
  phases (canonical tracker/contracts, CLI split & routing, configurable limits & quality,
  Cloudflare, NVIDIA, provenance persistence, and the provenance/quality/routing UX completion)
  are implemented, reviewed, and merged.
- **Post-project UX refinement:** Provider settings were reorganized after a mobile-first visual
  audit. Routing, provider connections, and budgets/quality now have deliberate hierarchy;
  provider configuration is progressively disclosed; fallback controls are compact and ordered;
  and limits, fuel, and quality tables stack with visible labels on narrow screens. This keeps
  credentials and destructive key actions out of the at-rest view while preserving the existing
  verified-routing, aria-live, keyboard reorder, and write-only-key behavior.
- **Canonical tracker:** This repository document. The former vault note is now a pointer.
- **Security note:** Never store provider credentials in project documents. Rotate any credential
  exposed outside the auth-protected application settings path.

## Goal

Move Terrarium Tracker from direct CLI-only LLM integration toward a bring-your-own-provider Oracle layer supporting Gemini, GitHub Models, OpenRouter, and the Agy/Copilot local CLI providers.

End goal: every AI task runs through Oracle routing and roles. The Agy and Copilot local CLI providers are explicit, credentialless Oracle providers selected by routing — not an implicit fallback outside Oracle. When Oracle is disabled or no eligible provider is assigned, the app fails closed to deterministic CV/report output rather than silently invoking a CLI.

Automation directive: every camera image must eventually be analyzed and every daily report must be generated. The backend includes an automation watchdog that periodically runs catch-up across camera-enabled terrariums, retries missed/failed images, and compiles missing/changed daily reports without requiring manual catch-up.

## Decisions to resolve

| Decision | Status | Notes |
| --- | --- | --- |
| Key storage | Decided | Settings-entered API keys stored server-side under auth-protected app data, with write-only frontend behavior and backup/diagnostics exclusions. |
| Provider strategy | Decided | Strict fallback first through Gemini, GitHub Models, Mistral, Cerebras, OpenRouter, and the operator-selected terminal fallback. Round-robin is deferred. |
| Config scope | Decided | Global install-wide provider keys and routing for the first implementation; per-terrarium overrides are deferred. |
| Vision scope | Decided | API image/vision ships in the first implementation. Local CV remains deterministic grounding input to LLM vision prompts. |
| OpenRouter model | Decided | Discover/validate available models at setup/test and avoid hard-coding a default. Store the selected validated model id. |
| Queue exhaustion behavior | Decided | Fail closed immediately with deterministic fallback/clear retry metadata when all providers are blocked. Delayed queues are deferred. |
| Storage protection | Decided | Auth-protected local file with `0600` permissions, backup/diagnostics exclusions, and redaction for the first implementation. |
| Automation expectation | Decided | Every camera image and daily report should be handled automatically; manual catch-up is a recovery/control surface, not the normal operating path. |

## Current plan summary

- PR 6 defines normalized persisted generation provenance for new Oracle artifacts:
  `generation_source`, sanitized registry-derived `oracle_provider` (id, label, model, optional
  legacy mode ID, task, original generation timestamp), and optional `safety_outcome`. Cache
  reads disclose `cached: true` without changing the stored attribution. Historical untagged
  values remain untagged. Rollups attribute only their own generated prose; their mixed-provider
  source reports retain their individual attribution and are never collapsed into a false single
  provider claim. This data/API contract deliberately does not ship the final provenance pill UX,
  which remains PR 7 work.
- Shared `lib/llm/oracle.js` entrypoint and provider adapters are implemented.
- Legacy CLI mode ids are preserved for rollback compatibility.
- Backend Oracle provider/key/routing APIs are implemented with write-only key responses.
- Cross-process queue/throttle ledger primitives with atomic locking and stale-lock recovery are implemented.
- Provider-specific redaction, backup/restore auth-path exclusions, and diagnostics-log protection are implemented.
- `scripts/oracle_prompt.js` bridges `scripts/daily_report.py` through shared Oracle/legacy metadata.
- Server AI call sites now route through Oracle when API providers are enabled and fall back to legacy CLI.
- API vision is included for fixed-camera/timelapse analysis, upload award scoring, and resident reference scoring with local CV grounding.
- Project Oracle Settings UI is implemented under System Engine Settings with enable/fallback/key/model/test/reasoning controls.
- API-safe image derivative selection/generation is implemented for oversized images.
- Daily reports persist sanitized Oracle provider attribution.
- Reliability hardening is implemented: cooldowns, budgets, retry shaping, OpenRouter capability checks, rejection metadata, observability UI, Mistral/Cerebras providers, and `none` terminal fallback.
- Automation coverage is implemented: scheduled catch-up reuses the same queue/oracle path as manual catch-up, retries unprocessed images, and ensures daily reports are generated when needed.

## Merged PRs

- PR #176 — Provenance persistence and cache preservation. Merged 2026-07-12 after Node tests,
  Python tests, config/docs lint, and visual-regression burn-in passed in CI. It adds normalized
  provenance to new Oracle artifacts and cache values without historical backfill; final pill UX
  remains deferred to PR 7. Post-merge Claude Opus 4.8 found that untagged cached report
  responses could be falsely attributed as LLM output from injected task/cadence metadata;
  corrective PR #180 requires a real nested provider identity before attribution and preserves
  safety outcomes without inventing provider identity.
- PR #90 — Project Oracle provider workflow.
- PR #91 — Oracle API image derivatives and report-provider attribution.
- PR #92 — Oracle reliability hardening, Mistral/Cerebras provider expansion, and `none` no-CLI fallback.
- PR #93 — Oracle automation catch-up watchdog.

## Validation log

- 2026-07-12 Oracle settings refinement: desktop, tablet, and 393px mobile screenshots were
  compared against the prior audit. The review confirmed fallback separation, uniform Enabled
  controls, compact provider summaries, and no document-width overflow for routing, limits, fuel,
  or quality. Focused frontend accessibility/DOM tests and visual baselines cover the new patterns.
- Full Jest coverage passed after Oracle foundation/operator workflow: 32 suites, 856 tests, 100% `lib/**/*.js` coverage after final report-settings fix.
- Secret-fragment sweep found no pasted live-looking planning credentials in the repo.
- 2026-07-08 docs/design finalization: `npm run check:design` passed after reviewing the Oracle Settings/status docs.
- `npm run build:frontend` and `npm run test:visual` passed; mobile/tablet style-guide baselines were updated for the Oracle Settings UI.
- 2026-07-09 final automation hardening: `npm run check:design`, `npm run build:frontend`, `npm run test:visual`, full `npm test` (32 suites, 886 tests, 100% `lib/**/*.js` coverage), CI Node/Python checks, code review, and secret-fragment sweep passed before PR #93 merged.

## Foundation operator workflow

Implemented in the worktree:

1. Provider test/model validation endpoint (`POST /api/oracle/providers/:provider/test`) with redacted last-status metadata.
2. Project Oracle Settings UI under System Engine Settings:
   - enable Oracle,
   - show strict provider fallback order,
   - enter/replace/delete write-only keys,
   - show key-present metadata and last test status,
   - edit/test provider model ids,
   - adjust per-task reasoning defaults.
3. Provider-neutral AI status/setup-validation copy.
4. Repo docs/design note updates are finalized in `DESIGN.md`, `docs/api-llm-provider-plan.md`, and `docs/troubleshooting/ai-status.md`.

Docs/design tracker item is closed: design drift, frontend build, visual smoke, full Jest, and secret-fragment sweep passed after the repo docs and vault status were updated.

## Historical foundation follow-ups

- The original Oracle foundation was wrapped after PR #93. The Provider Quality & Routing phase
  below supersedes its fallback and observability follow-ups.
- Legacy CLI use should remain exceptional/emergency-only.
- OpenRouter free-tier/runtime reliability is provider-dependent; private testing saw HTTP 429/rate limiting.
- Report safety validation is working, but generated daily report prose can still be rejected for unsupported setting suggestions or unobserved plants/CUC.
- Future thumbnail pipeline integration can reuse Oracle's derivative selector; the thumbnail pipeline itself is not part of Project Oracle.
- Follow-up refinements from operator use, especially OpenRouter model selection/discovery ergonomics.

## Proposed next phase — reliability hardening

Project Oracle is complete as a capability. The next phase should make provider behavior more predictable and operator-visible:

Status: implemented and merged in PR #92.

Primary objective: avoid legacy CLI in normal operation by making API provider fallback, budgets, cooldowns, retries, and model validation predictable enough for routine vision/report use.

- Enforce ledger-driven provider cooldowns before retrying providers that recently hit quota/rate limits.
- Add provider/task budget controls: daily caps and minimum intervals, especially for `vision` and `report`.
- Retry token-limit/image-size failures once with smaller derivatives before giving up on that provider.
- Persist sanitized report rejection metadata: provider/model/cadence, validator reason codes, fallback state.
- Add sanitized attempt history and "why did this fallback?" explanations in Settings and diagnostics.
- Improve OpenRouter model validation so "test OK" distinguishes key, model existence, free/usable status, modality support, and current quota/rate limit.

Suggested todos:

- `oracle-ledger-cooldowns`
- `oracle-provider-budgets`
- `oracle-provider-retry-shaping`
- `oracle-report-rejection-metadata`
- `oracle-observability-ui`
- `oracle-openrouter-capabilities`
- `oracle-reliability-validation`

Reliability validation:

- Targeted Oracle reliability Jest tests passed.
- `npm run check:design` passed.
- `npm run build:frontend` passed.
- `npm run test:visual` passed.
- `npm test` passed with 32 suites, 881 tests, and 100% coverage.
- `npm test` passed with 32 suites, 882 tests, and 100% coverage after the automation watchdog.
- Secret-fragment sweep found no pasted credential fragments.

Success criteria after reliability:

- Normal vision/report smoke tests use API providers when at least one healthy API provider is available.
- CLI fallback occurs only for explicit provider exhaustion, disabled API providers, bad credentials/model ids, or emergency rollback.
- Settings/diagnostics explain every CLI fallback with sanitized attempt history and budget/cooldown state.

## Proposed next phase — Mistral/Cerebras providers and `none` fallback

Goal: expand the API provider pool and explicitly support no-CLI testing.

- Add **Mistral** provider.
  - Initial model: `mistral-medium-latest` / "Mistral Medium 3.5 latest" naming, verified during implementation.
- Add **Cerebras** provider.
  - Initial model: `gemma-4-31b`, verified during implementation.
- Add **`none`** as a terminal fallback option.
  - Means "stop here; do not invoke legacy CLI."
  - Used to test the end goal that steady-state Oracle does not hit CLI.
- Keep `legacy-cli` available as an emergency operator-selected fallback, but do not rely on it for normal Oracle tests.

Implementation notes:

- Extend model registry, OpenAI-compatible adapter routing, provider settings, Settings UI, provider tests, diagnostics/status copy, and runtime routing.
- Add tests proving `none` prevents legacy CLI invocation and fails closed/deterministically when API providers are exhausted.
- Update design/docs/vault with no-CLI testing workflow.

Status: implemented and merged in PR #92.

- Mistral and Cerebras are in the provider registry and Settings UI.
- OpenAI-compatible adapter routing supports their API base URLs.
- `None` is available as a terminal fallback to stop before legacy CLI.
- Tests cover provider registry/order, key handling, provider tests, no-CLI routing, and frontend UI behavior.

## Image derivative phase

- Status: implemented and merged in PR #91.
- Preserve full-resolution originals for local CV, legacy CLI fallback, manual review, and stored evidence.
- Select API upload image in this order: explicit API derivative, future thumbnail derivative, generated Oracle derivative, original if already under budget.
- Keep the derivative selector independent of the future thumbnail implementation.
- Generated derivatives live under `NOTES_DIR/auth/oracle-image-derivatives` so backup/diagnostics exclusion follows the existing auth-protected directory rule.
- Use enough resolution for resident/CUC/identity evidence; do not blindly use tiny thumbnails for care-relevant vision tasks.
- Never log/store base64, raw bytes, prompts, or provider response bodies.
- Test oversized-image API success, original preservation, valid thumbnail preference, invalid derivative rejection, and ledger privacy.

## Live-provider smoke-test checklist

Use freshly rotated keys only; never paste keys into chat, PR comments, logs, or diagnostics bundles.

1. Open **Settings -> Setup & Hardware -> System Engine Settings -> Project Oracle** and confirm key fields are write-only.
2. Test Gemini with a rotated key and intended Flash model.
3. Test GitHub Models with a rotated token and intended GPT-5 mini model id.
4. Test OpenRouter with a rotated key and a currently valid free model id; no default should be invented.
5. Enable Oracle, save strict fallback routing, refresh, and confirm settings persist without showing raw keys.
6. Run AI/Setup Validation retest and confirm provider-neutral sanitized status.
7. Trigger one vision analysis/upload and confirm local CV grounding still wins deterministic persisted metrics.
8. Trigger one daily report compile and confirm Oracle API routing or safe fallback.
9. Disable/invalid first provider and confirm fallback/warning behavior.
10. Create a diagnostics bundle after a warning and confirm no keys/prompts/raw images/base64/provider bodies are included.

If all steps pass, PR #90 is ready to merge. If a step fails, record sanitized provider id, error code, task, and step number only.

## Vision scope

- Keep local CV before the LLM call and feed its color, motion, condensation, and zone metrics as grounding.
- Replace CLI file-path/tool instructions with provider-neutral multimodal payloads.
- Cover fixed-camera/timelapse analysis, phone upload photo-award scoring, and resident reference photo scoring.
- Preserve existing JSON contracts and deterministic CV persistence behavior.
- Require every listed provider/model to pass a real synthetic-image check before vision routing;
  skip failed or pending providers instead of letting them guess.
- Never store image bytes/base64/prompt text in Oracle ledgers, diagnostics, or logs.

## Fleet/autopilot notes

Good fleet candidate with dependency boundaries:

- Foundation: Oracle entrypoint, model registry, legacy CLI compatibility.
- Queue/security: atomic lock, ledger, provider settings storage, redaction, backup/diagnostics exclusions.
- Providers: Gemini, GitHub Models, OpenRouter adapters and mocked-fetch tests.
- Vision: image payload builder, local CV grounding, path/MIME/size validation, existing JSON contracts.
- Settings/status UI: Oracle Settings card, provider tests, status copy, design docs/assets if needed.
- Scripts/docs: `oracle_prompt.js`, `daily_report.py`, troubleshooting, vault updates.
- Integrator: final `server.js`/`public/app.js`/`public/index.html` wiring and validation.

Avoid parallel edits to the same AI call sites. Use a single integration pass for conflict-heavy files and data-integrity-sensitive wiring.

## Review notes

Opus 4.8 peer review identified two planning blockers:

1. Key-storage governance must be recorded in repo docs because it supersedes the earlier env-only provider plan.
2. Specify cross-process locking correctly so server/scripts cannot race and double-spend free-tier quota.

Both are incorporated into the session plan.

## Provider Quality & Routing follow-up

### Follow-up goal

Make every Oracle call limit operator-configurable, expand the free-tier provider pool, make
fallback behavior precise, expose provider/model quality evidence, and label every newly generated
artifact with accurate provenance.

This phase remains strict-fallback and install-wide. It does not add round-robin routing,
per-terrarium budget overrides, self-hosted NVIDIA NIM, Cloudflare AI Gateway, or external calls in
Demo Mode.

### Decided behavior

| Area | Decision |
| --- | --- |
| Cloudflare | Add Cloudflare Workers AI with Account ID, write-only token, editable default `@cf/google/gemma-4-26b-a4b-it`, and verified text/vision capabilities. |
| NVIDIA | Add NVIDIA hosted NIM at `integrate.api.nvidia.com` with a write-only key, editable default `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, and verified text/vision capabilities. |
| CLI routing | Replace the combined Legacy CLI choice with separate Agy CLI and Copilot CLI providers, each with global model, effort, limits, and telemetry. |
| Default chain | Gemini → Cloudflare → NVIDIA → GitHub Models → Mistral → Cerebras → OpenRouter → Skip. Agy, Copilot, and Stop are opt-in. |
| Available providers | Fallback contains only enabled, fully configured, capability-verified providers plus one final terminal action. |
| Skip | Defer and restart at Fallback 1 on the next normal automated pass. Manual actions return deferred and restart on the next user retry. |
| Stop processing | Persist a terminal marker for the stable input fingerprint. A source change creates a new fingerprint; a reset action is deferred to a later phase. |
| Upgrade migration | Map old `none` to Stop to preserve terminal behavior. Split an existing legacy slot into detected Agy then Copilot choices. |
| Reverification | The first post-upgrade watchdog run performs one combined capability test per configured provider and reuses it until configuration changes. |
| No verified provider | Safely defer; never silently invoke a CLI or disable Oracle. |
| Provider limits | Configure daily cap and minimum interval for every provider/task pair, including Agy and Copilot. |
| Product limits | Configure the global API ceiling and every existing product fuel-policy cap while preserving existing scopes. |
| Limit values | `0` disables; an explicit Unlimited setting removes a cap; minimum intervals are edited in minutes. |
| Accounting | Count every actual HTTP/CLI invocation, including retries and capability subtests. Use installation-local calendar days. |
| Capability allowance | Capability tests use a separate Unlimited-by-default allowance, still consume provider health-check limits, and never auto-repeat for an unchanged signature. |
| Provider quality | Show Today, 7 days, and Since reset successes, failures, total calls, and failure rate by provider with model/category details. |
| Failure categories | Rate limit, quota, auth, model/capability, transient/network, and other. Local skips remain separate. |
| Provenance | Show `Generated by {provider} · {model}` on every newly generated user-visible artifact, preserving original provenance through cache hits. |
| Deterministic output | Label `CV-only/deterministic`. |
| Safety outcomes | Label `Partial safety fallback` or `Response rejected due to safety guidelines`; retain attempted provider/model attribution. |
| Historical data | Do not rewrite or infer provenance for existing artifacts or old cache values. |

### Safety and data contracts

- Keep provider keys write-only, auth-protected, mode `0600`, and excluded from backups and
  diagnostics.
- Store Cloudflare Account ID as provider configuration, never as a routing URL supplied directly
  by the browser.
- Keep Skip and Stop as routing actions, not fake providers. They are not tested, budgeted, or
  counted in provider quality.
- Persist terminal stops in a dedicated, non-evicting fingerprint store. The rotating work queue
  remains operational status and cannot be the source of terminal truth.
- Back cap enforcement and quality views with durable local-day counters. The 500-attempt history is
  diagnostic context only.
- Use one normalized provider-failure classifier for retry, cooldown, and quality behavior.
- Keep API product/global fuel separate from CLI provider/task limits.
- Preserve append-only observation data. New fields are added only when new records are generated.
- Never persist prompts, API headers, raw responses, image bytes/base64, or provider error bodies.

### Frozen contract shapes

These shapes are implementation contracts for the follow-up PRs. They document the target schema;
PR 1 does not write or activate version 2 settings.

Stable provider IDs:

```json
[
  "gemini",
  "cloudflare",
  "nvidia",
  "github-models",
  "mistral",
  "cerebras",
  "openrouter",
  "agy-cli",
  "copilot-cli"
]
```

Routing entries are discriminated objects. A normalized chain contains zero or more unique provider
entries and exactly one final terminal action:

```json
[
  { "kind": "provider", "id": "gemini" },
  { "kind": "provider", "id": "cloudflare" },
  { "kind": "skip" }
]
```

Target provider settings version:

```json
{
  "version": 2,
  "enabled": false,
  "strategy": "strict_fallback",
  "routing": [{ "kind": "skip" }],
  "providers": {
    "gemini": {
      "enabled": true,
      "model": "gemini-flash-latest",
      "key": "",
      "keyUpdatedAt": null,
      "accountId": null,
      "effort": null,
      "budgets": {
        "default": { "dailyCap": 50, "minIntervalMs": 60000 },
        "tasks": {}
      },
      "capabilities": {
        "configurationSignature": null,
        "text": {
          "status": "unknown",
          "checkedAt": null,
          "errorCode": null
        },
        "vision": {
          "status": "unknown",
          "checkedAt": null,
          "errorCode": null
        }
      }
    }
  },
  "productBudgets": {},
  "capabilityTestAllowance": { "dailyCap": null },
  "skipWarningPasses": 4
}
```

Capability status is one of `unknown`, `reverification_pending`, `verified`, `unsupported`, or
`failed`. The configuration signature covers enabled/configured state, key revision, model,
Cloudflare Account ID where applicable, and other capability-relevant provider configuration. It
never contains the key itself.

Normalized provenance stored with newly generated artifacts:

```json
{
  "generation_source": "llm",
  "oracle_provider": {
    "id": "gemini",
    "label": "Google Gemini",
    "model": "gemini-flash-latest",
    "modeId": null,
    "task": "vision",
    "generatedAt": "2026-01-01T00:00:00.000Z"
  },
  "safety_outcome": null
}
```

`generation_source` is `llm` or `cv_only_deterministic`. `safety_outcome` is absent/null,
`partial_safety_fallback`, or `response_rejected_safety_guidelines`. Cache-hit state is response
metadata only and does not replace the original `generatedAt`.

Sanitized quality summaries use this shape at provider and provider/model levels:

```json
{
  "providerId": "gemini",
  "model": null,
  "window": "today",
  "calls": 0,
  "successes": 0,
  "failures": 0,
  "failureRate": null,
  "categories": {
    "rate_limit": 0,
    "quota": 0,
    "auth": 0,
    "model_capability": 0,
    "transient_network": 0,
    "other": 0
  },
  "resetAt": null
}
```

The metadata endpoint returns `today`, `sevenDays`, and `sinceReset` summaries. A zero-call window
uses `failureRate: null` so it sorts after providers with evidence.

### Version 1 migration fixtures

Migration is idempotent and preserves current behavior:

| Version 1 input | Version 2 result |
| --- | --- |
| API provider config | Same enabled state, key, key revision, model, reasoning, and normalized budgets. |
| `none` in provider order | `{ "kind": "stop" }` at the terminal position. |
| `legacy-cli` in provider order | Detected/configured Agy then Copilot provider entries at the same position. |
| Missing or malformed order | Safe default chain ending in `{ "kind": "skip" }`; never implicit CLI. |
| Generic `lastStatus` | Preserved only as historical status; new text/vision capabilities become `reverification_pending` for configured providers. |
| Existing product budgets | Preserved and normalized without changing scope. |
| Existing per-terrarium CLI mode | Preserved for Oracle-disabled compatibility; Oracle-enabled routing uses global CLI provider controls. |

The migration writes only when the matching version 2 runtime and every old terminal-error consumer
are deployed together. Repeated normalization must not reorder valid routing, reset capability
results for an unchanged signature, or spend another automatic capability test.

### Stable fingerprints

| Task | Fingerprint |
| --- | --- |
| Timeline/manual vision | Terrarium, image content fingerprint, analysis contract version, relevant configuration. |
| Upload award | Terrarium, uploaded-image fingerprint, award rubric version. |
| Resident reference | Terrarium, resident, photo slot, image fingerprint, rubric version. |
| Care sheet | Terrarium, resident/species, temperature unit, input hash, prompt/schema version. |
| Environment targets | Existing care-sheet/species cache input plus target contract version. |
| Diagnostic | Existing evidence/cache hash plus diagnostic contract version. |
| Report | Terrarium, cadence/period, source-evidence fingerprint, template/validator version. |
| Health/capability test | One-shot; no durable Stop fingerprint. |

### Delivery sequence

1. **Canonical tracker and reviewed contracts** — move this history into the repo, freeze provider,
   action, migration, provenance, accounting, quality, and fingerprint contracts.
2. **CLI split and routing semantics** — atomically migrate old settings, add Agy/Copilot,
   Skip/Stop, verified-provider routing, startup reverification, the terminal store, task previews,
   and the dynamic accessible fallback editor.
3. **Configurable limits and provider quality** — add durable local-day counters, every provider and
   product limit control, concurrency-safe aggregates, comparison views, and quality resets that do
   not reset consumed allowance.
4. **Cloudflare Workers AI** — provider configuration, adapter/runtime/report bridge, capability
   tests, redaction, mocked coverage, and one reused live text/vision check.
5. **NVIDIA hosted NIM** — provider configuration, adapter/runtime/report bridge, capability tests,
   redaction, mocked coverage, and one reused live text/vision check.
6. **Provenance persistence** — preserve provider/model/task/time and deterministic/safety outcomes
   through new JSONL, baseline, diagnostics, all report cadences, and cache values.
7. **Provenance and Oracle UX completion** — render shared pills, quality and budget controls,
   routing previews, deferred/stopped guidance, style-guide examples, DESIGN.md updates, and visual
   baselines.

Each implementation PR updates this tracker with its PR, review findings, validation, and any
decision change. External providers are mocked in CI. Live checks use only the capability endpoint,
run once per unchanged provider configuration, and record sanitized results only.

### Follow-up implementation log

- PR #181 — Provenance and Oracle UX completion (Provider Quality & Routing PR 7). This final
  phase renders the shared generation-provenance experience and completes the operator settings UX
  on top of the PR 1–6 data/provider/quality contracts, without changing attribution truth or
  backfilling history. A single pure view model/renderer (`public/app/domain/oracle-provenance.js`)
  produces the compact pill with exact copy — `Generated by {provider} · {model}` for LLM output,
  `CV-only/deterministic`, `Partial safety fallback`, and `Response rejected due to safety
  guidelines` — plus a keyboard-accessible `<details>` disclosure exposing sanitized task, original
  generation time, and a separate `Cached` indicator that preserves the original provider/model/time
  on cache hits; partial/rejected outcomes keep the attempted provider/model. Historical, malformed,
  or unattributed artifacts render no tag. Pills are wired into timeline observation cards, uploads
  and photo-award scores, resident reference scores, care-sheet and environment-target drafts,
   diagnostics (with `ai_status.cached` bridged to the pill), and every daily/rollup and
   deterministic report. Oracle
   Settings gained the full quality comparison table (Today / 7 days / Since reset with
  calls/success/failure/failure-rate, sorted by Since-reset failure rate with no-data providers
  last, expandable per-model and per-error-category detail), compact per-provider-card 7-day stats,
  explicit copy that quality resets do not reset caps/allowance/consumed fuel/cooldowns/attempts,
  collapsed five-row provider/task limit tables and product fuel controls with 0=disabled,
  Unlimited, minute units, and inline `aria-invalid` validation that blocks save on bad input,
  accessible fallback reorder (move up/down) controls, per-task effective-chain routing previews
  with skip reasons, and a live status region announcing reverification-in-progress,
  no-provider-available, and Skip/Stop/warning-after-N guidance. Setup checks and one-shot provider
  health checks intentionally carry no generation-provenance pill (deterministic / not persisted
  artifacts). `DESIGN.md`, `/style-guide`, the bundled CSS, and the desktop/mobile/tablet visual
  baselines were updated intentionally (provenance pills, quality table, limits, routing previews,
  and safety/deferred/stopped states; the desktop baseline height pin was raised for the taller
  guide). Provenance CSS lives as a shared component in `03-cards-header.css` to respect the
  file-size ratchet. Validation: full Jest at 100% backend coverage (94 suites, 1,211 tests),
  frontend Vitest thresholds (96.19% statements / 87.59% branches / 96.48% functions / 98.12% lines
  against the 94/85/94/94 gate, 541 tests including new provenance and settings-UX suites), the
  frontend build and bundle budget, all blocking design/size/dead-code/baseline/coverage-ignore/
  architecture/complexity guards, JS/CSS/HTML/Markdown lints, dashboard smoke, the updated visual
  baselines, and sensor pytest all passed. No live provider secret exists in this environment, so
  the one-time live text/vision capability smoke for Cloudflare and NVIDIA is recorded as not run
  (mocked in CI; not a blocker). Claude Opus 4.8 reviewed the actual repository diff at high effort
  and found no high-confidence must-fix issues; two low-confidence UX follow-ups were addressed
  proactively (the environment-target provenance slot is a block container so its disclosure nests
  validly, and cap/allowance fields whose paired Unlimited toggle is checked no longer block save on
  a stale value). CI results are recorded on merge.

- PR #175 — NVIDIA hosted NIM (Provider Quality & Routing PR 5). NVIDIA ships as the stable
  provider `nvidia` through the shared OpenAI-compatible adapter at the fixed hosted endpoint
  `https://integrate.api.nvidia.com/v1/chat/completions`, with a write-only API key and the editable
  default model `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (no browser-provided base URL, no
  self-hosted NIM). Nemotron reasoning models toggle chain-of-thought through the OpenAI-compatible
  `chat_template_kwargs.thinking` flag derived from the per-task reasoning level (health checks
  disable it); non-reasoning models are unaffected, and reasoning is threaded through the interactive
  runtime, the Python report bridge, the capability runner, and the provider-test route. Text and
  vision verify under the PR2 capability-signature contract (tiny fixture), counting against NVIDIA
  `health_check`/quality plus the separate capability allowance and exempt from production API fuel.
  NVIDIA joins the default chain after Gemini, but existing v2 installs receive it dormant
  (enabled, no key) without reordering saved operator routing; it is selectable/executable only when
  enabled, configured, and capability-verified. Non-JSON gateway (5xx HTML) bodies now map to
  HTTP-status errors with retry-after across all OpenAI-compatible providers. The Settings card
  reuses the write-only key lifecycle (`0600`, backup/diagnostics-excluded, never returned/logged),
  and all API provider cards were unified to the compact inline-label style. Validation: full Jest
  at 100% backend coverage (92 suites, 1,198 tests), frontend Vitest thresholds, all blocking
  design/size/dead-code/baseline/coverage-ignore/architecture/complexity/bundle guards,
  JS/CSS/HTML/Markdown/Python lints, dashboard smoke, sensor pytest, and the frontend build passed;
  the non-blocking visual-regression baselines are unchanged (style-guide/login rendering
  untouched). External traffic is fully mocked in CI and no live secret is required; the one-time
  live text/vision capability check is recorded as not run because no operator NVIDIA key exists in
  this environment (not a blocker). Claude Opus 4.8 reviewed the actual repository diff at high
  effort with no findings. Cloudflare Workers AI shipped separately in PR #174.
- PR #174 — Cloudflare Workers AI implementation. It adds the dormant `cloudflare` provider with default
  `@cf/google/gemma-4-26b-a4b-it`, validated Account ID, write-only token, fixed
  OpenAI-compatible Workers AI endpoint, and explicit tiny text/vision capability checks. The
  checks use provider `health_check`/quality accounting and the separate capability allowance;
  unchanged results are reused and failed results do not auto-loop. NVIDIA and provenance remain
  out of scope for this PR. Claude Opus 4.8 high-effort review of the actual diff found two issues
  before PR creation: blank Account IDs incorrectly blocked unrelated routing saves, and manual
  retest no longer forced a fresh non-Cloudflare check. Both were fixed and covered. Local full
  backend/frontend coverage, lint, build, design, smoke, and visual checks passed. GitHub CI
  passed: Node tests, Python tests, config/docs lint, and visual-regression burn-in. Live smoke is
  not run without an operator-provided credential.
- PR #173 — configurable limits and provider quality. Provider
  and product caps are normalized as `0` (disabled) or explicit Unlimited (`null`), with
  minute-based intervals and installation-local durable daily counters independent of the
  diagnostic attempt ring. API-only product ceilings exclude Agy/Copilot calls, and capability
  subtests draw from their own allowance and count against provider `health_check`/quality without
  consuming the production global API ceiling. Provider quality has sanitized provider/model/category
  aggregates for Today, 7 days, and Since reset; reset baselines never restore allowance. Cloudflare,
  NVIDIA, and final provenance surfaces remain later PRs. Validation: full Jest suite at 100% backend
  coverage (verified under both UTC and a negative-offset local timezone to keep local-day accounting
  deterministic in CI), frontend Vitest thresholds, all blocking design/size/dead-code/baseline/
  coverage-ignore/architecture/complexity/bundle guards, JS/CSS/HTML/Markdown/Python lints, dashboard
  smoke, and the frontend build passed. Visual-baseline finalization for the new style-guide section
  remains with the PR 7 design pass. Claude Opus 4.8 reviewed the actual repository diff at high
  effort; its high-confidence finding was fixed before merge by restoring image-size, permission,
  and HTTP 408 classification parity so retry shaping, cooldowns, and quality use the same result.
- PR #171 — canonical tracker and Provider Quality & Routing contracts. Claude Opus 4.8 reviewed
  the repository diff at high effort with no findings. Markdown, Node, Python, and visual CI checks
  passed before merge.
- PR #172 — CLI split and routing semantics (Provider Quality & Routing PR 2). Settings migrate
  atomically to version 2 routing entries: distinct provider entries followed by exactly one final
  Skip or Stop action. Agy CLI and Copilot CLI are separate providers with global Oracle
  model/effort/limits/capability/telemetry identity; legacy per-terrarium CLI modes remain the
  Oracle-disabled path. Verified-only routing defers unverified/unavailable providers through Skip
  and never invokes a CLI implicitly (enforced in both the interactive runtime and the report
  bridge). A single-flight first-pass combined text/vision reverification runs once per configured
  provider — automation waits, manual calls receive `ORACLE_REVERIFICATION_IN_PROGRESS` — using a
  separate Unlimited-by-default capability-test allowance exempt from the production API ceiling.
  Stop markers live in a dedicated auth-protected, non-age-evicting fingerprint store enforced
  before provider calls (durable across >1,000 rotating queue updates). Cloudflare, NVIDIA, durable
  quality accounting, and provenance persistence remain later PRs and are not selectable here.
  Claude Opus 4.8 reviewed the actual repository diff at high effort; both high-confidence findings
  were fixed before merge (report bridge now gates CLI providers on capability verification; vision
  and timeline-batch Stop fingerprints use a stable image identity instead of live-telemetry
  prompts). Full backend coverage, frontend coverage, build, design/size/dead-code/baseline/
  architecture/complexity/coverage-ignore checks, JS/CSS/HTML/Python/Markdown lints, smoke, visual,
  and sensor pytest all passed; required CI checks passed before the squash merge.

### Peer review

Claude Opus 4.8 reviewed the implementation plan twice. Incorporated findings:

- prevent verified-only upgrade routing from stranding existing installs;
- move capability-test allowance into the same PR as reverification;
- explicitly handle manual requests during startup reverification;
- use a dedicated non-evicting Stop store with read-side enforcement;
- define fingerprints for every stable task;
- map old `none` to Stop rather than changing it to retryable Skip;
- move cap authority off the truncated attempt ring;
- unify failure classification;
- make API-vs-CLI accounting explicit;
- test concurrency, migration, more-than-500-call accounting, and more-than-1,000-queue-item Stop
  durability.

Final review verdict: implementation-ready.

## Ollama delivery phase — issue #235

This phase adds a dormant native `ollama` Oracle provider. The approved scope is native Ollama
only; Azure and custom OpenAI-compatible providers are deferred. This section is the canonical
contract for the four milestone PRs below. PR 1 is documentation and contract work only and does
not activate runtime behavior.

### Approved delivery contract

- **Surface and eligibility:** Ollama is vision-only for timeline analysis, upload/photo-award
  scoring, and resident reference scoring. `health_check` is internal capability/health traffic,
  not a user-facing task. Vision capability alone makes Ollama eligible. Provider eligibility must
  be generalized so every provider is eligible for each supported task only when that provider's
  capability for that task is verified; no provider-specific hard-coded task exception is allowed.
- **Model and protocol:** The default and editable model is `qwen2.5vl:7b`. Native chat uses
  `stream: false`, `format: "json"`, `num_ctx: 8192`, and `temperature: 0.1`. No tools are needed.
  Malformed JSON or a response with the wrong shape is a provider failure and falls through to the
  next eligible vision provider.
- **Endpoint:** The Owner configures an `http` or `https` origin URL. The UI may show the sample
  `http://100.64.0.10:11434`; it is not a default or stored project endpoint. The client appends
  fixed native paths `/api/chat`, `/api/tags`, and `/api/pull`. Reject URL credentials, path,
  query, or fragment input. Allow LAN, Tailscale, and loopback origins, but reject redirects and
  link-local, cloud-metadata, multicast, broadcast, and unspecified destinations. A persistent HTTP
  warning is required, especially when a token is configured.
- **Authentication and consent:** The optional Bearer token is write-only. Saving a new or changed
  endpoint requires explicit acknowledgement that selected vision images, prompts, and telemetry,
  including automation traffic, will be sent to that host. The endpoint changes neither camera
  storage nor the destination of stored images. The privacy notice/version update is deferred to a
  later implementation PR.
- **Images and batching:** Provider-specific vision limits are a maximum 2,000-pixel long edge for
  one image and reduced dimensions for batches. Ollama batching is disabled initially. Existing
  full-resolution camera storage and API-safe derivative rules remain unchanged.
- **Limits and settings:** Provider/task limits default to Unlimited and are configurable per
  provider and task. Settings list installed models; the model ID is editable; a pull is explicit,
  confirmed, and uses the saved Model ID. Pull progress is durable and server-visible. There are no
  automatic pulls, deletion, catalog, autoselection, cancellation, or VRAM scheduler features in
  this phase.

### Four-PR milestone ledger

1. **PR 1 — docs/contracts current.** Record this approved delivery contract; no code or runtime
   activation.
2. **PR 2 — provider foundation.** Add dormant Ollama registration, native endpoints, generalized
   task-support eligibility, vision limits, JSON validation/fallback, health checks, and telemetry.
3. **PR 3 — Owner setup workflow.** Add secure origin/token settings, validation and HTTP warning,
   changed-endpoint acknowledgment, model listing/editing, explicit confirmed pull/progress, and
   configurable Unlimited provider/task limits.
4. **PR 4 — vision integration, privacy disclosure/consent version, validation.** Integrate vision,
   verify automation and unchanged camera storage/destination, add the versioned privacy disclosure
   and consent, and complete mocked contract/security/routing/settings validation.

PR 1 validation is documentation-only. Each later milestone must append its PR, review findings,
tests, and sanitized validation evidence to this ledger without recording endpoints, tokens,
prompts, images, or provider response bodies beyond approved UI sample text.

### Delivery status and validation (2026-07-17)

All four milestones are implemented in one delivery. Ollama ships **dormant**: disabled by default,
absent from every saved routing chain, and only selectable once an operator enables, configures
(endpoint + verified vision), and re-accepts the updated beta privacy/data-flow notice.

- **Foundation:** `ollama` registry provider (`auth: 'ollama'`, `supportedTasks: ['vision']`,
  `requiresEndpoint`); generalized `providerSupportsTask`; settings **version 3** with a safe
  v2→v3 migration that preserves saved routing/keys/verified hosted providers; SSRF-safe origin
  helper (`lib/llm/ollama-endpoint.js`) allowing LAN/loopback/Tailscale and rejecting
  credentials/paths/redirects/link-local/metadata/multicast/broadcast/unspecified with DNS-rebinding
  and manual-redirect protection; native adapter (`lib/llm/providers/ollama.js`) for `/api/chat`,
  `/api/tags`, `/api/pull`; optional write-only Bearer token; Unlimited default budgets; Ollama
  excluded from hosted API/product fuel ceilings.
- **Runtime:** Ollama routed via the native adapter with provider-specific 2000px single-image
  preparation (derivative ladder extended to 2000); timeline batching disabled for Ollama; vision
  capability verified by JSON-object shape with text terminally unsupported; a structurally
  unsupported capability never re-enters reverification.
- **Operator workflow:** Owner-only `GET /api/oracle/providers/:provider/models` and
  `POST`/`GET /api/oracle/providers/:provider/pull`; a durable `0600` single-active pull-job store
  under the auth directory with restart→`interrupted` and no auto-resume; Settings card with an
  origin field + changed-endpoint acknowledgement, reactive HTTP warning, optional write-only token
  (cleared on a confirmed endpoint change), editable model id, installed-model listing, and a
  confirmed pull with durable progress that resumes on panel load; Arcadia keeps these routes
  `explain_unavailable` with no outbound calls.
- **Consent:** `BETA_PRIVACY_NOTICE_VERSION` bumped to 2 with wording disclosing a keeper-configured
  local/private-network AI endpoint; the existing AI execution gate re-blocks foreground and
  automated AI until re-consent.

Validation (local gate suite, all green): full Jest **220 suites / 3,245 tests at 100% backend
coverage**; frontend Vitest **77 files / 634 tests** above the 94/85/94/94 thresholds; Arcadia Jest
(23 suites / 382 tests) and the Arcadia browser journey; dashboard smoke; backup/restore;
`check:design/size/deadcode/architecture/complexity/baseline/coverage-ignores/bundle/html-drift/`
`server-wiring/vendor-chart/local-ci-parity/release-dry-run-parity`; JS/CSS/HTML/Markdown/YAML/
shell/Docker lints; sensor pytest (40, 93.78%) and vision pytest (401, 100%). The main-app bundle
budget was raised 440,000→442,000 bytes for the new provider card (no heavy dependency). Follow-ups:
live-provider smoke on a real Ollama host and regenerating the non-blocking visual baselines for the
Ollama Settings card.

## LLM-experience overhaul phase — issue #238

This phase replaces the legacy per-terrarium analysis-engine / mixed-benchmark experience with a
single Oracle-governed **role-membership** model, makes computer vision an always-on complementary
layer, and makes AI re-analysis an explicit LLM-only action. It removes the manual benchmark
"merry-go-round" entirely. This section is the canonical contract for the five milestone PRs below.
PR1 is documentation, frozen contracts, and passing characterization/fixture tests only; it does not
change runtime behavior.

### Approved product contract

- **Computer vision is always-on and complementary.** Deterministic CV analysis runs and persists
  for every eligible frame/upload regardless of Oracle enabled state, safety/privacy consent, or
  provider availability. "CV-only" means the observation still carries current deterministic
  analysis — never that analysis was skipped. CV output (color/green metrics, motion, condensation,
  sharpness, zones, camera-viewpoint context, and sensor telemetry) remains the grounding input for
  every eligible LLM call through the shared CV→prompt grounding seam, so future CV improvements
  benefit LLM analysis automatically. The system must never invoke an LLM when CV grounding failed,
  and must never fabricate CV fields.
- **Oracle `enabled` is the sole LLM-enrichment switch.** When Oracle is disabled the app is in an
  explicit CV-only state: no provider calls, no fallback, and no legacy CLI path. The per-terrarium
  `analysisMode`, `llmMode`, and `llmTaskRouting` config fields are removed.
- **Re-analyze is LLM-only.** The Re-analyze action is offered only when an LLM re-analysis can
  actually run for that item; otherwise it is hidden (not shown-then-failed). The UI distinguishes
  the cause (LLM disabled vs. consent pending vs. no verified provider, etc.) using the reason
  taxonomy below. Normal CV observation cards, deterministic measurements, and CV-only provenance
  stay visible in every state.
- **Legacy removal.** The manual model benchmark (routes, modal, synthetic fixtures, persistence,
  fuel policy, authorization/AI-gate entries, Arcadia route declarations, frontend seams, and audit
  evidence) and the legacy mixed-routing helpers are removed. Historical benchmark result files on
  disk are never scanned, rewritten, migrated, or deleted. Agy CLI and Copilot CLI remain first-class
  **credentialless** Oracle providers (no stored API key; still explicit authenticated subprocesses).

### Role-membership model

- Roles are exactly `vision`, `critical_care`, and `general` (canonicalized and deduplicated).
- Task → role map:
  - `vision` → `vision`
  - `care_sheet`, `diagnostic` → `critical_care`
  - `report` and any future explicitly-registered text task → `general`
  - `health_check` → internal only; it has no user-facing role and is forced to minimal reasoning.
- Each Oracle provider may be assigned any subset of the three roles. The single global ordered
  `routing` chain continues to define fallback order, and its position is honored **within** each
  role: a task's effective chain is the global order filtered to providers assigned that task's role
  (and otherwise eligible), preserving the global terminal Skip/Stop action.
- A provider is effective for a task only when it is: present in `routing`, assigned the task's role,
  structurally supports the task, fully configured, and has the required verified capability
  (`vision` capability for vision, `text` capability for critical_care/general). Capability
  verification, budgets, cooldowns, Skip, and Stop semantics are unchanged.
- Unknown tasks fail closed (they must not silently resolve to `health_check`).
- **`roles: []` means "assigned to no user-facing role," never "unrestricted"** (Oracle ruling,
  strict semantics): a provider with empty roles is excluded from every user-facing task even when it
  is present in `routing`. Role checks are conjunctive with structural support, so an empty set is not
  a wildcard. `health_check` remains internal and roleless (any routed provider may serve it); unknown
  tasks fail closed. Skip/Stop terminal semantics are unchanged. This keeps failure safe (care data or
  images are never sent to an unintended provider) and avoids the non-monotonic surprise where
  assigning one role would remove access to the other two.
- **Add-provider UX contract:** because empty roles serve nothing, the routing UI must, when a provider
  is selected into the chain, atomically default its roles to all of its structurally-supported roles
  (Ollama defaults to `vision` only) and save them together — a routed provider must never persist with
  `roles: []` by accident.
- **Sequencing (Oracle ruling):** role-filtered routing activation must ship **atomically with the
  role-assignment UI**, never before it. Activating strict filtering while operators cannot yet assign
  roles would let a newly-routed roleless provider silently serve nothing. The execution cutover
  (runtime + report bridge role filtering) is therefore bundled with the Settings role controls.

### Frozen v4 settings schema

`ORACLE_SETTINGS_VERSION` becomes `4`. The routing array and terminal action are unchanged; role
membership attaches to each provider as a `roles` array. `taskReasoning` remains task tuning, not
routing, and drops the user-facing `health_check` entry.

```json
{
  "version": 4,
  "enabled": true,
  "strategy": "strict_fallback",
  "routing": [
    { "kind": "provider", "id": "gemini" },
    { "kind": "provider", "id": "ollama" },
    { "kind": "provider", "id": "agy-cli" },
    { "kind": "skip" }
  ],
  "providers": {
    "gemini": {
      "enabled": true,
      "roles": ["vision", "critical_care", "general"],
      "model": "gemini-flash-latest",
      "key": "",
      "keyUpdatedAt": null,
      "accountId": null,
      "endpoint": null,
      "effort": null,
      "budgets": {},
      "capabilities": {}
    },
    "ollama": { "enabled": true, "roles": ["vision"], "model": "qwen2.5vl:7b", "endpoint": null },
    "agy-cli": { "enabled": true, "roles": ["general"], "model": "agy-gemini-3.5-flash-high", "effort": "high" }
  },
  "taskReasoning": { "vision": "low", "care_sheet": "medium", "diagnostic": "medium", "report": "low" },
  "productBudgets": {},
  "capabilityTestAllowance": { "dailyCap": null },
  "skipWarningPasses": 4
}
```

The configuration signature must not change when only `roles` change (roles are routing intent, not a
capability-relevant provider configuration), so a role edit never resets a verified capability.

**Frozen reasoning-defaults policy.** Fresh installs derive per-task reasoning from the role: `vision`
and `general` default to `low` effort when the provider supports reasoning, and `critical_care`
(care sheets and diagnostics) defaults to `medium`; `health_check` stays internal `minimal`.
Providers without reasoning support ignore this. Migration preserves any existing keeper-set
`taskReasoning` overrides rather than overwriting them with the new defaults.

### Deterministic v3 → v4 migration

Migration is idempotent and preserves current behavior:

| v3 input | v4 result |
| --- | --- |
| Provider before the terminal action, structurally vision-capable, stored vision status ≠ `unsupported` | Gains `vision` in `roles` |
| Provider before the terminal action, structurally text-capable, stored text status ≠ `unsupported` | Gains `critical_care` and `general` in `roles` |
| Provider absent from saved `routing` | `roles: []` |
| Existing routing order and terminal action | Preserved verbatim |
| `analysisMode` / `llmMode` / `llmTaskRouting` (config.json) | Dropped on next normalized write; CV always runs, Oracle `enabled` is the only LLM switch |
| Already-v4 document | Roles are never recomputed; an explicit empty `roles: []` stays empty |

Role seeding does not require `verified`; `failed`, `unknown`, and `reverification_pending` are
transient operational states, not user intent. v1→v2 and v2→v3 migrations run first, then v3→v4.
Repeated normalization preserves roles, routing order, credentials, budgets, capability
timestamps/results, and configuration signatures. Writes remain atomic `0600`.

### Runtime derivation (single implementation)

One pure helper derives a task's effective chain and is consumed by the interactive runtime
(`lib/services/oracle-runtime.js`), the Python report bridge (`scripts/oracle_prompt.js`), and the
Settings routing previews (`lib/services/oracle.js`):

```text
task → explicit taskRole → normalize global routing → keep providers assigned to that role
     → apply capability/configuration/live-gate (cooldown/budget) checks
     → preserve the global terminal action
```

Reverification and availability are role/task scoped: an Ollama vision recheck must not block report
generation. The legacy shared subprocess executor is retained but renamed (e.g.
`runLocalCliProvider`) and is only ever invoked through an enabled, role-assigned, verified Oracle
provider entry — never as an Oracle-disabled or capability-unverified fallback.

### CV-first orchestration

Deterministic CV runs and persists before Oracle is considered. Consent, Oracle-enabled, and
provider-eligibility checks move inside the LLM-enrichment branch so that mixed routes (upload,
analyze-latest, catch-up, caretaker-note) still perform their useful non-LLM work when AI is blocked.
The route-level AI execution gate is narrowed accordingly; purely-generative routes
(care-sheet/target/diagnostic generation, resident photo score) stay gated.

### Re-analyze availability contract

The server derives availability with the exact execution-eligibility helper, rechecked at POST time,
and exposes only transient response metadata (never persisted observation fields, provider IDs, keys,
capability errors, prompts, paths, or terminal fingerprints):

```json
{ "available": false, "role": "vision", "reason": "oracle_disabled", "retryable": false }
```

Reason taxonomy: `settings_unavailable`, `oracle_disabled`, `safety_acceptance_required`,
`privacy_consent_required`, `reverification_pending`, `role_unassigned`, `no_verified_provider`,
`temporarily_limited` (all eligible providers budget/cooldown-blocked), `cv_grounding_unavailable`,
`terminal_stop`, `input_unavailable`, and the single frozen Demo state `demo_simulated`. The taxonomy
is exactly these twelve codes; Arcadia's deterministic simulator always reports `demo_simulated`
(there is no separate `demo_unavailable` code).

### Demo behavior

Arcadia keeps deterministic simulated re-analysis as a distinct `demo_simulated` execution state with
zero network/filesystem/provider access; global Oracle-disabled state must not accidentally disable
the simulator. `llmMode` is removed from `lib/arcadia/scenario-config.js` and from simulated-result
mode selection.

### Provider quality as live operational evidence

Quality becomes live operational evidence grouped by role/provider/model with availability and
sanitized failure categories. `health_check` is excluded from user-role quality. Skips are counted
separately from attempted failures and must not affect failure rate, backed by durable skip counters
(the current 500-entry recent-attempt ring is insufficient for the seven-day window). Detailed
failures remain in a collapsed disclosure.

### Five-PR milestone ledger

1. **PR 1 — contract & characterization (docs + passing tests only).** This section, the frozen v4
   schema, task→role map, migration fixtures, unavailable-reason taxonomy, Demo and CV-failure
   behavior, and terminal-fingerprint inputs; passing characterization/golden-fixture tests only (no
   skipped or expected-failing tests); no runtime activation.
2. **PR 2 — additive v4 schema foundation.** v3→v4 migration, public role metadata, and the pure
   task-role and role-chain derivation helpers, preserving current execution behavior and deleting no
   terrarium config field yet.
3. **PR 3 — atomic execution & UI cutover.** Activate role-filtered routing in the runtime and the
   report bridge **together with the Settings role-assignment UI** (Oracle ruling: routing filtering
   must not activate before operators can assign roles, or a newly-routed roleless provider would
   silently serve nothing); CV-first orchestration and consent relocation; remove `analysisMode`,
   `llmMode`, `llmTaskRouting`, mixed helpers, and the legacy fallback/status while keeping Agy/Copilot
   as explicit providers; add role controls (defaulting a newly-selected provider to all its
   structural roles) and remove engine/model-selection and benchmark controls (frontend and backend
   together); add sanitized availability metadata and Re-analyze gating. The role-based reasoning
   defaults landed early (see delivery status) to shrink this PR.
4. **PR 4 — live quality / operational evidence.** Role/provider/model grouping, health_check
   exclusion, separate durable skip accounting, and skip-vs-failure distinction.
5. **PR 5 — design & visual completion.** `DESIGN.md`, `/style-guide`, responsive/a11y states,
   browser seams, visual baselines, and final cross-surface copy.

Each implementation PR appends its PR number, review findings, tests, and sanitized validation
evidence to this ledger. External providers stay mocked in CI; no endpoints, tokens, prompts, images,
or provider response bodies are recorded.

### Delivery status

- **PR 1 (2026-07-18):** Contract frozen in this section; v1/v2/v3 migration input fixtures and a
  schema/well-formedness test added. No runtime change. Validation recorded on PR.
- **PR 2 (2026-07-18):** Additive v4 schema foundation — `ORACLE_SETTINGS_VERSION=4`, per-provider
  `roles` with deterministic idempotent routing-scoped seeding from original stored capability
  statuses, and pure `taskRole()`/`roleChainForTask()` helpers (not yet wired). Behavior-preserving.
  Merged as #277 after Oracle review; full local gate green (jest 100%).
- **PR 3a-reasoning (2026-07-18):** Landed the frozen role-based reasoning-defaults policy in the
  runtime: `defaultReasoningForTask` is now role-derived (vision/general → low, critical_care → medium,
  health_check → minimal, unknown → null) and reports no longer escalate reasoning by cadence. This
  closes the gap between the frozen v4 contract and the runtime ahead of the execution cutover. Full
  local gate green.
- **Benchmark removal (2026-07-18):** Removed the legacy LLM model-benchmark "merry-go-round" —
  `POST /api/llm/benchmark` and `GET /api/llm/benchmark/latest` routes, `lib/llm-benchmark.js` and its
  fixtures, the benchmark modal/button and `public/app/features/llm-benchmark*`, the `benchmark` fuel
  policy, and the benchmark authorization/AI-gate/Arcadia-contract/audit entries — while keeping
  `GET /api/llm/modes`, the reusable `.benchmark-modal` CSS component, and all historical benchmark
  result files untouched. `DESIGN.md`, `/style-guide`, and `docs/frontend-architecture.md` updated.
  Full local gate green (jest 100% / 3,448 tests, frontend Vitest 667, static/design/size/deadcode/
  architecture/complexity/server-wiring/parity, lints, smoke 7/7, arcadia jest 382 + browser, bundle
  budget — main-app JS shrank). Visual baselines are non-blocking burn-in (regenerate in the canonical
  environment).
- **PR 3 — atomic role cutover (2026-07-18):** Activated role-filtered routing in the interactive
  runtime (`lib/services/oracle-runtime.js`) and the Python report bridge (`scripts/oracle_prompt.js`)
  through the shared pure `roleChainForTask`/`eligibleForTaskNow` helpers (new
  `lib/llm/oracle-eligibility.js`), together with the Settings role-assignment UI (new
  `public/app/features/settings/oracle-roles.js`: per-provider Vision/Critical care/General
  fieldsets, structural show/disable from server-derived `structuralRoles` metadata, add/reselect
  defaulting to all structural roles, canonical payload, and a `role_unassigned` routing-preview
  status). STRICT empty-roles semantics: `roles: []` serves no user-facing task. `normalizeTask`
  unknown → `null` (fail closed, no fetch/spawn; typed `ORACLE_TASK_UNSUPPORTED`). Reverification is
  task/capability-scoped (`providersRequiringReverification(settings, task)`), single-flight per task,
  persisted via a locked fresh-read compare-and-merge on the configuration signature; a verified
  provider serves the task even while a same-role peer is pending, and pending providers are still
  progressed in the background. The Oracle queue lock was hardened for use across bounded provider
  calls: a token-owned renewable-free lease (every locked section is one bounded call/read-modify-
  write under the 10-min stale lease), token-verified release with rename-back on a reclaim race,
  owner-write-failure cleanup, EEXIST→busy on reclaim, and legacy/leaseless locks aging out by mtime.
  All eligibility-changing settings writes (routing, key save/delete, provider-test capability/status)
  are serialized under that lock with CAS; every provider/CLI dispatch re-reads fresh settings and
  re-checks role eligibility + cooldown/budget gates immediately before dispatch; provider fetches and
  the report-bridge CLI have bounded timeouts clamped below the lease. `analysisMode`/`llmMode`/legacy
  CLI behavior are intentionally UNCHANGED in this PR (CV-first + legacy removal are the next PR).
  Validation (full local gate, CI billing-disabled so local is the record): jest **237 suites /
  3,550 tests at 100% backend coverage**; frontend Vitest 95.99/86.39/96.21/98.23 (gate 94/85/94/94);
  arcadia jest 382 + browser; smoke 7/7; sensor pytest 40; vision pytest 401; build:frontend;
  size(1200/1200)/deadcode/architecture/complexity/html-drift/bundle/server-wiring/local-ci-parity;
  JS/CSS/HTML/Markdown lint. Oracle reviewed the diff across multiple rounds; all high-confidence
  findings (lock races, fetch/CLI timeouts, TOCTOU on dispatch and settings writes, reverification
  scoping, legacy-lock aging) were addressed. Visual baselines remain non-blocking burn-in
  (regenerate in the canonical environment).
- **PR 4A — CV-first fail-closed (first slice) (2026-07-18):** Made computer vision the mandatory
  deterministic grounding for every LLM vision call and removed the legacy LLM-metric fabrication
  fallback. `analyzeImageWithAgy` (`lib/services/uploads.js`) now throws typed
  `CV_GROUNDING_UNAVAILABLE` when the CV analyzer returns nothing, returns no `color` block, or is
  structurally malformed — the CV-grounding prompt construction is wrapped so any structural failure
  (e.g. a null `color.zones` entry that would otherwise crash untyped) fails closed BEFORE the LLM is
  invoked — and the observation record is now built directly from CV metrics with no
  fabricated-from-LLM color/zones/condensation/motion fallback. Callers fail closed without dropping
  welfare data: the background upload path (`routes/uploads.js`) persists a retryable
  `CV_GROUNDING_UNAVAILABLE` "unavailable" placeholder (idempotent, file-identity-gated, with
  reason-aware keeper copy in `appendUploadAnalysisUnavailableObservation`), and `/api/analyze-latest`
  returns a typed `503 {code:'CV_GROUNDING_UNAVAILABLE', retryable:true}` instead of a generic 500
  (live frames stay unrecorded so scheduled catch-up/automation retry them). `analysisMode`,
  event-sourcing, `ORACLE_DISABLED`, consent relocation, and LLM-only re-analyze are intentionally
  UNCHANGED here (deferred to the remaining PR4B/4C slices). Validation (full local gate; CI
   billing-disabled so local is the record): jest **237 suites / 3,554 tests at 100% backend
   coverage**; check:size (1196/1200)/complexity/deadcode/architecture; eslint. Oracle reviewed the
   diff across three rounds; both high-confidence findings (a truthy-but-malformed CV object reaching
   the LLM then crashing untyped, and the malformed nested `color.zones` crash) were fixed and
   re-approved. Visual baselines unaffected.
- **PR 4B0 — shared observation-log mutation lock (data-integrity prerequisite for PR4B) (2026-07-19):**
  Routed every writer of a `${date}-observations.jsonl` file — Node upload/catch-up/automation/keeper/
  feedback/award/caretaker/reanalyze/restore/demo AND the Python CV analyzer — through ONE shared,
  cross-process, byte-preserving observation-log store guarded by a language-agnostic on-disk mutation
  lock (`lib/fs-mutation-lock.js` extracted from the Oracle queue; `lib/observation-lock.js` +
  `lib/observation-log-store.js`; mirrored byte-for-byte by `vision/observation_lock.py` +
  `vision/observation_log_store.py`). The store re-reads → validates → mutates → durably writes
  (atomic temp+rename, fsync, short-write fail-closed, strict single-stat tail check) under the lock,
  so concurrent writers can never lose or duplicate a welfare record and a reader never sees a torn
  file. Highlights: a single locked update-or-append (`upsertObservationEntry`) closes the reanalysis
  rewrite-then-append duplicate race; feedback matches ONLY by exact normalized image identity (the
  stale cross-file basename fallback is removed, verified behavior-preserving because every production
  caller sends the full stored image path); backup **restore** now performs a compare-and-swap against
  an apply-time existence+sha256 baseline (persisted once per job and reused on every resume), fail-stops
  with a typed `RESTORE_CONFLICT` 409 that blocks auto-resume rather than silently overwriting a
  concurrent append, and still idempotently recovers a crash-after-replace; the per-session **demo
  workspace** gained a lifecycle lock kept OUTSIDE the swappable tree so reset/delete/sweep and every
  simulator write (and the per-request activity bump) are mutually exclusive with the tree swap. An
  inventory gate (`scripts/check-observation-writes.js`, wired into local-CI + ci.yml) proves every
  observation write goes through the store, and real Node↔Python multi-process evidence
  (`tests/observation-lock-multiprocess.test.js`) demonstrates no lost/duplicated rows, exactly-one
  conditional append, cross-language stale-lock reclaim, and wholly-old-or-wholly-new snapshots — that
  evidence caught and fixed a real lost-write bug (an unwrapped `statSync` on a peer's lock release).
  Validation (full local gate; CI billing-disabled so local is the record): jest **246 suites / 3,711
  tests at 100% backend coverage**; vision pytest **427 at 100%**; eslint/ruff/yamllint;
  check:size/complexity/deadcode(knip 0)/architecture/observation-writes/baseline/coverage-ignores/
  local-ci-parity/server-wiring. Oracle reviewed the diff across multiple rounds (two REQUEST-CHANGES
  cycles covering the reanalysis/feedback/tail-stat fixes, the restore CAS design, the demo lifecycle
  lock design, and then a production-wiring gap, two fail-open existence checks, a preview TOCTOU, a
  crash-recovery router gap, and a sweep/activity linearization gap) — all resolved and finally
  approved. `analysisMode` removal, event-sourcing, `ORACLE_DISABLED`, consent relocation, and the
   LLM-only re-analyze behavior itself remain deferred to PR4B/4C.
- **PR 4B — LLM-only manual re-analyze on the locked store (2026-07-19):**
  Manual "Re-analyze" is now an LLM-only overlay on the stored CV grounding: CV is NEVER rerun.
  `reanalyzeStoredObservationWithLlm` (extracted in `lib/services/uploads.js`) rebuilds ONLY the
  LLM-owned fields (narrative/positives/observations/concerns/summary, resident_*, wetness,
  insect_activity, provenance, caretaker_insights) from the stored `color`/`motion`/`condensation`
  grounding, preserving image identity + capture time, every deterministic CV metric, keeper
  feedback/confirmations, `photo_award_score`, timelapse flags, and unknown fields verbatim; it fails
  closed with `CV_GROUNDING_UNAVAILABLE` when the stored row has no color block and requires
  role-routed Oracle (`requireOracleRouting:true`) so a disabled/unreadable Oracle can never fall
  through to the legacy CLI (guarded in `lib/services/oracle-runtime.js`). A new availability taxonomy
  `visionTaskAvailability` (`lib/oracle-runtime-availability.js`, injected into the runtime) returns
  `{available,role:'vision',reason,retryable}` over the frozen reason set, backing both a preflight in
  `reanalyzeObservation` and a new read-only `GET /api/observation/reanalyze/availability`
  (arcadia-contract + authorization wired). The locked commit re-verifies the CV grounding INSIDE the
  upsert `match` predicate (fingerprint over color/motion/condensation), so a concurrent grounding
  change or a vanished row causes NO write and the matched row's bytes stay verbatim (409 stale vs 404
  missing decided by a post-commit re-read); a stale `safety_outcome` is dropped when the fresh overlay
  omits it; and post-preflight dispatch races (reverification/defer/stop/gating) map to the taxonomy
  503/409 instead of an opaque 500. Frontend: the "Re-analyze" control on both the observations and
  uploads surfaces is HIDDEN until a per-(terrarium,date,image) availability probe confirms it will run
  (`public/app/features/reanalyze-availability.js` + pure helpers in `observation-actions.js`), and the
  confirm copy now states CV metrics/capture time/confirmations are preserved. Validation (full local
  gate; CI billing-disabled so local is the record): jest **248 suites / 3,771 tests at 100% backend
  coverage**; frontend vitest **744 tests** above thresholds; eslint/complexity(≤120)/size(≤1200)/
  knip(0)/architecture/server-wiring/coverage-ignores/baseline all green (vision Python untouched).
  Oracle reviewed the diff across three rounds (a BLOCK for a stale-grounding reserialize-on-reject
  append-only violation, an incomplete dispatch-race error taxonomy in two successive shapes, and a
  stale-provenance leak — all fixed) and finally approved (SHIP). Follow-up (accepted, non-blocking):
  the reanalyze file-fallback still reuses the shared `findObservationFileForImage` basename lookup when
  a date's log file is absent — exact row identity prevents any wrong-row write, worst case is a false
  409; tightening it is out of PR4B scope. `analysisMode` removal, event-sourcing, `ORACLE_DISABLED`
  typed errors, consent relocation, and the catch-up/automation/report bridge remain deferred to PR4C.
- **PR 4C-0 — exact-identity re-analyze file-fallback (PR4B follow-up) (2026-07-19):**
  Tightened the manual re-analyze cross-file lookup so a missing date log can never resolve to a
  different image that merely shares a basename. `findObservationFileForImage` gained an opt-in
  `exact` option (full resolved-path identity, no basename fallback) that only `resolveReanalysisTarget`
  passes; every other caller keeps the lenient basename fallback unchanged. Local to
  `lib/services/observations.js`; row-level identity was already exact, so this closes the last
  basename-only path a re-analyze could follow (previously at worst a false 409). Oracle endorsed this
  as the independent first slice of the PR4C cutover, to land before the behavioral runtime cutover.
  Full local gate green: jest **248 suites / 3,773 tests at 100% backend coverage**;
  eslint/complexity/size/knip/architecture. First slice of PR4C; the atomic runtime cutover
  (always-persist CV grounding, LLM-only consent gating, typed `ORACLE_DISABLED`, `analysisMode`/legacy
  removal with Agy/Copilot kept as explicit providers) and the deferred event-sourcing migration follow.
- **PR 4C — atomic LLM runtime cutover (2026-07-20):**
  CV grounding now always runs and persists; only the provider-bound LLM enrichment is gated by
  Oracle availability + consent. An ineligible/failed capture persists a deterministic CV-only
  observation (`generation_source:'cv_only_deterministic'`, `enrichment_status:'llm_skipped'`,
  `enrichment_skip_reason`, resident abstention) that is dedup-terminal yet manually re-analyzable;
  award scoring became enrichment (no automatic CV-only award). The Oracle timeline batch grounds
  each frame once and, on eligibility/LLM failure, atomically persists one CV-only row per grounded
  frame (no CV rerun) under one dedup-conditional observation-lock hold. Removed the legacy CLI
  fallback everywhere (typed `ORACLE_DISABLED`/retryable `ORACLE_SETTINGS_UNAVAILABLE`); CLI providers
  with an unresolvable model are `ORACLE_PROVIDER_UNVERIFIED` rather than silently run under a default
  mode; renamed `runLegacyAiAgent`→`runLocalCliProvider`. Removed the `analysisMode`, `llmMode`, and
  `llmTaskRouting` config fields (stripped from persisted config; mode/provider selection lives entirely
  in Oracle routing + roles) and the `GET /api/llm/modes` catalog endpoint + legacy HTML mode selects.
  The report bridge checks settings + re-checks safety/privacy consent BEFORE any cache read or provider
  call (deterministic Python fallback keeps the report); the four mixed CV-grounding routes (upload,
  analyze-latest, catch-up, caretaker-note) were removed from the ai-execution-gate now that each has an
  internal enrichment-only gate. Beta privacy notice clarified (withdrawal stops provider AI work; local
  CV/EXIF continues) and bumped to version 3. Full local gate green: jest **251 suites / 3,802 tests at
  100% coverage**; vision pytest **427 at 100%**; complexity/file-size/knip/html-drift/frontend vitest
  clean. Event-sourcing remains a separately-scoped deferred migration.
- **PR 4/5 — role-grouped quality UI, skip-vs-failure distinction, health_check reasoning removal
  (frontend) (2026-07-24):** Ledger/API work landed the frozen `metadata.observability.quality`
  shape (`[{role, providers:[{provider, resetAt, today/sevenDays/sinceReset:{calls, successes,
  failures, failuresByCategory, skips, skipsByCategory, failureRate}, models}]}]`, roles in
  vision → critical_care → general order, health_check excluded, skips counted separately from
  calls/failures). This slice is the corresponding **PR 5 design & visual completion** for that
  shape: `renderOracleQuality` now renders one labelled sub-table per role (in the frozen order,
  omitting an empty role), sorted within a role by Since-reset failure rate ascending with no-data
  providers last; every window cell shows a distinct `· N skipped` fragment (own DOM element, own
  `--accent-info` color) that is never folded into the failure rate, and each row's disclosure adds
  a per-window skip-category breakdown (Gated/Unverified/Consent/Input/Other) beside the existing
  failure-category one. `renderOracleProviderCardStats` now aggregates a provider's 7-day stats
  across every role it is assigned (summed calls/failures/skips, recomputed rate) instead of
  reading a single flat entry. Removed the `Health check` reasoning `<label>/<select>` from
  `public/html/10-tab-settings-system-engine-oracle.html` (health_check reasoning is an internal
  Oracle default, never a user control) and stopped `collectOracleRoutingPayload` from
  defaulting/emitting a `health_check` key. Updated `DESIGN.md` and `/style-guide` for the
  role-grouped table and skip styling; added tokenized `.oracle-quality-role`/
  `.oracle-quality-role-title`/`.oracle-quality-skips` CSS (no new magic values) to
  `public/css/17-oracle-settings-responsive.css`, reusing the existing responsive stacked-table
  pattern otherwise. Extended `tests/frontend/oracle-settings-ux.vitest.js` (frozen role order,
  ascending sort with no-data last, skip counts rendered distinct from and excluded from the
  failure rate, cross-role per-card aggregation, health_check control absence) and
  `tests/frontend/public-app-oracle-safety.vitest.js` (payload no longer carries `health_check`).
  Frontend-only scope: `npx vitest run` **89 files / 840 tests** green; `build:frontend`
  (HTML/CSS/Vite) idempotent with no drift; `check:design`/`lint:js`/`lint:css`/`lint:html`/
  `lint:md` all green. Backend `lib/**`/`routes/**`/`scripts/**` were not modified by this slice
  and the full backend jest/vision-pytest gate was not re-run here; that remains part of the
  backend PR4 landing this shape. Visual baselines remain non-blocking burn-in (regenerate in the
  canonical environment).

## Daily report prompt safety — issue #246

- **2026-07-23:** Aligned the daily-report LLM prompt/schema with deterministic post-processing:
  removed the `💡 Keeper Insight` JSON section from `scripts/daily_report_pkg/llm.py` (the app strips
  and re-adds it deterministically), required exactly four narrative sections, and added
  conditional/evidence-bound guardrails forbidding invented plant/CUC descriptions and any
  setting/schedule/care-action recommendation or change claim. Removed deterministic recommendation
  candidates from `raw_data_summary` passed to `run_llm_compilation` in `daily.py`. Removed
  `recommendations` parameter from `run_llm_compilation` in `llm.py` and updated the fourth schema
  content to a no-recommendation phrasing. Enforced exact four daily narrative sections structurally
  in `validate_llm_sections` using `DAILY_NARRATIVE_SECTION_TITLES` without breaking rollup report
  validation. Existing validation in `scripts/daily_report_pkg/validation.py` was retained without
  weakening. Added focused Jest tests in `tests/scripts-daily-report.test.js` characterizing the
  four-section schema, the guardrails, validator acceptance/rejection of explicit no-evidence vs.
  invented CUC/botanical text, and validation of missing/reordered/extra daily output while preserving
  rollup validation. Focused evidence: `npx jest --coverage=false --runInBand tests/scripts-daily-report.test.js` passed (11/11); full `npm test` passed (271 suites, 4,096 tests at 100% coverage); `TERRARIUM_SENSORS_DIR=$(mktemp -d) python3 -m pytest sensors/test_sensors.py` passed (40/40).

## Diagnostic safety and quality — issue #234

- **2026-07-23:** Implemented diagnostic safety and quality validation.
  - Added a pure validator (`lib/diagnostic-validator.js`) to validate diagnostic prose against LaTeX, welfare claims, hardware prescriptions, and unauthorized target comparisons.
  - Validated both fresh and cached prose before caching, returning, or persisting.
  - Persisted deterministic fallback on rejection with `ai_status.status: 'rejected'`, reason codes, `generation_source: 'cv_only_deterministic'`, `safety_outcome: 'response_rejected_safety_guidelines'`, and attempted provider metadata.
  - Added `DIAGNOSTIC_CONTRACT_VERSION` to diagnostic helpers, cache input/value, and new report files.
  - Classified legacy/future/malformed diagnostic versions in-memory at list/read time without rewriting files.
  - Limited sensor changes to diagnostic evidence metadata: unit-labelled near-flat samples/duration and temporal gaps.
  - Authorized target comparisons only when structured `baseline.environment_targets` are present.
  - Rendered explicit rejected and legacy UI states in the frontend.
  - Added focused tests for the validator and integration.

## PR4C dead-surface cleanup + strict CLI resolution

- **2026-07-24:** Implemented PR4C dead-surface cleanup and strict CLI resolution.
  - Removed `resolveLlmModeForTask()` and its use in `runAiAgent`.
  - Enforced strict `modeId` validation in `buildAiAgentArgs` and `runLocalCliProvider`, throwing `ORACLE_PROVIDER_UNVERIFIED` on unknown/missing modes.
  - Removed `normalizeLlmMode` and `defaultLlmMode` / `defaultMixedRouting` from the runtime service and wiring.
  - Threaded strict `runLocalCliProvider` to `demo-oracle-routes` so capability tests invoke the exact CLI provider.
  - Removed `llmMode` and `llmTaskRouting` from `lib/arcadia/scenario-config.js`.
  - Reworded "legacy CLI fallback"/"legacy fallback" prose to provider-specific local-CLI wording in `lib/services/setup.js`, `lib/setup-checks.js`, `lib/services/oracle-runtime.js`, and `lib/services/uploads.js`.
  - Dropped `legacyOverflow` for new records in `lib/services/oracle-runtime.js`, `scripts/oracle_prompt.js`, `lib/llm/oracle.js`, and `lib/llm/oracle-ledger.js`.
  - Removed `GET /api/llm/modes` from `README.md` and route inventory/coverage docs.
  - Updated affected tests and added new tests verifying strict resolution and fallback behavior.

## PR 5 visual baseline regeneration — closing the burn-in

- **2026-07-25:** Regenerated the Oracle settings and `/style-guide` visual baselines that PR 5
  deferred, closing the "non-blocking burn-in" carried since the benchmark-removal and PR 3 entries.

  **Why it became blocking.** Husky's pre-push hook runs `npm run test:browser:pre-push`
  unconditionally, including on delete-only and docs-only pushes. With the baselines stale, six
  specs failed and `master` could not be pushed at all.

  **Evidence the diffs were intended, not a regression.** Compared each `-actual`/`-expected` pair
  programmatically rather than eyeballing, since the style-guide captures are up to 18,400px tall:
  - `/style-guide` (desktop/tablet/mobile): the top **94%** of every capture is pixel-identical;
    all differences fall in the final ~6% and the page grew (13000→13400px tablet). That is the new
    role/skip styling section being appended, exactly as PR 5 described.
  - Oracle settings (desktop/tablet/mobile): the top **29%** is pixel-identical, the page *shrank*
    ~69px, and everything below the first change point is reflow. Cropped and inspected the changed
    band directly: "Generation behavior" now offers only Vision / Report / Diagnostic / Care sheet,
    confirming the internal-only `health_check` reasoning control is gone.
  - No layout defects in the changed regions at desktop or mobile: no overflow, clipping, overlap,
    column misalignment, or contrast problems.

  **Scope discipline.** Regenerated only `tests/visual/style-guide.spec.js` and
  `tests/visual/oracle-settings-layout.spec.js`, so unrelated baselines keep their current bytes and
  no environment-specific drift is silently absorbed. `DESIGN.md`, `/style-guide` markup, and the
  `.oracle-quality-role`/`.oracle-quality-skips` CSS tokens were verified already current — the
  baselines were the only stale design artifact, which is what justified `DESIGN_REVIEWED=1`.

  **Validation.** Full `npm run test:browser:pre-push` green (smoke, Arcadia browser, visual,
  Arcadia visual, one worker).

  **Fixture correctness.** Review caught that `tests/visual/oracle-settings-layout.spec.js` still
  wrote a ledger **version 2** fixture shaped as `quality.providers`. `loadOracleLedger` discards
  quality for any non-current version, so the "category fixture" baselines were silently capturing
  the **empty** "No provider quality recorded yet" state rather than the role-grouped UI the test
  claims to cover. The fixture now writes the current `quality.roles.<role>.providers.<provider>`
  shape with failure *and* skip categories, and imports `ORACLE_LEDGER_VERSION` (newly exported)
  so it can never silently rot against a future version bump again. The regenerated baselines now
  render the Vision role sub-table with a rate-sorted provider, a no-data provider last, and
  distinct skip counts.

  **Size ratchet, fixed in the same PR.** `lib/services/oracle-runtime.js` had reached 1204 lines
  against the 1200-line hard cap in `scripts/check-file-size.js`, blocking every commit.
  `.filesize-baseline.json` has an empty `files` map and AGENTS.md forbids grandfathering a new
  size finding, so this was fixed by extracting the six camera-viewpoint/condensation helpers
  verbatim into `lib/oracle-camera-context.js` (1204 -> 1136 lines) rather than baselined.

  **Follow-up owed.** `createOracleRuntimeService` was already at 117 of its 120 own-code line cap
  before this work and now sits at 118. Extract another cohesive initialization concern rather than
  letting formatting hold the line.

## Report rejection diagnosability — issue #374

- **2026-07-26:** The owner reported that nearly every daily report showed `Response rejected due to
  safety guidelines` and asked for the rejection reason plus model, and whether a bug was involved.

  **Root cause.** The label never meant a provider refused on safety grounds. Oracle returns prose
  successfully; our own report validator (`scripts/daily_report_pkg/validation.py`) then rejects it,
  and `daily.py` stamped `safety_outcome: 'response_rejected_safety_guidelines'` for **every**
  post-LLM validation failure — including purely structural ones such as `missing_sections` or a
  malformed/misordered section shape. The persisted report already carried
  `llm_rejection.reason_codes` and the attempted `oracle_provider`, but the UI rendered only the
  generic label, so the actual cause and model stayed invisible without opening the report file.

  **Bug found and fixed.** `scripts/oracle_prompt.js` wrote the raw report prose into the prompt
  cache *before* the Python validator ever saw it. A rejected response could therefore be replayed
  from cache on later compiles, so an unlucky generation could keep re-serving invalid output for
  the same evidence fingerprint. Review then established that the bridge is spawned only by the
  Python report compiler and `report_enrichment` is only ever set for task `report`, so the cache
  had no remaining reachable consumer once report caching was bypassed. The raw prompt cache was
  therefore removed outright rather than left half-alive storing provider prose. This is the "is
  there a bug here" part of the issue.

  **Second bug, found in review.** `run_llm_compilation()` returns `None` both when a provider
  delivered text that failed to parse *and* when no response ever arrived (Oracle disabled, provider
  failure, timeout, budget skip). `compile_report()` fed that `None` into the validator, got
  `missing_sections`, and recorded a rejection — so an install with Oracle disabled or a provider
  that was simply unavailable produced a false "rejected" label on **every** report. That is the most
  likely explanation for the reported "we pretty much get this in every report" frequency. A
  rejection is now recorded only when a provider actually delivered text; an undelivered response
  records a non-rejection `skipped`/`error` `ai_status` with a sanitized bounded error code, no
  `llm_rejection`, and no `safety_outcome`.

  **Changes.**
  - `daily.py` distinguishes "no provider response" from "response rejected", and classifies real
    rejections as `llm_rejection.category` of `report_format` (structural/unparseable output) or
    `safety_grounding` (unsupported claims, invented plant/CUC/hardware content, untrusted text).
    Only `safety_grounding` sets `safety_outcome`, so malformed JSON is no longer mislabeled as a
    safety rejection. Reason codes, sanitized provider attribution, deterministic fallback, and
    existing validation strength are unchanged — no validator rule was weakened.
  - `llm.py` records a typed failure state for bridge exit/exception paths so the compiler can tell
    delivery failure from content rejection.
  - `public/app/domain/oracle-provenance.js` renders accurate copy — `Rejected by report validation`
    and `Rejected — unusable report format` — and adds a `Why it was rejected` disclosure row
    alongside the attempted provider/model. Reasons come from a bounded curated map; any `:suffix`
    carrying raw matched text (resident/species names) is stripped, unmapped codes collapse to one
    generic phrase, and the list is deduplicated and capped. A rejection with no mappable reason
    renders the plain deterministic pill rather than an empty disclosure. Callers that persist
    `llm_rejection` without a category (`lib/services/diagnostic.js`) keep their current behavior.
  - `docs/features/oracle.md` and `/style-guide` were updated to the corrected copy contract; the
    style guide had also drifted from the shipped label independently of this change.

  **Deliberate non-goals.** Persisted historical reports are not rewritten or reclassified; older
  files keep whatever they recorded. Any pre-existing `oracle-prompt-cache.json` is left untouched
  on disk rather than deleted from under the keeper; it is simply never read or written again. The
  `response_rejected_safety_guidelines` persisted outcome id is a cross-layer contract and was not
  renamed — only the displayed copy changed.

  **Follow-up owed.**
  - Rollup cadences (`rollup.py`) still discard validator rejections entirely: on rejection they emit
    `generation_source: 'cv_only_deterministic'` with no `llm_rejection` and no attempted provider,
    so weekly/monthly/quarterly/yearly reports cannot explain a rejection the way daily reports now
    can. That is a separate change across four cadences and was classified as follow-up rather than
    silently expanding this fix.
  - `sanitized_reason_codes()` still persists reason-code `:suffix` values (a matched resident,
    enclosure, or species name) into `ai_status.reason` and `llm_rejection.reason_codes`, and
    rejected section titles are persisted after generic text sanitization. This is pre-existing
    behavior, stays inside the keeper's own auth-protected data, and is never rendered — the UI maps
    to bounded copy — but persisting an allowlisted base code would be tidier.
