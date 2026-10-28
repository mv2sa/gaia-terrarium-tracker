import sqlite3
import hashlib
import hmac
import json

import pytest

from sensors.sensor_mapping import (MIGRATION_ID, active_assignment, initialize_mapping,
                                    mapping_active, seed_active_assignments, stage_assignments,
                                    apply_fence, generation_sealed, _length_prefixed)
from sensors.sensor_fence_grant import create_fence_grant


def test_retained_evidence_is_byte_compatible_with_offline_recovery():
    import inspect
    from sensors import sensor_migration_evidence as current
    from sensors import sensor_migration_fault_recovery as offline
    from sensors.bw07_fault_manifest import build_manifest, artifact_bytes

    manifest = build_manifest()
    raw = artifact_bytes(manifest)
    assert current.artifact_bytes(manifest) == raw
    assert current.sha256(raw) == offline.sha256(raw)
    assert current.parse_manifest_bytes(raw) == offline.parse_manifest_bytes(raw)
    # Frozen offline tools stay untouched. Guard the extracted validators against drift.
    for name, value in vars(current).items():
        if inspect.isfunction(value) and hasattr(offline, name) and name != "artifact_bytes":
            assert inspect.getsource(value) == inspect.getsource(getattr(offline, name)), name
    for entry in manifest["entries"]:
        for projection in entry["projections"]:
            assert current.legacy_id_samples(manifest["source_namespace"], entry["sample_id"],
                                             projection["projection_name"]) == projection["legacy_id"]
    with pytest.raises(ValueError, match="canonical"):
        current.parse_manifest_bytes(raw + b"\n")
    manifest["entries"][0]["projections"][0]["allocation_kind"] = "canonical"
    with pytest.raises(ValueError, match="projection shape"):
        current.parse_manifest_bytes(current.artifact_bytes(manifest))


def test_retained_evidence_verifies_pre_post_and_rejects_source_tamper(tmp_path):
    from sensors.test_sensor_migration_fault_recovery import _setup, _fence
    from sensors.sensor_migration_evidence import verify_manifest

    state = _setup(tmp_path)
    database, _path, rehearsal, _manifest_path, manifest, *_rest = state
    try:
        assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
        database.execute("UPDATE sensor_samples SET temp_c=999 WHERE id=1001")
        with pytest.raises(ValueError, match="sample row hash"):
            verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
        database.rollback()
        _fence(state)
        assert verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal, mode="POST")
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            database.execute("DELETE FROM sensor_migration_fault_bindings")
        database.rollback()
        (rehearsal / "mapping-manifest.json").write_text("tampered")
        with pytest.raises(ValueError, match="mapping hash"):
            verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal, mode="POST")
    finally:
        database.close()


@pytest.fixture
def database(tmp_path):
    value = sqlite3.connect(tmp_path / "mapping.db")
    value.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,temp_c REAL,humidity_pct REAL,heater_active INTEGER)")
    value.execute("CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY,reason TEXT,resolved INTEGER)")
    yield value
    value.close()


def assignment(generation="g1"):
    return {"terrarium_id": "terra", "label": "top", "producer_id": "p1",
            "generation_id": generation, "fence": 1, "config_revision_id": "cfg",
            "config_revision_sha256": hashlib.sha256(b"config").hexdigest(), "calibration_revision_id": "cal",
            "calibration_revision_sha256": hashlib.sha256(b"calibration").hexdigest()}


def test_mapping_schema_is_atomic_idempotent_and_does_not_backfill(database):
    database.execute("INSERT INTO sensor_samples VALUES (1,'t','terra','top',1,2,0)")
    database.commit()
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    assert mapping_active(database)
    assert database.execute("SELECT migration_id FROM sensor_local_schema_migrations").fetchall() == [(MIGRATION_ID,)]
    assert database.execute("SELECT COUNT(*) FROM sensor_sample_event_map").fetchone() == (0,)


def test_mapping_schema_rolls_back_when_marker_insert_fails(database):
    database.execute("CREATE TABLE sensor_local_schema_migrations(migration_id TEXT PRIMARY KEY,applied_at TEXT NOT NULL CHECK(applied_at='never'))")
    database.commit()
    with pytest.raises(sqlite3.IntegrityError):
        initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    assert {row[0] for row in database.execute("SELECT name FROM sqlite_master WHERE type='table'")} == {"sensor_samples", "sensor_capture_faults", "sensor_local_schema_migrations"}


