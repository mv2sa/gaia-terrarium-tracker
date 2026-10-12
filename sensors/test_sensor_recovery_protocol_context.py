"""Tests for sensor_recovery_protocol_context module."""

from __future__ import annotations

import hashlib
import pytest

from sensors.sensor_assignment_v3 import bytes_for
from sensors.sensor_recovery_protocol_context import (
    _get_payload_and_sha,
    validate_recovery_artifact_context,
)
from sensors.sensor_recovery_protocol_transport import (
    sign_recovery_envelope,
)
from sensors.sensor_recovery_protocol_types import (
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
    make_test_p,
    make_test_q,
)


from sensors.sensor_recovery_protocol_context_test_support import _build_test_context_chain


def test_get_payload_and_sha_forms():
    chain = _build_test_context_chain()
    pair_res = chain["pair_res"]

    # CanonicalResult
    val, sha = _get_payload_and_sha(pair_res)
    assert val == pair_res.value
    assert sha == pair_res.sha256

    # EnvelopeResult
    env = sign_recovery_envelope(pair_res, TEST_KEY)
    val2, sha2 = _get_payload_and_sha(env)
    assert val2 == pair_res.value
    assert sha2 == pair_res.sha256

    # Envelope dict form
    env_dict = env.value
    val3, sha3 = _get_payload_and_sha(env_dict)
    assert val3 == pair_res.value
    assert sha3 == pair_res.sha256

    # Wrapper dict form with "value"
    wrapper_dict = {"value": pair_res.value, "sha256": pair_res.sha256}
    val4, sha4 = _get_payload_and_sha(wrapper_dict)
    assert val4 == pair_res.value
    assert sha4 == pair_res.sha256

    # Wrapper dict for owner input
    owner_res = chain["owner_res"]
    owner_wrapper = {"value": owner_res.value, "sha256": owner_res.sha256}
    oval, osha = _get_payload_and_sha(owner_wrapper)
    assert oval == owner_res.value
    assert osha == owner_res.sha256

    # Raw dict form
    val5, sha5 = _get_payload_and_sha(pair_res.value)
    assert val5 == pair_res.value
    assert sha5 == pair_res.sha256

    # Raw dict owner input
    oval2, osha2 = _get_payload_and_sha(owner_res.value)
    assert oval2 == owner_res.value
    assert osha2 == owner_res.sha256

    # Raw bytes and str
    val6, sha6 = _get_payload_and_sha(pair_res.raw)
    assert val6 == pair_res.value
    assert sha6 == pair_res.sha256

    val7, sha7 = _get_payload_and_sha(pair_res.raw.decode("utf-8"))
    assert val7 == pair_res.value
    assert sha7 == pair_res.sha256

    # Owner input bytes and str
    oval3, osha3 = _get_payload_and_sha(owner_res.raw)
    assert oval3 == owner_res.value
    assert osha3 == owner_res.sha256

    oval4, osha4 = _get_payload_and_sha(owner_res.raw.decode("utf-8"))
    assert oval4 == owner_res.value
    assert osha4 == owner_res.sha256

    # EnvelopeResult with tampered sha256
    tampered_env = EnvelopeResult(
        value={**env.value, "sha256": "0" * 64},
        raw=env.raw,
        sha256=env.sha256,
        signature=env.signature,
        artifact_payload=env.artifact_payload,
    )
    with pytest.raises(RecoveryProtocolError, match="EnvelopeResult value does not match"):
        _get_payload_and_sha(tampered_env)

    # CanonicalResult with tampered sha256
    tampered_can = CanonicalResult(value=pair_res.value, raw=pair_res.raw, sha256="0" * 64)
    with pytest.raises(RecoveryProtocolError, match="CanonicalResult sha256 does not match"):
        _get_payload_and_sha(tampered_can)

    # Forged CanonicalResult value with genuine raw bytes and digest is rejected
    forged_can = CanonicalResult(
        value={**pair_res.value, "nonce": "0" * 64}, raw=pair_res.raw, sha256=pair_res.sha256
    )
    with pytest.raises(
        RecoveryProtocolError, match="CanonicalResult value does not match reparsed"
    ):
        _get_payload_and_sha(forged_can)

    # Forged EnvelopeResult artifact_payload with genuine envelope bytes is rejected
    forged_env_payload = EnvelopeResult(
        value=env.value,
        raw=env.raw,
        sha256=env.sha256,
        signature=env.signature,
        artifact_payload={**env.artifact_payload, "nonce": "0" * 64},
    )
    with pytest.raises(RecoveryProtocolError, match="artifact_payload does not match reparsed"):
        _get_payload_and_sha(forged_env_payload)

    # The dispatcher also rejects a forged wrapper before any context dispatch
    with pytest.raises(
        RecoveryProtocolError, match="CanonicalResult value does not match reparsed"
    ):
        validate_recovery_artifact_context(forged_can, {"owner_input": chain["owner_res"]})

    # EnvelopeResult envelope key/order invalid
    bad_keys_value = {
        "artifact": pair_res.raw.decode("utf-8"),
        "sha256": pair_res.sha256,
        "signing_credential_id": "cred-x",
        "signature": "0" * 64,
        "extra": 1,
    }
    bad_keys_raw = bytes_for(bad_keys_value, lf=False)
    bad_keys_env = EnvelopeResult(
        value=bad_keys_value,
        raw=bad_keys_raw,
        sha256=hashlib.sha256(bad_keys_raw).hexdigest(),
        signature="0" * 64,
        artifact_payload=pair_res.value,
    )
    with pytest.raises(RecoveryProtocolError, match="envelope keys or order invalid"):
        _get_payload_and_sha(bad_keys_env)

    # EnvelopeResult sha256 field does not match raw envelope bytes
    good_env_value = {
        "artifact": pair_res.raw.decode("utf-8"),
        "sha256": pair_res.sha256,
        "signing_credential_id": "cred-x",
        "signature": "0" * 64,
    }
    good_env_raw = bytes_for(good_env_value, lf=False)
    bad_sha_env = EnvelopeResult(
        value=good_env_value,
        raw=good_env_raw,
        sha256="0" * 64,
        signature="0" * 64,
        artifact_payload=pair_res.value,
    )
    with pytest.raises(
        RecoveryProtocolError, match="EnvelopeResult sha256 does not match raw envelope bytes"
    ):
        _get_payload_and_sha(bad_sha_env)

    # EnvelopeResult artifact is not a string
    nonstr_value = {
        "artifact": 123,
        "sha256": pair_res.sha256,
        "signing_credential_id": "cred-x",
        "signature": "0" * 64,
    }
    nonstr_raw = bytes_for(nonstr_value, lf=False)
    nonstr_env = EnvelopeResult(
        value=nonstr_value,
        raw=nonstr_raw,
        sha256=hashlib.sha256(nonstr_raw).hexdigest(),
        signature="0" * 64,
        artifact_payload=pair_res.value,
    )
    with pytest.raises(RecoveryProtocolError, match="envelope artifact must be string"):
        _get_payload_and_sha(nonstr_env)

    # EnvelopeResult artifact hash does not match
    wrong_art_value = {
        "artifact": pair_res.raw.decode("utf-8"),
        "sha256": "0" * 64,
        "signing_credential_id": "cred-x",
        "signature": "0" * 64,
    }
    wrong_art_raw = bytes_for(wrong_art_value, lf=False)
    wrong_art_env = EnvelopeResult(
        value=wrong_art_value,
        raw=wrong_art_raw,
        sha256=hashlib.sha256(wrong_art_raw).hexdigest(),
        signature="0" * 64,
        artifact_payload=pair_res.value,
    )
    with pytest.raises(
        RecoveryProtocolError, match="envelope sha256 does not match artifact bytes"
    ):
        _get_payload_and_sha(wrong_art_env)

    # Envelope dict with non-string artifact
    with pytest.raises(RecoveryProtocolError, match="envelope artifact must be string"):
        _get_payload_and_sha({"artifact": 123, "signature": "s"})

    # Envelope dict with tampered sha256
    with pytest.raises(RecoveryProtocolError, match="envelope sha256 does not match"):
        _get_payload_and_sha(
            {"artifact": pair_res.raw.decode("utf-8"), "sha256": "0" * 64, "signature": "s"}
        )

    # Wrapper dict with mismatched sha256
    with pytest.raises(RecoveryProtocolError, match="wrapper sha256 does not match"):
        _get_payload_and_sha({"value": pair_res.value, "sha256": "0" * 64})

    # Unsupported format
    with pytest.raises(RecoveryProtocolError, match="unsupported artifact format"):
        _get_payload_and_sha(12345)


