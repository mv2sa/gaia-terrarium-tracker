"""Comprehensive tests for Raspberry Pi BW-07 isolated recovery.

Covers credential exclusive publication, signed-envelope HMAC authentication before
any mutation, attestation retry identity/drift, schema guards, facade delegation,
and secret non-disclosure.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import time
from typing import Any

import pytest

from sensors.sensor_recovery_pi import (
    RecoveryAttestationError,
    RecoveryDisabledError,
    RecoveryPiConfig,
    RecoveryPiManager,
    RecoveryProtocolError,
    RecoveryStateError,
    acknowledge_activation,
    apply_recovery_authorization,
    build_recovery_attestation,
    get_historical_seals,
    get_max_known_fences,
    get_sample_high_water,
    init_recovery_schema,
    load_candidate_credential,
    run_recovery_replay,
    save_candidate_credential,
)
from sensors.sensor_recovery_pi_credential import (
    _assert_no_symlink_components,
    _assert_safe_directory,
    _assert_safe_file,
)
from sensors.sensor_recovery_protocol import (
    canonical_recovery_artifact,
    sign_recovery_envelope,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_ENDPOINT,
    TEST_KEY,
    TEST_NODE_ID,
    TEST_OPERATION_ID,
    make_test_p,
)
from sensors.test_sensor_recovery_pi_helpers import (
    OPTS,
    activation_ack,
    attest,
    authorization,
    insert_historical_seal,
    insert_state_row,
    owner_b,
    seed_db,
    signed_pair,
)
from sensors.test_sensor_recovery_pi_helpers import init_real_schema


# -----------------------------------------------------------------------------
# 1. Credential Security Tests
# -----------------------------------------------------------------------------


def test_credential_save_and_load_mode_0600(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    key_path = save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    assert key_path.exists()
    assert (key_path.stat().st_mode & 0o077) == 0
    assert (cred_dir.stat().st_mode & 0o077) == 0
    assert (key_path.stat().st_nlink) == 1
    assert load_candidate_credential(cred_dir, "cred-a") == TEST_KEY


def test_credential_load_hex_format(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700, exist_ok=True)
    key_path = cred_dir / "cred-hex.key"
    key_path.write_bytes(TEST_KEY.hex().encode("ascii") + b"\n")
    os.chmod(key_path, 0o600)
    assert load_candidate_credential(cred_dir, "cred-hex") == TEST_KEY


def test_credential_invalid_key_length(tmp_path: Path):
    with pytest.raises(RecoveryProtocolError, match="must be exactly 32 raw bytes"):
        save_candidate_credential(tmp_path / "creds", "cred-a", b"short")


def test_credential_invalid_key_type(tmp_path: Path):
    with pytest.raises(RecoveryProtocolError, match="must be exactly 32 raw bytes"):
        save_candidate_credential(tmp_path / "creds", "cred-a", "x" * 32)  # type: ignore[arg-type]


def test_credential_insecure_permissions_rejected(tmp_path: Path):
    cred_dir = tmp_path / "insecure_creds"
    save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    key_path = cred_dir / "cred-a.key"

    os.chmod(key_path, 0o644)
    with pytest.raises(PermissionError, match="insecure permissions"):
        load_candidate_credential(cred_dir, "cred-a")

    os.chmod(key_path, 0o600)
    os.chmod(cred_dir, 0o770)
    with pytest.raises(PermissionError, match="insecure permissions"):
        load_candidate_credential(cred_dir, "cred-a")

    with pytest.raises(PermissionError, match="insecure permissions"):
        save_candidate_credential(cred_dir, "cred-b", TEST_KEY)


def test_credential_file_not_found(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    with pytest.raises(FileNotFoundError):
        load_candidate_credential(cred_dir, "nonexistent")


def test_credential_missing_directory_not_found(tmp_path: Path):
    with pytest.raises(FileNotFoundError):
        load_candidate_credential(tmp_path / "does-not-exist", "cred-a")


def test_credential_corrupt_content_rejected(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    f = cred_dir / "bad.key"
    f.write_bytes(b"not-32-bytes-and-not-hex")
    os.chmod(f, 0o600)
    with pytest.raises(RecoveryProtocolError, match="must contain exactly 32 bytes"):
        load_candidate_credential(cred_dir, "bad")


def test_credential_invalid_hex_string_fails(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    key_path = cred_dir / "bad_hex.key"
    key_path.write_bytes(b"z" * 64)
    key_path.chmod(0o600)
    with pytest.raises(RecoveryProtocolError, match="must contain exactly 32 bytes"):
        load_candidate_credential(cred_dir, "bad_hex")


def test_credential_idempotent_same_key(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    first = save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    second = save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    assert first == second
    assert load_candidate_credential(cred_dir, "cred-a") == TEST_KEY
    # No stray temporary files remain.
    assert [p.name for p in cred_dir.iterdir()] == ["cred-a.key"]


def test_credential_different_key_rejected(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    with pytest.raises(RecoveryProtocolError, match="already exists with a different key"):
        save_candidate_credential(cred_dir, "cred-a", bytes([0x22]) * 32)
    assert load_candidate_credential(cred_dir, "cred-a") == TEST_KEY


def test_credential_symlink_directory_component_rejected(tmp_path: Path):
    real_dir = tmp_path / "real"
    real_dir.mkdir(mode=0o700)
    link = tmp_path / "link"
    link.symlink_to(real_dir, target_is_directory=True)
    with pytest.raises(PermissionError, match="symlink path component rejected"):
        save_candidate_credential(link / "sub", "cred-a", TEST_KEY)


def test_credential_symlink_target_rejected(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    elsewhere = tmp_path / "elsewhere.key"
    elsewhere.write_bytes(b"x" * 32)
    elsewhere.chmod(0o600)
    (cred_dir / "cred-a.key").symlink_to(elsewhere)
    with pytest.raises(PermissionError, match="not a real regular file"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)


def test_credential_hardlink_single_link_rejected(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    os.link(cred_dir / "cred-a.key", cred_dir / "extra-link")
    with pytest.raises(PermissionError, match="single-link"):
        load_candidate_credential(cred_dir, "cred-a")


def test_credential_foreign_owner_directory_rejected(tmp_path: Path, monkeypatch):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    real_uid = os.getuid()
    monkeypatch.setattr(os, "getuid", lambda: real_uid + 12345)
    with pytest.raises(PermissionError, match="foreign owner"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)


def test_credential_inode_mismatch_rejected(tmp_path: Path, monkeypatch):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)

    def fake_link(src, dst):
        shutil.copyfile(src, dst)

    monkeypatch.setattr(os, "link", fake_link)
    with pytest.raises(PermissionError, match="inode does not match"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)


def test_credential_temp_fstat_verification_failure_cleans_up(tmp_path: Path, monkeypatch):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    real_fstat = os.fstat

    def bad_fstat(fd):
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

    monkeypatch.setattr(os, "fstat", bad_fstat)
    with pytest.raises(PermissionError, match="failed ownership/link verification"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    assert not (cred_dir / "cred-a.key").exists()
    assert list(cred_dir.iterdir()) == []


def test_credential_fsync_fault_cleans_up(tmp_path: Path, monkeypatch):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)

    def bad_fsync(fd):
        raise OSError("simulated fsync fault")

    monkeypatch.setattr(os, "fsync", bad_fsync)
    with pytest.raises(OSError, match="simulated fsync fault"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    assert not (cred_dir / "cred-a.key").exists()
    assert list(cred_dir.iterdir()) == []


def test_credential_directory_path_is_file_rejected(tmp_path: Path):
    file_path = tmp_path / "not-a-dir"
    file_path.write_text("plain file")
    with pytest.raises(PermissionError, match="not a real directory"):
        save_candidate_credential(file_path, "cred-a", TEST_KEY)


def test_credential_target_is_directory_rejected(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    (cred_dir / "cred-a.key").mkdir(mode=0o700)
    with pytest.raises(PermissionError, match="not a real regular file"):
        save_candidate_credential(cred_dir, "cred-a", TEST_KEY)


def test_credential_create_nonexistent_directory(tmp_path: Path):
    new_dir = tmp_path / "deep" / "nested" / "creds"
    key_path = save_candidate_credential(new_dir, "cred-new", TEST_KEY)
    assert key_path.exists()
    assert (new_dir.stat().st_mode & 0o077) == 0


def test_credential_helper_functions_direct(tmp_path: Path):
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir(mode=0o700)
    _assert_no_symlink_components(cred_dir / "missing.key")
    _assert_safe_directory(cred_dir)
    key_path = save_candidate_credential(cred_dir, "cred-a", TEST_KEY)
    _assert_safe_file(key_path)


def test_secrets_never_in_captured_output_or_logs(
    tmp_path: Path, capsys: pytest.CaptureFixture, caplog: pytest.LogCaptureFixture
):
    caplog.set_level(logging.DEBUG)
    cred_dir = tmp_path / "creds"
    secret_key = bytes([0x22]) * 32
    secret_hex = secret_key.hex()

    save_candidate_credential(cred_dir, "cred-secret", secret_key)
    load_candidate_credential(cred_dir, "cred-secret")

    captured = capsys.readouterr()
    assert secret_hex not in captured.out
    assert secret_hex not in captured.err
    assert secret_hex not in caplog.text


# -----------------------------------------------------------------------------
# 2. Schema and Default-Off Tests
# -----------------------------------------------------------------------------


def _insert_state_row(conn: sqlite3.Connection, **overrides: Any) -> None:
    values: dict[str, Any] = {
        "operation_id": TEST_OPERATION_ID,
        "recovery_id": "a" * 32,
        "recovery_root_id": "11111111-1111-4111-8111-111111111111",
        "installation_id": "22222222-2222-4222-8222-222222222222",
        "endpoint": TEST_ENDPOINT,
        "node_id": TEST_NODE_ID,
        "fresh_credential_id": "cred-1",
        "state": "attested",
        "pair_sha256": "p" * 64,
        "attestation_sha256": "a" * 64,
        "authorization_sha256": "",
        "receipt_sha256": "",
        "receipt_bytes": b"",
        "active_map_sha256": "",
        "transport_binding_sha256": "",
        "switch_record_sha256": "",
        "local_sample_high_water": 0,
        "switched_at_ms": 0,
        "activation_ack_bytes": None,
        "created_at_ms": 0,
        "updated_at_ms": 0,
        "archive_sha256": "",
        "dla_root_sha256": "",
        "owner_input_sha256": "",
        "attestation_envelope_bytes": None,
    }
    values.update(overrides)
    cols = ", ".join(values)
    placeholders = ",".join("?" for _ in values)
    conn.execute(
        f"INSERT INTO sensor_recovery_state ({cols}) VALUES ({placeholders})",
        tuple(values.values()),
    )


def test_default_off_no_op(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "test.db")
    init_real_schema(conn)

    with pytest.raises(RecoveryDisabledError, match="disabled by default"):
        build_recovery_attestation(conn, {}, candidate_key=TEST_KEY, expected_b={}, enabled=False)

    with pytest.raises(RecoveryDisabledError, match="disabled by default"):
        apply_recovery_authorization(conn, {}, candidate_key=TEST_KEY, context={}, enabled=False)

    with pytest.raises(RecoveryDisabledError, match="disabled by default"):
        acknowledge_activation(conn, {}, candidate_key=TEST_KEY, context={}, enabled=False)

    with pytest.raises(RecoveryDisabledError, match="disabled by default"):
        run_recovery_replay(
            conn, "op-1", candidate_key=TEST_KEY, transport=lambda *args: None, enabled=False
        )
    conn.close()


def test_schema_triggers_prevent_delete_and_invalid_transition(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "schema_test.db")
    init_recovery_schema(conn)
    _insert_state_row(conn, operation_id="op-1", created_at_ms=int(time.time() * 1000))
    conn.commit()

    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        conn.execute("DELETE FROM sensor_recovery_state WHERE operation_id='op-1'")

    with pytest.raises(sqlite3.IntegrityError, match="forward-only"):
        conn.execute("UPDATE sensor_recovery_state SET state='completed' WHERE operation_id='op-1'")

    with pytest.raises(sqlite3.IntegrityError, match="identity fields are immutable"):
        conn.execute("UPDATE sensor_recovery_state SET node_id='other' WHERE operation_id='op-1'")
    conn.close()


# -----------------------------------------------------------------------------
# 3. Attestation / HMAC Tests
# -----------------------------------------------------------------------------


def test_attestation_empty_assignments_fails(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "empty.db")
    init_real_schema(conn)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    with pytest.raises(RecoveryAttestationError, match="No active capture assignments"):
        attest(conn, pair_env, b_fields)
    conn.close()


def test_attestation_requires_owner_binding(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "b.db")
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, _ = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    with pytest.raises(RecoveryProtocolError, match="full Owner-pinned B"):
        attest(conn, pair_env, {})
    conn.close()


def test_attestation_rejects_unsigned_artifact(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "unsigned.db")
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, _, _ = signed_pair(owner_res.sha256)
    with pytest.raises(RecoveryProtocolError, match="must be an actual signed recovery envelope"):
        attest(conn, pair_res, b_fields)
    conn.close()


def test_attestation_rejects_wrong_key_or_tampered(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "wrongkey.db")
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, _, _ = signed_pair(owner_res.sha256)
    wrong_env = sign_recovery_envelope(pair_res, bytes([0x22]) * 32, OPTS)
    with pytest.raises(RecoveryProtocolError, match="invalid recovery signature"):
        attest(conn, wrong_env, b_fields)
    # Zero rows mutated.
    assert conn.execute("SELECT COUNT(*) FROM sensor_recovery_state").fetchone()[0] == 0
    conn.close()


def test_attestation_rejects_wrong_binding(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "wrongb.db")
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    _, pair_env, _ = signed_pair(owner_res.sha256)
    mismatched = dict(b_fields, archive_sha256="f" * 64)
    with pytest.raises(RecoveryProtocolError, match="B key 'archive_sha256' mismatch"):
        attest(conn, pair_env, mismatched)
    assert conn.execute("SELECT COUNT(*) FROM sensor_recovery_state").fetchone()[0] == 0
    conn.close()


def test_attestation_wrong_contract_version(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "version.db")
    init_real_schema(conn)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    auth_res, auth_env, _ = authorization(
        pair_res,
        pair_res,
        b_fields,
        p_old,
        make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444"),
    )
    with pytest.raises(RecoveryProtocolError, match="Artifact must be bw07-recovery-pair-v1"):
        attest(conn, auth_env, b_fields)
    conn.close()


def test_attestation_input_types_and_retry_identity(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "inputs.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, pair_doc = signed_pair(owner_res.sha256)

    att_res, att_env = attest(conn, pair_env, b_fields, clock=lambda: 1700000000.0)
    assert att_res.value["state"] == "attested"

    # Byte-identical retry: identical artifact and envelope (no regenerated nonce/hash).
    att_res2, att_env2 = attest(conn, pair_env.raw, b_fields, clock=lambda: 1700000001.0)
    assert att_res2.raw == att_res.raw
    assert att_env2.raw == att_env.raw

    # Envelope dictionary form accepted as well.
    att_res3, _ = attest(conn, pair_env.value, b_fields)
    assert att_res3.raw == att_res.raw
    conn.close()


def test_attestation_retry_context_drift_rejected(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "drift.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, pair_doc = signed_pair(owner_res.sha256)
    attest(conn, pair_env, b_fields)

    drifted_doc = dict(pair_doc, nonce="9" * 64)
    drifted_res = canonical_recovery_artifact(drifted_doc, OPTS)
    drifted_env = sign_recovery_envelope(drifted_res, TEST_KEY, OPTS)
    with pytest.raises(RecoveryStateError, match="retry context drift"):
        attest(conn, drifted_env, b_fields)
    conn.close()


def test_attestation_retry_missing_persisted_envelope(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "noenv.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, _ = attest(conn, pair_env, b_fields)
    conn.execute(
        "UPDATE sensor_recovery_state SET attestation_envelope_bytes=NULL WHERE operation_id=?",
        (att_res.value["operation_id"],),
    )
    conn.commit()
    with pytest.raises(RecoveryStateError, match="missing persisted signed envelope"):
        attest(conn, pair_env, b_fields)
    conn.close()


def test_attestation_rejects_non_attested_existing_state(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "already-switched.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    insert_state_row(
        conn,
        b_fields,
        state="switched",
        pair_sha256=pair_res.sha256,
        attestation_sha256="a" * 64,
    )
    with pytest.raises(RecoveryStateError, match="cannot re-attest operation_id"):
        attest(conn, pair_env, b_fields)
    conn.close()


def test_attestation_with_historical_and_known_fences(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "hist.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)

    p_hist = make_test_p(fence=5, generation_id="55555555-5555-4555-8555-555555555555")
    insert_historical_seal(conn, "op-prior", p_hist, 5)
    conn.commit()

    owner_res, b_fields = owner_b()
    _, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, _ = attest(conn, pair_env, b_fields, known_fences={("terra", "temp"): 7})
    assert att_res.value["contract_version"] == "bw07-recovery-attestation-v1"
    assert len(att_res.value["historical_seals"]) == 1
    assert att_res.value["historical_seals"][0]["final_sequence"] == 5
    assert att_res.value["max_known_fences"][0]["max_known_fence"] == 7
    conn.close()


def test_attest_helpers_missing_tables():
    conn = sqlite3.connect(":memory:")
    assert get_sample_high_water(conn) == 0
    assert get_historical_seals(conn) == []
    init_real_schema(conn)
    conn.execute("DROP TABLE sensor_config_transition_sealed_assignments")
    fences = get_max_known_fences(conn, [("terra", "temp")])
    assert fences[0]["max_known_fence"] == 0
    conn.close()


def test_attest_sealed_assignments_conflicting_duplicate_rejected(tmp_path: Path):
    conn = sqlite3.connect(tmp_path / "dup_seal.db")
    init_real_schema(conn)
    p = make_test_p(fence=5)
    insert_historical_seal(conn, "op-1", p, 10)
    insert_historical_seal(conn, "op-2", p, 11)
    conn.commit()
    with pytest.raises(RecoveryAttestationError, match="historical seal identity"):
        get_historical_seals(conn)
    conn.close()


# -----------------------------------------------------------------------------
# 4. Manager Facade
# -----------------------------------------------------------------------------


def test_manager_credential_missing_and_delegation(tmp_path: Path):
    conn = sqlite3.connect(":memory:")
    init_recovery_schema(conn)

    mgr_no_dir = RecoveryPiManager(conn, RecoveryPiConfig(enabled=True))
    with pytest.raises(ValueError, match="credential_dir must be configured"):
        mgr_no_dir.save_credential("cred-1", TEST_KEY)
    with pytest.raises(ValueError, match="credential_dir must be configured"):
        mgr_no_dir.load_credential("cred-1")
    with pytest.raises(ValueError, match="credential_dir must be configured"):
        mgr_no_dir.save_owner_binding(owner_b()[1])
    with pytest.raises(ValueError, match="credential_dir must be configured"):
        mgr_no_dir.load_owner_binding("cred-1")
    with pytest.raises(ValueError, match="credential_id is required"):
        mgr_no_dir.attest({}, candidate_key=TEST_KEY)

    assert (
        mgr_no_dir.validate_message(
            credential_id="cred-1",
            fence=1,
            terrarium_id="t",
            label="l",
            producer_id="p",
            generation_id="g",
        )
        is True
    )

    with pytest.raises(RecoveryProtocolError, match="context is required"):
        mgr_no_dir.acknowledge({}, candidate_key=TEST_KEY)

    cred_dir = tmp_path / "creds"
    save_candidate_credential(cred_dir, "cred-rep", TEST_KEY)
    mgr_with_dir = RecoveryPiManager(
        conn, RecoveryPiConfig(enabled=True, credential_dir=cred_dir, isolated_loopback=True)
    )
    assert mgr_with_dir.save_credential("cred-test", TEST_KEY).exists()
    assert mgr_with_dir.load_credential("cred-test") == TEST_KEY

    with pytest.raises(RuntimeError, match="No recovery state found"):
        mgr_with_dir.replay(
            TEST_OPERATION_ID,
            transport=lambda *args: None,
            credential_id="cred-rep",
        )
    conn.close()


def test_manager_facade(tmp_path: Path):
    db_path = tmp_path / "mgr.db"
    conn = sqlite3.connect(db_path)
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)

    cred_dir = tmp_path / "creds"
    save_candidate_credential(cred_dir, "cred-m", TEST_KEY)
    cfg = RecoveryPiConfig(enabled=True, credential_dir=cred_dir, isolated_loopback=True)
    mgr = RecoveryPiManager(conn, cfg)
    assert mgr.enabled is True
    assert mgr.isolated_loopback is True
    assert mgr.load_credential("cred-m") == TEST_KEY

    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    mgr.save_credential(b_fields["fresh_credential_id"], TEST_KEY)
    mgr.save_owner_binding(b_fields)
    assert mgr.load_owner_binding(b_fields["fresh_credential_id"]) == b_fields
    att_res, att_env = mgr.attest(pair_env, credential_id=b_fields["fresh_credential_id"])
    assert att_res.value["state"] == "attested"
    with pytest.raises(RecoveryProtocolError, match="differs from the locally Owner-pinned"):
        mgr.attest(
            pair_env,
            credential_id=b_fields["fresh_credential_id"],
            expected_b=dict(b_fields, endpoint="https://untrusted.invalid"),
        )

    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_res, auth_env, _ = authorization(pair_res, att_res, b_fields, p_old, new_p)
    receipt_res, _ = mgr.apply(
        auth_env,
        context={"pair": pair_env, "attestation": att_env},
        credential_id="cred-m",
    )
    assert receipt_res.value["state"] == "switched"

    ack_res, ack_env, _ = activation_ack(b_fields, auth_res, receipt_res)
    assert (
        mgr.acknowledge(
            ack_env,
            context={
                "authorization": auth_env,
                "receipt": sign_recovery_receipt_envelope(receipt_res),
            },
            credential_id="cred-m",
        )
        is True
    )
    conn.close()


def sign_recovery_receipt_envelope(receipt_res):
    return sign_recovery_envelope(receipt_res, TEST_KEY, OPTS)


def test_get_historical_seals_sorted_from_persisted_rows(tmp_path: Path):
    conn = sqlite3.connect(":memory:")
    init_real_schema(conn)
    insert_historical_seal(conn, "op-z", make_test_p(terrarium_id="terra", label_val="z"), 3)
    insert_historical_seal(
        conn,
        "op-a",
        make_test_p(
            terrarium_id="terra",
            label_val="a",
            generation_id="55555555-5555-4555-8555-555555555555",
        ),
        4,
    )
    conn.commit()
    seals = get_historical_seals(conn)
    assert [s["pointer"]["label"] for s in seals] == ["a", "z"]
    conn.close()


def test_peek_envelope_payload_dict_form():
    from sensors.sensor_recovery_pi_attest import peek_envelope_payload

    _, pair_env, _ = signed_pair()
    payload = peek_envelope_payload(pair_env.value, OPTS)
    assert payload["contract_version"] == "bw07-recovery-pair-v1"
    assert peek_envelope_payload(pair_env.raw.decode("utf-8"), OPTS) == payload
    with pytest.raises(RecoveryProtocolError, match="actual signed recovery envelope"):
        peek_envelope_payload(None, OPTS)
