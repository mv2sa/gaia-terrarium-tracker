# Fleet review: KA-04 PR 4A

Fleet review is a deterministic review queue, not veterinary advice or an animal welfare assessment.
It does not change equipment, targets, or care. Review the underlying evidence and consult a qualified
veterinarian for animal health or behavior concerns.

## Sources and biological context

Buzz owns monitoring incidents, their mutes and reviews. Fleet review projects active, unmuted Buzz
episodes without duplicating source faults that Buzz covers. KA-04 owns telemetry and camera
freshness checks and retrospective climate triage; review Buzz items using the Buzz endpoint.
Camera file modification time describes current storage, not camera health or animal visibility.

The baseline `baskingProbes` field is an optional array of at most 16 distinct
`{ "terrarium": "id", "label": "recorded label" }` pairs. Each terrarium must match the
baseline's enclosure and labels must be nonempty, at most 200 characters, and free of control
characters. Probes identify measurement locations, not animal body temperature or welfare.
Reference, ambiguous, and incompatible probes cannot establish basking evidence. Ambient cohorts
exclude designated basking probes. An unavailable selection remains unavailable.

## Rolling triage

`fleet-triage-v1` evaluates the preceding 24 hours using up to 24 additional hours of carry-in
history. A phase needs at least four valid samples and 50% supported coverage. Ambient measurements
also need at least one supported hour. Invalid, faulted, incompatible or conflicting readings and
instrumentation gaps are excluded. The configured current schedule is applied retrospectively; it
may not describe past equipment behavior. Basking below-target evaluation omits the first 30 minutes
after lights on. Above-maximum overheating evaluation has no grace period and runs throughout the
day and night, with separate day and night evidence when the schedule is available. It uses the
full window when the schedule is unavailable. Live basking inventory and historical
probe inventory are evaluated separately.

Ambient temperature uses a 0.5 C deadband, sustained evidence of 90 minutes and 15% of supported
time, or an acute excursion of 3 C for 30 continuous minutes. Ambient humidity uses a 3 percentage
point deadband, 120 minutes and 20%, or 15 percentage points for 45 continuous minutes. Basking
temperature uses a 1 C deadband, 60 minutes and 15%, or 3 C for 30 continuous minutes. Basking
needs at least 30 minutes of supported time, up to one hour depending on the phase length.
Insufficient evidence is disclosed rather than treated as an all-clear.

## Shared review and API

Reviews are shared team state in the protected `auth/` directory, excluded from backups. An item
returns to the active queue after recurrence, escalation, changed target, condition or probe set,
or material worsening: at least 1 C, 5 humidity percentage points, or 20 percentage points of
out-of-target supported time. Reviewed state is not an acknowledgment of animal health.

Buzz suppresses fallback connectivity checks only for the hub, probes, and cameras it covers.
Per-domain Buzz coverage evaluates sensors and cameras independently so a partial camera domain
does not degrade sensor coverage; stale or partial domain coverage falls back after ten minutes.
Active Buzz `history_delivery` episodes project as Tier 1a (`buzz_history_delivery_stalled`) in
`sensor_source` without suppressing live probe or basking inventory checks. Active or muted Buzz
`camera` episodes and freshly Buzz-assessed cameras project as Tier 1c (`buzz_camera_frames_missing`)
in `camera` and suppress KA-04 `camera_stale` and `camera_missing` fallbacks (excluding `camera`
from `evaluatedDomains` to preserve prior KA-04 review state), while `camera_unavailable` archive
faults and cameras still waiting for a first Buzz baseline continue surfacing through KA-04.
Muted active Buzz episodes are counted. Conditions reconcile independently per evaluated domain,
including conditions that disappear. Generation and epoch fences protect reviews and invalidations
during a scan. An occurrence generation is included in evidence fingerprints, so an earlier
occurrence cannot acknowledge a recurrence.

`GET /api/fleet-review` rejects query parameters and returns a no-store snapshot with its canonical
64-character hex `fleet_snapshot_hash`. Active Keepers and Owners may read; installations without
Local Auth receive a read-only snapshot. Demo returns synthetic read-only data without reading real
sources. `POST /api/fleet-review/review` accepts exactly `issue_key` and `evidence_fingerprint`,
requires an authenticated active Keeper or Owner session outside Demo, and compares the fingerprint
against current evidence. A mismatch returns 409. Reviews are blocked during restore with
`FLEET_REVIEW_RESTORE_ACTIVE`. Buzz reviews use `POST /api/buzz/review`.

