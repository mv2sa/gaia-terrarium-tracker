# Keeper AI Care Profiles — original scope and release gates

The approved 2026-11-16 [provider/care contract](keeper-ai-provider-care-contract.md)
extends this original Google scope to OpenAI and adds explicit structured provenance.
The earlier Google source-use decision below remains historical, not a legal finding
or automatic authorization for materially different source retention or provider use.

The decisions below describe the original Google slice, not the current release or
live-qualification status. The [Keeper AI tracker](../projects/project-keeper-ai.md) owns execution
evidence. For both providers, [current data flow](../beta-privacy-notice.md#optional-keeper-ai-what-leaves-this-installation)
explains what the keeper agrees to send. Manual care-profile editing, import/download, assignment
and Save remain the authoritative workflow.

## Owner decisions

- An explicit action starts Google Search-grounded assistance for one selected active species
  missing usable matching guidance. Detection is local; opening Settings spends no provider calls.
- A separate action compares a saved active care sheet with sourced guidance. It returns
  AI-assisted supported/conflicting/unresolved findings, not veterinary certification.
- Both care actions are entirely absent when Keeper AI is off or its status is unknown. Requests
  also fail closed on authority, workspace, enclosure, enablement and configuration changes.
- Both actions use the selected Gemini model at HIGH thinking. No silent model/reasoning fallback
  and no application-imposed token ceiling apply to care. Native model and transport capacities,
  finite deadlines, byte bounds, response checks and cancellation remain.
- Existing report review keeps its reasoning settings, 2,000-token output bound and report-only
  validators. One existing shared coordinator enforces daily provider HTTP call accounting,
  cooldown and concurrency for both capabilities.
- Each care action makes one token-count request and at most one generation request. Every
  dispatched request counts even if its output is rejected. No automatic retry, recount,
  continuation, partial-output concatenation or background species sweep is introduced.
- Google searches inside generation can have separate charges. HTTP request counts are not a
  monetary/search-query budget; missing search-charge evidence is unknown rather than zero.

## Eligibility and persistence

Use nonblank saved active species, deduplicated by trimmed case-insensitive exact identity. Do not
guess synonyms, substitute another species or include retired-only residents. A nonblank matching
profile already exists even if unassigned: present manual assignment instead of creating duplicates.
Research may fill a chosen blank profile draft. Comparison initially uses saved active assigned
profiles; relevant edits need saving before dispatch.

Pin actor, scope, generation, selected species/profile and canonical content fingerprint before
research/comparison. Recheck after awaits and before draft staging. User edits win; stale results
cannot overwrite them. Accepted content must not assign residents, fill enclosure targets, alter
schedules or clear unrelated drafts. Normal Save is the only persistence boundary.

Prefer native grounded Markdown wrapped in a typed app DTO, not model-generated JSON citation
offsets. Validate native text, HTTPS citation URLs, part/source indices, UTF-8 byte ranges and
required suggestions; never infer publisher reputation from a model bibliography or proxy title.
Tool-input tokens must be accounted separately in care usage totals. No raw provider output,
grounding metadata, search HTML, private transcript, or source index is automatically persisted.

## Grounding release gates

The Owner selected Google Search grounding; a catalog-only implementation is not a substitute.
Google's Additional Terms, effective March 23, 2026, constrain Grounded Result display, modification,
storage and reuse. End-user individual-copy permission must not be presumed to cover editable
shared profile storage. The Owner completed the human terms evaluation during this execution,
interpreted explicit individual-result copy/save and intended enclosure-profile sharing as permitted,
and authorized that workflow. This is Owner-attested interpretation, not written Google permission
or an agent-issued legal compliance finding. Preserve the individual-action, attribution,
no-collection/no-crawling boundaries; materially different reuse requires another decision.

Display native results with their required Search Suggestions without application-DOM HTML
injection, tracking, source-link crawling or an interstitial. Secure sandboxing must preserve the
documented presentation. Proxy links/titles do not independently establish the publisher; the
source-policy/provenance boundary must be qualified without claiming app-certified reputation.
Source preference remains reputable veterinary, university, zoo and vetted species-specialist
material; unverified or conflicting evidence stays explicit for keeper review.

Add separate Owner-controlled care qualification bound to key/model, care contract, HIGH,
native protocol and source policy. The existing report test disables AI/revokes reviews and must
not be reused for care testing. Missing legacy care qualification cannot restore Oracle state.
An enabled authenticated account may read zero-provider availability to learn current off/on state;
that read never exposes care actions before a positive status response.

## Required evidence

Qualify selected-species-only dispatch, exact shared call counting, HIGH request construction,
care output above 2,000 while report limits remain, native truncation without continuation,
UTF-8 citation ranges, tool-input usage, safe suggestions, missing/invalid sources, cancellation,
disable-during-request, scope/profile ABA and preserved assignments/targets/drafts. If permitted
persistence needs new metadata, extend normalizers/collectors and prove save/reload/download and
backup/restore round-trip; do not parse Markdown to recover authority.

Official references: [Grounding](https://aistudio.google.com/docs/google-search?generate-content=true),
[thinking](https://aistudio.google.com/docs/thinking?generate-content=true),
[Additional Terms](https://aistudio.google.com/docs/terms#grounding-with-google-search), and
[REST generation metadata](https://ai.google.dev/api/generate-content).
