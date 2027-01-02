# Experimental features

This contract belongs to [issue #1089](https://github.com/mv2sa/terrarium-tracker/issues/1089).
The [execution tracker](../projects/project-experimental-features.md) distinguishes implementation,
verification and deployment. The initial implementation is not authority to change a live flag.

## Product boundary

- **Settings → Setup & Hardware → Experimental features** has independent, persistent,
  install-wide switches. Only the Owner can change them. Each saves separately and remains
  discoverable while off; there is no master switch.
- **Keeper AI** (`keeper_ai`) controls provider setup, Reports review and care research/comparison.
  **Backup & Restore** (`blue_whale`) controls ongoing Settings → Data & Support Backup & Restore
  entry points, including backup health and storage, destination controls, managed keys, raw camera
  merge review, and protected archived-resident export/restore. First-run onboarding restore on an
  empty installation
  (`needs_setup: true`) is available directly to an authenticated non-Demo Owner so a fresh install
  can recover from a backup without creating a placeholder enclosure first; see
  [`docs/features/blue-whale-bw-c17-unified-restore-ux.md`](blue-whale-bw-c17-unified-restore-ux.md).
  This switch does not control Blue Whale offline tooling or operational holds.
- **Monitoring incidents** (`monitoring_incidents`) reveals the [shared incident inbox](buzz-monitoring-incidents.md)
  to signed-in Keepers and Owners. The Owner starts monitoring separately. Hiding the feature pauses
  checks and browser delivery and preserves history and installation-wide mutes.
- **Smart Plug Sync** (`smart_plug_sync`) reveals the Owner-only [Babylon bench pilot](smart-plug-sync.md).
  Showing it does not pair a plug or switch a load. An existing or stop-pending link must be
  stopped and verified before the Owner can hide this feature.
- **Timelapse playback buffer** (`timelapse_buffer`) graduated from experimental to the default
  [saved-video player implementation](timelapse-media-quality.md#saved-video-playback--1135) and no
  longer appears in Experimental features. Any pre-existing `experimental-timelapse-buffer.json`
  file on disk is ignored untouched for rollback safety; during mixed-version/rollback transitions,
  the browser decoder discards a valid legacy `timelapse_buffer` boolean/null key at the response
  boundary without exposing flag state or blocking unrelated experimental switches.
- Missing state defaults all features off. Unknown or unreadable decisions fail closed for new actions;
  do not reveal controls before the authoritative decision arrives. Eligible surfaces retain an
  accessible **Experimental** marker, subject to existing role, capability and Demo Mode rules.
- Deterministic Reports and manual resident/care workflows are not experimental in this classification.
  KA-06 retired the legacy historical-original-file archive UI and routes; raw files remain untouched.
- Enabling experiments reveals access only. It never enables AI, validates a model, sends evidence,
  reads a private key, creates an archive, configures destinations or starts background operations.
- Off transitions must preserve saved feature configuration, records and recovery state. They must
  not strand an active operation, discard a draft or falsely report that a request was cancelled.
- Future experimental features start behind the same small shared
  mechanism. Graduation requires an explicit classification change; no alternate flag framework.

The switch card reads “Installation-wide. Saving starts immediately.”
An Owner’s change starts a request for that feature. Wait for confirmation before relying on the
new setting. Another browser may still show its previous reading until it refreshes. A confirmed
Off row shows its switch and Off state without helper copy or reserved helper space. Checking,
saving and unresolved feedback stay visible and accessible beside the affected switch.
Keep recovery notices with the affected feature.

Experimental markers should be discreet, compact inline labels rather than control-sized pills.
Keep the label readable and accessible; reducing a noninteractive marker must not reduce the touch
target or affordance of its associated button or switch.
Heading markers share the retained heading line box and must not grow collapsed peer cards or
crowd their carets. Keep the existing marker font size and full word; action labels and markers
may wrap onto separate lines when needed, without splitting the marker or reducing button targets.
For the [two backup actions](buttons.md#backup-action-states), update only the text inside
`[data-backup-action-label]`. Both descriptions reference the **Experimental** badge in the heading.

## Trusted setting and HTTP boundary

`GET /api/experimental-features` returns
`{ "features": { "keeper_ai": false, "blue_whale": false } }` with the current booleans.
Optional keys `smart_plug_sync` and `monitoring_incidents` appear when enabled
(`true`) or unreadable (`null`). An omitted optional key means Off, including on an older server. Under
the existing authorization model, Keepers and Owners can read it. Owner-only
`PUT /api/experimental-features` accepts exactly a known `feature` ID and a boolean `enabled`.
It updates only that feature against the latest saved state and returns the same full shape as GET.
Both responses use `Cache-Control: no-store`; errors are static and sanitized.

The decision is installation-local, not an enclosure preference. Its file lives beneath the existing
auth-protected storage subtree, using private atomic writes. Existing auth-data exclusion/refusal
rules keep it out of export and prevent restore from importing an enabled flag. Demo Mode must not
read or mutate the real installation decision.

The newer switches use separate sibling files in the same protected subtree, leaving the older
files readable by prior versions. A missing or unreadable sibling does not change the other
settings. Smart Plug Sync additionally requires an authenticated real Owner even when Local Auth
would otherwise be bypassed; its device APIs and worker have their own closed-by-default checks.

Legacy `{ "enabled": true }` reveals both original features but never newer features; legacy `false` and absent state
leave both off. Reads never migrate the file. The first valid change writes the per-feature shape;
unknown features or corrupt state must not be silently overwritten. A legacy build cannot interpret
the new file. Preserve it for any rollback and never flatten a mixed setting to a legacy On value.

This narrow control does not replace account/scope authorization or gate existing feature APIs.
Hiding controls is not security. Direct API clients retain their existing policy; archive formats,
AI validation, per-send consent, request accounting and operational holds do not change.

## Lifecycle and recovery

The shell binds the control closed and loads its optional decision without blocking retained
monitoring or care views. Confirmed real-scope auth/demo transitions invalidate pending decisions;
Demo never queries the real setting endpoint. Foreground checks verify account and Demo scope
without resetting unchanged work. A different scope requires a reload. Back/Forward suspension
invalidates pre-suspension reads, not a possibly dispatched save; return starts a fresh check and
never replays a write. Final page disposal aborts the lifecycle.

An unconfirmed save leaves only that switch unverified and shows “Couldn’t confirm the change.
Reload to check.” Reloading reads what was saved; it never resends the change. There is no separate
check button.

New actions require the relevant feature's On decision. Existing authorized requests may settle
without treating Off or temporary Unknown as lost account authority. A local disable may be refused
only for that feature's active work or drafts. Activity in one feature must not block or reveal the
other. An external disable retains truthful progress, results and drafts for that feature, with
new actions closed. It never implies a dispatched operation was cancelled.

Durable protected **and** ordinary staged-restore pointers permit an exact-job recovery-only
exception. Status, review, resume, finish or cancellation retain the existing job/authority rules;
encrypted recovery still requires matching material and the existing fresh Owner confirmation.
New recovery requests wait for matching foreground authority, even when the flag decision fails.
Selecting Managed key can read eligible choices for an already verified staged archive. It never
selects a key or enables key management. No archive or restore status format changes are needed.
Repeated gate paints do not replace the active recovery controller. Completing/cancelling a job
does not permit another upload while Off. Only new choices/actions are hidden: recovery progress,
status and cancellation remain reachable, with one explanatory notice rather than duplicate warnings.

## Keeper scope boundary

The [provider/care contract](keeper-ai-provider-care-contract.md) defines separate provider
enablement, validation and consent. For interactive review and care surfaces, the Keeper AI
experimental switch controls UI visibility and passive status reads. For [Keeper AI weekly
synthesis](weekly-reports.md#keeper-ai-weekly-synthesis-ka-03), `keeper_ai` also acts as a narrow
server-side admission gate on opting in, background dispatch, and manual retry. Off hides synthesis
controls and empty Saved Keeper AI reviews; saved syntheses and reviews remain readable read-only,
including after provider key deletion. For optional AI fleet briefings
([fleet review](keeper-ai-fleet-review.md#optional-ai-fleet-briefing-ka-04-pr-4b)), `keeper_ai`
also acts as a narrow fail-closed server-side admission gate; an already-dispatched authorized
briefing may settle and already-displayed briefings and cached evidence remain readable, while new
sends and uncached evidence fetches are blocked. The same fail-closed `keeper_ai` server gate
applies to optional [grounded troubleshooter](keeper-ai-troubleshooter.md) AI guidance, while
deterministic fact collection and curated runbooks remain available when `keeper_ai` is Off.
Saved manual care text and accepted research attribution remain readable while Off or after key deletion.

## Verification

The source is `public/app/features/experimental-features.js`, with shared admission/pointer helpers
in `public/app/core/experimental-access.js` and reveal/badge styling in
`public/css/28-experimental-features.css`. Edit CSS partials and regenerate the single served
stylesheet; do not hand-edit `public/index.css`.

Prove default-off, legacy mapping, independent persistence and Owner-only mutation through
service/route/auth tests. In the actual browser, exercise all four combinations, disabled-feature
request suppression, in-flight work and exact-job recovery, Demo isolation, and stable Reports and
archive access. Check desktop, narrow layouts and enlarged text. Focused success is not a full-gate
receipt, live deployment or physical-device acceptance.

Shared app fixtures default closed; experimental positive journeys explicitly opt in through their
context or isolated installation API. Do not auto-enable experiments in a shared loader or add
production shortcuts for tests. Enlarged-text assertions must wait for actual layout settling, not
measure immediately after changing the font size.
