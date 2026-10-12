import importlib.util
import json
import sqlite3
import sys

import pytest

from sensors import sensor_assignment_v3 as v3
from sensors.sensor_transition_store import PendingTransition, TransitionStore
from sensors.sensor_config_transition_test_helpers import (
    UUID,
    acknowledge,
    ack_response,
    assignment,
    database,
    fetched,
    operation,
    ptr,
)


def test_schema_preserves_existing_tables_and_immutable_records(tmp_path):
    db, store = database(tmp_path, ptr())
    before = db.execute("PRAGMA table_info(sensor_capture_assignments)").fetchall()
    op = operation(ptr(), ptr("g2", 2, 1))
    fetched(store, op)
    assert db.execute("PRAGMA table_info(sensor_capture_assignments)").fetchall() == before
    for sql in [
        "DELETE FROM sensor_config_transition_operations",
        "UPDATE sensor_config_transition_events SET state='blocked'",
        "INSERT OR REPLACE INTO sensor_config_transition_operations SELECT * FROM sensor_config_transition_operations",
    ]:
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(sql)
    db.close()


def test_fetch_stage_ack_switch_commit_and_replay(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    assert fetched(store, op) == UUID
    assert fetched(store, op) == UUID
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 4))
    event = {"producer_id": "p1", "generation_id": "g1", "sequence": 2, "gap_range_end": 4}
    db.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("p1", "g1", 2, "a" * 64, "gap_marker", json.dumps(event)),
    )
    db.commit()
    receipt = store.switch(UUID)
    parsed = json.loads(receipt)
    assert parsed["old_seals"][0]["final_sequence"] == 4
    assert db.execute("SELECT final_sequence FROM sensor_generation_seals").fetchone() == (4,)
    assert db.execute("SELECT slot,generation_id FROM sensor_capture_assignments").fetchall() == [
        ("active", "g2")
    ]
    assert store.replay(UUID, "receipt") == receipt

    def durable_effects():
        return [
            db.execute(
                "SELECT * FROM sensor_capture_assignments ORDER BY terrarium_id,label,slot"
            ).fetchall(),
            db.execute(
                "SELECT * FROM sensor_generation_seals ORDER BY producer_id,generation_id"
            ).fetchall(),
            db.execute(
                "SELECT * FROM sensor_config_transition_events ORDER BY operation_id,ordinal"
            ).fetchall(),
            db.execute(
                "SELECT * FROM sensor_config_transition_sealed_assignments ORDER BY producer_id,generation_id"
            ).fetchall(),
            db.execute(
                "SELECT * FROM sensor_config_transition_receipts ORDER BY operation_id"
            ).fetchall(),
        ]

    effects = durable_effects()
    assert store.switch(UUID) == receipt
    assert durable_effects() == effects
    proof = v3.bytes_for(
        {
            "mode": "config-transition-receipt",
            "protocol_version": "v3",
            "node_id": "node",
            "operation_id": UUID,
            "receipt_sha256": v3.sha256(receipt),
            "committed": True,
            "state": "committed",
        }
    )
    store.commit_proof(UUID, proof, outer_signature=b"outer", signer="cred")
    store.commit_proof(UUID, proof, outer_signature=b"outer", signer="cred")
    assert store.replay(UUID, "proof") == proof
    committed_effects = durable_effects()
    assert store.switch(UUID) == receipt
    assert durable_effects() == committed_effects
    with pytest.raises(ValueError):
        store.commit_proof(UUID, b"other", outer_signature=b"outer", signer="cred")
    db.close()