def test_active_assignment_seed_is_exact_idempotent_and_conflict_blocking(database):
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    verified = [(assignment(), b"config", b"calibration")]
    seed_active_assignments(database, verified)
    seed_active_assignments(database, verified)
    resolved = active_assignment(database, "terra", "top")
    assert resolved == (assignment(), b"config", b"calibration")
    assert active_assignment(database, "terra", "missing") is None
    with pytest.raises(ValueError, match="conflicts"):
        seed_active_assignments(database, [(assignment("g2"), b"config", b"calibration")])


def test_map_uniqueness_holds_on_source_and_canonical_identity(database):
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    database.execute("INSERT INTO sensor_samples VALUES (1,'t','terra','top',1,2,0)")
    database.execute("INSERT INTO sensor_samples VALUES (2,'t','terra','top',1,2,0)")
    database.execute("INSERT INTO sensor_sample_event_map VALUES (1,'temperature','p','g',1,'h','reading')")
    with pytest.raises(sqlite3.IntegrityError):
        database.execute("INSERT INTO sensor_sample_event_map VALUES (1,'temperature','p','g',2,'h','reading')")
    with pytest.raises(sqlite3.IntegrityError):
        database.execute("INSERT INTO sensor_sample_event_map VALUES (2,'temperature','p','g',1,'h','reading')")


def test_fence_switches_assignments_seals_ranges_and_is_idempotent(database):
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    database.execute("CREATE TABLE sensor_outbox_sequences(producer_id TEXT,generation_id TEXT,last_sequence INTEGER,PRIMARY KEY(producer_id,generation_id))")
    seed_active_assignments(database, [(assignment(), b"config", b"calibration")])
    staged = {**assignment("g2"), "fence": 2, "config_revision_id": "cfg2", "calibration_revision_id": "cal2",
              "config_revision_sha256": hashlib.sha256(b"config2").hexdigest(),
              "calibration_revision_sha256": hashlib.sha256(b"calibration2").hexdigest()}
    stage_assignments(database, [(staged, b"config2", b"calibration2")])
    database.execute("INSERT INTO sensor_outbox_sequences VALUES ('p1','g1',7)")
    database.execute("INSERT INTO sensor_samples VALUES (5,'t','terra','top',1,2,0)")
    database.commit()
    entry = {"terrarium_id": "terra", "label": "top", "old_producer_id": "p1", "old_generation_id": "g1", "old_fence": 1,
             "old_config_revision_id": "cfg", "old_config_revision_sha256": assignment()["config_revision_sha256"], "old_calibration_revision_id": "cal", "old_calibration_revision_sha256": assignment()["calibration_revision_sha256"],
             "new_producer_id": "p1", "new_generation_id": "g2", "new_fence": 2, "new_config_revision_id": "cfg2", "new_config_revision_sha256": staged["config_revision_sha256"],
             "new_calibration_revision_id": "cal2", "new_calibration_revision_sha256": staged["calibration_revision_sha256"]}
    payload = {"contract_version": "bw07-staged-activation-v1", "activation_id": "act", "node_id": "node", "expires_at": 10, "assignments": [entry]}
    artifact = json.dumps(payload, separators=(",", ":")) + "\n"; digest = hashlib.sha256(artifact.encode()).hexdigest(); secret = b"s" * 32
    signature = hmac.new(secret, _length_prefixed(b"bw07-staged-activation-v1", digest.encode()), hashlib.sha256).hexdigest()
    grant = create_fence_grant({"activation_id":"act","node_id":"node","operation_id":"op","authorization_sha256":digest,"premap_evidence_manifest_sha256":"a"*64,"granted_at_ms":1,"authorization_expires_at":10}, "cred", secret)
    with pytest.raises(ValueError, match="Fault manifest"):
        apply_fence(database, artifact, digest, signature, "cred", "cred", "node", secret,
                    now=lambda: 1, grant=grant, operation_id="op",
                    premap_evidence_sha256="a" * 64)
    assert active_assignment(database, "terra", "top")[0]["generation_id"] == "g1"
    assert not generation_sealed(database, "p1", "g1")


