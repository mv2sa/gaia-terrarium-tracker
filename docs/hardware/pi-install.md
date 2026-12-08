# Install or upgrade the Pi sensor services

Run the installer from a trusted checkout on the Pi. Its rollout is independent of the web
app. Control which Pi source revision you deploy by selecting it in that checkout.

## Upgrade an existing Pi

Both units must be active with their current configuration loaded so the installer can compare
the running processes with the loaded systemd units. The read-only check is the default:

```sh
sudo ./deploy-to-pi.sh
```

The installer recognizes flat deployments where systemd launches each Python entry point directly.
It uses the data directory the running services actually use, including the default in the installed
source if no environment value was set. It refuses conflicting or unprovable configurations and
requires the existing SQLite file. Private mount namespaces and unsupported launch commands
are refused, as are units with stop-managed runtime directories, custom stop commands, or settings
that prevent an operator from stopping and restarting the entire service control group.
The installer also refuses to replace files whose extended permissions or attributes
it cannot carry forward. Resolve refusals locally before scheduling the restart.

In a Pi maintenance window, rerun with `--apply`. The installer keeps the original units and local
customizations and adds a drop-in to each unit for the shared path-only configuration. It preserves
the current service account, runtime and data directories, and authority environment file, if any.
The daemon and API stop while the new code is installed. Local acquisition and daemon heater
control pause for this restart. The installer checks that the restarted daemon detects probes and
the local API responds. It checks that the previous main processes have exited before replacing or
restoring runtime files. On a startup failure it attempts to restore the prior code and units.

After restarting, confirm the API health and latest readings, read a history range spanning the
upgrade, and confirm delivery resumes on installs configured to send readings to the web server.
Run `sudo ./deploy-to-pi.sh --rollback` to restore the prior code and installer-managed settings
from the retained transaction. The database, calibration, mappings, and provisioning and outbox
state remain in place. The explicit data setting stays in place so older code starts against the
original database even if a separate environment file changed. Keep the retained transaction until you have verified the upgrade and decided
whether to keep the rollback. When running the separate fence utility manually, use the configured
data root or specify the existing database with `--database`.

## Fresh installation

Before running the installer, create the local service account with the hardware access appropriate
for your Pi, prepare a flat code directory and data root, and provision a **Python 3.11 or newer**
interpreter (for example, 64-bit Raspberry Pi OS Bookworm; older Python 3.10 interpreters cannot
resolve the pinned `fastapi` and `uvicorn` releases) with the dependencies in
`sensors/requirements.txt`. The account must be able to read the runtime
and write its data and configuration below the data root.

```sh
sudo ./deploy-to-pi.sh --user sensoruser \
  --python /opt/terrarium-sensors/venv/bin/python3 \
  --runtime-dir /opt/terrarium-sensors \
  --data-dir /srv/terrarium-sensors
```

Rerun the same command with `--apply` to install and start both units. The installer writes the
path-only setting locally under `/etc/terrarium-sensors`. Keep credentials in the separate
authority environment file as described in the [authority runbook](../features/blue-whale-bw07-deployment-runbook.md#4-configure-and-provision-the-pi).
