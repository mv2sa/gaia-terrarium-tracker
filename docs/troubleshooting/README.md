# Troubleshooting

Use these runbooks to diagnose the core homelab subsystems without exposing private animal records, credentials, photos, hostnames, or raw paths.

| Symptom | Runbook |
| --- | --- |
| App will not start, restarts, or port is unreachable | [Docker/app](docker-app.md) |
| Camera frames stopped appearing | [Camera uploads](camera-uploads.md) |
| `PI_OFFLINE`, stale sensors, missing probes, or assignment issues | [Sensor hub](pi-sensors.md) |
| Terrarium appears missing, writes fail, disk full, or restored data is confusing | [Storage/data paths](storage-data-paths.md) |

## Placeholder and redaction legend

| Real value | Placeholder |
| --- | --- |
| Linux username/home path | `<USER>` / `/home/<USER>/...` |
| Tailscale IP | `<PI_TAILSCALE_IP>` |
| LAN IP | `<LAN_IP>` |
| Hostname | `<HOST_HOSTNAME>` / `<PI_HOSTNAME>` |
| Terrarium id/name | `<terrarium-id>` |
| Resident name | `<resident-name>` |
| Camera file/path | `<camera-file>.jpg` / `<ftp-upload-path>` |
| Credential file contents | never paste; report existence/mtime only |

## Command safety

- Safe by default: `docker compose ps`, `df -h`, aggregate counts, status endpoints that do not expose secrets.
- Safe after redaction: recent logs, `docker compose config`, `journalctl`, FTP logs, endpoint responses containing terrarium ids or paths.
- Never share raw: `.env`, credential files (including any leftover from retired AI providers), setup tokens, photos, observation JSONL lines, daily report JSON bodies, full recursive listings, full `env`, or full Tailscale status.

## Escalation bundle fields

When asking for help, share only redacted, relevant summaries:

- `service_status`
- `recent_logs`
- `config_snapshot`
- `last_error`
- `timestamps`
- `attempted_fixes`

Settings → Support & Diagnostics can download a local, redacted diagnostics bundle (nothing is uploaded automatically); its redaction contract is in [Safety and confidence language](../safety-confidence.md). Otherwise collect the fields above manually and redact first.
