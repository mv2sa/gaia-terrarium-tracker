# Controller alternatives — research proposal

> **Not bench verified:** The alternatives in this document are research candidates, not supported
> replacement instructions. The documented Raspberry Pi 3B/4-class sensor-hub family remains the
> only Recommended/Verified controller path, and the physical reference installation uses a
> Pi 3B. Do not connect proposed hardware to a live enclosure until it passes the full protocol
> below.

Market and stock observations are a US snapshot retrieved **2026-07-12**. Prices exclude tax and
shipping and may change without notice.

## Recommendation

For the current external sensor-hub role, trial a **Raspberry Pi Zero 2 W with headers** first. It
preserves the Linux, Python, Blinka, FastAPI, SQLite, systemd, and `PI_API_URL` architecture while
using a newer, lower-list-price board than the Pi 3B. Availability confidence is only medium-low:
the manufacturer supports it through at least January 2030, but the US snapshot found
out-of-stock and purchase-limited listings.

The **Adafruit QT Py ESP32-S3** is the leading split-controller experiment when lowest node cost
and direct STEMMA QT wiring matter more than software continuity. It is not a drop-in replacement:
it needs new firmware and a durable host gateway before it can satisfy the current data/API
contract. Its manufacturer listing was in stock in the snapshot, but a second US stock source was
not confirmed.

## What must remain compatible

### Electrical and sensor behavior

- 3.3 V I2C controller path.
- PCA/TCA9548A-compatible mux at `0x70`.
- Up to eight DFRobot SEN0385 weatherproof SHT31 probes at `0x44` on selected channels.
- `(terrarium, label)` identity for history and calibration; channel is only physical routing.
- Fifteen-minute sampling.
- A 12:30–12:45 dry-down: 12 minutes of SHT31 heating and three minutes of settling.
- Truthful heater markers: empty label, `NULL` temperature/humidity, and `heater_active=1`.
- Missing, stale, or failed instrumentation remains visibly unavailable.

### Service, persistence, and API behavior

The current Linux hub owns:

- dynamic probe detection and reconnect handling;
- `sensor_map.json`, `calibration.json`, detected-channel state, and latest caches;
- calibration offsets applied before persistence;
- SQLite WAL history shaped as
  `sensor_samples(timestamp, terrarium, label, temp_c, humidity_pct, heater_active)`;
- computed vertical-temperature-gradient and humidity-spread latest values;
- stale health after 1,200 seconds;
- latest, history, history-existence, map, scan, and health API behavior.

The app reaches that service through the legacy-named `PI_API_URL`. A board that can read one
SHT31 value is not compatible unless the design accounts for this complete contract.

### Camera independence

The Reolink camera writes JPEG files to the app host. Neither candidate needs a camera connector,
and changing the sensor controller does not change the [camera contract](camera.md).

## Top options side by side

| Dimension | Raspberry Pi Zero 2 W/WH | Adafruit QT Py ESP32-S3 |
| --- | --- | --- |
| Intended role | External Linux sensor hub | Wi-Fi sensor node plus host gateway |
| Project status | Provisional/Unverified | Requires redesign; Unverified |
| Provisional ranking | First trial | Second trial |
| Existing sensor software | Expected to run with minimal deployment changes | Cannot run Linux sensor services |
| Processor/memory | 1 GHz quad-core 64-bit Cortex-A53; 512 MB RAM | Dual-core 240 MHz ESP32-S3; 512 KB SRAM, 8 MB flash, no PSRAM |
| Storage | microSD; suitable capacity/endurance still needs testing | Onboard flash for firmware; durable history must live on host |
| Networking | 2.4 GHz Wi-Fi; no onboard Ethernet | 2.4 GHz Wi-Fi; Bluetooth LE also present |
| I2C connection | 40-pin footprint; screw-terminal GPIO adapter clamps #4209 male leads | Native STEMMA QT; use a QT-to-QT cable |
| Solderless path | Buy the with-headers variant and use the screw-terminal adapter | Native STEMMA QT and USB-C |
| Soldered path | Add a 2x20 header to the bare board | Optional castellated/header connection |
| Current API/history | Preserve native FastAPI and SQLite design | New host gateway must preserve the contract |
| Calibration | Existing local file and pre-persistence offsets | Keep file/offset application on gateway host |
| Heater cycle | Existing daemon behavior should remain | Firmware must drive heaters and signal markers to gateway |
| Offline behavior | Existing local SQLite continues while app host is unavailable | Requires bounded local queue, timestamps, retry, and deduplication |
| Tailscale | Available on Linux; not yet tested on this board | Not available as a Linux service; gateway provides private access |
| All-in-one app host | Not recommended with 512 MB RAM | Impossible |
| Main risk | RAM, microSD endurance, Wi-Fi stability, and eight-channel soak are unverified | Firmware/gateway scope and data-loss failure modes |

