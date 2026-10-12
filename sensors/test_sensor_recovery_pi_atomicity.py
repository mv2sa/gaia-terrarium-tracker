"""Crash atomicity and failure injection tests for BW-07 Raspberry Pi recovery.

Tests rollback on failure before commit, durability on failure after commit,
and real subprocess SIGKILL mid-transaction.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys

import pytest

from sensors.sensor_recovery_pi import (
    RecoveryAttestationError,
    apply_recovery_authorization,
    build_recovery_attestation,
    find_missing_outbox_intervals,
    get_historical_seals,
    init_recovery_schema,
)
from sensors.sensor_recovery_pi_replay import (
    RecoveryOutboxFault,
    _batch_covered_end,
    _decode_bounded_ack,
    _parse_outbox_event,
    _read_bounded,
)
from sensors.sensor_recovery_protocol import (
    RecoveryProtocolError,
    canonical_recovery_artifact,
    sign_recovery_envelope,
)
from sensors.sensor_outbox import SensorOutboxStore
from sensors.test_sensor_recovery_protocol_fixtures import TEST_KEY, TEST_NODE_ID, make_test_p
from sensors.test_sensor_recovery_pi_helpers import (
    OPTS,
    attest,
    authorization,
    init_real_schema,
    insert_historical_seal,
    owner_b,
    seed_db,
    signed_pair,
)


def _setup_test_db(db_path: Path):
    conn = sqlite3.connect(db_path)
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    conn.execute(
        "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            p_old["terrarium_id"],
            p_old["label"],
            "active",
            p_old["producer_id"],
            p_old["generation_id"],
            p_old["fence"],
            p_old["config_revision"]["id"],
            p_old["config_revision"]["sha256"],
            p_old["calibration_revision"]["id"],
            p_old["calibration_revision"]["sha256"],
            p_old["config_revision"]["payload_hex"],
            p_old["calibration_revision"]["payload_hex"],
        ),
    )
    conn.execute(
        "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
        (p_old["producer_id"], p_old["generation_id"], 10),
    )
    ev_json = json.dumps({"sequence": 5, "type": "reading"}, separators=(",", ":"))
    conn.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,?,?)",
        (p_old["producer_id"], p_old["generation_id"], 5, "hash", "reading", ev_json, 0, "unsent"),
    )
    conn.commit()
    conn.close()


def _build_artifacts(db_path: Path):
    conn = sqlite3.connect(db_path)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, att_env = build_recovery_attestation(
        conn,
        pair_env,
        candidate_key=TEST_KEY,
        expected_b=b_fields,
        enabled=True,
        isolated_loopback=True,
    )
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    old_p = att_res.value["active_assignments"][0]["pointer"]
    auth_doc = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": "3" * 64,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "issued_at_ms": 1700000000100,
        "expires_at_ms": 1700000900000,
        "old_assignments": [old_p],
        "new_assignments": [new_p],
        "historical_seals": [],
    }
    auth_res = canonical_recovery_artifact(auth_doc, OPTS)
    auth_env = sign_recovery_envelope(auth_res, TEST_KEY, OPTS)
    conn.close()
    return pair_env, att_env, auth_env, new_p, old_p


def _insert_gate3c_history(conn, p_hist, *, activation_id="activation-history", assignments=None):
    authorization_doc = {
        "contract_version": "bw07-staged-activation-v1",
        "activation_id": activation_id,
        "node_id": TEST_NODE_ID,
        "expires_at": 1_700_000_000,
        "assignments": assignments
        if assignments is not None
        else [
            {
                "terrarium_id": p_hist["terrarium_id"],
                "label": p_hist["label"],
                "old_producer_id": p_hist["producer_id"],
                "old_generation_id": p_hist["generation_id"],
                "old_fence": p_hist["fence"],
                "old_config_revision_id": p_hist["config_revision"]["id"],
                "old_config_revision_sha256": p_hist["config_revision"]["sha256"],
                "old_calibration_revision_id": p_hist["calibration_revision"]["id"],
                "old_calibration_revision_sha256": p_hist["calibration_revision"]["sha256"],
                "new_producer_id": "new-producer",
                "new_generation_id": "new-generation",
                "new_fence": 6,
                "new_config_revision_id": p_hist["config_revision"]["id"],
                "new_config_revision_sha256": p_hist["config_revision"]["sha256"],
                "new_calibration_revision_id": p_hist["calibration_revision"]["id"],
                "new_calibration_revision_sha256": p_hist["calibration_revision"]["sha256"],
            }
        ],
    }
    auth_text = json.dumps(authorization_doc, separators=(",", ":")) + "\n"
    receipt_doc = {
        "contract_version": "bw07-activation-receipt-v2",
        "activation_id": activation_id,
        "node_id": TEST_NODE_ID,
        "authorization_sha256": hashlib.sha256(auth_text.encode()).hexdigest(),
        "fence_grant_sha256": "a" * 64,
        "final_sample_high_water": 0,
        "old_producer_watermarks": [
            {
                "producer_id": p_hist["producer_id"],
                "generation_id": p_hist["generation_id"],
                "final_sequence": 4,
            }
        ],
        "new_generation_set": [],
        "committed_at": 1_700_000_000,
    }
    receipt_text = json.dumps(receipt_doc, separators=(",", ":")) + "\n"
    envelope = {
        "receipt": receipt_text,
        "receipt_sha256": hashlib.sha256(receipt_text.encode()).hexdigest(),
        "signature": "b" * 64,
        "signing_credential_id": "historical-credential",
    }
    conn.execute(
        "INSERT INTO sensor_activation_epochs VALUES (?,?,?,?,?)",
        (
            activation_id,
            TEST_NODE_ID,
            auth_text,
            json.dumps(envelope, separators=(",", ":")),
            "1700000000",
        ),
    )
    conn.execute(
        "INSERT INTO sensor_generation_seals VALUES (?,?,?,?)",
        (activation_id, p_hist["producer_id"], p_hist["generation_id"], 4),
    )
    return authorization_doc, receipt_doc, envelope


def test_crash_before_commit_rollback(tmp_path: Path):
    db_path = tmp_path / "test.db"
    _setup_test_db(db_path)
    pair_env, att_env, auth_env, new_p, old_p = _build_artifacts(db_path)

    conn = sqlite3.connect(db_path)

    def crash_step(name, _db):
        if name == "pointers-switched":
            raise RuntimeError("simulated crash before commit")

    with pytest.raises(RuntimeError, match="simulated crash before commit"):
        apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context={"pair": pair_env, "attestation": att_env},
            step=crash_step,
            enabled=True,
            isolated_loopback=True,
        )

    active = conn.execute(
        "SELECT producer_id, generation_id, fence FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchall()
    assert len(active) == 1
    assert active[0] == (old_p["producer_id"], old_p["generation_id"], old_p["fence"])
    assert conn.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone()[0] == 0
    state = conn.execute("SELECT state FROM sensor_recovery_state").fetchone()
    assert state[0] == "attested"
    conn.close()


def test_crash_after_commit_durability_and_retry(tmp_path: Path):
    db_path = tmp_path / "test.db"
    _setup_test_db(db_path)
    pair_env, att_env, auth_env, new_p, old_p = _build_artifacts(db_path)

    conn = sqlite3.connect(db_path)

    def crash_after(name, _db):
        if name == "post-commit":
            raise RuntimeError("simulated crash after commit")

    with pytest.raises(RuntimeError, match="simulated crash after commit"):
        apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context={"pair": pair_env, "attestation": att_env},
            step=crash_after,
            enabled=True,
            isolated_loopback=True,
        )

    active = conn.execute(
        "SELECT producer_id, generation_id, fence FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchall()
    assert active[0] == (new_p["producer_id"], new_p["generation_id"], new_p["fence"])
    assert conn.execute("SELECT state FROM sensor_recovery_state").fetchone()[0] == "switched"

    rec_res, rec_env = apply_recovery_authorization(
        conn,
        auth_env,
        candidate_key=TEST_KEY,
        context={"pair": pair_env, "attestation": att_env},
        enabled=True,
        isolated_loopback=True,
    )
    assert rec_res.value["contract_version"] == "bw07-recovery-activation-receipt-v1"
    stored_receipt = conn.execute("SELECT receipt_bytes FROM sensor_recovery_state").fetchone()[0]
    assert rec_res.raw == bytes(stored_receipt)
    retry_res, retry_env = apply_recovery_authorization(
        conn,
        auth_env,
        candidate_key=TEST_KEY,
        context={"pair": pair_env, "attestation": att_env},
        enabled=True,
        isolated_loopback=True,
    )
    assert retry_res.raw == rec_res.raw
    assert retry_env.raw == rec_env.raw
    conn.close()


@pytest.mark.parametrize(
    ("kill_phase", "expect_new"),
    [("pointers-switched", False), ("post-commit", True)],
)
def test_real_subprocess_sigkill_preserves_wholly_old_or_new_state(
    tmp_path: Path, kill_phase: str, expect_new: bool
):
    db_path = tmp_path / "kill_test.db"
    _setup_test_db(db_path)
    pair_env, att_env, auth_env, new_p, old_p = _build_artifacts(db_path)

    sub_script = f"""
