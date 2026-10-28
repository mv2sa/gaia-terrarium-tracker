---
project: "Space Scrap"
description: "Lower-cost sensor-controller research and replication guidance."
status: complete
availability: "not-applicable"
availability_note: "Controller-alternative research and replication documentation; alternative hardware is not bench verified."
current: "Documentation complete"
next: "Optional hardware verification"
updated: "2026-10-27"
---

# Project Space Scrap — Tracker

> **STATUS: COMPLETE / CLOSED (2026-07-12) — hardware verification remains pending.** Proposed
> controller alternatives are not bench verified. The documented Raspberry Pi 3B/4-class
> sensor-hub family remains the only Recommended/Verified controller path; the physical reference
> installation uses a Pi 3B.

## Mission

Make the Terrarium Tracker sensor hardware easier and less expensive to replicate. The Pi 3B was
used because it was available, not because it was selected through a controller comparison.
Space Scrap records the real compatibility contract, compares newer alternatives, and publishes a
safe path to future verification without presenting research as working hardware.

## Deliverables

- [Alternative controller research](../hardware/controller-alternatives.md) — reader-facing
  comparison, proposed bills of materials, migration impact, and bench-verification protocol.
- This tracker — decisions, evidence standards, scope, review history, and project status.
- Backlinks and hardware-neutral wording across the active setup documentation.

No hardware purchase, wiring change, firmware, gateway, runtime, service, or Compose change is
part of this project.

## Confirmed decisions

| Decision | Outcome |
| --- | --- |
| Market | United States retail, with retrieval dates and volatile-stock warnings. |
| Candidate bar | Established manufacturers, maintained documentation, and credible US sellers. |
| Architecture scope | Linux sensor hub, split microcontroller, and all-in-one SBC roles are evaluated separately. |
| Top comparison | Raspberry Pi Zero 2 W/WH versus Adafruit QT Py ESP32-S3. |
| Provisional preference | Zero 2 W/WH for replacing only the current sensor hub, pending bench verification. |
| Network | 2.4 GHz Wi-Fi is acceptable for the provisional sensor-hub candidate. |
| Assembly | Show both solderless and soldered paths. |
| Sensor scope | PCA/TCA9548A mux plus DFRobot SEN0385/SHT31 probes only. |
| Camera | The file-based Reolink workflow is independent of the sensor controller. |
| Verification | No proposed board becomes Recommended/Verified without the published bench protocol. |
| Documentation | The guide must carry a prominent research-only/not-yet-verified disclaimer. |

## Verified compatibility contract

### Electrical and physical

- 3.3 V I2C logic.
- One PCA/TCA9548A-compatible mux at `0x70`.
- Up to eight weatherproof SHT31 probes, normally visible at `0x44` on the selected channel.
- The known-good Pi path uses a populated 40-pin header, a solderless screw-terminal GPIO
  adapter, and Adafruit #4209. The adapter clamps #4209's male leads; #4209 does not mate directly
  with the Pi's male pins.
- Long runs retain continuity checks, dry-zone electronics, strain relief, sealed enclosure
  penetrations, and animal snag/entrapment checks.
- History and calibration identity is `(terrarium, label)`, never mux channel.

### Sensor service and persistence

- Python 3, Blinka `board`/`busio`, and Adafruit TCA9548A/SHT31 drivers.
- Native daemon and FastAPI service managed by systemd.
- Dynamic detection and reconnect handling.
- A 900-second read cadence.
- SQLite WAL rows shaped as
  `sensor_samples(timestamp, terrarium, label, temp_c, humidity_pct, heater_active)`.
- Local JSON map, calibration, detected-channel, and latest-cache files.
- Calibration has no API; `(terrarium, label)` offsets are applied before persistence.
- The 12:30–12:45 dry-down runs the SHT31 heater for 12 minutes and settles for three.
  Heater history uses empty-label, `NULL` reading markers with `heater_active=1`.