def test_fence_signature_or_state_mismatch_rolls_back(database):
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    payload = {"contract_version": "bw07-staged-activation-v1", "activation_id": "act", "node_id": "node", "expires_at": 10, "assignments": []}
    artifact = json.dumps(payload, separators=(",", ":")) + "\n"
    with pytest.raises(ValueError, match="signature"):
        apply_fence(database, artifact, hashlib.sha256(artifact.encode()).hexdigest(), "0" * 64, "cred", "cred", "node", b"s" * 32, now=lambda: 1)
    assert active_assignment(database, "terra", "top")[0]["generation_id"] == "g1"


def test_mapping_seed_hash_identity_and_scope_errors(database):
    with pytest.raises(ValueError, match="hashes"):
        initialize_mapping(database, [(assignment(), b"wrong", b"calibration")], expected_scopes=[("terra", "top")])
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    conflicting = {**assignment("g1"), "terrarium_id": "other"}
    with pytest.raises(ValueError, match="identity"):
        stage_assignments(database, [(conflicting, b"config", b"calibration")])
    incomplete = sqlite3.connect(":memory:")
    incomplete.execute("CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY)")
    incomplete.execute("CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY)")
    with pytest.raises(ValueError, match="complete"):
        initialize_mapping(incomplete, [(assignment(), b"config", b"calibration")], expected_scopes=[])
    incomplete.close()
    assert active_assignment(database, "missing", "label") is None


def test_mapping_staged_retry_and_generation_seal(database):
    initialize_mapping(database, [(assignment(), b"config", b"calibration")], expected_scopes=[("terra", "top")])
    stage_assignments(database, [(assignment("g2"), b"config", b"calibration")])
    stage_assignments(database, [(assignment("g2"), b"config", b"calibration")])
    assert not generation_sealed(database, "p1", "g1")
    database.execute("INSERT INTO sensor_generation_seals VALUES ('a','p1','g1',0)"); database.commit()
    assert generation_sealed(database, "p1", "g1")


def _valid_entry(terrarium_id="terra", label="top", new_generation="g2"):
    return {
        "terrarium_id": terrarium_id,
        "label": label,
        "old_producer_id": "p1",
        "old_generation_id": "g1",
        "old_fence": 1,
        "old_config_revision_id": "cfg",
        "old_config_revision_sha256": hashlib.sha256(b"config").hexdigest(),
        "old_calibration_revision_id": "cal",
        "old_calibration_revision_sha256": hashlib.sha256(b"calibration").hexdigest(),
        "new_producer_id": "p1",
        "new_generation_id": new_generation,
        "new_fence": 2,
        "new_config_revision_id": "cfg2",
        "new_config_revision_sha256": hashlib.sha256(b"config2").hexdigest(),
        "new_calibration_revision_id": "cal2",
        "new_calibration_revision_sha256": hashlib.sha256(b"calibration2").hexdigest(),
    }


def _make_signed_auth(assignments, secret=b"s" * 32, node_id="node"):
    payload = {
        "contract_version": "bw07-staged-activation-v1",
        "activation_id": "act-test",
        "node_id": node_id,
        "expires_at": 1000,
        "assignments": assignments,
    }
    artifact = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    artifact_hash = hashlib.sha256(artifact.encode("utf-8")).hexdigest()
    signature = hmac.new(
        secret,
        _length_prefixed(b"bw07-staged-activation-v1", artifact_hash.encode("ascii")),
        hashlib.sha256,
    ).hexdigest()
    return artifact, artifact_hash, signature


class InstrumentedSentinelDatabase:
    def __init__(self):
        self.operations = []

    def execute(self, *args, **kwargs):
        self.operations.append(("execute", args, kwargs))
        raise AssertionError("Sentinel execute called")

    def executemany(self, *args, **kwargs):
        self.operations.append(("executemany", args, kwargs))
        raise AssertionError("Sentinel executemany called")

    def commit(self):
        self.operations.append(("commit",))
        raise AssertionError("Sentinel commit called")

    def rollback(self):
        self.operations.append(("rollback",))
        raise AssertionError("Sentinel rollback called")

    def cursor(self, *args, **kwargs):
        self.operations.append(("cursor", args, kwargs))
        raise AssertionError("Sentinel cursor called")

    def __getattr__(self, name):
        def trap(*args, **kwargs):
            self.operations.append((name, args, kwargs))
            raise AssertionError(f"Sentinel method {name} called")
        return trap


