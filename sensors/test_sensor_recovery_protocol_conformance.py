"""Conformance, synthetic golden vector, and profile verification tests for BW-07 recovery protocol."""

from __future__ import annotations

import hashlib
import hmac

from sensors import sensor_recovery_protocol as facade
from sensors.sensor_assignment_v3 import inner_signature
from sensors.sensor_recovery_protocol import (
    PAIR_EXPIRY_MS,
    CanonicalResult,
    EnvelopeResult,
    canonical_owner_input,
    canonical_recovery_artifact,
    recovery_switch_digests,
    sign_recovery_envelope,
    validate_p,
    verify_recovery_envelope,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_FRESH_CREDENTIAL_ID,
    TEST_KEY,
    TEST_NODE_ID,
    TEST_OPERATION_ID,
    make_b_fields,
    make_test_owner_input,
    make_test_p,
    make_test_q,
    make_test_r,
    make_valid_pair_doc,
)


def test_synthetic_common_vectors_golden():
    owner_doc = make_test_owner_input()
    owner_res = canonical_owner_input(owner_doc)
    assert isinstance(owner_res, CanonicalResult)
    assert not owner_res.raw.endswith(b"\n")
    assert owner_res.sha256 == "a7164686cf42c23f2acf1f73bc2e301fe1ea8fb2e84540d8cbdadbacb905b7f3"

    owner_sha = owner_res.sha256
    b_fields = make_b_fields(owner_sha)

    # 1. Pair artifact
    pair_doc = make_valid_pair_doc(owner_sha)
    pair_res = canonical_recovery_artifact(pair_doc)
    assert pair_res.raw.endswith(b"\n")
    assert pair_res.sha256 == "5090bde4ee9444c1f5ead8772a7e0c453229995d39901ab14ece7887b3d7c660"

    # Verify independent manual LP framing matches
    lp_manual = (
        len("bw07-recovery-pair-v1").to_bytes(8, "big")
        + b"bw07-recovery-pair-v1"
        + len(TEST_OPERATION_ID).to_bytes(8, "big")
        + TEST_OPERATION_ID.encode("ascii")
        + len(TEST_FRESH_CREDENTIAL_ID).to_bytes(8, "big")
        + TEST_FRESH_CREDENTIAL_ID.encode("ascii")
        + len(pair_res.sha256).to_bytes(8, "big")
        + pair_res.sha256.encode("ascii")
    )
    sig_manual = hmac.new(TEST_KEY, lp_manual, hashlib.sha256).hexdigest()
    assert sig_manual == "b750cb5434f5660fc564174edec7d0496a15214016500bc71c556a745600876c"

    sig_inner = inner_signature(
        TEST_KEY,
        "bw07-recovery-pair-v1",
        TEST_OPERATION_ID,
        TEST_FRESH_CREDENTIAL_ID,
        pair_res.sha256,
    )
    assert sig_manual == sig_inner

    pair_env = sign_recovery_envelope(pair_res, TEST_KEY)
    assert isinstance(pair_env, EnvelopeResult)
    assert pair_env.signature == sig_manual

    verified_pair = verify_recovery_envelope(pair_env.raw, TEST_KEY, expected_b=b_fields)
    assert verified_pair.signature == sig_manual
    assert verified_pair.artifact_payload["state"] == "prepared"

    # 2. Attestation
    old_p = make_test_p(fence=7)
    att_doc = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": pair_res.sha256,
        "challenge_nonce": "1" * 64,
        "active_assignments": [{"pointer": old_p, "counter_at_attestation": 0}],
        "historical_seals": [{"pointer": old_p, "final_sequence": 7}],
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 100,
    }
    att_res = canonical_recovery_artifact(att_doc)
    assert att_res.sha256 == "b85a2e0376d8c55d8a7daf3cae673457e1cc4ee3035340198ba153dddd32d007"

    att_env = sign_recovery_envelope(att_res, TEST_KEY)
    assert att_env.signature == "99aede305c11f78cf1c5e8e1989b48e74ae598fc4009466b78380b4eb59d341f"

    # 3. Authorization
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    auth_doc = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": "4" * 64,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "issued_at_ms": 1700000000000,
        "expires_at_ms": 1700000000000 + PAIR_EXPIRY_MS,
        "old_assignments": [old_p],
        "new_assignments": [new_p],
        "historical_seals": [{"pointer": old_p, "final_sequence": 7}],
    }
    auth_res = canonical_recovery_artifact(auth_doc)
    assert auth_res.sha256 == "8b3f1fe59f384ce2dd7342dd98ffba32d815db9e0794cf91ffb537a646752785"

    auth_env = sign_recovery_envelope(auth_res, TEST_KEY)
    assert auth_env.signature == "947a707e88ae833cd3f75d14210f5729c6e39460dbbb4d780657664038a02469"

    # 4. Switch digests
    sw_digests = recovery_switch_digests(
        b=b_fields,
        node_id=TEST_NODE_ID,
        new_assignments=[new_p],
        pair_sha256=pair_res.sha256,
        authorization_sha256=auth_res.sha256,
        old_seals=[{"pointer": old_p, "final_sequence": 7}],
        local_sample_high_water=100,
    )
    assert sw_digests.active_map_sha256 == "6898fba210b2cdb4b11384319eef35e752f28c449cc3794e42be6f4fbe873411"
    assert (
        sw_digests.transport_binding_sha256
        == "c90f357f0063a54522e34a26819369b0d221b4edea2c05cb0f6d5ac0f346f1a3"
    )
    assert sw_digests.switch_record_sha256 == "34a79eef3d113415158e618fed80cc51ead2fec20242c8647d5e774ff5c9d268"

    # 5. Activation receipt
    receipt_doc = {
        "contract_version": "bw07-recovery-activation-receipt-v1",
        **b_fields,
        "state": "switched",
        "nonce": "5" * 64,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "authorization_sha256": auth_res.sha256,
        "old_seals": [{"pointer": old_p, "final_sequence": 7}],
        "new_assignments": [new_p],
        "active_map_sha256": sw_digests.active_map_sha256,
        "transport_binding_sha256": sw_digests.transport_binding_sha256,
        "local_sample_high_water": 100,
        "switch_record_sha256": sw_digests.switch_record_sha256,
    }
    receipt_res = canonical_recovery_artifact(receipt_doc)
    assert receipt_res.sha256 == "d75bb9dddf2e9576478c7ca58f83adce7cd37ef13c5585bc05e264c0b8374b56"

    receipt_env = sign_recovery_envelope(receipt_res, TEST_KEY)
    assert receipt_env.signature == "4f014ac2ca2397cf453580a7fe4e323d643e6e09cf5173f19387d9457192d19e"


def test_profile_positive_strict_and_legacy():
    # Strict profile pointer
    p_strict = make_test_p(profile="strict")
    assert validate_p(p_strict, is_historical=False) == p_strict

    # Admitted legacy profile pointer
    p_legacy = make_test_p(profile="legacy")
    assert validate_p(p_legacy, is_historical=False) == p_legacy

    # Historical pointer with arbitrary payload bytes and size > 512 bytes
    large_payload = b"historical-data-bytes" * 50
    large_r = {
        "id": "cfg-hist",
        "sha256": hashlib.sha256(large_payload).hexdigest(),
        "payload_hex": large_payload.hex(),
    }
    p_hist = {
        **p_strict,
        "config_revision": large_r,
    }
    assert validate_p(p_hist, is_historical=True) == p_hist


def test_facade_exports_complete():
    # Verify that all attributes listed in __all__ exist on the facade module
    for attr in facade.__all__:
        assert hasattr(facade, attr), f"Facade missing declared export '{attr}'"
