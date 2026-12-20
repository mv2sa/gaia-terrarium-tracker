# Keeper AI on-demand review and follow-ups

The [provider/care extension](keeper-ai-provider-care-contract.md) adds an explicitly
selected Google or OpenAI provider, separate write-only keys and qualification receipts, and no
automatic fallback. Deterministic Reports do not require Keeper AI. For setup, consent and provider
retention limits, see [what leaves the installation](../beta-privacy-notice.md#optional-keeper-ai-what-leaves-this-installation).
Azure AI Foundry, OpenCode Zen, and OpenRouter add [report-only choices](../beta-privacy-notice.md#additional-report-providers)
under the same setup, evidence, medical refusal and output rules. Google-specific examples below
describe the original slice unless explicitly noted.

This feature contract specifies the bounded, on-demand AI evidence review and interactive follow-ups
capability (integrated KA-00 AI projection completion and KA-02 Gemini review). It defines frozen API
endpoints, Data Transfer Objects (DTOs), trusted/untrusted boundaries, and lifecycle guarantees.

Keeper AI synthesizes evidence computed deterministically by the [Reports workspace](reports-workspace.md)
and [Shared Report Model](reports-latest-snapshot.md). It never parses rendered Markdown, recomputes raw
sensor math, executes remote chains, or provides veterinary diagnoses.

JSON examples below are illustrative, not live report data or evidence of model/key validation.

## Owner-feedback correction contract

Returning from preparation to **Change question** keeps the question and notes selection for the
same report. These are draft inputs, not permission to send. A changed question, inclusion choice,
report or provider requires a new review of the prepared material and explicit send consent.

If redaction would change a configured model identifier, status supplies a separate
`review_model_id`. Preparation, recipient checks and turn provenance use this stable reference.
The configured identifier still selects the actual deployment. Two deployments whose labels
would both be redacted must never match solely because they share a display placeholder.

### Setup recovery and action-local conversation feedback

- Opening Settings restores saved model candidates through an Owner-only, zero-provider cached
  read. A current key revision is required; missing/stale candidates return an empty catalog.
  Explicit catalog refresh remains a provider operation and never runs merely from navigation.
- Public status/settings distinguish a matching test from an untested setup or changed key, model
  or response contract. Effective enablement still requires a current successful test and explicit
  Owner enablement. Reopening or restarting alone never invalidates a matching test.
- The account's server-supplied cooldown is shown beside Test using monotonic elapsed browser time.
  Expiry only updates control availability, never sends a request. Cached reads and local writes do
  not start a cooldown; catalog discovery does, including the explicit new-key setup refresh.
- Review status refreshes on Reports entry and configuration changes without a separate availability
  button. Initial/follow-up progress and failures belong beside their active send controls. Pending
  questions and chronological validated answers remain ephemeral and above the follow-up composer.
- Follow-up publication preserves the current action position and offers a visible newest-response
  action. A keeper who moved focus or scrolled away is not pulled back. Send is the primary CTA;
  ending/restarting is a secondary button with separation from usage and safety information.
- Progress/error copy omits automatic-retry boilerplate; the no-automatic-retry behavior, privacy,
  daily accounting, pinned evidence and monitoring-only boundaries remain unchanged.

The corrective slice following 3.14.0 preserves all authorization, privacy, citation and token limits.
Its acceptance requires the following observable behavior, not only synthetic setup success:

- Native checkboxes retain their normal square dimensions and switches retain track/thumb geometry,
  with separated labels, visible disabled/focus states and touch-sized rows at narrow/200%-text layouts.
- Keeper Settings starts collapsed using the shared Settings behavior. Saved-key entry is locked until
  explicit removal. A consent-confirmed successful key save initiates one catalog refresh; opening
  Settings or typing a key initiates none. Empty/failed catalogs keep selection disabled with manual
  recovery. Exact-model test success produces a current-context toast and never enables AI automatically.
- Question choices communicate an intent and its expected result. Changing the question is a visible
  button; notes and send consent remain explicit and independently accessible.
- Canonical `grams` readings are quantitative weight evidence. Humidity `percentage_points` deltas are
  distinct from relative percentages and absolute `% RH` values. Syntactic numbered-list markers are
  not measurements, but numbered care/device directives remain subject to raw safety checks.
- Generation uses a concise schema whose citation enums contain only the pinned evidence IDs. The same
  schema is submitted for token counting and generation. Send only documented provider keywords:
  `additionalProperties`, `required`, string `enum`, and array `minItems`/`maxItems` are supported; local
  character caps remain mandatory even where provider string-length keywords are not documented.
- Rejections retain their existing error codes and may include only a closed static diagnostic pair
  `rejection: { stage, reason }`. Provider-output, schema, citation, quantity and policy failures are
  distinguishable; local browser-contract failures use their own static reference. Never include raw
  responses, prompts, numbers, unknown IDs, parser paths, exception messages or arbitrary properties.
  Rejection diagnostics are ephemeral, not persisted logs or transcripts, and do not trigger retries.
- A realistically computed, compacted report must support a useful validated initial synthesis and a
  follow-up on the same immutable evidence. Exact values/signs/units and recorded chronology remain
  enforced; do not broaden numeric tolerance to accept invented rounding or unsupported conversions.

One catalog page plus synthetic token counting and generation consumes three provider HTTP requests.
The synthetic test itself consumes two; additional catalog pages are additional requests. Preparation
uses none. A dispatched review can consume requests even when its answer is rejected.

### Post-3.14.1 acceptance corrections

- Reports/Settings use the approved decorative sprout via `renderIcon('keeper-ai')`; heading names, 1.15em sizing, theme color and collapse behavior stay. Regenerate static copies with `node scripts/build-keeper-icon.mjs`. Once configured,
  Step 1 shows saved-key status and removal rather than an unusable connection form. Successful
  removal restores connection instructions, key entry, explicit consent and Save; failed removal
  leaves the saved-key state intact. Google data-use information remains independently accessible.
- Key, model/catalog/test, daily-limit and enablement actions show progress and a single clear result
  beside their controls. Settings-wide reload/access/context messages remain global. A rejected model
  test is response-validation failure, not proof that credentials are invalid; success never enables AI.
  Compact outcomes retain expandable static failure details and are revealed only when needed without
  pulling focus or a keeper who moved away back to the action. Retesting disables AI; prior enablement
  success must clear so the visible outcome never contradicts the reloaded switch state.
- Enablement success says **Keeper AI enabled.** A blocked switch has its required next step beside
  it and linked with `aria-describedby`; pending testing says **Test the saved model before enabling
  Keeper AI.** A server `MODEL_NOT_VALIDATED` rejection says **Keeper AI could not be enabled. Test
  the saved model first.** directly in the alert, distinguishing the failed action from the persistent
  prerequisite without burying the explanation in details. Local guards name the accurate key,
  saved-model, selection or test prerequisite. The switch retains server-confirmed state.
- Finding titles/details keep their own citation scope. Each finding must carry at least one explicit
  pinned ID; an exact scalar token in that same finding may add its validated ID to that finding's
  returned `evidence_ids`. The ID must resolve in the immutable pinned projection and pass its existing
  scalar inventory, sequence and unit checks; no other finding lends citations, and unknown declared
  IDs still fail. Answer, limitation and manual-check prose may use only the union of normalized finding
  citations and `approved_source_views`, never every pinned fact implicitly. An exact recorded value
  is not rejected merely because its citation appears only among approved source views.
- Quantity extraction follows closed mappings for actual report-producer fields and typed containers,
  including canonical decimal-string resident lengths and recorded telemetry statistics, durations and
  chronology. Notes, names, arbitrary metadata and question text never become numeric evidence.
  This does not authorize model-computed statistics, conversions, approximate values, changed signs,
  or confusing absolute humidity with percentage-point differences.
- Hourly profile labels are not schedule evidence. A clock derived from an hourly bin is usable only
  in the closed standalone measurement clause `The recorded <statistic> at HH:MM is <value><unit>.`,
  matching that same trusted bin's recorded statistic, exact value and metric unit. Empty bins,
  cross-bin/statistic borrowing and additional schedule claims confer no clock authority. Ordinary
  recorded schedule times retain their separate validation. The literal clause remains valid locally;
  current turns use the reference form below or omit unnecessary hourly chronology.
- Synthetic model testing and report turns both constrain citation IDs to their own projection in the
  identical schema passed to token counting and generation. No automatic retries, extra requests,
  provider-key access by agents, or private rejected-output retention are introduced.

### Corrective response contract and upgrade behavior

The prior correction used prompt/schema `keeper-ai-turn-v2` / `keeper-ai-response-v2`; the hourly
measurement correction advanced the prompt to `keeper-ai-turn-v3` while retaining response schema v2.
An earlier synthetic-validation receipt does not validate the changed contract: the saved key and
usage counters remain intact, but the Owner must retest the saved model and explicitly enable it
before another real review. Agents do not run that private compatibility test or reactivate AI.

The previous setup/conversation correction advanced the prompt to **`keeper-ai-turn-v4`**, retaining response
schema v2. It asks for a direct short answer, useful distinct findings and a grounded next inspection
of saved evidence. Internal unavailable/continuity states are explained plainly; a missing change
value is not zero, and interpretation must not invent review triggers, causes or comparisons.

Numeric validation recognizes the exact closed identifier phrase `The sensor named "<name>"` only
for names in cited producer identity fields. That phrase confers no measurement authority; ordinary
quantities outside it still require recorded values/units, and raw policy checks inspect the full
text. Numbered measurement headings remain syntactic, while numbered interval/device claims retain
validation. Closed producer timer-duration fields carry minute units and daily-consistency spreads
carry Celsius; no metadata-key digits or private free text become evidence. Closing punctuation,
range delimiters and a Unicode minus must not erase an explicit unit or sign. Unsupported explicit
units fail closed within the bounded recognized-unit policy. The existing numeric tolerance is not
widened, and the guard still does not establish general natural-language/statistic entailment.

Legacy state without a validation-block reason remains readable. A changed key/model clears the
effective receipt while retaining only a closed reason, not old credentials or a transcript. A model
change followed by changing back still requires a new test; saving the same model does not. Successful
testing clears the block reason but never enables AI. Matching receipts survive ordinary navigation
and restart. Earlier prompt-bound receipts require the current compatibility test described below.

### Current typed-reference contract and compatibility

The current prompt is **`keeper-ai-turn-v6`**, with public response schema v2,
**`keeper-inventory-v1`** projection provenance and **`keeper-ai-validation-v4`** compatibility.
Versions are defined once. Prompt version records provenance; editorial-only changes do not
invalidate a matching receipt. Changes to grounding/validator meaning must advance compatibility.
An inventory-version change requires an explicit compatibility decision and changes the snapshot
hash. Earlier validation-v3 and prompt-bound v3/v4/v5 receipts report `contract_changed` once; key, model and usage remain
saved, but the Owner must test and explicitly enable the materially changed contract. Matching
current receipts survive navigation, restart, unchanged-model saves and identical-key saves; key/model changes still
invalidate, including model A-to-B-to-A.

An admitted retest disables AI and revokes active reviews, but retains an existing matching receipt
until an actual synthetic-output, citation, quantity, policy or definite credential/model rejection.
Transport, timeout, cancellation, quota/cooldown/busy and input-sizing failures must not erase a
previous successful validation. Count-phase malformed responses are not generation rejections.
Retained validation does not auto-enable AI; the Owner must explicitly enable it. Fresh key/model,
configuration, restore and actor checks fence both success and invalidation so a stale test cannot
overwrite a newer configuration. Status reads remain non-mutating.

Provider-only JSON preserves each fact's original hierarchy and annotates closed trusted scalars
as `<canonical literal>@N`, for example `"mean":"24.13C@2"` on evidence `E`. This means
`{{q:E:2}}`, not an extra measurement or a new statistic. The model uses that reference in prose;
the server resolves it deterministically before returning the unchanged five-part public DTO.
Original fact values remain untouched, and the inventory is transient rather than duplicated in
retained facts. Names, notes and arbitrary metadata never gain quantitative authority. Window
dates/counts/durations and non-statistic hourly-bin fields use the same closed producer mappings;
the seven hourly statistics are mapped once. Primitive numeric arrays do not expand that authority.

Each finding's references must belong to its own citations. A valid exact scalar token in that
finding's own title or detail may supply the matching pinned ID as citation metadata for that
finding; the validator adds it only after resolving the token against the pinned fact inventory and
checking its exact index, unit and surrounding quantity rules. It never uses another finding's
citation to validate a token. Answer, limitations and manual-check references use only the union of
normalized finding citations and approved source views; top-level prose cannot derive an otherwise
uncited ID. Unknown declared IDs, unknown/malformed tokens, and out-of-scope top-level references
fail closed; no unresolved marker is published. A reference
already includes its unit: adding a unit, sign, digit or concatenated reference is rejected. A direct
ASCII hyphen is permitted only between two valid references with matching kind/unit; `to` and an
en dash remain supported. Other curly braces or reference fragments in prose fail with
`schema/INVALID_SCHEMA`. Raw policy checks run before and after expansion, and expanded character
caps and exact recorded-value/sign/unit checks remain enforced without wider numeric tolerance.

Hourly references must occupy their own line:
`The recorded <statistic> at HH:MM is {{q:E:N}}.` The reference must be hourly evidence with that
same recorded clock and statistic; counts, another bin/statistic, extra units and extra prose do not
qualify. Literal hourly lines remain valid alongside reference-bearing lines in the same field.
Rendered units include C, F, mg, kg, g, mm, h, ms, min, %, % RH and percentage points; unsupported
units cannot silently become unitless. Recorded ISO dates and schedule clocks stay literal values.

The provider projection stays within 32,000 bytes, with 72 bytes reserved for its fixed omission
notice; whole-item omissions remain explicit. Complete deterministic Reports are unchanged.
For Google and direct OpenAI, exact provider token counting gates the complete request, including
instructions, schema and history, against the selected model's cached, validated input limit. The
Owner replaced the former fixed 16,000-token application ceiling; the daily limit still counts provider
requests, and output remains capped at 2,000 tokens. Larger inputs can cost more per request.
One count and at most one generation use the identical assembled request; no automatic recount or
generation retry is introduced. Stale or invalid model capability data fails closed.

For Azure AI Foundry, OpenCode Zen, and OpenRouter, the Reports adapter checks the complete UTF-8
JSON request (including schema, history, instructions and provider options) against a local 64 KiB
cap before either charging the request allowance or dispatching. This is a byte cap, not an exact
token count. An admitted turn makes one generation request using a curated model with ample
context headroom and the existing 2,000-token output cap. Refusal, unknown capability, and invalid
or over-limit provider output never trigger another request, trim the evidence, or advance history.
These three providers have no native-search Care actions in this slice.

The full bounded, committed conversation (redacted questions and redacted, validated replies) is sent
alongside the redacted original question, current redacted follow-up and unchanged pinned evidence;
no fixed two-exchange cutoff discards older context. Prepared/current questions occur once in their
respective request positions. Prior turns remain untrusted conversation, not quantitative or
citation authority. A committed initial-turn flag
prevents a failed send from resetting initial-question matching or advancing the committed-turn count;
failed sends never append orphan questions. Context-byte, expiration and response bounds remain,
but bytes alone do not prove token fit. An oversized exact count fails without automatic trimming,
recount, retry or evidence substitution. Evidence membership and snapshot identity remain unchanged.
There is no separate per-review question-count ceiling. Daily provider request quota, actual model
input capacity, context-byte capacity and expiration remain enforced. `limits.followups` and
`remaining_followups` are explicit JSON `null` to signal no independent follow-up cap, never
`Infinity` or an invented remaining allowance. Legacy nonnegative remaining counts remain readable;
only an older server's explicit zero stops follow-ups. Current UI captions show the notes choice,
not a fixed remaining count or "unlimited" claim.
Byte bounds and mocked counting are not proof of real-model headroom or reliability. Provider
qualification remains separately Owner-controlled.
The guard establishes recorded-value existence and citation scope, not general sentence truth,
causation or natural-language entailment. First/latest misattribution and lookalike `@N` in untrusted
strings remain interpretation limits; keepers must inspect important supporting facts.

An error may add `rejection: { stage, reason }` while preserving its existing `code`:

| Stage | Allowed reasons |
| --- | --- |
| `provider_output` | `OUTPUT_TRUNCATED`, `INVALID_OUTPUT_JSON`, `INVALID_OUTPUT_PARTS`, `INVALID_OUTPUT_USAGE` |
| `schema` | `INVALID_SCHEMA` |
| `citation` | `UNKNOWN_CITATION` |
| `quantity` | `UNSUPPORTED_QUANTITY` |
| `policy` | `POLICY_BOUNDARY` |

Only those exact pairs cross the server boundary; authentication/scope failures do not acquire a
rejection diagnostic. The browser marks its own unreadable-contract failures as
`client_contract/CLIENT_CONTRACT`, not as a server-supplied diagnosis. Unknown pairs and all unrelated
properties are ignored, and static UI copy never repeats raw exception text. This observable reference
does not identify the Owner's earlier failure retrospectively; one later Owner-controlled review can
identify which boundary rejected a new response without exposing private payloads.

---

## 1. Original Google-slice API endpoints

The [provider/care extension](keeper-ai-provider-care-contract.md#provider-settings-and-transport)
describes provider selectors, status additions and the active-provider dispatch rules.

All endpoints use prefix `/api/keeper-ai` and emit `Cache-Control: no-store`.

| Method | Path | Auth | Purpose & behavior |
| --- | --- | --- | --- |
| `GET` | `/status` | Owner, Keeper | Returns complete public sanitized status/usage DTO (identical shape to `/settings`). 0 outbound. |
| `GET` | `/settings` | Owner | Returns complete public sanitized settings and usage DTO. Key is write-only and never returned. |
| `PUT` | `/settings` | Owner | Partial update `{ daily_limit?, model?, enabled? }`. Positive integer `daily_limit` (default 20). |
| `PUT` | `/key` | Owner | Sets key `{ key, consent: true }` in auth-protected `0600` storage; replacement invalidates, while the identical key with a usable revision is a no-op. |
| `DELETE` | `/key` | Owner | Deletes stored key, resets `configured`/`enabled`/`validated` to `false`, and revokes all active sessions. |
| `POST` | `/models` | Owner | Fetches Google catalog `{ models: [{ id, name, input_token_limit, output_token_limit }] }`. Each outbound page request counts. |
| `GET` | `/models` | Owner | Returns current-key-revision saved candidates with the same four fields and `cached: true`; empty if unavailable/stale. 0 outbound. |
| `POST` | `/test` | Owner | Runs synthetic validation with exact stored key revision + model. Token-count and generation requests each count; success sets `validated`. |
| `POST` | `/reviews/prepare` | Owner, Keeper | Explicit `terrarium` scope. Pins latest snapshot projection, returns server manifest. 0 outbound calls. |
| `POST` | `/reviews/:id/turn` | Same session user | Submits turn `{ question, consent: true }`. Initial question matches prepare; subsequent questions have no separate count cap within enforced request/input/session bounds. |
| `GET` | `/reviews/:id/evidence/:evidenceId` | Same session user | Resolves allowlisted evidence item `{ id, label, value, section }` from pinned projection. 0 outbound. |
| `DELETE` | `/reviews/:id` | Same session user | Best-effort page cleanup. Immediately removes ephemeral server session from memory. |

---

## 2. Frozen Data Transfer Objects (DTOs)

### 2.1 Public status and settings DTO (`GET /status`, `GET /settings`, `PUT /settings`)

`GET /status` and `GET /settings` return the exact same public sanitized object:

Both may additionally include `validation_state` (`validated`, `not_tested`, `contract_changed`,
`key_changed` or `model_changed`) and integer `cooldown_remaining_seconds`, scoped to the requesting
account. No key, key revision, catalog revision or configuration epoch is exposed. The cooldown is
runtime account state; its current contract does not claim persistence across application restart.

```json
{
  "configured": true,
  "enabled": true,
  "model": "gemini-4-argon",
  "model_name": "Gemini 4 Argon",
  "validated": true,
  "daily_limit": 20,
  "usage": {
    "day": "2026-10-15",
    "calls": 2,
    "prompt_tokens": 8450,
    "output_tokens": 1120,
    "thinking_tokens": 310
  },
  "limits": {
    "input_tokens": 32000,
    "output_tokens": 2000,
    "followups": null,
    "idle_minutes": 30,
    "lifetime_minutes": 120
  }
}
```

These DTO values are illustrative. `input_tokens` comes from the selected model's advertised cached
capacity, not a fixed application ceiling; it is unavailable when capability data is invalid or stale.

### 2.2 Review preparation (`POST /reviews/prepare`)

- **Request:** `{ "saved_at": "2026-10-15T08:00:00.000Z", "question": "Why did daytime humidity drop below target?", "include_notes": false }`
  - `saved_at` must match the completed report snapshot's ISO timestamp string from the server slot.
  - `question` is maximum 1,500 characters. The `include_notes` opt-in covers eligible notes, saved
    care sheets, general instructions, and similar note fields. Other selected fields, such as
    resident origin, can contain text even when it is off. Choose before preparation; the choice is
    fixed across the review and its follow-ups.
- Preparation reads a validated, bounded evidence projection of that exact saved slot through the
  supervised report worker. Complete artifact decoding and the shared projection builder stay off
  the HTTP event loop. The compact result has its own whole-envelope byte bound; it is not the
  public Reports streaming response. No provider request or new report generation occurs here.
- Worker, descriptor and spool leases settle before the result is admitted. Missing, changed,
  corrupt or oversized evidence cannot become a successful review. Actor, workspace, settings,
  model and restore authority are rechecked after the asynchronous read and before context creation.
- **Response:**

```json
{
  "review_id": "rev_7f9b2a1c84e249",
  "manifest": {
    "scope_name": "Rainforest Vivarium",
    "period": { "start": "2026-10-08T00:00:00Z", "end": "2026-10-15T00:00:00Z" },
    "model": { "id": "gemini-4-argon", "name": "Gemini 4 Argon" },
    "sections": ["targets", "schedules", "climate", "sensors"],
    "evidence_count": 42,
    "record_count": 184,
    "compaction": false,
    "omissions": 0,
    "notes_included": false,
    "snapshot_id": "snap_9a8b7c6d5e"
  },
  "expires_at": "2026-10-15T10:30:00.000Z",
  "limits": { "input_tokens": 32000, "output_tokens": 2000, "followups": null, "idle_minutes": 30, "lifetime_minutes": 120 }
}
```

### 2.3 Review turns (`POST /reviews/:id/turn`)

- **Request:** `{ "question": "Why did daytime humidity drop below target?", "consent": true }`
  - For the initial turn, `question` must match the prepared question in the manifest.
  - Follow-up turns provide subsequent questions until enforced request, input or session bounds stop them; there is no separate ten-question ceiling.
- **Response:**

```json
{
  "review_id": "rev_7f9b2a1c84e249",
  "snapshot_id": "snap_9a8b7c6d5e",
  "response": {
    "answer": "The daytime humidity drop to 48% RH coincided with an active ventilation cycle while misting was inactive.",
    "evidence_backed_findings": [
      {
        "title": "Daytime humidity below target band",
        "detail": "Relative humidity reached 48% RH, below the configured daytime minimum target of 65% RH.",
        "evidence_ids": ["E-HUM-MIN-02", "E-TGT-HUM-DAY"],
        "review_order": "Review first",
        "confidence": "High"
      }
    ],
    "missing_limited_evidence": [
      "Canopy probe experienced a 25-minute data gap during the afternoon window."
    ],
    "manual_questions_checks": [
      "Verify reservoir water level and misting line pressure."
    ],
    "approved_source_views": ["E-HUM-MIN-02", "E-TGT-HUM-DAY"]
  },
  "provenance": {
    "provider": "Google",
    "model": "gemini-4-argon",
    "model_version": "gemini-4-argon",
    "generated_at": "2026-10-15T10:14:32.000Z",
    "prompt_version": "keeper-ai-turn-v6",
    "schema_version": "keeper-ai-response-v2",
    "snapshot_id": "snap_9a8b7c6d5e"
  },
  "usage": {
    "prompt_tokens": 4120,
    "output_tokens": 340,
    "thinking_tokens": 120
  },
  "remaining_followups": null
}
```

### 2.4 Evidence item lookup (`GET /reviews/:id/evidence/:evidenceId`)

Returns the allowlisted, typed evidence record from the pinned projection:

```json
{
  "id": "E-HUM-MIN-02",
  "label": "Minimum daytime relative humidity",
  "value": { "humidity_pct": 48.2 },
  "section": "climate"
}
```

---

## 3. Interaction flow and lifecycle guarantees

1. **Prepare first:** When the user clicks **Analyze Evidence** in Reports, the client calls
   `POST /reviews/prepare`. The server resolves the latest snapshot, pins an immutable redacted
   projection in memory, and returns the manifest without making any outbound provider calls.
2. **Server manifest presentation:** The UI displays the server manifest: date bounds, sections,
   record/fact counts, compaction/omissions, model provenance, and the notes and free-text choice.
3. **Consent and initial turn:** The user confirms consent and sends the initial turn via
   `POST /reviews/:id/turn` (with question matching prepare).
4. **Follow-ups:** The user reviews validated findings and can inspect evidence citations via local
   `GET /reviews/:id/evidence/:evidenceId`. Pressing **Send follow-up** explicitly consents to that
   turn with its new question, original question, the same evidence and committed conversation.
   `remaining_followups: null` is not treated as zero or replaced with a fixed ten.
5. **Session isolation and authorization:**
   - Review operations (`prepare`, `turn`, `evidence`, `delete`) are strictly bound to the **exact same
     authenticated user account**, active workspace, and enclosure. There is no Owner bypass.
   - Authorization is checked upon request receipt and re-verified post-await.
   - Database restore, key deletion/replacement, or model changes immediately revoke all active sessions.
   - An active review is permanently pinned to its snapshot ID; generating a newer report snapshot does
     not mutate or silently substitute evidence for an ongoing review.
6. **Client and server memory lifecycle:**
   - Browser client uses native ESM with page-memory DOM state only. Zero identifiers, queries, or AI
     responses are written to browser storage (`localStorage`, `sessionStorage`, or IndexedDB).
   - Refreshing or closing the tab terminates the visible context and triggers a best-effort `DELETE` request.
   - Best-effort `DELETE` cannot guarantee cancellation of in-flight outbound requests or execution on
      abrupt tab close; the server enforces a 30-minute idle TTL and a 2-hour hard lifetime cap as fallback.
7. **Projection and consent:** Known keeper-authored notes, instructions, care-sheet text, descriptions,
   observations and freeform summaries are excluded unless opted in. Only eligible saved-report text
   is included, subject to pattern redaction and projection limits. The opt-in is not proof that all
   private details were removed or that all text was sent. Included text is untrusted context, never
   quantitative evidence. Typed configured targets and recorded measurements remain distinct.
   Report context, availability, comparisons and configuration provenance precede redundant window
   summaries and hourly detail under the deterministic projection policy. The provider text is bounded
    to 32,000 bytes (with room reserved for omissions); provider token counting or the local wire
    cap covers the complete request including system instructions and history. Whole-item omissions are aggregated with
   exact path counts and recorded date bounds; an indivisible oversized essential fact fails closed.

---

## 4. Provider protocol, safety, and accounting

1. **Current provider boundary:** Authenticated requests send only the selected provider's saved key
   as an HTTPS header, never in the prompt. Report token counting and generation contain no
   native search tools. OpenAI uses the Responses API, strict structured output, `store: false`
   on generation and no remote conversation identifiers. Retention is governed by provider policy.

   **Original Google Gemini protocol (still used for Google):**
   - Invocations use `generateContent` with stateless contents. Remote chains, Interaction sessions,
     tools, and server caches are prohibited.
   - Request config:
     `generationConfig.responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: <JSON schema> } }`
   - Request includes `store: false` as a logging configuration override per `/api/generate-content`.
     This is a logging override only; the app makes no claim of zero operational retention by Google.
   - Candidate model `gemini-4-argon` (`https://ai.google.dev/gemini-api/docs/models/gemini-4-argon`) is
     desired if catalog discovery and synthetic testing succeed. Official docs note maximum output of
     65,536 tokens, but warn low output ceilings can truncate reasoning. The system enforces the exact
     2,000 generation token ceiling (including thinking tokens) and never raises it or falls back silently;
     incompatible models are rejected.
2. **Safety and validation filter:**
   - Whole-response rejection if JSON schema fails, any evidence ID in `evidence_ids` or
     `approved_source_views` does not exist in the pinned projection, or forbidden certainty/medical
     words are present (`verified safe`, `guaranteed`, `animal is fine`, `normal range`, `diagnosed`, etc.).
   - Medical/emergency queries must emit veterinary refusal and direct keeper to a reptile veterinarian.
     A controlled local reply is identified separately from a provider response and makes no request
     for that turn. A later provider-assisted follow-up can include it in the conversation context.
   - Quantity guards admit only typed recorded values and exact recorded chronology, not question text,
     notes, arbitrary metadata or confidence percentages borrowed from measurement coverage. Schema,
     citation, quantity and lexical checks are bounded guardrails, not proof of natural-language entailment.
   - Standard UI copy: *"AI can make mistakes. Check important findings against the evidence."* and
     *"Gaia Terrarium Tracker provides environmental monitoring support, not veterinary advice."*
   - Review UI displays the sending provider and model provenance without generic placeholder text.
3. **Usage and throttling:**
   - Positive integer configurable daily cap (default 20 calls/day, Owner configurable in Settings).
     (Unlimited option is held for future roadmap; active contract enforces integer cap).
   - Every outbound provider HTTP request (catalog, test, turn, care) increments the shared current-day
     durable count.
   - Strictly 1 outbound provider request globally install-wide; concurrent calls are rejected, not queued or
     retried automatically. A 30-second account cooldown applies after dispatch, including failed requests.
   - Explicit per-answer Save (`POST /api/keeper-ai/reviews/:id/save`) persists one selected completed
     server-held validated answer, its redacted question, provenance, manifest, and frozen cited
     evidence under `<scopeId>/.keeper-reports/ai-review-<generatedMs>-<uuid>.json` (excluded from
     backups, atomic publication with strict ENOSPC isolation). Each scope allows up to 12 unexpired
     saved answers; a 13th save is refused with `409 SAVED_REVIEW_LIMIT_REACHED` and the earliest
     eligible expiry timestamp. Expiry is measured 12 weeks from answer generation time with no
     manual early deletion. Saved reviews and weekly syntheses remain readable via
     `GET /api/keeper-ai/saved-reviews` and `GET /api/keeper-ai/weekly/*` even after provider key
     deletion, AI disablement, `keeper_ai` off, or replacement of `latest.json`.
   - Demo mode uses synthetic fixtures only: zero key reads, zero outbound calls, and no saved reviews.

---

## 5. Development lanes and verification

- **Lanes:** Backend fixer (`lib/keeper-ai/**`, `lib/services/keeper-ai.js`, `routes/keeper-ai.js`, tests),
  Designer (`public` sources, styles, review UI, mobile reflow), Docs lane (owned paths), Parent
  (integration, validation, read-only review, PR merge, app-only release).
- **Verification:** Mock Google contract + 100% backend wiring tests; UI real journey (prepare manifest ->
  consent -> initial turn -> validated findings -> evidence inspection -> follow-up turns on desktop/mobile
  keyboards at 320px); strict secret, auth, snapshot, race, privacy, and cap gates; full `npm run ci:all`.
