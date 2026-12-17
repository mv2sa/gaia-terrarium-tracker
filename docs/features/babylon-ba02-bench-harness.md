# Project Babylon BA-02 Bench Qualification Harness

This operator-assisted CLI qualifies a physically isolated **Shelly Plug US Gen4** (`S4PL-00116US`)
connected only to an indoor test lamp before lifting the Project Babylon BA-02 physical hardware
hold. It reuses Gaia's production `lib/smart-plug-sync/` client, reconciler, override engine,
telemetry parser, audit log, and `createSmartPlugSyncService` directly rather than duplicating
Shelly RPC or authentication logic.

See [Smart Plug Sync](smart-plug-sync.md) and the [Babylon tracker](../projects/project-babylon.md).

## Safety boundaries and active holds

- **Dry-run by default:** Running without `--apply` prints the 9-check qualification plan and
  pre-bench safety checklist without contacting any device.
- **Explicit isolated-bulb confirmation:** Live bench execution requires both `--apply` and
  `--confirm-isolated-test-bulb`, plus a private RFC1918 IPv4 `--host` (`10.x`, `172.16-31.x`, or
  `192.168.x`) and a private mode `0700` `--output-dir`.
- **No CLI password flags:** Passing `--password`, `-p`, `--pass`, `--secret`, or similar flags is
  refused immediately (exit code `2`) without echoing the value so credentials never appear in
  process listings (`ps`) or shell history. Supply the local device password via
  `SHELLY_BENCH_PASSWORD`, non-TTY `--password-stdin`, or the hidden interactive TTY prompt.
  The hidden prompt rejects input over 128 UTF-8 bytes rather than truncating it.
- **Zero persistent credentials:** The harness runs Gaia's protected store inside a temporary
  mode `0700` scratch directory and removes it unconditionally in `finally`.
- **Guaranteed best-effort safe disarm:** On any failure, abort (`SIGINT` / `SIGTERM`), or
  interruption after mutation, the `finally` handler attempts verified stop through Gaia's service
  and falls back to direct `createShellyClient` disarm for every session-created `gaia*` job while
  preserving pre-existing disabled foreign jobs. Only a fresh identity match permits authenticated
  cleanup. OFF protection remains until the ON jobs are gone. Unresolved writes, changed ownership,
  unreadable journals, protection faults and contradictory power readings prevent verified disarm.
  A changed inventory or a failed deletion does not prevent attempts to retire other individually
  verified session ON jobs. Ambiguous jobs stay untouched.
  **Disconnect the test lamp immediately** if disarm fails. Inspect relay, schedules and timers
  locally. A momentary OFF reading cannot settle a delayed command. The private report retains
  the failure reason and inventory count when available, not the temporary credentials.
- **Unchanged product holds:** Shipping this harness does not establish physical BA-02
  qualification. `bulbOnly: true`, Local Auth Owner-only access, the four-load product release
  hold, and the live enclosure actuation hold remain active.

## Usage

### Inspect the plan (dry-run, zero network contact)

```sh
node tools/babylon/ba02-bench-harness/cli.js --dry-run
```

Add `--output-dir /path/to/private-0700-dir` to emit a dry-run JSON and Markdown plan, or `--json`
for structured stdout output.

### Run live bench qualification on an isolated test bulb

```sh
SHELLY_BENCH_PASSWORD='<local-device-password>' \
  node tools/babylon/ba02-bench-harness/cli.js \
    --apply \
    --confirm-isolated-test-bulb \
    --host 192.168.x.y \
    --timezone America/New_York \
    --regional-listing "UL/ETL 120V 15A label inspected" \
    --output-dir ~/.cache/ba02-bench-evidence
```

