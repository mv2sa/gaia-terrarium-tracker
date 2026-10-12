"""Operator command for fetching and acknowledging Pi sensor assignments."""

import argparse
import os
import sys
import time
import uuid
from pathlib import Path

try:
    from .sensor_provisioning import (ProvisioningError, SensorProvisioningClient,
                                      decode_credential_secret)
except ImportError:
    from sensor_provisioning import (ProvisioningError, SensorProvisioningClient,
                                     decode_credential_secret)

REQUESTS_PER_WINDOW = 10
WINDOW_SECONDS = 15 * 60


def _secret(value):
    return decode_credential_secret(value)


def _revision_bytes(root, assignment, *, read_bytes=None):
    """Load the immutable revision pair identified by this assignment."""
    read = read_bytes or Path.read_bytes
    base = Path(root)
    config_path = base / "config" / f"{assignment['config_revision_id']}.json"
    calibration_path = base / "calibration" / f"{assignment['calibration_revision_id']}.json"
    try:
        return read(config_path), read(calibration_path)
    except OSError as error:
        raise ProvisioningError(
            f"Exact revision bytes missing for {assignment['terrarium_id']} / "
            f"{assignment['label']}: {error}"
        ) from error


def provision(environment=None, *, client_factory=SensorProvisioningClient, provisioning_id=None,
              output=None, revisions_dir=None, read_bytes=None, sleep=None, staged=False):
    """Provision all assignments and return a process-style status code."""
    env = os.environ if environment is None else environment
    write = output or print
    pause = sleep or time.sleep
    try:
        required = ("SENSOR_NODE_ID", "SENSOR_CREDENTIAL_ID", "SENSOR_CREDENTIAL_SECRET",
                    "SENSOR_SERVER_URL", "SENSOR_PROVISIONING_STATE_PATH")
        missing = [name for name in required if not env.get(name)]
        if missing:
            raise ValueError("missing configuration: " + ", ".join(missing))
        revision_root = revisions_dir or env.get("SENSOR_PROVISIONING_REVISIONS_DIR")
        if not revision_root:
            raise ValueError("SENSOR_PROVISIONING_REVISIONS_DIR is required")
        secret = _secret(env["SENSOR_CREDENTIAL_SECRET"])
        client = client_factory(env["SENSOR_SERVER_URL"], env["SENSOR_CREDENTIAL_ID"],
                                env["SENSOR_NODE_ID"], secret,
                                env["SENSOR_PROVISIONING_STATE_PATH"])
        exchange_id = provisioning_id or uuid.uuid4().hex
        result = client.staged_fetch(exchange_id) if staged else None
        assignments = result["staged"] if staged else client.fetch(exchange_id)
        if not assignments:
            raise ProvisioningError(
                "Node has no staged assignments." if staged else
                "Node has no issued assignments; capture remains blocked until an assignment is issued."
            )
        requests = 1
        completed = 0
        for assignment in assignments:
            config, calibration = _revision_bytes(
                revision_root, assignment, read_bytes=read_bytes)
            if not staged and client.is_provisioned(assignment, config, calibration):
                write(f"Already provisioned {assignment['terrarium_id']} / {assignment['label']}; skipping.")
                completed += 1
                continue
            if requests == REQUESTS_PER_WINDOW:
                write("Provisioning rate limit reached; pausing 900 seconds before continuing.")
                pause(WINDOW_SECONDS)
                requests = 0
            if staged:
                client.staged_acknowledge(uuid.uuid4().hex, assignment, config, calibration)
            else:
                client.acknowledge(uuid.uuid4().hex, assignment, config, calibration)
            requests += 1
            completed += 1
            write(f"{'Staged' if staged else 'Provisioned'} {assignment['terrarium_id']} / {assignment['label']} "
                  f"({assignment['producer_id']} / {assignment['generation_id']}); "
                  f"progress {completed}/{len(assignments)}.")
        if staged:
            final = client.staged_fetch(uuid.uuid4().hex)
            if final["activation_authorization"] is None:
                raise ProvisioningError("Staged assignments are acknowledged but activation authorization is unavailable.")
            write("Staged activation authorization verified and retained; restart the daemon to load staged pointers. Do not apply the fence yet.")
        return 0
    except (ProvisioningError, OSError, ValueError, RuntimeError) as error:
        write(f"Provisioning failed: {error}")
        return 1


def main(argv=None):
    parser = argparse.ArgumentParser(description="Provision this Pi's BW-07 sensor assignments.")
    parser.add_argument("--provisioning-id", help="URL-safe fetch exchange id; defaults to a fresh id")
    parser.add_argument("--revisions-dir", help="directory containing config/ and calibration/ revisions")
    parser.add_argument("--staged", action="store_true", help="provision staged assignments without activating them")
    args = parser.parse_args(argv)
    return provision(provisioning_id=args.provisioning_id, revisions_dir=args.revisions_dir, staged=args.staged)


if __name__ == "__main__":
    sys.exit(main())
