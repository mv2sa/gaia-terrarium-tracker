# Hardware variants

Use these as deltas from the known-good kit in [bom.md](bom.md).

## Camera-only

Supported when the camera writes local `.jpg` files into `TIMELAPSE_DIR/YYYY/MM/DD/`. Leave sensors disabled for the terrarium until a sensor-hub API is deployed.

## No-sensor/manual mode

Supported for first install and manual record keeping. Leave `PI_API_URL` blank and create terrariums with sensors disabled.

## Alternate sensor controllers

[Controller alternatives](controller-alternatives.md) compares researched Linux sensor hubs,
split microcontrollers, and all-in-one SBCs. None has completed the Gaia Terrarium Tracker bench
protocol; keep the known-good BOM's support tier until evidence is recorded.

## Short direct STEMMA/Qwiic runs

Compatible-with-caveats for short, dry-zone, strain-relieved runs. Do not assume cable colors are correct; continuity-test the actual cable.

## Soldered wiring

Compatible-with-caveats. Soldering can be more durable than screw terminals, but makes probe replacement harder. Keep service loops short and protected.

## Alternate mux boards

Compatible-with-caveats if they are TCA/PCA9548A-compatible, use the expected address (`0x70` by default), operate at the controller's 3.3V logic level, and expose each probe on one mux channel.

## Alternate SHT3x probes

Compatible-with-caveats. Verify voltage, pinout, enclosure sealing, I2C address, and whether the device has heater behavior that could affect readings.

## Multi-mux expansion

Not implemented in the current software. Plan a code/schema change before relying on more than 8 mux channels.