Alternatively, pipe the password over stdin (`--password-stdin`) from an interactive terminal
(interactive physical checkpoints automatically read from `/dev/tty`), or omit both in an
interactive terminal to enter the password via the hidden TTY prompt. Running `--apply` without a
controlling TTY requires `--skip-manual-checkpoints` and refuses to contact the plug otherwise.
Pass `--wrong-device-host <rfc1918-ipv4>` to exercise Check 9 against a second incompatible or
auth-disabled bench device (using a synthetic probe password, never the real plug's credential).

Passing `--skip-manual-checkpoints` runs only the automated checks and records skipped physical
checkpoints honestly as `skipped`, producing an overall `incomplete` verdict (never `pass`).

## Qualification checks

Start with the relay OFF, no countdown and no electrical anomaly. A failed prerequisite stops
further activation. After a failed actuation check the harness skips negative probes and starts
cleanup. A missing session journal or unanswered write prevents certification even if the relay
reads OFF. The silent interval must actually span the reported pair of edges in the
device timezone. Both cold-boot clock fields must be null; the diagnostic cannot write even if
time synchronizes during the check. Confirm restoration and wait for a synchronized readback.
If the cold-boot relay or diagnostics fail, disarm takes priority over restoring NTP. Restore the
bench clock service after verified cleanup, or after physically isolating the load if disarm fails.
For Check 6c, press once only while the isolated bulb is visibly lit and the verified prompt
is current. If it is dark or the window has expired, do not press. A skipped audit check is
reported as `not-run` (JSON `null`).

| # | Check ID | What it proves |
| --- | --- | --- |
| 1 | `device-identity-preflight` | Exact `S4PL-00116US` Gen4 identity, firmware capture (`ver`, `fw_id`), `auth_en: true`, `initial_state: "off"`, `auto_on: false`, `auto_off: false`, matching IANA timezone, synchronized clock, zero enabled foreign jobs, and snapshot of disabled foreign jobs. Fails closed before any write. |
| 2 | `schedule-sync-and-cutover` | Single-cycle (2 jobs, ON) and multi-cycle (4 jobs, OFF) schedule sync and readback through `createSmartPlugSyncService`, plus wire-level proof that old ON jobs are disabled, relay is set OFF, and new OFF jobs are enabled before any new ON job is enabled, with foreign jobs preserved. |
| 3 | `gaia-offline-autonomy` | Guided operator checkpoint displaying expected ON/OFF schedule times, requiring recorded observed ON and OFF switching times (`HH:MM`) while Gaia stays silent (`0` RPCs), followed by intact post-window readback. |
| 4 | `cold-boot-clock-fail-closed` | Operator power-cycle with NTP blocked proving relay boots OFF (`initial_state: "off"`) and `reconcileShelly` fails closed (`status: "pending"`, `reason: "clock-or-edge"`, `0` write RPCs) when `Sys.GetStatus` reports `time: null`. |
| 5 | `overnight-and-dst-transitions` | Representable overnight cycle spanning midnight synced and read back on the plug, plus `projectTargetSchedule` / `resolveScheduleWindow` verification refusing DST spring-forward non-existent and fall-back ambiguous wall times. |
| 6 | `manual-override-lifecycle` | Bounded Override ON with hardware `toggle_after` readback, explicit Cancel back to OFF, natural expiry back to OFF (`override_expired`), and physical-button shutoff detection (`external-override-interrupted`) without re-energizing. |
| 7 | `telemetry-and-audit-redaction` | Read-only electrical telemetry readback (`apower`, `voltage`, `temperature`, `errors: []`, no `power-while-off` anomaly) and strict redaction check over mode `0600` audit storage plus sanitized and local exports. |
| 8 | `offline-stop-reconnect-disarm` | Stop requested while plug is unreachable remains reserved (`stop_pending`), then after reconnect deletes all owned jobs, preserves disabled foreign jobs, and confirms relay OFF. |
| 9 | `negative-wrong-device-and-auth` | Mismatched device identity, bad credentials, and optional secondary wrong-device host fail closed with zero actuation RPCs and zero credential headers before identity verification. |

## Redacted evidence artifacts

Each run writes two mode `0600` files inside the caller-specified mode `0700` `--output-dir`
(refusing symlinks and group/world-accessible directories before contacting any plug):

- `ba02-qualification-report.json`: structured `ba02-bench-report.v1` record with model, firmware,
  regional listing input, timezone, per-check expected/observed results, disarm status, and verdict.
- `ba02-qualification-report.md`: tracker-ready Markdown summary for Project Babylon records.

Before writing either file, the redaction engine scrubs all IPv4/IPv6 addresses, MAC addresses (in
colon, hyphen, and bare 12-hex forms), serial numbers, Shelly device IDs, local paths, Digest auth
headers, and passwords, and runs a fail-closed canary leak check (`BA02_REDACTION_LEAK`).

## Automated test evidence

Focused Jest suites (`tests/babylon-ba02-bench-harness*.test.js`) exercise every CLI guard, all 9
checks, fault paths, `finally` disarm recovery, and canary redaction against deterministic local
loopback (`127.0.0.1`) mock Shelly Gen4 HTTP servers enforcing SHA-256 Digest authentication.
Automated tests never contact a live LAN device and are not physical BA-02 qualification evidence.