def test_commit_proof_requires_switched_and_exact_committed_response(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    with pytest.raises(ValueError, match="requires switched"):
        store.commit_proof(UUID, b"{}", outer_signature=b"x", signer="cred")
    store.stage(UUID)
    acknowledge(store, op)
    store.switch(UUID)
    for bad in [
        b"{",
        v3.bytes_for(
            {
                "mode": "config-transition-receipt",
                "protocol_version": "v3",
                "node_id": "node",
                "operation_id": UUID,
                "receipt_sha256": "0" * 64,
                "committed": True,
                "state": "committed",
            }
        ),
    ]:
        with pytest.raises(ValueError, match="response invalid"):
            store.commit_proof(UUID, bad, outer_signature=b"x", signer="cred")
    db.close()


@pytest.mark.parametrize("point", ["sealed", "old-removed", "new-promoted", "receipt", "switched"])
def test_every_switch_boundary_rolls_back_to_old_map(point, tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)

    def stop(name, _db):
        if name == point:
            raise RuntimeError("crash")

    db, store = database(tmp_path, old, stop)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    with pytest.raises(RuntimeError):
        store.switch(UUID)
    assert db.execute(
        "SELECT slot,generation_id FROM sensor_capture_assignments ORDER BY slot"
    ).fetchall() == [("active", "g1"), ("staged", "g2")]
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert store.replay(UUID, "receipt") is None
    db.close()


def test_remove_all_zero_sequence_and_no_filesystem(tmp_path, monkeypatch):
    old = ptr()
    db, store = database(tmp_path, old)
    op = operation(old, None)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    monkeypatch.setattr(
        "builtins.open", lambda *_: (_ for _ in ()).throw(AssertionError("file IO"))
    )
    receipt = store.switch(UUID)
    assert json.loads(receipt)["old_seals"][0]["final_sequence"] == 0
    assert db.execute(
        "SELECT COUNT(*) FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == (0,)
    db.close()


def test_conflicts_complete_map_and_high_water_fail_closed(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    changed = {**op, "node_id": "other"}
    raw = v3.bytes_for(changed)
    with pytest.raises(ValueError):
        store.fetch(
            raw,
            publication_bytes=raw,
            publication_sha256=v3.sha256(raw),
            publication_signature=b"s",
            pinned_signer="c",
            request_sha256=op["request_sha256"],
            operation_set_sha256=op["operation_set_sha256"],
            created_at=1,
            published_at=2,
        )
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES ('p1','g1',1)")
    db.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("p1", "g1", 2, "a" * 64, "reading", json.dumps({"sequence": 2})),
    )
    db.commit()
    with pytest.raises(ValueError, match="exceeds seal"):
        store.switch(UUID)
    db.close()


def test_artifact_state_block_replay_and_unknown_paths(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    raw = v3.bytes_for(op)
    fetched(store, op)
    assert store.replay(UUID, "operation") == raw
    assert store.replay("11111111-1111-4111-8111-111111111111", "operation") is None
    with pytest.raises(ValueError, match="unknown"):
        store.stage("11111111-1111-4111-8111-111111111111")
    store.artifact(UUID, "extra", b"bytes", signature=b"sig", signer="cred")
    store.artifact(UUID, "extra", b"bytes", signature=b"sig", signer="cred")
    assert store.pending_artifacts(UUID) == [("extra", b"bytes")]
    with pytest.raises(ValueError, match="conflicts"):
        store.artifact(UUID, "extra", b"other", signature=b"sig", signer="cred")
    store.block(UUID, b"blocked")
    assert db.execute("SELECT state FROM sensor_config_transition_operations").fetchone() == (
        "blocked",
    )
    with pytest.raises(ValueError, match="invalid transition state"):
        store.stage(UUID)
    with pytest.raises(KeyError):
        store.replay(UUID, "bad")
    db.close()


def test_stage_retained_added_remove_and_pointer_conflicts(tmp_path):
    old = ptr()
    db, store = database(tmp_path, old)
    retained = operation(old, old)
    fetched(store, retained)
    store.stage(UUID)
    assert db.execute(
        "SELECT COUNT(*) FROM sensor_capture_assignments WHERE slot='staged'"
    ).fetchone() == (0,)
    db.close()
    db, store = database(tmp_path, None)
    new = ptr()
    added = operation(None, new)
    fetched(store, added)
    store.stage(UUID)
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='staged'"
    ).fetchone() == ("g1",)
    db.close()
    db, store = database(tmp_path, old)
    removed = operation(old, None)
    fetched(store, removed)
    store.stage(UUID)
    assert db.execute(
        "SELECT COUNT(*) FROM sensor_capture_assignments WHERE slot='staged'"
    ).fetchone() == (0,)
    db.close()
    db, store = database(tmp_path, old)
    op = operation(old, ptr("g2", 2, 1))
    fetched(store, op)
    conflicting = TransitionStore._pointer_row(ptr("other", 3, 2), "staged")
    db.execute(
        "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", conflicting
    )
    db.commit()
    with pytest.raises(ValueError, match="staged pointer conflicts"):
        store.stage(UUID)
    db.close()


def test_stage_rejects_active_and_complete_map_drift(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    db.execute("UPDATE sensor_capture_assignments SET fence=9 WHERE slot='active'")
    db.commit()
    with pytest.raises(ValueError, match="active pointer mismatch"):
        store.stage(UUID)
    db.close()
    db, store = database(tmp_path, None)
    op = operation(ptr(), ptr("g2", 2, 1))
    fetched(store, op)
    with pytest.raises(ValueError, match="complete map"):
        store.stage(UUID)
    db.close()


def test_switch_requires_ack_and_revalidates_active_and_staged_rows(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    with pytest.raises(ValueError, match="acknowledgement"):
        store.switch(UUID)
    acknowledge(store, op)
    db.execute("UPDATE sensor_capture_assignments SET fence=9 WHERE slot='active'")
    db.commit()
    with pytest.raises(ValueError, match="active pointer changed"):
        store.switch(UUID)
    db.close()
    db, store = database(tmp_path, old)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("UPDATE sensor_capture_assignments SET fence=9 WHERE slot='staged'")
    db.commit()
    with pytest.raises(ValueError, match="staged pointer changed"):
        store.switch(UUID)
    db.close()


def test_fetch_projection_hash_bytes_and_string_evidence_failures(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    raw = v3.bytes_for(op)
    for kwargs, match in [
        ({"publication_sha256": "0" * 64}, "publication hash"),
        (
            {"publication_bytes": b"other", "publication_sha256": v3.sha256(b"other")},
            "publication bytes",
        ),
        ({"created_at": 2}, "projection"),
    ]:
        values = {
            "publication_bytes": raw,
            "publication_sha256": v3.sha256(raw),
            "publication_signature": "sig",
            "pinned_signer": "cred",
            "request_sha256": op["request_sha256"],
            "operation_set_sha256": op["operation_set_sha256"],
            "created_at": 1,
            "published_at": 2,
        }
        values.update(kwargs)
        with pytest.raises(ValueError, match=match):
            store.fetch(raw, **values)
    spaced = json.dumps(op, indent=2).encode()
    with pytest.raises(ValueError, match="canonical"):
        store.fetch(
            spaced,
            publication_bytes=spaced,
            publication_sha256=v3.sha256(spaced),
            publication_signature=b"s",
            pinned_signer="c",
            request_sha256=op["request_sha256"],
            operation_set_sha256=op["operation_set_sha256"],
            created_at=1,
            published_at=2,
        )
    store.fetch(
        raw,
        publication_bytes=raw,
        publication_sha256=v3.sha256(raw),
        publication_signature="sig",
        pinned_signer="cred",
        request_sha256=op["request_sha256"],
        operation_set_sha256=op["operation_set_sha256"],
        created_at=1,
        published_at=2,
    )
    assert db.execute(
        "SELECT publication_signature FROM sensor_config_transition_operations"
    ).fetchone() == (b"sig",)
    db.close()


def test_state_idempotency_unknown_ack_artifact_and_missing_required(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    with pytest.raises(ValueError, match="unknown transition"):
        store.acknowledge("11111111-1111-4111-8111-111111111111", b"ack")
    store.stage(UUID)
    store.stage(UUID)
    acknowledge(store, op)
    acknowledge(store, op)
    db.execute("DROP TRIGGER sensor_config_transition_artifacts_immutable_delete")
    db.execute("DELETE FROM sensor_config_transition_artifacts")
    db.commit()
    with pytest.raises(ValueError, match="required artifact"):
        store.switch(UUID)
    db.close()


def test_switch_map_set_drift_seal_conflict_and_receipt_conflict(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("DELETE FROM sensor_capture_assignments WHERE slot='active'")
    db.commit()
    with pytest.raises(ValueError, match="active map changed"):
        store.switch(UUID)
    db.close()
    db, store = database(tmp_path, old)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("DELETE FROM sensor_capture_assignments WHERE slot='staged'")
    db.commit()
    with pytest.raises(ValueError, match="staged map changed"):
        store.switch(UUID)
    db.close()
    db, store = database(tmp_path, old)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("INSERT INTO sensor_generation_seals VALUES ('other','p1','g1',0)")
    db.commit()
    with pytest.raises(ValueError, match="seal conflicts"):
        store.switch(UUID)
    db.close()


def test_direct_immutable_guards_and_sender_schema_exact(tmp_path):
    db, store = database(tmp_path, ptr())
    op = operation(ptr(), ptr("g2", 2, 1))
    fetched(store, op)
    store.artifact(UUID, "x", b"x")
    store.block(UUID, b"blocked")
    assert [row[1] for row in db.execute("PRAGMA table_info(sensor_sender_cursor)")] == [
        "cursor_name",
        "cursor",
    ]
    assert [row[1] for row in db.execute("PRAGMA table_info(sensor_outbox_terminal_faults)")] == [
        "producer_id",
        "generation_id",
        "sequence",
        "fault_code",
        "event_bytes",
        "event_sha256",
    ]
    db.execute(
        "INSERT INTO sensor_outbox_terminal_faults VALUES (?,?,?,?,?,?)",
        ("p", "g", 1, "FAULT", b"{}", v3.sha256(b"{}")),
    )
    for table in [
        "sensor_config_transition_events",
        "sensor_config_transition_artifacts",
        "sensor_outbox_terminal_faults",
    ]:
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(f"UPDATE {table} SET rowid=rowid")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(f"DELETE FROM {table}")
    with pytest.raises(sqlite3.IntegrityError, match="state projection"):
        db.execute(
            "UPDATE sensor_config_transition_operations SET state='staged',updated_at=updated_at+1"
        )
    db.close()


def test_flat_import_and_default_clock_step(tmp_path):
    spec = importlib.util.spec_from_file_location(
        "sensor_transition_store_flat",
        __import__("pathlib").Path(__file__).with_name("sensor_transition_store.py"),
    )
    module = importlib.util.module_from_spec(spec)
    old = sys.modules.get("sensor_assignment_v3")
    sys.modules["sensor_assignment_v3"] = v3
    try:
        spec.loader.exec_module(module)
    finally:
        if old is None:
            sys.modules.pop("sensor_assignment_v3", None)
        else:
            sys.modules["sensor_assignment_v3"] = old
    db, _store = database(tmp_path, ptr())
    flat = module.TransitionStore(db)
    assert isinstance(flat.clock(), int)
    db.close()


def test_existing_equal_seal_and_envelope_are_idempotent_but_conflicts_reject(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    entry = op["replaced"][0]
    store._seal(UUID, entry, old, 0)
    store._seal(UUID, entry, old, 0)
    db.execute("INSERT INTO sensor_generation_seals VALUES (?,?,?,?)", (UUID, "p1", "g1", 0))
    db.commit()
    receipt = store.switch(UUID)
    assert receipt
    db.close()
    db, store = database(tmp_path, old)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    store._seal(UUID, entry, old, 1)
    db.commit()
    with pytest.raises(ValueError, match="sealed envelope conflicts"):
        store.switch(UUID)
    db.close()


def test_receipt_and_proof_replay_conflicts_and_pending_artifacts(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    receipt = store.switch(UUID)
    store._immutable_receipt(UUID, receipt)
    with pytest.raises(ValueError, match="receipt conflicts"):
        store._immutable_receipt(UUID, b"other")
    assert [kind for kind, _raw in store.pending_artifacts(UUID)] == ["authorization", "grant"]
    proof = v3.bytes_for(
        {
            "mode": "config-transition-receipt",
            "protocol_version": "v3",
            "node_id": "node",
            "operation_id": UUID,
            "receipt_sha256": v3.sha256(receipt),
            "committed": True,
            "state": "committed",
        }
    )
    store.commit_proof(UUID, proof, outer_signature="outer", signer="cred")
    with pytest.raises(ValueError, match="proof conflicts"):
        store.commit_proof(UUID, proof, outer_signature="different", signer="cred")
    for bad in [b"{", v3.bytes_for({"mode": "wrong"})]:
        with pytest.raises(ValueError, match="response invalid"):
            store.commit_proof(UUID, bad, outer_signature=b"x", signer="cred")
    db.close()


def test_switch_unknown_missing_sequence_row_and_retained_not_sealed(tmp_path):
    db, store = database(tmp_path, ptr())
    with pytest.raises(ValueError, match="unknown"):
        store.switch(UUID)
    db.close()
    old = ptr()
    db, store = database(tmp_path, old)
    op = operation(old, old)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    receipt = store.switch(UUID)
    assert json.loads(receipt)["old_seals"] == []
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    db.close()


def test_operation_state_same_state_and_invalid_forward_skip(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store._set_state(UUID, "fetched")
    with pytest.raises(ValueError, match="invalid transition state"):
        store._set_state(UUID, "acknowledged")
    with pytest.raises(ValueError, match="unknown transition"):
        store._set_state("11111111-1111-4111-8111-111111111111", "staged")
    db.close()


@pytest.mark.parametrize(
    ("mutation", "message"),
    [
        (
            lambda ack: ack.update(operation_set_sha256="0" * 64),
            "ACK response does not match operation",
        ),
        (lambda ack: ack["authorization"].update(artifact={}), "ACK artifact envelope is invalid"),
        (
            lambda ack: ack["authorization"].update(sha256="0" * 64),
            "ACK artifact evidence is invalid",
        ),
        (
            lambda ack: ack["authorization"].update(signature="bad"),
            "ACK artifact evidence is invalid",
        ),
        (
            lambda ack: ack["authorization"].update(
                **(
                    lambda raw: {
                        "artifact": raw.decode(),
                        "sha256": v3.sha256(raw),
                    }
                )(
                    v3.bytes_for(
                        {
                            **json.loads(ack["authorization"]["artifact"]),
                            "intent": "start_fresh",
                        },
                        lf=True,
                    )
                )
            ),
            "ACK artifacts do not match operation",
        ),
    ],
)
def test_ack_rejects_missing_validation_branches(tmp_path, mutation, message):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    ack = ack_response(op)
    mutation(ack)
    with pytest.raises(ValueError, match=message):
        store.acknowledge(UUID, v3.bytes_for(ack))
    db.close()


@pytest.mark.parametrize("artifact", ["authorization", "grant"])
@pytest.mark.parametrize("field", ["operation_id", "node_id"])
def test_ack_rejects_artifact_identity_mismatch(tmp_path, artifact, field):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    ack = ack_response(op)
    payload = json.loads(ack[artifact]["artifact"])
    payload[field] = (
        "11234567-89ab-4cde-8123-456789abcdef" if field == "operation_id" else "other-node"
    )
    raw = v3.bytes_for(payload, lf=True)
    ack[artifact]["artifact"] = raw.decode()
    ack[artifact]["sha256"] = v3.sha256(raw)
    with pytest.raises(ValueError, match="ACK artifacts do not match operation"):
        store.acknowledge(UUID, v3.bytes_for(ack))
    db.close()


def test_switch_replay_fails_closed_on_corrupt_receipt_hash(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    receipt = store.switch(UUID)
    db.execute("DROP TRIGGER sensor_config_transition_receipts_immutable_update")
    db.execute("UPDATE sensor_config_transition_receipts SET receipt_sha256=?", ("0" * 64,))
    db.commit()
    with pytest.raises(ValueError, match="persisted receipt evidence"):
        store.switch(UUID)
    assert store.replay(UUID, "receipt") == receipt
    db.close()


@pytest.mark.parametrize("state", ["fetched", "staged", "acknowledged", "switched", "blocked"])
def test_unresolved_operation_reports_each_noncommitted_state(tmp_path, state):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    if state in ("staged", "acknowledged", "switched"):
        store.stage(UUID)
    if state in ("acknowledged", "switched"):
        acknowledge(store, op)
    if state == "switched":
        store.switch(UUID)
    if state == "blocked":
        store.block(UUID, b"blocked")
    pending = store.unresolved_operation()
    assert isinstance(pending, PendingTransition)
    assert (pending.operation_id, pending.state) == (UUID, state)
    db.close()


def test_unresolved_operation_excludes_committed_and_rejects_multiple(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    receipt = store.switch(UUID)
    proof = v3.bytes_for(
        {
            "mode": "config-transition-receipt",
            "protocol_version": "v3",
            "node_id": "node",
            "operation_id": UUID,
            "receipt_sha256": v3.sha256(receipt),
            "committed": True,
            "state": "committed",
        }
    )
    store.commit_proof(UUID, proof, outer_signature=b"outer", signer="cred")
    assert store.unresolved_operation() is None
    second = "11234567-89ab-4cde-8123-456789abcdef"
    op2 = {**op, "operation_id": second}
    fetched(store, op2)
    third = "21234567-89ab-4cde-8123-456789abcdef"
    fetched(store, {**op, "operation_id": third})
    with pytest.raises(ValueError, match="multiple unresolved"):
        store.unresolved_operation()
    db.close()


def test_sealed_assignment_accessor_is_empty_until_switch(tmp_path):
    db, store = database(tmp_path, ptr())
    assert store.sealed_assignment_envelopes() == []
    db.close()


def test_sealed_assignment_accessor_returns_exact_switch_envelope(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 7))
    db.commit()
    store.switch(UUID)
    expected = {
        **assignment(old),
        "config_hex": old["config_revision"]["payload"].encode().hex(),
        "calibration_hex": old["calibration_revision"]["payload"].encode().hex(),
        "final_sequence": 7,
    }
    assert store.sealed_assignment_envelopes() == [expected]
    db.close()


@pytest.mark.parametrize(
    "mutation",
    [
        lambda db: db.execute(
            "UPDATE sensor_config_transition_sealed_assignments SET envelope_sha256=?", ("0" * 64,)
        ),
        lambda db: db.execute(
            "UPDATE sensor_config_transition_sealed_assignments SET envelope_bytes=?", (b"{}",)
        ),
        lambda db: db.execute(
            "UPDATE sensor_config_transition_sealed_assignments SET final_sequence=-1"
        ),
        lambda db: db.execute(
            "UPDATE sensor_config_transition_sealed_assignments SET producer_id='wrong'"
        ),
    ],
)
def test_sealed_assignment_accessor_fails_closed_on_corrupt_evidence(tmp_path, mutation):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = database(tmp_path, old)
    op = operation(old, new)
    fetched(store, op)
    store.stage(UUID)
    acknowledge(store, op)
    store.switch(UUID)
    db.execute("DROP TRIGGER sensor_config_transition_sealed_assignments_immutable_update")
    mutation(db)
    db.commit()
    with pytest.raises(ValueError, match="malformed sealed assignment evidence"):
        store.sealed_assignment_envelopes()
    db.close()
