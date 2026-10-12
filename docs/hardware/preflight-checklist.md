# Hardware preflight checklist

Run this checklist on the bench before power-on and again before placing hardware near an enclosure.

- [ ] Read the [controller-specific caveats](controller-alternatives.md); proposed alternatives are
      not bench verified.
- [ ] Continuity-test every conductor from probe to mux/controller side.
- [ ] Verify V+ and GND polarity before first power-on.
- [ ] Confirm 3.3V logic; the verified Pi GPIO and proposed controllers are not 5V-tolerant I2C paths.
- [ ] Confirm the mux voltage/logic selection is set for the controller's 3.3V I2C path.
- [ ] Keep the controller, mux, and junction electronics in a dry zone outside the humidity envelope.
- [ ] Add strain relief at every enclosure/case entry and exit.
- [ ] Check animal snag/entrapment risk; avoid loose loops across climbing paths, substrate, hides, doors, and keeper access paths.
- [ ] Seal humidity penetrations with an appropriate grommet, gland, or silicone approach for the enclosure.
- [ ] Confirm probe placement matches the intended microclimate label by eye.
- [ ] Connect and test one probe/channel at a time before populating the whole mux.
- [ ] Run `/api/sensors/scan` or the Settings scan before assigning labels in the app.

Bench checks:

```bash
i2cdetect -y 1
```

Expected signs:

- Bare mux appears at `0x70`.
- Selected SHT31 channel appears at `0x44`.
- A grid showing many/all addresses often means SDA is stuck low, the mux is unpowered, or wiring is shorted.

Missing readings, blind spots, or failed scans are instrumentation gaps. They do not prove animal status.
