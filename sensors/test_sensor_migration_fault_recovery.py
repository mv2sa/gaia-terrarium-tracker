import hashlib
import hmac
import json
import os
import sqlite3
import stat
from pathlib import Path

import pytest

from sensors.bw07_fault_manifest import build_manifest
from sensors.sensor_fence_grant import create_fence_grant
from sensors.sensor_mapping import (
    _length_prefixed,
    active_assignment,
    apply_fence,
    initialize_mapping,
    stage_assignments,
)
from sensors.sensor_migration_fault_recovery import (
    export_manifest,
    main,
    parse_manifest_bytes,
    prepare,
    verify_manifest,
)
import sensors.sensor_migration_fault_recovery as recovery


SECRET = b"s" * 32


def _json(path, value):
    path.write_bytes((json.dumps(value, separators=(",", ":")) + "\n").encode())
    os.chmod(path, 0o600)


def _assignment(generation="g1", fence=1):
    config = f"config-{generation}".encode()
    calibration = f"calibration-{generation}".encode()
    return ({
        "terrarium_id": "terra",
        "label": "top",
        "producer_id": "producer",
        "generation_id": generation,
        "fence": fence,
        "config_revision_id": f"config-{generation}",
        "config_revision_sha256": hashlib.sha256(config).hexdigest(),
        "calibration_revision_id": f"calibration-{generation}",
        "calibration_revision_sha256": hashlib.sha256(calibration).hexdigest(),
    }, config, calibration)


def _source_rows():
    manifest = build_manifest()
    rows = []
    for entry in manifest["entries"]:
        fault_id = entry["fault_id"]
        sample_id = entry["sample_id"]
        terrarium = ("ambient", "gaia", "bicho-s-woodland")[(fault_id - 1) % 3]
        label = f"fixture-label-{fault_id}" if fault_id <= 8 else ""
        timestamp = f"2026-01-{fault_id:02d}T00:00:00-08:00"
        fault = (fault_id, timestamp, terrarium, label, "unprovisioned", "fixture-unprovisioned", 0,
                 None, None, None, None, None)
        sample = (sample_id, timestamp, terrarium, label,
                  20.0 + fault_id if fault_id <= 8 else None,
                  40.0 + fault_id if fault_id <= 8 else None,
                  0 if fault_id <= 8 else 1)
        rows.append((fault, sample, [projection["projection_name"] for projection in entry["projections"]]))
    return rows


