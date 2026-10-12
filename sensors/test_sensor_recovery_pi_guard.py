"""Tests for old-server rejection guards in BW-07 Raspberry Pi recovery.

Ensures that requests, responses, and cached tokens bound to old trust epochs
or superseded fences outside attested seals are rejected.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import stat
import json
from pathlib import Path
import sqlite3
import time
from typing import Any

import pytest

from sensors.sensor_recovery_pi import (
    OldServerRejectedError,
    ReplayTransportError,
    apply_recovery_authorization,
    init_recovery_schema,
    load_owner_binding,
    save_owner_binding,
    run_recovery_replay,
    validate_active_epoch_and_fence,
)
from sensors.sensor_recovery_pi_replay import (
    _canonical_header_map,
    _HeaderView,
    _verifier_header_view,
)
from sensors.sensor_recovery_protocol import (
    RecoveryProtocolError,
    verify_recovery_envelope,
)
from sensors.sensor_v1_transport import (
    HostileAckError,
    RECOVERY_REPLAY_PATH,
    sign_request_headers,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_ENDPOINT,
    TEST_KEY,
    TEST_NODE_ID,
    make_test_p,
)
from sensors.test_sensor_recovery_pi_helpers import (
    OPTS,
    attest,
    authorization,
    insert_assignment,
    owner_b,
    signed_pair,
)
from sensors.test_sensor_recovery_pi_helpers import init_real_schema
from sensors.test_sensor_recovery_pi_replay import (
    _r1_ack_response,
    _setup_activated_db,
)


def _seed_db(conn: sqlite3.Connection, p_old):
    init_real_schema(conn)
    insert_assignment(conn, p_old)
    conn.execute(
        "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
        (p_old["producer_id"], p_old["generation_id"], 10),
    )
    conn.commit()


def test_guard_without_state_table():
    conn = sqlite3.connect(":memory:")
    assert (
        validate_active_epoch_and_fence(
            conn,
            credential_id="cred-any",
            fence=1,
            terrarium_id="t",
            label="l",
            producer_id="p",
            generation_id="g",
        )
        is True
    )
    conn.close()


def test_old_server_rejection_guard(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "guard.db")
    p_old = make_test_p(fence=7)
    _seed_db(conn, p_old)

    # Without switched recovery state, returns True
    assert (
        validate_active_epoch_and_fence(
            conn,
            credential_id="old-cred",
            fence=7,
            terrarium_id="terra",
            label="temp",
            producer_id=p_old["producer_id"],
            generation_id=p_old["generation_id"],
        )
        is True
    )

    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, att_env = attest(conn, pair_env, b_fields)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_res, auth_env, _ = authorization(pair_res, att_res, b_fields, p_old, new_p)

    apply_recovery_authorization(
        conn,
        auth_env,
        candidate_key=TEST_KEY,
        context={"pair": pair_env, "attestation": att_env},
        enabled=True,
        isolated_loopback=True,
    )
    conn.execute(
        "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
        (new_p["producer_id"], new_p["generation_id"], 1),
    )
    conn.commit()

    # Old credential rejected
    with pytest.raises(OldServerRejectedError, match="Rejected old server credential"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id="old-cred",
            fence=8,
            terrarium_id="terra",
            label="temp",
            producer_id=new_p["producer_id"],
            generation_id=new_p["generation_id"],
            sequence=1,
        )

    # Active generation with matching fresh credential and active fence accepted
    assert (
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=8,
            terrarium_id="terra",
            label="temp",
            producer_id=new_p["producer_id"],
            generation_id=new_p["generation_id"],
            sequence=1,
        )
        is True
    )

    # Active generation fence mismatch rejected
    with pytest.raises(OldServerRejectedError, match="fence mismatch"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=9,
            terrarium_id="terra",
            label="temp",
            producer_id=new_p["producer_id"],
            generation_id=new_p["generation_id"],
            sequence=1,
        )

    # Sealed old generation within seal accepted
    assert (
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=7,
            terrarium_id="terra",
            label="temp",
            producer_id=p_old["producer_id"],
            generation_id=p_old["generation_id"],
            sequence=10,
        )
        is True
    )

    # Superseded fence event exceeding seal sequence rejected
    with pytest.raises(OldServerRejectedError, match="exceeds attested tail seal|interval"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=7,
            terrarium_id="terra",
            label="temp",
            producer_id=p_old["producer_id"],
            generation_id=p_old["generation_id"],
            sequence=11,
        )

    # Unknown superseded generation fence rejected
    with pytest.raises(OldServerRejectedError, match="outside active map and attested seals"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=3,
            terrarium_id="terra",
            label="temp",
            producer_id="p-unknown",
            generation_id="g-unknown",
            sequence=1,
        )

    # Scope with no active row falls through to seal lookup and rejects
    with pytest.raises(OldServerRejectedError, match="outside active map and attested seals"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id=b_fields["fresh_credential_id"],
            fence=8,
            terrarium_id="other_terra",
            label="temp",
            producer_id=new_p["producer_id"],
            generation_id=new_p["generation_id"],
            sequence=1,
        )

    conn.close()


def test_guard_with_explicit_operation_id_and_missing_replay_table(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "guard_scope.db")
    init_recovery_schema(conn)

    now_ms = int(time.time() * 1000)
    op_id = "11111111-2222-4333-8444-555555555555"
    conn.execute(
        "INSERT INTO sensor_recovery_state ("
        "operation_id, recovery_id, recovery_root_id, installation_id, endpoint, node_id, "
        "fresh_credential_id, state, pair_sha256, attestation_sha256, authorization_sha256, "
        "receipt_sha256, receipt_bytes, active_map_sha256, transport_binding_sha256, "
        "switch_record_sha256, local_sample_high_water, switched_at_ms, activation_ack_bytes, "
        "created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            op_id,
            "rec-1",
            "root-1",
            "inst-1",
            TEST_ENDPOINT,
            TEST_NODE_ID,
            "cred-good",
            "switched",
            "0" * 64,
            "1" * 64,
            "2" * 64,
            "3" * 64,
            b"rec_bytes",
            "4" * 64,
            "5" * 64,
            "6" * 64,
            0,
            now_ms,
            None,
            now_ms,
            now_ms,
        ),
    )
    conn.execute(
        "INSERT INTO sensor_recovery_replay_state VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            op_id,
            "p-old",
            "g-old",
            "terra",
            "temp",
            6,
            10,
            0,
            "in_progress",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            now_ms,
        ),
    )
    conn.commit()

    # Pass explicit operation_id matching
    assert (
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id="cred-good",
            fence=6,
            terrarium_id="terra",
            label="temp",
            producer_id="p-old",
            generation_id="g-old",
            sequence=5,
            operation_id=op_id,
        )
        is True
    )

    # Fence mismatch in replay seal
    with pytest.raises(OldServerRejectedError, match="fence mismatch"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id="cred-good",
            fence=7,
            terrarium_id="terra",
            label="temp",
            producer_id="p-old",
            generation_id="g-old",
            sequence=5,
            operation_id=op_id,
        )

    # Drop replay state table to test branch without replay table
    conn.execute("DROP TABLE sensor_recovery_replay_state")
    conn.commit()

    with pytest.raises(OldServerRejectedError, match="outside active map and attested seals"):
        validate_active_epoch_and_fence(
            conn,
            endpoint=TEST_ENDPOINT,
            credential_id="cred-good",
            fence=6,
            terrarium_id="terra",
            label="temp",
            producer_id="p-old",
            generation_id="g-old",
            sequence=5,
            operation_id=op_id,
        )
    conn.close()


def test_guard_requires_full_sealed_interval_and_newest_epoch(tmp_path: Path):
    conn, b_fields, p_old, _pair_res, _pair_env, _receipt_res = _setup_activated_db(
        tmp_path / "guard_bounds.db"
    )
    args = {
        "endpoint": TEST_ENDPOINT,
        "credential_id": b_fields["fresh_credential_id"],
        "fence": p_old["fence"],
        "terrarium_id": p_old["terrarium_id"],
        "label": p_old["label"],
        "producer_id": p_old["producer_id"],
        "generation_id": p_old["generation_id"],
    }
    with pytest.raises(OldServerRejectedError, match="positive event sequence is required"):
        validate_active_epoch_and_fence(conn, **args)
    with pytest.raises(OldServerRejectedError, match="interval"):
        validate_active_epoch_and_fence(conn, **args, sequence=9, gap_range_end=11)
    with pytest.raises(OldServerRejectedError, match="pinned active epoch"):
        validate_active_epoch_and_fence(
            conn, **{**args, "endpoint": "https://stale.invalid"}, sequence=9
        )
    with pytest.raises(OldServerRejectedError, match="pinned active epoch"):
        validate_active_epoch_and_fence(
            conn,
            **{key: value for key, value in args.items() if key != "endpoint"},
            sequence=9,
        )
    with pytest.raises(OldServerRejectedError, match="at or after its start"):
        validate_active_epoch_and_fence(conn, **args, sequence=9, gap_range_end=8)
    with pytest.raises(OldServerRejectedError, match="exceeds the committed outbox counter"):
        active = conn.execute(
            "SELECT fence,producer_id,generation_id FROM sensor_capture_assignments "
            "WHERE terrarium_id=? AND label=? AND slot='active'",
            (p_old["terrarium_id"], p_old["label"]),
        ).fetchone()
        validate_active_epoch_and_fence(
            conn,
            **{
                **args,
                "fence": active[0],
                "producer_id": active[1],
                "generation_id": active[2],
            },
            sequence=1,
        )
    with pytest.raises(OldServerRejectedError, match="scope does not match"):
        validate_active_epoch_and_fence(
            conn,
            **{**args, "terrarium_id": "other-terrarium"},
            sequence=9,
        )

    older = dict(b_fields, operation_id="11111111-2222-4333-8444-555555555555")
    from sensors.test_sensor_recovery_pi_helpers import insert_state_row

    insert_state_row(
        conn,
        older,
        state="switched",
        pair_sha256="a" * 64,
        attestation_sha256="b" * 64,
        switched_at_ms=1,
        created_at_ms=1,
        updated_at_ms=1,
    )
    with pytest.raises(OldServerRejectedError, match="not the newest committed epoch"):
        validate_active_epoch_and_fence(
            conn, **args, sequence=9, operation_id=older["operation_id"]
        )
    conn.close()


def test_owner_binding_save_load_is_protected_and_idempotent(tmp_path: Path):
    owner_res, binding = owner_b()
    cred_dir = tmp_path / "creds"
    path = save_owner_binding(cred_dir, binding)
    assert path.name == f"{binding['fresh_credential_id']}.owner.json"
    assert (path.stat().st_mode & 0o077) == 0
    assert (cred_dir.stat().st_mode & 0o077) == 0
    assert load_owner_binding(cred_dir, binding["fresh_credential_id"]) == binding
    assert save_owner_binding(cred_dir, binding) == path
    changed = dict(binding, endpoint="https://attacker.invalid")
    with pytest.raises(RecoveryProtocolError, match="different pinned B"):
        save_owner_binding(cred_dir, changed)


def test_owner_binding_rejects_bad_shape_missing_and_corrupt_records(tmp_path: Path):
    _owner, binding = owner_b()
    cred_dir = tmp_path / "owner-creds"
    with pytest.raises(RecoveryProtocolError, match="exact ordered B fields"):
        save_owner_binding(cred_dir, dict(reversed(tuple(binding.items()))))
    with pytest.raises(RecoveryProtocolError, match="all be strings"):
        save_owner_binding(cred_dir, dict(binding, endpoint=None))
    cred_dir.mkdir(mode=0o700)
    with pytest.raises(FileNotFoundError, match="Owner binding file not found"):
        load_owner_binding(cred_dir, binding["fresh_credential_id"])

    path = save_owner_binding(cred_dir, binding)
    path.write_bytes(b"x" * 4097)
    with pytest.raises(RecoveryProtocolError, match="exceeds the local record quota"):
        load_owner_binding(cred_dir, binding["fresh_credential_id"])
    path.write_bytes(b"{}")
    with pytest.raises(RecoveryProtocolError, match="noncanonical or mismatched"):
        load_owner_binding(cred_dir, binding["fresh_credential_id"])


def test_owner_binding_save_cleans_up_short_write(tmp_path: Path, monkeypatch):
    _owner, binding = owner_b()
    cred_dir = tmp_path / "short-write"
    monkeypatch.setattr(os, "write", lambda _fd, _data: 0)
    with pytest.raises(OSError, match="short write"):
        save_owner_binding(cred_dir, binding)
    assert list(cred_dir.iterdir()) == []


def test_owner_binding_rejects_unverified_temp_file(tmp_path: Path, monkeypatch):
    _owner, binding = owner_b()
    cred_dir = tmp_path / "bad-owner-temp"
    real_fstat = os.fstat

    def invalid_fstat(fd):
        st = real_fstat(fd)
        return os.stat_result(
            (
                stat.S_IFDIR | 0o700,
                st.st_ino,
                st.st_dev,
                st.st_nlink,
                st.st_uid,
                st.st_gid,
                0,
                0,
                0,
                0,
            )
        )

    monkeypatch.setattr(os, "fstat", invalid_fstat)
    with pytest.raises(PermissionError, match="temporary Owner binding failed"):
        save_owner_binding(cred_dir, binding)
    assert list(cred_dir.iterdir()) == []


def test_owner_binding_rejects_published_inode_mismatch(tmp_path: Path, monkeypatch):
    _owner, binding = owner_b()
    cred_dir = tmp_path / "bad-owner-inode"
    monkeypatch.setattr(os, "link", lambda source, target: shutil.copyfile(source, target))
    with pytest.raises(PermissionError, match="inode does not match"):
        save_owner_binding(cred_dir, binding)
    assert len(list(cred_dir.iterdir())) == 1


# -----------------------------------------------------------------------------
# Response header canonicalization
# -----------------------------------------------------------------------------


def test_canonical_header_map_from_plain_iterable():
    """A non-Mapping, non-sequence header source is still canonicalized."""

    class PlainHeaders:
        def __iter__(self):
            yield ("X-TT-ACK-Body-SHA256", "a" * 64)
            yield ("Content-Type", "application/json")

        def __len__(self):
            return 2

    result = _canonical_header_map(PlainHeaders())
    assert result["X-TT-ACK-Body-SHA256"] == "a" * 64
    assert result["Content-Type"] == "application/json"


def test_canonical_header_map_rejects_duplicate_case():
    with pytest.raises(RecoveryProtocolError, match="duplicate response header"):
        _canonical_header_map(
            [("X-TT-ACK-Body-SHA256", "a" * 64), ("x-tt-ack-body-sha256", "b" * 64)]
        )


def test_canonical_header_map_rejects_array_value():
    with pytest.raises(RecoveryProtocolError, match="carries multiple values"):
        _canonical_header_map({"X-TT-ACK-Body-SHA256": ["a" * 64, "b" * 64]})


def test_header_view_preserves_duplicates_and_missing_raises():
    view = _HeaderView([("X-TT-ACK-Signature", "s1"), ("x-tt-ack-signature", "s2")])
    assert view.items() == [("X-TT-ACK-Signature", "s1"), ("x-tt-ack-signature", "s2")]
    assert "X-TT-ACK-Signature" in view
    assert view["x-tt-ack-signature"] == "s1"
    with pytest.raises(KeyError):
        view["missing"]


def test_verifier_header_view_plain_iterable():
    """A non-Mapping header source gets a duplicate-preserving view."""

    class PlainHeaders:
        def __iter__(self):
            yield ("X-TT-ACK-Body-SHA256", "a" * 64)

        def __len__(self):
            return 1

    view = _verifier_header_view(PlainHeaders())
    assert isinstance(view, _HeaderView)
    assert view["X-TT-ACK-Body-SHA256"] == "a" * 64


# -----------------------------------------------------------------------------
# HTTP status and shared request/ACK verification over the real route
# -----------------------------------------------------------------------------


def test_replay_missing_status_rejected(tmp_path: Path):
    """A response with no integer HTTP status acknowledges nothing (fail closed)."""
    conn, b_fields, _p_old, _pair_res, _pair_env, _receipt_res = _setup_activated_db(
        tmp_path / "no_status.db"
    )
    op_id = b_fields["operation_id"]

    def no_status_transport(_method, _url, _req_headers, req_body, _timeout):
        resp = _r1_ack_response(b_fields, req_body)

        class NoStatus:
            body = resp.body
            headers = {}

        return NoStatus()

    with pytest.raises(ReplayTransportError, match="missing or not an integer"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=no_status_transport,
            enabled=True,
            isolated_loopback=True,
        )
    # No cursor advanced.
    assert (
        conn.execute(
            "SELECT cursor FROM sensor_recovery_replay_state WHERE operation_id=?", (op_id,)
        ).fetchone()[0]
        == 0
    )
    conn.close()


def test_replay_duplicate_ack_header_rejected(tmp_path: Path):
    """A duplicated ACK header (case alias) is rejected by the shared v1 verifier."""
    conn, b_fields, _p_old, _pair_res, _pair_env, _receipt_res = _setup_activated_db(
        tmp_path / "dup_hdr.db"
    )
    op_id = b_fields["operation_id"]

    def duplicate_header_transport(_method, _url, _req_headers, req_body, _timeout):
        resp = _r1_ack_response(b_fields, req_body)
        resp.headers = dict(resp.headers)
        resp.headers["x-tt-ack-signature"] = resp.headers["X-TT-ACK-Signature"]
        return resp

    with pytest.raises(HostileAckError, match="Duplicate ACK header"):
        run_recovery_replay(
            conn,
            op_id,
            candidate_key=TEST_KEY,
            transport=duplicate_header_transport,
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_replay_transmits_shared_signed_request_headers(tmp_path: Path):
    """The transmitted W headers are exactly the shared builder's output for saved facts.

    This is a real request-verifier/HMAC vector: the recorded headers must reproduce
    ``sign_request_headers`` from the actual transmitted W, the persisted fresh credential and
    node, the saved attempt nonce, and the recovery replay route.
    """
    conn, b_fields, p_old, _pair_res, _pair_env, _receipt_res = _setup_activated_db(
        tmp_path / "req_hdrs.db"
    )
    op_id = b_fields["operation_id"]
    captured: dict[str, Any] = {}

    def capture_transport(_method, _url, req_headers, req_body, _timeout):
        captured["headers"] = dict(req_headers)
        captured["body"] = req_body
        env_res = verify_recovery_envelope(req_body, TEST_KEY, OPTS, expected_b=b_fields)
        captured["entry"] = env_res.artifact_payload
        return _r1_ack_response(b_fields, req_body)

    res = run_recovery_replay(
        conn,
        op_id,
        candidate_key=TEST_KEY,
        transport=capture_transport,
        enabled=True,
        isolated_loopback=True,
    )
    assert res.completed is True

    doc = captured["entry"]
    v_bytes = bytes.fromhex(doc["batch_hex"])
    v_obj = json.loads(v_bytes.decode("utf-8"))
    expected = sign_request_headers(
        body_bytes=captured["body"],
        method="POST",
        path=RECOVERY_REPLAY_PATH,
        credential_id=b_fields["fresh_credential_id"],
        node_id=b_fields["node_id"],
        batch_id=v_obj["batch_id"],
        generation_id=p_old["generation_id"],
        fence=str(p_old["fence"]),
        timestamp=str(doc["sent_at_ms"] // 1000),
        nonce=doc["nonce"],
        secret=TEST_KEY,
    )
    assert captured["headers"] == expected
    # The signed body digest binds the ACTUAL transmitted W, and the batch_hex binds V.
    assert captured["headers"]["X-TT-Body-SHA256"] == hashlib.sha256(captured["body"]).hexdigest()
    assert json.loads(v_bytes.decode("utf-8"))["events"]
