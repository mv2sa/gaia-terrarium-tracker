---
project: "Buzz"
description: "Keeper review and optional browser notifications for recurring monitoring incidents."
status: active
current: "Track 4 adds zero-dependency self-hosted VAPID closed-tab Web Push with payloadless privacy firewall, SSRF guards, and Settings/Inbox opt-in."
next: "Qualify physical browsers (including iOS Home Screen push), Pi outbox/heater cadences, and camera photoperiod windows against field evidence."
updated: "2026-12-18"
availability: "optional"
availability_note: "Default-off experiment for signed-in Keepers and Owners. An Owner starts monitoring and each browser opts into notifications."
---

# Project Buzz

The desktop incident queue with shared hub outage and supporting evidence, phone incident,
mute confirmation, browser notifications, overview entry, recovered probe, and experimental switch
review images are retained in the private archive.

## Review the design

The interactive design study is retained in the private archive. Open it in a browser. Start in Settings, turn
on **Monitoring incidents**, choose **Start monitoring**, then open **View incidents**. The study
represents an Owner with synthetic equipment. The scenes share one timeline in installation-local
time. Changes persist in that browser’s sample storage. The notification control simulates consent.

On Overview, follow the incident entry. In Reports, review the hub outage and inspect the earlier
Canopy recovery. Try **Mute repeats…** on the probe, cancel once to inspect the scope, then confirm.
Open **Muted repeats** to inspect history and unmute. The existing hub outage remains visible.

## Decisions from design review

- Buzz is an **Experimental feature**, independently off by default for each installation.
- Keep incidents in Gaia for the next visit, including incidents that recover between visits.
- Offer **browser notifications** in the first version. A running, opted-in browser can display an
  eligible new incident. When all Gaia tabs are closed, the server keeps the inbox for the next visit.
- A persistent mute applies to **everyone on this installation**, for the identified source and
  recurring condition. Keep the history accessible and provide an explicit Unmute action.

