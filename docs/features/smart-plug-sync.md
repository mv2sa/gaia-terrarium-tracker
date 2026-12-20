# Smart Plug Sync — isolated bulb pilot

This experimental Babylon slice mirrors saved daily enclosure equipment schedules onto dedicated
test lights. It does not observe, command, or verify enclosure equipment. Connected lamps must not
provide light, heat, humidity, ventilation, or other life support to an enclosure. See the
[Babylon tracker](../projects/project-babylon.md).

## Set up the experiment

1. Prepare a dedicated **Shelly Plug US Gen4** (`S4PL-00116US`; black EAN `3800238072100`), with
   only a suitable indoor test lamp. Inspect the label and regional listing. Do not use a pump,
   heat source, fan or controller for this pilot. Keep existing enclosure equipment and dedicated
   controllers independent.
2. In an authorized lab only, provision the plug on an isolated LAN with local device authentication,
   a reserved IPv4 address, matching Gaia timezone, and a valid time source available without WAN.
   Verify power restoration is configured **off**, with no auto-on/off timers or external automations.
   Follow the manufacturer's safety guide. Do not set up in a wet location, modify mains wiring,
   daisy-chain distribution, or expose the device's HTTP interface to the internet.
3. As an authenticated Owner (with Local Auth enabled and outside Demo Mode), open
   **Settings → Setup & Hardware → Experimental features** and show **Smart Plug Sync**. In the
   **Smart Plug Sync** card, give the plug a name and register it directly using its private IPv4
   address (`10.x`, `172.16–31.x`, or `192.168.x`) and local device password. Use one Gaia
   controller instance, enforce isolation at the network boundary, and use HTTPS or localhost when
   entering the plug credential in Gaia. No remote discovery or hosting service is needed.
   - **Device check before credentials:** Gaia first checks unauthenticated `Shelly.GetDeviceInfo`
     to verify exact model `S4PL-00116US`, Gen4, persistent device identity, and enabled local
     authentication (`auth_en: true`) before sending any password bytes. Registration never writes
     plug settings or switches the outlet.
   - **Optional server-side host ceiling & upgrade safety:** `SMART_PLUG_SYNC_BENCH_HOSTS` on the
     Gaia server is optional. Leave it unset or empty to allow any Owner-entered private RFC1918
     IPv4 address (note: on a LAN, a mistyped IP only receives an unauthenticated
     `Shelly.GetDeviceInfo` probe unless the host also passes exact Gen4 `S4PL-00116US` identity
     and Digest challenge checks). When set to a comma-separated list of private IPv4 addresses
      (up to 20), Gaia restricts plug connections to those exact hosts; an invalid non-empty value
     fails closed (`available: false`) and allows no device connections. Any pre-existing binding
     created before direct private-LAN admission (or under an allowlist whose env var was later
     cleared) remains inhibited (`Needs attention`, zero device contact) on upgrade: only when its
     persisted journal is `null` can **Stop sync** clear it locally without contacting the plug; if
     any persisted journal exists (even an empty one), physically isolate the test bulb, record
     **Stop sync** first so startup does not resume the prior schedule, and then restore the
     matching `SMART_PLUG_SYNC_BENCH_HOSTS` allowlist on the server to complete verified stop and
      cleanup. Any legacy `v1` single-row fan binding likewise stays inhibited
     (`Needs attention` / `legacy-binding`) without expanding to other ventilation rows until
     **Stop sync** completes verified disarm.
4. Up to 20 uniquely named plugs can be registered (existing duplicate names from prior versions
   display an opaque short registration ID suffix in lists, pickers, and confirmations). Unlinked
   plugs can be removed from **Settings → Setup & Hardware → Smart Plug Sync** after confirmation,
   deleting their stored local address and password from Gaia without changing settings on the plug.
   A plug with an active, pending, needs-attention, or stop-pending link cannot be removed until
   sync is stopped and verified. Deterministic registration refusals (unreachable IP, local
   authentication disabled, unsupported model or malformed auth challenge, rejected password,
    server host ceiling, duplicate name/IP/device, or 20-plug limit) report sanitized guidance
   without locking the form, while always clearing the password field at submit; uncertain or
   timed-out requests require refreshing status first.
