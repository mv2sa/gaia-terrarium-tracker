# Privacy and data flow

Deterministic Reports run locally without an AI provider. Optional, default-disabled Gemini review
can send selected report evidence and questions to Google after setup, enablement and explicit send
consent. The historical no-provider-transmission statement below does **not** describe this capability.

## Historical informational card

The former **Settings → Data & Support → Privacy & Data Flow** card used this wording before
optional Gemini review was implemented. It is retained here as history, **not current data-flow
guidance**; the no-provider-submission sentence no longer describes all app capabilities:

> Records are stored on this installation. Downloads create files you can choose to share;
> backups and diagnostics are not uploaded automatically. Account email, when used, goes through
> the configured email service and includes the recipient’s address and an account link.
> Gaia does not use AI analysis or send records to AI providers.

That card was an explanation, not a legal policy or consent flow. The old versioned AI/privacy
acceptance UI remains retired. Current optional review has separate key-connection and per-send
consent controls; see [on-demand AI review](features/keeper-ai-review.md).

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
- Deterministic Reports run locally without AI credentials. Optional Gemini review defaults off.
  After Owner setup, model validation and enablement, an explicitly consented review sends a bounded
  projection of selected report evidence and questions to Google. Notes are excluded unless explicitly
  included; photos and private file paths are not sent. Setup catalog refreshes and model tests also
  contact Google when explicitly requested (saving a new key initiates one catalog refresh).
  The key stays in installation-local auth state and is not returned to the browser. Current setup
  explains Google's data use and links its terms; successful key/model testing does not prove paid
  service status or zero retention. See `lib/services/keeper-ai.js`, `lib/keeper-ai/state-store.js`
  and `public/html/10-tab-settings-system-engine-oracle.html`.
- This is **not** a claim that Gaia makes no external requests. Configured sensor services,
  account email, and browser resources have their own network behavior.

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