def test_validate_recovery_artifact_context_chain_positive():
    chain = _build_test_context_chain()

    # Pair
    assert (
        validate_recovery_artifact_context(
            chain["pair_res"],
            {"owner_input": chain["owner_res"], "now_ms": 1700000000050},
        )
        is True
    )

    # Attestation
    assert (
        validate_recovery_artifact_context(
            chain["att_res"],
            {"owner_input": chain["owner_res"], "pair": chain["pair_res"]},
        )
        is True
    )

    # Authorization
    assert (
        validate_recovery_artifact_context(
            chain["auth_res"],
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "now_ms": 1700000000100,
            },
        )
        is True
    )

    # Receipt
    assert (
        validate_recovery_artifact_context(
            chain["receipt_res"],
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "authorization": chain["auth_res"],
            },
        )
        is True
    )

    # Activation ACK
    assert (
        validate_recovery_artifact_context(
            chain["ack_res"],
            {"authorization": chain["auth_res"], "receipt": chain["receipt_res"]},
        )
        is True
    )

    # Replay Request
    assert (
        validate_recovery_artifact_context(
            chain["req_res"],
            {"receipt": chain["receipt_res"]},
        )
        is True
    )

    # Replay ACK
    assert (
        validate_recovery_artifact_context(
            chain["replay_ack_res"],
            {
                "replay_request": chain["req_res"],
                "receipt": chain["receipt_res"],
                "request_envelope": chain["req_env_res"],
            },
        )
        is True
    )