- Latest caches include vertical-temperature-gradient and humidity-spread values.
- Health becomes stale when the latest cache is more than 1,200 seconds old.

### App and camera

- The app calls latest, history, history-existence, map, scan, and health behavior through the
  legacy-named `PI_API_URL` sensor-hub endpoint.
- Missing or stale telemetry must remain unavailable, never appear healthy.
- The Docker app is currently separate from the sensor services.
- Current Compose does not expose `/dev/i2c-*` or package the sensor services; an all-in-one host
  is therefore a new, unverified deployment topology.
- Cameras write local JPEG files to the app host and do not require sensor-controller camera
  support.

## Candidate ledger

| Candidate | Role | Project status | Reason |
| --- | --- | --- | --- |
| Raspberry Pi Zero 2 W/WH | Linux sensor hub | Provisional preference; unverified | Preserves the existing Linux, Blinka, Python, FastAPI, SQLite, and systemd design at lower board cost. |
| Adafruit QT Py ESP32-S3 | Split controller | Leading redesign option; unverified | Native STEMMA QT and low node cost, but needs firmware and a durable host gateway. |
| Raspberry Pi Pico 2 W | Split controller | Secondary; unverified | Very low board cost and maintained SDKs; needs firmware, gateway, and connector work. |
| Raspberry Pi 4 Model B | All-in-one | Secondary; unverified in this role | Credible Docker host, but consolidation needs new I2C/service deployment and sufficient RAM/storage. |
| Raspberry Pi 5 | All-in-one | Secondary; unverified in this role | More performance, but higher board/accessory cost and cooling needs. |
| Libre Computer Sweet Potato | Linux SBC | Not shortlisted | The exact V2 board lacks a Blinka board mapping and did not meet the two-source US sourcing bar. |
| Orange Pi / newer Radxa boards | Linux SBC | Not shortlisted unless evidence changes | Header similarity is insufficient when Blinka pin mapping or support cannot be verified. |

## Split-controller integrity boundary

The microcontroller option is not a raw Wi-Fi replacement for `PI_API_URL`. The proposed boundary
keeps durable state on the host:

```text
QT Py ESP32-S3 -> PCA/TCA9548A -> SHT31 probes
       |
       | timestamped, sequenced raw samples over private Wi-Fi
       v
Host gateway -> mapping/calibration -> SQLite/history -> current sensor API
```

Future implementation must define authenticated/private transport, clock handling, bounded offline
buffering, retry and deduplication semantics, stale-state reporting, atomic persistence, heater
scheduling/signaling, and recovery after either side restarts. None of that software ships here.

## Evidence rules

- Date every price and stock observation.
- Prefer manufacturer specifications, production notices, maintained software documentation,
  Blinka source mappings, and established US sellers.
- Seek two US purchase paths; lower confidence when stock is single-source or quantity-limited.
- Separate list/MSRP from observed price and include required power, storage, cable, header, case,
  cooling, and network accessories.
- Do not use affiliate links, unsupported marketplace claims, or AI-generated facts as evidence.
- Classify candidates as Recommended/Verified, Provisional/Unverified, Requires redesign, or Not
  shortlisted.

## Documentation map

| Surface | Space Scrap change |
| --- | --- |
| `README.md` | Hardware overview/link, hardware-neutral sensor diagram, and removal of stale light/1-Wire claims. |
| `docs/hardware/README.md` | Add the research path beside the known-good path. |
| `docs/hardware/bom.md` | Preserve the verified controller row and link alternatives. |
| `docs/hardware/variants.md` | Delegate controller variants to the new guide. |
| `docs/hardware/preflight-checklist.md` | Make safety checks controller-neutral and link caveats. |
| `docs/hardware/appendix-multi-enclosure-reference-build.md` | Use a generic sensor-hub diagram while naming the verified baseline. |
| `docs/hardware/camera.md` | State controller independence and link the guide. |
| `docs/install.md` | Explain `PI_API_URL` as the legacy-named sensor-hub endpoint. |
| `docs/troubleshooting/pi-sensors.md` | Retain stable path/legacy errors but use sensor-hub language. |
| `docs/troubleshooting/README.md` | Make the runbook discoverable for non-Pi hubs. |
| `docs/backup-restore-semantics.md` | Describe the external writer by role rather than board. |

