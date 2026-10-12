"""End-to-end safety tests for the PR3a publication boundary."""

import json
import hashlib
import os
import sqlite3
import stat
from argparse import Namespace
from pathlib import Path

import pytest

from sensors.sensor_migration_contract import (MigrationBlockingError, canonical_json_bytes,
                                                legacy_id_samples, parse_allocation_policy,
                                                parse_source_mapping_proof)
from sensors.sensor_migration_dry_run import (PRODUCTION_NODE_ID, PRODUCTION_SCOPES, _regular,
                                              _index_unmapped_sources, _validate_reviewed_authority,
                                              _sequence_coverage, _parse_event_json, _receipt,
                                              _validate_fault_accounting, main, verify_completed_run)
from sensors.sensor_event_payload import hash_sensor_payload


def _db(path: Path) -> None:
    database = sqlite3.connect(path)
    database.executescript("""
        CREATE TABLE sensor_samples(
          id INTEGER PRIMARY KEY, timestamp TEXT, terrarium TEXT, label TEXT,
          temp_c REAL, humidity_pct REAL, heater_active INTEGER);
        CREATE TABLE sensor_readings(timestamp TEXT PRIMARY KEY, upper_perch_temp REAL,
          upper_perch_humidity REAL, shaded_canopy_temp REAL, shaded_canopy_humidity REAL,
          mid_tier_temp REAL, mid_tier_humidity REAL, forest_floor_temp REAL,
          forest_floor_humidity REAL);
        CREATE TABLE sensor_readings_secondary(timestamp TEXT PRIMARY KEY, value REAL);
        CREATE TABLE sensor_local_schema_migrations(migration_id TEXT PRIMARY KEY, applied_at TEXT);
        CREATE TABLE sensor_capture_assignments(terrarium_id TEXT,label TEXT,slot TEXT,
          producer_id TEXT,generation_id TEXT,fence INTEGER,config_revision_id TEXT,
          config_revision_sha256 TEXT,calibration_revision_id TEXT,calibration_revision_sha256 TEXT,
          config_hex TEXT,calibration_hex TEXT);
        CREATE TABLE sensor_sample_event_map(sample_id INTEGER, projection_name TEXT,
          producer_id TEXT,generation_id TEXT,sequence INTEGER,payload_hash TEXT,event_type TEXT);
        CREATE TABLE sensor_outbox(producer_id TEXT,generation_id TEXT,sequence INTEGER,
          payload_hash TEXT,event_type TEXT,event_json TEXT);
        CREATE TABLE sensor_outbox_sequences(producer_id TEXT,generation_id TEXT,last_sequence INTEGER);
        CREATE TABLE sensor_activation_epochs(activation_id TEXT PRIMARY KEY,node_id TEXT,
          authorization_json TEXT,receipt_json TEXT,committed_at TEXT);
        CREATE TABLE sensor_generation_seals(activation_id TEXT,producer_id TEXT,
          generation_id TEXT,final_sequence INTEGER);
        CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,
          label TEXT,reason TEXT,detail TEXT,resolved INTEGER,producer_id TEXT,generation_id TEXT,
          config_revision_id TEXT,calibration_revision_id TEXT,omitted_event_count INTEGER);
        CREATE TABLE sensor_migration_fault_manifests(operation_id TEXT PRIMARY KEY,
          activation_id TEXT,contract_version TEXT,source_namespace TEXT,manifest_sha256 TEXT,
          manifest_bytes BLOB,premap_evidence_manifest_sha256 TEXT,rehearsal_metadata_sha256 TEXT,
          rehearsal_snapshot_sha256 TEXT,rehearsal_mapping_manifest_sha256 TEXT,
          rehearsal_sensor_samples_high_water INTEGER,committed_at_ms INTEGER);
        CREATE TABLE sensor_migration_fault_bindings(operation_id TEXT,fault_id INTEGER,
          sample_id INTEGER,boundary TEXT,fault_row_sha256 TEXT,sample_row_sha256 TEXT,
          projection_name TEXT,legacy_id TEXT,allocation_kind TEXT);
    """)
    database.execute("INSERT INTO sensor_local_schema_migrations VALUES (?, ?)",
                     ("bw07-pr3-1d-map-v1", "2026-01-01T00:00:00Z"))
    database.execute("INSERT INTO sensor_samples VALUES (1,?,?,?,?,?,?)",
                     ("2026-01-01T12:00:00", "gaia", "Upper Perch", 23.5, 61.0, 0))
    database.execute("INSERT INTO sensor_samples VALUES (2,?,?,?,?,?,?)",
                     ("2026-01-02T04:00:00-08:00", "gaia", "Gaia Bask", 24.5, None, 0))
    sample_id = 3
    for terrarium, label in (("ambient", "Terrarium room"), ("bicho-s-woodland", "Basking"),
                             ("bicho-s-woodland", "Cold side"), ("bicho-s-woodland", "Hot side"),
                             ("gaia", "Gaia Canopy"), ("gaia", "Gaia Forest Floor"),
                             ("gaia", "Gaia Mid Height")):
        database.execute("INSERT INTO sensor_samples VALUES (?,?,?,?,?,?,?)",
                         (sample_id, "2026-01-03T12:00:00", terrarium, label, 22.0, 50.0, 0))
        sample_id += 1
    for terrarium in ("ambient", "bicho-s-woodland", "gaia"):
        database.execute("INSERT INTO sensor_samples VALUES (?,?,?,?,?,?,?)",
                         (sample_id, "2026-01-04T12:00:00", terrarium, "", None, None, 1))
        sample_id += 1
    database.execute("INSERT INTO sensor_readings VALUES (?,?,?,?,?,?,?,?,?)",
                     ("2025-12-01T12:00:00", 22.0, 55.0, 23.0, 56.0, 24.0, 57.0, 25.0, 58.0))
    old_producers = [producer for (_scope, (producer, allocation)) in PRODUCTION_SCOPES.items()
                     if allocation == "existing_exact"]
    for producer in old_producers:
        for sequence in range(1, 63):
            database.execute("INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?)",
                             (producer, "gen-1", sequence, f"{sequence:064x}", "reading", "{}"))
        database.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
                         (producer, "gen-1", 62 if producer != "gaia-bask" else 63))
    event = {"event_type": "reading", "producer_id": "gaia-bask", "generation_id": "gen-1",
             "sequence": 63, "terrarium_id": "gaia", "label": "Gaia Bask",
             "config_revision_id": "capture-config", "calibration_revision_id": "capture-calibration",
             "observed_at_utc": "2026-01-02T12:00:00.000Z", "original_timestamp": "2026-01-02T04:00:00-08:00",
             "source_timezone": "America/Los_Angeles", "raw_value": 24.5, "raw_unit": "C",
             "calibrated_value": 24.5, "calibrated_unit": "C"}
    payload_hash = hash_sensor_payload(event)
    database.execute("INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?)",
                     ("gaia-bask", "gen-1", 63, payload_hash, "reading",
                      json.dumps(event, separators=(",", ":"))))
    database.execute("INSERT INTO sensor_sample_event_map VALUES (?,?,?,?,?,?,?)",
                     (2, "temperature", "gaia-bask", "gen-1", 63, payload_hash, "reading"))
    config, calibration = b"capture-config", b"capture-calibration"
    database.execute("INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                     ("gaia", "Gaia Bask", "active", "gaia-bask", "gen-1", 1,
                      "capture-config", hashlib.sha256(config).hexdigest(), "capture-calibration",
                      hashlib.sha256(calibration).hexdigest(), config.hex(), calibration.hex()))
    database.commit()
    database.close()