## Proposed setup A — Zero 2 W/WH sensor hub

### Zero 2 W/WH reused parts

- Existing Adafruit PCA9548A #5626 or equivalent verified mux.
- Existing DFRobot SEN0385 weatherproof probes.
- Existing long-run Cat6/RJ45 screw-terminal wiring.
- Existing #4209 STEMMA-QT-to-male-header cable.
- Existing solderless 40-pin screw-terminal GPIO adapter. Its female header mates with the Pi;
  its screws clamp #4209's male leads.

### Zero 2 W/WH-specific parts

| Part | Solderless path | Soldered path | Notes |
| --- | --- | --- | --- |
| Controller | Zero 2 W with headers | Bare Zero 2 W | Confirm exact stock and board revision before ordering. |
| GPIO header | Included | 2x20 header | Inspect joints and continuity before connecting the mux. |
| GPIO adapter | 40-pin screw-terminal adapter | Same after header is soldered | Exact working adapter model has not yet been recorded. |
| Storage | High-endurance microSD | High-endurance microSD | Size for OS, logs, SQLite growth, and recovery headroom. |
| Power | Reliable 5 V micro-USB supply | Same | Do not reuse an unknown or voltage-drooping supply. |
| Enclosure | Dry-zone case | Dry-zone case | Keep controller, mux, and junctions outside humidity. |

The current table has no retention policy and grows by about 768 rows/day with eight probes
(about 280,000/year). MicroSD endurance and free-space monitoring are part of compatibility, not
optional optimization.

### Expected migration impact

1. Install a supported Raspberry Pi OS release and enable I2C.
2. Install the existing Python requirements.
3. Replace hard-coded service user/paths with installation-specific values.
4. Deploy the current daemon/API and map/calibration files.
5. Point `PI_API_URL` at the new private-network address only after the full bench protocol passes.

Steps 1–4 are expectations based on platform compatibility, not verified instructions.

### Verified Pi-to-mux connection pattern

```text
Pi male GPIO pins
  -> screw-terminal adapter female header
  -> adapter screws clamp #4209 male leads
  -> #4209 JST-SH end
  -> PCA9548A controller port
```

The verified #4209 wire colors are Black=GND, Red=V+, Blue=SDA, and Yellow=SCL. Adafruit #4397
has female sockets that can mate directly with Pi male pins, but that direct path is not the
verified build and does not provide the screw retention chosen for serviceability.

## Proposed setup B — QT Py ESP32-S3 split controller

### QT Py reused parts

- Existing mux and weatherproof probes.
- Existing downstream long-run wiring after continuity and voltage checks.
- An always-on app or gateway host with durable storage.

### QT Py-specific parts

| Part | Solderless path | Soldered path | Notes |
| --- | --- | --- | --- |
| Controller | QT Py ESP32-S3 | Same board on carrier/header | Use the 8 MB/no-PSRAM SKU evaluated here. |
| I2C cable | #4399 (50 mm) or #4210 (100 mm) QT-to-QT cable | Direct wired/carrier connection | The Pi build's #4209 male-header cable is not QT-to-QT. |
| Power | Reliable USB-C 5 V supply/cable | Regulated carrier supply | Verify 3.3 V rail headroom with mux and all probes. |
| Enclosure | Dry-zone case | Dry-zone case/carrier | Preserve serviceability and strain relief. |
| Gateway | Existing Linux host plus new gateway service | Same | Required; not delivered by this project. |

### Required future architecture

```text
QT Py ESP32-S3 -> PCA/TCA9548A -> SHT31 probes
       |
       | timestamped and sequenced raw channel samples
       v
Host gateway -> mapping/calibration -> SQLite/history -> current sensor API
       |
       v
Gaia Terrarium Tracker via PI_API_URL
```

