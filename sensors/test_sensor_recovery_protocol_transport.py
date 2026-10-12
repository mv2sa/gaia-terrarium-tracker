"""Transport envelopes, switch digest generation, replay wire bindings, and trust verification tests for BW-07 recovery protocol."""

from __future__ import annotations

import hashlib
import json

import pytest

from sensors.sensor_recovery_protocol import (
    PAIR_EXPIRY_MS,
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
    SwitchDigestsResult,
    canonical_recovery_artifact,
    check_first_publication_expiry,
    recovery_switch_digests,
    sign_recovery_envelope,
    validate_challenge_nonce,
    validate_control_retry,
    validate_cursor_transition,
    validate_replay_request_headers,
    validate_replay_wire_bindings,
    verify_recovery_envelope,
    verify_recovery_trust,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_ENDPOINT,
    TEST_FRESH_CREDENTIAL_ID,
    TEST_KEY,
    TEST_NODE_ID,
    make_b_fields,
    make_test_p,
    make_valid_pair_doc,
)


def test_recovery_switch_digests():
    b_fields = make_b_fields("c" * 64)
    new_p = make_test_p(fence=8, generation_id="44444444-4444-4444-8444-444444444444")
    old_p = make_test_p(fence=7)

    res = recovery_switch_digests(
        b=b_fields,
        node_id=TEST_NODE_ID,
        new_assignments=[new_p],
        pair_sha256="1" * 64,
        authorization_sha256="2" * 64,
        old_seals=[{"pointer": old_p, "final_sequence": 7}],
        local_sample_high_water=50,
    )
    assert isinstance(res, SwitchDigestsResult)
    assert len(res.active_map_sha256) == 64
    assert len(res.transport_binding_sha256) == 64
    assert len(res.switch_record_sha256) == 64

    # Verify no LF in raw docs
    assert not res.active_map.raw.endswith(b"\n")
    assert not res.transport_binding.raw.endswith(b"\n")
    assert not res.switch_record.raw.endswith(b"\n")

    # Mismatched active_map_sha256
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
            active_map_sha256="0" * 64,
        )

    # Mismatched transport_binding_sha256
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
            transport_binding_sha256="0" * 64,
        )

    # Unsorted new_assignments in switch digests
    new_a = make_test_p("terra", "temp", channel=0, producer_id="p-1", generation_id="44444444-4444-4444-8444-444444444444")
    new_b = make_test_p("terra", "humidity", channel=1, producer_id="p-2", generation_id="55555555-5555-4555-8555-555555555555")
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_a, new_b],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # Unsorted old_seals in switch digests
    p_s1 = make_test_p("terra", "temp", producer_id="p-a", generation_id="g-1")
    p_s2 = make_test_p("terra", "temp", producer_id="p-b", generation_id="g-2")
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
            old_seals=[
                {"pointer": p_s2, "final_sequence": 2},
                {"pointer": p_s1, "final_sequence": 1},
            ],
            local_sample_high_water=0,
        )

    # new_assignments not list
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments="not-list",
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # duplicate scope in new_assignments
    new1 = make_test_p(
        "terra", "temp", channel=0, producer_id="p-1", generation_id="44444444-4444-4444-8444-444444444444"
    )
    new2 = make_test_p(
        "terra", "temp", channel=1, producer_id="p-2", generation_id="55555555-5555-4555-8555-555555555555"
    )
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new1, new2],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # duplicate producer/generation in new_assignments
    dup_pg_1 = make_test_p(
        "terra", "hum", channel=1, producer_id="p-dup", generation_id="44444444-4444-4444-8444-444444444444"
    )
    dup_pg_2 = make_test_p(
        "terra", "temp", channel=0, producer_id="p-dup", generation_id="44444444-4444-4444-8444-444444444444"
    )
    with pytest.raises(RecoveryProtocolError, match="duplicate producer/generation in new_assignments"):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=sorted([dup_pg_1, dup_pg_2], key=lambda p: (p["terrarium_id"], p["label"])),
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # duplicate physical channel in new_assignments (different scope)
    dup_ch_1 = make_test_p(
        "terra", "hum", channel=0, producer_id="p-a", generation_id="44444444-4444-4444-8444-444444444444"
    )
    dup_ch_2 = make_test_p(
        "terra", "temp", channel=0, producer_id="p-b", generation_id="55555555-5555-4555-8555-555555555555"
    )
    with pytest.raises(RecoveryProtocolError, match="duplicate physical channel 0 in new_assignments"):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=sorted([dup_ch_1, dup_ch_2], key=lambda p: (p["terrarium_id"], p["label"])),
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # old_seals not list
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
            old_seals="not-list",
        )

    # duplicate (prod, gen) in old_seals
    seal1 = {"pointer": old_p, "final_sequence": 1}
    seal2 = {"pointer": old_p, "final_sequence": 2}
    with pytest.raises(RecoveryProtocolError):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[new_p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
            old_seals=[seal1, seal2],
            local_sample_high_water=0,
        )


