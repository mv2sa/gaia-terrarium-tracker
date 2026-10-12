"""Focused tests for the shared pure v1 ACK codec."""

from __future__ import annotations

import hashlib
import hmac
import json

import pytest

from sensors.sensor_v1_transport import (
    ACK_BODY_MAX_BYTES,
    ACK_KEYS,
    ACK_PROTOCOL_VERSION,
    HostileAckError,
    PATH,
    RECOVERY_REPLAY_PATH,
    ack_signing_base,
    build_ack,
    serialize_ack,
    sign_ack_headers,
    sign_request_headers,
    verify_ack,
)


REQUEST = b'{"batch_id":"batch","events":[]}'
SIGNER_SECRET = b"active-secret"
SIGNER_ID = "active"
REQUEST_CREDENTIAL = "credential"
REQUEST_DIGEST = hashlib.sha256(REQUEST).hexdigest()


def ack(**overrides):
    values = dict(
        batch_id="batch",
        committed_through_sequence=7,
        fence=3,
        generation_id="generation",
        node_id="node",
        request_body_sha256=REQUEST_DIGEST,
        request_credential_id=REQUEST_CREDENTIAL,
        signing_credential_id=SIGNER_ID,
    )
    values.update(overrides)
    return build_ack(**values)


def response(acknowledgment, *, path=PATH, secret=SIGNER_SECRET):
    raw = serialize_ack(acknowledgment)
    headers = sign_ack_headers(acknowledgment, path=path, signer_secret=secret)
    return raw, headers


def verify(raw, headers, **overrides):
    params = dict(
        path=PATH,
        batch_id="batch",
        node_id="node",
        generation_id="generation",
        fence=3,
        request_credential_id=REQUEST_CREDENTIAL,
        signer_credential_id=SIGNER_ID,
        signer_secret=SIGNER_SECRET,
    )
    request = overrides.pop("request_bytes", REQUEST)
    params.update(overrides)
    return verify_ack(raw, headers, request, **params)


def test_ack_keys_are_exactly_the_frozen_nine_in_order():
    assert ACK_KEYS == (
        "batch_id",
        "committed_through_sequence",
        "fence",
        "generation_id",
        "node_id",
        "protocol_version",
        "request_body_sha256",
        "request_credential_id",
        "signing_credential_id",
    )
    assert "final_sequence" not in ACK_KEYS
    assert "events" not in ACK_KEYS
    assert tuple(ack()) == ACK_KEYS
    assert ack()["protocol_version"] == ACK_PROTOCOL_VERSION == "v1"


def test_serialize_is_compact_utf8_without_lf():
    raw = serialize_ack(ack())
    assert raw == json.dumps(ack(), separators=(",", ":")).encode("utf-8")
    assert not raw.endswith(b"\n")
    assert b" " not in raw


def test_signing_base_is_frozen_lf_terminated_order():
    base = ack_signing_base(ack()).decode("utf-8")
    fields = base.split("\n")
    assert fields[:4] == ["protocol_version:v1", "method:POST", f"path:{PATH}", "node_id:node"]
    assert fields[4:11] == [
        "batch_id:batch",
        "generation_id:generation",
        "fence:3",
        "request_credential_id:credential",
        "signing_credential_id:active",
        f"request_body_sha256:{REQUEST_DIGEST}",
        "committed_through_sequence:7",
    ]
    assert fields[11].startswith("body_sha256:")
    assert base.endswith("\n")


def test_round_trip_production_and_recovery_paths():
    for path in (PATH, RECOVERY_REPLAY_PATH):
        raw, headers = response(ack(), path=path)
        assert verify(raw, headers, path=path)["committed_through_sequence"] == 7
        produced = sign_ack_headers(ack(), path=path, signer_secret=SIGNER_SECRET)
        assert headers["X-TT-ACK-Signature"] == produced["X-TT-ACK-Signature"]


def test_gap_end_coverage_is_committed_through_sequence_not_generation_seal():
    # A gap marker starting at 7 and ending at 10 gives committed_through_sequence 10; a later
    # generation seal at 100 must never be substituted for batch coverage.
    raw, headers = response(ack(committed_through_sequence=10))
    verified = verify(raw, headers)
    assert verified["committed_through_sequence"] == 10
    assert "final_sequence" not in verified