import sys
import sqlite3
sys.path.insert(0, {json.dumps(os.getcwd())})
from sensors.sensor_recovery_pi import apply_recovery_authorization

conn = sqlite3.connect({json.dumps(str(db_path))})
pair_env = {json.dumps(pair_env.raw.decode("utf-8"))}.encode("utf-8")
att_env = {json.dumps(att_env.raw.decode("utf-8"))}.encode("utf-8")
auth_env = {json.dumps(auth_env.raw.decode("utf-8"))}.encode("utf-8")

def step_hook(name, db):
    if name == {json.dumps(kill_phase)}:
        sys.stdout.write("READY_FOR_KILL\\n")
        sys.stdout.flush()
        import time
        time.sleep(30)

apply_recovery_authorization(
    conn,
    auth_env,
    candidate_key={repr(TEST_KEY)},
    context={{"pair": pair_env, "attestation": att_env}},
    step=step_hook,
    enabled=True,
    isolated_loopback=True,
)
"""
    proc = subprocess.Popen(
        [sys.executable, "-c", sub_script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    ready = False
    assert proc.stdout is not None
    for line in proc.stdout:
        if "READY_FOR_KILL" in line:
            ready = True
            break

    assert ready, "Subprocess failed to signal mid-transaction readiness"

    os.kill(proc.pid, signal.SIGKILL)
    proc.wait()

    conn = sqlite3.connect(db_path)
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    active = conn.execute(
        "SELECT producer_id, generation_id, fence FROM sensor_capture_assignments WHERE slot='active'"
    ).fetchall()
    assert len(active) == 1
    expected = new_p if expect_new else old_p
    expected_state = "switched" if expect_new else "attested"
    assert active[0] == (expected["producer_id"], expected["generation_id"], expected["fence"])
    assert conn.execute("SELECT state FROM sensor_recovery_state").fetchone()[0] == expected_state
    seal_count = conn.execute("SELECT COUNT(*) FROM sensor_generation_seals").fetchone()[0]
    assert seal_count == int(expect_new)
    trust = conn.execute(
        "SELECT authorization_sha256,receipt_bytes,active_map_sha256,"
        "transport_binding_sha256,switch_record_sha256 FROM sensor_recovery_state"
    ).fetchone()
    if expect_new:
        assert all(trust[:1]) and bytes(trust[1])
        assert all(len(value) == 64 for value in trust[2:])
        assert conn.execute(
            "SELECT producer_id,generation_id,final_sequence FROM sensor_generation_seals"
        ).fetchall() == [(old_p["producer_id"], old_p["generation_id"], 10)]
    else:
        assert trust == ("", b"", "", "", "")
    if expect_new:
        receipt = bytes(
            conn.execute("SELECT receipt_bytes FROM sensor_recovery_state").fetchone()[0]
        )
        receipt_res, receipt_env = apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context={"pair": pair_env, "attestation": att_env},
            enabled=True,
            isolated_loopback=True,
        )
        retry_res, retry_env = apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context={"pair": pair_env, "attestation": att_env},
            enabled=True,
            isolated_loopback=True,
        )
        assert receipt_res.raw == receipt == retry_res.raw
        assert receipt_env.raw == retry_env.raw
    conn.close()


# -----------------------------------------------------------------------------
# Missing-interval / typed fault tests (no activation required)
# -----------------------------------------------------------------------------


def test_missing_intervals_corrupt_rows_block(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "corrupt.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 1, 'h1', 'reading', 'bad-json', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="not valid JSON"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_non_object_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "nonobj.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 1, 'h1', 'reading', '[1, 2, 3]', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="not a JSON object"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_reserved_sequence_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "reserved.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 3, 'h3', 'reading', '{\"sequence\": 99}', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="does not match the stored sequence"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_scope_mismatch_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "scope.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 1, 'h1', 'reading', '{\"sequence\": 1, \"producer_id\": \"other\"}', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="producer_id scope mismatch"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_overshooting_gap_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "overshoot.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 3, 'h3', 'gap_marker', '{\"sequence\": 3, \"gap_range_end\": 10}', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="overshoots final sequence"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_gap_marker_without_range_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "norange.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 3, 'h3', 'gap_marker', '{\"sequence\": 3}', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="lacks a gap_range_end"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_non_text_json_blocks():
    with pytest.raises(RecoveryOutboxFault, match="event_json is not text"):
        _parse_outbox_event(1, 12345, "reading", "p1", "g1", None, None)


def test_missing_intervals_gap_marker_negative_range_blocks(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "negrange.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 3, 'h3', 'gap_marker', '{\"sequence\": 3, \"gap_range_end\": 1}', 0, 'unsent')"
    )
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="before its start"):
        find_missing_outbox_intervals(conn, "p1", "g1", 6)
    conn.close()


def test_missing_intervals_edge_cases():
    conn = sqlite3.connect(":memory:")
    assert find_missing_outbox_intervals(conn, "p", "g", 0) == []
    assert find_missing_outbox_intervals(conn, "p", "g", -5) == []
    conn.close()


def test_batch_covered_end_honors_gap_and_decreasing_ranges():
    assert _batch_covered_end([{"sequence": 1, "gap_range_end": 5}, {"sequence": 2}]) == 5
    assert _batch_covered_end([]) == 0


def test_missing_intervals_valid_gap_range_covers(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "valid_gap.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    for seq in (1, 2, 5, 6):
        conn.execute(
            "INSERT INTO sensor_outbox VALUES ('p1', 'g1', ?, 'h', 'reading', ?, 0, 'unsent')",
            (seq, json.dumps({"sequence": seq})),
        )
    conn.execute(
        "INSERT INTO sensor_outbox VALUES ('p1', 'g1', 3, 'h', 'gap_marker', ?, 0, 'unsent')",
        (json.dumps({"sequence": 3, "gap_range_end": 4}),),
    )
    conn.commit()
    assert find_missing_outbox_intervals(conn, "p1", "g1", 6) == []
    conn.close()


def test_missing_intervals_trailing_tail(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "tail.db")
    init_recovery_schema(conn)
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    for seq in (1, 2):
        conn.execute(
            "INSERT INTO sensor_outbox VALUES ('p1', 'g1', ?, 'h', 'reading', ?, 0, 'unsent')",
            (seq, json.dumps({"sequence": seq})),
        )
    conn.commit()
    assert find_missing_outbox_intervals(conn, "p1", "g1", 6) == [(3, 6)]
    conn.close()


def test_bounded_read_rejects_oversize_and_nonbytes():
    class Oversize:
        def read(self, _n):
            return b"x" * 20000

    with pytest.raises(RecoveryProtocolError, match="exceeds the 16 KiB quota"):
        _read_bounded(Oversize(), 16384)

    class NonBytes:
        body = 12345

    with pytest.raises(RecoveryProtocolError, match="not bytes"):
        _read_bounded(NonBytes(), 16384)


def test_decode_bounded_ack_rejects_bad_hex_and_oversize():
    with pytest.raises(RecoveryProtocolError, match="must be a hex string"):
        _decode_bounded_ack(12345)
    with pytest.raises(RecoveryProtocolError, match="not valid hex"):
        _decode_bounded_ack("zz")
    with pytest.raises(RecoveryProtocolError, match="exceeds the 4 KiB quota"):
        _decode_bounded_ack("aa" * 5000)


@pytest.mark.parametrize("retain_exact_pointer", [False, True])
def test_gate3c_activation_history_is_attested_or_fails_closed(
    tmp_path: Path, retain_exact_pointer: bool
):
    conn = sqlite3.connect(tmp_path / "gate3c_orphan.db")
    p_active = make_test_p(fence=7)
    seed_db(conn, p_active)
    p_hist = make_test_p(fence=5, generation_id="55555555-5555-4555-8555-555555555555")
    activation_id = "activation-history"
    _insert_gate3c_history(conn, p_hist, activation_id=activation_id)
    if retain_exact_pointer:
        insert_historical_seal(conn, "op-gate3c-pointer", p_hist, 4)
    conn.commit()

    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    if not retain_exact_pointer:
        with pytest.raises(
            RecoveryAttestationError, match="no retained exact pointer/revision evidence"
        ):
            attest(conn, pair_env, b_fields)
        assert conn.execute("SELECT COUNT(*) FROM sensor_recovery_state").fetchone()[0] == 0
    else:
        att_res, att_env = attest(conn, pair_env, b_fields)
        assert att_res.value["historical_seals"] == [{"pointer": p_hist, "final_sequence": 4}]
        p_new = make_test_p(fence=8, generation_id="66666666-6666-4666-8666-666666666666")
        _auth_res, auth_env, _ = authorization(
            pair_res,
            att_res,
            b_fields,
            p_active,
            p_new,
            historical_seals=att_res.value["historical_seals"],
        )
        _receipt_res, _receipt_env = apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context={"pair": pair_env, "attestation": att_env},
            enabled=True,
            isolated_loopback=True,
        )
        replay_generations = {
            row[0]
            for row in conn.execute(
                "SELECT generation_id FROM sensor_recovery_replay_state"
            ).fetchall()
        }
        assert replay_generations == {p_active["generation_id"], p_hist["generation_id"]}
        assert conn.execute("SELECT state FROM sensor_recovery_state").fetchone()[0] == "switched"
    conn.close()


@pytest.mark.parametrize(
    "fault",
    [
        "missing-epoch",
        "missing-receipt",
        "bad-auth-shape",
        "bad-envelope-shape",
        "receipt-not-text",
        "receipt-digest",
        "receipt-identity",
        "watermark",
        "assignments-not-list",
        "auth-pointer-set",
        "invalid-json",
        "pointer-conflict",
    ],
)
def test_gate3c_historical_evidence_corruption_fails_closed(tmp_path: Path, fault: str):
    conn = sqlite3.connect(tmp_path / f"gate3c-{fault}.db")
    seed_db(conn, make_test_p(fence=7))
    p_hist = make_test_p(fence=5, generation_id="55555555-5555-4555-8555-555555555555")
    authorization_doc, receipt_doc, envelope = _insert_gate3c_history(conn, p_hist)
    if fault == "missing-epoch":
        conn.execute("DROP TABLE sensor_activation_epochs")
    elif fault == "missing-receipt":
        conn.execute("UPDATE sensor_activation_epochs SET receipt_json=NULL")
    elif fault == "bad-auth-shape":
        authorization_doc["contract_version"] = "unexpected"
    elif fault == "bad-envelope-shape":
        del envelope["signing_credential_id"]
    elif fault == "receipt-not-text":
        envelope["receipt"] = 123
    elif fault == "receipt-digest":
        envelope["receipt_sha256"] = "0" * 64
    elif fault == "receipt-identity":
        receipt_doc["activation_id"] = "another-activation"
    elif fault == "watermark":
        receipt_doc["old_producer_watermarks"][0]["final_sequence"] = 5
    elif fault == "assignments-not-list":
        authorization_doc["assignments"] = {}
    elif fault == "auth-pointer-set":
        authorization_doc["assignments"][0]["old_producer_id"] = "other-producer"
    elif fault == "invalid-json":
        conn.execute(
            "UPDATE sensor_activation_epochs SET authorization_json=?",
            ("{\n",),
        )
    elif fault == "pointer-conflict":
        insert_historical_seal(conn, "op-gate3c-pointer", p_hist, 4)
        authorization_doc["assignments"][0]["old_fence"] = 6

    if fault not in (
        "missing-epoch",
        "missing-receipt",
        "invalid-json",
    ):
        auth_text = json.dumps(authorization_doc, separators=(",", ":")) + "\n"
        receipt_doc["authorization_sha256"] = hashlib.sha256(auth_text.encode()).hexdigest()
        receipt_text = json.dumps(receipt_doc, separators=(",", ":")) + "\n"
        if fault != "receipt-not-text":
            envelope["receipt"] = receipt_text
        if fault != "receipt-digest":
            if fault != "receipt-not-text":
                envelope["receipt_sha256"] = hashlib.sha256(receipt_text.encode()).hexdigest()
        if fault != "bad-envelope-shape":
            envelope.setdefault("signing_credential_id", "historical-credential")
        conn.execute(
            "UPDATE sensor_activation_epochs SET authorization_json=?,receipt_json=?",
            (auth_text, json.dumps(envelope, separators=(",", ":"))),
        )

    conn.commit()
    with pytest.raises(RecoveryAttestationError):
        get_historical_seals(conn)
    conn.close()
