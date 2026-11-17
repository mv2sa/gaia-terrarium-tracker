# Experimental features

This contract belongs to [issue #1089](https://github.com/mv2sa/terrarium-tracker/issues/1089).
The [execution tracker](../projects/project-experimental-features.md) distinguishes implementation,
verification and deployment. The initial implementation is not authority to change a live flag.

## Product boundary

- **Experimental features** is an install-wide, persistent Owner-controlled setting in
  **Settings → Setup & Hardware**. The control remains discoverable while off.
- Missing state defaults off, including on upgrade. Unknown/unreadable browser decisions fail
  closed; do not briefly reveal controls before authoritative state arrives.
- All Backup & Restore entry points, including protected archived-resident export/restore, and both
  Keeper AI setup and Reports review are experimental. While enabled, eligible surfaces carry an
  accessible **Experimental** label. Existing role, capability and Demo Mode restrictions still apply.
- Deterministic Reports, manual resident/care workflows and the separate historical-original-file
  archive are not experimental in this classification.
- Enabling experiments reveals access only. It never enables AI, validates a model, sends evidence,
  reads a private key, creates an archive, configures destinations or starts background operations.
- Off transitions must preserve saved feature configuration, records and recovery state. They must
  not strand an active operation, discard a draft or falsely report that a request was cancelled.
- Future features, including smart power plugs and notifications, start behind the same small shared
  mechanism. Graduation requires an explicit classification change; no alternate flag framework.

Experimental markers should be discreet, compact inline labels rather than control-sized pills.
Keep the label readable and accessible; reducing a noninteractive marker must not reduce the touch
target or affordance of its associated button or switch.
Heading markers share the retained heading line box and must not grow collapsed peer cards or
crowd their carets. Keep the existing marker font size and full word; action labels and markers
may wrap onto separate lines when needed, without splitting the marker or reducing button targets.

## Trusted setting and HTTP boundary

`GET /api/experimental-features` returns exactly `{ "enabled": false }` or `{ "enabled": true }`
for authenticated Keepers and Owners under the existing authorization model. Owner-only
`PUT /api/experimental-features` accepts exactly one boolean `enabled` field and returns the saved
decision. Both responses use `Cache-Control: no-store`; errors are static and sanitized.

The decision is installation-local, not an enclosure preference. Its file lives beneath the existing
auth-protected storage subtree, using private atomic writes. Existing auth-data exclusion/refusal
rules keep it out of export and prevent restore from importing an enabled flag. Demo Mode must not
read or mutate the real installation decision.

This narrow control does not replace account/scope authorization or gate existing feature APIs.
Hiding controls is not security. Direct API clients retain their existing policy; archive formats,
AI validation, per-send consent, request accounting and operational holds do not change.

## Lifecycle and recovery

The shell binds the control closed and loads its optional decision without blocking retained
monitoring or care views. Confirmed real-scope auth/demo transitions invalidate pending decisions;
Demo never queries the real endpoint, and returning to real scope requires a fresh read. A persisted
bfcache suspension keeps its owned listeners; final page disposal aborts the lifecycle.

New actions require the enabled decision. Existing authorized requests may settle without treating
Off or temporary Unknown as lost account authority. The control refuses a local disable while
related work/drafts remain active; an external disable retains truthful progress/results and drafts,
with new sends or unrelated jobs closed. It never implies a dispatched operation was cancelled.

Durable protected **and** ordinary staged-restore pointers permit an exact-job recovery-only
exception. Status, review, resume, finish or cancellation retain the existing job/authority rules;
encrypted recovery still requires matching material and the existing fresh Owner confirmation.
Repeated gate paints do not replace the active recovery controller. Completing/cancelling a job
does not permit another upload while Off. Only new choices/actions are hidden: recovery progress,
status and cancellation remain reachable, with one explanatory notice rather than duplicate warnings.

## Keeper scope boundary

The approved [provider/care slice](keeper-ai-provider-care-contract.md) explicitly adds
new care research/comparison entry points to this existing visibility mechanism.
Saved manual care text and accepted research attribution remain readable while Off;
revealing a new action never validates a provider or supplies send consent.

This setting classifies the existing Keeper AI Settings and Reports review entry points for
visibility only. It does not redesign the current review, gate its existing APIs, authorize new
provider actions or settle saved-content policy. Any future Keeper capability or server-side
dispatch gate needs its own accepted contract and authorization. Merely enabling this visibility
switch does not grant those permissions.

## Verification

The source is `public/app/features/experimental-features.js`, with shared admission/pointer helpers
in `public/app/core/experimental-access.js` and reveal/badge styling in
`public/css/28-experimental-features.css`. Edit CSS partials and regenerate the single served
stylesheet; do not hand-edit `public/index.css`.

Prove persistence/default-off and Owner-only mutation through service/route/auth tests. Prove actual
browser request suppression, alternate entry points, off/on/unknown and in-flight transitions, demo
isolation and stable Report/archive availability. Test both narrow and desktop layouts and enlarged
text. Focused success is not a full-gate receipt, live deployment or physical-device acceptance.

Shared app fixtures default closed; experimental positive journeys explicitly opt in through their
context or isolated installation API. Do not auto-enable experiments in a shared loader or add
production shortcuts for tests. Enlarged-text assertions must wait for actual layout settling, not
measure immediately after changing the font size.
