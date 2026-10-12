"""Prepare, verify, and export BW-07 fault-accounting manifests."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import stat
import sys
from pathlib import Path

try:
    from .bw07_fault_manifest import (
        CONTRACT_VERSION,
        ENTRY_KEYS,
        MANIFEST_KEYS,
        PROJECTION_KEYS,
        artifact_bytes,
    )
    from .sensor_migration_contract import legacy_id_samples
except ImportError:
    from bw07_fault_manifest import (
        CONTRACT_VERSION,
        ENTRY_KEYS,
        MANIFEST_KEYS,
        PROJECTION_KEYS,
        artifact_bytes,
    )
    from sensor_migration_contract import legacy_id_samples

PLAN_KEYS = ("source_namespace", "entries")
PLAN_ENTRY_KEYS = ("fault_id", "sample_id", "projections")
PROJECTION_ORDER = ("temperature", "humidity", "heater-marker")
FAULT_COLUMNS = (
    "id",
    "timestamp",
    "terrarium",
    "label",
    "reason",
    "detail",
    "resolved",
    "producer_id",
    "generation_id",
    "config_revision_id",
    "calibration_revision_id",
    "omitted_event_count",
)
SAMPLE_COLUMNS = (
    "id",
    "timestamp",
    "terrarium",
    "label",
    "temp_c",
    "humidity_pct",
    "heater_active",
)
HEX64 = frozenset("0123456789abcdef")


def canonical_bytes(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def _is_hex64(value):
    return isinstance(value, str) and len(value) == 64 and set(value) <= HEX64


def _regular(path, label):
    candidate = Path(path)
    if not candidate.is_absolute():
        raise ValueError(f"{label} must be absolute")
    item = os.lstat(candidate)
    if stat.S_ISLNK(item.st_mode) or not stat.S_ISREG(item.st_mode):
        raise ValueError(f"{label} must be an exact regular file")
    return candidate


def _directory(path, label):
    candidate = Path(path)
    if not candidate.is_absolute():
        raise ValueError(f"{label} must be absolute")
    item = os.lstat(candidate)
    if stat.S_ISLNK(item.st_mode) or not stat.S_ISDIR(item.st_mode):
        raise ValueError(f"{label} must be an exact directory")
    return candidate


def _load_canonical(path, label):
    raw = _regular(path, label).read_bytes()
    try:
        text = raw.decode("utf-8")
        value = json.loads(text)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"{label} must be canonical UTF-8 JSON") from error
    if canonical_bytes(value) != raw:
        raise ValueError(f"{label} must be canonical JSON with one LF")
    return value, raw


def _atomic_new(path, data):
    target = Path(path)
    if not target.is_absolute():
        raise ValueError("output must be absolute")
    parent = _directory(target.parent, "output parent")
    if target.exists() or target.is_symlink():
        raise FileExistsError(f"refusing to overwrite {target}")
    temporary = parent / f".{target.name}.tmp-{os.getpid()}"
    descriptor = None
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            descriptor = None
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, target)
        os.chmod(target, 0o600)
        directory = os.open(parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    except Exception:
        if descriptor is not None:
            os.close(descriptor)
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise
    return target


def parse_manifest_bytes(raw):
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("fault manifest must be canonical UTF-8 JSON") from error
    if artifact_bytes(value) != raw:
        raise ValueError("fault manifest bytes are not canonical")
    validate_shape(value)
    return value


def validate_shape(manifest):
    if tuple(manifest) != MANIFEST_KEYS or manifest.get("contract_version") != CONTRACT_VERSION:
        raise ValueError("fault manifest shape or contract version is invalid")
    for key in MANIFEST_KEYS[1:4]:
        if not isinstance(manifest[key], str) or not manifest[key]:
            raise ValueError(f"fault manifest {key} is invalid")
    for key in MANIFEST_KEYS[4:8]:
        if not _is_hex64(manifest[key]):
            raise ValueError(f"fault manifest {key} is invalid")
    high_water = manifest["rehearsal_sensor_samples_high_water"]
    if not isinstance(high_water, int) or isinstance(high_water, bool) or high_water < 0:
        raise ValueError("fault manifest rehearsal high-water is invalid")
    entries = manifest["entries"]
    if not isinstance(entries, list) or not entries:
        raise ValueError("fault manifest entries are invalid")
    if [entry.get("fault_id") for entry in entries] != sorted(
        entry.get("fault_id") for entry in entries
    ):
        raise ValueError("fault entries are not canonically ordered")
    for entry in entries:
        if tuple(entry) != ENTRY_KEYS:
            raise ValueError("fault entry shape is invalid")
        if not all(
            isinstance(entry[key], int) and not isinstance(entry[key], bool) and entry[key] > 0
            for key in ("fault_id", "sample_id")
        ):
            raise ValueError("fault entry identities are invalid")
        if entry["boundary"] not in ("rehearsal", "post_rehearsal"):
            raise ValueError("fault entry boundary is invalid")
        if not _is_hex64(entry["fault_row_sha256"]) or not _is_hex64(entry["sample_row_sha256"]):
            raise ValueError("fault entry row hashes are invalid")
        projections = entry["projections"]
        if not isinstance(projections, list) or not projections:
            raise ValueError("fault entry projections are invalid")
        names = [projection.get("projection_name") for projection in projections]
        if names != [name for name in PROJECTION_ORDER if name in names] or len(names) != len(
            set(names)
        ):
            raise ValueError("fault projections are not in frozen order")
        for projection in projections:
            if (
                tuple(projection) != PROJECTION_KEYS
                or projection["allocation_kind"] != "legacy_import"
            ):
                raise ValueError("fault projection shape is invalid")
            if projection["projection_name"] not in PROJECTION_ORDER or not _is_hex64(
                projection["legacy_id"]
            ):
                raise ValueError("fault projection identity is invalid")
    exact_pattern = len(entries) == 14 and all(
        entry["fault_id"] == index + 1
        and entry["boundary"] == ("rehearsal" if index < 11 else "post_rehearsal")
        and [projection["projection_name"] for projection in entry["projections"]]
        == (["temperature", "humidity"] if index < 8 else ["heater-marker"])
        for index, entry in enumerate(entries)
    )
    if not exact_pattern or sum(len(entry["projections"]) for entry in entries) != 22:
        raise ValueError("fault manifest is not the exact reviewed 14-fault/22-projection set")


def _row_dict(row, columns):
    return dict(zip(columns, row, strict=True))


def _source_rows(database):
    faults = {
        row[0]: _row_dict(row, FAULT_COLUMNS)
        for row in database.execute(f"SELECT {','.join(FAULT_COLUMNS)} FROM sensor_capture_faults")
    }
    samples = {
        row[0]: _row_dict(row, SAMPLE_COLUMNS)
        for row in database.execute(f"SELECT {','.join(SAMPLE_COLUMNS)} FROM sensor_samples")
    }
    return faults, samples


def _expected_projections(sample):
    names = []
    if sample["temp_c"] is not None:
        names.append("temperature")
    if sample["humidity_pct"] is not None:
        names.append("humidity")
    if sample["heater_active"] == 1:
        names.append("heater-marker")
    return names


def _rehearsal_metadata(directory):
    root = _directory(directory, "rehearsal artifact directory")
    required = (
        "metadata.json",
        "snapshot.sqlite3",
        "mapping-manifest.json",
        "premap-evidence-manifest.json",
    )
    paths = {name: _regular(root / name, f"rehearsal {name}") for name in required}
    metadata, metadata_raw = _load_canonical(paths["metadata.json"], "rehearsal metadata")
    if metadata.get("mode") != "rehearsal" or metadata.get("activation_boundary") is not None:
        raise ValueError("rehearsal metadata is not a pre-fence rehearsal")
    hashes = {
        "rehearsal_metadata_sha256": sha256(metadata_raw),
        "rehearsal_snapshot_sha256": sha256(paths["snapshot.sqlite3"].read_bytes()),
        "rehearsal_mapping_manifest_sha256": sha256(paths["mapping-manifest.json"].read_bytes()),
        "premap_evidence_manifest_sha256": sha256(
            paths["premap-evidence-manifest.json"].read_bytes()
        ),
    }
    if metadata.get("snapshot_sha256") != hashes["rehearsal_snapshot_sha256"]:
        raise ValueError("rehearsal snapshot hash does not match metadata")
    if metadata.get("mapping_manifest_sha256") != hashes["rehearsal_mapping_manifest_sha256"]:
        raise ValueError("rehearsal mapping hash does not match metadata")
    if metadata.get("premap_evidence_manifest_sha256") != hashes["premap_evidence_manifest_sha256"]:
        raise ValueError("rehearsal premap hash does not match metadata")
    high_water = metadata.get("sensor_samples_high_water")
    if not isinstance(high_water, int) or isinstance(high_water, bool) or high_water < 0:
        raise ValueError("rehearsal sample high-water is invalid")
    return root, paths, metadata, hashes, high_water


def _fault_hash_for_mode(fault, mode):
    if mode == "PRE":
        if fault["resolved"] != 0:
            raise ValueError("reviewed fault is not unresolved in PRE mode")
        return sha256(canonical_bytes(fault))
    if fault["resolved"] != 1:
        raise ValueError("reviewed fault is not resolved in POST mode")
    restored = dict(fault)
    restored["resolved"] = 0
    return sha256(canonical_bytes(restored))


def _verify_accounting_state(database, manifest, mode):
    operation_id = manifest["operation_id"]
    activation_id = manifest["activation_id"]
    reviewed = tuple(entry["fault_id"] for entry in manifest["entries"])
    parent = database.execute(
        "SELECT operation_id,activation_id,contract_version,source_namespace,manifest_sha256,"
        "manifest_bytes,premap_evidence_manifest_sha256,rehearsal_metadata_sha256,"
        "rehearsal_snapshot_sha256,rehearsal_mapping_manifest_sha256,"
        "rehearsal_sensor_samples_high_water FROM sensor_migration_fault_manifests "
        "WHERE operation_id=? OR activation_id=?",
        (operation_id, activation_id),
    ).fetchall()
    bindings = database.execute(
        "SELECT operation_id,fault_id,sample_id,boundary,fault_row_sha256,sample_row_sha256,"
        "projection_name,legacy_id,allocation_kind FROM sensor_migration_fault_bindings "
        "WHERE fault_id IN (%s)" % ",".join("?" for _ in reviewed),
        reviewed,
    ).fetchall()
    epoch = database.execute(
        "SELECT activation_id,receipt_json FROM sensor_activation_epochs WHERE activation_id=?",
        (activation_id,),
    ).fetchall()
    if mode == "PRE":
        if parent or bindings or epoch:
            raise ValueError("manifest accounting already exists in PRE mode")
        if database.execute(
            "SELECT 1 FROM sensor_migration_fault_bindings WHERE fault_id IN (%s)" %
            ",".join("?" for _ in reviewed), reviewed
        ).fetchone():
            raise ValueError("reviewed fault has a binding under another operation")
        return
    if len(parent) != 1:
        raise ValueError("POST manifest parent is missing or duplicated")
    expected_hash = sha256(artifact_bytes(manifest))
    expected_parent = (
        operation_id, activation_id, manifest["contract_version"], manifest["source_namespace"],
        expected_hash, artifact_bytes(manifest), manifest["premap_evidence_manifest_sha256"],
        manifest["rehearsal_metadata_sha256"], manifest["rehearsal_snapshot_sha256"],
        manifest["rehearsal_mapping_manifest_sha256"], manifest["rehearsal_sensor_samples_high_water"],
    )
    if tuple(parent[0]) != expected_parent:
        raise ValueError("POST manifest parent differs from manifest")
    expected_bindings = []
    for entry in manifest["entries"]:
        for projection in entry["projections"]:
            expected_bindings.append((
                operation_id, entry["fault_id"], entry["sample_id"], entry["boundary"],
                entry["fault_row_sha256"], entry["sample_row_sha256"],
                projection["projection_name"], projection["legacy_id"], projection["allocation_kind"],
            ))
    if sorted(bindings) != sorted(expected_bindings) or len(bindings) != 22:
        raise ValueError("POST bindings do not exactly match manifest")
    if len(epoch) != 1 or not epoch[0][1]:
        raise ValueError("POST activation epoch is incomplete")
    try:
        envelope = json.loads(epoch[0][1])
        receipt = json.loads(envelope["receipt"])
    except (TypeError, KeyError, json.JSONDecodeError) as error:
        raise ValueError("POST activation receipt is invalid") from error
    if receipt.get("activation_id") != activation_id:
        raise ValueError("POST activation receipt identity differs from manifest")
    if database.execute(
        "SELECT 1 FROM sensor_migration_fault_bindings WHERE fault_id IN (%s) AND operation_id<>?" %
        ",".join("?" for _ in reviewed), (*reviewed, operation_id)
    ).fetchone():
        raise ValueError("reviewed fault has a binding under another operation")


def verify_manifest(database, manifest, *, rehearsal_artifact_dir, mode="PRE"):
    if mode not in ("PRE", "POST"):
        raise ValueError("manifest verification mode is invalid")
    validate_shape(manifest)
    root, paths, metadata, hashes, high_water = _rehearsal_metadata(rehearsal_artifact_dir)
    del root
    if manifest["source_namespace"] != metadata.get("source_namespace"):
        raise ValueError("fault manifest source namespace differs from rehearsal")
    for key, expected in hashes.items():
        if manifest[key] != expected:
            raise ValueError(f"fault manifest {key} differs from rehearsal")
    if manifest["rehearsal_sensor_samples_high_water"] != high_water:
        raise ValueError("fault manifest rehearsal high-water differs from rehearsal")
    faults, samples = _source_rows(database)
    unresolved = {fault_id for fault_id, fault in faults.items() if fault["resolved"] == 0}
    manifest_faults = {entry["fault_id"] for entry in manifest["entries"]}
    if mode == "PRE" and not manifest_faults <= unresolved:
        raise ValueError("fault manifest contains a missing or resolved fault")
    if len({entry["sample_id"] for entry in manifest["entries"]}) != len(manifest["entries"]):
        raise ValueError("fault manifest reuses a sample")
    rehearsal = sqlite3.connect(f"file:{paths['snapshot.sqlite3']}?mode=ro", uri=True)
    try:
        for entry in manifest["entries"]:
            fault = faults.get(entry["fault_id"])
            sample = samples.get(entry["sample_id"])
            if fault is None or sample is None:
                raise ValueError("fault manifest binding is missing source state")
            if fault["reason"] != "unprovisioned":
                raise ValueError("fault manifest contains a non-recoverable fault")
            lineage = (
                "producer_id",
                "generation_id",
                "config_revision_id",
                "calibration_revision_id",
                "omitted_event_count",
            )
            if any(fault[key] is not None for key in lineage):
                raise ValueError("unprovisioned fault already carries lineage or a count")
            if (fault["timestamp"], fault["terrarium"], fault["label"]) != (
                sample["timestamp"],
                sample["terrarium"],
                sample["label"],
            ):
                raise ValueError("fault and sample identities do not match exactly")
            if _fault_hash_for_mode(fault, mode) != entry["fault_row_sha256"]:
                raise ValueError("fault row hash differs from manifest")
            if sha256(canonical_bytes(sample)) != entry["sample_row_sha256"]:
                raise ValueError("sample row hash differs from manifest")
            mapped = database.execute(
                "SELECT 1 FROM sensor_sample_event_map WHERE sample_id=? LIMIT 1",
                (entry["sample_id"],),
            ).fetchone()
            if mapped:
                raise ValueError("accounted sample already has a canonical map")
            names = _expected_projections(sample)
            if [projection["projection_name"] for projection in entry["projections"]] != names:
                raise ValueError("fault manifest projections differ from source sample")
            for projection in entry["projections"]:
                expected = legacy_id_samples(
                    manifest["source_namespace"], entry["sample_id"], projection["projection_name"]
                )
                if projection["legacy_id"] != expected:
                    raise ValueError("fault manifest legacy identity is invalid")
            rehearsal_row = rehearsal.execute(
                f"SELECT {','.join(SAMPLE_COLUMNS)} FROM sensor_samples WHERE id=?",
                (entry["sample_id"],),
            ).fetchone()
            if entry["boundary"] == "rehearsal":
                if (
                    entry["sample_id"] > high_water
                    or rehearsal_row is None
                    or _row_dict(rehearsal_row, SAMPLE_COLUMNS) != sample
                ):
                    raise ValueError("rehearsal-bound sample is absent or changed")
            elif entry["sample_id"] <= high_water or rehearsal_row is not None:
                raise ValueError("post-rehearsal sample boundary is invalid")
    finally:
        rehearsal.close()
    _verify_accounting_state(database, manifest, mode)
    return True


def prepare(
    database_path, rehearsal_artifact_dir, binding_plan, operation_id, activation_id, output
):
    database_file = _regular(database_path, "database")
    plan, _raw = _load_canonical(binding_plan, "binding plan")
    if (
        not isinstance(plan, dict)
        or tuple(plan) != PLAN_KEYS
        or not isinstance(plan["source_namespace"], str)
        or not plan["source_namespace"]
    ):
        raise ValueError("binding plan shape is invalid")
    if not isinstance(plan["entries"], list) or not plan["entries"]:
        raise ValueError("binding plan entries are invalid")
    root, _paths, _metadata, hashes, high_water = _rehearsal_metadata(rehearsal_artifact_dir)
    with sqlite3.connect(f"file:{database_file}?mode=ro", uri=True) as database:
        faults, samples = _source_rows(database)
        entries = []
        if [entry.get("fault_id") for entry in plan["entries"]] != sorted(
            entry.get("fault_id") for entry in plan["entries"]
        ):
            raise ValueError("binding plan entries are not sorted")
        for binding in plan["entries"]:
            if tuple(binding) != PLAN_ENTRY_KEYS:
                raise ValueError("binding plan entry shape is invalid")
            fault = faults.get(binding["fault_id"])
            sample = samples.get(binding["sample_id"])
            if fault is None or sample is None:
                raise ValueError("binding plan source row is missing")
            projections = [
                {
                    "projection_name": name,
                    "legacy_id": legacy_id_samples(
                        plan["source_namespace"], binding["sample_id"], name
                    ),
                    "allocation_kind": "legacy_import",
                }
                for name in binding["projections"]
            ]
            entries.append(
                {
                    "fault_id": binding["fault_id"],
                    "sample_id": binding["sample_id"],
                    "boundary": "rehearsal"
                    if binding["sample_id"] <= high_water
                    else "post_rehearsal",
                    "fault_row_sha256": sha256(canonical_bytes(fault)),
                    "sample_row_sha256": sha256(canonical_bytes(sample)),
                    "projections": projections,
                }
            )
        manifest = {
            "contract_version": CONTRACT_VERSION,
            "operation_id": operation_id,
            "activation_id": activation_id,
            "source_namespace": plan["source_namespace"],
            "premap_evidence_manifest_sha256": hashes["premap_evidence_manifest_sha256"],
            "rehearsal_metadata_sha256": hashes["rehearsal_metadata_sha256"],
            "rehearsal_snapshot_sha256": hashes["rehearsal_snapshot_sha256"],
            "rehearsal_mapping_manifest_sha256": hashes["rehearsal_mapping_manifest_sha256"],
            "rehearsal_sensor_samples_high_water": high_water,
            "entries": entries,
        }
        verify_manifest(database, manifest, rehearsal_artifact_dir=root)
    return _atomic_new(output, artifact_bytes(manifest))


def export_manifest(database_path, operation_id, output):
    database_file = _regular(database_path, "database")
    with sqlite3.connect(f"file:{database_file}?mode=ro", uri=True) as database:
        row = database.execute(
            "SELECT manifest_bytes FROM sensor_migration_fault_manifests WHERE operation_id=?",
            (operation_id,),
        ).fetchone()
        if not row:
            raise ValueError("accounted manifest is missing")
        raw = bytes(row[0])
        parse_manifest_bytes(raw)
    return _atomic_new(output, raw)


def _parser():
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(dest="command", required=True)
    prepare_parser = subcommands.add_parser("prepare")
    prepare_parser.add_argument("--database", required=True)
    prepare_parser.add_argument("--rehearsal-artifact-dir", required=True)
    prepare_parser.add_argument("--binding-plan", required=True)
    prepare_parser.add_argument("--operation-id", required=True)
    prepare_parser.add_argument("--activation-id", required=True)
    prepare_parser.add_argument("--output", required=True)
    verify_parser = subcommands.add_parser("verify")
    verify_parser.add_argument("--database", required=True)
    verify_parser.add_argument("--rehearsal-artifact-dir", required=True)
    verify_parser.add_argument("--manifest", required=True)
    verify_parser.add_argument("--mode", choices=("PRE", "POST"), default="PRE")
    export_parser = subcommands.add_parser("export")
    export_parser.add_argument("--database", required=True)
    export_parser.add_argument("--operation-id", required=True)
    export_parser.add_argument("--output", required=True)
    return parser


def main(argv=None):
    try:
        arguments = _parser().parse_args(argv)
        if arguments.command == "prepare":
            prepare(
                arguments.database,
                arguments.rehearsal_artifact_dir,
                arguments.binding_plan,
                arguments.operation_id,
                arguments.activation_id,
                arguments.output,
            )
        elif arguments.command == "verify":
            manifest, raw = _load_canonical(arguments.manifest, "manifest")
            if artifact_bytes(manifest) != raw:
                raise ValueError("manifest bytes are not canonical")
            with sqlite3.connect(
                f"file:{_regular(arguments.database, 'database')}?mode=ro", uri=True
            ) as database:
                verify_manifest(
                    database, manifest, rehearsal_artifact_dir=arguments.rehearsal_artifact_dir,
                    mode=arguments.mode,
                )
        else:
            export_manifest(arguments.database, arguments.operation_id, arguments.output)
        return 0
    except (OSError, ValueError, sqlite3.Error, json.JSONDecodeError) as error:
        print(f"Fault recovery blocked: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