@pytest.mark.parametrize(
    "mutation",
    [
        lambda h: h.update({"X-TT-ACK-Protocol-Version": "v2"}),
        lambda h: h.update({"X-TT-ACK-Body-SHA256": "0" * 64}),
    ],
)
def test_untrusted_envelope_mismatches_return_none(mutation):
    raw, headers = response(ack())
    mutation(headers)
    assert verify(raw, headers) is None


@pytest.mark.parametrize(
    "mutate",
    [
        lambda value: {**value, "extra": 1},
        lambda value: {k: v for k, v in value.items() if k != "committed_through_sequence"},
        lambda value: dict(reversed(list(value.items()))),
    ],
)
def test_noncanonical_or_wrong_key_bodies_return_none(mutate):
    value = mutate(ack())
    try:
        raw = serialize_ack(value)
    except ValueError:
        raw = json.dumps(value, separators=(",", ":")).encode("utf-8")
    headers = response(ack())[1]
    headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(raw).hexdigest()
    assert verify(raw, headers) is None


@pytest.mark.parametrize(
    "overrides",
    [
        {"batch_id": "other"},
        {"node_id": "other"},
        {"generation_id": "other"},
        {"fence": 4},
        {"request_credential_id": "other"},
    ],
)
def test_request_binding_mismatches_return_none(overrides):
    raw, headers = response(ack(**overrides))
    assert verify(raw, headers) is None


def test_request_body_digest_mismatch_returns_none():
    raw, headers = response(ack(request_body_sha256="0" * 64))
    assert verify(raw, headers) is None


def test_wrong_signer_and_signature_encoding_are_hostile():
    raw, headers = response(ack())
    headers["X-TT-ACK-Signing-Credential-Id"] = "other"
    with pytest.raises(HostileAckError):
        verify(raw, headers)
    raw, headers = response(ack())
    headers["X-TT-ACK-Signature"] = "not-hex"
    with pytest.raises(HostileAckError):
        verify(raw, headers)


def test_wrong_signature_value_is_hostile():
    raw, headers = response(ack(), secret=b"wrong-secret")
    with pytest.raises(HostileAckError):
        verify(raw, headers)


def test_malformed_json_and_invalid_utf8_return_none():
    raw, headers = response(ack())
    headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(b"{").hexdigest()
    assert verify(b"{", headers) is None
    broken = b"\xff"
    headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(broken).hexdigest()
    assert verify(broken, headers) is None


def test_signature_binds_exact_bytes_and_path():
    raw, headers = response(ack(), path=PATH)
    with pytest.raises(HostileAckError):
        verify(raw, headers, path=RECOVERY_REPLAY_PATH)
    assert verify(raw, headers, path=PATH) is not None


def test_build_rejects_invalid_fields():
    for overrides in [
        {"batch_id": "bad id"},
        {"generation_id": "has.dot"},
        {"node_id": ""},
        {"request_credential_id": "bad id"},
        {"signing_credential_id": ""},
        {"committed_through_sequence": -1},
        {"committed_through_sequence": True},
        {"fence": 1.5},
        {"request_body_sha256": "A" * 64},
    ]:
        with pytest.raises(ValueError):
            ack(**overrides)


def test_serialize_rejects_an_over_quota_body():
    oversized = {key: "x" * 600 for key in ACK_KEYS}
    with pytest.raises(ValueError, match="exceeds the 4 KiB quota"):
        serialize_ack(oversized)


def test_header_fallback_reads_case_insensitively_with_non_string_keys():
    raw, headers = response(ack())
    lowered = {key.lower(): value for key, value in headers.items()}
    lowered[1] = "ignored-non-string-key"
    assert verify(raw, lowered)["committed_through_sequence"] == 7


def test_verify_rejects_non_bytes_inputs():
    raw, headers = response(ack())
    with pytest.raises(TypeError, match="exact bytes"):
        verify("not-bytes", headers, request_bytes="not-bytes")
    with pytest.raises(TypeError, match="exact bytes"):
        verify(raw, headers, request_bytes="not-bytes")