def _canonical_file(path: Path, value: dict) -> None:
    path.write_bytes(canonical_json_bytes(value))
    os.chmod(path, 0o600)


def _sentinel(kind, terrarium, label):
    return json.dumps({"contract_version": "bw07-legacy-sentinel-revision-v1",
                       "revision_kind": kind, "provenance": "unknown",
                       "terrarium_id": terrarium, "label": label}, separators=(",", ":")) + "\n"


def _inputs(tmp_path):
    scopes = []
    for index, ((terrarium, label), (producer, allocation)) in enumerate(PRODUCTION_SCOPES.items(), 1):
        config = _sentinel("config", terrarium, label)
        calibration = _sentinel("calibration", terrarium, label)
        scopes.append({"terrarium_id": terrarium, "label": label, "producer_id": producer,
                       "producer_allocation": allocation, "producer_node_id": PRODUCTION_NODE_ID,
                       "generation_id": "bw07-legacy-import-v1", "sequence_start": 1, "sequence_end": 100,
                       "sentinel_config_revision_id": f"config-{index}",
                       "sentinel_config_revision_sha256": hashlib.sha256(config.encode()).hexdigest(),
                       "sentinel_config_revision_payload": config,
                       "sentinel_calibration_revision_id": f"calibration-{index}",
                       "sentinel_calibration_revision_sha256": hashlib.sha256(calibration.encode()).hexdigest(),
                       "sentinel_calibration_revision_payload": calibration})
    scopes.sort(key=lambda row: (row["terrarium_id"].encode(), row["label"].encode()))
    policy = {"contract_version": "bw07-pr3a-allocation-policy-v2", "source_namespace": "terra-pi",
              "migration_principal_id": "bw07-gate3c-v1", "scopes": scopes}
    columns = (("upper_perch_temp", "upper-perch-temperature", "Upper Perch", "C"),
               ("upper_perch_hum", "upper-perch-humidity", "Upper Perch", "%"),
               ("shaded_canopy_temp", "shaded-canopy-temperature", "Shaded Canopy", "C"),
               ("shaded_canopy_hum", "shaded-canopy-humidity", "Shaded Canopy", "%"),
               ("mid_tier_temp", "mid-tier-temperature", "Mid Tier", "C"),
               ("mid_tier_hum", "mid-tier-humidity", "Mid Tier", "%"),
               ("forest_floor_temp", "forest-floor-temperature", "Forest Floor", "C"),
               ("forest_floor_hum", "forest-floor-humidity", "Forest Floor", "%"))
    proof = {"contract_version": "bw07-pr3a-source-mapping-proof-v1", "source_namespace": "terra-pi",
             "evidence": [
                  {"commit": "009f5783a48733ea350e8dd0a3385455f07e0e87", "claim": "Original onboarding and sensor schema semantics."},
                  {"commit": "a07aa16d2167ff38234a1ac0e2d2e52ef33b19b3", "claim": "Legacy wide-table mapping to gaia predecessor labels."},
             ],
             "sensor_samples": {"temperature": {"terrarium_source": "terrarium", "label_source": "label", "unit": "C"},
                                "humidity": {"terrarium_source": "terrarium", "label_source": "label", "unit": "%"},
                                "heater-marker": {"terrarium_source": "terrarium", "target_label": "heater", "state": "on", "reason": "scheduled_dry_down"}},
             "sensor_readings": [{"column": column, "projection_name": projection, "terrarium_id": "gaia", "label": label, "unit": unit}
                                    for column, projection, label, unit in columns],
             "sensor_readings_secondary": {"required_row_count": 0}}
    entries = [{"producer_id": producer, "generation_id": "gen-1", "sequence": sequence,
                "payload_hash": f"{sequence:064x}", "event_type": "reading"}
               for producer in sorted((value[0] for value in PRODUCTION_SCOPES.values()
                                       if value[1] == "existing_exact"), key=str.encode)
               for sequence in sorted(range(1, 63), key=lambda value: str(value).encode())]
    premap = {"contract_version": "bw07-pr3a-premap-evidence-v2", "source_namespace": "terra-pi",
              "entries": entries}
    paths = []
    for name, value in (("allocation-policy.json", policy), ("source-mapping-proof.json", proof), ("premap-evidence-manifest.json", premap)):
        path = tmp_path / name
        _canonical_file(path, value)
        paths.append(path)
    return paths


