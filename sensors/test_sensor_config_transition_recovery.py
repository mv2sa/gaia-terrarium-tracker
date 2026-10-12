import hashlib
import json

import pytest

from sensors.sensor_recovery_completion import complete_recovery_switch
from sensors.sensor_transition_store import TransitionStore
from sensors.sensor_config_transition_test_helpers import database, ptr


def ptr_hex(generation="g1", fence=1, channel=0):
    config = f'{{"channel":{channel},"terrarium":"terra","label":"temp"}}'
    cal = '{"temp_offset_c":0,"humidity_offset_pct":0}'
    return {
        "terrarium_id": "terra",
        "label": "temp",
        "producer_id": "p1",
        "generation_id": generation,
        "fence": fence,
        "config_revision": {
            "id": f"c{generation}",
            "sha256": hashlib.sha256(config.encode()).hexdigest(),
            "payload_hex": config.encode().hex(),
        },
        "calibration_revision": {
            "id": f"a{generation}",
            "sha256": hashlib.sha256(cal.encode()).hexdigest(),
            "payload_hex": cal.encode().hex(),
        },
    }


def recovery_database(tmp_path, old):
    return database(tmp_path, old)


def noop_validate(_connection):
    """Generic validator stand-in; consumer callbacks own the real authenticated checks."""


def make_persist(sink=None, *, table=True):
    def persist(connection):
        if table:
            connection.execute(
                "CREATE TABLE IF NOT EXISTS sensor_recovery_receipts "
                "(operation_id TEXT PRIMARY KEY, receipt_bytes BLOB)"
            )
            connection.execute(
                "INSERT INTO sensor_recovery_receipts VALUES (?,?)", ("recovery-1", b"receipt")
            )
        if sink is not None:
            sink.append("receipt")
        return "committed"

    return persist


def test_recovery_completion_commits_seals_pointers_and_persist_without_v3_rows(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("p1", "g1", 7, "a" * 64, "gap_marker", json.dumps({"sequence": 7, "gap_range_end": 10})),
    )
    db.commit()
    persisted = []

    result = complete_recovery_switch(
        store,
        seal_owner="recovery-1",
        old_pointers=[old],
        new_assignments=[new],
        receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
        validate=noop_validate,
        persist=make_persist(persisted),
    )
    assert result == "committed"
    assert persisted == ["receipt"]
    assert db.execute(
        "SELECT activation_id,producer_id,generation_id,final_sequence FROM sensor_generation_seals"
    ).fetchall() == [("recovery-1", "p1", "g1", 10)]
    assert db.execute(
        "SELECT slot,generation_id FROM sensor_capture_assignments ORDER BY slot"
    ).fetchall() == [("active", "g2")]
    # No fake v3 parent and no v3 child FK rows.
    assert db.execute("SELECT COUNT(*) FROM sensor_config_transition_operations").fetchone() == (0,)
    assert db.execute(
        "SELECT COUNT(*) FROM sensor_config_transition_sealed_assignments"
    ).fetchone() == (0,)
    # Reopen and read the committed seal evidence. Recovery seals are intentionally NOT projected
    # through the v3 child table, so the daemon boundary stays empty; the actual recovery-owned
    # evidence is sensor_generation_seals.
    reopened = TransitionStore(db, clock=lambda: 10)
    assert reopened.sealed_assignment_envelopes() == []
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (1,)
    db.close()


