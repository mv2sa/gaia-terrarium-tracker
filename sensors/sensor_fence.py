"""Operator-only BW-07 epoch fence command. Capability only until Gate3c."""

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path

try:
    from sensor_mapping import apply_fence
    from sensor_provisioning import decode_credential_secret
except ImportError:
    from sensors.sensor_mapping import apply_fence
    from sensors.sensor_provisioning import decode_credential_secret


def main(argv=None):
    parser = argparse.ArgumentParser(description="Apply a reviewed BW-07 activation fence")
    parser.add_argument("authorization", help="retained activation-authorization envelope JSON")
    parser.add_argument("--grant", required=True, help="retained fence-grant envelope JSON")
    parser.add_argument("--apply", action="store_true", help="required explicit mutation intent")
    parser.add_argument("--output", required=True, help="durable output path for exact signed receipt envelope")
    parser.add_argument("--operation-id", required=True)
    parser.add_argument("--premap-evidence-sha256", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--rehearsal-artifact-dir", required=True)
    data_root = Path(os.getenv("TERRARIUM_SENSORS_DIR") or Path(__file__).resolve().parent)
    parser.add_argument("--database", default=os.getenv("SENSOR_DB_PATH"))
    args = parser.parse_args(argv)
    try:
        with open(args.authorization, encoding="utf-8") as handle:
            retained = json.load(handle)
        envelope = retained.get("envelope") if tuple(retained) == ("envelope", "payload") else retained
        with open(args.grant, encoding="utf-8") as handle:
            grant = json.load(handle)
        if not args.apply:
            raise ValueError("Fence requires explicit --apply intent.")
        if tuple(envelope) != ("artifact", "artifact_sha256", "signature", "signing_credential_id"):
            raise ValueError("Authorization envelope is invalid.")
        secret = decode_credential_secret(os.environ["SENSOR_CREDENTIAL_SECRET"])
        if args.database:
            database = sqlite3.connect(args.database)
        else:
            default_database = (data_root / "data/sensor_log.db").resolve()
            database = sqlite3.connect(default_database.as_uri() + "?mode=rw", uri=True)
        try:
            result = apply_fence(database, envelope["artifact"], envelope["artifact_sha256"], envelope["signature"],
                                 envelope["signing_credential_id"], os.environ["SENSOR_CREDENTIAL_ID"],
                                 os.environ["SENSOR_NODE_ID"], secret, grant=grant, operation_id=args.operation_id,
                                 premap_evidence_sha256=args.premap_evidence_sha256,
                                 manifest=args.manifest, rehearsal_artifact_dir=args.rehearsal_artifact_dir)
        finally:
            database.close()
        os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
        temporary = f"{args.output}.tmp"
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump(result, handle, separators=(",", ":"))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, args.output)
        directory = os.open(os.path.dirname(os.path.abspath(args.output)), os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        print(json.dumps({"activation_id": json.loads(result["receipt"])["activation_id"], "applied": True, "receipt_path": args.output}, separators=(",", ":")))
        return 0
    except (OSError, KeyError, ValueError, sqlite3.Error) as error:
        print(f"Fence blocked: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