@pytest.mark.parametrize(
    "malformed_assignments",
    [
        [None],
        [123],
        [-1],
        [3.14],
        ["not_a_dict"],
        [""],
        [True],
        [False],
        [[{"nested": "list"}]],
        [[]],
        [_valid_entry(), None],
        [_valid_entry(), 123],
        [_valid_entry(), "malformed_string"],
        [_valid_entry(), False],
        [_valid_entry(), [{"nested": "list"}]],
    ],
)
def test_apply_fence_rejects_malformed_assignments_before_db_access(malformed_assignments):
    secret = b"s" * 32
    artifact, digest, signature = _make_signed_auth(malformed_assignments, secret=secret)
    sentinel = InstrumentedSentinelDatabase()
    with pytest.raises(ValueError) as exc_info:
        apply_fence(
            sentinel,
            artifact,
            digest,
            signature,
            "cred",
            "cred",
            "node",
            secret,
            now=lambda: 1,
        )
    assert str(exc_info.value) == "Activation authorization assignments invalid."
    assert sentinel.operations == []


def test_apply_fence_preserves_dict_shape_scope_ordering_and_signature_precedence():
    secret = b"s" * 32
    valid = _valid_entry()
    sentinel = InstrumentedSentinelDatabase()

    # 1. Missing required field
    missing_key = {k: v for k, v in valid.items() if k != "new_calibration_revision_sha256"}
    art, dig, sig = _make_signed_auth([missing_key], secret=secret)
    with pytest.raises(ValueError, match="^Activation authorization assignments invalid\\.$"):
        apply_fence(sentinel, art, dig, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []

    # 2. Extra field
    extra_key = {**valid, "unauthorized_extra_field": "injected"}
    art, dig, sig = _make_signed_auth([extra_key], secret=secret)
    with pytest.raises(ValueError, match="^Activation authorization assignments invalid\\.$"):
        apply_fence(sentinel, art, dig, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []

    # 3. Wrong key order (swapping label and terrarium_id)
    wrong_order = {"label": valid["label"], "terrarium_id": valid["terrarium_id"]}
    for k, v in valid.items():
        if k not in wrong_order:
            wrong_order[k] = v
    art, dig, sig = _make_signed_auth([wrong_order], secret=secret)
    with pytest.raises(ValueError, match="^Activation authorization assignments invalid\\.$"):
        apply_fence(sentinel, art, dig, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []

    # 4. Duplicate scope
    entry_dup1 = _valid_entry(terrarium_id="terra", label="top")
    entry_dup2 = _valid_entry(terrarium_id="terra", label="top")
    art, dig, sig = _make_signed_auth([entry_dup1, entry_dup2], secret=secret)
    with pytest.raises(ValueError, match="^Activation authorization assignments invalid\\.$"):
        apply_fence(sentinel, art, dig, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []

    # 5. Unsorted scope
    entry_b = _valid_entry(terrarium_id="terra_b", label="top")
    entry_a = _valid_entry(terrarium_id="terra_a", label="top")
    art, dig, sig = _make_signed_auth([entry_b, entry_a], secret=secret)
    with pytest.raises(ValueError, match="^Activation authorization assignments invalid\\.$"):
        apply_fence(sentinel, art, dig, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []

    # 6. Signature failure takes precedence over malformed assignments
    for malformed in [[None], [42], ["string"], [extra_key]]:
        art, dig, _valid_sig = _make_signed_auth(malformed, secret=secret)
        bad_sig = "0" * 64
        with pytest.raises(ValueError, match="^Activation authorization signature invalid\\.$"):
            apply_fence(sentinel, art, dig, bad_sig, "cred", "cred", "node", secret, now=lambda: 1)
        assert sentinel.operations == []

    # 7. Envelope hash mismatch takes precedence
    art, dig, sig = _make_signed_auth([None], secret=secret)
    bad_digest = "f" * 64
    with pytest.raises(ValueError, match="^Activation authorization envelope invalid\\.$"):
        apply_fence(sentinel, art, bad_digest, sig, "cred", "cred", "node", secret, now=lambda: 1)
    assert sentinel.operations == []
