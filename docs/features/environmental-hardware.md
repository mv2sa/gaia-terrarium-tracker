# Environmental Hardware Cards (Project Switchboard)

This feature contract defines **Dynamic Environmental Hardware Cards**, gated behind the installation-wide experimental switch `hardware_cards` (`NOTES_DIR/auth/experimental-hardware-cards.json`, default-off, Owner-only). See [Project Switchboard](../projects/project-switchboard.md) and [Smart Plug Sync](smart-plug-sync.md).

## Product invariants

1. **Never configure what Gaia cannot control:**
   - Hardware cards contain no `Max %` dimmer, fan speed %, dimming ramp, spectrum selector, or software temperature setpoint for heaters.
   - Non-controllable details (brand/model, wattage, external dimmer or speed-dial setting, nozzle specs, mounting location, purpose) belong in the card's multi-line **Hardware details & notes** field (`description`).
   - **Always On** cards expose no power toggle unless **Smart Plug Sync** is enabled and a registered plug is linked to that card.
   - **Trigger** and **Timer + Trigger** modes and controls are absent when **Smart Plug Sync** is OFF and are never offered for `light`, `uvb`, or `heat`.
2. **Binary relay truth and animal welfare:**
   - Smart Plug Sync switches binary ON/OFF relays only and retains the `bulbOnly: true` bench-pilot acknowledgment and Local Auth Owner-only gate.
   - **Always On + Smart Plug Sync** lets an authenticated Owner switch a linked plug permanently **On** or **Off** (0 on-device schedule jobs, readback-verified state, fail-closed `initial_state: "off"`). **Stop sync** verifies relay OFF before releasing the plug.
   - **Heat / Basking** is Timer-only with a persistent external-thermostat safety notice; Gaia never replaces external thermal regulation or software-triggers heat.
   - **Mister / Rain** and **Fogger / Humidifier** disallow `always_on` to prevent flooding, hypothermia, and stagnant mold/respiratory hazards.
   - **Light** and **UVB** disallow `always_on` to preserve biological photoperiod; **UVB** tracks optional **Last bulb changed** (`uvb_last_changed_date`, `YYYY-MM-DD`).
   - Dedicated external controllers (for example LumenIZE, MistKing timer controllers, external thermostats) stay unmanaged by default and may be documented as unlinked cards.
3. **Experimental, lossless, rollback-safe:**
   - While `hardware_cards` is ON, **Settings → Environmental Setup** hides the three legacy schedule sections (`#settings-lighting-section`, `#settings-water-cycles-section`, `#settings-fans-section`) and displays `#settings-environmental-hardware-section` with an accessible **Experimental** badge.
   - When `baseline.hardware` is absent, the editor previews only schedules it can represent in full. Saving imported cards requires explicit review. Editing a preview clears the confirmation. An unrelated Settings save leaves the preview uncommitted and the original `baseline.schedules` intact.
   - Elapsed durations, partial or zero intensity, excess cycles, missing timers and truncated details block the entire import. The editor identifies the affected group and directs the keeper to the original tables. Equipment notes alone never imply continuous power. Legacy timers preserve short pulses, midnight crossings and chart visibility.
   - When import is blocked, **Start with empty cards** asks the keeper to confirm a separate setup for the named enclosure. Cancel leaves the import blocked. Confirmation starts an empty draft. The keeper must review and save the new cards before card mode uses them. Editing a card clears that review. No original schedules are copied or overwritten, and no plug is linked automatically.
   - Flat baseline reads and save confirmations include `X-Baseline-Hardware-Import: lighting-transitions` when the display combines or omits original lighting rows. The editor withholds import even if the single displayed interval looks complete. This response header stays outside the saved baseline and its revision.
   - Moving the start of an elapsed cycle updates the displayed end. The flat reader keeps exact elapsed minutes, including durations originally recorded in seconds. A stored numeric duration takes priority over the text. Editing End selects a wall-clock interval. Returning End to the original time with Start unchanged still counts as an edit, including when a feature switch hides the table. Either endpoint changing to equal the other requires correction.
   - Switching modes retains edited and newly added timers, triggers and precedence as inactive settings. Incomplete rows require correction or removal before saving. An untouched starter row that was added automatically for another mode is omitted. Turning off a feature cannot silently submit edits hidden by that change.
   - A feature refresh keeps unsaved values in the same enclosure and identity, including partially typed timer rows. Resolve hidden schedule or card edits before saving. An empty trigger threshold needs input; a genuine zero remains a separate value.
   - Turning `hardware_cards` OFF restores the legacy schedule sections with zero data loss and preserves `baseline.hardware` verbatim on disk during unrelated legacy saves.
   - Turning `hardware_cards` OFF is rejected (`409 SMART_PLUG_SYNC_ACTIVE`) while any `hardware:<cardId>` Smart Plug Sync binding exists (active, pending, attention, or stop-pending).

