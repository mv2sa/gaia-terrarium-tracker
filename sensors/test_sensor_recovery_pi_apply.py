"""Authorization application, drift detection, and activation tests for BW-07 Pi recovery.

Tests signed-envelope authentication, the atomic apply transaction, active/staged
map and nonterminal-operation rechecks, drift blocking, and activation ACK context.
"""

from __future__ import annotations

import json
import sqlite3

import pytest

from sensors.sensor_recovery_pi import (
    RecoveryDriftError,
    RecoveryProtocolError,
    RecoveryStateError,
    acknowledge_activation,
    apply_recovery_authorization,
    init_recovery_schema,
)
from sensors.sensor_recovery_protocol import (
    canonical_recovery_artifact,
    sign_recovery_envelope,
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
    insert_assignment,
    insert_historical_seal,
    insert_parent_operation,
    init_real_schema,
    owner_b,
    seed_db,
    signed_pair,
)


def _chain(conn, p_old, new_fence=8):
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, att_env = attest(conn, pair_env, b_fields)
    new_p = make_test_p(fence=new_fence, generation_id="44444444-4444-4444-8444-444444444444")
    auth_res, auth_env, auth_doc = authorization(pair_res, att_res, b_fields, p_old, new_p)
    ctx = {"pair": pair_env, "attestation": att_env}
    return (
        b_fields,
        pair_res,
        pair_env,
        att_res,
        att_env,
        new_p,
        auth_res,
        auth_env,
        auth_doc,
        ctx,
    )


def _apply(conn, auth_env, ctx, **kw):
    return apply_recovery_authorization(
        conn,
        auth_env,
        candidate_key=TEST_KEY,
        context=ctx,
        enabled=True,
        isolated_loopback=True,
        **kw,
    )


