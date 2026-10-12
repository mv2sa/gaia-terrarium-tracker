"""PR3a immutable snapshot and read-only migration artifact generator."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import stat
import sys
from pathlib import Path

try:  # Pi deployment imports these modules without the package prefix.
    from sensor_migration_contract import (
        MigrationBlockingError, _parse_canonical_json, canonical_json_bytes,
        parse_allocation_policy, parse_premap_evidence_manifest,
        parse_source_mapping_proof,
    )
    from sensor_migration_expected import (
        PROJ_HEATER_MARKER, PROJ_TEMPERATURE,
        allocate_unmapped_sequences, apply_final_mode_boundary,
        build_expected_ledger_bytes, build_expected_ledger_lines,
        build_legacy_heater_payload, build_legacy_reading_payload,
        build_mapping_manifest, build_dry_run_report, check_reverse_map_corruption,
        classify_timestamp, compute_dry_run_id, compute_payload_hash,
        enumerate_sensor_readings_projections_with_map,
        enumerate_sensor_samples_projections, legacy_id_readings,
        legacy_id_samples, parse_activation_receipt_payload,
        validate_mapped_sample, verify_premap_exemptions,
        resolve_timestamp, utc_to_observed_at_str,
    )
    from sensor_migration_snapshot import (
        MIGRATION_TABLES, RECOVERY_SUPPORTING_TABLES, SOURCE_INVENTORY_TABLES, SUPPORTING_TABLES,
        coverage_summary, schema_inventory, schema_inventory_fingerprint,
        take_snapshot,
    )
except ImportError:  # pragma: no cover - exercised by repository imports.
    from sensors.sensor_migration_contract import (
        MigrationBlockingError, _parse_canonical_json, canonical_json_bytes,
        parse_allocation_policy, parse_premap_evidence_manifest,
        parse_source_mapping_proof,
    )
    from sensors.sensor_migration_expected import (
        PROJ_HEATER_MARKER, PROJ_TEMPERATURE,
        allocate_unmapped_sequences, apply_final_mode_boundary,
        build_expected_ledger_bytes, build_expected_ledger_lines,
        build_legacy_heater_payload, build_legacy_reading_payload,
        build_mapping_manifest, build_dry_run_report, check_reverse_map_corruption,
        classify_timestamp, compute_dry_run_id, compute_payload_hash,
        enumerate_sensor_readings_projections_with_map,
        enumerate_sensor_samples_projections, legacy_id_readings,
        legacy_id_samples, parse_activation_receipt_payload,
        validate_mapped_sample, verify_premap_exemptions,
        resolve_timestamp, utc_to_observed_at_str,
    )
    from sensors.sensor_migration_snapshot import (
        MIGRATION_TABLES, RECOVERY_SUPPORTING_TABLES, SOURCE_INVENTORY_TABLES, SUPPORTING_TABLES,
        coverage_summary, schema_inventory, schema_inventory_fingerprint,
        take_snapshot,
    )

REQUIRED_INPUTS = ("allocation_policy", "source_mapping_proof", "premap_evidence_manifest")
ARTIFACT_NAMES = (
    "snapshot.sqlite3", "allocation-policy.json", "source-mapping-proof.json",
    "premap-evidence-manifest.json", "mapping-manifest.json", "expected-ledger.jsonl",
    "dry-run-report.json", "metadata.json",
)
FINAL_ARTIFACT_NAMES = ARTIFACT_NAMES[:-1] + ("fault-accounting-manifest.json", "metadata.json")
METADATA_KEYS = (
    "contract_version", "mode", "dry_run_id", "snapshot_sha256", "source_namespace",
    "source_timezone", "dst_policy", "activation_boundary", "source_schema",
    "source_schema_fingerprint_sha256", "source_inventory",
    "source_inventory_fingerprint_sha256", "supporting_schema_fingerprint_sha256",
    "sensor_samples_high_water", "sensor_readings_coverage",
    "sensor_readings_secondary_coverage", "allocation_policy_sha256",
    "source_mapping_proof_sha256", "premap_evidence_manifest_sha256",
    "mapping_manifest_sha256", "expected_ledger_root_sha256", "report_sha256",
)
FINAL_METADATA_KEYS = METADATA_KEYS[:21] + ("fault_accounting_manifest_sha256",) + METADATA_KEYS[21:]
MACHINE_ID_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
HEX_CHARS = frozenset("0123456789abcdef")
SENSOR_SAMPLE_COLUMNS = (
    "id", "timestamp", "terrarium", "label", "temp_c", "humidity_pct", "heater_active",
)
PRODUCTION_NODE_ID = "baf811fe7851f202d09710b7941d27de"
PRODUCTION_SCOPES = {
    ("ambient", "Terrarium room"): ("ambient-terrarium-room", "existing_exact"),
    ("ambient", "heater"): ("ambient-legacy-heater", "reserve_missing_exact_scope"),
    ("bicho-s-woodland", "Basking"): ("bicho-s-woodland-basking", "existing_exact"),
    ("bicho-s-woodland", "Cold side"): ("bicho-s-woodland-cold-side", "existing_exact"),
    ("bicho-s-woodland", "Hot side"): ("bicho-s-woodland-hot-side", "existing_exact"),
    ("bicho-s-woodland", "heater"): ("bicho-s-woodland-legacy-heater", "reserve_missing_exact_scope"),
    ("gaia", "Forest Floor"): ("gaia-legacy-forest-floor", "reserve_missing_exact_scope"),
    ("gaia", "Gaia Bask"): ("gaia-bask", "existing_exact"),
    ("gaia", "Gaia Canopy"): ("gaia-canopy", "existing_exact"),
    ("gaia", "Gaia Forest Floor"): ("gaia-forest-floor", "existing_exact"),
    ("gaia", "Gaia Mid Height"): ("gaia-mid-height", "existing_exact"),
    ("gaia", "Mid Tier"): ("gaia-legacy-mid-tier", "reserve_missing_exact_scope"),
    ("gaia", "Shaded Canopy"): ("gaia-legacy-shaded-canopy", "reserve_missing_exact_scope"),
    ("gaia", "Upper Perch"): ("gaia-legacy-upper-perch", "reserve_missing_exact_scope"),
    ("gaia", "heater"): ("gaia-legacy-heater", "reserve_missing_exact_scope"),
}
PROOF_EVIDENCE = (
    ("009f5783a48733ea350e8dd0a3385455f07e0e87", "Original onboarding and sensor schema semantics."),
    ("a07aa16d2167ff38234a1ac0e2d2e52ef33b19b3", "Legacy wide-table mapping to gaia predecessor labels."),
)
PREDECESSOR_PROOF = (
    ("upper_perch_temp", "upper-perch-temperature", "Upper Perch", "C"),
    ("upper_perch_hum", "upper-perch-humidity", "Upper Perch", "%"),
    ("shaded_canopy_temp", "shaded-canopy-temperature", "Shaded Canopy", "C"),
    ("shaded_canopy_hum", "shaded-canopy-humidity", "Shaded Canopy", "%"),
    ("mid_tier_temp", "mid-tier-temperature", "Mid Tier", "C"),
    ("mid_tier_hum", "mid-tier-humidity", "Mid Tier", "%"),
    ("forest_floor_temp", "forest-floor-temperature", "Forest Floor", "C"),
    ("forest_floor_hum", "forest-floor-humidity", "Forest Floor", "%"),
)


def _error(code: str) -> MigrationBlockingError:
    return MigrationBlockingError(code)


try:
    from sensor_migration_dry_run_verify import (
        _validate_reviewed_authority,
        _validate_fault_accounting,
        _sequence_coverage,
        verify_completed_run,
    )
except ImportError:
    from sensors.sensor_migration_dry_run_verify import (
        _validate_reviewed_authority,
        _validate_fault_accounting,
        _sequence_coverage,
        verify_completed_run,
    )


def _regular(path: str | Path, name: str) -> Path:
    value = Path(path)
    if not value.is_absolute():
        raise _error(f"{name}_not_absolute")
    try:
        info = os.lstat(value)
    except FileNotFoundError as exc:
        raise _error(f"{name}_missing") from exc
    if stat.S_ISLNK(info.st_mode):
        raise _error(f"{name}_symlink")
    if not stat.S_ISREG(info.st_mode):
        raise _error(f"{name}_not_regular")
    return value


def _read_input(path: str | Path, name: str) -> tuple[Path, bytes]:
    value = _regular(path, name)
    return value, value.read_bytes()





def _write_atomic(path: Path, data: bytes) -> None:
    partial = path.with_name(f".{path.name}.partial")
    fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(partial, path)
        os.chmod(path, 0o600)
    except Exception:
        try:
            partial.unlink()
        except OSError:
            pass
        raise


def _fsync_directory(directory: Path) -> None:
    fd = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _rows(database: sqlite3.Connection, table: str) -> list[dict]:
    cursor = database.execute(f'SELECT * FROM "{table}"')
    names = [column[0] for column in cursor.description]
    return [dict(zip(names, row)) for row in cursor]


def _scope_for_sample(row: dict, proof: dict, projection: str) -> tuple[str, str]:
    if projection == PROJ_HEATER_MARKER:
        mapping = proof["sensor_samples"]["heater-marker"]
        return row[mapping["terrarium_source"]], mapping["target_label"]
    mapping = proof["sensor_samples"][projection]
    return row[mapping["terrarium_source"]], row[mapping["label_source"]]


def _scope_set(samples: list[dict], readings: list[dict], proof: dict) -> set[tuple[str, str]]:
    result = set()
    for _, projection, row in enumerate_sensor_samples_projections(samples):
        if projection is not None:
            result.add(_scope_for_sample(row, proof, projection))
    mappings = [(entry["column"], entry["projection_name"]) for entry in proof["sensor_readings"]]
    for _, projection, _, _ in enumerate_sensor_readings_projections_with_map(readings, mappings):
        entry = next(item for item in proof["sensor_readings"] if item["projection_name"] == projection)
        result.add((entry["terrarium_id"], entry["label"]))
    return result


def _scope_policy(policy: dict) -> dict[tuple[str, str], dict]:
    return {(item["terrarium_id"], item["label"]): item for item in policy["scopes"]}


def _receipt(path: Path, database: sqlite3.Connection) -> tuple[bytes, dict, dict]:
    raw = path.read_bytes()
    envelope = _parse_canonical_json(raw, "activation receipt envelope")
    expected = ("receipt", "receipt_sha256", "signature", "signing_credential_id")
    if tuple(envelope) != expected:
        raise _error("receipt_envelope_keys")
    if (not isinstance(envelope["signing_credential_id"], str)
            or not envelope["signing_credential_id"]
            or any(char not in MACHINE_ID_CHARS for char in envelope["signing_credential_id"])):
        raise _error("receipt_signer")
    for field in ("receipt_sha256", "signature"):
        if (not isinstance(envelope[field], str) or len(envelope[field]) != 64
                or any(char not in HEX_CHARS for char in envelope[field])):
            raise _error(f"receipt_{field}")
    payload_bytes = envelope["receipt"].encode("utf-8")
    if hashlib.sha256(payload_bytes).hexdigest() != envelope["receipt_sha256"]:
        raise _error("receipt_payload_hash")
    payload = parse_activation_receipt_payload(envelope["receipt"])
    row = database.execute(
        "SELECT receipt_json FROM sensor_activation_epochs WHERE activation_id=?",
        (payload["activation_id"],),
    ).fetchone()
    durable = row[0] if row is not None else None
    if (not isinstance(durable, str) or "\n" in durable
            or durable.encode("utf-8") + b"\n" != raw):
        raise _error("receipt_durable_bytes")
    return raw, envelope, payload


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
            "SELECT " + ",".join(SENSOR_SAMPLE_COLUMNS)
            + " FROM sensor_samples WHERE id=?",
            (entry["sample_id"],),
        ).fetchall()
        if len(rows) != 1:
            raise _error("fault_accounting_sample_row")
        sample = dict(zip(SENSOR_SAMPLE_COLUMNS, rows[0]))
        canonical = (json.dumps(sample, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        if hashlib.sha256(canonical).hexdigest() != entry["sample_row_sha256"]:
            raise _error("fault_accounting_sample_row")
    return raw, digest


def _payload_for_legacy(projection: dict, allocation: dict, row: dict, proof: dict,
                        timezone: str, dst_policy: str) -> tuple[dict, str]:
    observed, _ = resolve_timestamp(row["timestamp"], timezone, dst_policy)
    common = dict(
        producer_id=allocation["producer_id"], generation_id=allocation["generation_id"],
        sequence=allocation["sequence"], terrarium_id=allocation["terrarium_id"],
        label=allocation["label"],
        sentinel_config_revision_id=allocation["sentinel_config_revision_id"],
        sentinel_calibration_revision_id=allocation["sentinel_calibration_revision_id"],
        observed_at_utc=utc_to_observed_at_str(observed), original_timestamp=row["timestamp"],
        source_timezone=timezone,
    )
    if projection["projection_name"] == PROJ_HEATER_MARKER:
        mapping = proof["sensor_samples"]["heater-marker"]
        payload = build_legacy_heater_payload(
            **common, heater_state=mapping["state"], heater_reason=mapping["reason"])
    else:
        mapping = proof["sensor_samples"][projection["projection_name"]]
        value = row["temp_c"] if projection["projection_name"] == PROJ_TEMPERATURE else row["humidity_pct"]
        payload = build_legacy_reading_payload(
            **common, calibrated_value=value, calibrated_unit=mapping["unit"])
    return payload, compute_payload_hash(payload)


def _predecessor_projection(row: dict, entry: dict, allocation: dict, timezone: str,
                            dst_policy: str) -> tuple[dict, str]:
    observed, _ = resolve_timestamp(row["timestamp"], timezone, dst_policy)
    payload = build_legacy_reading_payload(
        producer_id=allocation["producer_id"], generation_id=allocation["generation_id"],
        sequence=allocation["sequence"], terrarium_id=allocation["terrarium_id"],
        label=allocation["label"],
        sentinel_config_revision_id=allocation["sentinel_config_revision_id"],
        sentinel_calibration_revision_id=allocation["sentinel_calibration_revision_id"],
        observed_at_utc=utc_to_observed_at_str(observed), original_timestamp=row["timestamp"],
        source_timezone=timezone, calibrated_value=row[entry["column"]],
        calibrated_unit=entry["unit"],
    )
    return payload, compute_payload_hash(payload)


def _parse_event_json(row: dict) -> dict:
    try:
        event = __import__("json").loads(row["event_json"])
    except (TypeError, ValueError) as exc:
        raise _error("mapped_event_json") from exc
    if not isinstance(event, dict):
        raise _error("mapped_event_json")
    return event





def _capture_assignments(database: sqlite3.Connection) -> dict[tuple[str, str], dict]:
    return {(row["terrarium_id"], row["label"]): row
            for row in _rows(database, "sensor_capture_assignments") if row["slot"] == "active"}


def _validate_mapped(sample: dict, projection: str, map_row: dict, outbox: dict,
                     proof: dict, policy_scope: dict, capture_assignment: dict,
                     timezone: str, dst_policy: str) -> dict:
    expected = validate_mapped_sample(
        sample_id=sample["id"], projection_name=projection, map_row=map_row,
        outbox_row=outbox, source_row=sample, source_timezone=timezone,
        dst_policy=dst_policy, proof_scope=proof["sensor_samples"],
        scope_sentinel=policy_scope,
    )
    event = _parse_event_json(outbox)
    if compute_payload_hash(event) != outbox["payload_hash"]:
        raise _error("mapped_event_hash")
    for key in ("event_type", "producer_id", "generation_id", "sequence"):
        if event.get(key) != outbox.get(key):
            raise _error("mapped_event_fields")
    if (event.get("config_revision_id") != capture_assignment["config_revision_id"]
            or event.get("calibration_revision_id") != capture_assignment["calibration_revision_id"]):
        raise _error("mapped_revision_ids")
    try:
        config_hash = hashlib.sha256(bytes.fromhex(capture_assignment["config_hex"])).hexdigest()
        calibration_hash = hashlib.sha256(bytes.fromhex(capture_assignment["calibration_hex"])).hexdigest()
    except (ValueError, TypeError) as exc:
        raise _error("capture_revision_bytes") from exc
    if (config_hash != capture_assignment["config_revision_sha256"]
            or calibration_hash != capture_assignment["calibration_revision_sha256"]):
        raise _error("capture_revision_hash")
    expected["sentinel_config_revision_id"] = policy_scope["sentinel_config_revision_id"]
    expected["sentinel_config_revision_sha256"] = policy_scope["sentinel_config_revision_sha256"]
    expected["sentinel_calibration_revision_id"] = policy_scope["sentinel_calibration_revision_id"]
    expected["sentinel_calibration_revision_sha256"] = policy_scope["sentinel_calibration_revision_sha256"]
    return expected


def _build_manifest(allocations: list[dict], mapped: list[dict]) -> dict:
    """Use the core manifest shape and retain mapped entries explicitly.

    Older reconciled cores accepted ``mapped_results`` but did not append them;
    this integration owns publication and therefore fails closed unless both
    result classes are represented in the retained manifest.
    """
    manifest = build_mapping_manifest(allocations, mapped)
    entries = list(manifest["entries"])
    seen_legacy = {entry["legacy_id"] for entry in entries}
    seen_events = {entry["event_id"] for entry in entries}
    for result in mapped:
        entry = {
            "legacy_id": result["legacy_id"], "event_id": result["event_id"],
            "producer_id": result["producer_id"], "generation_id": result["generation_id"],
            "sequence": result["sequence"],
            "sentinel_config_revision_id": result["sentinel_config_revision_id"],
            "sentinel_config_revision_sha256": result["sentinel_config_revision_sha256"],
            "sentinel_calibration_revision_id": result["sentinel_calibration_revision_id"],
            "sentinel_calibration_revision_sha256": result["sentinel_calibration_revision_sha256"],
        }
        if entry["legacy_id"] in seen_legacy or entry["event_id"] in seen_events:
            raise _error("manifest_identity_collision")
        entries.append(entry)
        seen_legacy.add(entry["legacy_id"])
        seen_events.add(entry["event_id"])
    entries.sort(key=lambda item: item["legacy_id"].encode("utf-8"))
    return {"entries": entries}


def _index_unmapped_sources(unmapped: list[dict]) -> dict[str, dict]:
    """Build the single linear-time lookup used while materializing allocated payloads."""
    indexed = {row["legacy_id"]: row for row in unmapped}
    if len(indexed) != len(unmapped):
        raise _error("duplicate_unmapped_legacy_id")
    return indexed


def _enumerate(database: sqlite3.Connection, samples: list[dict], readings: list[dict],
               proof: dict, policy: dict, namespace: str, timezone: str, dst_policy: str,
               selected_maps: dict[tuple[str, str, int], dict], outbox_by: dict,
               blockers: list[str]) -> tuple[list[dict], dict, dict, dict, int, list[dict]]:
    scopes = _scope_policy(policy)
    unmapped, mapped, hashes = [], [], {}
    projection_counts, timestamp_counts, examples = {}, {}, []
    zero_rows = 0
    sample_maps = {(row["sample_id"], row["projection_name"]): row for row in _rows(database, "sensor_sample_event_map")}
    assignments = _capture_assignments(database)
    for row in samples:
        classification = classify_timestamp(row["timestamp"], timezone)
        timestamp_counts[classification] = timestamp_counts.get(classification, 0) + 1
        emitted = list(enumerate_sensor_samples_projections([row]))
        try:
            resolve_timestamp(row["timestamp"], timezone, dst_policy)
        except MigrationBlockingError:
            blockers.append("timestamp_blocked")
            if emitted and emitted[0][1] is not None:
                continue
        if emitted and emitted[0][1] is None:
            zero_rows += 1
            continue
        for sample_id, projection, source in emitted:
            scope_key = _scope_for_sample(source, proof, projection)
            scope = scopes.get(scope_key)
            if scope is None:
                blockers.append("projection_scope")
                continue
            legacy = legacy_id_samples(namespace, sample_id, projection)
            if len(examples) < 20:
                examples.append({"legacy_id": legacy, "table": "sensor_samples",
                                 "projection_name": projection,
                                 "timestamp_classification": classification})
            key = (sample_id, projection)
            map_row = sample_maps.get(key)
            if map_row is not None:
                triple = (map_row["producer_id"], map_row["generation_id"], map_row["sequence"])
                if triple not in selected_maps:
                    unmapped.append({"table": "sensor_samples", "pk_bytes": str(sample_id).encode(),
                                     "pk_kind": "sqlite-integer", "projection_name": projection,
                                     "source_namespace": namespace, "terrarium_id": scope_key[0],
                                     "label": scope_key[1], "legacy_id": legacy, "source": source})
                else:
                    try:
                        outbox_row = outbox_by.get(triple)
                        assignment = assignments.get(scope_key)
                        if outbox_row is None or assignment is None:
                            raise _error("mapped_relation_missing")
                        result = _validate_mapped(source, projection, map_row,
                                                  outbox_row, proof, scope, assignment,
                                                  timezone, dst_policy)
                        result["legacy_id"] = legacy
                        mapped.append(result)
                        hashes[legacy] = result["payload_hash"]
                    except MigrationBlockingError:
                        blockers.append("mapped_projection")
                projection_counts[projection] = projection_counts.get(projection, 0) + 1
                continue
            unmapped.append({"table": "sensor_samples", "pk_bytes": str(sample_id).encode(),
                             "pk_kind": "sqlite-integer", "projection_name": projection,
                             "source_namespace": namespace, "terrarium_id": scope_key[0],
                             "label": scope_key[1], "legacy_id": legacy, "source": source})
            projection_counts[projection] = projection_counts.get(projection, 0) + 1
    mappings = [(entry["column"], entry["projection_name"]) for entry in proof["sensor_readings"]]
    blocked_reading_timestamps = set()
    for source in readings:
        classification = classify_timestamp(source["timestamp"], timezone)
        timestamp_counts[classification] = timestamp_counts.get(classification, 0) + 1
        try:
            resolve_timestamp(source["timestamp"], timezone, dst_policy)
        except MigrationBlockingError:
            blockers.append("timestamp_blocked")
            blocked_reading_timestamps.add(source["timestamp"])
    for blob, projection, column, source in enumerate_sensor_readings_projections_with_map(readings, mappings):
        if source["timestamp"] in blocked_reading_timestamps:
            continue
        entry = next(item for item in proof["sensor_readings"] if item["projection_name"] == projection)
        scope_key = (entry["terrarium_id"], entry["label"])
        scope = scopes.get(scope_key)
        if scope is None:
            blockers.append("predecessor_scope")
            continue
        legacy = legacy_id_readings(namespace, blob, projection)
        classification = classify_timestamp(source["timestamp"], timezone)
        if len(examples) < 20:
            examples.append({"legacy_id": legacy, "table": "sensor_readings",
                             "projection_name": projection,
                             "timestamp_classification": classification})
        unmapped.append({"table": "sensor_readings", "pk_bytes": blob, "pk_kind": "sqlite-text",
                         "projection_name": projection, "source_namespace": namespace,
                         "terrarium_id": scope_key[0], "label": scope_key[1], "legacy_id": legacy,
                         "source": source, "entry": entry})
        projection_counts[projection] = projection_counts.get(projection, 0) + 1
    allocations = allocate_unmapped_sequences(unmapped, scopes)
    unmapped_by_legacy_id = _index_unmapped_sources(unmapped)
    for item in allocations:
        source = unmapped_by_legacy_id.get(item["legacy_id"])
        if source is None:
            raise _error("allocation_source_missing")
        payload, payload_hash = (_predecessor_projection(source["source"], source["entry"], item,
                                                          timezone, dst_policy)
                                 if source["table"] == "sensor_readings" else
                                 _payload_for_legacy(source, item, source["source"], proof,
                                                      timezone, dst_policy))
        item["payload_hash"] = payload_hash
        hashes[item["legacy_id"]] = payload_hash
    consumed = {(row["producer_id"], row["generation_id"], row["sequence"]) for row in mapped}
    if consumed != set(selected_maps):
        blockers.append("map_consumption_mismatch")
    return allocations, mapped, hashes, projection_counts, timestamp_counts, zero_rows, examples


def _selected_outbox(receipt: dict | None, rows: list[dict], maps: dict) -> tuple[list[dict], dict]:
    if receipt is None:
        return rows, maps
    _, selected, selected_maps = apply_final_mode_boundary(
        receipt, set(), rows, maps)
    return selected, selected_maps


def _metadata(run_dir: Path, mode: str, dry_id: str, snapshot_hash: str, namespace: str,
              timezone: str, dst_policy: str, receipt: tuple | None, source_high_water: int,
              source_schema: dict, source_inventory: dict, supporting_schema: dict,
              coverage: dict, policy_hash: str, proof_hash: str, premap_hash: str,
              manifest_hash: str, ledger_hash: str, report_hash: str) -> dict:
    boundary = None
    if receipt is not None:
        _, envelope, payload = receipt
        boundary = {"activation_id": payload["activation_id"],
                    "receipt_sha256": envelope["receipt_sha256"],
                    "final_sample_high_water": payload["final_sample_high_water"],
                    "old_producer_watermarks": payload["old_producer_watermarks"]}
    return {
        "contract_version": "bw07-pr3a-metadata-v2", "mode": mode, "dry_run_id": dry_id,
        "snapshot_sha256": snapshot_hash, "source_namespace": namespace,
        "source_timezone": timezone, "dst_policy": dst_policy,
        "activation_boundary": boundary, "source_schema": source_schema,
        "source_schema_fingerprint_sha256": schema_inventory_fingerprint(source_schema),
        "source_inventory": source_inventory,
        "source_inventory_fingerprint_sha256": schema_inventory_fingerprint(source_inventory),
        "supporting_schema_fingerprint_sha256": schema_inventory_fingerprint(supporting_schema),
        "sensor_samples_high_water": source_high_water,
        "sensor_readings_coverage": coverage["sensor_readings"],
        "sensor_readings_secondary_coverage": coverage["sensor_readings_secondary"],
        "allocation_policy_sha256": policy_hash,
        "source_mapping_proof_sha256": proof_hash,
        "premap_evidence_manifest_sha256": premap_hash,
        "mapping_manifest_sha256": manifest_hash,
        "expected_ledger_root_sha256": ledger_hash, "report_sha256": report_hash,
    }


def run(args: argparse.Namespace) -> int:
    source = _regular(args.source_db, "source_db")
    output = Path(args.output_dir)
    if not output.is_absolute() or output.exists():
        raise _error("output_dir_invalid")
    if args.mode == "final" and not args.activation_receipt:
        raise _error("receipt_required")
    if args.mode == "final" and not args.fault_accounting_manifest:
        raise _error("fault_accounting_manifest_required")
    if args.mode == "rehearsal" and args.activation_receipt:
        raise _error("receipt_forbidden")
    inputs = {name: _read_input(getattr(args, name), name) for name in REQUIRED_INPUTS}
    policy = parse_allocation_policy(inputs["allocation_policy"][1])
    proof = parse_source_mapping_proof(inputs["source_mapping_proof"][1])
    premap = parse_premap_evidence_manifest(inputs["premap_evidence_manifest"][1])
    if len(premap["entries"]) != 496:
        raise _error("premap_manifest_count")
    namespace = args.source_namespace
    if any(item["source_namespace"] != namespace for item in (policy, proof, premap)):
        raise _error("namespace_mismatch")
    _validate_reviewed_authority(policy, proof)
    receipt_path = None
    if args.activation_receipt:
        receipt_path = _regular(args.activation_receipt, "activation_receipt")
    snapshot = take_snapshot(source, output, pages=256, sleep=0.025)
    database = sqlite3.connect(
        f"file:{snapshot['snapshot_path']}?mode=ro&immutable=1", uri=True)
    blockers: list[str] = []
    try:
        supporting_tables = RECOVERY_SUPPORTING_TABLES if args.mode == "final" else SUPPORTING_TABLES
        names = (*MIGRATION_TABLES, *supporting_tables, "sensor_readings_secondary")
        present = {row[0] for row in database.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if not set(names).issubset(present):
            blockers.append("missing_required_table")
        if not database.execute(
                "SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id=?",
                ("bw07-pr3-1d-map-v1",)).fetchone():
            blockers.append("migration_marker_missing")
        samples, readings = _rows(database, "sensor_samples"), _rows(database, "sensor_readings")
        secondary = _rows(database, "sensor_readings_secondary")
        source_high_water = max((row["id"] for row in samples), default=0)
        if secondary:
            blockers.append("secondary_nonempty")
        all_maps = _rows(database, "sensor_sample_event_map")
        all_map_by_triple = {(row["producer_id"], row["generation_id"], row["sequence"]): row
                             for row in all_maps}
        all_outbox = _rows(database, "sensor_outbox")
        sequence_rows = _rows(database, "sensor_outbox_sequences")
        receipt = _receipt(receipt_path, database) if args.mode == "final" else None
        if args.mode == "rehearsal":
            if _rows(database, "sensor_activation_epochs") or _rows(database, "sensor_generation_seals"):
                blockers.append("rehearsal_activation_state")
            selected_outbox, selected_maps = all_outbox, all_map_by_triple
            selected_samples = samples
            sequence_limits = {(row["producer_id"], row["generation_id"]): row["last_sequence"]
                               for row in sequence_rows}
        else:
            seals = _rows(database, "sensor_generation_seals")
            expected_seals = [
                {"activation_id": receipt[2]["activation_id"], "producer_id": row["producer_id"],
                 "generation_id": row["generation_id"], "final_sequence": row["final_sequence"]}
                for row in receipt[2]["old_producer_watermarks"]
            ]
            seals.sort(key=lambda row: (row["producer_id"].encode(), row["generation_id"].encode()))
            if seals != expected_seals:
                blockers.append("generation_seals_mismatch")
            selected_samples, selected_outbox, selected_maps = apply_final_mode_boundary(
                receipt[2], {row["id"] for row in samples}, all_outbox, all_map_by_triple)
            samples = [row for row in samples if row["id"] in selected_samples]
            source_high_water = receipt[2]["final_sample_high_water"]
            sequence_limits = {(row["producer_id"], row["generation_id"]): row["final_sequence"]
                               for row in receipt[2]["old_producer_watermarks"]}
        try:
            _sequence_coverage(selected_outbox, sequence_limits)
        except MigrationBlockingError:
            blockers.append("outbox_sequence_hole")
        premap_triples = {(item["producer_id"], item["generation_id"], item["sequence"])
                         for item in premap["entries"]}
        premap_rows = [row for row in selected_outbox if (row["producer_id"], row["generation_id"],
                                                         row["sequence"]) in premap_triples]
        try:
            exempt = verify_premap_exemptions(premap, premap_rows, selected_maps)
            check_reverse_map_corruption(selected_outbox, selected_maps, exempt)
        except MigrationBlockingError:
            blockers.append("outbox_reverse_map")
        expected_scopes = _scope_set(samples, readings, proof)
        policy_scopes = {(item["terrarium_id"], item["label"]) for item in policy["scopes"]}
        if expected_scopes != policy_scopes:
            blockers.append("allocation_scope_set")
        allocations, mapped, hashes, projection_counts, timestamp_counts, zero_rows, examples = _enumerate(
            database, samples, readings, proof, policy, namespace, args.source_timezone,
            args.dst_policy, selected_maps, {(
                row["producer_id"], row["generation_id"], row["sequence"]): row
                for row in selected_outbox}, blockers)
        manifest = _build_manifest(allocations, mapped)
        manifest_bytes = canonical_json_bytes(manifest)
        ledger_lines = build_expected_ledger_lines(manifest["entries"], hashes)
        ledger_bytes = build_expected_ledger_bytes(ledger_lines)
        manifest_hash = hashlib.sha256(manifest_bytes).hexdigest()
        ledger_hash = hashlib.sha256(ledger_bytes).hexdigest()
        policy_hash = hashlib.sha256(inputs["allocation_policy"][1]).hexdigest()
        proof_hash = hashlib.sha256(inputs["source_mapping_proof"][1]).hexdigest()
        premap_hash = hashlib.sha256(inputs["premap_evidence_manifest"][1]).hexdigest()
        accounting_bytes = accounting_hash = None
        if args.mode == "final":
            accounting_bytes, accounting_hash = _validate_fault_accounting(
                _regular(args.fault_accounting_manifest, "fault_accounting_manifest"),
                database, receipt, namespace)
            accounting = _parse_canonical_json(accounting_bytes, "fault-accounting-manifest")
            if accounting["premap_evidence_manifest_sha256"] != premap_hash:
                raise _error("fault_accounting_premap_mismatch")
            accounting_legacy_ids = {
                projection["legacy_id"]
                for entry in accounting["entries"]
                for projection in entry["projections"]
            }
            generated_legacy_ids = {item["legacy_id"] for item in allocations}
            if not accounting_legacy_ids.issubset(generated_legacy_ids):
                raise _error("fault_accounting_lineage")
        dry_id = compute_dry_run_id(snapshot["sha256"], args.source_timezone, args.dst_policy,
                                     policy_hash, premap_hash, manifest_hash, ledger_hash,
                                     accounting_hash)
        report = build_dry_run_report(
            dry_run_id=dry_id,
            source_counts={"sensor_readings": len(readings), "sensor_samples": len(samples)},
            projection_counts=projection_counts,
            allocation_counts={"legacy": len(allocations), "mapped": len(mapped)},
            timestamp_classifications=timestamp_counts, zero_projection_rows=zero_rows,
            blockers=sorted(set(blockers)), examples=sorted(examples, key=lambda item: item["legacy_id"]),
        )
        generated = {
            "allocation-policy.json": inputs["allocation_policy"][1],
            "source-mapping-proof.json": inputs["source_mapping_proof"][1],
            "premap-evidence-manifest.json": inputs["premap_evidence_manifest"][1],
            "mapping-manifest.json": manifest_bytes, "expected-ledger.jsonl": ledger_bytes,
            "dry-run-report.json": canonical_json_bytes(report),
        }
        if accounting_bytes is not None:
            generated["fault-accounting-manifest.json"] = accounting_bytes
        for name, content in generated.items():
            _write_atomic(output / name, content)
        _fsync_directory(output)
        if blockers:
            return 1
        source_schema = schema_inventory(snapshot["snapshot_path"], MIGRATION_TABLES)
        source_inventory = schema_inventory(snapshot["snapshot_path"], SOURCE_INVENTORY_TABLES)
        supporting_schema = schema_inventory(snapshot["snapshot_path"], supporting_tables)
        metadata = _metadata(
            output, args.mode, dry_id, snapshot["sha256"], namespace, args.source_timezone,
            args.dst_policy, receipt, source_high_water, source_schema, source_inventory,
            supporting_schema, coverage_summary(snapshot["snapshot_path"],
                                                ("sensor_readings", "sensor_readings_secondary")),
            policy_hash, proof_hash, premap_hash, manifest_hash, ledger_hash,
            hashlib.sha256(generated["dry-run-report.json"]).hexdigest())
        if accounting_hash is not None:
            metadata["contract_version"] = "bw07-pr3a-metadata-v3"
            metadata["fault_accounting_manifest_sha256"] = accounting_hash
            metadata = {key: metadata[key] for key in FINAL_METADATA_KEYS}
        _write_atomic(output / "metadata.json", canonical_json_bytes(metadata))
        _fsync_directory(output)
        return 0
    finally:
        database.close()





def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("rehearsal", "final"), required=True)
    parser.add_argument("--source-db", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--source-namespace", required=True)
    parser.add_argument("--source-timezone", required=True)
    parser.add_argument("--dst-policy", required=True)
    parser.add_argument("--allocation-policy", required=True)
    parser.add_argument("--source-mapping-proof", required=True)
    parser.add_argument("--premap-evidence-manifest", required=True)
    parser.add_argument("--activation-receipt")
    parser.add_argument("--fault-accounting-manifest")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        return run(_parser().parse_args(argv))
    except MigrationBlockingError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except (OSError, sqlite3.Error, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

__all__ = [
    "_validate_reviewed_authority",
    "_validate_fault_accounting",
    "_sequence_coverage",
    "verify_completed_run",
]
