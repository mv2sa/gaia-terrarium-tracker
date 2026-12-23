# Monitoring incidents

Desktop queue, phone detail, mute for everyone, and browser alerts review images are retained in
the private archive.

A keeper returning to Gaia should be able to answer three questions quickly. Which sources stopped
reporting? Which enclosures lost coverage? Which sources produced fresh evidence again?
The installation-wide inbox is called **Monitoring incidents**. Project status and the design study
live in the [Buzz tracker](../projects/project-buzz.md).

## Entry and return visits

Overview hides the monitoring banner unless an active or unreviewed recovered incident needs
attention; then it shows a compact banner with an alert or recovery icon and concise scope context.
Reports and Settings keep the monitoring entry and full coverage diagnostics reachable. Reports
keeps its enclosure-specific landing and adds a **Monitoring incidents** link across all enclosures.
Following that link preserves the enclosure selection used by saved reports. A desktop keeper can
select an incident beside its evidence. A phone opens the detail as a full-width view with a
return link to the queue. The independent camera and sensor states remain visible on Overview.

The queue puts active items needing review first. Reviewed active items have a quiet, separate
group. A recovery that happened between visits stays under **Recovered before review** until
the team reviews it. An explicit review records actor and time. Opening a notification, opening
Reports or refreshing a tab leaves the review decision to the keeper. Settled items and muted
conditions retain an inspectable history.

## What creates an incident

| Signal | Evidence to open | Evidence to recover |
| --- | --- | --- |
| Sensor hub unreachable | The configured hub repeatedly fails distinct reachability checks while Gaia’s evaluator is operating. Group known assignments under one hub incident. | A fresh, valid response from the same hub establishes contact. Evaluate each assigned probe on its own evidence. |
| Assigned probe overdue | A reachable hub supplies trustworthy assignment and sampling evidence. A previously reporting probe is overdue for its expected cadence. | A newer, valid reading for the same logical probe proves sampling resumed. An unrelated sample or cached payload cannot close it. |
| Server sensor-history delivery stalled | A reachable hub reports `sender_enabled: true` and fresh local readings while `SENSOR_AUTHORITY_ENABLED=1` is active, and server watermarks for one or more cryptographically matched generations fail to advance for more than 30 minutes of continuous observation. Active backfill progress resets the wait. | Every matched active probe catches up in `sensor_events` and at least one fresh reading is received after the episode opened. |
| Expected camera frames missing | A configured, unambiguous fixed camera with a verified baseline stops producing newer frames whose canonical `YYYYMMDDHHMMSS` filename timestamp and storage `mtime` agree within 15 minutes, for more than 2 hours of scheduled lights-on time (or 24 hours continuously when no lighting schedule is configured). Lights-off hours pause miss counting. | A newer owned frame with verified filename and storage timestamps after the episode opened arrives in storage, including during lights-off. |
| Coverage unknown | A suspended evaluator, invalid clock, unreadable assignment inventory, unreadable camera archive/registry, or unusable response leaves the affected domain unknown. An HTTP response with an application error is evidence the endpoint answered. | A successful evaluation restores visibility for that domain. Each detector then evaluates any open incident using its own recovery criterion. |

Display the last successful response or reading, first observed miss, time the persistence rule
was met, and latest check. The actual loss of contact can fall between two checks. Show the
installation date and timezone. An empty queue with complete evaluations can say **No active
monitoring incidents**. In the inbox, with incomplete coverage, show **Monitoring status unavailable** or name
the unassessed sources. An unconfigured source stays **Not measured**.