def test_positive_apply_and_ack(tmp_path):
    conn = sqlite3.connect(tmp_path / "apply_ack.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=10)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )

    receipt_res, _ = _apply(conn, auth_env, ctx)
    assert receipt_res.value["state"] == "switched"

    ack_res, ack_env, _ = activation_ack(b_fields, auth_res, receipt_res)
    receipt_env = sign_recovery_envelope(receipt_res, TEST_KEY, OPTS)
    assert (
        acknowledge_activation(
            conn,
            ack_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )
        is True
    )
    conn.close()


def test_apply_requires_persisted_attested_row(tmp_path):
    conn = sqlite3.connect(tmp_path / "norow.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_res, auth_env, _ = authorization(pair_res, pair_res, b_fields, p_old, new_p)
    with pytest.raises(RecoveryStateError, match="no persisted attested row"):
        _apply(conn, auth_env, {"pair": pair_env, "attestation": pair_env})
    conn.close()


def test_apply_rejects_unsigned_or_wrong_key(tmp_path):
    conn = sqlite3.connect(tmp_path / "unsigned.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    # Unsigned / bare artifact is never accepted.
    with pytest.raises(RecoveryProtocolError, match="actual signed recovery envelope"):
        _apply(conn, auth_res, ctx)
    # Wrong signing key is rejected.
    wrong = sign_recovery_envelope(auth_res, bytes([0x22]) * 32, OPTS)
    with pytest.raises(RecoveryProtocolError, match="invalid recovery signature"):
        _apply(conn, wrong, ctx)
    # Missing context is rejected.
    with pytest.raises(RecoveryProtocolError, match="context is required"):
        apply_recovery_authorization(
            conn,
            auth_env,
            candidate_key=TEST_KEY,
            context=None,
            enabled=True,
            isolated_loopback=True,
        )
    # Zero state changes from any rejected attempt.
    assert conn.execute("SELECT COUNT(*) FROM sensor_recovery_state").fetchone()[0] == 1
    assert (
        conn.execute(
            "SELECT state FROM sensor_recovery_state WHERE operation_id=?",
            (b_fields["operation_id"],),
        ).fetchone()[0]
        == "attested"
    )
    conn.close()


def test_apply_digest_drift_from_persisted_row(tmp_path):
    conn = sqlite3.connect(tmp_path / "digest_drift.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    # Simulate tampered persisted state by bypassing the immutability trigger.
    conn.execute("DROP TRIGGER sensor_recovery_state_identity")
    conn.execute(
        "UPDATE sensor_recovery_state SET pair_sha256=? WHERE operation_id=?",
        ("f" * 64, b_fields["operation_id"]),
    )
    conn.commit()
    with pytest.raises(RecoveryStateError, match="pair artifact digest"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_apply_digest_mismatch_attestation(tmp_path):
    conn = sqlite3.connect(tmp_path / "att_drift.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    conn.execute("DROP TRIGGER sensor_recovery_state_identity")
    conn.execute(
        "UPDATE sensor_recovery_state SET attestation_sha256=? WHERE operation_id=?",
        ("e" * 64, b_fields["operation_id"]),
    )
    conn.commit()
    with pytest.raises(RecoveryStateError, match="attestation artifact digest"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_apply_wrong_contract_version(tmp_path):
    conn = sqlite3.connect(tmp_path / "version.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-authorization-v1"
    ):
        _apply(conn, pair_env, ctx)
    conn.close()


def test_drift_active_pointer_modified_blocks_apply(tmp_path):
    conn = sqlite3.connect(tmp_path / "drift_ptr.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    conn.execute("UPDATE sensor_capture_assignments SET fence=9 WHERE slot='active'")
    conn.commit()
    with pytest.raises(RecoveryDriftError, match="Active capture pointers drifted"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_leftover_staged_assignment_blocks_apply(tmp_path):
    conn = sqlite3.connect(tmp_path / "staged.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    staged = make_test_p(
        fence=8, producer_id="p-staged", generation_id="66666666-6666-4666-8666-666666666666"
    )
    insert_assignment(conn, staged, slot="staged")
    conn.commit()
    with pytest.raises(RecoveryStateError, match="leftover staged capture assignment"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_nonterminal_operation_blocks_apply(tmp_path):
    conn = sqlite3.connect(tmp_path / "ops.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    # The real TransitionStore installed sensor_config_transition_operations.
    insert_parent_operation(conn, "op-nt", "staged")
    conn.commit()
    with pytest.raises(RecoveryStateError, match="nonterminal transition operation"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_drift_counter_decreased_blocks_apply(tmp_path):
    conn = sqlite3.connect(tmp_path / "drift_cnt.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=10)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    conn.execute("UPDATE sensor_outbox_sequences SET last_sequence=2")
    conn.commit()
    # The shared completion helper's fail-closed closing-seal check refuses the switch.
    with pytest.raises(ValueError, match="outbox exceeds seal"):
        _apply(conn, auth_env, ctx)
    assert conn.execute("SELECT state FROM sensor_recovery_state").fetchone()[0] == "attested"
    conn.close()


def test_drift_higher_known_fence_blocks_apply(tmp_path):
    conn = sqlite3.connect(tmp_path / "drift_kf.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    with pytest.raises(RecoveryDriftError, match="is not strictly higher than database max fence"):
        _apply(conn, auth_env, ctx, known_fences={("terra", "temp"): 99})
    conn.close()


def test_drift_outbox_exceeds_final_sequence(tmp_path):
    conn = sqlite3.connect(tmp_path / "drift_outbox.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    conn.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,?,?)",
        (
            p_old["producer_id"],
            p_old["generation_id"],
            20,
            "h20",
            "reading",
            json.dumps(
                {
                    "producer_id": p_old["producer_id"],
                    "generation_id": p_old["generation_id"],
                    "sequence": 20,
                    "event_type": "reading",
                }
            ),
            0,
            "unsent",
        ),
    )
    conn.commit()
    # The shared completion helper's fail-closed closing-seal check refuses the switch.
    with pytest.raises(ValueError, match="outbox exceeds seal"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_lower_or_equal_fence_rejected(tmp_path):
    conn = sqlite3.connect(tmp_path / "fence.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old, new_fence=7)
    with pytest.raises(RecoveryProtocolError, match="must exceed"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_mixed_epoch_rejected(tmp_path):
    conn = sqlite3.connect(tmp_path / "epoch.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    b_fields, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    bad_doc = dict(auth_doc, recovery_id="f" * 32)
    bad_env = sign_recovery_envelope(canonical_recovery_artifact(bad_doc, OPTS), TEST_KEY, OPTS)
    with pytest.raises(RecoveryProtocolError, match="B key 'recovery_id' mismatch"):
        _apply(conn, bad_env, ctx)
    conn.close()


def test_apply_historical_seals_drift(tmp_path):
    conn = sqlite3.connect(tmp_path / "drift_hist.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    p_hist = make_test_p(fence=5, generation_id="55555555-5555-4555-8555-555555555555")
    insert_historical_seal(conn, "op-prior", p_hist, 5)
    conn.commit()
    with pytest.raises(RecoveryDriftError, match="Historical seals drifted"):
        _apply(conn, auth_env, ctx)
    conn.close()


def test_apply_without_extra_tables(tmp_path):
    """Apply succeeds on the real production schema even where optional tables exist."""
    conn = sqlite3.connect(tmp_path / "minimal.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=3)
    # Apply must not write the production sensor_activation_epochs table even when present
    # (mapping seeds it); the trust epoch lives only in sensor_recovery_state.
    assert conn.execute("SELECT COUNT(*) FROM sensor_activation_epochs").fetchone()[0] == 0
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    receipt_res, _ = _apply(conn, auth_env, ctx)
    assert receipt_res.value["state"] == "switched"
    assert conn.execute("SELECT COUNT(*) FROM sensor_activation_epochs").fetchone()[0] == 0
    conn.close()


def test_apply_idempotent_and_conflicting_reapply(tmp_path):
    conn = sqlite3.connect(tmp_path / "idem.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    first, _ = _apply(conn, auth_env, ctx, clock=lambda: 1700000001.0)
    second, _ = _apply(conn, auth_env, ctx)
    assert first.raw == second.raw

    conflicting_env, _ = authorization(pair_res, att_res, b_fields, p_old, new_p, nonce="9" * 64)[
        1:
    ]
    with pytest.raises(RecoveryStateError, match="already committed under different authorization"):
        _apply(conn, conflicting_env, ctx)
    conn.close()


def test_attest_rejected_after_switch(tmp_path):
    conn = sqlite3.connect(tmp_path / "reattest.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    b_fields, _, pair_env, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    _apply(conn, auth_env, ctx)
    with pytest.raises(RecoveryStateError, match="cannot re-attest"):
        attest(conn, pair_env, b_fields)
    conn.close()


def test_acknowledge_activation_branches_and_mismatches(tmp_path):
    conn = sqlite3.connect(tmp_path / "ack.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )

    # Context is mandatory.
    with pytest.raises(RecoveryProtocolError, match="context is required"):
        acknowledge_activation(
            conn, {}, candidate_key=TEST_KEY, context=None, enabled=True, isolated_loopback=True
        )

    # No persisted state for this operation.
    receipt_res, _ = _apply(conn, auth_env, ctx)
    _, ack_env, ack_doc = activation_ack(b_fields, auth_res, receipt_res)
    _, other_env, _ = authorization(pair_res, att_res, b_fields, p_old, new_p, nonce="8" * 64)
    conn3 = sqlite3.connect(tmp_path / "ack_empty.db")
    init_recovery_schema(conn3)
    with pytest.raises(RecoveryStateError, match="No recovery state found"):
        acknowledge_activation(
            conn3,
            ack_env,
            candidate_key=TEST_KEY,
            context={
                "authorization": auth_env,
                "receipt": sign_recovery_envelope(receipt_res, TEST_KEY, OPTS),
            },
            enabled=True,
            isolated_loopback=True,
        )
    conn3.close()

    # Wrong operation (fresh attested row only) -> state not switched.
    conn2 = sqlite3.connect(tmp_path / "ack2.db")
    seed_db(conn2, make_test_p(fence=7))
    _, b2 = owner_b()
    _, pair2, _ = signed_pair()
    attest(conn2, pair2, b2)
    _, ack2_env, _ = activation_ack(b2, auth_res, receipt_res)
    with pytest.raises(RecoveryStateError, match="Cannot acknowledge activation in state attested"):
        acknowledge_activation(
            conn2,
            ack2_env,
            candidate_key=TEST_KEY,
            context={
                "authorization": auth_env,
                "receipt": sign_recovery_envelope(receipt_res, TEST_KEY, OPTS),
            },
            enabled=True,
            isolated_loopback=True,
        )
    conn2.close()

    # Signed context drift: authorization envelope does not match persisted state.
    with pytest.raises(RecoveryStateError, match="signed authorization does not match"):
        acknowledge_activation(
            conn,
            ack_env,
            candidate_key=TEST_KEY,
            context={
                "authorization": other_env,
                "receipt": sign_recovery_envelope(receipt_res, TEST_KEY, OPTS),
            },
            enabled=True,
            isolated_loopback=True,
        )

    # ACK digest mismatches.
    bad_auth_doc = dict(ack_doc, authorization_sha256="f" * 64)
    bad_auth_env = sign_recovery_envelope(
        canonical_recovery_artifact(bad_auth_doc, OPTS), TEST_KEY, OPTS
    )
    receipt_env = sign_recovery_envelope(receipt_res, TEST_KEY, OPTS)
    with pytest.raises(RecoveryStateError, match="authorization SHA-256 does not match"):
        acknowledge_activation(
            conn,
            bad_auth_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )

    bad_rec_doc = dict(ack_doc, receipt_sha256="f" * 64)
    bad_rec_env = sign_recovery_envelope(
        canonical_recovery_artifact(bad_rec_doc, OPTS), TEST_KEY, OPTS
    )
    with pytest.raises(RecoveryStateError, match="receipt SHA-256 does not match"):
        acknowledge_activation(
            conn,
            bad_rec_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )

    bad_map_doc = dict(ack_doc, active_map_sha256="f" * 64)
    bad_map_env = sign_recovery_envelope(
        canonical_recovery_artifact(bad_map_doc, OPTS), TEST_KEY, OPTS
    )
    with pytest.raises(RecoveryStateError, match="active_map SHA-256 does not match"):
        acknowledge_activation(
            conn,
            bad_map_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )

    bad_trans_doc = dict(ack_doc, transport_binding_sha256="f" * 64)
    bad_trans_env = sign_recovery_envelope(
        canonical_recovery_artifact(bad_trans_doc, OPTS), TEST_KEY, OPTS
    )
    with pytest.raises(RecoveryStateError, match="transport_binding SHA-256 does not match"):
        acknowledge_activation(
            conn,
            bad_trans_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )

    # Success and idempotent repeat.
    assert (
        acknowledge_activation(
            conn,
            ack_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            clock=lambda: 1700000000.0,
            enabled=True,
            isolated_loopback=True,
        )
        is True
    )
    assert (
        acknowledge_activation(
            conn,
            ack_env.raw,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )
        is True
    )
    conn.close()


def test_acknowledge_unsigned_input_rejected(tmp_path):
    conn = sqlite3.connect(tmp_path / "ack_unsigned.db")
    init_real_schema(conn)
    with pytest.raises(RecoveryProtocolError, match="actual signed recovery envelope"):
        acknowledge_activation(
            conn,
            {},
            candidate_key=TEST_KEY,
            context={"authorization": {}, "receipt": {}},
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_apply_missing_operation_id_branch(tmp_path, monkeypatch):
    conn = sqlite3.connect(tmp_path / "noopid.db")
    init_real_schema(conn)
    monkeypatch.setattr(
        "sensors.sensor_recovery_pi_apply.peek_envelope_payload", lambda *a, **k: {}
    )
    with pytest.raises(RecoveryProtocolError, match="operation_id is required"):
        apply_recovery_authorization(
            conn,
            b"{}",
            candidate_key=TEST_KEY,
            context={},
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_ack_missing_operation_id_branch(tmp_path, monkeypatch):
    conn = sqlite3.connect(tmp_path / "ack_noopid.db")
    init_real_schema(conn)
    monkeypatch.setattr(
        "sensors.sensor_recovery_pi_apply.peek_envelope_payload", lambda *a, **k: {}
    )
    with pytest.raises(RecoveryProtocolError, match="operation_id is required"):
        acknowledge_activation(
            conn,
            b"{}",
            candidate_key=TEST_KEY,
            context={},
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_apply_attestation_does_not_bind_persisted_pair(tmp_path):
    conn = sqlite3.connect(tmp_path / "bind.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old)
    owner_res, b_fields = owner_b()
    pair_res, pair_env, _ = signed_pair(owner_res.sha256)
    att_res, att_env = attest(conn, pair_env, b_fields)

    crafted_res = canonical_recovery_artifact(dict(att_res.value, pair_sha256="0" * 64), OPTS)
    crafted_env = sign_recovery_envelope(crafted_res, TEST_KEY, OPTS)
    conn.execute("DROP TRIGGER sensor_recovery_state_identity")
    conn.execute(
        "UPDATE sensor_recovery_state SET attestation_sha256=? WHERE operation_id=?",
        (crafted_res.sha256, b_fields["operation_id"]),
    )
    conn.commit()

    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    _, auth_env, _ = authorization(pair_res, crafted_res, b_fields, p_old, new_p)
    with pytest.raises(RecoveryStateError, match="does not bind the persisted pair digest"):
        _apply(conn, auth_env, {"pair": pair_env, "attestation": crafted_env})
    conn.close()


def test_apply_succeeds_with_empty_operations_table(tmp_path):
    conn = sqlite3.connect(tmp_path / "empty_ops.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    # The real TransitionStore schema creates sensor_config_transition_operations; an
    # empty operations table (no nonterminal rows) must not block the switch.
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    receipt_res, _ = _apply(conn, auth_env, ctx)
    assert receipt_res.value["state"] == "switched"
    conn.close()


def test_apply_accepts_envelope_dict_inputs(tmp_path):
    conn = sqlite3.connect(tmp_path / "dicts.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    receipt_res, _ = _apply(
        conn,
        auth_env.value,
        {"pair": pair_env.value, "attestation": att_env.value},
    )
    assert receipt_res.value["state"] == "switched"
    conn.close()


def test_ack_receipt_drift_and_wrong_version(tmp_path):
    conn = sqlite3.connect(tmp_path / "ack_drift.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    b_fields, pair_res, pair_env, att_res, att_env, new_p, auth_res, auth_env, auth_doc, ctx = (
        _chain(conn, p_old)
    )
    receipt_res, _ = _apply(conn, auth_env, ctx)
    _, ack_env, _ = activation_ack(b_fields, auth_res, receipt_res)
    receipt_env = sign_recovery_envelope(receipt_res, TEST_KEY, OPTS)

    drifted_receipt_env = sign_recovery_envelope(
        canonical_recovery_artifact(dict(receipt_res.value, nonce="a" * 64), OPTS),
        TEST_KEY,
        OPTS,
    )
    with pytest.raises(RecoveryStateError, match="signed receipt does not match persisted state"):
        acknowledge_activation(
            conn,
            ack_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": drifted_receipt_env},
            enabled=True,
            isolated_loopback=True,
        )

    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-activation-ack-v1"
    ):
        acknowledge_activation(
            conn,
            pair_env,
            candidate_key=TEST_KEY,
            context={"authorization": auth_env, "receipt": receipt_env},
            enabled=True,
            isolated_loopback=True,
        )
    conn.close()


def test_apply_preconditions_directly_reach_counter_and_coverage_branches(tmp_path):
    """Exercise the boundary guard's independent branches directly.

    The shared completion helper refuses counter/coverage violations before the guard runs
    end-to-end, so call the guard directly to prove each branch still detects the fault.
    """
    from sensors.sensor_recovery_pi_apply import _assert_apply_preconditions

    conn = sqlite3.connect(tmp_path / "guard_branches.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    att_doc = ctx["attestation"].artifact_payload

    # Counter drop branch (line ~105).
    conn.execute("UPDATE sensor_outbox_sequences SET last_sequence=1")
    conn.commit()
    with pytest.raises(RecoveryDriftError, match="Outbox counter dropped"):
        _assert_apply_preconditions(conn, att_doc, auth_doc, None)
    conn.execute("UPDATE sensor_outbox_sequences SET last_sequence=5")
    conn.commit()

    # Outbox-exceeds-counter branch (lines ~140-141).
    conn.execute(
        "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,?,?)",
        (
            p_old["producer_id"],
            p_old["generation_id"],
            99,
            "h99",
            "reading",
            json.dumps({"sequence": 99}),
            0,
            "unsent",
        ),
    )
    conn.commit()
    with pytest.raises(RecoveryDriftError, match="exceeding sequence counter"):
        _assert_apply_preconditions(conn, att_doc, auth_doc, None)
    conn.close()


def test_apply_preconditions_without_operations_or_outbox_tables(tmp_path):
    """The guard's optional-table branches must tolerate their absence."""
    from sensors.sensor_recovery_pi_apply import _assert_apply_preconditions

    conn = sqlite3.connect(tmp_path / "guard_optional.db")
    init_recovery_schema(conn)
    conn.execute(
        "CREATE TABLE sensor_capture_assignments ("
        "terrarium_id TEXT, label TEXT, slot TEXT, producer_id TEXT, generation_id TEXT, fence INTEGER, "
        "config_revision_id TEXT, config_revision_sha256 TEXT, calibration_revision_id TEXT, calibration_revision_sha256 TEXT, "
        "config_hex TEXT, calibration_hex TEXT, PRIMARY KEY (terrarium_id, label, slot))"
    )
    conn.execute(
        "CREATE TABLE sensor_outbox_sequences (producer_id TEXT, generation_id TEXT, last_sequence INTEGER)"
    )
    p_old = make_test_p(fence=7)
    insert_assignment(conn, p_old)
    conn.execute(
        "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
        (p_old["producer_id"], p_old["generation_id"], 3),
    )
    conn.commit()
    att_doc = {"active_assignments": [{"pointer": p_old, "counter_at_attestation": 3}]}
    auth_doc = {"old_assignments": [p_old], "new_assignments": []}
    seals = _assert_apply_preconditions(conn, att_doc, auth_doc, None)
    assert seals == [{"pointer": p_old, "final_sequence": 3}]
    conn.close()


def test_apply_preconditions_outbox_within_seal_passes(tmp_path):
    """Guard allows a retained outbox whose rows all fit inside the sequence counter."""
    from sensors.sensor_recovery_pi_apply import _assert_apply_preconditions

    conn = sqlite3.connect(tmp_path / "guard_within.db")
    p_old = make_test_p(fence=7)
    seed_db(conn, p_old, count=5)
    _, _, _, _, _, _, _, auth_env, auth_doc, ctx = _chain(conn, p_old)
    att_doc = ctx["attestation"].artifact_payload

    # has_outbox is true and every retained row (sequence <= 5) fits the counter: no refusal.
    seals = _assert_apply_preconditions(conn, att_doc, auth_doc, None)
    assert seals == [{"pointer": p_old, "final_sequence": 5}]
    conn.close()