When the total deadline expires, the response retains completed enclosure results and marks remaining
work as timed out. An unreadable review-state file produces a degraded, read-only telemetry snapshot;
review writes fail closed. Registered real enclosure IDs beginning with `demo-` remain real camera
owners. Frame lookup uses the current real registry ownership, and enclosure paths are checked against
the current registry before reading. A changed scope discards reconciliation and cache publication.
Demo isolation uses trusted request scope, not the enclosure ID.

Restored installations are read-only and use retained historical evidence, including cache-only
enclosures, without checking current camera or live sensor freshness. Review findings depend on available measurements and configured targets. A designated
probe does not measure the animal, and historical schedule assumptions may differ from actual
operation.

## Optional AI fleet briefing (KA-04 PR 4B)

A Keeper explicitly triggers preparation and reviews the manifest before consenting to send a
briefing to the selected provider. `POST /api/keeper-ai/fleet-briefing/prepare` requires the
64-character hex `fleet_snapshot_hash` returned by `GET /api/fleet-review`. The server resolves
that hash against its bounded read-only `snapshotsByHash` cache (10-minute retention window,
maximum 16 entries, refreshed on active cache serves) rather than silently rebuilding against a
newer queue state. Review writes, config, baseline, or registry changes, and restores immediately
invalidate or supersede cached snapshots, returning `409 SNAPSHOT_MISMATCH` so the UI surfaces a
stale-snapshot notice and refreshes the queue. Preparation also computes and pins the 64-character
hex `prepared_projection_hash` for the exact projected payload.

`fleet-briefing-projection-v1` enforces an exact 32 KiB (32,768-byte) projection limit and supplies
typed `F-*` evidence with honest enclosure evidence states (`not_measured`, `not_configured`,
`not_applicable`, `no_records`, `unavailable`, `partial`, `limited`, and `reviewed_active_only`
coverage limits are disclosed rather than flattened to an all-clear). Enclosures without active
queue items use the neutral `enclosure_no_active_items` classification rather than affirming
"within target" or certifying an all-clear. Individual reviewed-item details stay local to the
installation and are excluded from the provider projection, which carries aggregate reviewed-item
counts only. Keeper notes, care sheets, raw logs, raw history arrays, photos, filesystem paths,
and credentials are also excluded. Untrusted provider-facing labels pass through bounded path
sanitization that strips home-directory (`~/...`), UNC, relative, and nested slash or backslash
paths before projection.

Room Reference 24h context uses deterministic probe validation rather than arbitrary room guesses
and requires sufficient supported duration (not just raw sample count) before reporting
`available`. When supported duration or measurement coverage is below threshold, the manifest
reports `reference_status` as `limited` (or `insufficient_coverage`), alongside `unavailable`,
`omitted` (to fit the size limit), or `not_configured`.

Per-send consent discloses daily request allowance before dispatch: hosted providers (Azure AI
Foundry, OpenCode Zen, and OpenRouter) use one shared daily request, while Google and direct OpenAI
use up to two shared daily requests (token check and generation). Unsuccessful or rejected
dispatches can still consume shared daily allowance.

`fleet-briefing-response-v1` has five parts: briefing summary, cross-enclosure patterns, missing or
limited evidence, observational manual checks, and approved source views. For `manual_checks`,
the model selects only from a closed enum of vetted observational check IDs, which the server
expands into fixed English sentences rather than rendering free-form model advice. Prepare,
generate (including `provenance`), and evidence responses are strictly pinned to `briefing_id`
and exact 64-character hex `fleet_snapshot_hash` and `prepared_projection_hash` values, and
generate and evidence responses return the server-refreshed `idle_expires_at` so client expiry
timers stay aligned. Invalid responses are rejected with a closed rejection category. URLs,
prescriptions, and queue mutations are not allowed.

The briefing is strictly read-only and held in ephemeral memory, bound to the account and workspace,
with a 30-minute idle (`idle_expires_at`, refreshed and returned on generation and evidence lookups)
and two-hour hard TTL (`expires_at`), and excluded from backups. Its install-wide routes require
Local Auth and an active Keeper or Owner, deny Demo, and enforce a fail-closed server-side
`keeper_ai` experimental admission gate. If `keeper_ai` is turned off mid-session, an
already-dispatched authorized briefing may settle and an already-displayed briefing with its cached
evidence remains readable, while new prepares, sends, and uncached evidence fetches are blocked.

**Safety:** AI can make mistakes. Check important findings against the evidence. This briefing is
an environmental monitoring review aid, not veterinary advice or a welfare assessment. Consult a
qualified veterinarian for health or behavior concerns.
