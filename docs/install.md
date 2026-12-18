# Install guide

This guide covers Docker Compose and a [native Linux manual-only install](#native-linux-manual-only-install).
Camera and external sensors are optional. Deterministic Reports need no AI
provider or credentials. Optional Keeper AI is off by default. To use it, choose Google or OpenAI,
pass the report test, then explicitly enable Keeper AI. Gaia never switches providers automatically.

## Prerequisites

- Docker Engine with the Docker Compose v2 plugin, version 2.24.0 or later.
- Node.js 22 and npm on the host for the `npm run deploy:app` preflight and startup helper. You do
  not need `npm install` on the host for this Compose path; the image build installs its own runtime
  dependencies. The separate [controlled test toolset](agent/validation-evidence.md) uses Node
  22.22.1; that tested version is not a separate install minimum.
- Python 3 at `/usr/bin/python3` on the host (standard library only; no pip packages required) so
  Compose preflight can verify that private `0700` host bind mounts carry no POSIX access or
  default ACLs.
- A fresh checkout on a disposable Linux Docker host or VM, with a non-root user able to use Docker.
  Image building requires network access to public image and package sources.
- A browser on the same trusted LAN/Tailscale/private network.

The default port is published on host interfaces, not just loopback. Use a trusted private network
and firewall; do not expose the app directly to the public internet. Docker access grants powerful
host privileges. Use LAN-only access, Tailscale, or a reverse proxy you control.

## Quick start

For a first-install rehearsal, use a disposable Docker host or VM with no existing Gaia app. The
default container name and development image tag are shared on the same Docker engine: a new
checkout or Compose project name alone does not isolate an existing installation. Keep the host on
a trusted private network. Do not copy an existing installation's `.env`, mounts, or data.

Use the normal checkout umask of `022` so the non-root app can read the source files copied into
the image. Use `077` only for private configuration and data creation as shown below.

Copy the example only if the checkout has no `.env` yet:

```bash
(umask 077; cp -n .env.example .env)
```

Edit `.env` and review at least:

| Setting | Default | What to do |
| --- | --- | --- |
| `PORT` | `3003` | A single port number, not a range. Change only if another local service already uses the port. |
| `TERRARIUM_HOST_BIND` | unset | Set to `127.0.0.1` for a Tailscale-only install. Leave unset for trusted LAN access. |
| `TZ` | `Etc/UTC` | Set to your local timezone, for example `America/New_York`. |
| `TERRARIUM_UID` / `TERRARIUM_GID` | `0` / `0` | For this disposable Linux rehearsal, set your numeric IDs from `id -u` and `id -g` and set both staging paths below. Matching the host IDs alone is insufficient. |
| `NOTES_HOST_DIR` | `./data/notes` | Keep project-local for a first install. |
| `DEMO_NOTES_HOST_DIR` | `./data/demo-notes` | Keep the Arcadia demo's per-session synthetic workspaces separate from real notes. |
| `TIMELAPSE_HOST_DIR` | `./data/timelapse` | Host-side camera upload root. Keep project-local for a first install, or set it to the existing folder where your camera or external upload job writes frames. |
| `TIMELAPSE_DIR` | `/data/timelapse` | In-container runtime path read by the app. Keep this matched to the Compose volume target unless you intentionally change both sides. |
| `BACKUP_RETENTION_AUDIT_HOST_DIR` | `./data/backup-retention-audit` | Pre-create this private directory for the configured runtime user as described below. |
| `BACKUP_SCHEDULE_STATE_HOST_DIR` | `./data/backup-scheduler-state` | Pre-create this private directory for the configured runtime user as described below. |
| `MEDIA_QUALITY_CACHE_HOST_DIR` | `./data/media-quality-cache` | Pre-create this private directory for the configured runtime user as described below. |
| `PI_API_URL` | blank | Legacy-named URL for a running external sensor-hub API. |

Keep the development image settings, leave `PI_API_URL` and SMTP credentials blank, and do not
configure camera, sensor, or AI provider access.
Local Auth generates its setup token under `NOTES_DIR`; create the Owner password in the browser,
not in `.env`.

In this fresh, disposable development container, the default backup staging directories are
image-owned, not owned by your host UID. Set both paths in `.env` so the app can create its own
private directories under the container's writable `/tmp`:

```dotenv
BACKUP_EXPORT_STAGING_DIR=/tmp/gaia-rehearsal-backup-export
BACKUP_RESTORE_STAGING_DIR=/tmp/gaia-rehearsal-backup-restore
```

These are separate **container** paths, not host directories or new mounts. Keep them outside
the notes and other data mounts. The app creates them with private permissions; recreating the
container can discard staged jobs. Use this recipe only for synthetic data in the disposable
rehearsal, not for durable backup/restore jobs or an existing installation.

With the default project-local paths and your user's IDs configured, create the private bind
directories from the fresh checkout:

```bash
(umask 077; mkdir -p data/notes data/resident-profile-authority data/demo-notes \
  data/timelapse data/generated-timelapse data/sensor-authority \
  data/evergreen-installation-state data/backup-retention-audit \
  data/backup-scheduler-state data/media-quality-cache)
```

The `data/` parent and all ten roots must be canonical, private directories with mode `0700`,
owned by the same non-root host and configured runtime IDs, with no POSIX ACLs on the private cache,
retention audit, or scheduler state directories. The ten roots must be distinct and
empty, including the [backup retention audit directory](#backup-retention-audit-directory),
the [backup scheduler state directory](#backup-scheduler-state-directory), and the
[timelapse quality cache](#timelapse-quality-cache). Check ownership and mode
against `id -u` and `id -g`; `mkdir -p` does not fix pre-existing directories. Stop if any root
is not suitable rather than changing another installation's files. This recipe assumes no
user-namespace remapping; other Docker ownership mappings need separate host-specific preparation.

For this fresh default development checkout only, confirm the actual Compose binds are the expected
default roots. From the configuration check through the first start, maintain exclusive custody:
no other writers, services, or Compose overrides. Then run, as the unprivileged host user:

```bash
npm run check:compose-env &&
node scripts/initialize-source-install-marker.js --apply &&
npm run deploy:app
```

The first command is a read-only configuration preflight; it renders and validates without starting
a service. The second is a one-time write, creating
`./data/evergreen-installation-state/app-data-format.json` with mode `0600`, format 2, and
`fresh_source_install` provenance. The standard `deploy:app` command runs the guard again before
building and starting the app. The guard checks the local `.env`, development image policy, and
cache bind. If `PI_API_URL` is configured, it must appear unchanged in the rendered app environment.
Passing preflight alone does not prove a successful install.

Never use the initializer to repair existing data or after an interruption. On a collision, unknown
state, or partial operation, stop; there is no automatic recovery and the marker must not be replaced
manually. This does not change rollback, restore, or migration rules, and does not promise that an
older image can read the new provenance.

Open `http://localhost:3003` or `http://<host-lan-name>:3003`. On a fresh install, create the first
Owner account using the setup token under `NOTES_DIR`, then follow the terrarium setup wizard.
Sensor telemetry and camera ingestion can be configured later. The app presents raw photos, manual
records, sensor evidence and [deterministic Reports](features/reports-workspace.md). The old automated
image-analysis, report and care-generation pipelines are retired. Optional
[Keeper AI report review](features/keeper-ai-review.md) does not search the web. Caretaker notes,
saved care sheets, general instructions, and similar note fields require opt-in; other selected
fields, such as resident origin, can still contain text that is sent with limited redaction.
After enabling Keeper AI, the Owner can separately qualify [care tools with provider-native
search](features/keeper-ai-care-profiles.md). Each care send requires consent. Gaia supports
monitoring, not veterinary advice. See [what is sent](beta-privacy-notice.md#optional-keeper-ai-what-leaves-this-installation).

### Synthetic manual-only rehearsal

This is a procedure to run, not a claim of a new successful rehearsal. Use only invented data and
local throwaway account values; do not copy real records, credentials or photos. Do not use Arcadia,
hardware, email, AI review, or external integrations for this check.
For a scheduled rehearsal, record `node --version`, `npm --version`, `docker version` and
`docker compose version` with the outcome; these commands do not themselves prove an install.
Use a browser in the same time zone as the installation (`TZ` in `.env`, `Etc/UTC` by default).

1. Confirm `http://localhost:3003/api/version` responds. At first visit, read the locally generated
   token using the [Local Auth command](#local-auth-setup-token). Enter **Setup token**, **Admin
   username**, **Email** (for example `keeper@example.com`), **Password** (at least 12 characters)
   and **Confirm password**. Select **Continue**. Keep the password and token private.
2. In **Welcome — Set Up Your First Terrarium**, enter `Synthetic enclosure` for **Terrarium
   Name**, leave **Has camera (image history & timelapse)** and **Has sensors (climate telemetry)**
   off, and select **Next**. Keep **This enclosure has an active resident** on. Enter `Synthetic
   species` for **Resident Species** and `Synthetic resident` for **Resident Name**, then select **Next**.
   Leave the optional care sheet empty and select **Create Terrarium**.
3. After creation, record the installation's calendar date: run `TZ=Etc/UTC date +%F` on the host,
   substituting your configured `TZ` if different. Confirm the synthetic enclosure is selected in the header.
   In **Timeline**, choose that date in the shared day picker and open **Caretaker Log**.
   Select `Synthetic resident` under **Note for**, enter `Synthetic resident rehearsal note`, and
   select **Save Note**. Confirm **Note saved for Synthetic resident.** and that the log closes.
   Refresh, check the enclosure and date, then reopen
   **Caretaker Log** and reselect the resident to verify the exact saved text. Select **Close**.
4. Reopen **Caretaker Log** for the same date, select **Enclosure** under **Note for**, and save
   `Synthetic general rehearsal note` with **Save Note**. Confirm **Caretaker note saved.** and
   that the log closes. Refresh, verify the enclosure and date, then reopen the log with **Enclosure**
   selected and verify the exact general note. Select **Close** before opening **Reports**.
5. Open **Reports**, confirm the selected enclosure, keep **Notes** selected under **Include
   sections**, and choose **Custom date range** under **Timeframe**. Set **Start date** and **End date**
   to the date used for both notes. Select **Generate report** and wait for the saved report, up to
   the 20-minute client deadline. Refresh and use **Reload saved report** if needed; confirm the
   saved result returns without generating again. Select **Download Markdown
   (.md)**, open the downloaded file locally, and verify it is nonempty, identifies the synthetic
   enclosure and the selected date and time zone, and contains `Synthetic general rehearsal note`
   under caretaker logs. Reports include general caretaker notes, not resident notes; verify the latter
   separately as above. A version response, empty report or download prompt alone is not proof.
6. After the preceding steps succeed, restart the owned app once with `docker compose restart app`.
   Confirm `/api/version` responds again. Sign in from a fresh session and verify both exact note
   texts on the same date. Reload the saved report without another **Generate report** click,
   download its Markdown, and compare it byte-for-byte with the previously downloaded file.
7. If any step fails or exceeds its deadline, record the failure without claiming success or
   automatically retrying generation. When finished, from this same disposable checkout run
   `docker compose down`. Delete only the
   synthetic checkout's `.env`, its `data/` directories, and the downloaded synthetic report after
   checking their identity and ownership. Do not delete an existing installation's files or prune
   shared Docker state. Container `/tmp` staging is disposable; no durable backup is implied.

## Native Linux manual-only install

Use a fresh source checkout on Linux with Node.js 22, npm, Bash, and a dedicated unprivileged
Linux account. npm needs network access to install the locked production dependencies. If npm
builds a native dependency from source, install Python 3, make, and a C++ toolchain. The manual
workflow below needs neither Docker nor the optional camera, sensor, and image-processing tools.

From the source checkout, install the runtime dependencies:

```bash
HUSKY=0 npm ci --omit=dev
```

Create a fresh private state tree and a separate configuration file. Stop if either path already
exists. Use the same account to initialize and run Gaia, with exclusive access to these directories
through first startup. The initializer requires each root and the state parent to be canonical,
distinct, mode `0700`, and owned by the running user and group. Each root must be empty. Choose a
state location under directories owned by the running user or root and protected from group and
other writes.

```bash
gaia_state=$(realpath -m -- "$HOME/.local/share/gaia-terrarium")
gaia_config="$HOME/.config/gaia-terrarium.env"
(
  umask 077
  set -C
  test ! -e "$gaia_config" && test ! -L "$gaia_config" &&
    mkdir -p -- "$(dirname -- "$gaia_state")" "$(dirname -- "$gaia_config")" &&
    mkdir -- "$gaia_state" &&
    cd "$gaia_state" &&
    mkdir notes resident-profile-authority demo-notes timelapse sensor-authority \
      evergreen-installation-state media-quality-cache backup-export-staging \
      backup-restore-staging upload-staging tmp &&
    cat > "$gaia_config" <<EOF
NODE_ENV=production
TZ=Etc/UTC
PORT=3003
BIND_HOST=127.0.0.1
PI_API_URL=
NOTES_DIR="$gaia_state/notes"
RESIDENT_PROFILE_AUTHORITY_DIR="$gaia_state/resident-profile-authority"
DEMO_NOTES_DIR="$gaia_state/demo-notes"
TIMELAPSE_DIR="$gaia_state/timelapse"
SENSOR_AUTHORITY_DIR="$gaia_state/sensor-authority"
EVERGREEN_INSTALLATION_STATE_DIR="$gaia_state/evergreen-installation-state"
MEDIA_QUALITY_CACHE_DIR="$gaia_state/media-quality-cache"
BACKUP_EXPORT_STAGING_DIR="$gaia_state/backup-export-staging"
BACKUP_RESTORE_STAGING_DIR="$gaia_state/backup-restore-staging"
UPLOAD_STAGING_DIR="$gaia_state/upload-staging"
TMPDIR="$gaia_state/tmp"
EOF
)
```

From the checkout, initialize once and then start Gaia. These commands use the same configuration
file and a clean environment so existing shell exports cannot redirect storage or enable integrations.

```bash
gaia_config="$HOME/.config/gaia-terrarium.env"
env -i PATH="$PATH" HOME="$HOME" node --env-file="$gaia_config" \
  scripts/initialize-source-install-marker.js --native --apply &&
  (umask 077; env -i PATH="$PATH" HOME="$HOME" node --env-file="$gaia_config" server.js)
```

The initializer writes `evergreen-installation-state/app-data-format.json` with mode `0600` and
format-2 fresh-install provenance. A refusal means stop and inspect the installation paths. Never
use this command to repair or replace a marker or initialize populated state.

### Native first Owner setup

On the Gaia host, open `http://127.0.0.1:3003`. When the setup screen prompts for the token, read it
from a private, unrecorded terminal. The command writes directly to your terminal so it stays out
of redirected output and service logs.

```bash
cat -- "$HOME/.local/share/gaia-terrarium/notes/setup-token.txt" > /dev/tty
```

Create the Owner account with an email, username, and a password of at least 12 characters.
Create an enclosure with **Has camera** and **Has sensors** off. Stop Gaia with Ctrl+C and restart
with only the foreground command below. Sign in and confirm the enclosure still appears.

```bash
gaia_config="$HOME/.config/gaia-terrarium.env"
(umask 077; env -i PATH="$PATH" HOME="$HOME" node --env-file="$gaia_config" server.js)
```

### Native Tailscale Serve (optional)

`BIND_HOST` accepts an IPv4 or IPv6 address. If unset or empty, Gaia uses Node's default wildcard
listener. Restored instances always bind to IPv4 loopback. Compose host publication uses
`TERRARIUM_HOST_BIND`.

Keep `BIND_HOST=127.0.0.1` in the native configuration file. Add `TRUST_PROXY=loopback` and
`LOCAL_AUTH_COOKIE_SECURE=1`, then restart Gaia. Enable HTTPS certificates for the tailnet and
forward the private HTTPS endpoint to Gaia. [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve)

```bash
tailscale serve --bg --https=3443 http://127.0.0.1:3003
ss -ltn 'sport = :3003'
```

Confirm that Gaia's local listener is only `127.0.0.1:3003`. Sign in from a tailnet device at
`https://<host>.<tailnet>.ts.net:3443` using the URL printed by Tailscale Serve.

## Data locations

The default Compose setup stores private app data in gitignored project-local folders:

| Host path | Container path | Purpose |
| --- | --- | --- |
| `./data/notes` | `/data/notes` | Registry, manifests, caretaker notes, historical observations/reports, uploads, resident reference photos, sensor mirrors. |
| `./data/resident-profile-authority` | `/data/resident-profile-authority` | Optional archived-resident stories and factual highlights. Separate from normal v1 Backup/Restore scope. |
| `./data/demo-notes` | `/data/demo-notes` | Isolated, resettable Arcadia session workspaces. Never point this at the real notes directory. |
| `./data/timelapse` | `/data/timelapse` | Original camera frames read by history and timelapse. The left side is `TIMELAPSE_HOST_DIR`; the right side is `TIMELAPSE_DIR`. |
| `./data/generated-timelapse` | `/app/public/timelapse` | Generated MP4 timelapse files. |
| `./data/backup-retention-audit` | `/data/backup-retention-audit` | Durable backup retention apply audit ledger (private, outside Backup/Restore). |
| `./data/backup-scheduler-state` | `/data/backup-scheduler-state` | Durable backup scheduler lineage and retention fence root (private, outside Backup/Restore). |
| `./data/media-quality-cache` | `/data/media-quality-cache` | Reusable timelapse quality measurements (derived, outside Backup/Restore). |

The repository ignores `./data/` and `.env` so real animal records, photos, reports, and secrets are not committed or copied into Docker images by the default flow.

Before a non-root Docker deployment, pre-create every bind source—including
`RESIDENT_PROFILE_AUTHORITY_HOST_DIR`—with ownership matching `TERRARIUM_UID:TERRARIUM_GID`.
Directories newly created by that host user in the rehearsal above need no `chown` or root action.
For an existing or custom deployment, arrange ownership separately without changing another
installation's files. If custom host
or container paths are used, the profile-authority root must not equal, contain, or sit inside any
notes, demo, camera, generated-media, sensor-authority, upload, replay, report, export, or restore
staging root. Mixed absolute and relative host paths require
`RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR` set to the absolute Compose checkout directory.

Backup/checklist flows use each terrarium's camera/sensor capability flags as scope. Camera artifacts and generated timelapses are included only when camera is enabled; per-terrarium sensor cache is included only when sensors are enabled. Setup Validation treats enabled hardware as needing evidence: a recent matching camera frame within 24 hours and a recent cached sensor reading within 30 minutes, with Retest available for live sensor-hub checks. Live sensor-hub service state, credentials, setup tokens, and auth state remain out of backup scope.

Backup/Restore implementation rules live in [Backup and restore semantics](backup-restore-semantics.md).

### Backup retention audit directory

Before starting with the new Compose layout, create `BACKUP_RETENTION_AUDIT_HOST_DIR` (default
`./data/backup-retention-audit`) with mode `0700`, owned by `TERRARIUM_UID:TERRARIUM_GID`
(`10001:10001` for the internal profile), and with no POSIX access or default ACLs. Compose does not
create it automatically (`create_host_path: false`). Use a canonical, dedicated directory; it must
not overlap any other mount, the camera archive, public files, notes, backup staging, or authority
data. Native deployments can select a dedicated absolute path with `BACKUP_RETENTION_AUDIT_DIR`.

On an existing guarded deployment, adding the audit bind is a topology change, not an image-only
update. Provision the empty private `0700` `10001:10001` host directory and authorize a same-image
baseline with the new bind before running the normal image-only release.

### Backup scheduler state directory

Before starting with the new Compose layout, create `BACKUP_SCHEDULE_STATE_HOST_DIR` (default
`./data/backup-scheduler-state`) with mode `0700`, owned by `TERRARIUM_UID:TERRARIUM_GID`
(`10001:10001` for the internal profile), and with no POSIX access or default ACLs. Compose does not
create it automatically (`create_host_path: false`). Retention apply fences this root even while
`BW-C10` scheduling is disabled, and enabling `BW-C10` persists schedule journals and reconciliation
lineage across container replacement. Use a canonical, dedicated directory that does not overlap any
other mount or data root. Native deployments can select a dedicated absolute path with
`BACKUP_SCHEDULE_STATE_DIR`.

On an existing guarded deployment, adding the scheduler state bind is a topology change, not an
image-only update. Regardless of `NOTES_DIR` or whether `BW-C10` scheduling is currently enabled,
check for any prior `BW-C10` schedule state (under `/data/backup-scheduler-state`, a prior
`BACKUP_SCHEDULE_STATE_DIR` override, or a previous container/mount). Because
`.backup-schedule-journal.json` is bound to its directory's `(dev, ino, uid, mode)` `rootIdentity`,
copying the file into a newly created directory invalidates that binding and causes scheduler and
retention readers to fail closed. Stop scheduled runs and either retain and bind-mount the original
scheduler state directory directly as `BACKUP_SCHEDULE_STATE_HOST_DIR` (preserving its directory
device, inode, `0700`/`0600` ownership, and ACL-free permissions) or explicitly reconcile all
interrupted cycles and latest verified recovery-pair pins before switching to a new directory.
Remove or update any legacy `BACKUP_SCHEDULE_STATE_DIR` override in `.env`, and when
`BACKUP_SCHEDULE_STATE_HOST_DIR` does not yet hold a validated root-bound
`.backup-schedule-journal.json` (or when moving away from a non-`/data` `NOTES_DIR` sibling state
path), set `BACKUP_SCHEDULE_STATE_MIGRATION_ACKNOWLEDGED=1` in `.env` before starting Compose or
authorizing a same-image baseline. Fresh installs initialized via
`scripts/initialize-source-install-marker.js --apply` record validated initial scheduler lineage
automatically. Compose preserves any explicit `BACKUP_SCHEDULE_STATE_DIR` from `.env`, and
preflight refuses to switch an existing installation without validated lineage or acknowledgment.

### Timelapse quality cache

Before starting with the new Compose layout, create `MEDIA_QUALITY_CACHE_HOST_DIR` with mode
`0700`, owned by `TERRARIUM_UID:TERRARIUM_GID` (`10001:10001` for the internal profile). Compose
does not create it. Use a canonical, dedicated directory; it must not overlap any other mount,
the camera archive, public files, notes, backup staging, or authority data. Mount the directory,
not the SQLite file: the database and any WAL/SHM files must stay together. Native deployments
can select their own dedicated absolute path with `MEDIA_QUALITY_CACHE_DIR`.

On an existing guarded deployment, adding the cache bind is a topology change, not an image-only
update. Authorize and verify a same-image baseline with the new bind before the normal image-only
release. To preserve compatible evaluations, capture a coherent SQLite snapshot from the current
cache **before** replacing the old container. Use SQLite's backup API or copy the database and
associated WAL from a quiesced instance; do not copy only the main file from a live WAL database.
Install the verified snapshot only into an empty cache destination, with app ownership and `0600`
files. Never overwrite another installation's cache. Source photos and keeper records do not move.
If the old cache is gone or a photo's identity or measurement profile changed, it must be evaluated
again. On image rollback, keep the same bind and retain a separate pre-rollback snapshot if the old
image's age-pruning behavior could discard older rows.

## Optional capabilities

### Sentry observability

Sentry Cloud or a Sentry-compatible DSN is optional and disabled by default. A blank or unset
`SENTRY_DSN` disables backend telemetry. To opt in, set `SENTRY_DSN` in your
private `.env` file (loaded by Docker Compose via `env_file`) or native process environment and
restart. `SENTRY_ENVIRONMENT` defaults to `NODE_ENV` or `production`; `SENTRY_TRACES_SAMPLE_RATE`
defaults to `0.2` and accepts `0`–`1`.

The SDK excludes user information, cookies, request bodies, local stack-frame variables, and query
parameters, restricts headers, and redacts known credentials, private IPs, and configured paths
from supported event fields. This is not a guarantee that arbitrary free text contains no private
data. Enable the project's **Prevent Storing of IP Addresses** setting as an additional safeguard.
Only `gaia-demo-workspace-sweep` uses a cron monitor (fits one free-tier monitor).

Browser telemetry uses the same DSN unless `SENTRY_BROWSER_DSN` overrides it; set
`SENTRY_BROWSER_ENABLED=0` to disable browser telemetry. Redacted diagnostics logger warnings
and errors are forwarded as Sentry Structured Logs. Session Replay is not bundled.
Leave both DSNs blank to disable all telemetry. Browser telemetry rejects legacy DSNs containing a
password; disabling browser telemetry does not disable the backend. Restored mode
(`GAIA_RESTORED_JOB`) forces both backend and browser telemetry off.

### Camera

The camera path uses an externally managed upload or local-copy workflow that writes `.jpg` frames into:

```text
TIMELAPSE_DIR/YYYY/MM/DD/*.jpg
```

For Docker installs, point the camera or upload service at `TIMELAPSE_HOST_DIR` on the host. Docker Compose mounts that directory to `TIMELAPSE_DIR` inside the app container, and the app only reads the configured `TIMELAPSE_DIR` contract. Do not rely on old repository `timelapse/` folders or unconfigured fallback roots.

For a first install, leave camera setup for later and create a terrarium with camera disabled. See the [camera contract](hardware/camera.md) for file requirements and Reolink FTP/FTPS limitations; guided transport setup is not implemented.

### External sensor hub

Leave `PI_API_URL` blank until the sensor-hub API is deployed. The environment name is retained
for compatibility with the verified Pi service. Blank `PI_API_URL` means app-only/manual mode;
sensor routes report the hub as offline instead of calling a private default address. See
[controller alternatives](hardware/controller-alternatives.md) before planning unverified
hardware.

When configured, use a private URL such as:

```dotenv
PI_API_URL=http://terrarium-pi.local:8080
```

### Retained local image tools

The runtime retains Python, OpenCV and NumPy for local timelapse frame-quality checks, Pillow for
upload EXIF timestamps, and FFmpeg for video rendering. These are local image utilities, not
resident recognition, biological inference, provider clients or report-generation prerequisites.
Use the repository's declared image dependencies; removing all Python/CV packages breaks retained
features. Do not add personal AI credential mounts for the retired provider/CLI workflows.

### Serve over Tailscale HTTPS (optional)

If your host runs [Tailscale](https://tailscale.com), you can front the app with an automatic, trusted
HTTPS certificate on your private tailnet without exposing the server to the public internet. Never
use `tailscale funnel`.

**Prerequisite:** Ensure the tailnet's **HTTPS Certificates** feature is enabled in your Tailscale admin
console (under DNS settings); Tailscale Serve prompts or fails without it.

1. For Tailscale-only access, set `TERRARIUM_HOST_BIND=127.0.0.1` in `.env`. Set it before
   the first-install preflight, or use `npm run deploy:app` to apply it to an existing source
   install. Preflight checks that Compose renders exactly one TCP mapping for `PORT` on the
   configured address. Remove any previous loopback-specific `ports` override so Compose uses
   the mapping in the base file. Docker Engine versions before 28 have a
   [local-network exception for loopback-published ports](https://docs.docker.com/engine/network/port-publishing/#publishing-ports).

   Forward an HTTPS port on the host's Tailscale address to the container's published port (default `3003`):

   ```bash
   tailscale serve --bg --https=3443 http://127.0.0.1:3003
   ```

   This publishes `https://<host>.<tailnet>.ts.net:3443` on the private tailnet. Certificates are fetched,
   pinned, and renewed automatically by the host's Tailscale daemon; no manual certificate files, certbot,
   or reverse-proxy containers are required.

2. In `.env`, configure Express to trust the Docker bridge proxy hop:

   Because the app runs inside a Docker bridge network with a published port, connections arriving via
   `tailscale serve` on the host are forwarded by Docker's userland proxy, so the container sees the
   **Docker bridge gateway** (typically `172.17.0.1` or `172.20.0.1`), not loopback. Setting
   `TRUST_PROXY=loopback` matches nothing, causing Express to ignore `X-Forwarded-For` and `X-Forwarded-Proto`
   (`req.protocol` remains `http`; client IP stays the gateway).

   Find your bridge gateway IP:

   ```bash
   docker network inspect <project>_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'
   ```

   Then configure `.env`:

   ```dotenv
   TRUST_PROXY=172.17.0.1
   ```

   Set this to your inspected gateway address (or bridge subnet).

   **Security caveat:** Trusting the bridge gateway IP is only safe when the published container port is not
   directly reachable by untrusted LAN clients. Because Docker's proxy rewrites direct LAN connections to the
   same gateway address, trusting that address allows a direct LAN client to spoof `X-Forwarded-For`.
   Use the loopback setting in step 1 on networks shared with untrusted LAN clients.

3. Configure session cookie security:

   ```dotenv
   LOCAL_AUTH_COOKIE_SECURE=0
   ```

   - Keep `LOCAL_AUTH_COOKIE_SECURE=0` while plain HTTP access over the local LAN coexists with Tailscale
     HTTPS. Note the reverse trade-off: keeping it `0` means session cookies are not marked `Secure` even on
     the HTTPS path, but setting it to `1` marks cookies `Secure`, which browser clients reject over unencrypted
     HTTP (breaking LAN sign-ins).
   - Switch to `LOCAL_AUTH_COOKIE_SECURE=1` only when HTTPS is your exclusive access path and plain HTTP
     logins are no longer needed.

4. **Coexistence:** Devices on the tailnet can access the HTTPS URL directly. Devices on the local network
   without Tailscale continue to use `http://<host-lan-ip>:3003` (unless bound to loopback).

5. **Verification:** Open `https://<host>.<tailnet>.ts.net:3443` in a browser on a tailnet-connected device.
   Confirm that the browser displays a trusted padlock with no certificate warnings and that signing in
   succeeds. For a Tailscale-only setup, check `docker compose ps` for a single `127.0.0.1` port mapping
   and confirm the host's LAN address does not answer on the app port from another device.

6. **Rollback:** To stop serving only this app over Tailscale (leaving other tailnet services intact):

   ```bash
   tailscale serve --https=3443 off
   ```

   Do not use `tailscale serve reset` on a host that serves other tailnet services — it clears every
   serve mapping, not just this one. Then comment out `TRUST_PROXY` in `.env`, reset
   `LOCAL_AUTH_COOKIE_SECURE=0` if modified, and restart the app container (`npm run deploy:app` or
   `docker compose restart app`).

## Existing installs and custom paths

If you already have terrarium data outside `./data`, preserve it by setting host paths in `.env` or a gitignored `docker-compose.override.yml`. Example:

```dotenv
NOTES_HOST_DIR=/srv/terrarium-tracker/notes
DEMO_NOTES_HOST_DIR=/srv/terrarium-tracker/demo-notes
TIMELAPSE_HOST_DIR=/srv/terrarium-tracker/camera-uploads
PUBLIC_TIMELAPSE_HOST_DIR=/srv/terrarium-tracker/generated-timelapse
TIMELAPSE_DIR=/data/timelapse
```

With Docker, `TIMELAPSE_HOST_DIR` is where frames land on the host and `TIMELAPSE_DIR` is where the app reads those same files after the volume mount. If Setup Validation reports readable storage but no matching frames, compare the camera's upload target with `TIMELAPSE_HOST_DIR`; if it reports unreadable storage, verify the Compose volume maps `TIMELAPSE_HOST_DIR` to `TIMELAPSE_DIR`.

```yaml
services:
  app:
    volumes:
      - /srv/terrarium-tracker/notes:${NOTES_DIR:-/data/notes}
      - /srv/terrarium-tracker/demo-notes:${DEMO_NOTES_DIR:-/data/demo-notes}
      - /srv/terrarium-tracker/camera-uploads:${TIMELAPSE_DIR:-/data/timelapse}
      - /srv/terrarium-tracker/generated-timelapse:${PUBLIC_DIR:-/app/public}/timelapse
```

Do not move or rewrite existing data automatically. Start with the existing path mounted, confirm the registry and terrariums appear, then plan any migration separately.

Existing `.env` files may contain leftover keys for the retired AI providers or private override mounts. Their
presence is not permission to delete or rewrite user configuration; preserve it during upgrades and
review obsolete settings deliberately. Do not replace an existing `.env` with the example. Historical
records remain untouched on disk after KA-06 retired the [original-file archive](features/data-report.md#historical-original-file-archive)
UI and routes. Portable backups include uploaded photos for camera-enabled terrariums but exclude raw timelapse frames;
BW-C13 provides a separate raw-camera backup pipeline. Follow the required release/deployment gates
for an existing installation; this guide does not select a version or claim a completed deployment.

## Local Auth setup token

The Local Auth foundation creates a setup token under `NOTES_DIR/setup-token.txt` on server start. The install flow does not print that token automatically.

To show only the expected token file path:

```bash
docker compose exec app sh -lc 'printf "%s\n" "${NOTES_DIR:-/data/notes}/setup-token.txt"'
```

On first visit, the Local Auth screen asks for this token to create the first admin account. Setup also asks for a validated email, username, password of at least 12 characters, and password confirmation. Read the setup token locally from the Docker host/session only when the screen asks for it:

```bash
docker compose exec app sh -lc 'cat "${NOTES_DIR:-/data/notes}/setup-token.txt"'
```

Treat the token like a local admin recovery secret. Do not paste it into logs, support bundles, screenshots, or issue comments.

### Recover a forgotten Local Auth password

1. Open `/recover` from the same LAN/Tailscale installation.
2. Read the current setup token with the host command above or the
   [native token command](#native-first-owner-setup).
3. Enter the Owner email or username, a new password of at least 12 characters, and confirmation.
4. After success, sign in again. Recovery signs out every existing session for that account and
   atomically replaces `setup-token.txt`; reread the file before any future recovery.

If the page says recovery could not be confirmed, try signing in once with the new password before
retrying. A failure after the password write may already have revoked sessions or rotated the
token, so always reread `setup-token.txt` before another attempt. If the page reports pending secure
cleanup, the password change succeeded; cleanup retries on the next recovery check or server
restart, and another recovery remains blocked until it completes.

Recovery is limited globally and per normalized account identifier. A legitimate host operator who
exhausts the in-memory limit can restart the app to clear it, but should first investigate repeated
attempts in the protected `NOTES_DIR/auth/recovery-audit.log`. Do not edit or delete
`recovery-transaction.json` manually; an invalid pending marker intentionally fails closed so its
credential state can be inspected safely.

## Image execution modes

For a fresh source install, follow the complete [Quick start](#quick-start). For subsequent starts
of an already initialized, supported source install, use the guarded startup command:

```bash
npm run deploy:app
```

This command is not an initializer or a repair procedure.

`TERRARIUM_IMAGE_MODE=development` builds target `development` with the temporary root-compatible
user so existing bind mounts keep working before the installer migration. Do not use development
mode for a participant release.

The future verified installer writes all image-policy values together. Internal mode requires a
private GHCR `@sha256:` reference, `pull_policy=always`, target `runtime`, and UID/GID `10001`.
Offline mode requires the signed bundle's architecture-suffixed
`terrarium-tracker-beta:<version>-<arch>` local tag, `pull_policy=never`, target `runtime`, and
UID/GID `10001`. `npm run check:compose-env` rejects mutable tags and mixed-mode values before
deployment. Internal/offline installer commands always include `docker compose up -d --no-build`;
manual release starts without `--no-build` are unsupported.

### Internal deployment command

A maintainer-controlled internal installation deploys from the checkout with both Compose files,
after the purpose-built preflight:

```bash
npm run check:compose-env -- --compose-file docker-compose.yml --compose-file docker-compose.internal.yml &&
docker compose -f docker-compose.yml -f docker-compose.internal.yml up -d --no-build app
```

Both files are required: `docker-compose.internal.yml` supplies the internal runtime tuple —
`user: "10001:10001"` to match the data ownership, blank agent CLI paths, `TMPDIR`, and the backup
staging mounts. The base internal profile remains exactly `docker-compose.yml` then
`docker-compose.internal.yml`, in that order. The only optional extension is the closed recovery
profile described below; arbitrary third/fourth files, reordered inputs, symlinked files, and changed
runtime settings remain rejected. `--no-build` keeps the start from rebuilding a local development
image.

The optional BW-07 recovery mount is a separate, closed Compose profile—not an arbitrary extra
overlay. The merged preflight accepts only the exact ordered three-file tuple below, verifies the raw
overlay explicitly sets `create_host_path: false`, and checks the actual merged render against the
two-file baseline. All existing internal image, UID/GID, port, healthcheck, source, scratch, mount,
and MTU checks still run on the full render. The published 3.11.0 app-only deployment used this
profile; see the [backup and storage (Blue Whale) tracker](projects/project-blue-whale.md#3110-app-only-delivery-complete-2026-10-06)
for its sanitized receipt.

```bash
npm run check:compose-env -- --compose-file docker-compose.yml --compose-file docker-compose.internal.yml --compose-file docker-compose.sensor-recovery.yml &&
docker compose -f docker-compose.yml -f docker-compose.internal.yml -f docker-compose.sensor-recovery.yml up -d --no-build --no-deps app
```

The overlay is for dormant storage only. Its allowlisted `.env` values are the immutable
`TERRARIUM_IMAGE_REF`, an explicit `SENSOR_RECOVERY_HOST_DIR`, and the literal container path
`SENSOR_RECOVERY_ROOT=/data/sensor-recovery`. Keep every unrelated line unchanged, including existing
Purpose/controls/publication values. `SENSOR_AUTHORITY_ARCHIVE_ENABLED` stays unset (default off) or
remains explicitly `0`; a root mount does not enable archive recovery, restore, activation, or a Pi
connection. The recovery host directory must already exist, be canonical, and have mode `0700` with
owner/group `10001:10001`. It was created empty for the completed 3.11.0 deployment; routine preflight
does not enumerate contents and permits retained dormant data. The approved checkout-local location
is exactly `<checkout>/data/sensor-recovery`, separated from mapped notes, auth, authority, and media
roots; other checkout paths remain rejected. The raw overlay's explicit `create_host_path: false`
prevents Docker from provisioning it. Follow the [sensor-recovery deployment runbook (BW-07)](features/blue-whale-bw07-deployment-runbook.md)
for bounded host preparation and non-mutating verification; do not repeat initial creation on an
existing recovery root.

For a separately approved image update, change **only** `TERRARIUM_IMAGE_REF` in the mode-`0600`
`.env`, pin by `@sha256:` digest, and run the preflight/start commands for the exact profile in use.
Never rely on a bare `docker compose up -d`:
it auto-loads a local, gitignored `docker-compose.override.yml` that forces `user: "1000:1000"`,
which cannot read uid-10001-owned data and leaves the container in a restart loop.
When the recovery profile is in use, do not substitute `npm run deploy:app`; it does not supply the
explicit three-file profile tuple.

Verify after every deploy instead of trusting the start message:

```bash
docker inspect terrarium-monitor --format 'health={{.State.Health.Status}} restarts={{.RestartCount}} user={{.Config.User}}'
curl -sS http://127.0.0.1:3003/api/version
```

Confirm the version response is 3.11.0 / revision `60807391` / data format 2, health is healthy, the
app user is `10001:10001`, and the expected mount inventory plus one dormant recovery bind is intact.
In the UI, a read-only check may confirm **Canonical sensor history** remains rendered with a
disabled checkbox and an **Unavailable** tag under the default-off archive configuration, while
unrelated existing backup and control settings remain available. Do not use Apply/Resume, enable
archive export/import, or treat this check as restore/activation or physical Pi qualification.

Roll back by restoring the previous digest in `TERRARIUM_IMAGE_REF` and re-running the same preflight
and app-only command for the profile in use. Do not remove the dormant recovery mount or its host
directory as part of an image rollback.

## Useful commands

```bash
docker compose ps
docker logs terrarium-monitor --tail 200
npm run deploy:app
docker compose down
```