def test_recovery_completion_accepts_payload_hex_recovery_profile_pointers(tmp_path):
    old, new = ptr(), ptr_hex("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.commit()
    complete_recovery_switch(
        store,
        seal_owner="recovery-hex",
        old_pointers=[old],
        new_assignments=[new],
        receipt_old_seals=[{"pointer": old, "final_sequence": 0}],
        validate=noop_validate,
        persist=make_persist(table=False),
    )
    row = db.execute(
        "SELECT config_hex,calibration_hex FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone()
    assert (
        bytes.fromhex(row[0]).decode()
        == bytes.fromhex(new["config_revision"]["payload_hex"]).decode()
    )
    assert (
        bytes.fromhex(row[1]).decode()
        == bytes.fromhex(new["calibration_revision"]["payload_hex"]).decode()
    )
    db.close()


def test_recovery_completion_requires_callable_validate_and_persist(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.commit()
    base = dict(
        seal_owner="recovery-1",
        old_pointers=[old],
        new_assignments=[new],
        receipt_old_seals=[{"pointer": old, "final_sequence": 0}],
    )
    with pytest.raises(ValueError, match="validate must be a callable"):
        complete_recovery_switch(store, **base, validate=None, persist=noop_validate)
    with pytest.raises(ValueError, match="persist must be a callable"):
        complete_recovery_switch(store, **base, validate=noop_validate, persist=None)
    # A refused call writes nothing.
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == ("g1",)
    db.close()


def test_recovery_completion_validator_runs_before_any_write(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.commit()
    observed = {}

    def validate(connection):
        # The callback sees the pre-mutation state on the SAME connection: no seals or pointers yet.
        observed["seals"] = connection.execute(
            "SELECT COUNT(*) FROM sensor_generation_seals"
        ).fetchone()[0]
        observed["active"] = connection.execute(
            "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
        ).fetchone()[0]
        raise ValueError("validator refusal")

    with pytest.raises(ValueError, match="validator refusal"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
            validate=validate,
            persist=make_persist(table=False),
        )
    assert observed == {"seals": 0, "active": "g1"}
    # Validator threw inside the transaction, so everything rolled back.
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == ("g1",)
    db.close()


def test_recovery_completion_persist_runs_after_mutations_and_rolls_back(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.commit()
    observed = {}

    def persist(connection):
        # By the time persist runs, the seals and pointers are already written on this connection.
        observed["seals"] = connection.execute(
            "SELECT COUNT(*) FROM sensor_generation_seals"
        ).fetchone()[0]
        observed["active"] = connection.execute(
            "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
        ).fetchone()[0]
        raise RuntimeError("persist refusal")

    with pytest.raises(RuntimeError, match="persist refusal"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
            validate=noop_validate,
            persist=persist,
        )
    assert observed == {"seals": 1, "active": "g2"}
    # Persistence threw after the writes, so the whole transaction rolled back to old state.
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == ("g1",)
    db.close()


def test_recovery_completion_rejects_duplicate_receipt_identity(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.commit()
    with pytest.raises(ValueError, match="duplicate receipt seal identity"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[
                {"pointer": old, "final_sequence": 10},
                {"pointer": dict(old), "final_sequence": 10},
            ],
            validate=noop_validate,
            persist=make_persist(table=False),
        )
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    db.close()


def test_recovery_completion_rejects_receipt_seal_mismatch(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.commit()
    with pytest.raises(ValueError, match="old_seals do not match"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 6}],
            validate=noop_validate,
            persist=make_persist(table=False),
        )
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (0,)
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == ("g1",)
    db.close()


def test_recovery_completion_rejects_gap_over_seal(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 7))
    db.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,0,'unsent')",
        ("p1", "g1", 7, "a" * 64, "gap_marker", json.dumps({"sequence": 7, "gap_range_end": 8})),
    )
    db.commit()
    with pytest.raises(ValueError, match="outbox exceeds seal"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 7}],
            validate=noop_validate,
            persist=make_persist(table=False),
        )
    db.close()


def test_recovery_completion_rejects_conflicting_seal(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.execute("INSERT INTO sensor_generation_seals VALUES (?,?,?,?)", ("other", "p1", "g1", 5))
    db.commit()
    with pytest.raises(ValueError, match="generation seal conflicts"):
        complete_recovery_switch(
            store,
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
            validate=noop_validate,
            persist=make_persist(table=False),
        )
    db.close()


def test_recovery_completion_post_commit_fault_retains_evidence_and_is_idempotent(tmp_path):
    old, new = ptr(), ptr("g2", 2, 1)
    db, store = recovery_database(tmp_path, old)
    db.execute("INSERT INTO sensor_outbox_sequences VALUES (?,?,?)", ("p1", "g1", 10))
    db.commit()

    def after(name, _db):
        if name == "post-commit":
            raise RuntimeError("kill")

    with pytest.raises(RuntimeError):
        complete_recovery_switch(
            TransitionStore(db, clock=lambda: 10, step=after),
            seal_owner="recovery-1",
            old_pointers=[old],
            new_assignments=[new],
            receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
            validate=noop_validate,
            persist=make_persist(table=False),
        )
    # Post-commit fault is after durable commit: seals/pointers are retained.
    assert db.execute(
        "SELECT activation_id,producer_id,generation_id,final_sequence FROM sensor_generation_seals"
    ).fetchall() == [("recovery-1", "p1", "g1", 10)]
    assert db.execute(
        "SELECT generation_id FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchone() == ("g2",)
    # Re-running the same completed switch is idempotent (identical evidence accepted).
    again = complete_recovery_switch(
        store,
        seal_owner="recovery-1",
        old_pointers=[old],
        new_assignments=[new],
        receipt_old_seals=[{"pointer": old, "final_sequence": 10}],
        validate=noop_validate,
        persist=make_persist(table=False),
    )
    assert again == "committed"
    assert db.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone() == (1,)
    db.close()
