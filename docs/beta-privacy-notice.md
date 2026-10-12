# Privacy and data flow

Current informational wording for **Settings → Data & Support → Privacy & Data Flow**:

> Records are stored on this installation. Downloads create files you can choose to share;
> backups and diagnostics are not uploaded automatically. Account email, when used, goes through
> the configured email service and includes the recipient’s address and an account link.
> Gaia does not use AI analysis or send records to AI providers.

This is a plain-language explanation, not a legal policy or a consent flow. Reading the card
does not make a request, record acceptance, grant permission, or change any feature gate.
There are no Accept, Withdraw, or re-consent controls. Do not resurrect retired AI/privacy UI.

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
- Active AI analysis and provider submission were retired by EX-01. Historical records remain
  historical; downloading them does not send them to a provider.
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