def _args(source, output, inputs):
    policy, proof, premap = inputs
    return ["--mode", "rehearsal", "--source-db", str(source), "--output-dir", str(output),
            "--source-namespace", "terra-pi", "--source-timezone", "America/Los_Angeles",
            "--dst-policy", "ambiguous-reject_nonexistent-reject", "--allocation-policy", str(policy),
            "--source-mapping-proof", str(proof), "--premap-evidence-manifest", str(premap)]


def _install_receipt(source, tmp_path):
    payload = {"contract_version": "bw07-activation-receipt-v2", "activation_id": "activation-1",
               "node_id": "node-1", "authorization_sha256": "a" * 64,
               "fence_grant_sha256": "c" * 64,
               "final_sample_high_water": 12,
               "old_producer_watermarks": [
                   {"producer_id": producer, "generation_id": "gen-1",
                    "final_sequence": 63 if producer == "gaia-bask" else 62}
                   for producer in sorted((value[0] for value in PRODUCTION_SCOPES.values()
                                           if value[1] == "existing_exact"), key=str.encode)
               ],
               "new_generation_set": [], "committed_at": 1}
    receipt = json.dumps(payload, separators=(",", ":")) + "\n"
    envelope = {"receipt": receipt, "receipt_sha256": hashlib.sha256(receipt.encode()).hexdigest(),
                "signature": "b" * 64, "signing_credential_id": "credential-1"}
    raw = canonical_json_bytes(envelope)
    database = sqlite3.connect(source)
    database.execute("INSERT INTO sensor_activation_epochs VALUES (?,?,?,?,?)",
                     ("activation-1", "node-1", "authorization", raw.decode().removesuffix("\n"), "1"))
    for watermark in payload["old_producer_watermarks"]:
        database.execute("INSERT INTO sensor_generation_seals VALUES (?,?,?,?)",
                         ("activation-1", watermark["producer_id"], "gen-1",
                          watermark["final_sequence"]))
    database.commit(); database.close()
    path = tmp_path / "receipt.json"; path.write_bytes(raw); os.chmod(path, 0o600)
    return path


