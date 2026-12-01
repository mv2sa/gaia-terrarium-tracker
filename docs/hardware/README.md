# Hardware guide

Gaia Terrarium Tracker can run with no hardware, camera-only, or camera plus external sensor telemetry.
This guide documents one known-good homelab path and labels variants as deltas, not separate
supported kits.

## Choose your path

| Goal | Start here | Notes |
| --- | --- | --- |
| Manual/app-only | `docs/install.md` | No camera, sensor hub, or AI credentials required. |
| Camera-only | [Camera contract](camera.md) | Any camera must write local `.jpg` files into the expected date folders. |
| Full telemetry | [BOM](bom.md) + [preflight checklist](preflight-checklist.md) | Uses a Raspberry Pi-class controller, I2C mux, and weatherproof SHT31 probes. See [Pi installation](pi-install.md). |
| Adjusting the official kit | [Variants](variants.md) | Use deltas from the known-good kit, with caveats. |
| Researching a newer controller | [Controller alternatives](controller-alternatives.md) | Proposed options are not bench verified. |

## Support tiers

- Recommended/Verified: tested Pi 3B/4-class sensor-hub path for the current homelab architecture;
  the physical reference installation uses a Pi 3B.
- Provisional/Unverified: researched candidate that still requires the published bench protocol.
- Compatible-with-caveats: likely workable if you verify voltage, pinout, file format, or service behavior.
- Unsupported/Risky: do not rely on it without redesign or bench testing.

Hardware readings and camera coverage are instrumentation signals, not animal-health guarantees. Missing data means coverage is unavailable or unknown.

## App handoff

After bench verification:

1. Start the app with the [install guide](../install.md).
2. Confirm the sensor-hub API is reachable if sensors are enabled.
3. Use Settings -> Sensor Assignment or `GET /api/sensors/scan` to confirm live channels.
4. Assign labels by physical microclimate meaning, not by mux channel alone.
5. For cameras, confirm frames land under `TIMELAPSE_DIR/YYYY/MM/DD/*.jpg` with meaningful file mtimes.

## Data identity warning

Sensor history and calibration are keyed by `(terrarium, label)`, not mux channel. Under schema V9,
logical sensor identity (`sensor_logical_series`) associates friendly sensor names and purposeful
microclimate locations with underlying hardware series. Rename and same-terrarium hardware moves preserve
historical continuity. Reassignment deliberately starts a separate series with a new purpose and default
calibration while retaining the prior series as history. Reuse a label or series only when you intentionally
continue the same logical time series.
