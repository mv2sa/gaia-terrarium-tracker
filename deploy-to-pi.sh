#!/bin/bash
# deploy-to-pi.sh - Automated deployment script for Pi sensor services

set -e

# This script runs ON THE PI and copies from a checkout there; it performs no ssh or rsync. The
# repo path is derived from this script's own resolved location so any checkout works, rather than
# a hardcoded path that silently mismatches on a differently-laid-out host. BASH_SOURCE is resolved
# through symlinks first, so invoking a symlink from elsewhere still finds the real checkout.
# Override with TERRARIUM_REPO_DIR when the script is invoked from outside its checkout.
#
# DEPLOY_DIR is deliberately not overridable: the installed systemd units execute from this exact
# path, so copying elsewhere and then restarting would run stale code while reporting success.
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
REPO_DIR="${TERRARIUM_REPO_DIR:-$(cd "$(dirname "${SCRIPT_PATH}")" && pwd)}"
DEPLOY_DIR="/home/keeper/terrarium-sensors"

if [ ! -f "${REPO_DIR}/sensors/sensor_daemon.py" ]; then
  echo "ERROR: ${REPO_DIR} does not look like a terrarium-tracker checkout." >&2
  echo "Run this on the Pi from its checkout, or set TERRARIUM_REPO_DIR." >&2
  exit 1
fi

echo "=== Deploying Terrarium Pi Sensor Services ==="

echo "1. Stopping sensor services during deployment window..."
sudo systemctl stop sensor-daemon.service sensor-api.service 2>/dev/null || true

echo "2. Copying files to active deployment directory..."
cp "${REPO_DIR}/sensors/sensor_daemon_support.py" "${DEPLOY_DIR}/sensor_daemon_support.py"
cp "${REPO_DIR}/sensors/sensor_daemon.py" "${DEPLOY_DIR}/sensor_daemon.py"
cp "${REPO_DIR}/sensors/sensor_api.py" "${DEPLOY_DIR}/sensor_api.py"
cp "${REPO_DIR}/sensors/sensor_config.py" "${DEPLOY_DIR}/sensor_config.py"
cp "${REPO_DIR}/sensors/sensor_config_authority.py" "${DEPLOY_DIR}/sensor_config_authority.py"
# BW-07 sensor authority. sensor_daemon.py imports sensor_outbox, sensor_outbox_sender and
# sensor_provisioning at module scope, so omitting any of these leaves the daemon unable to start.
# sensor_provision.py is the operator provisioning command run on the Pi itself.
cp "${REPO_DIR}/sensors/sensor_event_payload.py" "${DEPLOY_DIR}/sensor_event_payload.py"
cp "${REPO_DIR}/sensors/sensor_mapping.py" "${DEPLOY_DIR}/sensor_mapping.py"
cp "${REPO_DIR}/sensors/sensor_fence.py" "${DEPLOY_DIR}/sensor_fence.py"
cp "${REPO_DIR}/sensors/sensor_fence_grant.py" "${DEPLOY_DIR}/sensor_fence_grant.py"
cp "${REPO_DIR}/sensors/sensor_outbox.py" "${DEPLOY_DIR}/sensor_outbox.py"
cp "${REPO_DIR}/sensors/sensor_outbox_sender.py" "${DEPLOY_DIR}/sensor_outbox_sender.py"
cp "${REPO_DIR}/sensors/sensor_v1_transport.py" "${DEPLOY_DIR}/sensor_v1_transport.py"
cp "${REPO_DIR}/sensors/sensor_provisioning.py" "${DEPLOY_DIR}/sensor_provisioning.py"
cp "${REPO_DIR}/sensors/sensor_assignment_v3.py" "${DEPLOY_DIR}/sensor_assignment_v3.py"
cp "${REPO_DIR}/sensors/sensor_transition_store.py" "${DEPLOY_DIR}/sensor_transition_store.py"
cp "${REPO_DIR}/sensors/sensor_transition_worker.py" "${DEPLOY_DIR}/sensor_transition_worker.py"
cp "${REPO_DIR}/sensors/sensor_sender_scheduler.py" "${DEPLOY_DIR}/sensor_sender_scheduler.py"
cp "${REPO_DIR}/sensors/sensor_provision.py" "${DEPLOY_DIR}/sensor_provision.py"
cp "${REPO_DIR}/sensors/sensor_migration_contract.py" "${DEPLOY_DIR}/sensor_migration_contract.py"
cp "${REPO_DIR}/sensors/sensor_migration_canonical.py" "${DEPLOY_DIR}/sensor_migration_canonical.py"
cp "${REPO_DIR}/sensors/sensor_migration_snapshot.py" "${DEPLOY_DIR}/sensor_migration_snapshot.py"
cp "${REPO_DIR}/sensors/sensor_migration_expected.py" "${DEPLOY_DIR}/sensor_migration_expected.py"
cp "${REPO_DIR}/sensors/sensor_migration_ledger.py" "${DEPLOY_DIR}/sensor_migration_ledger.py"
cp "${REPO_DIR}/sensors/sensor_migration_dry_run.py" "${DEPLOY_DIR}/sensor_migration_dry_run.py"
cp "${REPO_DIR}/sensors/sensor_migration_dry_run_verify.py" "${DEPLOY_DIR}/sensor_migration_dry_run_verify.py"
cp "${REPO_DIR}/sensors/sensor_migration_fault_recovery.py" "${DEPLOY_DIR}/sensor_migration_fault_recovery.py"
cp "${REPO_DIR}/sensors/bw07_fault_manifest.py" "${DEPLOY_DIR}/bw07_fault_manifest.py"
cp "${REPO_DIR}/docs/features/blue-whale-bw07-authority.md" "${DEPLOY_DIR}/blue-whale-bw07-authority.md"
cp "${REPO_DIR}/sensors/requirements.txt" "${DEPLOY_DIR}/requirements.txt"