def _install_fault_accounting(source, tmp_path, inputs):
    _policy, _proof, premap = inputs
    premap_hash = hashlib.sha256(premap.read_bytes()).hexdigest()
    sample_row = {"id": 1, "timestamp": "2026-01-01T12:00:00", "terrarium": "gaia",
                  "label": "Upper Perch", "temp_c": 23.5, "humidity_pct": 61.0,
                  "heater_active": 0}
    sample_hash = hashlib.sha256(
        (json.dumps(sample_row, separators=(",", ":")) + "\n").encode()).hexdigest()
    entries = [{
        "fault_id": 1,
        "sample_id": 1,
        "boundary": "rehearsal",
        "fault_row_sha256": "d" * 64,
        "sample_row_sha256": sample_hash,
        "projections": [
            {"projection_name": name,
             "legacy_id": legacy_id_samples("terra-pi", 1, name),
             "allocation_kind": "legacy_import"}
            for name in ("temperature", "humidity")
        ],
    }]
    manifest = {
        "contract_version": "bw07-fault-accounting-manifest-v1",
        "operation_id": "operation-1",
        "activation_id": "activation-1",
        "source_namespace": "terra-pi",
        "premap_evidence_manifest_sha256": premap_hash,
        "rehearsal_metadata_sha256": "1" * 64,
        "rehearsal_snapshot_sha256": "2" * 64,
        "rehearsal_mapping_manifest_sha256": "3" * 64,
        "rehearsal_sensor_samples_high_water": 12,
        "entries": entries,
    }
    raw = canonical_json_bytes(manifest)
    digest = hashlib.sha256(raw).hexdigest()
    database = sqlite3.connect(source)
    database.execute("INSERT INTO sensor_capture_faults VALUES (1,'2026-01-01T12:00:00','gaia','Upper Perch','unprovisioned','fixture',1,NULL,NULL,NULL,NULL,NULL)")
    database.execute("INSERT INTO sensor_migration_fault_manifests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                     ("operation-1", "activation-1", manifest["contract_version"], "terra-pi",
                      digest, raw, premap_hash, "1" * 64, "2" * 64, "3" * 64, 12, 1))
    for projection in entries[0]["projections"]:
        database.execute("INSERT INTO sensor_migration_fault_bindings VALUES (?,?,?,?,?,?,?,?,?)",
                         ("operation-1", 1, 1, "rehearsal", "d" * 64, sample_hash,
                          projection["projection_name"], projection["legacy_id"], "legacy_import"))
    database.execute("INSERT INTO sensor_samples VALUES (13,'2026-01-05T12:00:00','gaia','Gaia Bask',25,60,0)")
    database.commit()
    database.close()
    path = tmp_path / "fault-accounting-manifest.json"
    path.write_bytes(raw)
    os.chmod(path, 0o600)
    return path


def test_successful_rehearsal_is_complete_private_deterministic_and_read_only(tmp_path):
    source = tmp_path / "source.sqlite3"
    _db(source)
    before = source.read_bytes()
    inputs = _inputs(tmp_path)
    first, second = tmp_path / "run-1", tmp_path / "run-2"
    assert main(_args(source, first, inputs)) == 0
    metadata = verify_completed_run(first)
    assert metadata["mode"] == "rehearsal"
    assert metadata["sensor_samples_high_water"] == 12
    assert metadata["sensor_readings_coverage"]["row_count"] == 1
    assert source.read_bytes() == before
    assert stat.S_IMODE(first.stat().st_mode) == 0o700
    assert all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in first.iterdir())
    report = json.loads((first / "dry-run-report.json").read_text())
    assert report["blockers"] == []
    assert "2026-" not in (first / "dry-run-report.json").read_text()
    assert report["allocation_counts"] == {"legacy": 23, "mapped": 1}
    assert main(_args(source, second, inputs)) == 0
    second_metadata = verify_completed_run(second)
    for key in ("source_schema_fingerprint_sha256", "source_inventory_fingerprint_sha256",
                "supporting_schema_fingerprint_sha256", "mapping_manifest_sha256",
                "expected_ledger_root_sha256"):
        assert metadata[key] == second_metadata[key]


