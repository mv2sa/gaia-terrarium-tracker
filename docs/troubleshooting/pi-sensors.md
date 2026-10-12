# Sensor hub troubleshooting

This stable runbook path retains Pi-oriented legacy names such as `PI_API_URL` and `PI_OFFLINE`.
The current service is verified on the Pi 3B/4-class sensor-hub family; see
[controller alternatives](../hardware/controller-alternatives.md) for unverified replacements.

## Symptom

- API returns `{ "code": "PI_OFFLINE" }`.
- Dashboard shows missing or failed probes.
- Sensor readings are stale or absent.
- Sensor assignment changes do not appear to take effect.

## Likely causes

- `PI_API_URL` is blank or wrong.
- Sensor-hub API service is stopped.
- Sensor daemon/logger is stopped.
- Mux/probe wiring failed bench checks.
- Probe assignment map has stale labels or absent probes.
- Temporary heater-cycle/settling behavior caused a short reading gap.

## Checks

**Run this on:** Docker host.

```bash
curl http://localhost:<PORT>/api/sensors/scan
```

**Run this on:** Linux sensor hub.

```bash
curl http://<PI_TAILSCALE_IP>:8080/api/sensors/health
```

```bash
curl http://<PI_TAILSCALE_IP>:8080/api/sensors/scan
```

```bash
systemctl status sensor-daemon.service sensor-api.service --no-pager
```

```bash
journalctl -u sensor-daemon.service -n 100 --no-pager
```

If `sensor-api` is up but readings are stale, the logger/daemon may be stopped. If the logger is running but the app gets `PI_OFFLINE`, the hub API service or network path may be down.

For a repository-owned, strictly read-only cross-check of the Docker app, authority database, Pi
status, assignment parity, and optional Phase E expectation, see the
[sensor operational audit](../operations/sensor-operational-audit.md). It reports JSON and exits
`0` for clean, `1` for an operational finding, or `2` for invalid inputs; it never repairs or
restarts services.

## Fixes

Restart the verified Linux sensor-hub services:

```bash
sudo systemctl restart sensor-daemon.service sensor-api.service
```

If probes are intentionally absent, remove or reassign them in Settings -> Sensor Assignment.

If a scan shows all/most I2C addresses or no mux at `0x70`, return to the [hardware preflight checklist](../hardware/preflight-checklist.md). Treat this as a wiring/power/instrumentation issue, not an enclosure-status conclusion.

Short expected reading gaps can occur around sensor heater/settling windows. Wait for the configured settling period before treating a single gap as a fault.

## Escalation bundle

- `service_status`: redacted sensor-hub `systemctl status`.
- `recent_logs`: redacted `journalctl` tail.
- `config_snapshot`: whether `PI_API_URL` is set, without exposing the raw IP/host.
- `last_error`: `PI_OFFLINE`, stale reading, scan missing, or map save failure.
- `timestamps`: last successful reading time and first failed scan/save.
- `attempted_fixes`: service restarts, scan results, assignment changes.

Do not share raw calibration databases, full hostnames/IPs, credentials, or animal-care records.

## See also

- [Hardware guide](../hardware/README.md)
- [Storage/data paths](storage-data-paths.md)

_Source: `server.js` Pi proxy routes, `sensors/sensor_api.py`, `sensors/sensor_daemon.py`, `sensors/sensor_config.py`._