def _setup(tmp_path):
    database_path = tmp_path / "pi.sqlite3"
    database = sqlite3.connect(database_path)
    database.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,temp_c REAL,humidity_pct REAL,heater_active INTEGER)")
    database.execute("CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,reason TEXT,detail TEXT,resolved INTEGER,producer_id TEXT,generation_id TEXT,config_revision_id TEXT,calibration_revision_id TEXT,omitted_event_count INTEGER)")
    for fault, sample, _projections in _source_rows():
        database.execute("INSERT INTO sensor_capture_faults VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", fault)
        database.execute("INSERT INTO sensor_samples VALUES (?,?,?,?,?,?,?)", sample)
    database.commit()
    active = _assignment()
    staged = _assignment("g2", 2)
    initialize_mapping(database, [active], expected_scopes=[("terra", "top")])
    stage_assignments(database, [staged])
    database.execute("CREATE TABLE sensor_outbox_sequences(producer_id TEXT,generation_id TEXT,last_sequence INTEGER,PRIMARY KEY(producer_id,generation_id))")
    database.execute("INSERT INTO sensor_outbox_sequences VALUES ('producer','g1',7)")
    database.commit()

    rehearsal = tmp_path / "rehearsal"
    rehearsal.mkdir(mode=0o700)
    snapshot = sqlite3.connect(rehearsal / "snapshot.sqlite3")
    snapshot.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,temp_c REAL,humidity_pct REAL,heater_active INTEGER)")
    for _fault, sample, _projections in _source_rows()[:11]:
        snapshot.execute("INSERT INTO sensor_samples VALUES (?,?,?,?,?,?,?)", sample)
    snapshot.commit()
    snapshot.close()
    mapping = rehearsal / "mapping-manifest.json"
    premap = rehearsal / "premap-evidence-manifest.json"
    _json(mapping, {"fixture": "mapping"})
    _json(premap, {"fixture": "premap"})
    snapshot_hash = hashlib.sha256((rehearsal / "snapshot.sqlite3").read_bytes()).hexdigest()
    metadata = {
        "mode": "rehearsal",
        "activation_boundary": None,
        "source_namespace": "bw07-fault-recovery-fixture-v1",
        "snapshot_sha256": snapshot_hash,
        "mapping_manifest_sha256": hashlib.sha256(mapping.read_bytes()).hexdigest(),
        "premap_evidence_manifest_sha256": hashlib.sha256(premap.read_bytes()).hexdigest(),
        "sensor_samples_high_water": 1011,
    }
    _json(rehearsal / "metadata.json", metadata)
    plan = tmp_path / "plan.json"
    _json(plan, {
        "source_namespace": metadata["source_namespace"],
        "entries": [
            {"fault_id": fault[0], "sample_id": sample[0], "projections": projections}
            for fault, sample, projections in _source_rows()
        ],
    })
    manifest_path = tmp_path / "manifest.json"
    prepare(database_path, rehearsal, plan, "operation", "activation", manifest_path)
    manifest = parse_manifest_bytes(manifest_path.read_bytes())

    old = active[0]
    new = staged[0]
    auth_entry = {
        "terrarium_id": "terra", "label": "top",
        "old_producer_id": old["producer_id"], "old_generation_id": old["generation_id"],
        "old_fence": old["fence"], "old_config_revision_id": old["config_revision_id"],
        "old_config_revision_sha256": old["config_revision_sha256"],
        "old_calibration_revision_id": old["calibration_revision_id"],
        "old_calibration_revision_sha256": old["calibration_revision_sha256"],
        "new_producer_id": new["producer_id"], "new_generation_id": new["generation_id"],
        "new_fence": new["fence"], "new_config_revision_id": new["config_revision_id"],
        "new_config_revision_sha256": new["config_revision_sha256"],
        "new_calibration_revision_id": new["calibration_revision_id"],
        "new_calibration_revision_sha256": new["calibration_revision_sha256"],
    }
    authorization = json.dumps({
        "contract_version": "bw07-staged-activation-v1", "activation_id": "activation",
        "node_id": "node", "expires_at": 10, "assignments": [auth_entry],
    }, separators=(",", ":")) + "\n"
    authorization_hash = hashlib.sha256(authorization.encode()).hexdigest()
    signature = hmac.new(SECRET, _length_prefixed(b"bw07-staged-activation-v1", authorization_hash.encode()), hashlib.sha256).hexdigest()
    grant = create_fence_grant({
        "activation_id": "activation", "node_id": "node", "operation_id": "operation",
        "authorization_sha256": authorization_hash,
        "premap_evidence_manifest_sha256": metadata["premap_evidence_manifest_sha256"],
        "granted_at_ms": 1, "authorization_expires_at": 10,
    }, "credential", SECRET)
    return database, database_path, rehearsal, manifest_path, manifest, authorization, authorization_hash, signature, grant


def _fence(state, phase_step=None):
    database, _db_path, rehearsal, manifest_path, _manifest, authorization, digest, signature, grant = state
    return apply_fence(
        database, authorization, digest, signature, "credential", "credential", "node", SECRET,
        now=lambda: 1, grant=grant, operation_id="operation",
        premap_evidence_sha256=grant and json.loads(grant["artifact"])["premap_evidence_manifest_sha256"],
        manifest=manifest_path, rehearsal_artifact_dir=rehearsal, phase_step=phase_step,
    )


def test_prepare_and_atomic_fence_account_every_projection(tmp_path):
    state = _setup(tmp_path)
    database, database_path, rehearsal, manifest_path, manifest, *_rest = state
    assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
    before_samples = database.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall()
    receipt = _fence(state)
    assert json.loads(receipt["receipt"])["final_sample_high_water"] == 26516
    assert database.execute("SELECT COUNT(*) FROM sensor_capture_faults WHERE resolved=0").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_manifests").fetchone() == (1,)
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_bindings").fetchone() == (22,)
    assert database.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (1,)
    assert database.execute("SELECT COUNT(*) FROM sensor_activation_epochs").fetchone() == (1,)
    assert active_assignment(database, "terra", "top")[0]["generation_id"] == "g2"
    assert database.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall() == before_samples
    assert database.execute("SELECT COUNT(*) FROM sensor_sample_event_map").fetchone() == (0,)
    with pytest.raises(sqlite3.IntegrityError, match="append-only"):
        database.execute("UPDATE sensor_migration_fault_manifests SET source_namespace='wrong'")
    database.rollback()
    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        database.execute("DELETE FROM sensor_capture_faults WHERE id=1")
    database.rollback()
    assert _fence(state) == receipt
    with pytest.raises(ValueError, match="premap evidence"):
        apply_fence(
            database, state[5], state[6], state[7], "credential", "credential", "node", SECRET,
            now=lambda: 1, grant=state[8], operation_id="operation",
            premap_evidence_sha256="0" * 64, manifest=state[3],
            rehearsal_artifact_dir=state[2],
        )
    substituted_grant = dict(state[8])
    substituted_grant["signing_credential_id"] = "other-credential"
    with pytest.raises(ValueError, match="grant signer"):
        apply_fence(
            database, state[5], state[6], state[7], "credential", "credential", "node", SECRET,
            now=lambda: 1, grant=substituted_grant, operation_id="operation",
            premap_evidence_sha256=json.loads(state[8]["artifact"])["premap_evidence_manifest_sha256"],
            manifest=state[3], rehearsal_artifact_dir=state[2],
        )
    exported = tmp_path / "exported.json"
    export_manifest(database_path, "operation", exported)
    assert exported.read_bytes() == manifest_path.read_bytes()
    database.close()