def test_validate_context_negative_cases():
    chain = _build_test_context_chain()

    # Non-dict context
    with pytest.raises(RecoveryProtocolError, match="context must be a dictionary"):
        validate_recovery_artifact_context(chain["pair_res"], "not-a-dict")  # type: ignore

    # Unsupported contract version
    with pytest.raises(RecoveryProtocolError, match="unsupported"):
        validate_recovery_artifact_context({"contract_version": "unknown-v1"}, {})

    # Missing owner_input for pair
    with pytest.raises(RecoveryProtocolError, match="requires 'owner_input'"):
        validate_recovery_artifact_context(chain["pair_res"], {})

    # Mismatched owner_input_sha256
    fake_owner = {**chain["owner_doc"], "recovery_id": "b" * 32}
    with pytest.raises(RecoveryProtocolError, match="owner_input_sha256 does not match"):
        validate_recovery_artifact_context(chain["pair_res"], {"owner_input": fake_owner})

    # Mismatched shared B field between pair and owner_input
    for field in (
        "recovery_id",
        "recovery_root_id",
        "installation_id",
        "archive_sha256",
        "dla_root_sha256",
        "endpoint",
    ):
        bad_pair = {
            **chain["pair_doc"],
            field: (
                "0" * 32
                if field == "recovery_id"
                else (
                    "0" * 64
                    if "sha256" in field
                    else (
                        "00000000-0000-4000-8000-000000000000"
                        if "id" in field
                        else "https://bad.invalid"
                    )
                )
            ),
        }
        with pytest.raises(
            RecoveryProtocolError, match=f"payload B field '{field}' does not match owner_input"
        ):
            validate_recovery_artifact_context(bad_pair, {"owner_input": chain["owner_res"]})

    # Node not in owner_input
    bad_node_pair = {**chain["pair_doc"], "node_id": "other-node"}
    with pytest.raises(RecoveryProtocolError, match="not registered in owner_input"):
        validate_recovery_artifact_context(bad_node_pair, {"owner_input": chain["owner_res"]})

    # fresh_credential_id mismatch
    bad_cred_pair = {**chain["pair_doc"], "fresh_credential_id": "cred-bad"}
    with pytest.raises(RecoveryProtocolError, match="fresh_credential_id does not match"):
        validate_recovery_artifact_context(bad_cred_pair, {"owner_input": chain["owner_res"]})

    # operation_id mismatch
    bad_op_pair = {**chain["pair_doc"], "operation_id": "00000000-0000-4000-8000-000000000000"}
    with pytest.raises(RecoveryProtocolError, match="operation_id does not match"):
        validate_recovery_artifact_context(bad_op_pair, {"owner_input": chain["owner_res"]})

    # Scopes mismatch in pair
    bad_scopes_pair = {
        **chain["pair_doc"],
        "scopes": [make_test_q(label_val="humidity", channel=1)],
    }
    with pytest.raises(
        RecoveryProtocolError, match="pair scopes do not match approved owner_input scopes"
    ):
        validate_recovery_artifact_context(bad_scopes_pair, {"owner_input": chain["owner_res"]})

    # Scope Q specification mismatch
    bad_q_pair = {**chain["pair_doc"], "scopes": [make_test_q(max_archived_fence=99)]}
    with pytest.raises(RecoveryProtocolError, match="does not match approved Q specification"):
        validate_recovery_artifact_context(bad_q_pair, {"owner_input": chain["owner_res"]})

    # Pair timing
    with pytest.raises(RecoveryProtocolError, match="expired or is premature"):
        validate_recovery_artifact_context(
            chain["pair_res"],
            {"owner_input": chain["owner_res"], "now_ms": chain["pair_doc"]["expires_at_ms"] + 100},
        )
    with pytest.raises(RecoveryProtocolError, match="expired or is premature"):
        validate_recovery_artifact_context(
            chain["pair_res"],
            {"owner_input": chain["owner_res"], "now_ms": chain["pair_doc"]["issued_at_ms"] - 100},
        )

    # Attestation missing pair
    with pytest.raises(RecoveryProtocolError, match="requires 'pair'"):
        validate_recovery_artifact_context(chain["att_res"], {"owner_input": chain["owner_res"]})

    # Attestation pair_sha256 mismatch
    bad_att = {**chain["att_doc"], "pair_sha256": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="pair_sha256 does not match"):
        validate_recovery_artifact_context(
            bad_att, {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Attestation challenge_nonce mismatch
    bad_att_nonce = {**chain["att_doc"], "challenge_nonce": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="challenge_nonce does not match pair nonce"):
        validate_recovery_artifact_context(
            bad_att_nonce, {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Attestation B field mismatch with pair
    bad_att_b = {**chain["att_doc"], "endpoint": "https://other.invalid"}
    with pytest.raises(
        RecoveryProtocolError, match="attestation B field 'endpoint' does not match pair"
    ):
        validate_recovery_artifact_context(
            bad_att_b, {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Attestation active_assignments scopes mismatch
    bad_att_active = {
        **chain["att_doc"],
        "active_assignments": [
            {"pointer": make_test_p(label_val="hum"), "counter_at_attestation": 0}
        ],
    }
    with pytest.raises(RecoveryProtocolError, match="active_assignments scopes do not match"):
        validate_recovery_artifact_context(
            bad_att_active, {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Attestation max_known_fences scopes mismatch
    bad_att_fences = {
        **chain["att_doc"],
        "max_known_fences": [{"terrarium_id": "terra", "label": "hum", "max_known_fence": 7}],
    }
    with pytest.raises(
        RecoveryProtocolError, match="max_known_fences must cover all approved scopes"
    ):
        validate_recovery_artifact_context(
            bad_att_fences, {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Authorization missing pair or attestation
    with pytest.raises(RecoveryProtocolError, match="requires 'pair'"):
        validate_recovery_artifact_context(chain["auth_res"], {"owner_input": chain["owner_res"]})
    with pytest.raises(RecoveryProtocolError, match="requires 'attestation'"):
        validate_recovery_artifact_context(
            chain["auth_res"], {"owner_input": chain["owner_res"], "pair": chain["pair_res"]}
        )

    # Authorization B field mismatch
    bad_auth_b = {**chain["auth_doc"], "installation_id": "00000000-0000-4000-8000-000000000000"}
    with pytest.raises(
        RecoveryProtocolError, match="authorization B field 'installation_id' does not match pair"
    ):
        validate_recovery_artifact_context(
            bad_auth_b,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization pair_sha256 mismatch
    bad_auth_psha = {**chain["auth_doc"], "pair_sha256": "0" * 64}
    with pytest.raises(RecoveryProtocolError, match="authorization pair_sha256 does not match"):
        validate_recovery_artifact_context(
            bad_auth_psha,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization attestation_sha256 mismatch
    bad_auth_asha = {**chain["auth_doc"], "attestation_sha256": "0" * 64}
    with pytest.raises(
        RecoveryProtocolError, match="authorization attestation_sha256 does not match"
    ):
        validate_recovery_artifact_context(
            bad_auth_asha,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization deadline not inherited
    bad_auth_exp = {**chain["auth_doc"], "expires_at_ms": chain["pair_doc"]["expires_at_ms"] + 100}
    with pytest.raises(
        RecoveryProtocolError, match="authorization must inherit exact pair expires_at_ms deadline"
    ):
        validate_recovery_artifact_context(
            bad_auth_exp,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization deadline expired
    with pytest.raises(RecoveryProtocolError, match="first publication deadline has expired"):
        validate_recovery_artifact_context(
            chain["auth_res"],
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
                "now_ms": chain["auth_doc"]["expires_at_ms"] + 10,
            },
        )

    # Authorization old_assignments does not match attested active assignments
    bad_auth_old = {**chain["auth_doc"], "old_assignments": [make_test_p(fence=99)]}
    with pytest.raises(RecoveryProtocolError, match="old_assignments must exactly match"):
        validate_recovery_artifact_context(
            bad_auth_old,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization historical_seals does not match attested historical seals
    bad_auth_seals = {**chain["auth_doc"], "historical_seals": []}
    with pytest.raises(RecoveryProtocolError, match="historical_seals must exactly match"):
        validate_recovery_artifact_context(
            bad_auth_seals,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization new_assignments scopes mismatch
    bad_auth_new_sc = {
        **chain["auth_doc"],
        "new_assignments": [
            make_test_p(
                label_val="hum", generation_id="11111111-1111-4111-8111-111111111111", fence=10
            )
        ],
    }
    with pytest.raises(
        RecoveryProtocolError, match="new_assignments scopes must match approved owner scopes"
    ):
        validate_recovery_artifact_context(
            bad_auth_new_sc,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization new_assignment config_revision mismatch
    bad_auth_new_cfg = {
        **chain["auth_doc"],
        "new_assignments": [
            {
                **chain["new_p"],
                "config_revision": {**chain["new_p"]["config_revision"], "id": "other"},
            }
        ],
    }
    with pytest.raises(RecoveryProtocolError, match="config revision differs from approved Q"):
        validate_recovery_artifact_context(
            bad_auth_new_cfg,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization new_assignment calibration_revision mismatch
    bad_auth_new_cal = {
        **chain["auth_doc"],
        "new_assignments": [
            {
                **chain["new_p"],
                "calibration_revision": {**chain["new_p"]["calibration_revision"], "id": "other"},
            }
        ],
    }
    with pytest.raises(RecoveryProtocolError, match="calibration revision differs from approved Q"):
        validate_recovery_artifact_context(
            bad_auth_new_cal,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization new_assignment generation_id reuses old generation ID
    bad_auth_reused_gen = {
        **chain["auth_doc"],
        "new_assignments": [
            {**chain["new_p"], "generation_id": "55555555-5555-4555-8555-555555555555"}
        ],
    }
    with pytest.raises(RecoveryProtocolError, match="must be completely fresh"):
        validate_recovery_artifact_context(
            bad_auth_reused_gen,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization fence <= archived max fence (6 in Q)
    bad_auth_fence_arch = {**chain["auth_doc"], "new_assignments": [{**chain["new_p"], "fence": 6}]}
    with pytest.raises(RecoveryProtocolError, match="must exceed archived fence"):
        validate_recovery_artifact_context(
            bad_auth_fence_arch,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )

    # Authorization fence <= attested max fence (7)
    bad_auth_fence_att = {**chain["auth_doc"], "new_assignments": [{**chain["new_p"], "fence": 7}]}
    with pytest.raises(RecoveryProtocolError, match="must exceed attested max fence"):
        validate_recovery_artifact_context(
            bad_auth_fence_att,
            {
                "owner_input": chain["owner_res"],
                "pair": chain["pair_res"],
                "attestation": chain["att_res"],
            },
        )
