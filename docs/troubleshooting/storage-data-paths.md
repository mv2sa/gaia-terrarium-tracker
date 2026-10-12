# Storage/data paths troubleshooting

## Symptom

- A terrarium appears missing.
- Data looks empty after a Compose/config change.
- Preserved terrarium data unexpectedly reappears or does not reattach.
- Photos/reports/sensors fail to save.
- Disk full or permission errors appear.

## Likely causes

- `NOTES_HOST_DIR` or `NOTES_DIR` changed.
- `TIMELAPSE_HOST_DIR` or `TIMELAPSE_DIR` changed, or they no longer describe the same Docker mount.
- `terrariums.json` is missing, invalid, or points to different ids.
- Container user cannot write mounted folders.
- Disk is full.
- A preserved terrarium was restored by re-creating the same display name.

## Checks

**Run this on:** Docker host.

```bash
docker compose config
```

```bash
df -h
```

Check aggregate directory presence without dumping private records:

```bash
test -f "<NOTES_HOST_DIR>/terrariums.json" && echo "registry present" || echo "registry missing"
```

```bash
find "<NOTES_HOST_DIR>" -maxdepth 2 -type d | wc -l
```

Check container write access:

```bash
docker compose exec app sh -lc 'test -w "${NOTES_DIR:-/data/notes}" && echo "notes writable" || echo "notes not writable"'
```

```bash
docker compose exec app sh -lc 'test -w "${TIMELAPSE_DIR:-/data/timelapse}" && echo "timelapse writable" || echo "timelapse not writable"'
```

For camera uploads, `TIMELAPSE_HOST_DIR` is the host-side folder where the camera/FTP/SFTP job writes. `TIMELAPSE_DIR` is the runtime folder inside the app container. Check both sides without sharing private paths: the Compose volume should map the host upload root to the runtime path, and Setup Validation should report that camera frame storage is readable.

## Fixes

- Restore the previous `NOTES_HOST_DIR`/`TIMELAPSE_HOST_DIR` mounts if a config change made the app look empty.
- Keep existing installs pointed at their original data paths until a planned migration.
- Keep `TIMELAPSE_DIR` aligned with the container mount target; changing only the runtime path can make the app read an empty or stale folder.
- Fix host directory ownership/permissions so the container can write.
- Free disk space or move data to a larger volume before writing more photos/reports.
- Re-create a preserved terrarium with the same display name only when you intentionally want to reattach preserved data.

Avoid:

- `rm -rf` commands in troubleshooting.
- direct JSONL edits.
- direct SQLite deletes.
- sharing raw observation lines, care sheets, photos, or full recursive listings.

## Escalation bundle

- `service_status`: app/container running state.
- `recent_logs`: redacted write/path errors.
- `config_snapshot`: redacted Compose volume mapping.
- `last_error`: `ENOSPC`, `EACCES`, missing registry, parse failure, or path mismatch.
- `timestamps`: last known good data view and first empty/missing view.
- `attempted_fixes`: mount, permission, disk, or re-create actions tried.

## See also

- [Install guide](../install.md)
- [Docker/app](docker-app.md)

_Source: README data mapping, `server.js` registry/manifest/restore-by-recreate behavior._
