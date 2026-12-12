---
project: "Switchboard"
description: "Dynamic Environmental Hardware Cards with curated icons, daily timers, and Smart Plug Sync."
status: active
availability: "optional"
availability_note: "Default-off experimental hardware_cards flag merged in PR #36 (0efc16c); Smart Plug Sync remains bench-only pending Shelly qualification."
current: "M0-M6 (#36, 0efc16c) merged on master (ddc5e79)."
next: "Physical Shelly bench qualification under Project Babylon."
updated: "2026-12-11"
---

# Project Switchboard — Dynamic Environmental Hardware Cards

## Post-3.22.0 reconciliation (2026-12-11)

M0-M6 (#36, `0efc16c`) merged on master (included in 3.22.0 at `ddc5e79`). Next is physical Shelly bench
qualification under Project Babylon.

## Scope and product contract

Project Switchboard introduces an experimental, Owner-configurable **Dynamic Environmental Hardware Cards** system under **Settings → Environmental Setup**. Keepers can add and remove arbitrary enclosure hardware elements (multiple individual lights, UVB fixtures, fans, misters, foggers, pumps, heaters, and custom devices), each with type-specific operating rules, a curated 41-icon selector, a richly prompted description field, daily timers where supported, optional per-card **Smart Plug Sync** integration, and Phase 2 safe sensor-trigger control when Smart Plug Sync is enabled.

The authoritative feature, schema, UI, and safety contract lives in [`docs/features/environmental-hardware.md`](../features/environmental-hardware.md).

## Non-negotiable invariants

- **Never configure what Gaia cannot control:** no light dimmer %, fan speed %, dimming ramp, spectrum selector, or software temperature setpoint for heaters. Non-controllable details belong in the card's **Hardware details & notes** field.
- **Binary relay truth and animal welfare:** Smart Plug Sync drives binary ON/OFF relays only. Always On + Smart Plug Sync offers permanent On/Off switching (0 on-device schedule jobs, readback-verified, fail-closed `initial_state: "off"`). Heat is Timer-only with a persistent external-thermostat safety notice. Mister and Fogger disallow Always On. Light and UVB disallow Always On to protect photoperiod; UVB retains **Last bulb changed** tracking.
- **Experimental, lossless, rollback-safe:** gated behind `hardware_cards` (`NOTES_DIR/auth/experimental-hardware-cards.json`, default-off, Owner-only). Legacy `baseline.schedules` and new `baseline.hardware` never overwrite each other when the opposite view saves. Hiding `hardware_cards` fails closed (`409 SMART_PLUG_SYNC_ACTIVE`) while any `hardware:<cardId>` plug link exists.
- **Phase 2 sensor-trigger safety:** unlocked only when `hardware_cards` AND `smart_plug_sync` are ON and card type permits triggers (`fan`, `mister`, `fogger`, `pump`, `custom` — never `heat`, `light`, or `uvb`). Bound strictly by logical `(terrarium, label)` probe identity with hysteresis, software and Shelly hardware `toggle_after` max run duration, cooldown, rolling 24h activation cap, stale/fault fail-closed inhibition, and explicit `timer_and_trigger` precedence.

## Dependencies and holds

- Depends on the shared [Experimental Features](../features/experimental-features.md) leaf-file framework.
- Extends [Project Babylon](project-babylon.md) (`v3` protected store, per-card `hardware:<cardId>` targets, steady On/Off, raised 20-plug cap, and Phase 2 trigger engine) while preserving the frozen `lib/authorization.js` (`BW-C20-BABYLON-SOURCE-01`) contract by classifying new Smart Plug Sync routes in `lib/application-authorization.js`.
- Physical bench qualification, general release, and live enclosure actuation holds remain under Project Babylon and require separate Owner authority.

## Milestone ledger

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 | Project tracker (`docs/projects/project-switchboard.md`), updated index, and feature contract (`docs/features/environmental-hardware.md`) | Completed |
| M1 | `hardware_cards` experimental flag and backend `baseline.hardware[]` schema, rules, legacy projection, validation, and Markdown rendering | Completed |
| M2 | Smart Plug Sync `v3` per-card targets (`hardware:<cardId>`), steady permanent On/Off, 20-plug cap, active-link fences, and Owner-only steady-state route | Completed |
| M3 | Environmental Setup Hardware Cards UI, 41-icon catalog + picker, responsive timer tables, embedded Smart Plug Sync controls, `DESIGN.md`, `/style-guide` | Completed |
| M4 | Downstream integration across Trends 24h event lanes, Day/Night photoperiod, Reports, enclosure change logs, and Keeper AI projections | Completed |
| M5 | Phase 1 + Phase 2 verification (Jest backend coverage, Vitest contracts, Playwright smoke + desktop/390px/200%-text visual checks, bundle checks, full gate) | Completed |
| M6 | Phase 2 Babylon safe sensor-trigger engine (`lib/smart-plug-sync/trigger-engine.js`) and Trigger / Timer+Trigger UI when Smart Plug Sync is ON | Completed |
