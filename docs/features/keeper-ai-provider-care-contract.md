# Keeper provider choice and grounded care — implementation contract

The Google/OpenAI and native-search care paths below are implemented. The
[Keeper AI tracker](../projects/project-keeper-ai.md) owns release, installation and live
qualification evidence; source implementation and mocked success do not qualify an account
or installation for live care. This contract supersedes earlier Google-only/no-search
restrictions narrowly for the two official providers and explicit care actions, not Oracle.

## Historical implementation-stage delivery boundary

The later Owner request to combine this source with C12 and commit to the remote supersedes the
pre-CI publication stop below for that combined candidate only. Required local gates, staging,
commit and push are admitted; deployment, runtime operations, migration and live provider holds
remain. The original implementation-stage boundary is retained below as historical context.

- Implement Google plus OpenAI for report review/follow-ups and grounded care.
- Keep both write-only keys, one explicitly active provider; no automatic fallback.
- Stop before full commit CI: no `ci:all`, commits, push, PR, release or deployment.
- Focused tests, builds, independent reviews and actual visual previews are required.
- No live provider requests, credential inspection or production data mutations.
- Preserve the dirty retained care lane; recover selected files into this lane only.
- Weekly scheduling, saved AI conversations/comparison history, CV and hardware
  control remain excluded. Normal baseline Save is the only persistence boundary.

## Provider settings and transport

Extend existing settings/status with `provider: 'google' | 'openai'`.
Owner settings additionally expose `providers`, keyed by provider ID, with sanitized
`configured`, `model`, `model_name`, `validated`, `validation_state` and care capability.
No credentials, key revisions or internal epochs cross the public boundary.

Existing settings/key/models/test endpoints accept an explicit provider selector.
Legacy omitted selectors mean Google, never whichever provider happens to be active.
Use `PUT /settings` with `{ provider }` for explicit active-provider selection;
model/key/catalog/test actions must operate on the explicitly selected provider record.
Provider switching revokes in-flight contexts and disables global enablement.
Unchanged provider-specific receipts may survive switching back, but never auto-enable.
Changing a provider's key/model invalidates its receipts; A-to-B-to-A model changes
do not revive an earlier receipt. Deleting active credentials never promotes another.
Inactive credential changes preserve active receipts and shared allowance.

The Owner's key confirmation permits installation-local storage and provider authentication.
`PUT /key` does not dispatch; after saving a new key the browser initiates one catalog refresh.
Provider requests authenticate with the selected provider's own key (`x-goog-api-key` for
Google, `Authorization: Bearer` for OpenAI). The key does not enter the prompt and is never
returned through settings/status. Catalog calls contain no report or care evidence. The
explicit report-model test uses only a synthetic report and fixed question and does not
request native search. Pass the report test and explicitly enable Keeper AI before attempting
the optional native-search care test. Non-test report/care sends use the active provider, not
the provider being edited. Report reviews exclude caretaker notes, saved care sheets, general
instructions, and similar note fields unless you opt in for that review and its follow-ups. Other
selected fields, such as resident origin, can still contain text that is sent with limited
redaction. See the [data-flow notice](../beta-privacy-notice.md) for per-send consent and hosted
retention limits.

One coordinator owns install-wide concurrency, durable daily HTTP calls and account
cooldown across report, care and both providers. Every actual dispatched request is
charged before dispatch. No retry/recount/continuation or environment-key fallback.
Normalize usage without adding OpenAI reasoning twice to its inclusive output count.
Missing search/tool usage is unknown, not zero. HTTP quota is not a monetary ceiling.

OpenAI uses official HTTPS endpoints, no redirects or configurable base URLs:
`/v1/models`, `/v1/responses/input_tokens`, `/v1/responses`. Generation uses `store: false`,
no remote conversations, previous-response chaining or background mode.
Report requests use strict structured output and the same local safety/quantity
validators; keep the 2,000-token output bound and immutable report projection.
Model access is intersected with a small officially verified capability registry;
unknown limits or capabilities fail closed. Care requires native search and HIGH
reasoning, with effective input capacity bounded by native search's 128k context.

Initial verified registry (official model pages checked 2026-11-16): `gpt-5.4-mini`
and `gpt-5.4-mini-2026-03-17` have 272,000 maximum input and 128,000 maximum output
tokens; `gpt-6-astra` has 922,000 maximum input and 128,000 maximum output tokens.
Both support Responses, structured outputs, HIGH reasoning and native web search.
Discovery still requires actual account access and explicit capability testing.
Do not include `gpt-5.4` until its maximum input capacity is established; the model
page publishes a context window, not a maximum input limit.
References: <https://developers.openai.com/api/docs/models/gpt-5.4-mini>,
<https://developers.openai.com/api/docs/models/gpt-6-astra>.