def test_verify_manifest_has_exact_pre_and_post_global_modes(tmp_path):
    state = _setup(tmp_path)
    database, _database_path, rehearsal, _manifest_path, manifest, *_rest = state
    assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal, mode="PRE")
    _fence(state)
    assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal, mode="POST")
    database.close()


@pytest.mark.parametrize("tamper", ["parent", "binding", "epoch"])
def test_post_mode_rejects_partial_or_substituted_durable_state(tmp_path, tamper):
    state = _setup(tmp_path)
    database, _database_path, rehearsal, _manifest_path, manifest, *_rest = state
    _fence(state)
    if tamper == "parent":
        database.execute("DROP TRIGGER sensor_migration_fault_manifests_no_update")
        database.execute("UPDATE sensor_migration_fault_manifests SET source_namespace='wrong'")
    elif tamper == "binding":
        database.execute("DROP TRIGGER sensor_migration_fault_bindings_no_delete")
        database.execute("DELETE FROM sensor_migration_fault_bindings WHERE fault_id=1")
    else:
        database.execute("UPDATE sensor_activation_epochs SET receipt_json=NULL")
    database.commit()
    with pytest.raises((ValueError, sqlite3.IntegrityError)):
        verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal, mode="POST")
    database.close()


def test_prepare_cli_is_private_no_overwrite_and_verify_is_read_only(tmp_path):
    state = _setup(tmp_path)
    database, database_path, rehearsal, manifest_path, manifest, *_rest = state
    plan = tmp_path / "plan.json"
    _json(plan, {
        "source_namespace": manifest["source_namespace"],
        "entries": [
            {"fault_id": entry["fault_id"], "sample_id": entry["sample_id"],
             "projections": [projection["projection_name"] for projection in entry["projections"]]}
            for entry in manifest["entries"]
        ],
    })
    output = tmp_path / "cli-manifest.json"
    args = ["prepare", "--database", str(database_path), "--rehearsal-artifact-dir", str(rehearsal),
            "--binding-plan", str(plan), "--operation-id", "operation", "--activation-id", "activation",
            "--output", str(output)]
    assert main(args) == 0
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
    assert main(args) == 1
    assert main(["verify", "--database", str(database_path), "--rehearsal-artifact-dir", str(rehearsal),
                 "--manifest", str(output)]) == 0
    assert database.execute("SELECT COUNT(*) FROM sensor_capture_faults WHERE resolved=0").fetchone() == (14,)
    link = tmp_path / "linked-plan.json"
    link.symlink_to(plan)
    assert main(["prepare", "--database", str(database_path), "--rehearsal-artifact-dir", str(rehearsal),
                 "--binding-plan", str(link), "--operation-id", "operation", "--activation-id", "activation",
                 "--output", str(tmp_path / "blocked.json")]) == 1
    database.close()


@pytest.mark.parametrize("seam", [
    "accounting-inserted", "fault-updates", "seals", "pointer-changes", "receipt-insertion",
])
def test_atomic_fence_rolls_back_at_every_seam(tmp_path, seam):
    state = _setup(tmp_path)
    database = state[0]

    def fail(name, _database):
        if name == seam:
            raise RuntimeError(seam)

    with pytest.raises(RuntimeError, match=seam):
        _fence(state, fail)
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_manifests").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_bindings").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_capture_faults WHERE resolved=1").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_activation_epochs").fetchone() == (0,)
    assert active_assignment(database, "terra", "top")[0]["generation_id"] == "g1"
    database.close()


