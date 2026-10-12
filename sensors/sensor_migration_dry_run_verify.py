"""Verification and validation routines for sensor migration dry run (BW-07 PR3a)."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import stat
import sys
from pathlib import Path

try:
    from sensor_migration_contract import (
        _parse_canonical_json,
    )
    from sensor_migration_expected import compute_dry_run_id
    from sensor_migration_snapshot import (
        MIGRATION_TABLES,
        RECOVERY_SUPPORTING_TABLES,
        SOURCE_INVENTORY_TABLES,
        SUPPORTING_TABLES,
        schema_inventory,
        schema_inventory_fingerprint,
    )
except ImportError:  # pragma: no cover
    from sensors.sensor_migration_contract import (
        _parse_canonical_json,
    )
    from sensors.sensor_migration_expected import compute_dry_run_id
    from sensors.sensor_migration_snapshot import (
        MIGRATION_TABLES,
        RECOVERY_SUPPORTING_TABLES,
        SOURCE_INVENTORY_TABLES,
        SUPPORTING_TABLES,
        schema_inventory,
        schema_inventory_fingerprint,
    )

def _dry_run():
    mod = sys.modules.get("sensor_migration_dry_run") or sys.modules.get("sensors.sensor_migration_dry_run")
    if mod is not None:
        return mod
    main_mod = sys.modules.get("__main__")
    if main_mod is not None and hasattr(main_mod, "PRODUCTION_NODE_ID"):
        sys.modules.setdefault("sensor_migration_dry_run", main_mod)
        sys.modules.setdefault("sensors.sensor_migration_dry_run", main_mod)
        return main_mod
    try:
        import sensor_migration_dry_run as mod
    except ImportError:
        import sensors.sensor_migration_dry_run as mod
    sys.modules.setdefault("sensor_migration_dry_run", mod)
    sys.modules.setdefault("sensors.sensor_migration_dry_run", mod)
    return mod


def _error(code: str):
    return _dry_run()._error(code)


def _validate_reviewed_authority(policy: dict, proof: dict) -> None:
    d = _dry_run()
    if policy["migration_principal_id"] != "bw07-gate3c-v1":
        raise _error("migration_principal")
    actual = {(row["terrarium_id"], row["label"]): (row["producer_id"], row["producer_allocation"])
              for row in policy["scopes"]}
    if actual != d.PRODUCTION_SCOPES or any(row["producer_node_id"] != d.PRODUCTION_NODE_ID
                                          or row["generation_id"] != "bw07-legacy-import-v1"
                                          for row in policy["scopes"]):
        raise _error("allocation_authority")
    if tuple((entry["commit"], entry["claim"]) for entry in proof["evidence"]) != d.PROOF_EVIDENCE:
        raise _error("mapping_evidence")
    samples = proof["sensor_samples"]
    if samples != {
        "temperature": {"terrarium_source": "terrarium", "label_source": "label", "unit": "C"},
        "humidity": {"terrarium_source": "terrarium", "label_source": "label", "unit": "%"},
        "heater-marker": {"terrarium_source": "terrarium", "target_label": "heater",
                          "state": "on", "reason": "scheduled_dry_down"},
    }:
        raise _error("sample_mapping_proof")
    predecessor = tuple((row["column"], row["projection_name"], row["label"], row["unit"])
                        for row in proof["sensor_readings"])
    if predecessor != d.PREDECESSOR_PROOF or any(row["terrarium_id"] != "gaia"
                                                for row in proof["sensor_readings"]):
        raise _error("predecessor_mapping_proof")



def _validate_fault_accounting(path: Path, database: sqlite3.Connection, receipt: tuple,
                               namespace: str) -> tuple[bytes, str]:
    """Validate final fault accounting against durable rows and activation identity."""
    raw = path.read_bytes()
    manifest = _parse_canonical_json(raw, "fault-accounting-manifest")
    required = ("contract_version", "operation_id", "activation_id", "source_namespace",
                "premap_evidence_manifest_sha256", "rehearsal_metadata_sha256",
                "rehearsal_snapshot_sha256", "rehearsal_mapping_manifest_sha256",
                "rehearsal_sensor_samples_high_water", "entries")
    if (tuple(manifest) != required or
            manifest["contract_version"] != "bw07-fault-accounting-manifest-v1"):
        raise _error("fault_accounting_manifest_shape")
    if manifest["activation_id"] != receipt[2]["activation_id"] or manifest["source_namespace"] != namespace:
        raise _error("fault_accounting_identity")
    durable = database.execute(
        "SELECT manifest_sha256,manifest_bytes FROM sensor_migration_fault_manifests "
        "WHERE operation_id=? AND activation_id=?",
        (manifest["operation_id"], manifest["activation_id"])).fetchone()
    digest = hashlib.sha256(raw).hexdigest()
    if durable is None or durable[0] != digest or bytes(durable[1]) != raw:
        raise _error("fault_accounting_durable_bytes")
    faults = {row[0]: row[1] for row in database.execute("SELECT id,resolved FROM sensor_capture_faults")}
    bindings = set(database.execute(
        "SELECT fault_id,sample_id,boundary,fault_row_sha256,sample_row_sha256,"
        "projection_name,legacy_id,allocation_kind "
        "FROM sensor_migration_fault_bindings WHERE operation_id=?",
        (manifest["operation_id"],)))
    expected = {(entry["fault_id"], entry["sample_id"], entry["boundary"],
                entry["fault_row_sha256"], entry["sample_row_sha256"],
                projection["projection_name"], projection["legacy_id"],
                projection["allocation_kind"])
               for entry in manifest["entries"] for projection in entry["projections"]}
    if bindings != expected or any(faults.get(entry["fault_id"]) != 1 for entry in manifest["entries"]):
        raise _error("fault_accounting_bindings")
    for entry in manifest["entries"]:
        rows = database.execute(
            "SELECT " + ",".join(_dry_run().SENSOR_SAMPLE_COLUMNS)
            + " FROM sensor_samples WHERE id=?",
            (entry["sample_id"],),
        ).fetchall()
        if len(rows) != 1:
            raise _error("fault_accounting_sample_row")
        sample = dict(zip(_dry_run().SENSOR_SAMPLE_COLUMNS, rows[0]))
        canonical = (json.dumps(sample, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        if hashlib.sha256(canonical).hexdigest() != entry["sample_row_sha256"]:
            raise _error("fault_accounting_sample_row")
    return raw, digest



def _sequence_coverage(outbox: list[dict], limits: dict[tuple[str, str], int]) -> None:
    """Require every reserved sequence through each boundary, accounting for canonical gaps."""
    by_generation: dict[tuple[str, str], list[dict]] = {}
    for row in outbox:
        by_generation.setdefault((row["producer_id"], row["generation_id"]), []).append(row)
    if set(by_generation).difference(limits):
        raise _error("outbox_sequence_authority_missing")
    for generation, final_sequence in limits.items():
        cursor = 1
        for row in sorted(by_generation.get(generation, []), key=lambda item: item["sequence"]):
            if row["sequence"] > final_sequence:
                raise _error("outbox_sequence_authority_stale")
            if row["sequence"] != cursor:
                raise _error("outbox_sequence_hole")
            end = row["sequence"]
            if row["event_type"] == "gap_marker":
                event = _dry_run()._parse_event_json(row)
                end = event.get("gap_range_end")
                if not isinstance(end, int) or isinstance(end, bool) or end < row["sequence"]:
                    raise _error("outbox_gap_invalid")
            cursor = end + 1
        if cursor != final_sequence + 1:
            raise _error("outbox_sequence_hole")



def verify_completed_run(run_dir: str | Path) -> dict:
    """Verify a completed run's canonical metadata and every retained artifact."""
    directory = Path(run_dir)
    if not directory.is_absolute() or directory.is_symlink() or not directory.is_dir():
        raise _error("run_dir_invalid")
    if stat.S_IMODE(os.stat(directory).st_mode) != 0o700:
        raise _error("run_dir_mode")
    metadata_path = directory / "metadata.json"
    metadata_hint = _parse_canonical_json(metadata_path.read_bytes(), "metadata") if metadata_path.exists() else {}
    final = metadata_hint.get("contract_version") == "bw07-pr3a-metadata-v3"
    if ((metadata_hint.get("mode") == "final") != final
            or metadata_hint.get("mode") not in ("rehearsal", "final")):
        raise _error("metadata_mode_version")
    expected_names = set(_dry_run().FINAL_ARTIFACT_NAMES if final else _dry_run().ARTIFACT_NAMES)
    names = {item.name for item in directory.iterdir()}
    if names != expected_names:
        raise _error("unexpected_artifact")
    for name in expected_names:
        item = directory / name
        info = os.lstat(item)
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            raise _error("artifact_file_safety")
    metadata_raw = (directory / "metadata.json").read_bytes()
    metadata = _parse_canonical_json(metadata_raw, "metadata")
    expected_keys = _dry_run().FINAL_METADATA_KEYS if final else _dry_run().METADATA_KEYS
    if (tuple(metadata) != expected_keys
            or metadata["contract_version"] != ("bw07-pr3a-metadata-v3" if final else "bw07-pr3a-metadata-v2")):
        raise _error("metadata_shape")
    hashes = {
        "snapshot_sha256": "snapshot.sqlite3", "allocation_policy_sha256": "allocation-policy.json",
        "source_mapping_proof_sha256": "source-mapping-proof.json",
        "premap_evidence_manifest_sha256": "premap-evidence-manifest.json",
        "mapping_manifest_sha256": "mapping-manifest.json", "expected_ledger_root_sha256": "expected-ledger.jsonl",
        "report_sha256": "dry-run-report.json",
    }
    for key, name in hashes.items():
        if hashlib.sha256((directory / name).read_bytes()).hexdigest() != metadata[key]:
            raise _error("artifact_hash")
    if final and hashlib.sha256((directory / "fault-accounting-manifest.json").read_bytes()).hexdigest() != metadata["fault_accounting_manifest_sha256"]:
        raise _error("artifact_hash")
    inventory = schema_inventory(directory / "snapshot.sqlite3", MIGRATION_TABLES)
    source_inventory = schema_inventory(directory / "snapshot.sqlite3", SOURCE_INVENTORY_TABLES)
    supporting = schema_inventory(
        directory / "snapshot.sqlite3",
        RECOVERY_SUPPORTING_TABLES if final else SUPPORTING_TABLES,
    )
    if schema_inventory_fingerprint(inventory) != metadata["source_schema_fingerprint_sha256"]:
        raise _error("source_schema_hash")
    if schema_inventory_fingerprint(source_inventory) != metadata["source_inventory_fingerprint_sha256"]:
        raise _error("source_inventory_hash")
    if schema_inventory_fingerprint(supporting) != metadata["supporting_schema_fingerprint_sha256"]:
        raise _error("supporting_schema_hash")
    report = _parse_canonical_json((directory / "dry-run-report.json").read_bytes(), "report")
    if report["dry_run_id"] != metadata["dry_run_id"]:
        raise _error("report_dry_run_id")
    recomputed_id = compute_dry_run_id(
        metadata["snapshot_sha256"], metadata["source_timezone"], metadata["dst_policy"],
        metadata["allocation_policy_sha256"], metadata["premap_evidence_manifest_sha256"],
        metadata["mapping_manifest_sha256"],
        metadata["expected_ledger_root_sha256"],
        metadata.get("fault_accounting_manifest_sha256"),
    )
    if recomputed_id != metadata["dry_run_id"]:
        raise _error("metadata_dry_run_id")
    return metadata