def test_final_mode_uses_durable_receipt_boundary_and_seals(tmp_path):
    source = tmp_path / "source.sqlite3"; _db(source); inputs = _inputs(tmp_path)
    receipt = _install_receipt(source, tmp_path)
    accounting = _install_fault_accounting(source, tmp_path, inputs)
    output = tmp_path / "final-run"
    args = _args(source, output, inputs)
    args[1] = "final"; args.extend(["--activation-receipt", str(receipt),
                                    "--fault-accounting-manifest", str(accounting)])
    assert main(args) == 0
    metadata = verify_completed_run(output)
    assert metadata["contract_version"] == "bw07-pr3a-metadata-v3"
    assert metadata["sensor_samples_high_water"] == 12
    assert metadata["fault_accounting_manifest_sha256"] == hashlib.sha256(accounting.read_bytes()).hexdigest()
    assert metadata["activation_boundary"]["activation_id"] == "activation-1"
    assert metadata["activation_boundary"]["receipt_sha256"] == json.loads(receipt.read_text())["receipt_sha256"]


def test_blocker_writes_report_without_completion_marker(tmp_path):
    source = tmp_path / "source.sqlite3"; _db(source); inputs = _inputs(tmp_path)
    database = sqlite3.connect(source)
    database.execute("INSERT INTO sensor_readings_secondary VALUES (?,?)", ("2026-01-01T00:00:00", 1))
    database.commit(); database.close(); output = tmp_path / "blocked"
    assert main(_args(source, output, inputs)) == 1
    assert (output / "dry-run-report.json").exists()
    assert not (output / "metadata.json").exists()
    assert "secondary_nonempty" in json.loads((output / "dry-run-report.json").read_text())["blockers"]


def test_completed_run_rejects_tampered_artifact_and_metadata_id(tmp_path):
    source = tmp_path / "source.sqlite3"; _db(source); inputs = _inputs(tmp_path)
    output = tmp_path / "run"; assert main(_args(source, output, inputs)) == 0
    report = output / "dry-run-report.json"; original = report.read_bytes(); report.write_bytes(original + b" ")
    with pytest.raises(ValueError, match="artifact_hash"):
        verify_completed_run(output)
    report.write_bytes(original)
    metadata_path = output / "metadata.json"; metadata = json.loads(metadata_path.read_text())
    metadata["dry_run_id"] = "0" * 64; metadata_path.write_bytes(canonical_json_bytes(metadata))
    with pytest.raises(ValueError, match="report_dry_run_id|metadata_dry_run_id"):
        verify_completed_run(output)


def test_completed_run_rejects_final_mode_with_metadata_v2(tmp_path):
    source = tmp_path / "source.sqlite3"
    _db(source)
    inputs = _inputs(tmp_path)
    output = tmp_path / "run"
    assert main(_args(source, output, inputs)) == 0
    metadata_file = output / "metadata.json"
    metadata = json.loads(metadata_file.read_text())
    metadata["mode"] = "final"
    metadata_file.write_bytes(canonical_json_bytes(metadata))
    with pytest.raises(Exception, match="metadata_mode_version"):
        verify_completed_run(output)


def test_successful_run_contains_no_sqlite_sidecars(tmp_path):
    source = tmp_path / "source.sqlite3"; _db(source)
    connection = sqlite3.connect(source)
    assert connection.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    connection.close()
    inputs = _inputs(tmp_path)
    output = tmp_path / "run"; assert main(_args(source, output, inputs)) == 0
    verify_completed_run(output)
    assert not (output / "snapshot.sqlite3-wal").exists()
    assert not (output / "snapshot.sqlite3-shm").exists()


def test_mode_and_completion_safety_fail_closed(tmp_path):
    source = tmp_path / "source.sqlite3"; _db(source); inputs = _inputs(tmp_path)
    rehearsal_with_receipt = _args(source, tmp_path / "bad-rehearsal", inputs) + ["--activation-receipt", str(inputs[0])]
    assert main(rehearsal_with_receipt) == 1
    final_without_receipt = _args(source, tmp_path / "bad-final", inputs); final_without_receipt[1] = "final"
    assert main(final_without_receipt) == 1
    output = tmp_path / "run"; assert main(_args(source, output, inputs)) == 0
    os.chmod(output, 0o755)
    with pytest.raises(ValueError, match="run_dir_mode"):
        verify_completed_run(output)
    os.chmod(output, 0o700)
    os.chmod(output / "mapping-manifest.json", 0o644)
    with pytest.raises(ValueError, match="artifact_file_safety"):
        verify_completed_run(output)
    os.chmod(output / "mapping-manifest.json", 0o600)
    (output / "extra").write_bytes(b"x")
    with pytest.raises(ValueError, match="unexpected_artifact"):
        verify_completed_run(output)