def test_sign_ack_headers_matches_independent_hmac():
    acknowledgment = ack()
    raw = serialize_ack(acknowledgment)
    headers = sign_ack_headers(acknowledgment, path=PATH, signer_secret=SIGNER_SECRET)
    expected = hmac.new(
        SIGNER_SECRET, ack_signing_base(acknowledgment, PATH), hashlib.sha256
    ).hexdigest()
    assert headers["X-TT-ACK-Signature"] == expected
    assert headers["X-TT-ACK-Body-SHA256"] == hashlib.sha256(raw).hexdigest()
    assert len(serialize_ack(acknowledgment)) <= ACK_BODY_MAX_BYTES


def test_verify_rejects_oversized_ack_before_hash_parse():
    raw, headers = response(ack())
    oversized = raw + b" " * (ACK_BODY_MAX_BYTES + 1)
    headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(oversized).hexdigest()
    assert len(oversized) > ACK_BODY_MAX_BYTES
    assert verify(oversized, headers) is None


def test_verify_rejects_bool_fraction_negative_and_negative_zero_progress():
    for value in (True, 1.5, -1, -0.0):
        body = dict(ack())
        body["committed_through_sequence"] = value
        raw = json.dumps(body, separators=(",", ":")).encode()
        headers = response(ack())[1]
        headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(raw).hexdigest()
        assert verify(raw, headers) is None


def test_coherently_signed_numeric_ack_fields_are_strict():
    def independent_response(body):
        raw = json.dumps(body, separators=(",", ":")).encode()
        digest = hashlib.sha256(raw).hexdigest()
        fields = (
            "protocol_version:v1", "method:POST", f"path:{PATH}",
            f"node_id:{body['node_id']}", f"batch_id:{body['batch_id']}",
            f"generation_id:{body['generation_id']}", f"fence:{body['fence']}",
            f"request_credential_id:{body['request_credential_id']}",
            f"signing_credential_id:{body['signing_credential_id']}",
            f"request_body_sha256:{body['request_body_sha256']}",
            f"committed_through_sequence:{body['committed_through_sequence']}",
            f"body_sha256:{digest}",
        )
        signature = hmac.new(SIGNER_SECRET, ("\n".join(fields) + "\n").encode(), hashlib.sha256).hexdigest()
        return raw, {
            "X-TT-ACK-Protocol-Version": "v1", "X-TT-ACK-Body-SHA256": digest,
            "X-TT-ACK-Signing-Credential-Id": SIGNER_ID, "X-TT-ACK-Signature": signature,
        }

    for field, value in [("committed_through_sequence", 9007199254740992),
                         ("fence", True), ("fence", 1.0), ("fence", 0)]:
        body = dict(ack())
        body[field] = value
        raw, headers = independent_response(body)
        assert verify(raw, headers, fence=1 if field == "fence" and value else 3) is None
        with pytest.raises(ValueError):
            serialize_ack(body)
    for progress in (0, 9007199254740991):
        body = ack(committed_through_sequence=progress, fence=1)
        raw, headers = independent_response(body)
        assert verify(raw, headers, fence=1) == body


def test_serializer_rejects_wrong_protocol():
    body = dict(ack())
    body["protocol_version"] = "v2"
    with pytest.raises(ValueError, match="protocol"):
        serialize_ack(body)


def test_verify_rejects_duplicate_ack_headers_case_alias_and_array_value():
    raw, headers = response(ack())
    aliased = {**headers, "x-tt-ack-signature": headers["X-TT-ACK-Signature"]}
    with pytest.raises(HostileAckError, match="Duplicate ACK header"):
        verify(raw, aliased)
    arrayed = {**headers, "X-TT-ACK-Signature": [headers["X-TT-ACK-Signature"], "x"]}
    with pytest.raises(HostileAckError, match="Duplicate ACK header"):
        verify(raw, arrayed)
    # A non-ACK array header is ignored by the duplicate scan, and non-string keys are skipped.
    ignored = {**headers, "x-other": ["a", "b"], 1: "ignored"}
    ignored["X-TT-ACK-Signature"] = headers["X-TT-ACK-Signature"]
    assert verify(raw, ignored) is not None