## State and compatibility

Legacy Google state is normalized in memory without a write on status/navigation,
preserving matching report receipts, enablement and usage; it never qualifies care.
Use one canonical private v2 state containing provider records and shared counters.
Legacy-runtime refusal must prevent old corrupt-state deletion from resetting both
keys or allowance. Planned migration: durable v2 preparation followed by an atomic,
non-followed legacy-path symlink tombstone, accepted only as an exact ownership marker.
All crash cuts and exact-old-code endpoint mutations need disposable-fixture proofs.
Prepared v2 without the committed tombstone is pending migration, never dispatchable;
explicit recovery reconciles the captured legacy fingerprint. No silent stale adoption.
Old-code rollback is monitoring/manual-care capable, Keeper unavailable. Never restore
old credential/usage preimages to reactivate AI. No live migration is authorized here.

Safety hold discovered during implementation: unchanged legacy processes cannot honor
a new-code transaction lock. Existing-state preparation/recovery now refuses unless the
internal operation receives explicit stopped-runtime attestation; HTTP handlers never
supply it. Care requires committed v2, while legacy report compatibility remains readable.
Fresh empty installs may initialize v2 without adopting legacy data. The Owner approved
implementation and fixture testing of an offline migration/cleanup procedure after stopping
the legacy runtime. Live use, stopping/restarting production, and full CI remain separately
held. Request-time concurrent old/new migration is neither supported nor claimed.
The [offline procedure](../operations/keeper-ai-state-migration.md) specifies explicit path and
attestation, dry-run purity, fixed-path cleanup and interruption handling. A non-reclaiming
private offline gate serializes apply operators and fences cooperating legacy/v2 writers
before and after canonical-lock acquisition. HTTP cannot supply its inode/token-bound capability.

## Care endpoints and result envelope

Retain `POST /care/test` (Owner), `/care/draft` and `/care/compare` (Owner/Keeper).
The ordinary status DTO carries `capabilities.care` with `ready`, `validation_state`,
`thinking_level:'HIGH'`, `contract_version` and native capability availability.
Care qualification is distinct from report qualification and requires Keeper AI already enabled
with a current report qualification. Care-test success does not enable AI or replace the report
receipt. Advance care compatibility for the new content rules.
The shared new care compatibility constant is `keeper-ai-care-v2`; the source-policy
version is `keeper-care-sources-v1`. The old unmerged v1 care receipt does not qualify v2.

Draft request: explicit enclosure plus `{ resident_id, species, target_profile_id?,
context_epoch, consent:true }`. Comparison: `{ profile_id, species, context_epoch,
expected_content_sha256, consent:true }`; server loads saved sheet, not a client echo.
Use one shared canonical SHA-256 input of the saved sheet bytes for the comparison fence.
Actor, scope, restore epoch, provider/key/model, selected identity/assignment and saved
content are checked at admission, after awaits and before returning a result.
An explicit Owner care test sends a built-in synthetic species, not saved care data.
Real research and comparison each require fresh consent: research sends only the selected
saved species as user data; comparison also sends the redacted saved sheet text, not a
client echo or unrelated records. IDs, fingerprints and context fences stay in Gaia.
Care sends use one token count and at most one generation with the care prompt; generation
requests native search (`google_search` or `web_search`) and `store: false`. Native search
may derive queries from the prompt and may cost extra. No photos, report history or
separate keeper notes are attached. Pattern redaction cannot catch every private detail
someone writes in a species label or sheet. Reports and report tests never request native search.

Result keeps `action:'draft'|'compare'`, `species`, `profile_id`, native `content`,
`sources:[{id,title,uri,verified_publisher:false}]`,
`supports:[{start_byte,end_byte,source_ids}]`, `provenance`, `usage`, `context`.
V2 requires `disposition:'draft_ready'|'review_only'`. Only an explicit first native
line `Research outcome: Draft for review` permits a draft-ready research result.
`Research outcome: More information needed`, absent/unknown protocol, and all
comparisons are review-only. Native content is retained unchanged; the UI never
infers adoptability from prose and independently enforces this typed boundary.
Add `presentation` discriminated by provider: Google requires validated scriptless
Search Suggestions; OpenAI requires validated native inline citations, no fake widget.
Exact shapes: `{provider:'google', search_suggestions:string}` or
`{provider:'openai', citations:[{start_byte,end_byte,source_ids}]}`.
Keep `search_suggestions` only for Google compatibility, not as an OpenAI requirement.
Provenance includes provider display name, model, nullable native model_version,
HIGH, generated_at, contract_version. Context includes captured content fingerprint.
Do not invent missing model versions or source credibility.

