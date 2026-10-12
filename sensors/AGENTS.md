# sensors — Pi sensor controller and API

Python code for the Raspberry Pi-class sensor hub and its HTTP API. It is a separate runtime from the
Node app: read [`docs/hardware/README.md`](../docs/hardware/README.md) and the
[sensor operational audit](../docs/operations/sensor-operational-audit.md) first.

## Rules

- Sensor history and calibration are keyed by `(terrarium, label)`, never mux channel. Assignment and
  migration code must preserve that identity and retain prior series as history.
- Never commit live credentials, calibration secrets, or hardware-specific private paths. Ship only
  the checked-in service units and config templates.
- The daemon and API share one implementation for live, scheduled, catch-up, and backfill behavior;
  inject paths and transports rather than reaching back into the app or hard-coding hosts.
- Keep hardware-vs-synthetic boundaries explicit: a passing fixture is not physical Pi qualification.
- This is the production sensor runtime; `scripts/local-ci` runs its pytest gate at 90% coverage.

## Where to look

| Concern | Source | Focused tests |
| --- | --- | --- |
| Daemon acquisition and heater control | `sensor_daemon.py`, `sensor_daemon_support.py` | `test_sensor_daemon_*.py` |
| Config, assignment, logical identity | `sensor_config*.py`, `sensor_assignment_v3.py`, `sensor_mapping.py` | `test_sensor_assignment_v3.py`, `test_sensor_config_*.py` |
| API and transport | `sensor_api.py`, `sensor_v1_transport.py`, `sensor_outbox*.py` | `test_sensors_api.py`, `test_sensor_outbox*.py` |
| Migration and fault recovery | `sensor_migration_*.py`, `sensor_recovery_*.py` | `test_sensor_migration_*.py`, `test_sensor_recovery_*.py` |
| Controller research (proposed, unverified) | [`docs/hardware/controller-alternatives.md`](../docs/hardware/controller-alternatives.md) | — |

Run focused from repository root with isolated writable scratch:

```bash
scratch=$(mktemp -d "${TMPDIR:-/tmp}/gaia-sensor-tests.XXXXXX") || exit 1
PYTHONPATH=. TERRARIUM_SENSORS_DIR="$scratch" python3 -m pytest sensors/test_sensors.py -q
result=$?; rm -rf -- "$scratch"; exit "$result"
```

Full gate: `npm run test:coverage:python` (coordinator supplies isolated paths).