echo "3. Verifying module import integrity..."
if [ -x "${DEPLOY_DIR}/venv/bin/python3" ]; then
  (cd "${DEPLOY_DIR}" && "${DEPLOY_DIR}/venv/bin/python3" -c "import sensor_daemon_support")
elif command -v python3 >/dev/null 2>&1; then
  (cd "${DEPLOY_DIR}" && python3 -c "import sensor_daemon_support")
fi

echo "4. Installing unit files..."
# Without this an existing Pi keeps its old unit and never receives the EnvironmentFile directive,
# so the BW-07 node identity would never reach the daemon. A locally customized unit may carry a
# different user, paths or safety settings, so it is backed up and reported rather than silently
# replaced.
UNIT_SRC="${REPO_DIR}/sensors/sensor-daemon.service"
UNIT_DEST="/etc/systemd/system/sensor-daemon.service"
backup_and_install_unit() {
  local source="$1" destination="$2"
  if [ -f "${destination}" ] && ! sudo cmp -s "${source}" "${destination}"; then
    local backup
    backup="${destination}.bak.$(date +%Y%m%d%H%M%S)"
    echo "   WARNING: installed unit differs from the repository copy."
    echo "   Backing it up to ${backup} before replacing it."
    echo "   Review that backup and re-apply any local customization you still need."
    sudo cp "${destination}" "${backup}"
  fi
  sudo cp "${source}" "${destination}"
}
backup_and_install_unit "${UNIT_SRC}" "${UNIT_DEST}"
backup_and_install_unit "${REPO_DIR}/sensors/sensor-api.service" "/etc/systemd/system/sensor-api.service"

echo "5. Reloading systemd and restarting services..."
sudo systemctl daemon-reload
sudo systemctl restart sensor-daemon.service sensor-api.service

echo "6. Checking status..."
systemctl status sensor-daemon.service sensor-api.service --no-pager

echo "=== Deployment Complete ==="