def test_envelope_signing_and_verification():
    b_fields = make_b_fields("c" * 64)
    pair = make_valid_pair_doc("c" * 64)
    res = canonical_recovery_artifact(pair)

    # Sign from CanonicalResult
    env1 = sign_recovery_envelope(res, TEST_KEY)
    # Sign from bytes
    env2 = sign_recovery_envelope(res.raw, TEST_KEY)
    # Sign from str
    env3 = sign_recovery_envelope(res.raw.decode("utf-8"), TEST_KEY)
    # Sign from dict
    env4 = sign_recovery_envelope(pair, TEST_KEY)

    assert env1.signature == env2.signature == env3.signature == env4.signature
    assert isinstance(env1, EnvelopeResult)
    assert env1.raw == env1.bytes
    assert env1.sha256 == env1.digest

    # Verify requiring full expected B context
    v1 = verify_recovery_envelope(env1.raw, TEST_KEY, expected_b=b_fields)
    assert v1.signature == env1.signature

    # Verify from str
    v2 = verify_recovery_envelope(env1.raw.decode("utf-8"), TEST_KEY, expected_b=b_fields)
    assert v2.signature == env1.signature

    # Verify from dict
    v3 = verify_recovery_envelope(env1.value, TEST_KEY, expected_b=b_fields)
    assert v3.signature == env1.signature

    # Missing expected B always fails; there is no signature-only verification mode.
    with pytest.raises(RecoveryProtocolError, match="requires full expected_b context binding"):
        verify_recovery_envelope(env1.raw, TEST_KEY)

    with pytest.raises(RecoveryProtocolError, match="requires full expected_b context binding"):
        verify_recovery_envelope(env1.raw, TEST_KEY, opts={"allow_untrusted_signature_only": True})
    with pytest.raises(TypeError):
        verify_recovery_envelope(env1.raw, TEST_KEY, allow_untrusted_signature_only=True)

    # Incomplete or mismatched expected_b fails trust check
    with pytest.raises(RecoveryProtocolError, match="expected_b must contain exactly the 10 B keys"):
        verify_recovery_envelope(env1.raw, TEST_KEY, expected_b={"recovery_id": "a" * 32})

    mismatched_b = {**b_fields, "endpoint": "https://other.invalid"}
    with pytest.raises(RecoveryProtocolError, match="recovery trust verification failed: B key 'endpoint' mismatch"):
        verify_recovery_envelope(env1.raw, TEST_KEY, expected_b=mismatched_b)

    # Dedicated verify_recovery_trust function
    assert verify_recovery_trust(v1, b_fields, expected_credential_id=TEST_FRESH_CREDENTIAL_ID) is True
    assert verify_recovery_trust(v1.artifact_payload, b_fields) is True

    with pytest.raises(RecoveryProtocolError, match="fresh_credential_id mismatch"):
        verify_recovery_trust(v1, b_fields, expected_credential_id="wrong-cred")
    with pytest.raises(RecoveryProtocolError, match="expected_b must be a dictionary"):
        verify_recovery_trust(v1, "not-dict")

    # Invalid key length
    with pytest.raises(RecoveryProtocolError):
        sign_recovery_envelope(res, b"short-key")
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(env1.raw, b"short-key")

    # Invalid input type
    with pytest.raises(RecoveryProtocolError):
        sign_recovery_envelope(123, TEST_KEY)
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(123, TEST_KEY)

    # Pinned credential ID mismatch
    with pytest.raises(RecoveryProtocolError):
        sign_recovery_envelope(res, TEST_KEY, opts={"pinned_credential_id": "other-cred"})
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(env1.raw, TEST_KEY, opts={"pinned_credential_id": "other-cred"}, expected_b=b_fields)

    # Tampered signature
    tampered_env = dict(env1.value)
    tampered_env["signature"] = "0" * 64
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(tampered_env, TEST_KEY, expected_b=b_fields)

    # Tampered payload bytes
    tampered_payload_env = dict(env1.value)
    tampered_payload_env["artifact"] = tampered_payload_env["artifact"].replace("1700000000000", "1700000000001")
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(tampered_payload_env, TEST_KEY, expected_b=b_fields)

    # Envelope keys invalid
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope({**env1.value, "extra": 1}, TEST_KEY)

    # Credential ID mismatch between envelope and artifact
    tampered_cred_env = dict(env1.value)
    tampered_cred_env["signing_credential_id"] = "different-cred"
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(tampered_cred_env, TEST_KEY, expected_b=b_fields)

    # Double LF in artifact inside envelope
    with pytest.raises(RecoveryProtocolError):
        verify_recovery_envelope(
            {**env1.value, "artifact": env1.value["artifact"] + "\n"}, TEST_KEY, expected_b=b_fields
        )

    # Pinned credential ID matching
    env_pinned = sign_recovery_envelope(
        res, TEST_KEY, opts={"pinned_credential_id": TEST_FRESH_CREDENTIAL_ID}
    )
    assert env_pinned.signature == env1.signature

    v_pinned = verify_recovery_envelope(
        env1.raw, TEST_KEY, opts={"pinned_credential_id": TEST_FRESH_CREDENTIAL_ID}, expected_b=b_fields
    )
    assert v_pinned.signature == env1.signature


