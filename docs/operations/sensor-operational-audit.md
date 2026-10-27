# Sensor operational audit

`npm run audit:sensor-operations` runs the repository-owned, read-only sensor operations audit.
It observes the app container and Docker network MTU, the authority SQLite database, and the Pi
operational-status endpoint. It does not mutate the database, container, network, Pi, assignments,
configuration, outbox, history, or service state. It never has an apply mode.

## Inputs

There are no installation-specific defaults. Supply each scope explicitly when it is available;
an omitted scope is reported as unavailable rather than discovered or substituted:

| CLI input | Environment equivalent | Meaning |
| --- | --- | --- |
| `--container NAME` | `SENSOR_AUDIT_CONTAINER` | Docker container to inspect |
| `--authority-db ABSOLUTE_PATH` | `SENSOR_AUDIT_AUTHORITY_DB` | Authority SQLite file to open read-only |
| `--pi-url URL` | `SENSOR_AUDIT_PI_URL` | Pi base URL for `/api/sensors/operational-status` |
| `--expected-schema v8\|v9\|v10` | `SENSOR_AUDIT_EXPECTED_SCHEMA` | Pin expected schema (`v8`, `v9`, or `v10`) for standalone audit or schema validation |
| `--freshness-seconds N` | — | Maximum age for current readings |
| `--timeout-ms N` | — | Pi request timeout |
| `--expect-phase-e` | — | Require the Phase E runtime flags, enabled controls/sync/sender, and healthy zero-restart container |
| `--expect-v9-controls-off` | — | Require V9 controls/publication/sender off, fresh Pi acquisition, and server readings no newer than matching Pi readings |
| `--expect-v10-controls-off` | — | Require V10 controls/publication/sender off, fresh Pi acquisition, and server readings no newer than matching Pi readings |
| `--pretty` | — | Indent JSON output |

Values may be supplied on the command line or through the named environment variables. Do not put
credentials, cookies, database contents, raw payloads, calibration values, animal-care records,
private host paths, or live URLs in command examples, logs, or tickets. The report is sanitized and
contains status, counts, identifiers needed for parity, and findings only.

Example with body-safe shell variables:

```bash
audit_container="<container-name>"
audit_db="<absolute-authority-db-path>"
audit_pi="https://<pi-host>/"
npm run audit:sensor-operations -- \
  --container "$audit_container" \
  --authority-db "$audit_db" \
  --pi-url "$audit_pi" \
  --expect-phase-e --pretty
```

Standalone database audit example:

```bash
audit_db="<absolute-authority-db-path>"
npm run audit:sensor-operations -- \
  --authority-db "$audit_db" \
  --expected-schema v10 \
  --pretty
```

The command is strictly observational. `--apply` is rejected and cannot enable, disable, repair,
restart, acknowledge, publish, switch, commit, prune, or rewrite anything.

## Result and exit status

stdout is one JSON report with `mode: "read_only"` and `applied: false`:

- **0** — all requested checks passed.
- **1** — the audit ran and found an unavailable, failed, stale, non-idle, parity, MTU, Phase E,
  or V9 controls-off condition.
- **2** — invalid CLI/environment configuration, including an unknown option, non-absolute
  authority path, invalid URL, invalid schema pin, or forbidden apply flag.

`--expect-phase-e` and `--expect-v9-controls-off` are assertions; without them, the audit reports
observed runtime state without requiring those specific operational postures. A nonzero result is
evidence for investigation, not permission to repair state automatically.

During `--expect-v9-controls-off`, server-authority readings are expected to age because delivery is
intentionally disabled. The assertion therefore requires fresh matching Pi acquisition and a valid
server timestamp no newer than the Pi timestamp; it does not require the server timestamp itself to
remain inside the normal freshness window.