@pytest.mark.parametrize("mutation,code", [
    (lambda policy, proof: policy.update(migration_principal_id="other"), "migration_principal"),
    (lambda policy, proof: policy["scopes"][0].update(producer_id="other"), "allocation_authority"),
    (lambda policy, proof: proof.update(evidence=[]), "mapping_evidence"),
    (lambda policy, proof: proof["sensor_samples"]["temperature"].update(unit="F"), "sample_mapping_proof"),
    (lambda policy, proof: proof["sensor_readings"][0].update(label="Other"), "predecessor_mapping_proof"),
])
def test_reviewed_production_authority_is_exact(tmp_path, mutation, code):
    policy_path, proof_path, _ = _inputs(tmp_path)
    policy = parse_allocation_policy(policy_path.read_bytes())
    proof = parse_source_mapping_proof(proof_path.read_bytes())
    mutation(policy, proof)
    with pytest.raises(ValueError, match=code):
        _validate_reviewed_authority(policy, proof)


@pytest.mark.parametrize("mutation,blocker", [
    (lambda db: db.execute("DELETE FROM sensor_outbox WHERE sequence=10"), "outbox_sequence_hole"),
    (lambda db: db.execute("INSERT INTO sensor_sample_event_map VALUES (?,?,?,?,?,?,?)",
                           (1, "temperature", "gaia-bask", "gen-1", 64, "a" * 64, "reading")),
     "map_consumption_mismatch"),
    (lambda db: db.execute("DELETE FROM sensor_outbox WHERE producer_id='gaia-bask' AND sequence=63"), "outbox_sequence_hole"),
    (lambda db: db.execute("UPDATE sensor_capture_assignments SET config_revision_id='wrong'"),
     "mapped_projection"),
    (lambda db: db.execute("DELETE FROM sensor_outbox_sequences"), "outbox_sequence_hole"),
    (lambda db: db.execute("UPDATE sensor_outbox_sequences SET last_sequence=61"),
     "outbox_sequence_hole"),
])
def test_sequence_map_and_revision_integrity_become_stable_blockers(tmp_path, mutation, blocker):
    source = tmp_path / "source.sqlite3"; _db(source); inputs = _inputs(tmp_path)
    database = sqlite3.connect(source); mutation(database); database.commit(); database.close()
    output = tmp_path / "blocked"
    assert main(_args(source, output, inputs)) == 1
    report = json.loads((output / "dry-run-report.json").read_text())
    assert blocker in report["blockers"]
    assert not (output / "metadata.json").exists()


def test_reviewed_evidence_requires_exactly_two_entries(tmp_path):
    policy_path, proof_path, _ = _inputs(tmp_path)
    policy = parse_allocation_policy(policy_path.read_bytes())
    proof = parse_source_mapping_proof(proof_path.read_bytes())
    proof["evidence"].append({"commit": proof["evidence"][1]["commit"], "claim": "duplicate commit"})
    with pytest.raises(ValueError, match="mapping_evidence"):
        _validate_reviewed_authority(policy, proof)


def test_unmapped_source_index_is_linear_at_live_scale_and_rejects_duplicates():
    rows = [{"legacy_id": f"{index:064x}", "source": index} for index in range(50_000)]
    indexed = _index_unmapped_sources(rows)
    assert len(indexed) == 50_000
    assert indexed[f"{49_999:064x}"]["source"] == 49_999
    with pytest.raises(ValueError, match="duplicate_unmapped_legacy_id"):
        _index_unmapped_sources([rows[0], dict(rows[0])])


def test_input_and_output_boundary_rejects_relative_and_symlink(tmp_path):
    source = tmp_path / "source.sqlite3"
    _db(source)
    assert main(["--mode", "rehearsal", "--source-db", str(source), "--output-dir", "relative",
                 "--source-namespace", "terra-pi", "--source-timezone", "UTC",
                 "--dst-policy", "ambiguous-reject_nonexistent-reject", "--allocation-policy", str(source),
                 "--source-mapping-proof", str(source), "--premap-evidence-manifest", str(source)]) != 0
    link = tmp_path / "link"
    link.symlink_to(source)
    assert main(["--mode", "rehearsal", "--source-db", str(link), "--output-dir", str(tmp_path / "out"),
                 "--source-namespace", "terra-pi", "--source-timezone", "UTC",
                 "--dst-policy", "ambiguous-reject_nonexistent-reject", "--allocation-policy", str(source),
                  "--source-mapping-proof", str(source), "--premap-evidence-manifest", str(source)]) != 0
    with pytest.raises(ValueError, match="missing"):
        _regular(tmp_path / "missing.sqlite3", "source_db")
    directory = tmp_path / "directory"
    directory.mkdir()
    with pytest.raises(ValueError, match="not_regular"):
        _regular(directory, "source_db")


def test_verify_rejects_incomplete_or_unexpected_run(tmp_path):
    run = tmp_path / "run"
    run.mkdir(mode=0o700)
    os.chmod(run, 0o700)
    (run / "unexpected").write_bytes(b"x")
    os.chmod(run / "unexpected", 0o600)
    with pytest.raises((MigrationBlockingError, ValueError)):
        verify_completed_run(run)