## Hardware types and operating modes

| Type | Label | Default icon | Base modes | Trigger-capable (Smart Plug Sync ON) | Special fields and rules |
| --- | --- | --- | --- | --- | --- |
| `light` | Light | `lightbulb` | `timer` | No | Optional `photoperiod_primary` switch (drives Day/Night split in Trends and Reports). No dimmer %. |
| `uvb` | UVB light | `sun` | `timer` | No | Optional `uvb_last_changed_date` (`YYYY-MM-DD`). No dimmer %. |
| `fan` | Ventilation / Fan | `fan` | `always_on`, `timer` | `trigger`, `timer_and_trigger` | No fan speed %. Always On + plug = permanent On/Off. |
| `mister` | Mister / Rain | `misting` | `timer` | `trigger`, `timer_and_trigger` | Disallows `always_on`. Triggers require max duration, cooldown, and daily cap. |
| `fogger` | Fogger / Humidifier | `cloud-fog` | `timer` | `trigger`, `timer_and_trigger` | Disallows `always_on`. Triggers require max duration, cooldown, and daily cap. |
| `pump` | Pump / Filter | `water-pump` | `always_on`, `timer` | `trigger`, `timer_and_trigger` | Always On + plug = permanent On/Off (waterfall, filter, drainage). |
| `heat` | Heat / Basking | `heat-lamp` | `timer` | No | Persistent external-thermostat safety callout. Never dimmed or software-triggered. |
| `custom` | Custom | `gear-six` | `always_on`, `timer` | `trigger`, `timer_and_trigger` | User chooses mode, curated icon, and description. |

## Curated icon catalog (41 icons, 6 categories)

Closed allowlist validated on both client and server (`renderIcon()` in `public/components.js`):

- **Lighting & UV (9):** `lightbulb`, `lightbulb-filament`, `sun`, `sun-horizon`, `sun-dim`, `moon`, `lamp`, `sparkle`, `uv-rays` *(custom SVG)*
- **Heat & Cooling (6):** `heat-lamp` *(custom SVG)*, `flame`, `fire`, `thermometer`, `thermometer-hot`, `snowflake`
- **Water, Mist, Fog & Pumps (9):** `misting` *(custom SVG)*, `cloud-rain`, `cloud-fog`, `drop`, `drops`, `water-pump` *(custom SVG)*, `waves`, `shower`, `funnel`
- **Airflow & Ventilation (5):** `fan`, `wind`, `arrows-clockwise`, `spiral`, `gauge`
- **Power, Controllers & Timers (6):** `plug`, `power`, `lightning`, `circuitry`, `timer`, `gear-six`
- **Habitat & Misc Custom (6):** `plant`, `potted-plant`, `leaf`, `speaker-high`, `camera`, `wrench`

## Data schema (`enclosure_baseline.json`)

Optional top-level array `hardware[]` (max 20 cards per enclosure; max 10 daily timer cycles per Timer/Timer+Trigger card; max 4 trigger rules per trigger-enabled card):

```json
{
  "id": "hw_550e8400-e29b-41d4-a716-446655440000",
  "type": "light",
  "name": "Left Canopy LED",
  "icon": "lightbulb",
  "description": "Arcadia Jungle Dawn 22W LED bar, full output, front-left canopy.",
  "mode": "timer",
  "photoperiod_primary": true,
  "uvb_last_changed_date": "",
  "timers": [
    {
      "id": "t_11111111-1111-4111-8111-111111111111",
      "label": "Daylight",
      "start_time": "08:00",
      "end_time": "20:00",
      "chart_visible": true
    }
  ],
  "triggers": []
}
```

- `id` matches `/^hw_[a-f0-9-]{8,64}$/` and is unique within an enclosure.
- Timer `id` matches `/^t_[a-f0-9-]{8,64}$/` (or is generated server-side if omitted on creation) and carries only `label`, `start_time`, `end_time`, and `chart_visible`.
- Live relay On/Off state is never stored in `enclosure_baseline.json`; backups and restores transfer configuration only and never energize a plug.

## Smart Plug Sync `v4` and active-link fences