The controller firmware must detect channels, read probes, schedule and report the dry-down,
timestamp samples, queue through network outages, and retry without creating duplicates. The
gateway must own the map, `(terrarium, label)` calibration, idempotent ingestion, SQLite/latest
caches, stale state, and the current API. A reboot or Wi-Fi outage must never turn missing data
into apparently healthy readings.

## Secondary candidates

### Raspberry Pi Pico 2 W

Pico 2 W is a lower-board-price split-controller candidate with 520 KB SRAM, 2.4 GHz Wi-Fi, and
two I2C controllers. Like QT Py, it cannot run the Linux sensor services and needs firmware,
gateway, buffering, and a header/cable strategy. Its long production horizon makes it worth a
later bench comparison, but QT Py ranks higher for this first document because its native STEMMA
QT connector reduces wiring ambiguity.

### Raspberry Pi 4 Model B

A 4 GB Pi 4 is the provisional all-in-one candidate when reducing device count matters more than
lowest price. It has a 40-pin header, Gigabit Ethernet, USB 3 storage options, and enough memory to
justify an ARM64 Docker trial. It is not currently drop-in: Compose does not expose I2C or package
the sensor services, and Docker/OpenCV/ffmpeg, thermals, storage, backup, and camera throughput all
need testing.

### Raspberry Pi 5

A 4 GB Pi 5 offers more performance and PCIe storage options, but it needs the correct USB-C power
budget and active cooling for sustained work. Board and accessory cost make it a consolidation
option, not the cheaper sensor-hub replacement.

## Considered but not shortlisted

Orange Pi and newer Radxa boards are not shortlisted in this research snapshot. The audit did not
establish both reliable Blinka pin mapping and strong US sourcing for the exact proposed boards.
Similar headers and capable processors do not prove that `board.SCL`/`board.SDA` resolve safely.

Libre Computer Sweet Potato is also not shortlisted. The exact AML-S905X-CC-V2 board has no
current Adafruit Blinka mapping, and the audit did not establish two suitable US purchase paths.
Blinka support for the older Le Potato does not establish support for Sweet Potato.

## Market and source ledger

