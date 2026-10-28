# Hardware bill of materials

This is the official known-good kit for a full camera + sensor homelab setup. Prices are intentionally omitted.

| Component | Part / Model | Support tier | Qty | Preferred vendor / example | Notes / caveats |
| --- | --- | --- | --- | --- | --- |
| Controller | Raspberry Pi 3B/4-class 40-pin board | Recommended/Verified | 1 | Raspberry Pi reseller | Physical reference uses a Pi 3B. [Newer alternatives](controller-alternatives.md) remain unverified. |
| GPIO adapter | Solderless 40-pin screw-terminal header/adapter | Recommended/Verified | 1 | Electronics supplier | Female header mates with Pi GPIO; screws clamp the #4209 cable's male leads. Record the exact adapter model before reproducing the build. |
| I2C mux | Adafruit PCA9548A #5626 or equivalent TCA/PCA9548A mux | Recommended/Verified | 1 | Adafruit / electronics reseller | Uses address `0x70`; supports up to 8 mux channels in the current software. |
| Microclimate probe | DFRobot SEN0385 SHT31 weatherproof sensor | Recommended/Verified | 1-8 | DFRobot / electronics reseller | Verified pinout: Red=V+, Black=GND, Green=SDA, Yellow=SCL. |
| Pi-to-mux cable | Official Adafruit STEMMA QT #4209 male-header cable | Recommended/Verified | 1+ | Adafruit | Male leads are screw-clamped in the GPIO adapter, not connected directly to Pi male pins. Verified colors: Black=GND, Red=V+, Blue=SDA, Yellow=SCL. |
| Long probe run | RJ45 screw terminal adapters + straight-through Cat6 | Recommended/Verified | as needed | Generic electronics/network supplier | Useful for solderless long runs; continuity-test every conductor before power-on. |
| Camera | Reolink PoE camera that can write local `.jpg` snapshots | Compatible-with-caveats | 1+ | Reolink / network camera supplier | Reference watched-folder path; supported models document FTP/explicit FTPS, not SFTP. Exact model/firmware transport bench remains pending; see [camera contract](camera.md). |
| PoE/network | PoE switch or injector + private LAN/Tailscale path | Compatible-with-caveats | as needed | Network supplier | Keep media transfers on a trusted private network; see install MTU note. |
| Short probe wiring | Direct STEMMA/Qwiic run | Compatible-with-caveats | as needed | Electronics supplier | Good only for short, strain-relieved, dry-zone runs. |
| Soldered wiring | Soldered connections instead of screw terminals | Compatible-with-caveats | as needed | Electronics supplier | More durable but harder to service; still verify pinout and strain relief. |
| Bare humidity board | Uncased SHT3x board inside humid enclosure | Unsupported/Risky | 0 | n/a | Use weatherproof probes; bare boards in humidity/wet zones are failure-prone. |
| 5V logic wiring | 5V I2C into Pi GPIO without level shifting | Unsupported/Risky | 0 | n/a | Pi GPIO is not 5V tolerant. |
| Cloud-only camera | Camera with no local JPEG export | Unsupported/Risky | 0 | n/a | The app needs local files unless an adapter writes the expected folder structure. |

## Capacity

The current mux model supports up to 8 probe channels per mux. Expanding beyond 8 probes requires a separate multi-mux or different sensor strategy design.
