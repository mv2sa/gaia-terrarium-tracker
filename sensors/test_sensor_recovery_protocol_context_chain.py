"""Tests for sensor_recovery_protocol_context module."""

from __future__ import annotations

import pytest

from sensors.sensor_recovery_protocol_artifacts import (
    canonical_recovery_artifact,
)
from sensors.sensor_recovery_protocol_context import (
    validate_recovery_artifact_context,
)
from sensors.sensor_recovery_protocol_transport import (
    sign_recovery_envelope,
)
from sensors.sensor_recovery_protocol_types import (
    RecoveryProtocolError,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
)


from sensors.sensor_recovery_protocol_context_test_support import _build_test_context_chain


def test_context_receipt_and_replay_negative_cases():
    chain = _build_test_context_chain()

    # Receipt missing prerequisites
    with pytest.raises(RecoveryProtocolError, match="requires 'pair'"):
        validate_recovery_artifact_context(
            chain["receipt_res"], {"owner_input": chain["owner_res"]}
        )
    with pytest.raises(RecoveryProtocolError, match="requires 'attestation'"):
        validate_recovery_artifact_context(
            chain["receipt_res"], {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )
    with pytest.raises(RecoveryProtocolError, match="requires 'authorization'"):
        validate_recovery_artifact_context(
            chain["receipt_res"],
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Receipt B field mismatch
    bad_rec_b = {**chain["receipt_doc"], "endpoint": "https://other.invalid"}
    with pytest.raises(
        RecoveryProtocolError, match="receipt B field 'endpoint' does not match pair"
    ):
        validate_recovery_artifact_context(
            bad_rec_b,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # Receipt digest mismatches
    for hkey in (
        "pair_sha256",
        "attestation_sha256",
        "authorization_sha256",
        "active_map_sha256",
        "transport_binding_sha256",
        "switch_record_sha256",
    ):
        bad_rec_h = {**chain["receipt_doc"], hkey: "0" * 64}
        with pytest.raises(RecoveryProtocolError):
            validate_recovery_artifact_context(
                bad_rec_h,
                {
                    "owner_input": chain["owner_res"],
                    "pair": chain["pair_res"],
                    "attestation": chain["att_res"],
                    "authorization": chain["auth_res"],
                },
            )

    # Receipt new_assignments mismatch
    bad_rec_new = {**chain["receipt_doc"], "new_assignments": [{**chain["new_p"], "fence": 99}]}
    with pytest.raises(RecoveryProtocolError, match="receipt new_assignments must match"):
        validate_recovery_artifact_context(
            bad_rec_new,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # Receipt old_seals count mismatch
    bad_rec_seals_cnt = {**chain["receipt_doc"], "old_seals": []}
    with pytest.raises(RecoveryProtocolError, match="must exactly equal historical seals"):
        validate_recovery_artifact_context(
            bad_rec_seals_cnt,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # Receipt old_seals modified historical seal
    tampered_hist_seal = {**chain["receipt_doc"]["old_seals"][0], "final_sequence": 999}
    bad_rec_tampered_seal = {
        **chain["receipt_doc"],
        "old_seals": [tampered_hist_seal, chain["receipt_doc"]["old_seals"][1]],
    }
    with pytest.raises(
        RecoveryProtocolError, match="modified immutable historical seal final sequence"
    ):
        validate_recovery_artifact_context(
            bad_rec_tampered_seal,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # Receipt old_seals active closing seal counter < counter_at_attestation (10)
    tampered_act_seal = {**chain["receipt_doc"]["old_seals"][1], "final_sequence": 5}
    bad_rec_low_counter = {
        **chain["receipt_doc"],
        "old_seals": [chain["receipt_doc"]["old_seals"][0], tampered_act_seal],
    }
    with pytest.raises(RecoveryProtocolError, match="must be >= attested counter"):
        validate_recovery_artifact_context(
            bad_rec_low_counter,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # Predecessor chain: authorization must internally bind the attestation to the pair
    att_wrong_pair = canonical_recovery_artifact({**chain["att_doc"], "pair_sha256": "0" * 64})
    auth_with_wrong_att = {**chain["auth_doc"], "attestation_sha256": att_wrong_pair.sha256}
    with pytest.raises(
        RecoveryProtocolError,
        match="authorization attestation pair_sha256 does not match pair digest",
    ):
        validate_recovery_artifact_context(
            auth_with_wrong_att, {"pair": chain["pair_res"], "attestation": att_wrong_pair}
        )

    att_wrong_binding = canonical_recovery_artifact({**chain["att_doc"], "node_id": "other-node"})
    auth_with_wrong_att_b = {**chain["auth_doc"], "attestation_sha256": att_wrong_binding.sha256}
    with pytest.raises(
        RecoveryProtocolError,
        match="authorization attestation B field 'node_id' does not match pair",
    ):
        validate_recovery_artifact_context(
            auth_with_wrong_att_b, {"pair": chain["pair_res"], "attestation": att_wrong_binding}
        )

    # Predecessor chain: receipt must bind authorization and attestation internally to the pair
    auth_wrong_pair = canonical_recovery_artifact({**chain["auth_doc"], "pair_sha256": "0" * 64})
    receipt_with_wrong_auth = {
        **chain["receipt_doc"],
        "authorization_sha256": auth_wrong_pair.sha256,
    }
    with pytest.raises(
        RecoveryProtocolError, match="receipt authorization pair_sha256 does not match pair digest"
    ):
        validate_recovery_artifact_context(
            receipt_with_wrong_auth,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_wrong_pair,
            },
        )

    att_wrong_pair_2 = canonical_recovery_artifact({**chain["att_doc"], "pair_sha256": "0" * 64})
    receipt_with_wrong_att = {**chain["receipt_doc"], "attestation_sha256": att_wrong_pair_2.sha256}
    with pytest.raises(
        RecoveryProtocolError, match="receipt attestation pair_sha256 does not match pair digest"
    ):
        validate_recovery_artifact_context(
            receipt_with_wrong_att,
            {
                "pair": chain["pair_res"],
                "attestation": att_wrong_pair_2,
                "authorization": chain["auth_res"],
            },
        )

    # Activation ACK missing prerequisites
    with pytest.raises(RecoveryProtocolError, match="requires 'authorization'"):
        validate_recovery_artifact_context(chain["ack_res"], {})
    with pytest.raises(RecoveryProtocolError, match="requires 'receipt'"):
        validate_recovery_artifact_context(chain["ack_res"], {"authorization": chain["auth_res"]})

    # Activation ACK mismatches
    bad_ack_b = {**chain["ack_doc"], "node_id": "other"}
    with pytest.raises(RecoveryProtocolError, match="binding field 'node_id' does not match"):
        validate_recovery_artifact_context(
            bad_ack_b, {"authorization": chain["auth_res"], "receipt": chain["receipt_res"]}
        )

    for akey in (
        "authorization_sha256",
        "receipt_sha256",
        "active_map_sha256",
        "transport_binding_sha256",
    ):
        bad_ack_h = {**chain["ack_doc"], akey: "0" * 64}
        with pytest.raises(RecoveryProtocolError, match=f"activation ACK {akey} mismatch"):
            validate_recovery_artifact_context(
                bad_ack_h, {"authorization": chain["auth_res"], "receipt": chain["receipt_res"]}
            )

    # Replay Request missing receipt
    with pytest.raises(RecoveryProtocolError, match="requires 'receipt'"):
        validate_recovery_artifact_context(chain["req_res"], {})

    bad_req_b = {**chain["req_doc"], "node_id": "other"}
    with pytest.raises(RecoveryProtocolError, match="binding field 'node_id' does not match"):
        validate_recovery_artifact_context(bad_req_b, {"receipt": chain["receipt_res"]})

    bad_req_h = {**chain["req_doc"], "receipt_sha256": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="replay request receipt_sha256 mismatch"):
        validate_recovery_artifact_context(bad_req_h, {"receipt": chain["receipt_res"]})

    # Replay ACK missing prerequisites
    with pytest.raises(RecoveryProtocolError, match="requires 'replay_request'"):
        validate_recovery_artifact_context(chain["replay_ack_res"], {})
    with pytest.raises(RecoveryProtocolError, match="requires 'receipt'"):
        validate_recovery_artifact_context(
            chain["replay_ack_res"], {"replay_request": chain["req_res"]}
        )

    rack_ctx = {
        "replay_request": chain["req_res"],
        "receipt": chain["receipt_res"],
        "request_envelope": chain["req_env_res"],
    }

    # Missing actual transmitted W envelope
    with pytest.raises(
        RecoveryProtocolError, match="request_envelope actual signed bytes are required"
    ):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {"replay_request": chain["req_res"], "receipt": chain["receipt_res"]},
        )

    bad_rack_b = {**chain["replay_ack_doc"], "node_id": "other"}
    with pytest.raises(RecoveryProtocolError, match="binding field 'node_id' does not match"):
        validate_recovery_artifact_context(bad_rack_b, rack_ctx)

    # request_sha256 must be SHA256(W), never the raw request artifact digest
    bad_rack_artifact_digest = {
        **chain["replay_ack_doc"],
        "request_sha256": chain["req_res"].sha256,
    }
    with pytest.raises(RecoveryProtocolError, match="replay ACK request_sha256 mismatch"):
        validate_recovery_artifact_context(bad_rack_artifact_digest, rack_ctx)

    bad_rack_h = {**chain["replay_ack_doc"], "request_sha256": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="replay ACK request_sha256 mismatch"):
        validate_recovery_artifact_context(bad_rack_h, rack_ctx)

    bad_rack_rec = {**chain["replay_ack_doc"], "receipt_sha256": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="replay ACK receipt_sha256 mismatch"):
        validate_recovery_artifact_context(bad_rack_rec, rack_ctx)

    # ACK nonce must echo the request attempt nonce
    bad_rack_nonce = {**chain["replay_ack_doc"], "nonce": "0" * 64}
    with pytest.raises(
        RecoveryProtocolError, match="does not echo the replay request attempt nonce"
    ):
        validate_recovery_artifact_context(bad_rack_nonce, rack_ctx)

    # Mixed binding: an envelope carrying a different artifact is rejected
    other_env = sign_recovery_envelope(chain["pair_res"], TEST_KEY)
    with pytest.raises(RecoveryProtocolError, match="does not contain the replay request artifact"):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": other_env,
            },
        )

    bad_cb = {**chain["replay_ack_doc"], "cursor_before": 5}
    with pytest.raises(RecoveryProtocolError, match="replay ACK cursor_before mismatch"):
        validate_recovery_artifact_context(bad_cb, rack_ctx)

    bad_ca = {**chain["replay_ack_doc"], "cursor_after": 15}
    with pytest.raises(RecoveryProtocolError, match="replay ACK cursor_after mismatch"):
        validate_recovery_artifact_context(bad_ca, rack_ctx)

    # request_envelope accepted as raw bytes string, envelope dict, and value object
    assert (
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": chain["req_env_res"].raw.decode("utf-8"),
            },
        )
        is True
    )
    assert (
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": chain["req_env_res"].value,
            },
        )
        is True
    )
    assert (
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": chain["req_env_res"].raw,
            },
        )
        is True
    )
    assert (
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": {"value": chain["req_env_res"].value},
            },
        )
        is True
    )
    with pytest.raises(
        RecoveryProtocolError, match="request_envelope actual signed bytes are required"
    ):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": 12345,
            },
        )
    with pytest.raises(
        RecoveryProtocolError, match="request_envelope actual signed bytes are required"
    ):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": {"value": 12345},
            },
        )

    # Invalid request-envelope key order, artifact type, and artifact digest
    bad_env_keys = {**chain["req_env_res"].value, "extra": 1}
    with pytest.raises(RecoveryProtocolError, match="request_envelope keys or order invalid"):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": bad_env_keys,
            },
        )
    bad_env_art = {**chain["req_env_res"].value, "artifact": 123}
    with pytest.raises(RecoveryProtocolError, match="request_envelope artifact must be string"):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": bad_env_art,
            },
        )
    bad_env_sha = {**chain["req_env_res"].value, "sha256": "0" * 64}
    with pytest.raises(
        RecoveryProtocolError, match="request_envelope sha256 does not match artifact bytes"
    ):
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": bad_env_sha,
            },
        )

    # request B must also match the receipt B
    req_other_node = canonical_recovery_artifact({**chain["req_doc"], "node_id": "other-node"})
    env_other_node = sign_recovery_envelope(req_other_node, TEST_KEY)
    ack_other_node = {**chain["replay_ack_doc"], "request_sha256": env_other_node.sha256}
    with pytest.raises(
        RecoveryProtocolError, match="replay request binding field 'node_id' does not match receipt"
    ):
        validate_recovery_artifact_context(
            ack_other_node,
            {
                "replay_request": req_other_node,
                "receipt": chain["receipt_res"],
                "request_envelope": env_other_node,
            },
        )

    # Predecessor-chain helper branches
    att_wrong_challenge = canonical_recovery_artifact(
        {**chain["att_doc"], "challenge_nonce": "0" * 64}
    )
    auth_wrong_challenge = {**chain["auth_doc"], "attestation_sha256": att_wrong_challenge.sha256}
    with pytest.raises(
        RecoveryProtocolError,
        match="authorization attestation challenge_nonce does not match pair nonce",
    ):
        validate_recovery_artifact_context(
            auth_wrong_challenge, {"pair": chain["pair_res"], "attestation": att_wrong_challenge}
        )

    auth_wrong_b = canonical_recovery_artifact({**chain["auth_doc"], "node_id": "other-node"})
    rec_wrong_auth_b = {**chain["receipt_doc"], "authorization_sha256": auth_wrong_b.sha256}
    with pytest.raises(
        RecoveryProtocolError, match="receipt authorization B field 'node_id' does not match pair"
    ):
        validate_recovery_artifact_context(
            rec_wrong_auth_b,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_wrong_b,
            },
        )

    auth_wrong_attref = canonical_recovery_artifact(
        {**chain["auth_doc"], "attestation_sha256": "0" * 64}
    )
    rec_wrong_auth_attref = {
        **chain["receipt_doc"],
        "authorization_sha256": auth_wrong_attref.sha256,
    }
    with pytest.raises(
        RecoveryProtocolError,
        match="receipt authorization attestation_sha256 does not match attestation digest",
    ):
        validate_recovery_artifact_context(
            rec_wrong_auth_attref,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_wrong_attref,
            },
        )

    auth_wrong_exp = canonical_recovery_artifact(
        {**chain["auth_doc"], "expires_at_ms": chain["pair_doc"]["expires_at_ms"] + 1}
    )
    rec_wrong_auth_exp = {**chain["receipt_doc"], "authorization_sha256": auth_wrong_exp.sha256}
    with pytest.raises(
        RecoveryProtocolError,
        match="receipt authorization must inherit exact pair expires_at_ms deadline",
    ):
        validate_recovery_artifact_context(
            rec_wrong_auth_exp,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_wrong_exp,
            },
        )
