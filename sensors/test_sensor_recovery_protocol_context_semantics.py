"""Tests for sensor_recovery_protocol_context module."""

from __future__ import annotations

import hashlib
import pytest

from sensors.sensor_recovery_protocol_artifacts import (
    canonical_owner_input,
    canonical_recovery_artifact,
)
from sensors.sensor_recovery_protocol_context import (
    validate_recovery_activation_ack_context,
    validate_recovery_artifact_context,
    validate_recovery_attestation_context,
    validate_recovery_authorization_context,
    validate_recovery_pair_context,
    validate_recovery_receipt_context,
    validate_recovery_replay_ack_context,
    validate_recovery_replay_request_context,
)
from sensors.sensor_recovery_protocol_types import (
    CanonicalResult,
    RecoveryProtocolError,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    make_b_fields,
    make_test_owner_input,
    make_test_p,
    make_test_q,
    make_valid_pair_doc,
)


from sensors.sensor_recovery_protocol_context_test_support import _build_test_context_chain


def test_context_individual_validators_and_edge_branches():
    chain = _build_test_context_chain()

    # validate_recovery_pair_context wrong version
    with pytest.raises(RecoveryProtocolError, match="Artifact must be bw07-recovery-pair-v1"):
        validate_recovery_pair_context(chain["att_res"], {"owner_input": chain["owner_res"]})

    # validate_recovery_pair_context positive without now_ms
    assert (
        validate_recovery_pair_context(chain["pair_res"], {"owner_input": chain["owner_res"]})
        is True
    )

    # validate_recovery_attestation_context wrong version
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-attestation-v1"
    ):
        validate_recovery_attestation_context(chain["pair_res"], {"pair": chain["pair_res"]})

    # validate_recovery_attestation_context max_known_fences scope mismatch
    bad_fences_att = {
        **chain["att_doc"],
        "max_known_fences": [
            {"terrarium_id": "terra", "label": "hum", "max_known_fence": 7},
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="max_known_fences must cover all approved scopes"
    ):
        validate_recovery_attestation_context(bad_fences_att, {"pair": chain["pair_res"]})

    # validate_recovery_authorization_context wrong version
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-authorization-v1"
    ):
        validate_recovery_authorization_context(
            chain["pair_res"],
            {"pair": chain["pair_res"], "attestation": chain["att_res"]},
        )

    # validate_recovery_authorization_context duplicate generation_id across different scopes
    q_hum = make_test_q(channel=1, label_val="hum")
    q_temp = make_test_q(channel=0, label_val="temp")
    two_scope_owner = make_test_owner_input()
    two_scope_owner["nodes"][0]["scopes"] = [q_hum, q_temp]
    owner_2s_res = canonical_owner_input(two_scope_owner)
    b_2s = make_b_fields(owner_2s_res.sha256)
    pair_2s = canonical_recovery_artifact(
        {
            **make_valid_pair_doc(owner_2s_res.sha256),
            **b_2s,
            "scopes": [q_hum, q_temp],
        }
    )
    att_2s = canonical_recovery_artifact(
        {
            "contract_version": "bw07-recovery-attestation-v1",
            **b_2s,
            "state": "attested",
            "nonce": "2" * 64,
            "pair_sha256": pair_2s.sha256,
            "challenge_nonce": pair_2s.value["nonce"],
            "active_assignments": [
                {
                    "pointer": make_test_p(
                        channel=1, label_val="hum", fence=7, generation_id="g-2"
                    ),
                    "counter_at_attestation": 0,
                },
                {
                    "pointer": make_test_p(
                        channel=0, label_val="temp", fence=7, generation_id="g-1"
                    ),
                    "counter_at_attestation": 0,
                },
            ],
            "historical_seals": [],
            "max_known_fences": [
                {"terrarium_id": "terra", "label": "hum", "max_known_fence": 7},
                {"terrarium_id": "terra", "label": "temp", "max_known_fence": 7},
            ],
            "local_sample_high_water": 100,
        }
    )
    same_gen_uuid = "44444444-4444-4444-8444-444444444444"
    auth_dup_gen = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_2s,
        "state": "staged",
        "nonce": "3" * 64,
        "pair_sha256": pair_2s.sha256,
        "attestation_sha256": att_2s.sha256,
        "issued_at_ms": 1700000000100,
        "expires_at_ms": pair_2s.value["expires_at_ms"],
        "old_assignments": [
            make_test_p(channel=1, label_val="hum", fence=7, generation_id="g-2"),
            make_test_p(channel=0, label_val="temp", fence=7, generation_id="g-1"),
        ],
        "new_assignments": [
            make_test_p(
                channel=1, label_val="hum", fence=8, generation_id=same_gen_uuid, producer_id="p-1"
            ),
            make_test_p(
                channel=0, label_val="temp", fence=8, generation_id=same_gen_uuid, producer_id="p-2"
            ),
        ],
        "historical_seals": [],
    }
    with pytest.raises(RecoveryProtocolError, match="duplicate generation_id"):
        validate_recovery_authorization_context(
            auth_dup_gen,
            {"pair": pair_2s, "attestation": att_2s},
        )

    # validate_recovery_authorization_context fence <= old_fence
    old_p_higher = make_test_p(fence=8)
    att_low_fence = canonical_recovery_artifact(
        {
            **chain["att_doc"],
            "active_assignments": [{"pointer": old_p_higher, "counter_at_attestation": 0}],
            "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 5}],
        }
    )
    auth_fence_le_old = {
        **chain["auth_doc"],
        "pair_sha256": chain["pair_res"].sha256,
        "attestation_sha256": att_low_fence.sha256,
        "old_assignments": [old_p_higher],
        "new_assignments": [{**chain["new_p"], "fence": 7}],
    }
    with pytest.raises(RecoveryProtocolError, match="must exceed previous active fence"):
        validate_recovery_authorization_context(
            auth_fence_le_old,
            {"pair": chain["pair_res"], "attestation": att_low_fence},
        )

    # validate_recovery_receipt_context wrong version
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-activation-receipt-v1"
    ):
        validate_recovery_receipt_context(
            chain["pair_res"],
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # validate_recovery_receipt_context missing immutable historical seal
    missing_hist_seal = {
        **chain["receipt_doc"],
        "old_seals": [
            chain["receipt_doc"]["old_seals"][1],
            {"pointer": make_test_p(generation_id="g-other", fence=2), "final_sequence": 2},
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="receipt old_seals missing immutable historical seal"
    ):
        validate_recovery_receipt_context(
            missing_hist_seal,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # validate_recovery_receipt_context modified pointer in historical seal
    diff_hist_pointer = {**chain["receipt_doc"]["old_seals"][0]["pointer"], "fence": 99}
    bad_rec_hist_ptr = {
        **chain["receipt_doc"],
        "old_seals": [
            {
                "pointer": diff_hist_pointer,
                "final_sequence": chain["receipt_doc"]["old_seals"][0]["final_sequence"],
            },
            chain["receipt_doc"]["old_seals"][1],
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="receipt old_seals modified immutable historical seal pointer"
    ):
        validate_recovery_receipt_context(
            bad_rec_hist_ptr,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # validate_recovery_receipt_context missing active closing seal
    missing_act_seal = {
        **chain["receipt_doc"],
        "old_seals": [
            chain["receipt_doc"]["old_seals"][0],
            {"pointer": make_test_p(generation_id="g-other-2", fence=2), "final_sequence": 2},
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="receipt old_seals missing active-generation closing seal"
    ):
        validate_recovery_receipt_context(
            missing_act_seal,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # validate_recovery_receipt_context modified pointer in active closing seal
    diff_act_pointer = {**chain["receipt_doc"]["old_seals"][1]["pointer"], "fence": 99}
    bad_rec_act_ptr = {
        **chain["receipt_doc"],
        "old_seals": [
            chain["receipt_doc"]["old_seals"][0],
            {
                "pointer": diff_act_pointer,
                "final_sequence": chain["receipt_doc"]["old_seals"][1]["final_sequence"],
            },
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="closing seal pointer does not match attested active pointer"
    ):
        validate_recovery_receipt_context(
            bad_rec_act_ptr,
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )

    # validate_recovery_activation_ack_context wrong version
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-activation-ack-v1"
    ):
        validate_recovery_activation_ack_context(
            chain["pair_res"],
            {"authorization": chain["auth_res"], "receipt": chain["receipt_res"]},
        )

    # validate_recovery_replay_request_context wrong version
    with pytest.raises(
        RecoveryProtocolError, match="Artifact must be bw07-recovery-replay-request-v1"
    ):
        validate_recovery_replay_request_context(
            chain["pair_res"],
            {"receipt": chain["receipt_res"]},
        )

    # validate_recovery_replay_ack_context wrong version
    with pytest.raises(RecoveryProtocolError, match="Artifact must be bw07-recovery-replay-ack-v1"):
        validate_recovery_replay_ack_context(
            chain["pair_res"],
            {"replay_request": chain["req_res"], "receipt": chain["receipt_res"]},
        )

    # validate_recovery_artifact_context unsupported version via CanonicalResult
    raw_unsupported = b'{"contract_version":"bw07-unsupported-v1"}\n'
    can_unsupported = CanonicalResult(
        value={"contract_version": "bw07-unsupported-v1"},
        raw=raw_unsupported,
        sha256=hashlib.sha256(raw_unsupported).hexdigest(),
    )
    with pytest.raises(
        RecoveryProtocolError, match="unsupported contract_version 'bw07-unsupported-v1'"
    ):
        validate_recovery_artifact_context(can_unsupported, {})


def test_context_predecessor_versions_and_semantics():
    chain = _build_test_context_chain()

    # Versions are enforced at every predecessor edge
    with pytest.raises(
        RecoveryProtocolError, match="attestation context pair must be bw07-recovery-pair-v1"
    ):
        validate_recovery_attestation_context(chain["att_res"], {"pair": chain["att_res"]})
    with pytest.raises(
        RecoveryProtocolError, match="authorization context pair must be bw07-recovery-pair-v1"
    ):
        validate_recovery_authorization_context(
            chain["auth_res"], {"pair": chain["att_res"], "attestation": chain["att_res"]}
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="authorization context attestation must be bw07-recovery-attestation-v1",
    ):
        validate_recovery_authorization_context(
            chain["auth_res"], {"pair": chain["pair_res"], "attestation": chain["pair_res"]}
        )
    with pytest.raises(
        RecoveryProtocolError, match="receipt context pair must be bw07-recovery-pair-v1"
    ):
        validate_recovery_receipt_context(
            chain["receipt_res"],
            {
                "pair": chain["att_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="receipt context attestation must be bw07-recovery-attestation-v1",
    ):
        validate_recovery_receipt_context(
            chain["receipt_res"],
            {
                "pair": chain["pair_res"],
                "attestation": chain["pair_res"],
                "authorization": chain["auth_res"],
            },
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="receipt context authorization must be bw07-recovery-authorization-v1",
    ):
        validate_recovery_receipt_context(
            chain["receipt_res"],
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["att_res"],
            },
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="activation ACK context authorization must be bw07-recovery-authorization-v1",
    ):
        validate_recovery_activation_ack_context(
            chain["ack_res"], {"authorization": chain["pair_res"], "receipt": chain["receipt_res"]}
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="activation ACK context receipt must be bw07-recovery-activation-receipt-v1",
    ):
        validate_recovery_activation_ack_context(
            chain["ack_res"], {"authorization": chain["auth_res"], "receipt": chain["auth_res"]}
        )

    # A replay request can never substitute a pair artifact for the receipt
    with pytest.raises(
        RecoveryProtocolError,
        match="replay request context receipt must be bw07-recovery-activation-receipt-v1",
    ):
        validate_recovery_replay_request_context(chain["req_res"], {"receipt": chain["pair_res"]})
    with pytest.raises(
        RecoveryProtocolError,
        match="replay ACK context replay_request must be bw07-recovery-replay-request-v1",
    ):
        validate_recovery_replay_ack_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["pair_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": chain["req_env_res"],
            },
        )
    with pytest.raises(
        RecoveryProtocolError,
        match="replay ACK context receipt must be bw07-recovery-activation-receipt-v1",
    ):
        validate_recovery_replay_ack_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["auth_res"],
                "request_envelope": chain["req_env_res"],
            },
        )

    # Activation ACK must bind the authorization actually embedded in the receipt, not merely rehashed
    auth_other_node = canonical_recovery_artifact({**chain["auth_doc"], "node_id": "other-node"})
    ack_other_node = canonical_recovery_artifact(
        {**chain["ack_doc"], "authorization_sha256": auth_other_node.sha256}
    )
    with pytest.raises(
        RecoveryProtocolError,
        match="activation ACK authorization binding field 'node_id' does not match receipt",
    ):
        validate_recovery_activation_ack_context(
            ack_other_node, {"authorization": auth_other_node, "receipt": chain["receipt_res"]}
        )

    auth_bad_pair = canonical_recovery_artifact({**chain["auth_doc"], "pair_sha256": "0" * 64})
    ack_bad_pair = canonical_recovery_artifact(
        {**chain["ack_doc"], "authorization_sha256": auth_bad_pair.sha256}
    )
    with pytest.raises(
        RecoveryProtocolError,
        match="activation ACK authorization pair_sha256 does not match receipt",
    ):
        validate_recovery_activation_ack_context(
            ack_bad_pair, {"authorization": auth_bad_pair, "receipt": chain["receipt_res"]}
        )

    auth_bad_att = canonical_recovery_artifact(
        {**chain["auth_doc"], "attestation_sha256": "0" * 64}
    )
    ack_bad_att = canonical_recovery_artifact(
        {**chain["ack_doc"], "authorization_sha256": auth_bad_att.sha256}
    )
    with pytest.raises(
        RecoveryProtocolError,
        match="activation ACK authorization attestation_sha256 does not match receipt",
    ):
        validate_recovery_activation_ack_context(
            ack_bad_att, {"authorization": auth_bad_att, "receipt": chain["receipt_res"]}
        )

    # Authorization rejects an attested extra scope not in the approved pair, even copied to old_assignments
    extra_active = make_test_p(
        "terra", "hum", channel=1, producer_id="p-hum-x", generation_id="g-hum-x"
    )
    att_extra = canonical_recovery_artifact(
        {
            **chain["att_doc"],
            "active_assignments": [
                {"pointer": extra_active, "counter_at_attestation": 0},
                {"pointer": chain["old_p"], "counter_at_attestation": 10},
            ],
            "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        }
    )
    with pytest.raises(
        RecoveryProtocolError, match="authorization attestation contains active assignment scope"
    ):
        validate_recovery_authorization_context(
            {
                **chain["auth_doc"],
                "attestation_sha256": att_extra.sha256,
                "old_assignments": [extra_active, chain["old_p"]],
            },
            {"pair": chain["pair_res"], "attestation": att_extra},
        )

    # Receipt enforces the full authorization semantics (approved revisions, higher fences)
    bad_new_p = {
        **chain["new_p"],
        "config_revision": {**chain["new_p"]["config_revision"], "id": "diff-cfg"},
    }
    auth_bad_rev = canonical_recovery_artifact(
        {**chain["auth_doc"], "new_assignments": [bad_new_p]}
    )
    with pytest.raises(RecoveryProtocolError, match="config revision differs from approved Q"):
        validate_recovery_receipt_context(
            {
                **chain["receipt_doc"],
                "authorization_sha256": auth_bad_rev.sha256,
                "new_assignments": [bad_new_p],
            },
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_bad_rev,
            },
        )

    low_fence_p = {**chain["new_p"], "fence": 6}
    auth_low_fence = canonical_recovery_artifact(
        {**chain["auth_doc"], "new_assignments": [low_fence_p]}
    )
    with pytest.raises(RecoveryProtocolError, match="must exceed archived fence"):
        validate_recovery_receipt_context(
            {
                **chain["receipt_doc"],
                "authorization_sha256": auth_low_fence.sha256,
                "new_assignments": [low_fence_p],
            },
            {
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": auth_low_fence,
            },
        )


def test_isolated_loopback_threads_through_chain():
    owner = make_test_owner_input()
    owner["endpoint"] = "http://127.0.0.1:8443"

    # Default/non-isolated loopback HTTP is rejected, never rewritten
    with pytest.raises(RecoveryProtocolError, match="isolated"):
        canonical_owner_input(owner)
    owner_res = canonical_owner_input(owner, {"isolated_loopback": True})

    pair_doc = make_valid_pair_doc(owner_res.sha256)
    pair_doc["endpoint"] = "http://127.0.0.1:8443"
    pair_res = canonical_recovery_artifact(pair_doc, {"isolated_loopback": True})

    assert (
        validate_recovery_pair_context(
            pair_res, {"owner_input": owner_res, "isolated_loopback": True}
        )
        is True
    )
    with pytest.raises(RecoveryProtocolError, match="isolated"):
        validate_recovery_pair_context(pair_res, {"owner_input": owner_res})

    # Remote HTTP is rejected even with the explicit isolation flag
    remote = {**owner, "endpoint": "http://10.0.0.5:8443"}
    with pytest.raises(RecoveryProtocolError):
        canonical_owner_input(remote, {"isolated_loopback": True})