def test_check_first_publication_expiry():
    issued = 1000
    expires = issued + PAIR_EXPIRY_MS
    assert check_first_publication_expiry(issued, expires, issued + 100) is True

    # At or after deadline
    with pytest.raises(RecoveryProtocolError):
        check_first_publication_expiry(issued, expires, expires)
    with pytest.raises(RecoveryProtocolError):
        check_first_publication_expiry(issued, expires, expires + 1)

    # Invalid deadline calculation
    with pytest.raises(RecoveryProtocolError):
        check_first_publication_expiry(issued, issued + 500, issued + 100)


def test_validate_control_retry():
    data = b"identical bytes"
    assert validate_control_retry(data, data) is True

    with pytest.raises(RecoveryProtocolError):
        validate_control_retry(b"original", b"diverged")
    with pytest.raises(RecoveryProtocolError):
        validate_control_retry("not bytes", b"bytes")


def test_validate_challenge_nonce():
    nonce = "a" * 64
    assert validate_challenge_nonce(nonce, nonce) is True

    with pytest.raises(RecoveryProtocolError):
        validate_challenge_nonce(nonce, "b" * 64)
    with pytest.raises(RecoveryProtocolError):
        validate_challenge_nonce("bad", nonce)


def test_validate_replay_request_headers():
    sent_at_ms = 1700000000500
    expected_ts = 1700000000
    nonce = "f" * 64
    w = b"request-envelope-bytes-w"
    sha_w = hashlib.sha256(w).hexdigest()
    headers = {
        "X-TT-Nonce": nonce,
        "X-TT-Timestamp": str(expected_ts),
        "X-TT-Body-SHA256": sha_w,
    }

    assert validate_replay_request_headers(
        sent_at_ms, nonce, headers, server_now_ms=sent_at_ms, request_envelope_bytes=w
    ) is True

    # Headers not dict
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, "not dict", server_now_ms=sent_at_ms, request_envelope_bytes=w)

    # Actual transmitted W is required and bound through the body-SHA header
    with pytest.raises(RecoveryProtocolError, match="W is required"):
        validate_replay_request_headers(sent_at_ms, nonce, headers, server_now_ms=sent_at_ms)
    no_body_sha = {k: v for k, v in headers.items() if k != "X-TT-Body-SHA256"}
    with pytest.raises(RecoveryProtocolError, match="missing X-TT-Body-SHA256"):
        validate_replay_request_headers(sent_at_ms, nonce, no_body_sha, server_now_ms=sent_at_ms, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError, match="must be exactly 64 lowercase hex"):
        validate_replay_request_headers(sent_at_ms, nonce, {**headers, "X-TT-Body-SHA256": "XYZ"}, server_now_ms=sent_at_ms, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError, match="does not match SHA256"):
        validate_replay_request_headers(sent_at_ms, nonce, {**headers, "X-TT-Body-SHA256": "0" * 64}, server_now_ms=sent_at_ms, request_envelope_bytes=w)

    # Missing / mismatch nonce
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, {"X-TT-Timestamp": str(expected_ts), "X-TT-Body-SHA256": sha_w}, server_now_ms=sent_at_ms, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, {**headers, "X-TT-Nonce": "0" * 64}, server_now_ms=sent_at_ms, request_envelope_bytes=w)

    # Missing / mismatch timestamp
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, {"X-TT-Nonce": nonce, "X-TT-Body-SHA256": sha_w}, server_now_ms=sent_at_ms, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, {**headers, "X-TT-Timestamp": "not-int"}, server_now_ms=sent_at_ms, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, {**headers, "X-TT-Timestamp": str(expected_ts + 1)}, server_now_ms=sent_at_ms, request_envelope_bytes=w)

    # Outside freshness window
    server_stale = (expected_ts + 31) * 1000
    with pytest.raises(RecoveryProtocolError):
        validate_replay_request_headers(sent_at_ms, nonce, headers, server_now_ms=server_stale, window_sec=30, request_envelope_bytes=w)

    # Window cannot exceed the frozen 30 seconds (and must be a nonnegative integer)
    with pytest.raises(RecoveryProtocolError, match="cannot exceed the frozen 30-second"):
        validate_replay_request_headers(sent_at_ms, nonce, headers, server_now_ms=sent_at_ms, window_sec=31, request_envelope_bytes=w)
    with pytest.raises(RecoveryProtocolError, match="window_sec must be a safe nonnegative integer"):
        validate_replay_request_headers(sent_at_ms, nonce, headers, server_now_ms=sent_at_ms, window_sec=-1, request_envelope_bytes=w)  # type: ignore


