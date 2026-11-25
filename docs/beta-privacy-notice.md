# Privacy and data flow

Deterministic Reports run on your installation and need no AI provider or API key. Experimental
Keeper AI is optional and off by default. When configured and enabled, it can send selected data to
the active provider, Google or OpenAI, only on explicit user actions. It never switches providers
or retries a send automatically.

## Historical informational card

The former **Settings → Data & Support → Privacy & Data Flow** card used this wording before
optional Gemini review was implemented. It is retained here as history, **not current data-flow
guidance**; the no-provider-submission sentence no longer describes all app capabilities:

> Records are stored on this installation. Downloads create files you can choose to share;
> backups and diagnostics are not uploaded automatically. Account email, when used, goes through
> the configured email service and includes the recipient’s address and an account link.
> Gaia does not use AI analysis or send records to AI providers.

That card was an explanation, not a legal policy or consent flow. The old versioned AI/privacy
acceptance UI remains retired. Keeper AI has separate key-connection and per-send consent controls;
the historical no-provider-submission statement does not describe them.

## Current data flow

- Installation storage holds care records and settings. Downloaded files are separate copies
  on the keeper's device; the keeper decides whether and where to share them.
- Backup and diagnostics actions generate downloads, not automatic support uploads. Diagnostics
  use the existing redaction and exclusion rules; backups and historical original files have
  their own documented exclusions and must not be described as fully redacted or encrypted.
- Configured account email uses `lib/services/mailer.js`. Password reset and invitation email
  include the recipient address and account link; invitations also include role and expiry
  (`lib/services/password-reset-email.js`, `lib/services/invitation-email.js`). This explanation
  does not enable email, account activation, or passkeys.
- The old automated AI analysis/provider pipelines were retired by EX-01. Historical records remain
  historical; downloading them does not send them to a provider.
- This is **not** a claim that Gaia makes no external requests. Configured sensor services,
  account email, and browser resources have their own network behavior.

## Optional Keeper AI: what leaves this installation

An Owner separately allows experimental visibility, connects a key and confirms the provider's
data-use disclosure, and selects the active provider. Pass the report-model test, then explicitly
enable Keeper AI. Only then can the Owner run the optional native-search care test.
Saving a key, passing either test or enabling Keeper AI is not consent to send care records or Reports.
Both providers' keys can be saved, but only the provider selected for a setup operation, or the
active provider for a report or care send, is contacted. Gaia stores keys in protected local auth
state and does not return them through its settings or status responses. Each provider request
sends that provider's own key in an HTTPS authentication header, not as prompt content.

| Action | Data sent to Google or OpenAI |
| --- | --- |
| Open settings or read cached model choices | Nothing. These are local reads. |
| Save a new key or refresh model choices | Saving is a local write. The setup screen then initiates one catalog refresh; the Owner can also request a refresh. Discovery sends the key for authentication and catalog request metadata (e.g. Google pagination), not keeper records. A refresh can use more than one HTTP request. |
| Test the saved report model | The selected model receives an app-generated test question and synthetic report evidence for input counting and, if admitted, generation. No saved records or native search are used. |
| Prepare a saved Report | Nothing. Gaia prepares a bounded, redacted evidence selection from that saved Report and shows its scope and notes choice before sending. |
| Send a review or follow-up | The initial consent checkbox and Send action let Gaia share selected evidence and the redacted question. Caretaker notes, saved care sheets, general instructions, and similar note fields are excluded unless you opt in before preparation. Other selected fields, such as resident origin, can still contain text that is sent. Redaction and evidence limits apply. The choice stays fixed for the review. Each deliberate follow-up send can share the same evidence and original question, earlier questions and replies, and the new redacted question. No native search is used. |
| Test native-search care research | The Owner confirms a separate test using a built-in synthetic species, not the installation's care records. It requests the selected provider's native search and does not save a care sheet. |
| Research a care profile or compare a saved one | Each action asks for separate confirmation. Research sends one selected saved species; comparison also sends the text of its saved care sheet, not an unsaved edit. Text is redacted before dispatch. No report history, separate keeper notes, photos, or unrelated records are attached. Comparison is read-only; staging a research draft and saving it are separate keeper actions. |

On admitted AI sends, the provider receives the prompt for token counting and receives it again if
generation proceeds. A local medical refusal or a no-evidence reply makes no request for that turn;
a later provider-assisted follow-up can include earlier turns in its context. Report evidence
excludes photos, private path fields and unrelated records. Redaction covers recognized patterns
and is not a guarantee that arbitrary identifying or sensitive text is removed. Check the selected
report, including resident fields, for sensitive text before sending and leave it out of questions.

Care generation uses Google Search grounding or OpenAI web search through the selected provider.
That provider may run queries derived from the prompt; Gaia does not send its own independent
search request. Native search may have separate charges. The installation's shared daily HTTP
request allowance is not a spending or search-query limit.

Generation requests use `store: false` and do not create remote conversations. This is not a
promise of zero retention. [Google's Gemini API terms](https://ai.google.dev/gemini-api/terms)
distinguish paid and unpaid use; unpaid content may be used to improve products and may be human
reviewed. Paid service does not rule out abuse monitoring or operational retention. OpenAI says API
data is not used for training by default unless you opt in; [its API data controls](https://platform.openai.com/docs/guides/your-data)
describe retention, abuse monitoring and account-dependent exceptions. Current provider terms,
regional treatment and account settings apply. A working key or model test does not prove billing
status, zero retention, or live care readiness.

Provider choice and care request paths are implemented, not a blanket claim of live qualification.
Care actions require compatible committed state and their separate native-search qualification
on top of explicitly enabled, report-tested Keeper AI. Live qualification remains pending in the
[Keeper AI tracker](projects/project-keeper-ai.md). No scheduled AI, automatic care changes,
animal-health determinations, or veterinary advice are supported. See the
[review contract](features/keeper-ai-review.md),
[care contract](features/keeper-ai-provider-care-contract.md), and
[safety guidance](safety-confidence.md).

## Historical consent records and restore

Earlier releases used versioned AI privacy consent, withdrawal, and safety acceptance. Those
historical decisions remain in project records; they are not current product controls or a
promise to request re-consent. `beta-privacy-consent.json`, `safety-acceptance.json`, and manual
onboarding acknowledgements remain protected, excluded from backup/diagnostics and refused by
restore through `lib/auth-data-protection.js`. Restoring an archive must never import or
reactivate historical consent. Retained compatibility modules support that exclusion, not an
active consent flow.

## Forbidden beta-privacy phrases

Do not make unsupported legal, security, or data-flow claims in app copy:

- privacy policy
- terms of service
- GDPR compliant
- HIPAA compliant
- your data is safe
- fully private
- we do not collect any data
- encrypted at rest

These bans complement the welfare-language rules in [`safety-confidence.md`](safety-confidence.md).