def test_manifest_rejects_extra_fault_map_and_conflicting_retry(tmp_path):
    state = _setup(tmp_path)
    database, _db_path, rehearsal, manifest_path, manifest, *_rest = state
    database.execute("INSERT INTO sensor_capture_faults VALUES (99,'x','x','x','unprovisioned','x',0,NULL,NULL,NULL,NULL,NULL)")
    database.execute("INSERT INTO sensor_samples VALUES (1099,'x','x','x',20.0,40.0,0)")
    database.commit()
    later_fault_before = database.execute(
        "SELECT * FROM sensor_capture_faults WHERE id=99"
    ).fetchone()
    later_sample_before = database.execute(
        "SELECT * FROM sensor_samples WHERE id=1099"
    ).fetchone()
    assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
    _fence(state)
    assert database.execute("SELECT * FROM sensor_capture_faults WHERE id=99").fetchone() == later_fault_before
    assert database.execute("SELECT * FROM sensor_samples WHERE id=1099").fetchone() == later_sample_before
    assert database.execute("SELECT resolved FROM sensor_capture_faults WHERE id=99").fetchone() == (0,)
    assert database.execute(
        "SELECT COUNT(*) FROM sensor_migration_fault_bindings WHERE fault_id=99"
    ).fetchone() == (0,)
    database.close()


@pytest.mark.parametrize("change", ["missing", "changed", "resolved", "mapped"])
def test_reviewed_fault_changes_fail_before_mutation(tmp_path, change):
    state = _setup(tmp_path)
    database, _db_path, rehearsal, _manifest_path, manifest, *_rest = state
    if change == "missing":
        database.execute("DELETE FROM sensor_capture_faults WHERE id=1")
    elif change == "changed":
        database.execute("UPDATE sensor_capture_faults SET detail='changed' WHERE id=1")
    elif change == "resolved":
        database.execute("UPDATE sensor_capture_faults SET resolved=1 WHERE id=1")
    else:
        database.execute(
            "INSERT INTO sensor_sample_event_map VALUES (1001,'temperature','p','g',1,'h','reading')"
        )
    database.commit()
    before_faults = database.execute("SELECT * FROM sensor_capture_faults ORDER BY id").fetchall()
    before_samples = database.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall()
    with pytest.raises(ValueError):
        _fence(state)
    assert database.execute("SELECT * FROM sensor_capture_faults ORDER BY id").fetchall() == before_faults
    assert database.execute("SELECT * FROM sensor_samples ORDER BY id").fetchall() == before_samples
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_manifests").fetchone() == (0,)
    database.close()


def test_manifest_rejects_conflicting_retry(tmp_path):
    state = _setup(tmp_path)
    database, _db_path, rehearsal, manifest_path, manifest, *_rest = state
    database.execute("INSERT INTO sensor_sample_event_map VALUES (1001,'temperature','p','g',1,'h','reading')")
    database.commit()
    with pytest.raises(ValueError, match="canonical map"):
        verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
    database.execute("DELETE FROM sensor_sample_event_map")
    database.commit()
    _fence(state)
    changed = json.loads(manifest_path.read_text())
    changed["entries"][0]["sample_row_sha256"] = "0" * 64
    changed_path = tmp_path / "changed.json"
    _json(changed_path, changed)
    mutable = list(state)
    mutable[3] = changed_path
    with pytest.raises(ValueError, match="conflicts"):
        _fence(tuple(mutable))
    database.close()


def test_fence_rejects_independently_substituted_premap_boundary(tmp_path):
    state = _setup(tmp_path)
    database = state[0]
    with pytest.raises(ValueError, match="premap evidence"):
        apply_fence(
            database, state[5], state[6], state[7], "credential", "credential", "node", SECRET,
            now=lambda: 1, grant=state[8], operation_id="operation",
            premap_evidence_sha256="0" * 64, manifest=state[3],
            rehearsal_artifact_dir=state[2],
        )
    assert database.execute("SELECT COUNT(*) FROM sensor_migration_fault_manifests").fetchone() == (0,)
    assert database.execute("SELECT COUNT(*) FROM sensor_capture_faults WHERE resolved=1").fetchone() == (0,)
    database.close()