Use the assignment authority and per-probe sample timestamps. The Pi operational status endpoint
exposes these for supported configurations. Overview also exposes a payload-level fallback
timestamp and caches/coalesces successful reads. Neither a shared payload clock nor two readers of
one cached observation establish two independent probe readings or hub checks. Distinguish normal
cycling, backfill, clock changes and assignment transitions. Use the documented logical identity
starting with `(terrarium, label)`, and establish continuity across configuration changes. A mux
channel or a display label alone cannot carry an incident or mute to a replacement source.
[Pi operational status](../../sensors/sensor_api.py) · [Overview freshness](overview-timeline.md#live-probe-readings-and-freshness-contract)

The server checks the configured Pi every five minutes. Two independent connection failures for a
previously identified hub open one incident. A socket that closes before the Pi sends HTTP
headers counts as a failed connection. A reachable hub must show more than 30 minutes
without a newer sample for a previously reporting assignment before Buzz opens a probe incident.
A sample that advances with an old timestamp can indicate clock drift or backfill. It resets
the observed wait. A verified response can identify a replacement hub or confirm recovery
immediately, including after a quick restart.
A replacement's first fresh capture can precede the check that discovers it. The observed wait
starts at discovery. Gaia remembers the sequence of a future-dated capture across restarts.
Recovery then requires a later capture with a valid sample time.
A missed or invalid evaluation breaks continuity. An unmeasured assignment waits for a usable
sample. Eight mux channels on one Pi can cover any registered enclosure.

The Pi must support the Buzz projection of `/api/sensors/operational-status` and supply its node
identity. Checks carry a unique challenge to reject cached responses. The Pi binds sample time to
the active producer, generation and assignment fence, excluding heater cycles. An older Pi or
unattributable sample leaves coverage unverified. The hub and probe detectors use elapsed time
and source evidence independently of temperature or humidity values.

For `unknown` or `partial` coverage, Gaia classifies the latest in-process acquisition or evaluator
limitation with a closed set of sanitized reasons: `pi_upgrade_required`, `pi_cached_response`,
`pi_node_id_missing`, `pi_invalid_response`, `pi_http_error`, `pi_redirect_rejected`,
`pi_unreachable`, `pi_url_invalid`, `pi_transition_pending`, `pi_inventory_invalid`,
`server_delivery_maintenance`, `server_delivery_unavailable`, `delivery_lineage_unverified`,
`camera_registry_invalid`, `camera_archive_unavailable`, `camera_prefix_ambiguous`,
`camera_timestamp_future`, `camera_timestamp_skew`, `camera_timestamp_unverified`,
`camera_schedule_unavailable`, and `restore_in_progress`.
Each source domain (`sensors`, `historyDelivery`, `cameras`) evaluates independently and rolls up
to the overall coverage status, so camera-only installations without a sensor hub remain
`available` when cameras are verified. The server logs deduplicated sanitized transition warnings;
Reports' incident inbox and Settings show plain-language guidance. Overview stays silent for
non-incident `unknown` or `partial` coverage. Reasons are not persisted in the v3 incident ledger,
and URLs, hostnames, filesystem paths, and raw errors are not exposed.

Expected server sensor-history delivery monitors canonical BW-07 outbox delivery only when both
server authority (`SENSOR_AUTHORITY_ENABLED=1`) and Pi `sender_enabled` are active. Legacy
`SENSOR_HISTORY_SOURCE=pi` nightly cache sync without server authority stays unconfigured. Buzz
compares Pi capture sequences against indexed O(log N) `sensor_events` / `sensor_gap_markers`
watermarks bound by `sha256([producer_id, generation_id, fence])`. Active backfill advances the
server watermark and resets the observed wait; server maintenance locks and active backup restores
fail closed to partial coverage; restart downtime resets pending waits. If the hub goes
unreachable, an already-open delivery episode groups under the hub outage until contact returns.

Fixed camera monitoring inspects real, non-reference, non-demo camera-capable enclosures via
`loadRegistry({ strict: true })` and bounded symlink-rejecting archive traversal under
`TIMELAPSE_DIR/YYYY/MM/DD/*.jpg`, keyed by logical identity `(terrariumId, mode, normalizedPrefix)`.
Camera-less enclosures never generate alerts, and camera frame checks never infer animal
visibility or welfare. Frame timing requires both canonical filename wall time in the installation
timezone (with DST fall-back disambiguated by storage `mtime`) and storage `mtime` to be
non-future (at most 5 minutes skew) and agree within 15 minutes. Future frames are quarantined
across restarts; skewed or touched old files fail closed to `camera_timestamp_skew`; enclosures
with a configured photoperiod pause miss counting during lights-off and open after 2 hours of
observed lights-on time (24 hours continuously when unscheduled). The private `buzz-incidents.json`
ledger uses schema v3 and upgrades v1 and v2 ledgers atomically on read; rolling back to Gaia
3.23.0 fails closed safely while preserving independent `buzz-monitoring.json` pause controls.

In both server-managed and Pi-managed modes the daemon reads the channel selection and its
assignment identity together before sampling. It records the authority, physical assignment
and canonical generation alongside the mapped SQLite reading in one transaction. In Pi-managed
mode the local map selects the channel, and the terrarium and label identify the canonical
generation. A Pi-managed probe can report on a different channel from the server configuration.
Buzz receives the corresponding capture sequence. Older rows without capture evidence leave sample timing unknown until a verified
reading arrives. Removing and re-adding a probe creates a new identity, even if the clock has
moved backwards or the database is temporarily unavailable. File permission changes and
ordinary saves preserve existing assignments and mutes. When an existing map or binding cannot
be read, the operator API asks for a retry and preserves the map and its history. A complete inventory retires removed
assignments even when a remaining probe has an unusable timestamp.

## Review, mute and recovery

| Keeper action | Effect |
| --- | --- |
| **Mark reviewed** | Owners or Keepers acknowledge this episode for the team. A continuing outage stays active. Recovery followed by another qualifying outage creates a new episode. |
| **Mute repeats…** | Owner action from an active or recovered item. Confirm the exact condition, source, installation-wide audience and indefinite duration. Remove matching episodes from everyone’s attention queue and browser alerts. |
| **Muted repeats → View history** | Show the rule, who set it, when, current evidence and past transitions. Continue recording matching episodes so the evidence survives the mute. |
| **Unmute** | Restore the condition for everyone. Show a still-active episode once, with its original start. Previously suppressed transitions remain available in history. Start browser delivery with the next newly eligible opening. |

Use one mute per installation, detector and verified source identity. A **Fern House / Canopy /
overdue readings** mute leaves other probes, other enclosures and hub connectivity eligible.
A hub mute applies to repeated loss of that hub’s connection. A continuing hub outage contributes
one queue item even if several dependent probes go quiet. An already established individual
probe outage keeps its evidence through the hub outage. A response from the hub alone cannot
resolve it. Surface independent probe faults again when evidence permits.

Shared review and mute writes must be authenticated, idempotent and visible on other sessions.
Bind review to the observed episode and evidence revision so an old tab cannot review a recurrence.
An Owner can remove an obsolete rule after a source is retired. Explicit reassignment starts with
fresh eligibility. Demo may illustrate isolated synthetic incidents and cannot alter real rules.

## Experimental access and delivery

Use the independent, installation-local **Monitoring incidents** switch in **Settings → Setup &
Hardware → Experimental features**. A real Owner manages experimental access. Missing state
defaults off, and an unreadable decision closes new actions. The **Start monitoring**
action explicitly begins background checks after reveal. Turning the feature off pauses checks and
browser delivery and hides Buzz surfaces. Preserve episodes, reviews and mutes. Enabling access
again offers **Resume monitoring**. The disabled interval has unknown coverage.
[Experimental features contract](experimental-features.md)

Once started, one server-side evaluator records bounded transition evidence even when every
browser is closed. Restore open episode IDs and mute rules on restart. Do not manufacture checks
for downtime. Coalesce repeated observations and re-evaluate after restart before surfacing a new
transition. Keep derived operational state installation-local and outside animal-care records and
portable backups. Retain unreviewed recoveries across visits. Retain the 200 most recent settled, reviewed or suppressed episodes, all open episodes and
unreviewed recoveries awaiting attention. Keep up to eight recent rule actions per episode.
A storage failure makes monitoring unavailable until the state can be read and written safely.
If a pause cannot be saved, checks stop immediately. Gaia retries the local write every five
minutes, on the next state request and during graceful shutdown. The inbox can stay closed.
The monitoring decision and the incident history have separate private files. If established
history disappears, Gaia waits for its return. A saved Pause also applies to restored history.
Settings keeps **Pause monitoring** available to an authorized Owner when history is unavailable.
It confirms the pause once Gaia verifies the saved decision, or offers a retry when confirmation
is unavailable. Start and Resume require a verified monitoring state.
If a Start or Resume write fails, Gaia checks the saved decision again even with the inbox
closed. Checks run once Gaia confirms the active decision. A saved pause takes precedence.
An unreadable experimental setting at startup requires an Owner to resume after access returns.

**Browser notifications** are optional per signed-in account and browser. Keepers manage
personal alerts in **Settings → Residents & Care → Monitoring notifications**. Owners use
**Settings → Setup & Hardware → Incident monitoring controls**. Both can also use the Reports
inbox. Only Owners can start or pause monitoring. Turn on the desired switch to request browser
permission. While an eligible Gaia tab can receive updates,
display one notification per new, unmuted opening on that browser across all its tabs. A generic
preview reads “Gaia · Monitoring incident” and “A monitoring source needs review. Open Gaia for details.”
Open the authorized incident on click and recheck access. Keep raw readings, keeper notes and
enclosure names inside Gaia. Recovery, repeated checks and a backlog seen on return stay quiet.
Gaia verifies the signed-in account and the experiment after the permission prompt and again
before saving consent. Background polls a minute apart can deliver. A frozen tab or a gap
longer than 75 seconds starts a new baseline. After browser suspension, the first read started
on return establishes that baseline. A queued display expires after 45 seconds.
Changing consent on this device starts a new baseline from a request made under that grant,
including when another tab changes the preference.

The in-app queue works with permissions denied, tab suspension or all tabs closed. If browser
notifications are blocked, show the permission state and browser-settings guidance. Offer HTTPS
guidance for an insecure LAN address and show the inbox on unsupported devices. Open-tab alerts use
secure-context permission, an isolated notification service worker and Web Locks for cross-tab
delivery, refreshing the account and incident before displaying an alert.

**Closed-tab Web Push (VAPID)** is an optional per-account, per-browser transport available to
signed-in Keepers and Owners when Local Auth and the Monitoring incidents experimental switch are
active (never in Demo Mode or when disabled). Gaia generates and persists an installation-local
P-256 VAPID keypair (`buzz-push-vapid.json`) and bounded per-user push subscriptions
(`buzz-push-subscriptions.json`, capped at 8 browsers per account and 64 per installation) under
private `NOTES_DIR/auth/` storage (mode `0600` files in `0700` dir), excluded from backups and
refused on restore. Subscriptions require strict HTTPS push endpoints (port 443, public DNS host
only, rejecting IP literals, private/loopback/link-local/CGNAT/reserved targets, credentials, and
redirects) and validated P-256 `p256dh`/`auth` keys. Delivery sends strictly **payloadless**
RFC 8030 + RFC 8292 VAPID ES256 tickle pushes (zero enclosure names, raw readings, keeper notes,
incident IDs, or secrets leave Gaia) only on newly eligible, unmuted incident openings, staying
quiet on recoveries, repeated checks, muted conditions, grouped probe incidents, and restart
backlogs. Each eligible opening gets a separate request per subscribed browser, even if several
open in one check. The sender omits the Web Push `Topic` header and the worker omits notification
tags so Gaia does not replace queued or displayed alerts. Delivery stops when Buzz is paused or
disabled. Gaia revokes subscriptions for disabled, deleted, or role-revoked accounts, prunes
expired subscriptions on HTTP `404`/`410`, bounds timeouts and concurrency, and logs only deduplicated
sanitized failure categories without endpoints or keys. HTTPS connections use only the addresses
approved during the initial lookup and retain the original hostname for certificate checks.
Disabling an account revokes its endpoints even while paused. Reactivation requires that cleanup
to succeed. A replacement installation key requires fresh browser opt-in.

For self-hosted installations, set `BUZZ_VAPID_SUBJECT` in the server environment (Compose:
`.env`) to an operator-owned contact such as `mailto:alerts@example.org` or
`https://example.org/contact`. Use a public DNS hostname and at most 256 characters, with no
whitespace or control characters. HTTPS contacts must use port 443 and omit credentials and
fragments. Missing, empty or invalid values silently fall back to
`https://github.com/mv2sa/gaia-terrarium-tracker`. The push service receives this contact in
the signed VAPID token, so do not include secrets.

After a provider returns 404 or 410, the private subscription file retains up to 64 recent
expired endpoint hashes without account IDs, endpoint URLs or encryption keys. This stops a
browser from silently reusing a stale endpoint after cleanup or restart. On explicit opt-in,
Gaia checks browser-retained endpoints against current bindings across the installation,
including shared browsers. If the endpoint is expired or no binding remains, Gaia requests
a fresh subscription once, while the account is still authorized.
The account can remove saved browsers even when this browser cannot register for push.
**Remove all my browsers** asks for confirmation and explains that every linked browser will
need to opt in again. Cancel or Escape sends no removal. Disabling only the current browser
remains a separate control. Incident history and open-tab alerts remain available.
Revoking a subscription cancels pending and in-flight requests for that endpoint; it cannot
recall a push already accepted by a provider. Web Locks serialize local subscription changes
and status checks across supporting tabs. When the signed-in account's endpoint hash
and browser key match and registration predates the opening, the worker owns display even with
a visible tab. Polling still updates
the inbox but does not send a second alert or replay missed pushes if the provider fails. Without
verified ownership, open-tab alerts retain their own consent and eligibility checks. Each tab
shares its outstanding push-status read across polls. Openings in the same poll wait at most
three seconds in total for ownership verification, including lock acquisition. A late status
response can update the controls but cannot replay a claimed alert. The worker
displays only the generic preview. Gaia rechecks live authentication on notification click
before opening the inbox. A click can arrive before or after the tab gains focus. During a
same-account recheck, the inbox stays hidden and open confirmations close. A notification can
wait up to a minute for initial access or a returning account. For open-tab alerts, the permission
prompt can finish on either side of focus. Gaia can repeat a verification read once without
repeating the prompt. An episode link
also requires the account's local notification receipt and a match in the refreshed incidents.
An account switch, denied access or disabled monitoring feature clears the pending request.
Opening the inbox or episode never marks an incident reviewed. Qualify mobile
support separately, including Home Screen requirements on iOS. [Notifications API](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API/Using_the_Notifications_API) ·
[WebKit platform guidance](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)

Opening an alert waits for initial routing to finish, even if the loading screen has timed out.
If startup never completes, the pending click expires after one minute. Incident polling can
then resume without opening that alert. An account check cancels outstanding Web Push requests
immediately while retaining a same-account inbox click. After verification, Gaia can check
the result of an interrupted change without repeating the permission prompt or the change.
While a Settings discard prompt is open, monitoring continues. A newer alert shares that prompt.
Only the latest verified, unexpired request can discard the edits and open the inbox. A new
edit, including adding a schedule row, or a pending settings write cancels that approval. If the
account check temporarily hides an incident, its action regains focus only when it still exists
and the keeper has not moved elsewhere.

Fleet Review can finish marking a different incident reviewed while a notification waits for
verification. Its receipt refreshes the inbox only when access is current. During a check, the
account result decides whether to open the requested inbox or discard the click.

### Browser verification and opt-out

Gaia checks browser ownership separately from the server's decision about subscription changes.
A browser lookup, endpoint digest or lock failure cannot lift a restriction the server just
reported. A verified endpoint and application key can still establish who should display an
alert even when changes are unavailable. Only a registration older than the opening qualifies.

If a server check fails, **Remove all my browsers** requires a verified account observation
from the same session and request lifetime. Without one, wait for a fresh check. Confirmation
starts a new action for the signed-in account. A removal can succeed without a signing key.
Enrollment stays disabled until a usable key is available.

The browser waits up to three seconds each for a queued lock, subscription lookup or endpoint
digest. Late results cannot start a new action. If another tab still holds the lock, a timeout
sends no removal. Wait for that tab to finish and try again. If the browser denies access to
the lock service, Gaia can still revoke verified account records. Before turning off one
browser, Gaia checks that its endpoint still matches the switch the keeper used.

If cleanup in this tab takes longer than ten seconds, Gaia can check the account while keeping
the browser lock. Once the account is verified, **Remove all my browsers** requires a separate
confirmation. Returning to a suspended tab requires a fresh check and a new confirmation.
The lock stays held until local cleanup and any confirmed server removal and readback finish.
If removal succeeds while the switch is still disabled, keyboard focus returns to the Web Push
description in the same section. Finishing cleanup leaves that focus in place.
The switch stays disabled if the browser cannot hash the endpoint or a fresh status reports
that the signing key is missing. Confirmed account-wide removal does not need either capability.

### Ordering subscription changes

Include older tabs in the future save-first upgrade window. Existing subscriptions and
ordinary status reads continue to work. Reload before turning Web Push on or off or choosing
**Remove all my browsers**. A changed binding or an expired request requires a fresh action.
The upgrade does not change the saved subscription format, delivery content or browser limits.

`GET /api/buzz/push` returns the signed-in account's committed bindings and `writeProtocol: 1`.
The current browser uses `X-Gaia-Buzz-Delivery: 1` for display. Older tabs omit this header and
can still verify worker ownership. While a change is outstanding, `writePending: true` means
the result is for delivery only. The current browser also treats an older server's status as
read-only. Neither result confirms a change or authorizes a write.

Status and change responses supply an opaque `X-Gaia-Buzz-Revision` for the verified account
and session. The browser keeps each gesture's original revision, including while permission
or confirmation is pending. A separate confirmation cannot change the enrollment's revision.
If the first read failed without a revision, Gaia waits for a fresh observation before offering
confirmation. A network failure after a verified read can retain that observation for opt-out
within the same account and request lifetime. A pending or read-only response, access denial
or suspension cannot supply an earlier observation. Disabling Monitoring invalidates observations
and tickets. A disabled response supplies no revision, even if saving the monitoring pause
fails and has to retry. Even after re-enabling, the keeper must
see fresh status before confirming a new action. The controls and their revision update together after
the browser check. A newer reply still awaiting local verification cannot authorize an action
on the old display. If cleanup holds the browser lock when a tab resumes, Gaia can refresh the
account alone. Removal still needs a new confirmation. Preparation must present the original revision. A later
conflicting choice invalidates even an earlier request that has not reached preparation yet.
The writer keeps up to 512 observations, each tracking up to 512 changed endpoints. Eviction
requires a fresh observation and action but cannot evict an admitted ticket. Page suspension
retires outstanding browser requests and gestures. On resume, Gaia may check an uncertain
request and refresh status. Starting another change requires a new gesture.

`POST /api/buzz/push/intent` prepares `subscribe`, `unsubscribe` or `subscriptions` for a
verified account and session. A single-browser change includes the SHA-256 `endpointHash` of
the canonical URL. Enrollment also supplies the endpoint, the application `publicKey`, the
browser's subscription keys and the reuse choice to Gaia. Preparation keeps only a digest of
the canonical browser keys and reuse choice. A ticket cannot be used with different keys or
to switch between reuse and a new enrollment. Before superseding another keeper's enrollment,
Gaia checks eligibility, the signing key, the target, expiry and saved capacity. Preparation
excludes bindings due for eligibility pruning without writing the store. The writer checks
again at the change. If reuse is
definitively refused as expired, the one permitted replacement keeps the original gesture's
revision. A later cleanup check cannot carry an earlier opt-in past a newer removal.
A retained hash alone cannot supersede another keeper's enrollment. Single-browser and
account-wide removal fence older enrollments only for the requesting account's current
bindings. After checking that
the action is still authorized, the browser sends the existing change body with
`X-Gaia-Buzz-Ticket` and `?writeProtocol=1`. The previous writer rejects query fields, so a
delayed request cannot change saved bindings after rollback. The current writer verifies the
account, session, operation and target and consumes the ticket synchronously with the change.
Enrollment rechecks the application key. Revocation needs no signing key.

Each account can have one in-memory ticket for 30 seconds. The writer reserves separate
allowances for 64 pending enrollments and 64 pending removals. Both removal scopes share the
second allowance. A new accepted preparation replaces the prior one for that account and
supersedes older enrollments for the same browser. A transfer invalidates pending changes to
that endpoint and account-wide removals for the affected accounts. Other browsers' changes
survive. Provider expiry alone preserves an account-wide removal. If a failed transfer leaves
the previous binding verifiably intact, its keeper's pending removal survives. Uncertain
publication invalidates conflicting changes. Restart, restore, signing key regeneration and
disabling the feature invalidate all pending tickets.

### When a Web Push change loses its reply

If a change was sent and its result is uncertain, the verified tab immediately tries to settle
that exact ticket, then checks the saved subscriptions. This applies to enrollment, turning off
one browser and confirmed removal of all browsers. Gaia never repeats the uncertain change.
Settling stops a delayed request from taking effect. It cannot undo a change already saved or
turn an unprocessed removal into a successful opt-out.

If you switch accounts during enrollment or removal, the tab keeps the warning and ticket for
the original account in memory. The other account sees neither. On verified return,
the tab can check that ticket. Only the original session can retire it. A fresh login may have
to wait for the request to finish or expire. A newer action remains protected. Access denial
stops automatic settlement, including denial during the follow-up read. The next check reads
status without sending the denied ticket. A pending or read-only response blocks both controls
even when the server supplies no list of browsers. Definitive denial by the incident route or
the Monitoring feature check also retires that account's ticket, including a late reply.

**[Owner-approved scope](https://github.com/mv2sa/gaia-terrarium-tracker/pull/111#issuecomment-7965484812):**
Recovery survives suspension and account changes in the same open tab. Reloading or closing
the tab loses its warning and ticket. Reopening Gaia
can require waiting for expiry (up to 30 seconds) and a successful status check. The original
request might still take effect during that interval. Check saved browsers before acting again.

If **On** returns with a removal warning, alerts may still arrive. To stop them, turn off the
verified browser again or confirm **Remove all my browsers**. A warning about one browser
clears when the verified list excludes that endpoint or you successfully enroll it again.
Removing one browser cannot clear an unresolved account-wide warning while any entry remains.
An ordinary delivery-only check cannot clear either warning. A verified list supplies the next
removal revision even if the local browser cannot identify its own subscription.

If Gaia cannot verify a new enrollment, it checks the endpoint and application key before
asking the browser to remove that new subscription. A failed removal gets one immediate
retry under the same lock after another identity check. A reused subscription stays in place.
There is no delayed cleanup or browser-storage marker. Even after successful local cleanup,
a saved entry may remain. If cleanup is uncertain, the warning that alerts may still arrive
takes priority. A later failure on another browser cannot erase the earlier warning.

If local cleanup stalls, a separately confirmed account removal and its status check share
the existing browser lock. Returning to the account can settle that removal without another
browser lookup. A failed server removal does not cancel the local retry. Verified account
removal stops the retry, and a changed endpoint or key always prevents it.

The browser sends `settle` to the intent route and reads status with `X-Gaia-Buzz-Delivery: 0`.
A different pending ticket causes `409 BUZZ_PUSH_PENDING`. A late change after settlement,
replacement or expiry receives `409 BUZZ_PUSH_STALE`. Ordinary polls do not repeat settlement
under the same account decision.

## Qualification and later signals

- Drive opening, updating, grouping and recovery through one deterministic evaluator with an
  injected clock. Exercise duplicate updates, two readers, outages spanning restarts, config
  changes, rejected or old samples, one enclosure and multiple enclosures sharing a hub.
- Prove a complete outage and recovery while the browser is closed survives until review.
  Check concurrent review/mute, rule persistence across restart, explicit unmute, and a new
  outage following recovery. A stale notification candidate must recheck the current mute,
  authenticated workspace and opt-in before display.
- Verify default-off and unverified flags suppress Buzz reads, workers and delivery. Cover
  opt-out, denied/revoked permission, tab or account changes, multiple tabs and no surprise alert
  on re-enable. Exercise native permission and notification click on supported real devices.
- Exercise keyboard navigation, focus return after confirmation, screen-reader announcements,
  320px reflow at 200% text, and visible active/recovered/unknown labels without color.
- Track 3 implemented independent detectors for stalled expected server sensor-history delivery
  and missing expected camera frames with canonical filename/storage timestamp provenance.
  Later climate review can reuse Reports’ sustained excursions, rapid changes and slower drift.
  Calibrate interruptions with field evidence and consider a digest for drift. Comparable light-on
  frames could suggest a lighting check. Provider availability would need evidence from actual
  requested calls. [Reports climate evidence](reports-workspace.md#temperature-and-humidity-drift)
