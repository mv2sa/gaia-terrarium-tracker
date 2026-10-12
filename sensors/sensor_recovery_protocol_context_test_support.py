"""Tests for sensor_recovery_protocol_context module."""

from __future__ import annotations

import hashlib

from sensors.sensor_recovery_protocol_artifacts import (
    canonical_owner_input,
    canonical_recovery_artifact,
)
from sensors.sensor_recovery_protocol_transport import (
    recovery_switch_digests,
    sign_recovery_envelope,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
    TEST_NODE_ID,
    make_b_fields,
    make_test_owner_input,
    make_test_p,
    make_valid_pair_doc,
)


def _build_test_context_chain():
    owner_doc = make_test_owner_input()
    owner_res = canonical_owner_input(owner_doc)
    owner_sha = owner_res.sha256
    b_fields = make_b_fields(owner_sha)

    # Pair
    pair_doc = make_valid_pair_doc(owner_sha)
    pair_res = canonical_recovery_artifact(pair_doc)

    # Attestation
    old_p = make_test_p(fence=7)
    att_doc = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": pair_res.sha256,
        "challenge_nonce": pair_doc["nonce"],
        "active_assignments": [{"pointer": old_p, "counter_at_attestation": 10}],
        "historical_seals": [{"pointer": old_p, "final_sequence": 7}],
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 100,
    }
    att_res = canonical_recovery_artifact(att_doc)

    # Authorization
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_doc = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": "3" * 64,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "issued_at_ms": 1700000000100,
        "expires_at_ms": pair_doc["expires_at_ms"],
        "old_assignments": [old_p],
        "new_assignments": [new_p],
        "historical_seals": [{"pointer": old_p, "final_sequence": 7}],
    }
    auth_res = canonical_recovery_artifact(auth_doc)

    # Switch digests
    active_seal = {"pointer": old_p, "final_sequence": 15}
    hist_seal = {"pointer": old_p, "final_sequence": 7}
    # Actually wait: active_seal and hist_seal have same (producer_id, generation_id)!
    # Remember: receipt old_seals has immutable historical seals + active closing seals.
    # If old_p was active, its generation is g-old-a. Historical seals must have DIFFERENT generations!
    hist_p = make_test_p(fence=5, generation_id="55555555-5555-4555-8555-555555555555")
    hist_seal = {"pointer": hist_p, "final_sequence": 5}
    active_seal = {"pointer": old_p, "final_sequence": 15}
    att_seals = [hist_seal]
    att_doc["historical_seals"] = att_seals
    att_res = canonical_recovery_artifact(att_doc)

    auth_doc["attestation_sha256"] = att_res.sha256
    auth_doc["historical_seals"] = att_seals
    auth_res = canonical_recovery_artifact(auth_doc)

    receipt_seals = sorted(
        [hist_seal, active_seal],
        key=lambda s: (
            s["pointer"]["terrarium_id"].encode("utf-8"),
            s["pointer"]["label"].encode("utf-8"),
            s["pointer"]["producer_id"].encode("utf-8"),
            s["pointer"]["generation_id"].encode("utf-8"),
        ),
    )

    sw_digests = recovery_switch_digests(
        b=b_fields,
        node_id=TEST_NODE_ID,
        new_assignments=[new_p],
        pair_sha256=pair_res.sha256,
        authorization_sha256=auth_res.sha256,
        old_seals=receipt_seals,
        local_sample_high_water=100,
    )

    # Receipt
    receipt_doc = {
        "contract_version": "bw07-recovery-activation-receipt-v1",
        **b_fields,
        "state": "switched",
        "nonce": "4" * 64,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "authorization_sha256": auth_res.sha256,
        "old_seals": receipt_seals,
        "new_assignments": [new_p],
        "active_map_sha256": sw_digests.active_map_sha256,
        "transport_binding_sha256": sw_digests.transport_binding_sha256,
        "local_sample_high_water": 100,
        "switch_record_sha256": sw_digests.switch_record_sha256,
    }
    receipt_res = canonical_recovery_artifact(receipt_doc)

    # Activation ACK
    ack_doc = {
        "contract_version": "bw07-recovery-activation-ack-v1",
        **b_fields,
        "state": "activated",
        "nonce": "5" * 64,
        "authorization_sha256": auth_res.sha256,
        "receipt_sha256": receipt_res.sha256,
        "active_map_sha256": sw_digests.active_map_sha256,
        "transport_binding_sha256": sw_digests.transport_binding_sha256,
    }
    ack_res = canonical_recovery_artifact(ack_doc)

    # Replay Request
    req_doc = {
        "contract_version": "bw07-recovery-replay-request-v1",
        **b_fields,
        "state": "replay",
        "nonce": "6" * 64,
        "sent_at_ms": 1700000000200,
        "receipt_sha256": receipt_res.sha256,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_hex": "010203",
    }
    req_res = canonical_recovery_artifact(req_doc)
    req_env_res = sign_recovery_envelope(req_res, TEST_KEY)

    # Replay ACK
    replay_ack_doc = {
        "contract_version": "bw07-recovery-replay-ack-v1",
        **b_fields,
        "state": "accepted",
        "nonce": "6" * 64,
        "request_sha256": req_env_res.sha256,
        "receipt_sha256": receipt_res.sha256,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_id": "88888888-8888-4888-8888-888888888888",
        "batch_body_sha256": hashlib.sha256(b"\x01\x02\x03").hexdigest(),
        "ack_body_hex": "0405",
    }
    replay_ack_res = canonical_recovery_artifact(replay_ack_doc)

    return {
        "owner_doc": owner_doc,
        "owner_res": owner_res,
        "pair_doc": pair_doc,
        "pair_res": pair_res,
        "att_doc": att_doc,
        "att_res": att_res,
        "auth_doc": auth_doc,
        "auth_res": auth_res,
        "receipt_doc": receipt_doc,
        "receipt_res": receipt_res,
        "ack_doc": ack_doc,
        "ack_res": ack_res,
        "req_doc": req_doc,
        "req_res": req_res,
        "req_env_res": req_env_res,
        "replay_ack_doc": replay_ack_doc,
        "replay_ack_res": replay_ack_res,
        "old_p": old_p,
        "new_p": new_p,
    }