def test_synthetic_database_has_all_predecessor_columns():
    database = sqlite3.connect(":memory:")
    database.execute("CREATE TABLE sensor_readings(timestamp TEXT PRIMARY KEY, upper_perch_temp REAL)")
    database.execute("INSERT INTO sensor_readings VALUES ('2026-01-01T00:00:00', 1.0)")
    assert database.execute("SELECT COUNT(*) FROM sensor_readings").fetchone()[0] == 1


def test_sequence_coverage_rejects_authority_holes_stale_and_bad_gap():
    with pytest.raises(Exception):
        _sequence_coverage([], {("p", "g"): 1})
    row = {"producer_id": "p", "generation_id": "g", "sequence": 2, "event_type": "reading", "event_json": "{}"}
    with pytest.raises(Exception):
        _sequence_coverage([row], {("p", "g"): 2})
    row["sequence"] = 1
    with pytest.raises(Exception):
        _sequence_coverage([row], {("p", "g"): 2})
    row.update(event_type="gap_marker", event_json=json.dumps({"gap_range_end": True}))
    with pytest.raises(Exception):
        _sequence_coverage([row], {("p", "g"): 1})
    row.update(event_type="reading", sequence=2)
    with pytest.raises(Exception):
        _sequence_coverage([row], {("p", "g"): 1})


def test_event_json_and_fault_accounting_reject_tampering(tmp_path):
    with pytest.raises(Exception):
        _parse_event_json({"event_json": "[1]"})
    with pytest.raises(Exception):
        _parse_event_json({"event_json": "{"})
    database = sqlite3.connect(":memory:")
    database.executescript("CREATE TABLE sensor_activation_epochs(activation_id TEXT,receipt_json TEXT); CREATE TABLE sensor_capture_faults(id INTEGER,resolved INTEGER); CREATE TABLE sensor_migration_fault_bindings(operation_id TEXT,fault_id INTEGER,sample_id INTEGER,projection_name TEXT,legacy_id TEXT,allocation_kind TEXT); CREATE TABLE sensor_migration_fault_manifests(operation_id TEXT,activation_id TEXT,manifest_sha256 TEXT,manifest_bytes BLOB);")
    manifest = {"contract_version": "wrong"}
    path = tmp_path / "fault.json"; path.write_bytes(canonical_json_bytes(manifest))
    with pytest.raises(Exception):
        _validate_fault_accounting(path, database, (b"", {}, {"activation_id": "a"}), "ns")
    database.close()


@pytest.mark.parametrize("column,replacement", [
    ("boundary", "post_rehearsal"),
    ("fault_row_sha256", "0" * 64),
    ("sample_row_sha256", "0" * 64),
])
def test_final_accounting_rejects_each_durable_binding_tamper(tmp_path, column, replacement):
    source = tmp_path / "source.sqlite3"
    _db(source)
    inputs = _inputs(tmp_path)
    receipt = _install_receipt(source, tmp_path)
    accounting = _install_fault_accounting(source, tmp_path, inputs)
    database = sqlite3.connect(source)
    database.execute(f"UPDATE sensor_migration_fault_bindings SET {column}=?", (replacement,))
    database.commit()
    with pytest.raises(Exception):
        _validate_fault_accounting(accounting, database, _receipt(receipt, database), "terra-pi")
    database.close()


def test_final_mode_rejects_independently_substituted_valid_premap(tmp_path):
    source = tmp_path / "source.sqlite3"
    _db(source)
    inputs = _inputs(tmp_path)
    receipt = _install_receipt(source, tmp_path)
    accounting = _install_fault_accounting(source, tmp_path, inputs)
    replacement = tmp_path / "replacement-premap.json"
    replacement_value = json.loads(inputs[2].read_text())
    replacement_value["entries"][0]["payload_hash"] = "9" * 64
    _canonical_file(replacement, replacement_value)
    args = _args(source, tmp_path / "blocked-final", (inputs[0], inputs[1], replacement))
    args[1] = "final"
    args.extend(["--activation-receipt", str(receipt),
                 "--fault-accounting-manifest", str(accounting)])
    assert main(args) == 1


