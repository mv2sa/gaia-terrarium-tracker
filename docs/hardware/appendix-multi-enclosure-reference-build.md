# Appendix: multi-enclosure reference build

This sanitized reference shows how a full 8-channel mux budget can be allocated without exposing a private household build.

## Example channel plan

| Mux channel | Logical label | Assignment |
| --- | --- | --- |
| 0 | Upper Perch | Tropical demo enclosure |
| 1 | Shaded Canopy | Tropical demo enclosure |
| 2 | Mid Foliage | Tropical demo enclosure |
| 3 | Forest Floor | Tropical demo enclosure |
| 4 | Warm Side | Arid demo enclosure |
| 5 | Cool Hide | Arid demo enclosure |
| 6 | Humid Hide | Arid demo enclosure |
| 7 | Room Reference | Ambient/reference zone |

Labels should describe the physical microclimate. Do not use mux channel numbers as keeper-facing labels.

## Wiring pattern

```text
Sensor-hub I2C bus -> PCA/TCA9548A mux -> one SHT31 weatherproof probe per channel
```

For long solderless runs, use straight-through Cat6 and RJ45 screw-terminal adapters, with continuity checks before power-on. Keep the Pi, mux, and junctions in a dry service area.

The Recommended/Verified sensor hub is the Pi 3B/4-class family; the physical reference uses a
Pi 3B. See [controller alternatives](controller-alternatives.md) for unverified newer options.

## App setup handoff

1. Bench-test one channel at a time.
2. Confirm scan output in Settings -> Sensor Assignment.
3. Assign each detected channel to a terrarium/reference zone and logical label.
4. Re-check the dashboard after 24 hours for stale readings or mislabeled probes.

This appendix is illustrative. It is not a species care recommendation and does not imply monitoring coverage is complete.