Runtime names such as `PI_API_URL`, `PiFetchError`, and `deploy-to-pi.sh` remain unchanged.
Historical project records are not rewritten.

## Future bench-verification protocol

1. Record board revision, OS/firmware, power, cable, and software versions.
2. Verify polarity, continuity, 3.3 V logic, and power headroom before connecting probes.
3. Detect the mux and each populated probe channel.
4. Verify map, calibration, scan, latest, history, history-existence, and health behavior.
5. Verify the dry-down heater markers, settle window, latest cache, and post-cycle recovery.
6. Exercise power/network/host loss, restarts, unplug/replug, absent mux, malformed payloads,
   clock drift, retries, and duplicates.
7. Run an eight-channel multi-day soak and record missing, reordered, duplicate, or implausible
   samples.
8. For all-in-one candidates, also test ARM64 Docker, OpenCV/ffmpeg, camera ingestion, storage,
   thermals, memory, Tailscale, backup, and restore.

Evidence must be added here before changing a support tier.

## Review history

- Planning review round 1 — Opus 4.8: **NEEDS_REVISION**. Added heater/`heater_active` semantics,
  reconciled the Pi 3B physical build with the documented Pi 3B/4-class sensor-hub family,
  enumerated stale README hardware, clarified local calibration ownership, and quantified
  unbounded SQLite growth.
- Planning review round 2 — Opus 4.8: **READY** after the support-tier wording was made consistent.
- Implementation source fact-check — Opus 4.8 found direct official evidence for the Raspberry Pi
  and Adafruit candidates, rejected Sweet Potato, and caught the catalog gender distinction
  between #4209 and #4397. Physical-build confirmation established that the verified #4209 male
  leads are clamped in a screw-terminal GPIO adapter.
- Implementation seven-persona review — Opus 4.8: **APPROVE**, no actionable findings.

## Validation log

- Full local Node CI passed: design/size/dead-code/baseline/coverage-ignore/architecture/complexity
  gates; JS/CSS/HTML lint; 95 Jest suites and 1,220 tests; backup/restore; JS and frontend
  coverage; frontend build/bundle; and three Chromium smoke tests.
- Full local Python CI passed: 40 sensor tests, 93.78% branch-aware coverage, and Ruff.
- Config/docs CI passed: YAML, Markdown (49 files, zero errors), shell, and Dockerfile lint.
- Internal-link and privacy sweeps passed.
- Visual-regression burn-in: eight passed and the unrelated Oracle Settings mobile baseline
  failed consistently at 313x5492 versus 313x5506. The branch changes Markdown only, so the
  baseline was not updated; remote CI intentionally treats this job as non-blocking.
- Documentation PR: [#190](https://github.com/mv2sa/terrarium-tracker/pull/190), merged as
  `814b629`.
- Final remote CI: Node, Python, config/docs lint, and visual-regression burn-in all passed.

## Definition of done

- [x] Canonical tracker created from the approved, peer-reviewed plan.
- [x] Every candidate claim has dated, credible evidence or an explicit evidence gap.
- [x] The top-two comparison and proposed BOMs are complete.
- [x] The guide clearly says proposed alternatives are not bench verified.
- [x] Linux hub, split controller, and all-in-one roles are not conflated.
- [x] The complete API, calibration, heater, persistence, and stale-state contract is represented.
- [x] Every active hardware/setup surface links to the guide.
- [x] Stale README BH1750, DS18B20/1-Wire, CO2, and soil-moisture claims are removed.
- [x] Markdown, links, privacy, all blocking local CI, and Opus implementation review pass.
- [x] Documentation PR opened and recorded.
- [x] Documentation research closed while hardware verification remains pending.