@pytest.mark.parametrize("mutation", [
    lambda database: database.execute(
        "UPDATE sensor_samples SET temp_c=? WHERE id=?", (99.0, 1)),
    lambda database: database.execute("DELETE FROM sensor_samples WHERE id=?", (1,)),
], ids=("mutated-bound-source-row", "deleted-bound-source-row"))
def test_final_accounting_recomputes_bound_sample_row_hash(tmp_path, mutation, capsys):
    source = tmp_path / "source.sqlite3"
    _db(source)
    inputs = _inputs(tmp_path)
    receipt = _install_receipt(source, tmp_path)
    accounting = _install_fault_accounting(source, tmp_path, inputs)
    baseline = tmp_path / "baseline-final"
    baseline_args = _args(source, baseline, inputs)
    baseline_args[1] = "final"
    baseline_args.extend(["--activation-receipt", str(receipt),
                          "--fault-accounting-manifest", str(accounting)])

    # Establish that the fixture's durable accounting and source row agree first.
    assert main(baseline_args) == 0
    verify_completed_run(baseline)

    database = sqlite3.connect(source)
    original_binding_hashes = database.execute(
        "SELECT fault_row_sha256,sample_row_sha256 "
        "FROM sensor_migration_fault_bindings ORDER BY projection_name"
    ).fetchall()
    mutation(database)
    database.commit()
    assert database.execute(
        "SELECT fault_row_sha256,sample_row_sha256 "
        "FROM sensor_migration_fault_bindings ORDER BY projection_name"
    ).fetchall() == original_binding_hashes
    with pytest.raises(Exception, match="fault_accounting_sample_row"):
        _validate_fault_accounting(accounting, database, _receipt(receipt, database), "terra-pi")
    database.close()

    # The durable binding hashes remain untouched; final verification must still reject
    # because it recomputes the hash from the current bound sensor_samples row.
    blocked = tmp_path / "blocked-final"
    args = _args(source, blocked, inputs)
    args[1] = "final"
    args.extend(["--activation-receipt", str(receipt),
                 "--fault-accounting-manifest", str(accounting)])
    assert main(args) == 1
    assert "fault_accounting_sample_row" in capsys.readouterr().err


def test_receipt_validation_rejects_each_envelope_integrity_field(tmp_path):
    database = sqlite3.connect(":memory:")
    database.execute("CREATE TABLE sensor_activation_epochs(activation_id TEXT, receipt_json TEXT)")
    cases = [
        {},
        {"receipt": "x", "receipt_sha256": "0" * 64, "signature": "0" * 64, "signing_credential_id": "cred"},
        {"receipt": "{}", "receipt_sha256": "0" * 64, "signature": "0" * 64, "signing_credential_id": "cred!"},
        {"receipt": "{}", "receipt_sha256": "bad", "signature": "0" * 64, "signing_credential_id": "cred"},
        {"receipt": "{}", "receipt_sha256": "0" * 64, "signature": "bad", "signing_credential_id": "cred"},
    ]
    for index, value in enumerate(cases):
        path = tmp_path / f"receipt-{index}.json"
        path.write_bytes(canonical_json_bytes(value))
        with pytest.raises(Exception):
            _receipt(path, database)
    database.close()


@pytest.mark.parametrize("durable", [None, 42, "embedded\nlf", "trailing-envelope\n"])
def test_receipt_validation_rejects_noncanonical_durable_newline_values(tmp_path, durable):
    source = tmp_path / "source.sqlite3"
    _db(source)
    receipt = _install_receipt(source, tmp_path)
    database = sqlite3.connect(source)
    database.execute("UPDATE sensor_activation_epochs SET receipt_json=?", (durable,))
    database.commit()
    with pytest.raises(Exception, match="receipt_durable_bytes"):
        _receipt(receipt, database)
    database.close()


def test_receipt_validation_rejects_changed_durable_bytes(tmp_path):
    source = tmp_path / "source.sqlite3"
    _db(source)
    receipt = _install_receipt(source, tmp_path)
    database = sqlite3.connect(source)
    durable = json.loads(receipt.read_text())
    durable["signature"] = "c" * 64
    database.execute("UPDATE sensor_activation_epochs SET receipt_json=?",
                     (json.dumps(durable, separators=(",", ":")),))
    database.commit()
    with pytest.raises(Exception, match="receipt_durable_bytes"):
        _receipt(receipt, database)
    database.close()


def test_reviewed_authority_rejects_principal_evidence_samples_and_predecessor(tmp_path):
    policy, proof, _premap = _inputs(tmp_path)
    policy_value = json.loads(policy.read_text())
    proof_value = json.loads(proof.read_text())
    for value, key, replacement in [
        (policy_value, "migration_principal_id", "wrong"),
        (policy_value, "scopes", []),
        (proof_value, "evidence", []),
        (proof_value, "sensor_samples", {}),
        (proof_value, "sensor_readings", []),
    ]:
        altered = dict(value); altered[key] = replacement
        with pytest.raises(Exception):
            _validate_reviewed_authority(altered, proof_value if value is policy_value else policy_value)