- Protected store `NOTES_DIR/auth/smart-plug-sync.json` upgrades cleanly from `v1`/`v2`/`v3` to `v4` on read while preserving all legacy targets (`main_lights`, `uvb_lights`, `fogger`, `mist_king`, `ventilation`) and adding optional `binding.override` and `binding.journal.activeOverride` (failing closed on downgrade to 3.23.0).
- Card targets use `hardware:<cardId>`.
- Registered plug cap is `20` (and optional `SMART_PLUG_SYNC_BENCH_HOSTS` allowlist cap is `20`).
- Binding `desired` uses a tagged union:
  - `{ kind: "schedule", intervals, timezone, generation }` (default when `kind` is omitted on `v2` records)
  - `{ kind: "steady", output: true | false, generation }` (`always_on` cards; 0 Shelly schedule jobs; verified relay state via `PATCH /api/smart-plug-sync/binding`)
  - `{ kind: "trigger", triggers, timezone, generation }` (`trigger` cards; 0 Shelly schedule jobs; bounded software + Shelly hardware `toggle_after` actuation)
  - `{ kind: "timer_and_trigger", intervals, triggers, precedence, timezone, generation }` (`timer_and_trigger` cards)
- `PATCH /api/smart-plug-sync/binding`, `POST`/`DELETE /api/smart-plug-sync/override`, `POST /api/smart-plug-sync/plugs/probe`, and `GET /api/smart-plug-sync/audit` (`/download`) are Owner-only and classified in `lib/application-authorization.js` (leaving frozen `lib/authorization.js` untouched).
- Linked hardware cards surface read-only Shelly electrical/health telemetry (Watts, Wh, Volts, internal plug temperature, and protection fault chips) plus bounded auto-expiring manual override (`300s` max ON for `mister`/`fogger`, `600s` max ON for `pump`, `3600s` max for other loads and `steady` ON pauses; see [Smart Plug Sync](smart-plug-sync.md)).
- Active-link fences block (`409 SMART_PLUG_SYNC_ACTIVE`):
  - Deleting a hardware card or changing its `mode` while a `hardware:<cardId>` binding exists.
  - Turning OFF `hardware_cards` while any `hardware:<cardId>` binding exists.
  - Turning OFF `smart_plug_sync`, deleting an enclosure, or restoring an affected enclosure while any binding exists.

## Phase 2 safe sensor-trigger engine

- **Sensor binding:** every trigger rule references a logical `(terrarium, label)` probe (never multiplexer channel) and metric (`temperature_c` or `humidity_pct`) with direction (`above` or `below`), `threshold`, and `release_deadband` (hysteresis). Match the recorded label including case. Duplicate labels inhibit that rule. Display names are not aliases.
- **Bounded actuation:** `max_duration_sec` (1–1800s; capped tightly for `mister`/`fogger` at 300s) bounds the software deadline and on-device `toggle_after`. Subtract dispatch time and the five-second write allowance. If no whole second remains, skip activation. Require matching start and duration on readback and monitoring. Hybrid activations respect a 95-second margin on both sides of schedule edges, including device time for autonomous schedules.
- **Rate protection:** every trigger rule requires `cooldown_sec` (minimum 60s) and `max_runs_per_24h` (1–48).
- **Fail-closed telemetry:** missing, faulted, out-of-range, or stale readings (older than `max_stale_sec`, default 600s) strictly inhibit triggers and never replay missed triggers on reconnect.
- **Timer + Trigger precedence:**
  - `window_gated`: trigger may activate only while inside a saved daily timer window (0 Shelly schedule jobs; software enforces both window and sensor condition with `toggle_after`).
  - `timer_plus_override`: saved daily timers remain active and bounded sensor-triggered activations (`toggle_after`) may occur outside scheduled windows when sensor thresholds trip.

## Downstream projections

- **Trends 24h Event Timeline:** when `hardware_cards` is active and `baseline.hardware` is present, each `timer` or `timer_and_trigger` hardware card emits occurrences on its own labeled lane using card Name and type color role.
- **Day/Night Photoperiod:** unions intervals across `light` cards marked `photoperiod_primary: true`, falling back to the first `light` card, then legacy `main_lights`, then 07:00–19:00.
- **Reports, Change Log, and Keeper AI:** Baseline Markdown and Data Reports render configured hardware cards with `<untrusted_hardware_notes>` framing for keeper-authored descriptions; `ENCLOSURE_CHANGE_ROOTS` includes `hardware`; `lib/report-change-fields.js` redacts card fields through `publicText()`; Keeper AI projections treat card descriptions as untrusted keeper context.
