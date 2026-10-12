# Docker/app troubleshooting

## Symptom

- App will not start.
- App restarts repeatedly.
- Browser cannot reach the configured port.
- Rebuild did not apply changes.
- Large media/timelapse transfers stall over private overlay networking.

## Likely causes

- Container is stopped or restarting.
- Port conflict or wrong `PORT`.
- Missing `.env` values or invalid bind mounts.
- Data directories are unwritable.
- Docker network MTU changed from the known-good `1280`.
- An auto-loaded, gitignored `docker-compose.override.yml` sets a runtime `user:` that does not own the data directories.

## Checks

**Run this on:** Docker host.

```bash
docker compose ps
```

```bash
docker logs terrarium-monitor --tail 200
```

```bash
docker compose config
```

```bash
df -h
```

Check the published port:

```bash
curl -I http://localhost:<PORT>/
```

## Fixes

Rebuild after code/config changes:

```bash
npm run deploy:app
```

This preflights the rendered app environment before replacing the running container. Deploy the
shared `terrarium-monitor` only from the canonical configured checkout; use a distinct Compose
project name, container name, and port for disposable worktree testing.

Restart without rebuilding:

```bash
docker compose restart app
```

Stop the service:

```bash
docker compose down
```

If media transfers stall, verify `docker-compose.yml` still includes:

```yaml
com.docker.network.driver.mtu: "1280"
```

Do not remove the MTU setting unless your private network path has been tested.

### Internal (registry) deployment restarts repeatedly

An internal installation must deploy with the preflight and both Compose files:

```bash
npm run check:compose-env -- --compose-file docker-compose.yml --compose-file docker-compose.internal.yml
docker compose -f docker-compose.yml -f docker-compose.internal.yml up -d --no-build app
```

A bare `docker compose up -d` auto-loads a local, gitignored `docker-compose.override.yml` that can
force `user: "1000:1000"`. That user cannot read uid-10001-owned data such as `terrariums.json`, so
the container restarts in a loop and the logs may show only `[runtime] shutdown failed` with no
underlying error. The real cause is swallowed; recover it by running the entrypoint in a one-off
container, or by checking whether `BACKUP_EXPORT_STAGING_DIR`, `BACKUP_RESTORE_STAGING_DIR`, and
`TMPDIR` are set — the tracked `docker-compose.internal.yml` sets all three (the untracked override
sets the backup staging dirs too, but not `TMPDIR`).

`npm run deploy:app` (`npm run check:compose-env && docker compose up -d --build`) is for
checkout/development installs. It also auto-loads the override, so it is **not** the internal
deployment command.

### Tailscale HTTPS or reverse-proxy issues

If you front the app with `tailscale serve` or a reverse proxy:

- **Tailscale Serve fails with a certificate error:** Verify that **HTTPS Certificates** is enabled
  in your Tailscale admin console (under DNS settings); Tailscale Serve requires this to issue certificates.
- **Client IP or protocol headers are wrong (`req.ip` / `req.protocol`):** Because the app runs in a
  bridge-network Docker container, connections from host-level `tailscale serve` arrive from the
  **Docker bridge gateway** (e.g. `172.17.0.1`), not loopback. Setting `TRUST_PROXY=loopback` matches nothing,
  so Express ignores `X-Forwarded-For` and `X-Forwarded-Proto`. Run `docker network inspect <project>_default`
  to find the gateway address, set `TRUST_PROXY=<gateway-ip>` in `.env`, and restart.
  _Security note:_ Trusting the bridge gateway IP is safe only when the published container port is not directly
  reachable by untrusted LAN clients (which also arrive via that gateway). For a safer setup, bind the published
  port on the host to `127.0.0.1:3003:3003` in a `docker-compose.override.yml`.
- **Sign-ins fail over plain LAN HTTP:** Check `LOCAL_AUTH_COOKIE_SECURE` in `.env`. If set to `1`, the
  browser rejects the session cookie over unencrypted HTTP. Keep it `0` while LAN HTTP access coexists with
  Tailscale HTTPS (note the trade-off: `0` means session cookies lack the `Secure` flag even over HTTPS).
- **Tailscale HTTPS URL returns 502 or connection refused:** Run `tailscale serve status` on the host to
  confirm the forward points to `http://127.0.0.1:3003`, and verify the app container is running
  (`docker compose ps`).

## Escalation bundle

- `service_status`: redacted `docker compose ps`.
- `recent_logs`: last 200 app log lines after removing paths, names, tokens, hostnames, and IPs.
- `config_snapshot`: redacted `docker compose config`.
- `last_error`: first repeated startup/restart error.
- `timestamps`: when the app last worked and when it failed.
- `attempted_fixes`: rebuild/restart/mount changes tried.

## See also

- [Install guide](../install.md)
- [Storage/data paths](storage-data-paths.md)

_Source: `docker-compose.yml`, `Dockerfile`, `server.js`._