| Claim | Source | Retrieved | Confidence |
| --- | --- | --- | --- |
| Zero 2 W: 1 GHz quad-core Cortex-A53, 512 MB, 2.4 GHz Wi-Fi, unpopulated 40-pin footprint, microSD, micro-USB power | [Raspberry Pi Zero 2 W](https://www.raspberrypi.com/products/raspberry-pi-zero-2-w/) | 2026-07-12 | High |
| Zero 2 W production commitment through at least January 2030 | [Raspberry Pi Zero 2 W](https://www.raspberrypi.com/products/raspberry-pi-zero-2-w/) | 2026-07-12 | High |
| Zero 2 W nominal MSRP $15; observed $17.25 with one-unit limit and $19.05 out of stock | [PiShop.us](https://www.pishop.us/product/raspberry-pi-zero-2-w/), [Adafruit #5291](https://www.adafruit.com/product/5291) | 2026-07-12 | Medium; volatile |
| Zero 2 WH with pre-soldered header observed at $19.80, out of stock | [Adafruit #6008](https://www.adafruit.com/product/6008) | 2026-07-12 | Medium-low; one seller |
| QT Py ESP32-S3: dual 240 MHz, 8 MB flash, 512 KB SRAM, no PSRAM, Wi-Fi/BLE, USB-C, native STEMMA QT, two I2C ports | [Adafruit QT Py ESP32-S3](https://www.adafruit.com/product/5426) | 2026-07-12 | High |
| QT Py ESP32-S3 observed at $12.50, in stock | [Adafruit #5426](https://www.adafruit.com/product/5426) | 2026-07-12 | Medium-high; one seller |
| Pico 2 W: RP2350 at 150 MHz, 520 KB SRAM, 2.4 GHz Wi-Fi, two I2C controllers | [Raspberry Pi Pico 2](https://www.raspberrypi.com/products/raspberry-pi-pico-2/) | 2026-07-12 | High |
| Pico 2 series production commitment through at least January 2040 | [Raspberry Pi Pico 2](https://www.raspberrypi.com/products/raspberry-pi-pico-2/) | 2026-07-12 | High |
| Pico 2 W observed at $7.00, in stock | [PiShop.us Pico 2 W](https://www.pishop.us/product/raspberry-pi-pico-2-w/) | 2026-07-12 | Medium-high; one seller |
| Pi 4 supports 1–8 GB RAM, Gigabit Ethernet, USB 3, 40-pin GPIO, and production through at least January 2034 | [Raspberry Pi 4 specifications](https://www.raspberrypi.com/products/raspberry-pi-4-model-b/specifications/) | 2026-07-12 | High |
| Pi 4 4 GB observed at $100 from one seller; do not treat as stable MSRP | [PiShop.us Pi 4 4 GB](https://www.pishop.us/product/raspberry-pi-4-model-b-4gb/) | 2026-07-12 | Low-medium; volatile |
| Pi 5 supports PCIe, Gigabit Ethernet, 40-pin GPIO, 5 V/5 A USB-C power, and active cooling | [Raspberry Pi 5](https://www.raspberrypi.com/products/raspberry-pi-5/) | 2026-07-12 | High |
| Pi 5 4 GB observed at $110 from one seller; do not treat as stable MSRP | [PiShop.us Pi 5 4 GB](https://www.pishop.us/product/raspberry-pi-5-4gb/) | 2026-07-12 | Low-medium; volatile |
| #4209 ends in male headers; #4397 ends in female sockets; #4399/#4210 are QT-to-QT | [#4209](https://www.adafruit.com/product/4209), [#4397](https://www.adafruit.com/product/4397), [#4399](https://www.adafruit.com/product/4399), [#4210](https://www.adafruit.com/product/4210) | 2026-07-12 | High |
| Raspberry Pi Zero 2 W, Pi 4, and Pi 5 have first-class platform detection; Sweet Potato V2 does not | [Adafruit PlatformDetect board constants](https://github.com/adafruit/Adafruit_Python_PlatformDetect/blob/main/adafruit_platformdetect/constants/boards.py) | 2026-07-12 | High |
| Sweet Potato is AML-S905X-CC-V2 with a 40-pin GPIO header and upstream Linux support | [Libre Computer Sweet Potato](https://libre.computer/products/aml-s905x-cc-v2/) | 2026-07-12 | High for specs; no Blinka support |

Exact board prices and stock are observations, not compatibility facts. Re-check the official
product selector and at least two authorized/established US sellers immediately before purchase.
Do not choose a board from board price alone: required storage, header/cable, power, enclosure,
cooling, and gateway hardware can reverse the apparent saving.

## Bench-verification protocol

1. Record exact board revision, OS/firmware, power supply, cable, and package/library versions.
2. Continuity-check V+, GND, SDA, and SCL; verify polarity, 3.3 V logic, and current headroom.
3. Detect the mux at `0x70` and an SHT31 at `0x44` through every populated channel.
4. Verify map update, local calibration, scan, latest, history, history-existence, and health.
5. Confirm `(terrarium, label)` offsets are applied before persistence.
6. Exercise a dry-down and verify heater timing, `heater_active=1`, empty-label/`NULL` history
   markers, latest marker behavior, settling, and recovery.
7. Compare candidate and Pi 3B readings in the same reference environment without reusing
   production history labels.
8. Exercise restart, power loss, Wi-Fi loss, host outage, probe unplug/replug, absent mux,
   malformed payload, clock drift, retries, and duplicates.
9. Run eight channels across a multi-day soak; record missing, reordered, duplicate, stale, or
   implausible samples.
10. For all-in-one candidates, also test ARM64 Docker build/runtime, OpenCV/ffmpeg, camera files,
    storage I/O, thermals, memory pressure, Tailscale, backup, and restore.

Record evidence in the [Space Scrap tracker](../projects/project-space-scrap.md) before changing
any support tier. A successful boot or one I2C scan is not verification.

## Safety and interpretation

- Keep controllers, muxes, and junctions in a dry service area.
- Preserve strain relief, sealed penetrations, and animal snag/entrapment checks.
- Continuity-test every cable; connector ecosystems do not guarantee color or pin compatibility.
- Failed or missing sensors are instrumentation gaps, not evidence that enclosure conditions or
  animal health are safe.
- This comparison is not species-care guidance.
