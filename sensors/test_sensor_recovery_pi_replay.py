"""Dedicated tests for BW-07 Raspberry Pi recovery replay coordinator.

Tests signed pending retry, transport failure handling, typed outbox faults,
real shared v1 ACK verification (via sensors.sensor_v1_transport), wire bindings,
persisted-B reconstruction, bounded reads, stale-epoch CAS, and fail-closed completion.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sqlite3


import pytest

from sensors.sensor_recovery_pi import (
    ReplayTransportError,
    acknowledge_activation,
    apply_recovery_authorization,
    find_missing_outbox_intervals,
    init_recovery_schema,
    run_recovery_replay,
)
from sensors.sensor_recovery_pi_attest import RecoveryStateError
from sensors.sensor_recovery_pi_replay import (
    RecoveryOutboxFault,
    _read_bounded,
)
from sensors.sensor_recovery_protocol import (
    RecoveryProtocolError,
    sign_recovery_envelope,
    verify_recovery_envelope,
)
from sensors.sensor_v1_transport import (
    HostileAckError,
    RECOVERY_REPLAY_PATH,
    build_ack,
    serialize_ack,
    sign_ack_headers,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
    make_test_p,
)
from sensors.test_sensor_recovery_pi_helpers import (
    OPTS,
    activation_ack,
    attest,
    authorization,
    build_recovery_ack_envelope,
    owner_b,
    seed_db,
    signed_pair,
)


def _setup_activated_db(db_path: Path):
    conn = sqlite3.connect(db_path)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=4)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, att_env = attest(conn, pair_env, b_fields)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_res, auth_env, _ = authorization(pair_res, att_res, b_fields, p_old, new_p)
    receipt_res, _ = apply_recovery_authorization(
        conn,
        auth_env,
        candidate_key=TEST_KEY,
        context={"pair": pair_env, "attestation": att_env},
        enabled=True,
        isolated_loopback=True,
    )
    _, ack_env, _ = activation_ack(b_fields, auth_res, receipt_res)
    acknowledge_activation(
        conn,
        ack_env,
        candidate_key=TEST_KEY,
        context={
            "authorization": auth_env,
            "receipt": sign_recovery_envelope(receipt_res, TEST_KEY, OPTS),
        },
        enabled=True,
        isolated_loopback=True,
    )
    return conn, b_fields, p_old, pair_res, pair_env, receipt_res


def _r1_ack_response(b_fields, req_body, mutate_ack=None, mutate_env=None):
    """Build a real R1 recovery replay response: signed envelope Z over shared v1 ACK A."""
    env_res = verify_recovery_envelope(req_body, TEST_KEY, OPTS, expected_b=b_fields)
    req_payload = env_res.artifact_payload
    v_bytes = bytes.fromhex(req_payload["batch_hex"])
    v_obj = json.loads(v_bytes.decode("utf-8"))

    cover_end = 0
    for ev in v_obj.get("events", []):
        seq = ev.get("sequence", 0)
        ev_end = ev.get("gap_range_end", seq)
        if ev_end > cover_end:
            cover_end = ev_end

    ack = build_ack(
        batch_id=v_obj["batch_id"],
        committed_through_sequence=cover_end,
        fence=v_obj["fence"],
        generation_id=v_obj["generation_id"],
        node_id=v_obj["node_id"],
        request_body_sha256=hashlib.sha256(req_body).hexdigest(),
        request_credential_id=req_payload["fresh_credential_id"],
        signing_credential_id=req_payload["fresh_credential_id"],
    )
    if mutate_ack:
        mutate_ack(ack)
    a_bytes = serialize_ack(ack)
    headers = sign_ack_headers(ack, path=RECOVERY_REPLAY_PATH, signer_secret=TEST_KEY)

    ack_env = build_recovery_ack_envelope(
        b_fields,
        request_nonce=req_payload["nonce"],
        request_sha256=hashlib.sha256(req_body).hexdigest(),
        receipt_sha256=req_payload["receipt_sha256"],
        cursor_before=req_payload["cursor_before"],
        cursor_after=req_payload["cursor_after"],
        batch_id=v_obj["batch_id"],
        batch_body_sha256=hashlib.sha256(v_bytes).hexdigest(),
        ack_body=a_bytes,
    )
    if mutate_env:
        mutate_env(ack, headers)

    class MockResp:
        status = 200

    MockResp.body = ack_env
    MockResp.headers = headers
    return MockResp()


def _make_transport_responder(b_fields, mutate_ack=None, mutate_env=None):
    def transport(_method, _url, _req_headers, req_body, _timeout):
        return _r1_ack_response(b_fields, req_body, mutate_ack=mutate_ack, mutate_env=mutate_env)

    return transport


def test_reserved_rows_block_before_transmission(tmp_path):
    conn, b_fields, old, *_ = _setup_activated_db(tmp_path / "reserved.db")
    try:
        conn.execute("UPDATE sensor_outbox SET delivery_state='reserved' WHERE sequence=4")
        conn.commit()
        with pytest.raises(RecoveryOutboxFault, match="reserved"):
            find_missing_outbox_intervals(conn, old["producer_id"], old["generation_id"], 4)
        calls = []
        with pytest.raises(RecoveryOutboxFault, match="reserved"):
            run_recovery_replay(
                conn,
                b_fields["operation_id"],
                candidate_key=TEST_KEY,
                transport=lambda *args: calls.append(args),
                enabled=True,
                isolated_loopback=True,
            )
        assert calls == []
        assert conn.execute("SELECT cursor FROM sensor_recovery_replay_state").fetchone()[0] == 0
    finally:
        conn.close()


def test_row_reserved_after_inventory_check_still_blocks(tmp_path):
    conn, b_fields, *_ = _setup_activated_db(tmp_path / "reserved-race.db")

    class ReservationRace:
        def __getattr__(self, name):
            return getattr(conn, name)

        def execute(self, sql, parameters=()):
            if "sequence > ?" in sql:
                conn.execute("UPDATE sensor_outbox SET delivery_state='reserved' WHERE sequence=4")
                conn.commit()
            return conn.execute(sql, parameters)

    try:
        with pytest.raises(RecoveryOutboxFault, match="reserved"):
            run_recovery_replay(
                ReservationRace(),
                b_fields["operation_id"],
                candidate_key=TEST_KEY,
                transport=lambda *args: pytest.fail("reserved row must not be sent"),
                enabled=True,
                isolated_loopback=True,
            )
    finally:
        conn.close()


def test_overlapping_gap_and_reading_fault(tmp_path):
    conn, _, old, *_ = _setup_activated_db(tmp_path / "overlap.db")
    try:
        event = json.loads(
            conn.execute("SELECT event_json FROM sensor_outbox WHERE sequence=3").fetchone()[0]
        )
        event["gap_range_end"] = 4
        conn.execute(
            "UPDATE sensor_outbox SET event_type='gap_marker',event_json=? WHERE sequence=3",
            (json.dumps(event),),
        )
        conn.commit()
        with pytest.raises(RecoveryOutboxFault, match="overlap"):
            find_missing_outbox_intervals(conn, old["producer_id"], old["generation_id"], 4)
    finally:
        conn.close()


@pytest.mark.parametrize("undercovered", [False, True])
def test_acknowledged_tail_gap_completes_without_changing_start_cursor(tmp_path, undercovered):
    conn, b_fields, _, *_ = _setup_activated_db(tmp_path / "tail-gap.db")
    try:
        event = json.loads(
            conn.execute("SELECT event_json FROM sensor_outbox WHERE sequence=4").fetchone()[0]
        )
        event["gap_range_end"] = 6
        conn.execute(
            "UPDATE sensor_outbox SET event_type='gap_marker',event_json=? WHERE sequence=4",
            (json.dumps(event),),
        )
        conn.execute("UPDATE sensor_recovery_replay_state SET final_sequence=6")
        conn.commit()
        mutation = (lambda ack: ack.update(committed_through_sequence=5)) if undercovered else None
        kwargs = dict(
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields, mutate_ack=mutation),
            enabled=True,
            isolated_loopback=True,
        )
        if undercovered:
            with pytest.raises(RecoveryProtocolError):
                run_recovery_replay(conn, b_fields["operation_id"], **kwargs)
            assert (
                conn.execute("SELECT cursor FROM sensor_recovery_replay_state").fetchone()[0] == 0
            )
        else:
            result = run_recovery_replay(conn, b_fields["operation_id"], **kwargs)
            assert result.completed
            assert conn.execute(
                "SELECT cursor,status FROM sensor_recovery_replay_state"
            ).fetchone() == (4, "completed")
            assert run_recovery_replay(conn, b_fields["operation_id"], **kwargs).completed
    finally:
        conn.close()


# -----------------------------------------------------------------------------
# Activated replay tests
# -----------------------------------------------------------------------------


def test_replay_missing_state_or_not_activated(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "rep_err.db")
    init_recovery_schema(conn)

    with pytest.raises(RuntimeError, match="No recovery state found"):
        run_recovery_replay(
            conn,
            "nonexistent-op",
            candidate_key=TEST_KEY,
            transport=lambda *args: None,
            enabled=True,
            isolated_loopback=True,
        )

    first_p = make_test_p(fence=7, generation_id="77777777-7777-4777-8777-777777777777")
    seed_db(conn, first_p, count=0)
    _, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair()
    attest(conn, pair_env, b_fields)
    with pytest.raises(RuntimeError, match="requires 'activated' state"):
        run_recovery_replay(
            conn,
            b_fields["operation_id"],
            candidate_key=TEST_KEY,
            transport=lambda *args: None,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_unknown_operation_id_rejected(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "unknown.db"
    )
    with pytest.raises(RuntimeError, match="No recovery state found"):
        run_recovery_replay(
            conn,
            "ghost-operation",
            candidate_key=TEST_KEY,
            transport=lambda *args: None,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_pending_retry_resends_exact_batch(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "retry.db"
    )
    op_id = b_fields["operation_id"]
    calls = 0

    def failing_transport(*args):
        nonlocal calls
        calls += 1
        raise ConnectionResetError("network dropped")

    with pytest.raises(ReplayTransportError, match="network dropped"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=failing_transport,
            enabled=True,
            isolated_loopback=True,
        )

    pending = conn.execute(
        "SELECT pending_batch_id, pending_cursor_before, pending_cursor_after, pending_w_bytes, pending_nonce "
        "FROM sensor_recovery_replay_state WHERE operation_id=?",
        (op_id,),
    ).fetchone()
    assert pending[0] is not None
    assert pending[1] == 0
    assert pending[2] == 4
    first_nonce = pending[4]

    def retry_transport(*args):
        retry = verify_recovery_envelope(
            args[3], TEST_KEY, OPTS, expected_b=b_fields
        ).artifact_payload
        first = verify_recovery_envelope(
            bytes(pending[3]), TEST_KEY, OPTS, expected_b=b_fields
        ).artifact_payload
        assert retry["nonce"] != first_nonce
        assert retry["batch_hex"] == first["batch_hex"]
        return _make_transport_responder(b_fields)(*args)

    # Lost-response retry: same immutable pending batch V, fresh signed W nonce.
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=retry_transport,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True
    assert res.total_events_replayed == 4
    assert (
        conn.execute(
            "SELECT pending_batch_id FROM sensor_recovery_replay_state WHERE operation_id=?",
            (op_id,),
        ).fetchone()[0]
        is None
    )
    conn.close()


def test_replay_corrupt_event_blocks(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "corrupt_ev.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("UPDATE sensor_outbox SET event_json='not-json' WHERE sequence=2")
    conn.commit()
    with pytest.raises(RecoveryOutboxFault, match="not valid JSON"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields),
            enabled=True,
            isolated_loopback=True,
        )
    assert (
        conn.execute(
            "SELECT cursor FROM sensor_recovery_replay_state WHERE operation_id=?", (op_id,)
        ).fetchone()[0]
        == 0
    )
    conn.close()


def test_replay_missing_row_blocks_completion(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "missing.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("DELETE FROM sensor_outbox WHERE sequence=3")
    conn.commit()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=_make_transport_responder(b_fields),
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is False
    assert res.missing_intervals[(p_old["producer_id"], p_old["generation_id"])] == [(3, 3)]
    conn.close()


def test_replay_deleted_outbox_cannot_complete(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "empty_out.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("DELETE FROM sensor_outbox")
    conn.commit()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=lambda *args: None,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is False
    assert res.total_events_replayed == 0
    conn.close()


def test_replay_fabricated_sequence_999_seal_10_rejected(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "fabricated.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("DELETE FROM sensor_outbox")
    conn.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,?,?)",
        (
            p_old["producer_id"],
            p_old["generation_id"],
            999,
            "h999",
            "reading",
            json.dumps(
                {
                    "producer_id": p_old["producer_id"],
                    "generation_id": p_old["generation_id"],
                    "sequence": 999,
                    "event_type": "reading",
                }
            ),
            0,
            "unsent",
        ),
    )
    conn.execute(
        "UPDATE sensor_recovery_replay_state SET final_sequence=10, cursor=0 WHERE operation_id=?",
        (op_id,),
    )
    conn.commit()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=_make_transport_responder(b_fields),
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is False
    assert res.missing_intervals[(p_old["producer_id"], p_old["generation_id"])] == [(1, 10)]
    conn.close()


def test_replay_legit_seal_zero_safely_completes(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "seal_zero.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("DELETE FROM sensor_outbox")
    conn.execute(
        "UPDATE sensor_recovery_replay_state SET final_sequence=0, cursor=0 WHERE operation_id=?",
        (op_id,),
    )
    conn.commit()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=lambda *args: None,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True
    assert res.total_events_replayed == 0
    conn.close()


def test_replay_persisted_b_rejects_receipt_drift(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "b_drift.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute("DROP TRIGGER sensor_recovery_state_identity")
    conn.execute(
        "UPDATE sensor_recovery_state SET archive_sha256=? WHERE operation_id=?",
        ("9" * 64, op_id),
    )
    conn.commit()
    with pytest.raises(RecoveryProtocolError, match="persisted receipt B field 'archive_sha256'"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields),
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_shared_ack_rejections(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "ack_fail.db"
    )
    op_id = b_fields["operation_id"]

    # Hostile signer header -> HostileAckError from the shared codec.
    def hostile_signer(_ack, headers):
        headers["X-TT-ACK-Signing-Credential-Id"] = "other-signer"

    with pytest.raises(HostileAckError, match="signer or signature encoding is invalid"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields, mutate_env=hostile_signer),
            enabled=True,
            isolated_loopback=True,
        )

    # Wrong committed_through_sequence under coverage -> shared codec returns None.
    def under_cover(ack):
        ack["committed_through_sequence"] = 0

    with pytest.raises(RecoveryProtocolError, match="committed_through_sequence does not cover"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields, mutate_ack=under_cover),
            enabled=True,
            isolated_loopback=True,
        )

    # Wrong request digest -> shared codec returns None (misbound ACK).
    def wrong_digest(ack):
        ack["request_body_sha256"] = "a" * 64

    with pytest.raises(RecoveryProtocolError, match="shared v1 ACK verification rejected"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields, mutate_ack=wrong_digest),
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_wrong_ack_signature_from_shared_codec(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "ack_sig.db"
    )
    op_id = b_fields["operation_id"]

    def bad_sig_env(_ack, headers):
        headers["X-TT-ACK-Signature"] = "f" * 64

    with pytest.raises(HostileAckError, match="signature verification failed"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=_make_transport_responder(b_fields, mutate_env=bad_sig_env),
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_wrong_path_rejected(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "wrong_path.db"
    )
    op_id = b_fields["operation_id"]

    # Re-sign the ACK headers for the production path; the recovery path check must reject.
    def production_path_env(_ack, headers):
        pass

    def transport(_method, _url, _req_headers, req_body, _timeout):
        resp = _r1_ack_response(b_fields, req_body)
        # Replace headers with ones signed for the production v1 path.
        env_res = verify_recovery_envelope(req_body, TEST_KEY, OPTS, expected_b=b_fields)
        req_payload = env_res.artifact_payload
        ack = build_ack(
            batch_id=json.loads(bytes.fromhex(req_payload["batch_hex"]).decode())["batch_id"],
            committed_through_sequence=req_payload["cursor_after"],
            fence=json.loads(bytes.fromhex(req_payload["batch_hex"]).decode())["fence"],
            generation_id=json.loads(bytes.fromhex(req_payload["batch_hex"]).decode())[
                "generation_id"
            ],
            node_id=b_fields["node_id"],
            request_body_sha256=hashlib.sha256(req_body).hexdigest(),
            request_credential_id=req_payload["fresh_credential_id"],
            signing_credential_id=req_payload["fresh_credential_id"],
        )
        resp.headers = sign_ack_headers(
            ack, path="/api/node/v1/sensor-batches", signer_secret=TEST_KEY
        )
        return resp

    with pytest.raises(HostileAckError, match="signature verification failed"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=transport,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_partial_batch_advancement(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "partial.db"
    )
    op_id = b_fields["operation_id"]
    responder = _make_transport_responder(b_fields)

    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=responder,
        max_events=2,
        max_batches=1,
        enabled=True,
        isolated_loopback=True,
    )
    cursor = conn.execute(
        "SELECT cursor, status FROM sensor_recovery_replay_state WHERE operation_id=?", (op_id,)
    ).fetchone()
    assert cursor[0] == 2
    assert cursor[1] == "in_progress"
    assert res.completed is False
    assert res.total_events_replayed == 2

    res2 = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=responder,
        max_events=2,
        enabled=True,
        isolated_loopback=True,
    )
    assert res2.completed is True
    assert res2.total_events_replayed == 2
    conn.close()


def test_replay_context_none_and_cursor_already_at_final(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "ctx_none.db"
    )
    op_id = b_fields["operation_id"]
    conn.execute(
        "UPDATE sensor_recovery_replay_state SET cursor=4, final_sequence=4 WHERE operation_id=?",
        (op_id,),
    )
    conn.commit()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=lambda *args: None,
        context=None,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True
    assert res.total_events_replayed == 0
    conn.close()


def test_replay_response_headers_without_items_attribute(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "list_headers.db"
    )
    op_id = b_fields["operation_id"]

    def list_headers_transport(method, url, req_headers, req_body, timeout):
        resp = _r1_ack_response(b_fields, req_body)
        resp.headers = list(resp.headers.items())
        return resp

    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=list_headers_transport,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True
    conn.close()


def test_replay_non_2xx_status_acknowledges_nothing(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "non2xx.db"
    )
    op_id = b_fields["operation_id"]

    def non2xx_transport(method, url, req_headers, req_body, timeout):
        resp = _r1_ack_response(b_fields, req_body)
        resp.status = 503
        return resp

    with pytest.raises(ReplayTransportError, match="status 503 is not 2xx"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=non2xx_transport,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_oversize_response_rejected(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "oversize.db"
    )
    op_id = b_fields["operation_id"]

    class OversizeResp:
        status = 200
        body = b"x" * 20000
        headers = {}

    with pytest.raises(RecoveryProtocolError, match="exceeds the 16 KiB quota"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=lambda *a: OversizeResp(),
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_stale_epoch_cas_rejects(tmp_path: Path):
    """A pending attempt whose context changed before the CAS must not clobber state."""
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "stale.db"
    )
    op_id = b_fields["operation_id"]

    def clobber_transport(_method, _url, _req_headers, req_body, _timeout):
        # Simulate a concurrent writer changing the pending attempt before we advance.
        conn.execute(
            "UPDATE sensor_recovery_replay_state SET pending_nonce=? WHERE operation_id=?",
            ("b" * 64, op_id),
        )
        conn.commit()
        return _r1_ack_response(b_fields, req_body)

    with pytest.raises(RecoveryStateError, match="CAS failed"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=clobber_transport,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_delivery_columns_unchanged(tmp_path: Path):
    conn, b_fields, p_old, pair_res, pair_env, receipt_res = _setup_activated_db(
        tmp_path / "delivery.db"
    )
    op_id = b_fields["operation_id"]
    before = conn.execute(
        "SELECT sequence, acknowledged, delivery_state FROM sensor_outbox ORDER BY sequence"
    ).fetchall()
    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=_make_transport_responder(b_fields),
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True
    after = conn.execute(
        "SELECT sequence, acknowledged, delivery_state FROM sensor_outbox ORDER BY sequence"
    ).fetchall()
    assert before == after
    conn.close()


def test_bounded_read_accepts_string_body():
    class StrBody:
        body = "hello"

    assert _read_bounded(StrBody(), 16384) == b"hello"
