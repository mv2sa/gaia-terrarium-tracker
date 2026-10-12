# Camera uploads troubleshooting

## Symptom

- No new snapshots appear in the dashboard.
- Camera uploaded files but the app did not analyze them.
- Catch-up did not process expected frames.
- Uploads stop at the same time each day.

## Likely causes

- Camera schedule ended for the day.
- FTP/SFTP/local copy service is stopped.
- Files are not under the configured upload root as `TIMELAPSE_DIR/YYYY/MM/DD/` from the app runtime view.
- Docker is mounting a different `TIMELAPSE_HOST_DIR` than the folder where the camera writes.
- Files are `.jpeg` instead of `.jpg` for paths that only scan `.jpg`.
- Filename prefix case does not match the configured `camera_prefix` for catch-up/backfill.
- Setup reports `CAMERA_PREFIX_REQUIRED` because multiple camera-capable terrariums exist and
  at least one has no unique `camera_prefix`.
- File mtimes were rewritten during copy/restore.

## Checks

**Run this on:** camera/FTP host or Docker host, depending on where frames land.

Check the FTP service if using `vsftpd`:

```bash
systemctl status vsftpd --no-pager
```

```bash
ss -tulpn | grep :21
```

Review recent FTP logs after redacting host/IP/camera identifiers:

```bash
grep "OK UPLOAD" /var/log/vsftpd.log | tail -n 50
```

```bash
grep -i -E "fail|error|refused" /var/log/vsftpd.log | tail -n 50
```

Count today's `.jpg` files without listing private filenames:

```bash
find "<TIMELAPSE_DIR>/$(date +%Y)/$(date +%m)/$(date +%d)" -maxdepth 1 -type f -name '*.jpg' | wc -l
```

For Docker, verify the app can see the mounted upload root without printing private paths:

```bash
docker compose exec app sh -lc 'test -r "${TIMELAPSE_DIR:-/data/timelapse}" && echo "runtime timelapse readable" || echo "runtime timelapse not readable"'
```

Then compare your redacted `docker compose config` volume mapping with the camera/FTP target: the host-side target must be `TIMELAPSE_HOST_DIR`, mounted to `TIMELAPSE_DIR` in the container.

Check schedule false alarms: if the last upload time matches the camera's configured end time and no later connection attempts exist, the camera may simply be sleeping on schedule.

## Fixes

- Configure camera snapshots to write `.jpg` files into the host folder mounted as `TIMELAPSE_DIR/YYYY/MM/DD/` in the app container.
- Set `TIMELAPSE_HOST_DIR` explicitly for existing upload folders; do not depend on old repo `timelapse/` folders or unconfigured fallback media roots.
- Use filenames containing a `YYYYMMDDHHMMSS` timestamp token for time-of-day filtered timelapse renders.
- Preserve filesystem mtimes when copying/restoring camera-folder frames.
- For multi-camera setups, set `camera_prefix` to the exact case emitted by the camera filenames until catch-up/backfill prefix matching is unified.
- A single camera-capable terrarium can use the legacy prefix-less fallback. Configure unique
  prefixes before enabling another camera; ambiguous frames are intentionally not assigned.
- Recover missing frames by restoring the original `.jpg` files into the watched
  `TIMELAPSE_DIR/YYYY/MM/DD/` folders with their filesystem mtimes preserved, or by configuring the
  camera to emit frames again; the retained ingestion and thumbnail paths operate on whatever frames
  are present. (The former manual catch-up routes and standalone scripts were retired.)

## Historical cleanup record

> **Historical (ME-04 / EX-01).** Historical notes-side scripts (`scripts/analyze_enclosure.py`,
> `scripts/daily_report.py`, `scripts/test_report_flow.py`, `scripts/populate_test_data.py`,
> `scripts/vision_test.py`) and manual catch-up recovery paths (`POST /api/catch-up`, `catch_up.js`)
> were retired when the computer-vision runtime (Project Mind Eye) and extra complexity (Project Ecdysis) were removed. Timelapse generation
> and frame ingestion are handled by repository services (`lib/services/timelapse.js`);
> missing frames are recovered by placing original `.jpg` files into the watched `TIMELAPSE_DIR`
> folder with preserved mtimes.

## Escalation bundle

- `service_status`: FTP/SFTP/copy service status.
- `recent_logs`: redacted recent FTP/copy errors.
- `config_snapshot`: redacted camera schedule and target folder shape.
- `last_error`: app/camera/copy error category.
- `timestamps`: last successful frame and first missing window.
- `attempted_fixes`: schedule, prefix, folder, or catch-up changes tried.

Do not share raw photos, full filenames, camera credentials, LAN IPs, or full recursive listings.

## See also

- [Hardware camera contract](../hardware/camera.md)
- [Install guide](../install.md)

_Source: README camera notes, repository timelapse paths, and the
timelapse service filename timestamp parsing._