def test_verify_rejects_lone_surrogate_in_ack_bytes():
    # A raw UTF-8 payload cannot carry a lone surrogate; a JSON-encoded \ud800 would. Build exact
    # bytes containing an unpaired surrogate escape and bind the digest so the decode gate is the
    # thing under test.
    value = dict(ack())
    value["batch_id"] = "\ud800"
    raw = json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    headers = response(ack())[1]
    headers["X-TT-ACK-Body-SHA256"] = hashlib.sha256(raw).hexdigest()
    assert verify(raw, headers) is None


# --- Shared pure request-signing port (condition 4) -------------------------------------------

REQUEST_SIGN_ARGS = dict(
    credential_id="credential",
    node_id="node",
    batch_id="batch",
    generation_id="generation",
    fence="7",
    timestamp="1234",
    nonce="a" * 64,
    secret=b"request-secret",
)


def test_sign_request_headers_matches_frozen_legacy_golden():
    headers = sign_request_headers(body_bytes=REQUEST, **REQUEST_SIGN_ARGS)
    digest = hashlib.sha256(REQUEST).hexdigest()
    assert headers["X-TT-Protocol-Version"] == "v1"
    assert headers["X-TT-Method"] == "POST"
    assert headers["X-TT-Path"] == PATH
    assert headers["X-TT-Credential-Id"] == "credential"
    assert headers["X-TT-Node-Id"] == "node"
    assert headers["X-TT-Batch-Id"] == "batch"
    assert headers["X-TT-Generation-Id"] == "generation"
    assert headers["X-TT-Fence"] == "7"
    assert headers["X-TT-Body-SHA256"] == digest
    assert headers["X-TT-Timestamp"] == "1234"
    assert headers["X-TT-Nonce"] == "a" * 64
    canonical = "".join(
        f"{key}:{value}\n"
        for key, value in (
            ("protocol_version", "v1"),
            ("method", "POST"),
            ("path", PATH),
            ("credential_id", "credential"),
            ("node_id", "node"),
            ("batch_id", "batch"),
            ("generation_id", "generation"),
            ("fence", "7"),
            ("body_sha256", digest),
            ("timestamp", "1234"),
            ("nonce", "a" * 64),
        )
    ).encode("utf-8")
    expected = hmac.new(b"request-secret", canonical, hashlib.sha256).hexdigest()
    assert headers["X-TT-Signature"] == expected


def test_sign_request_headers_recovery_route_digest_nonce_time_exact():
    args = {**REQUEST_SIGN_ARGS, "path": RECOVERY_REPLAY_PATH, "timestamp": "9999", "nonce": "b" * 64}
    headers = sign_request_headers(body_bytes=REQUEST, **args)
    assert headers["X-TT-Path"] == RECOVERY_REPLAY_PATH
    assert headers["X-TT-Timestamp"] == "9999"
    assert headers["X-TT-Nonce"] == "b" * 64
    assert headers["X-TT-Body-SHA256"] == hashlib.sha256(REQUEST).hexdigest()


def test_sign_request_headers_retry_same_batch_different_w_envelope():
    first = sign_request_headers(body_bytes=b"envelope-w-one", **REQUEST_SIGN_ARGS)
    second = sign_request_headers(body_bytes=b"envelope-w-two", **REQUEST_SIGN_ARGS)
    assert first["X-TT-Body-SHA256"] != second["X-TT-Body-SHA256"]
    assert first["X-TT-Signature"] != second["X-TT-Signature"]


def test_sign_request_headers_rejects_invalid_arguments():
    with pytest.raises(TypeError, match="exact bytes"):
        sign_request_headers(body_bytes="not-bytes", **REQUEST_SIGN_ARGS)
    with pytest.raises(ValueError, match="values must be strings"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "fence": 7})
    with pytest.raises(ValueError, match="identifiers are invalid"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "batch_id": "bad id"})
    with pytest.raises(ValueError, match="fence is invalid"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "fence": "07"})
    with pytest.raises(ValueError, match="timestamp is invalid"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "timestamp": "-1"})
    with pytest.raises(ValueError, match="nonce is invalid"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "nonce": "zz"})
    with pytest.raises(TypeError, match="secret must be exact bytes"):
        sign_request_headers(body_bytes=REQUEST, **{**REQUEST_SIGN_ARGS, "secret": "str"})