@pytest.mark.parametrize("raw", [b"not json", b"\xff", b"{}\n"])
def test_manifest_parser_rejects_malformed_or_noncanonical_bytes(raw):
    with pytest.raises(ValueError, match="canonical|shape"):
        parse_manifest_bytes(raw)


def test_manifest_shape_rejects_order_types_hashes_boundaries_and_projection_order(tmp_path):
    manifest = build_manifest()
    cases = []
    altered = dict(manifest); altered["entries"] = list(reversed(manifest["entries"])); cases.append(altered)
    altered = dict(manifest); altered["rehearsal_sensor_samples_high_water"] = True; cases.append(altered)
    altered = dict(manifest); altered["entries"] = []; cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][0]["fault_row_sha256"] = "x" * 64; cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][0]["boundary"] = "unknown"; cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][0]["projections"] = list(reversed(altered["entries"][0]["projections"])); cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][0]["projections"][0]["allocation_kind"] = "other"; cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"].pop(); cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][10]["boundary"], altered["entries"][11]["boundary"] = altered["entries"][11]["boundary"], altered["entries"][10]["boundary"]; cases.append(altered)
    altered = json.loads(json.dumps(manifest)); altered["entries"][7]["projections"], altered["entries"][8]["projections"] = altered["entries"][8]["projections"], altered["entries"][7]["projections"]; cases.append(altered)
    for value in cases:
        with pytest.raises(ValueError):
            recovery.validate_shape(value)


def test_prepare_rejects_plan_shapes_order_missing_and_bad_projection(tmp_path):
    state = _setup(tmp_path)
    database, database_path, rehearsal, _manifest_path, manifest, *_ = state
    base = {"source_namespace": manifest["source_namespace"], "entries": [
        {"fault_id": 1, "sample_id": 1001, "projections": ["temperature", "humidity"]}
    ]}
    for plan in [
        {}, {"source_namespace": "", "entries": []},
        {"source_namespace": base["source_namespace"], "entries": [{"fault_id": 2, "sample_id": 1002, "projections": []}, {"fault_id": 1, "sample_id": 1001, "projections": []}]},
        {"source_namespace": base["source_namespace"], "entries": [{"fault_id": 999, "sample_id": 1001, "projections": []}]},
    ]:
        path = tmp_path / f"plan-{len(list(tmp_path.iterdir()))}.json"; _json(path, plan)
        with pytest.raises(ValueError):
            prepare(database_path, rehearsal, path, "op", "act", tmp_path / f"out-{path.name}")
    database.close()


@pytest.mark.parametrize("field", ["snapshot_sha256", "mapping_manifest_sha256", "premap_evidence_manifest_sha256"])
def test_rehearsal_metadata_hash_mismatch_is_blocked(tmp_path, field):
    state = _setup(tmp_path)
    database, _db, rehearsal, _manifest, *_ = state
    metadata_path = rehearsal / "metadata.json"
    metadata = json.loads(metadata_path.read_text()); metadata[field] = "0" * 64; _json(metadata_path, metadata)
    with pytest.raises(ValueError, match="hash"):
        recovery._rehearsal_metadata(rehearsal)
    database.close()


def test_unsafe_paths_and_atomic_cleanup(tmp_path):
    regular = tmp_path / "file"; regular.write_bytes(b"x")
    with pytest.raises(ValueError, match="absolute"):
        recovery._regular("relative", "x")
    with pytest.raises(ValueError, match="directory"):
        recovery._directory(regular, "directory")
    link = tmp_path / "link"; link.symlink_to(regular)
    with pytest.raises(ValueError, match="regular"):
        recovery._regular(link, "file")
    with pytest.raises(ValueError, match="output"):
        recovery._atomic_new("relative", b"x")
    with pytest.raises(FileExistsError):
        recovery._atomic_new(regular, b"x")


def test_cli_verify_export_errors_and_export_success(tmp_path, capsys):
    state = _setup(tmp_path)
    database, db_path, rehearsal, manifest_path, manifest, *_ = state
    assert main(["verify", "--database", str(db_path), "--rehearsal-artifact-dir", str(rehearsal), "--manifest", str(manifest_path)]) == 0
    assert main(["export", "--database", str(db_path), "--operation-id", "missing", "--output", str(tmp_path / "x")]) == 1
    assert "blocked" in capsys.readouterr().err
    _fence(state)
    exported = tmp_path / "exported"; assert main(["export", "--database", str(db_path), "--operation-id", "operation", "--output", str(exported)]) == 0
    assert exported.read_bytes() == manifest_path.read_bytes()
    database.close()
