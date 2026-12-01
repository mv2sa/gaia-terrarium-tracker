# Smart Plug Sync — isolated bulb pilot

This experimental Babylon slice mirrors one saved enclosure fan timing onto a test light. It does
not observe, command, or verify a fan. The lamp must not provide light, heat, humidity, ventilation,
or other life support to an enclosure. See the [Babylon tracker](../projects/project-babylon.md).

## Set up the experiment

1. Prepare a dedicated **Shelly Plug US Gen4** (`S4PL-00116US`; black EAN `3800238072100`), with
   only a suitable indoor test lamp. Inspect the label and regional listing. Do not use a pump,
   heat source, fan or controller for this pilot. Keep the existing fan/controller independent.
2. In an authorized lab only, provision the plug on an isolated LAN with local device authentication,
   a reserved IPv4 address, matching Gaia timezone, and a valid time source available without WAN.
   Verify power restoration is configured **off**, with no auto-on/off timers or external automations.
   Follow the manufacturer's safety guide. Do not set up in a wet location, modify mains wiring,
   daisy-chain distribution, or expose the device's HTTP interface to the internet.
3. Configure `SMART_PLUG_SYNC_BENCH_HOSTS` on the **Gaia server** with the exact reserved private IPv4
   address (comma-separated for multiple lab candidates). An empty or invalid list allows no device
   connections. Use one Gaia controller instance, enforce the isolation at the network boundary,
   and use HTTPS or localhost when entering the plug credential in Gaia. No remote discovery or
   hosting service is needed. Leave live installations unconfigured unless separately authorized.
4. As an authenticated Owner, open **Settings → Setup & Hardware → Experimental features** and show
   **Smart Plug Sync**. In the **Smart Plug Sync** card, give the plug a name and register it using its
   local address and device password. Gaia checks its reported model and persistent device identity;
   registration does not write settings or switch the outlet.
5. In **Environmental Setup → Fans & Ventilation → Fan Schedule**, save a daily fan timing with
   distinct start and end times. Enable **Smart Plug Sync** for that saved timing, choose the named
   plug, and confirm the isolated bulb. This pilot allows multiple registrations but one active
   link. Timeline/chart-only timings and timings whose clock transitions cannot be represented
   safely are not eligible. Gaia screens endpoints against the current and following civil years;
   this is not proof of device firmware behavior or future timezone rules. The switch is binary,
   not a measure of fan speed.

The link confirmation shows the saved start, end, and timezone it applies to. If an eligible
timing changes before Gaia records the link, reload to review the saved timing and confirm again.
If the timing is no longer eligible, you can choose and confirm a different timing without
reloading. Neither refusal enables a schedule or retries the link. A registration or new link
is recorded only while the initiating Owner session is still active and outside Demo Mode.

## What sync proves

- The saved timing is the desired schedule; drafts and toggling the experimental visibility
  setting do not switch a plug. A linked timing's control fields require Owner authority.
  Ordinary unlinked timings, environment monitoring, and fan hardware are unaffected.
- **Synced** means Gaia last read back the two expected plug jobs and the relay state. It is not a
  measurement of the actual fan or proof that the bulb is working. An overnight timing spans
  midnight. After a successful save, Gaia updates the jobs and brings the relay into the currently
  applicable state, deferring across a nearby schedule edge if the state cannot be proved.
- A verified pair can continue on the plug with Gaia offline if the plug has valid time. If Gaia
  saves an edit while the plug is unreachable, **Pending** means the plug may still run its prior
  schedule. If cutover was interrupted, there is no guarantee the old complete pair remains:
  Gaia removes the old ON permission first and verifies the new OFF job before enabling ON.
- **Needs attention** means Gaia cannot verify identity, ownership, time/configuration, or the
  outcome of a device write. It never blindly retries an uncertain write. Do not infer the lamp is
  off or the plug is safe to reuse. Incompatible, conflicting, or user-owned jobs are not overwritten.

## Stop and rollback

Turn off sync for the linked timing before deleting it, removing the enclosure, or hiding the experiment. Gaia first records
the stop and then verifies removal of the jobs it owns and an OFF relay. **Stop pending** means the
plug may still switch according to its prior schedule; the assignment stays reserved. Disconnect the
test lamp if you need it to stop immediately. Do not power an enclosure device through this plug.

If Gaia reports an uncertain mutation or changed device identity, physically isolate the load and
inspect the exact plug in its local interface before taking further action. Do not clear the journal,
reassign the plug, or bulk-delete unknown jobs as a shortcut. Keep uncertainty visible until exact
device-side evidence and an explicit recovery decision exist. Before rolling Gaia back or removing
its network access, verify that its jobs are gone on the Shelly and the relay is OFF. Rolling back
Gaia alone cannot remove a schedule already installed on the plug.

The controller does not reclaim an orphaned writer lock automatically. If a process stops midway
through a device operation, keep the bulb isolated, keep the protected journal intact, and establish
that the original writer and any device work are settled before authorizing recovery.

Activation and credentials live in installation-local protected storage, not enclosure baselines,
the browser, Demo Mode, exports, diagnostics or restores. An affected same-install restore requires
verified disarm before mutating that enclosure. A restored timing is data, never a plug grant.

## Qualification before any live use

With one physically isolated bulb and WAN traffic blocked, record only the model and firmware,
regional listing, expected and observed switching time, and sanitized outcome. Verify exact timed
ON/OFF and edits, retained execution with Gaia stopped, cold boot without synchronized local time,
representable overnight and daylight-saving transitions, and stop requested while the plug is
offline followed by removal and OFF readback after reconnection. Repeat absence of actuation for
the wrong device. The native API and simulated test harness are not physical qualification.