5. In **Environmental Setup**, each of the five equipment schedule subsections provides one single
   **Smart Plug Sync** toggle: **Main Lights**, **UVB Lights**, **Fogger**, **Rain / Mister**, and
   **Ventilation**. Save 1 to 10 non-overlapping daily `HH:MM` cycles with distinct start and end
   times (and no touching boundary minutes) in the target table. If no plug is registered yet—or
   every registered plug is already linked elsewhere—the panel links directly to **Setup &
   Hardware** while preserving unsaved-settings prompts. Choose an available named plug, turn on
   **Smart Plug Sync**, and confirm the isolated test bulb. Multiple targets and enclosures may be
   linked concurrently using distinct registered plugs (1 plug per target, 1 target per plug).
   Duration-only rows, overlapping or back-to-back boundary cycles, tables exceeding 10 cycles
   (Shelly's 20-job hardware limit), zero-intensity lighting/fan rows, and timings whose clock
   transitions cannot be represented safely are not eligible. Gaia screens endpoints against the
   current and following civil years; this is not proof of device firmware behavior or future
   timezone rules. Every switch is binary ON/OFF (no dimming or fan-speed control), and minute-level
   `HH:MM` daily schedules do not provide seconds-level misting pulses or humidity-threshold gating.

The link confirmation shows every saved daily cycle and the timezone it applies to. If the target
schedule changes before Gaia records the link, reload to review the saved schedule and confirm
again. If the schedule is no longer eligible, adjust and save it before trying again. Neither
refusal enables a schedule or retries the link. A registration or new link is recorded only while
the initiating Owner session is still active and outside Demo Mode.

## What sync proves

- The saved schedule table for each linked target is the desired schedule; unsaved drafts (adding,
  editing, or deleting rows) and toggling the experimental visibility setting do not switch a plug.
  Editing a linked target's schedule requires Owner authority; unlinked schedules, environment
  monitoring, and unrelated enclosure settings remain unaffected.
- A changed schedule shows **Pending** while Gaia checks the saved hours. A failed check leaves
  status unverified. Card names come from the saved enclosure and card together. A matching card
  ID in another enclosure cannot supply a local name or enable a local action. During a baseline
  switch, schedule controls wait for the matching enclosure. Confirmations expire if their card
  or schedule rows are replaced. An unchanged binding can survive a status refresh during an
  override confirmation. The plug, binding, saved intent and eligibility must still agree.
  Setup retains its separately scoped Stop action.
- When a schedule save has no trustworthy receipt, the affected hours and countdown lose their
  verification immediately. The editor retains the draft. A reported On or Off override may still
  be in effect. Environmental Setup and the assignment list show it as unverified. No countdown or
  new override is available until the baseline is reconciled. A status read cannot confirm the save.
- **Last known setting** shows the last reported permanent setting. A pending change or failed readback
  shows the last verified state separately when available. Treat the current relay state as unknown
  until a fresh check confirms it. A second failure on another plug leaves the first failure
  visible. A failed status read affects all plugs. A cached response or a successful change to
  another plug cannot resolve an uncertain relay change. Recovery requires a newer healthy sample
  for that binding and plug, with matching output. The test-bulb restriction still applies.
- **Synced** means Gaia last read back all expected ON/OFF plug jobs (two per daily cycle, up to 20
  per plug) and the relay state. It is not a measurement of actual equipment or proof that the bulb
  is working. Overnight cycles span midnight. After a successful save, Gaia updates the jobs and
  brings the relay into the currently applicable state, deferring across any nearby schedule edge if
  the state cannot be proved.
- A verified schedule set can continue on the plug with Gaia offline if the plug has valid time. If
  Gaia saves an edit while the plug is unreachable, **Pending** means the plug may still run its
  prior schedule. If cutover was interrupted, there is no guarantee the old complete schedule
  remains: Gaia disables old ON jobs first, sets the relay OFF, and verifies all new OFF jobs before
  enabling any ON job.
- **Needs attention** means Gaia cannot verify identity, ownership, time/configuration, upgrade
  policy, or the outcome of a device write. It never blindly retries an uncertain write. Do not
  infer the lamp is off or the plug is safe to reuse. Incompatible, conflicting, or user-owned jobs
  are not overwritten.

## Live power telemetry, manual override, and operational audit log

- **Read-only live electrical telemetry and plug health:** Every `connect()` and 5-second worker
  reconciliation readback parses Shelly `Switch.GetStatus` metering (`apower` Watts, `aenergy.total`
  Watt-hours, `voltage`, `current`, `pf`, `freq`, plug internal `temperature.tC` converted to the
  keeper's display unit, and Shelly `errors[]` flags `overtemp`, `overpower`, `overvoltage`,
  `undervoltage`, `overcurrent`). Live telemetry is retained strictly in memory so 5-second metering
  jitter never fsync-thrashes SD/SSD storage; only health/fault transitions write to the audit log.
  Owners can also trigger a read-only on-demand health check (`POST /api/smart-plug-sync/plugs/probe`)
  for registered plugs under the current host policy. A binding blocked by a host-policy change
  also blocks manual probes. An offline plug's last-seen time comes from its last successful read;
  failed probes never make an old sample look new. Refreshes update the readings while preserving
  focus on the plug's controls. Plug temperature uses the saved Settings unit. UI copy frames
  metrics as **plug electrical readback only**:
  `0.0 W` while ON may reflect an open downstream thermostat or inline switch, and nonzero watts
  never prove enclosure equipment health or habitat conditions. Power draw above `2.0 W` while the
  relay reports OFF logs a `relay_anomaly_detected` (`power-while-off`) caution. This anomaly
  and active or malformed fault flags inhibit energization and enabling new automatic ON jobs.
- **Bounded auto-expiring manual override (Owner-only):** Authenticated Owners can issue temporary
  ON/OFF overrides (`POST /api/smart-plug-sync/override?terrarium=<id>`) with mandatory finite
  expiration (`10s` to `300s` for mister/fogger ON, `10s` to `600s` for pump ON, `10s` to `3600s`
  for non-water loads and timed OFF pauses) and explicit cancel/resume
  (`DELETE /api/smart-plug-sync/override?terrarium=<id>`). On-device Shelly schedules are never
  mutated; overrides near or crossing a schedule edge (95-second guard) are refused with
  `SMART_PLUG_SYNC_NEAR_EDGE` and `maxAllowedSec`. Override ON always arms Shelly hardware
  `Switch.Set({ on: true, toggle_after })`; Gaia requires matching timer readback before showing it
  as active. The timer can end a few seconds before the displayed deadline to allow for device
  communication. If Gaia is offline when an ON override ends, the plug's timer returns it to OFF.
  Override OFF arms hardware `Switch.Set({ on: false, toggle_after })` strictly when the
  post-expiry state is provably ON (`steady` ON or inside an active schedule ON window before the
  next edge), and sends plain `on: false` (software-only expiry, zero auto-turn-ON timer) for
  triggers, `window_gated`, `steady` OFF, or OFF windows. Priority hierarchy: safety/quarantine
  fences (`Needs attention`, `unknown-mutation`, active Shelly electrical faults for Override ON) >
  **Stop sync** > Owner baseline edit to the linked target > active manual override (pausing Phase 2
  triggers with `inhibitedReason: "manual-override"`) > Phase 2 triggers > saved schedule/steady state.
  An override that interrupts a running trigger records when its verified readback ended the run.
  An applied ON override also observes the configured cooldown for mister, fogger, and pump cards.
  A new water ON request waits for the longest configured cooldown and cannot extend a running
  trigger. A cooldown refusal leaves the current status visible. The worker rechecks the load
  and cooldown before dispatch. Both sides of a schedule edge are guarded at admission. During resume, Gaia clears
  a verified automatic ON timer before waiting for a safe schedule edit window.
  Cancel and edits to saved settings keep a potentially applied override in a cancelling state
  until the worker checks the relay and timer. The original deadline bounds the cooldown because an
  unreachable plug may finish its timer. A never-dispatched override can be removed immediately.
  Once resume begins, its record remains visible and interruption checks continue until Gaia verifies
  the saved state. A failed resume never discards the record or its timer ownership.
  Expired-before-apply overrides are never replayed. A relay change during an override can leave the
  link in **Needs attention**. A physical shutoff observed during readback takes precedence over a
  concurrent settings save or cancel request. Gaia pauses its relay writes until verified disarm.
  Any saved on-device schedule can still run. Stop sync and verify disarm before changing the linked
  card's load type, even if its timing and rules are unchanged. Stale or unverified status takes
  precedence over countdown confirmation, including a pending binding after a failed monitoring
  request. After the deadline, an unsettled override stays visible
  until the worker verifies the next state. Keyboard focus moves between Start and Cancel as the
  override controls change, returning to the disclosure summary when the override ends.
- **Durable operational audit and fault log (Owner-only, backup-excluded):** Installation-local
  append-only NDJSON stored at `NOTES_DIR/auth/smart-plug-sync-audit.jsonl` (`0600`) with single-file
  size rotation to `.1` (hard `4 MiB` total ceiling across `2 MiB` x 2 segments), dedicated
  non-blocking lock, fail-safe `ENOSPC` handling (never blocking **Stop sync** or **Cancel
  override**), and 15-minute coalescing (`repeatCount`) for repeated plug faults. Registration,
  manual probes, and worker readbacks share fault and recovery tracking, including device RPC
  failures and deferred stops. A successful meter sample does not clear a reconciliation fault;
  a successful reconciliation does. A failed append can be retried on the next event. **Load older
  events** keeps focus during loading and returns focus to Refresh when paging ends. An electrical
  fault transition that cannot be written is kept in a bounded in-memory queue for retry on the next
  readback, in order before its clearance. Local-only releases never claim a verified relay state.
  Before recording any event, the audit log redacts known credentials from user-supplied labels
  and details. Reads also redact currently known credentials from older records. Allowlisted
  serialization excludes device IDs and Digest internals and redacts private network addresses.
  Owners inspect filtered history via `GET /api/smart-plug-sync/audit` (inside **Settings → Setup &
  Hardware → Smart Plug Sync**) and export via `GET /api/smart-plug-sync/audit/download`
  (`mode=sanitized` by default, anonymizing plug names, enclosure IDs, actor IDs, and sensor labels
  for safe diagnostic/qualification sharing, or `mode=local`).

## Stop and rollback

Stop work has priority and can run independently of a slow plug. An **unknown mutation** means
the device might still execute a command. Unplug the test bulb and inspect the relay, timers and
schedules locally. Automated writes stay paused even after requesting Stop.

If an acknowledged ON reports an electrical fault or loses its required countdown, Gaia attempts
an immediate OFF and checks relay, timer and power. It does not cancel an unrelated timer.
Protective shutdown does not clear uncertainty about the original ON command.

Turn off sync for every linked schedule before emptying a linked table, removing an enclosure, or
hiding the experiment. Gaia first records the stop, cancelling any active manual override. For a
link with a device journal, Gaia removes owned ON jobs first. Before retiring OFF protection and
releasing the assignment, it checks the relay is OFF, power is within tolerance, no countdown or
electrical fault is present, and power restoration is OFF with auto-on and auto-off disabled.
A link without a journal is released locally and its relay is not checked.
**Stop pending** means the plug may still switch according to its prior schedule or an armed
countdown; the assignment stays reserved. Disconnect the test lamp if you need it to stop
immediately. Do not power an enclosure device through this plug.

If Gaia reports an uncertain mutation or changed device identity, physically isolate the load and
inspect the exact plug in its local interface before taking further action. Do not clear the journal,
reassign the plug, or bulk-delete unknown jobs as a shortcut. Keep uncertainty visible until exact
device-side evidence and an explicit recovery decision exist. Before rolling Gaia back to a prior
release (3.23.0 only reads up to `v3` protected state and fails closed on `v4`) or removing network
access, cancel overrides and stop/verify disarm on **every** linked plug so its Shelly jobs are
gone and each relay is confirmed OFF. Rolling back Gaia alone cannot remove a schedule already
installed on a plug.

The controller does not reclaim an orphaned writer lock automatically. If a process stops midway
through a device operation, keep the bulb isolated, keep the protected journal intact, and establish
that the original writer and any device work are settled before authorizing recovery.

Activation, active overrides, operational audit logs, and credentials live in installation-local
protected storage (`NOTES_DIR/auth/smart-plug-sync.json` `v4` format and
`NOTES_DIR/auth/smart-plug-sync-audit.jsonl*`), not enclosure baselines, the browser, Demo Mode,
exports, diagnostics bundles, or restores. An affected same-install restore requires verified
disarm of every binding on that enclosure before mutating it. A restored schedule is data, never a
plug grant.

## Qualification before any live use

With physically isolated test bulbs and WAN traffic blocked, record only the model and firmware,
regional listing, expected and observed switching times, and sanitized outcome. Verify exact timed
ON/OFF across single and multi-cycle schedules, retained execution with Gaia stopped, cold boot
without synchronized local time, representable overnight and daylight-saving transitions, and stop
requested while a plug is offline followed by removal and OFF readback after reconnection. Repeat
absence of actuation for the wrong device. Use the operator-assisted
[BA-02 Bench Qualification Harness](babylon-ba02-bench-harness.md)
(`tools/babylon/ba02-bench-harness/cli.js`, dry-run by default) to execute these checks and
generate redacted JSON and Markdown lab reports. Seconds-level misting pulse safety, firmware
auto-off bounds, and humidity/thermal threshold rules remain required before any live enclosure
equipment use. The native API and simulated test harness are not physical qualification.