def test_validate_cursor_transition():
    assert validate_cursor_transition(0, 10, 10) is True

    # no empty-batch advancement: cursor_after must be strictly greater than cursor_before
    with pytest.raises(RecoveryProtocolError, match="strictly greater than cursor_before"):
        validate_cursor_transition(10, 10, 10)

    # cursor_after != last_submitted_starting_sequence
    with pytest.raises(RecoveryProtocolError):
        validate_cursor_transition(0, 11, 10)

    # cursor moved backwards
    with pytest.raises(RecoveryProtocolError):
        validate_cursor_transition(15, 10, 10)


def test_validate_replay_wire_bindings():
    v = b"batch-v"
    w = b"request-envelope-w"
    a = b"ack-a"
    z = b"response-envelope-z"

    sha_v = hashlib.sha256(v).hexdigest()
    sha_w = hashlib.sha256(w).hexdigest()
    sha_a = hashlib.sha256(a).hexdigest()
    sha_z = hashlib.sha256(z).hexdigest()

    req_hdrs = {"X-TT-Body-SHA256": sha_w}
    resp_hdrs = {"X-TT-ACK-Body-SHA256": sha_a}
    rec_ack = {"request_sha256": sha_w, "batch_body_sha256": sha_v}
    inner_ack = {"request_body_sha256": sha_w}

    edge_b = make_b_fields("c" * 64)
    complete_pending = dict(
        pending_receipt_sha256="a" * 64,
        pending_nonce="b" * 64,
        pending_cursor_before=0,
        pending_cursor_after=10,
        pending_batch_id="batch-1",
        pending_generation_id="gen-1",
        pending_fence=5,
        pending_final_sequence=15,
        pending_b=edge_b,
    )
    complete_rec_ack = {
        **rec_ack,
        **edge_b,
        "receipt_sha256": "a" * 64,
        "nonce": "b" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_id": "batch-1",
    }
    complete_inner_ack = {
        **inner_ack,
        "generation_id": "gen-1",
        "fence": 5,
        "committed_through_sequence": 20,
    }

    assert (
        validate_replay_wire_bindings(
            v,
            w,
            a,
            z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )
        is True
    )

    # Calling without mandatory headers/payloads raises TypeError
    with pytest.raises(TypeError):
        validate_replay_wire_bindings(v, w, a, z)

    # Not all bytes
    with pytest.raises(RecoveryProtocolError, match="V, W, A, Z must all be bytes"):
        validate_replay_wire_bindings(
            "v",
            w,
            a,
            z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Missing mandatory headers/payloads
    with pytest.raises(RecoveryProtocolError, match="request_headers is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=None,  # type: ignore
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )
    with pytest.raises(RecoveryProtocolError, match="response_headers is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=None,  # type: ignore
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )
    with pytest.raises(RecoveryProtocolError, match="recovery_ack_payload is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=None,  # type: ignore
            inner_ack_payload=inner_ack,
        )
    with pytest.raises(RecoveryProtocolError, match="inner_ack_payload is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload=None,  # type: ignore
        )

    # Duplicate case headers reject
    dup_req_hdrs = {"X-TT-Body-SHA256": sha_w, "x-tt-body-sha256": sha_w}
    with pytest.raises(RecoveryProtocolError, match="duplicate header with different case"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=dup_req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Wrong request body SHA
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers={"X-TT-Body-SHA256": "0" * 64},
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Response header matched Z instead of A
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers={"X-TT-ACK-Body-SHA256": sha_z},
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Response header wrong hash
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers={"X-TT-ACK-Body-SHA256": "0" * 64},
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Missing response header X-TT-ACK-Body-SHA256
    with pytest.raises(RecoveryProtocolError, match="response X-TT-ACK-Body-SHA256 is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers={"other": "hdr"},
            recovery_ack_payload=rec_ack,
            inner_ack_payload=inner_ack,
        )

    # Recovery ACK wrong request_sha256
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload={"request_sha256": "0" * 64, "batch_body_sha256": sha_v},
            inner_ack_payload=inner_ack,
        )

    # Recovery ACK wrong batch_body_sha256
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload={"request_sha256": sha_w, "batch_body_sha256": "0" * 64},
            inner_ack_payload=inner_ack,
        )

    # Inner ACK wrong request_body_sha256
    with pytest.raises(RecoveryProtocolError):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack,
            inner_ack_payload={"request_body_sha256": "0" * 64},
        )

    # Pending context validations (mandatory, complete, gap-aware)
    assert (
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
            shared_v1_verified=True,
        )
        is True
    )

    # Missing / non-boolean shared verification and missing pending fields reject
    with pytest.raises(RecoveryProtocolError, match="shared_v1_verified must be a boolean"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack, inner_ack_payload=complete_inner_ack,
            **complete_pending, shared_v1_verified="true",  # type: ignore
        )
    with pytest.raises(RecoveryProtocolError, match="pending_batch_id is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack, inner_ack_payload=complete_inner_ack,
            **{**complete_pending, "pending_batch_id": None},
        )
    with pytest.raises(RecoveryProtocolError, match="inner_ack_payload generation_id is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack, inner_ack_payload=inner_ack,
            **complete_pending,
        )
    with pytest.raises(RecoveryProtocolError, match="inner_ack_payload fence is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload={**complete_inner_ack, "fence": None},
            **complete_pending,
        )
    with pytest.raises(RecoveryProtocolError, match="inner_ack_payload committed_through_sequence is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload={**complete_inner_ack, "committed_through_sequence": None},
            **complete_pending,
        )
    with pytest.raises(RecoveryProtocolError, match="pending_b current attempt binding is required"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack, inner_ack_payload=complete_inner_ack,
            **{**complete_pending, "pending_b": None},
        )
    with pytest.raises(RecoveryProtocolError, match="recovery ACK binding field 'node_id' does not match pending current attempt B"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "node_id": "other-node"},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    # Mismatched pending context failures
    with pytest.raises(RecoveryProtocolError, match="receipt_sha256 does not match pending"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "receipt_sha256": "0" * 64},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="nonce does not match pending"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "nonce": "0" * 64},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="cursor_before does not match pending"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "cursor_before": 5},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="cursor_after does not match pending"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "cursor_after": 5},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="batch_id does not match pending"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload={**complete_rec_ack, "batch_id": "other"},
            inner_ack_payload=complete_inner_ack,
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="inner v1 ACK generation_id does not match"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload={**complete_inner_ack, "generation_id": "other"},
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="inner v1 ACK fence does not match"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload={**complete_inner_ack, "fence": 99},
            **complete_pending,
        )

    with pytest.raises(RecoveryProtocolError, match="inner v1 ACK committed_through_sequence does not cover"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=complete_rec_ack,
            inner_ack_payload={**complete_inner_ack, "committed_through_sequence": 10},
            **complete_pending,
        )

    # Wire bindings size bounds
    with pytest.raises(RecoveryProtocolError, match="V bytes exceeds"):
        validate_replay_wire_bindings(
            b"0" * (1024 * 1024 + 1), w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )

    # V batch events exceeding 256
    huge_events_v = json.dumps({"events": list(range(257))}).encode("utf-8")
    with pytest.raises(RecoveryProtocolError, match="V batch events exceeds 256"):
        validate_replay_wire_bindings(
            huge_events_v, w, a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )

    with pytest.raises(RecoveryProtocolError, match="W bytes exceeds"):
        validate_replay_wire_bindings(
            v, b"0" * (2 * 1024 * 1024 + 16 * 1024 + 1), a, z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )

    with pytest.raises(RecoveryProtocolError, match="A bytes exceeds"):
        validate_replay_wire_bindings(
            v, w, b"0" * (4096 + 1), z,
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )

    with pytest.raises(RecoveryProtocolError, match="Z bytes exceeds"):
        validate_replay_wire_bindings(
            v, w, a, b"0" * (16 * 1024 + 1),
            request_headers=req_hdrs, response_headers=resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )

    # Duplicate case headers in response_headers
    dup_resp_hdrs = {"X-TT-ACK-Body-SHA256": sha_a, "x-tt-ack-body-sha256": sha_a}
    with pytest.raises(RecoveryProtocolError, match="duplicate header with different case"):
        validate_replay_wire_bindings(
            v, w, a, z,
            request_headers=req_hdrs, response_headers=dup_resp_hdrs,
            recovery_ack_payload=rec_ack, inner_ack_payload=inner_ack,
        )