Research only saved active species, exact trimmed/case-insensitive deduplication.
Existing nonblank matching guidance, including unassigned profiles, blocks duplicates.
Choose explicitly among blank targets; otherwise create one new unassigned draft.
Relevant unsaved species/sheet/assignment changes block comparison; unrelated drafts
do not. Ambiguous identity or inadequate sources produce view-only uncertainty,
not a substitute-species actionable draft.

Research topics: identity/applicability; enclosure/enrichment/social considerations;
thermal gradient and measurement location; lighting/UV; moisture/ventilation/water;
diet/routine nutrition; routine management; variations/disagreements; limitations.
Missing applicable evidence stays missing. Numerical recommendations need citation,
units and conditions. No averaging conflicting ranges into a claimed safe interval.
Comparison identifies the saved statement, cited guidance and limitations:
Supported = applicable agreement; Conflicting = comparable material contradiction;
Unresolved = insufficient/non-comparable/disagreeing evidence. Omission is not conflict.
No overall score, welfare certification, automated target changes or clinical advice.
Clinical instructions are not endorsed or reproduced as treatment. Ordinary husbandry
and referral wording must not be rejected merely for mentioning health-related words.
Native citation mechanics do not establish truth, entailment or publisher reputation.

## Durable research provenance

Optional `research_provenance` on each profile:
`{ version:1, species, provider:'google'|'openai', model, model_version:null|string,
generated_at, contract_version, source_policy_version, text_basis:'care-sheet-v1',
content_sha256, sources:[{id,title,url}], citations:[{start_byte,end_byte,source_ids}] }`.

The text basis is the existing canonical saved `care_sheet` representation, including
existing trimming. Canonicalize once and deterministically remap native span offsets;
native review remains unchanged. Never hash trimmed text with untrimmed offsets.
Use Draft stages text/source/provenance together, affecting one card only.
Normal Save commits them atomically. Neither staging nor Save assigns residents,
fills targets, changes schedules or clears unrelated drafts.
Content/species edits detach passage citations; retain immutable origin fields/links
and the original hash, with empty citations. Never rehash edited prose as generated.
Metadata is recorded attribution, not authenticated scientific/model qualification.
Imported metadata cannot enable AI. No raw envelopes, query archives, widget HTML,
duplicate original text, key revisions or comparison verdicts are persisted.
Absence remains valid for old/manual profiles; omitted fields preserve existing data,
explicit null removes attribution through normal Save.
Include metadata in client normalization, semantic dirty tracking, collectors, server
validation, baseline JSON export and backup/restore. Saved attribution remains visible
when AI/experiments are off. Markdown export provides citations when bound, otherwise
an origin-only footer; importing Markdown never reconstructs trusted metadata.

## UX and transport

Care entry points use the [Keeper AI experimental switch](experimental-features.md), independent
of Backup & Restore. No new actions while that switch or actual AI enablement is Off/Unknown.
Off transitions preserve staged manual drafts. Demo reads no real credentials or data.
Use action-local consent/progress/error, keyboard-accessible inline source links,
no focus/scroll theft on completion, explicit Cancel with honest remote-charge wording.
Research previews/selectors are not drafts. Metadata changes/staging are real drafts.
Unrelated form edits must not discard paid research; relevant ABA edits block adoption.

Care has no app token ceiling. Google native-search care generation has a 60-second default;
Google token counting and report requests retain their 30-second default. OpenAI limits,
the 2 MiB response bound, and the 120-second browser deadline are unchanged. A timeout does
not retry or undo a dispatched request. Settings identifies a care-test timeout separately
from a report-model test and explains that a dispatched request may still incur charges.
Ordinary baseline Save currently has a 100KiB parser: qualify a finite route-specific
envelope from complete supported baseline/care fixtures and JSON escaping, without
raising global limits or imposing a smaller arbitrary sheet/source-count limit.
413 must be static, zero-write, and preserve all drafts. No new sparse Save workflow.