The [monitoring incident contract](../features/buzz-monitoring-incidents.md) covers roles, evidence,
recovery, experimental access and acceptance. [Issue #243](https://github.com/mv2sa/terrarium-tracker/issues/243)
contains the broader signal inventory. The planned [Keeper fleet review queue](project-keeper-ai.md#capability-3-deterministic-fleet-review-queue-ka-04)
provides the home for triage. [PR #1164](https://github.com/mv2sa/terrarium-tracker/pull/1164)
already supplies deterministic climate drift and rapid-change evidence to Reports.

## Milestone ledger

| Milestone | Status | Acceptance or dependency |
| --- | --- | --- |
| Screens and keeper workflow | Direction accepted | Desktop and phone studies cover entry, evidence, review, recovery, mute, browser alerts and experimental access. |
| Qualify signal inputs | Implemented with synthetic fixtures | Five-minute checks. Two observed connection failures for a known hub, or more than 30 minutes of missing samples for a previously reporting probe. Require positive, source-specific evidence for recovery. |
| In-app monitoring and team controls | Implemented | One server evaluator retains episodes without a browser. Signed-in Keepers and Owners share review. An Owner starts or pauses checks and mutes or unmutes one recurring condition for everyone. |
| Browser notification delivery | Implemented, physical qualification pending | An opted-in running browser checks fresh authority, permission, mute and episode eligibility before display. See the browser and device qualification limits below. |
| Additional signals | Track 3 implemented (synthetic fixtures) | Server sensor-history outbox delivery stall (>30 min observed lag) and fixed camera missing frames with filename/storage provenance and photoperiod quiet hours; field calibration pending. |
| Closed-tab Web Push | Track 4 implemented (synthetic fixtures) | Zero-dependency Node `node:crypto` P-256 VAPID ES256 JWT + payloadless RFC 8030 tickle pushes, private `NOTES_DIR/auth/` storage, SSRF guards, account/pause suppression, 404/410 pruning, SW coordination, and Settings/Inbox UI; physical mobile push qualification pending. |

The previews reuse Gaia’s stylesheet, icon font, mark and two committed Arcadia illustrations.
The desktop captures use a 1280px viewport and phone captures use 390px. Sample times illustrate
episode boundaries. Operating defaults are documented in the feature contract. Physical browser and sensor qualification remains open.

An offline Chromium walkthrough passed at 1280px, 390px and 320px with 200% text. It exercised
the default-off and resume flows, browser opt-in simulation, review without recovery, cancelling
and confirming a mute, cross-tab updates, history access, reload persistence and unmuting.

## First release qualification

The store tests run two signed-in readers against one private incident file. They cover a complete
outage and recovery between visits, restart, changed assignment lineage, grouping, stale review
revisions and a mute surviving until explicit unmute. The Pi tests exercise the active-generation
sample projection with synthetic SQLite records. HTTP tests exercise the actual Local Auth and
Demo boundaries, reveal, explicit start, hide and resume, plus backup exclusion.

The production shell has desktop and phone coverage for the queue, source evidence, shared review,
mute confirmation and history. The browser tests include a 320px view with enlarged text and
keyboard focus return. Headless Chromium registered the dedicated worker, displayed a new opening
with the native notification API, deduplicated it and honored opt-out. Native alert delivery
requires HTTPS or localhost, the Notifications and Service Worker APIs, Web Locks and writable browser storage. The inbox remains usable on other
browsers. Physical Pi and mobile OS notification checks remain open.

Independent review identified six cases now covered by regression tests. The Pi-managed map
tests remove and re-add a probe through the operator API and preserve an unrelated binding.
Server tests cover advancing stale readings, verified hub replacement during restart and a
failed pause write. Browser tests cover one-minute background polls, quiet return from suspension
and a server-side change of access while permission or worker registration is pending.

Further review exercised an in-flight probe read during reassignment. The live daemon tests now
complete the predecessor’s reading on either side of the replacement’s first capture and verify
both against the operator API. Additional regressions cover storage restoration, legacy map
permissions and mutes, verified removals despite a sibling’s clock error, a failed Pause followed
by a browser-closed restart, and an outstanding inbox read across tab suspension.

The next review traced a wrong-channel recovery across Pi and server authority. Captures now
identify the physical assignment in both modes. Regressions cover a successor sampled before
discovery, a future-dated capture surviving a Gaia restart, and a map read failure during a
save. Server tests move the established history file aside during a poll or Pause and restore
it across shutdown. Browser tests hold an old poll across opt-in from the current or another tab.

An authority-switch test now follows a Pi-selected probe on a different channel from the server
configuration through its first reading, overdue incident and recovery. Settings tests exercise
Pause during a history outage, including an unconfirmed write, a saved decision with history
still unavailable, and Resume after the original history returns.

Storage tests interrupt Start and Resume after the new decision becomes visible on disk.
They follow eight five-minute intervals without an open tab and verify the hub outage appears
in the inbox. They also cover a continuing disk error across restart and an Owner pausing
before Gaia can confirm the start.

A loopback Pi test drops the connection before sending HTTP headers, refuses seven checks
and then answers again. On return, the keeper sees one unreviewed hub recovery with the
original last contact, first missed check, opening and recovery times.

## Track 2: coverage diagnostics

Field observation: upgrading the web app independently of the Pi runtime silently left Buzz at
`coverage: "unknown"` without a container log or UI explanation; pre-Buzz Pi operational-status
responses omit `buzz_check`.

This slice adds ephemeral in-memory closed-enum `coverageReason` classification in
`lib/buzz-acquisition.js` and `lib/services/buzz.js`, deduplicated sanitized transition logging,
and plain-language guidance in Reports' Inbox and Settings. `buzz-incidents.json` remains v2
for rollback compatibility.

The simplified Overview banner stays hidden without active or unreviewed incidents. Real incidents
show a compact red alert or recovered indicator; Reports and Settings retain full coverage and
diagnostic status.

At the next live qualification pass, compare the 30-minute `OVERDUE_MS` window with the daily
12:30–12:45 PM SHT31 heater dry-down cycle and 15-minute `READ_INTERVAL_SECONDS` cadence.

## Track 3: server history delivery and fixed camera monitoring (2026-12-14)

Implements two independent source-health domains on top of Gaia 3.23.0 without modifying
`package.json` or `lib/authorization.js`:

- **Stalled expected server sensor-history delivery (`history_delivery`)**: activates only when
  `SENSOR_AUTHORITY_ENABLED=1` and Pi `sender_enabled: true`; compares Pi capture sequences against
  indexed O(log N) `sensor_events` / `sensor_gap_markers` watermarks matched by
  `sha256([producer_id, generation_id, fence])` (`authority_identity` added compatibly on Pi while
  server-authoritative 3.23.0 Pis work immediately without upgrade). Active backfill resets wait;
  maintenance locks, restores, and restart downtime fail closed; hub outages group open delivery
  episodes; recovery requires post-opening server ingest across all matched probes.
- **Missing expected camera frames (`camera`)**: inspects real camera-capable enclosures via strict
  registry and bounded symlink-rejecting `TIMELAPSE_DIR/YYYY/MM/DD/*.jpg` traversal, keyed by
  logical `(terrariumId, mode, normalizedPrefix)`. Enforces dual canonical filename and storage
  `mtime` provenance (15-min max skew, 5-min future quarantine across restarts, DST fall-back
  disambiguation). Respects configured photoperiods (2h lights-on window, lights-off pauses miss
  counting while still accepting recovery frames; 24h fallback when unscheduled). Never alerts on
  camera-less enclosures or infers animal visibility.
- **Storage, notifications, and KA-04 boundary**: private `buzz-incidents.json` moves to schema v3
  with atomic v1/v2 read-upgrade and fail-closed rollback compatibility against 3.23.0. Generic
  browser notification preview copy updates to "A monitoring source needs review. Open Gaia for
  details." KA-04 projects `buzz_history_delivery_stalled` (1a) and `buzz_camera_frames_missing`
  (1c) cleanly while suppressing duplicate `camera_stale` / `camera_missing` fallbacks when Buzz
  covers a camera.

## Track 4: closed-tab self-hosted Web Push (VAPID) (2026-12-15)

Adds zero-dependency self-hosted closed-tab Web Push on top of Gaia 3.24.0 without modifying
`package.json`, `package-lock.json`, or `lib/authorization.js`:

- **Private VAPID keypair and subscription storage (`lib/buzz-push-vapid.js`, `lib/buzz-push-store.js`, `lib/buzz-push-validation.js`)**:
  uses Node 22 built-in `node:crypto` P-256 key generation and RFC 8292 ES256 IEEE-P1363 JWT
  signing. Persists `buzz-push-vapid.json` and `buzz-push-subscriptions.json` under anchored
  `NOTES_DIR/auth/` (`0600` files in `0700` dir), automatically excluded from backups and refused
  on restore. Generates VAPID keys lazily only when Monitoring incidents is enabled in real Local
  Auth mode, never in Demo Mode or when the feature flag is off. Enforces caps of 8 browsers per
  account and 64 per installation, plus strict HTTPS port-443 public-hostname endpoint validation
  and P-256 `p256dh`/`auth` validation.
- **Privacy-safe payloadless push sender (`lib/buzz-push-sender.js`, `lib/services/buzz.js`, `routes/buzz.js`)**:
  dispatches strictly payloadless RFC 8030 + RFC 8292 tickle pushes (zero enclosure names, raw
  readings, keeper notes, or secrets) only on newly eligible, unmuted incident openings. Resolves
  and rejects private, loopback, link-local, CGNAT/Tailscale, multicast, and reserved IPv4/IPv6
  targets before outbound HTTPS delivery, pinning approved addresses without following redirects.
  Suppresses and aborts delivery
  immediately when Buzz is paused or disabled, reconciles and revokes subscriptions on account
  disable, deletion, or role loss, prunes `404`/`410` expired subscriptions, bounds timeouts and
  concurrency, and emits only deduplicated sanitized failure categories without secrets or
  endpoints.
- **Service worker and UI (`public/buzz-notifications.js`, `public/app/features/buzz/*`)**:
  extends the dedicated worker with a `push` listener showing the generic preview for each
  opening, coordinates with visible and background tabs to avoid double
  notifications, and rechecks live auth on click before opening the inbox. Exposes open-tab and
  closed-tab push opt-in, status, HTTPS/iOS Home Screen/blocked guidance, and unsubscribe/revoke
  controls in both Settings (`#buzz-monitoring-controls`) and Reports' Browser notifications
  disclosure, synchronized with `/style-guide` and `DESIGN.md`.

### Track 4 regression checks (2026-12-17)

Rebased on `63695fc`. Added 47 browser tests for account handoffs, subscription rollback,
worker activation failures, duplicate suppression and inbox recovery. All 4,824 frontend tests
passed with 94.16% global statement coverage. `push.js` reached 100% statements and branches;
`notifications.js` covered all 159 statements. All 334 focused backend tests, eight Buzz smoke
tests and two visual comparisons passed against the approved baselines. Physical browser
qualification remains pending.

### Track 4 final candidate `e7d7f2a` (2026-12-17)

On base `63695fc`, the candidate pinned outbound connections to validated addresses, rechecked
eligible openings and account authority, serialized shared-browser changes, and required matching
endpoint hashes, VAPID keys and registration timing for worker delivery. The full frontend run
passed 4,836 tests in 250 suites with 94.16% global statements, 100% statements and branches in
`push.js`, and 99.39% statements in `notifications.js`. All 44 full-CI commands passed (native
run `808059a9-a93d-4e6f-9a13-0f1241f04282`, GitHub status `61956762051`). This evidence applies
only to that candidate. Subsequent PR #82 corrections require fresh validation.

### PR #82 review follow-up (2026-12-18)

The Owner approved personal delivery controls in Residents & Care for Keepers and Setup &
Hardware for Owners. Only Owners can start or pause monitoring. Review fixes cover revocation
during delivery, batch invalidation, canonical endpoint matching, subscription status refresh,
lock denial, accessible live regions and remote removal without local push support. Focused
checks passed: 197 frontend tests, 76 backend tests, nine browser journeys and both approved
visual comparisons. These checks do not replace full CI on the new head.

### Per-opening delivery (2026-12-18)

The Owner retained one alert per eligible opening. Verified subscriptions use exclusive worker
delivery with inbox recovery on provider failure. Each opening runs through the same bounded
subscription workers, with no provider replacement topic or shared worker notification tag.
Synthetic offline and simultaneous-opening regressions reproduced lost alerts before this fix.
