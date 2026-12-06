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
   - **Matter QR code note:** The QR sticker on a Shelly Plug US Gen4 encodes a Matter onboarding
     payload (`MT:...`) for Matter controllers such as Apple Home or Google Home. It does not carry
     the plug’s LAN IPv4 address or local HTTP RPC password, and Matter does not expose Shelly’s
     on-device schedule engine. Enter the plug’s reserved IPv4 address and local password in Gaia.
   - **Optional server-side host ceiling & upgrade safety:** `SMART_PLUG_SYNC_BENCH_HOSTS` on the
     Gaia server is optional. Leave it unset or empty to allow any Owner-entered private RFC1918
     IPv4 address (note: on a LAN, a mistyped IP only receives an unauthenticated
     `Shelly.GetDeviceInfo` probe unless the host also passes exact Gen4 `S4PL-00116US` identity
     and Digest challenge checks). When set to a comma-separated list of private IPv4 addresses
     (up to 10), Gaia restricts plug connections to those exact hosts; an invalid non-empty value
     fails closed (`available: false`) and allows no device connections. Any pre-existing binding
     created before direct private-LAN admission (or under an allowlist whose env var was later
     cleared) remains inhibited (`Needs attention`, zero device contact) on upgrade: only when its
     persisted journal is `null` can **Stop sync** clear it locally without contacting the plug; if
     any persisted journal exists (even an empty one), physically isolate the test bulb, record
     **Stop sync** first so startup does not resume the prior schedule, and then restore the
     matching `SMART_PLUG_SYNC_BENCH_HOSTS` allowlist on the server to complete verified stop and
     cleanup.
4. Up to 5 uniquely named plugs can be registered (existing duplicate names from prior versions
   display an opaque short registration ID suffix in lists, pickers, and confirmations). Unlinked
   plugs can be removed from **Settings → Setup & Hardware → Smart Plug Sync** after confirmation,
   deleting their stored local address and password from Gaia without changing settings on the plug.
   A plug with an active, pending, needs-attention, or stop-pending link cannot be removed until
   sync is stopped and verified. Deterministic registration refusals (unreachable IP, local
   authentication disabled, unsupported model or malformed auth challenge, rejected password,
   server host ceiling, duplicate name/IP/device, or 5-plug limit) report sanitized guidance
   without locking the form, while always clearing the password field at submit; uncertain or
   timed-out requests require refreshing status first.
5. In **Environmental Setup → Fans & Ventilation → Fan Schedule**, save a daily fan timing with
   distinct start and end times. If no plug is registered yet, the card links directly to
   **Setup & Hardware** while preserving unsaved-settings prompts. Enable **Smart Plug Sync** for
   that saved timing, choose the named plug, and confirm the isolated bulb. This pilot allows
   multiple registrations but one active link. Timeline/chart-only timings and timings whose clock
   transitions cannot be represented safely are not eligible. Gaia screens endpoints against the
   current and following civil years; this is not proof of device firmware behavior or future
   timezone rules. The switch is binary, not a measure of fan speed.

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