def test_transport_additional_edge_coverage():
    b_fields = make_b_fields("c" * 64)
    p = make_test_p()

    # recovery_switch_digests node_id override mismatch
    with pytest.raises(RecoveryProtocolError, match="node_id override must equal B.node_id"):
        recovery_switch_digests(
            b=b_fields,
            node_id="other-node",
            new_assignments=[p],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # recovery_switch_digests empty new_assignments
    with pytest.raises(RecoveryProtocolError, match="new_assignments cannot be empty"):
        recovery_switch_digests(
            b=b_fields,
            node_id=TEST_NODE_ID,
            new_assignments=[],
            pair_sha256="1" * 64,
            authorization_sha256="2" * 64,
        )

    # sign_recovery_envelope untrusted CanonicalResult wrapper
    pair_res = canonical_recovery_artifact(make_valid_pair_doc("c" * 64))
    tampered_can = CanonicalResult(value=pair_res.value, raw=pair_res.raw, sha256="0" * 64)
    with pytest.raises(RecoveryProtocolError, match="untrusted CanonicalResult wrapper inconsistency"):
        sign_recovery_envelope(tampered_can, TEST_KEY)

    # verify_recovery_envelope quota exceeded
    # Historical payload of 524,080 bytes produces 1,048,160 hex characters,
    # giving an artifact of ~1,048,500 bytes (valid control artifact <= 1 MiB),
    # but the signing envelope adds ~180 bytes overhead, exceeding 1 MiB envelope quota.
    large_payload = b"k" * 523142
    large_hist_r = {
        "id": "cfg-hist",
        "sha256": hashlib.sha256(large_payload).hexdigest(),
        "payload_hex": large_payload.hex(),
    }
    large_hist_p = {
        **make_test_p(fence=5, generation_id="g-hist-large"),
        "config_revision": large_hist_r,
    }
    large_att = {
        "contract_version": "bw07-recovery-attestation-v1",
        **b_fields,
        "state": "attested",
        "nonce": "2" * 64,
        "pair_sha256": pair_res.sha256,
        "challenge_nonce": pair_res.value["nonce"],
        "active_assignments": [{"pointer": make_test_p(), "counter_at_attestation": 0}],
        "historical_seals": [{"pointer": large_hist_p, "final_sequence": 5}],
        "max_known_fences": [{"terrarium_id": "terra", "label": "temp", "max_known_fence": 7}],
        "local_sample_high_water": 100,
    }
    large_att_res = canonical_recovery_artifact(large_att)
    assert len(large_att_res.raw) <= 1024 * 1024

    with pytest.raises(RecoveryProtocolError, match="signed envelope exceeds quota"):
        sign_recovery_envelope(large_att_res, TEST_KEY)

    large_env_dict = {
        "artifact": large_att_res.raw.decode("utf-8"),
        "sha256": large_att_res.sha256,
        "signing_credential_id": b_fields["fresh_credential_id"],
        "signature": "0" * 64,
    }
    with pytest.raises(RecoveryProtocolError, match="envelope exceeds quota"):
        verify_recovery_envelope(large_env_dict, TEST_KEY, expected_b=b_fields)

    # validate_replay_wire_bindings branches 505 and 506
    w = b"request-envelope-w"
    a = b"ack-a"
    z = b"response-envelope-z"
    sha_w = hashlib.sha256(w).hexdigest()
    sha_a = hashlib.sha256(a).hexdigest()
    req_hdrs = {"X-TT-Body-SHA256": sha_w}
    resp_hdrs = {"X-TT-ACK-Body-SHA256": sha_a}
    rec_ack = {"request_sha256": sha_w, "batch_body_sha256": hashlib.sha256(b'{"no_events": 1}').hexdigest()}
    inner_ack = {"request_body_sha256": sha_w}
    edge_pending = dict(
        pending_receipt_sha256="a" * 64,
        pending_nonce="b" * 64,
        pending_cursor_before=0,
        pending_cursor_after=10,
        pending_batch_id="batch-1",
        pending_generation_id="gen-1",
        pending_fence=5,
        pending_final_sequence=15,
        pending_b=b_fields,
    )
    edge_rec_ack = {
        **rec_ack,
        **b_fields,
        "receipt_sha256": "a" * 64,
        "nonce": "b" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_id": "batch-1",
    }
    edge_inner_ack = {
        **inner_ack,
        "generation_id": "gen-1",
        "fence": 5,
        "committed_through_sequence": 20,
    }

    validate_replay_wire_bindings(
        b'{"no_events": 1}', w, a, z,
        request_headers=req_hdrs, response_headers=resp_hdrs,
        recovery_ack_payload=edge_rec_ack, inner_ack_payload=edge_inner_ack,
        **edge_pending,
    )
    validate_replay_wire_bindings(
        b'{"events": "not-list"}', w, a, z,
        request_headers=req_hdrs, response_headers=resp_hdrs,
        recovery_ack_payload={**edge_rec_ack, "batch_body_sha256": hashlib.sha256(b'{"events": "not-list"}').hexdigest()},
        inner_ack_payload=edge_inner_ack,
        **edge_pending,
    )
    validate_replay_wire_bindings(
        b'{"events": [1, 2]}', w, a, z,
        request_headers=req_hdrs, response_headers=resp_hdrs,
        recovery_ack_payload={**edge_rec_ack, "batch_body_sha256": hashlib.sha256(b'{"events": [1, 2]}').hexdigest()},
        inner_ack_payload=edge_inner_ack,
        **edge_pending,
    )

    # validate_replay_request_headers duplicate case headers
    sent_at_ms = 1700000000000
    nonce = "f" * 64
    dup_hdrs = {
        "X-TT-Nonce": nonce,
        "x-tt-nonce": nonce,
        "X-TT-Timestamp": str(sent_at_ms // 1000),
    }
    with pytest.raises(RecoveryProtocolError, match="duplicate header with different case"):
        validate_replay_request_headers(sent_at_ms, nonce, dup_hdrs, server_now_ms=sent_at_ms)



def test_validate_replay_wire_bindings_typed_and_isolation():
    v = b'{"events": [1]}'
    w = b"request-envelope-w-iso"
    a = b"ack-a-iso"
    z = b"response-envelope-z-iso"
    sha_w = hashlib.sha256(w).hexdigest()
    sha_a = hashlib.sha256(a).hexdigest()
    sha_v = hashlib.sha256(v).hexdigest()
    b_fields = make_b_fields("c" * 64)
    loopback_b = {**b_fields, "endpoint": "http://127.0.0.1:8443"}
    req_hdrs = {"X-TT-Body-SHA256": sha_w}
    resp_hdrs = {"X-TT-ACK-Body-SHA256": sha_a}
    inner_default = {
        "request_body_sha256": sha_w,
        "generation_id": "gen-1",
        "fence": 5,
        "committed_through_sequence": 20,
    }

    def run_with(**over):
        params = dict(
            pending_receipt_sha256="a" * 64,
            pending_nonce="b" * 64,
            pending_cursor_before=0,
            pending_cursor_after=10,
            pending_batch_id="batch-1",
            pending_generation_id="gen-1",
            pending_fence=5,
            pending_final_sequence=15,
            pending_b=b_fields,
        )
        inner = over.pop("_inner", inner_default)
        ack = over.pop(
            "_ack",
            {
                "request_sha256": sha_w,
                "batch_body_sha256": sha_v,
                **b_fields,
                "receipt_sha256": "a" * 64,
                "nonce": "b" * 64,
                "cursor_before": 0,
                "cursor_after": 10,
                "batch_id": "batch-1",
            },
        )
        params.update(over)
        return validate_replay_wire_bindings(
            v,
            w,
            a,
            z,
            request_headers=req_hdrs,
            response_headers=resp_hdrs,
            recovery_ack_payload=ack,
            inner_ack_payload=inner,
            **params,
        )

    # Non-safe/fraction/bool/negative pending counters reject on the authorizing path
    for bad in (float("nan"), float("inf"), 1.5, True, -1):
        with pytest.raises(RecoveryProtocolError):
            run_with(pending_final_sequence=bad)
        with pytest.raises(RecoveryProtocolError):
            run_with(pending_cursor_before=bad)
        with pytest.raises(RecoveryProtocolError):
            run_with(pending_fence=bad)
    with pytest.raises(RecoveryProtocolError):
        run_with(pending_nonce="not-hex")
    with pytest.raises(RecoveryProtocolError):
        run_with(pending_receipt_sha256="Z" * 64)
    with pytest.raises(RecoveryProtocolError):
        run_with(pending_b={**b_fields, "endpoint": "http://127.0.0.1:8443"})
    with pytest.raises(RecoveryProtocolError):
        run_with(_inner={"request_body_sha256": sha_w, "fence": 5, "committed_through_sequence": 20})
    with pytest.raises(RecoveryProtocolError):
        run_with(_inner={**inner_default, "fence": 0})
    with pytest.raises(RecoveryProtocolError):
        run_with(_inner={**inner_default, "committed_through_sequence": float("nan")})

    # Explicit isolation threads through the pending B schema
    ack_loopback = {
        "request_sha256": sha_w,
        "batch_body_sha256": sha_v,
        **loopback_b,
        "receipt_sha256": "a" * 64,
        "nonce": "b" * 64,
        "cursor_before": 0,
        "cursor_after": 10,
        "batch_id": "batch-1",
    }
    assert (
        run_with(_ack=ack_loopback, pending_b=loopback_b, isolated_loopback=True) is True
    )
    with pytest.raises(RecoveryProtocolError):
        run_with(_ack=ack_loopback, pending_b=loopback_b)
    with pytest.raises(RecoveryProtocolError):
        run_with(pending_b={**b_fields, "endpoint": "http://10.0.0.5:8443"}, isolated_loopback=True)
