"""Shared, pure v1 sensor ACK wire codec.

The Pi outbox sender is the live verifier today, and the isolated recovery replay plane verifies the
exact same v1 ACK bytes over the route ``/api/node/r1/recovery-replay``. There is one Python
implementation so a producer on either plane and a verifier in either language agree byte-for-byte.

This module never touches a database, credential store, HTTP client, or delivery state. It
serializes exact bytes and verifies an ACK signature; every rejection is decidable from the bytes
plus the resolved signer secret.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from typing import Any, Mapping, Optional

PATH = "/api/node/v1/sensor-batches"
RECOVERY_REPLAY_PATH = "/api/node/r1/recovery-replay"
ACK_PROTOCOL_VERSION = "v1"
ACK_BODY_MAX_BYTES = 4096

# Frozen nine-key ACK body order. There is deliberately no ``final_sequence`` and no ``events``
# field: ``committed_through_sequence`` is the batch-covered endpoint, including a gap marker's
# range end, never a generation seal.
ACK_KEYS = (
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

_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_HEX = re.compile(r"^[0-9a-f]{64}$")


class HostileAckError(RuntimeError):
    """Raised when an ACK fails authentication rather than transport."""


def _is_machine_id(value: Any) -> bool:
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _is_nonnegative_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 9007199254740991


def build_ack(
    *,
    batch_id: str,
    committed_through_sequence: int,
    fence: int,
    generation_id: str,
    node_id: str,
    request_body_sha256: str,
    request_credential_id: str,
    signing_credential_id: str,
) -> dict[str, Any]:
    """Build the canonical ACK object in frozen key order."""
    if not all(_is_machine_id(value) for value in (batch_id, generation_id, node_id)):
        raise ValueError("ACK identifiers are invalid")
    if not all(_is_machine_id(value) for value in (request_credential_id, signing_credential_id)):
        raise ValueError("ACK credentials are invalid")
    if (
        not _is_nonnegative_int(fence)
        or fence == 0
        or not _is_nonnegative_int(committed_through_sequence)
    ):
        raise ValueError("ACK numbers are invalid")
    if not isinstance(request_body_sha256, str) or _HEX.fullmatch(request_body_sha256) is None:
        raise ValueError("ACK request digest is invalid")
    return {
        "batch_id": batch_id,
        "committed_through_sequence": committed_through_sequence,
        "fence": fence,
        "generation_id": generation_id,
        "node_id": node_id,
        "protocol_version": ACK_PROTOCOL_VERSION,
        "request_body_sha256": request_body_sha256,
        "request_credential_id": request_credential_id,
        "signing_credential_id": signing_credential_id,
    }


def serialize_ack(ack: Mapping[str, Any]) -> bytes:
    """Exact compact UTF-8 JSON, no whitespace, no trailing LF."""
    if tuple(ack.keys()) != ACK_KEYS:
        raise ValueError("ACK body keys are not the frozen order")
    raw = json.dumps(dict(ack), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > ACK_BODY_MAX_BYTES:
        raise ValueError("ACK body exceeds the 4 KiB quota")
    if ack["protocol_version"] != ACK_PROTOCOL_VERSION:
        raise ValueError("ACK protocol version is invalid")
    build_ack(**{key: value for key, value in ack.items() if key != "protocol_version"})
    return raw


def ack_signing_base(ack: Mapping[str, Any], path: str = PATH) -> bytes:
    """The exact LF-terminated HMAC base frozen by the authority contract."""
    digest = hashlib.sha256(serialize_ack(ack)).hexdigest()
    lines = (
        f"protocol_version:{ACK_PROTOCOL_VERSION}",
        "method:POST",
        f"path:{path}",
        f"node_id:{ack['node_id']}",
        f"batch_id:{ack['batch_id']}",
        f"generation_id:{ack['generation_id']}",
        f"fence:{ack['fence']}",
        f"request_credential_id:{ack['request_credential_id']}",
        f"signing_credential_id:{ack['signing_credential_id']}",
        f"request_body_sha256:{ack['request_body_sha256']}",
        f"committed_through_sequence:{ack['committed_through_sequence']}",
        f"body_sha256:{digest}",
    )
    return ("\n".join(lines) + "\n").encode("utf-8")


def sign_ack_headers(
    ack: Mapping[str, Any],
    *,
    path: str = PATH,
    signer_secret: bytes,
) -> dict[str, str]:
    """Produce the four mandatory ACK response headers from canonical fields."""
    raw = serialize_ack(ack)
    digest = hashlib.sha256(raw).hexdigest()
    signature = hmac.new(signer_secret, ack_signing_base(ack, path), hashlib.sha256).hexdigest()
    return {
        "X-TT-ACK-Protocol-Version": ACK_PROTOCOL_VERSION,
        "X-TT-ACK-Body-SHA256": digest,
        "X-TT-ACK-Signing-Credential-Id": str(ack["signing_credential_id"]),
        "X-TT-ACK-Signature": signature,
    }


_SIGNED_REQUEST_FIELDS = (
    ("X-TT-Protocol-Version", "protocol_version"),
    ("X-TT-Method", "method"),
    ("X-TT-Path", "path"),
    ("X-TT-Credential-Id", "credential_id"),
    ("X-TT-Node-Id", "node_id"),
    ("X-TT-Batch-Id", "batch_id"),
    ("X-TT-Generation-Id", "generation_id"),
    ("X-TT-Fence", "fence"),
    ("X-TT-Body-SHA256", "body_sha256"),
    ("X-TT-Timestamp", "timestamp"),
    ("X-TT-Nonce", "nonce"),
)


def sign_request_headers(
    *,
    body_bytes: bytes,
    method: str = "POST",
    path: str = PATH,
    credential_id: str,
    node_id: str,
    batch_id: str,
    generation_id: str,
    fence: str,
    timestamp: str,
    nonce: str,
    secret: bytes,
) -> dict[str, str]:
    """Pure v1 signed-request header builder shared by the Pi sender and the recovery plane.

    The body digest is SHA-256 over the EXACT transmitted ``body_bytes`` (W), never a re-encoded
    interpretation. The route, ``timestamp``, and ``nonce`` are explicit parameters so the recovery
    plane can supply its saved attempt nonce/time and its own route without regenerating anything,
    while the ordinary sender passes its single clock/nonce read. This function reads no clock, no
    environment, and no outbox; it is pure bytes in, headers out.
    """
    if not isinstance(body_bytes, bytes):
        raise TypeError("body_bytes must be exact bytes")
    if not all(
        isinstance(value, str)
        for value in (
            method,
            path,
            credential_id,
            node_id,
            batch_id,
            generation_id,
            fence,
            timestamp,
            nonce,
        )
    ):
        raise ValueError("signed request header values must be strings")
    if (
        not _ID.fullmatch(credential_id)
        or not _ID.fullmatch(node_id)
        or not _ID.fullmatch(batch_id)
        or not _ID.fullmatch(generation_id)
    ):
        raise ValueError("signed request identifiers are invalid")
    if not re.fullmatch(r"0|[1-9][0-9]*", fence):
        raise ValueError("signed request fence is invalid")
    if not re.fullmatch(r"0|[1-9][0-9]*", timestamp):
        raise ValueError("signed request timestamp is invalid")
    if not _HEX.fullmatch(nonce):
        raise ValueError("signed request nonce is invalid")
    if not isinstance(secret, bytes):
        raise TypeError("secret must be exact bytes")

    digest = hashlib.sha256(body_bytes).hexdigest()
    fields = {
        "protocol_version": "v1",
        "method": method,
        "path": path,
        "credential_id": credential_id,
        "node_id": node_id,
        "batch_id": batch_id,
        "generation_id": generation_id,
        "fence": fence,
        "body_sha256": digest,
        "timestamp": timestamp,
        "nonce": nonce,
    }
    canonical = "".join(f"{key}:{fields[key]}\n" for _header, key in _SIGNED_REQUEST_FIELDS).encode(
        "utf-8"
    )
    headers = {header: fields[key] for header, key in _SIGNED_REQUEST_FIELDS}
    headers["X-TT-Signature"] = hmac.new(secret, canonical, hashlib.sha256).hexdigest()
    return headers


def _header(headers: Mapping[str, Any], name: str) -> Optional[Any]:
    if name in headers:
        return headers[name]
    lowered = name.lower()
    for key, value in headers.items():
        if isinstance(key, str) and key.lower() == lowered:
            return value
    return None


def _assert_no_duplicate_ack_headers(headers: Mapping[str, Any]) -> None:
    """Reject any ACK header appearing twice, including a case alias or an array value.

    Runs BEFORE any lookup so a hidden duplicate can never be silently shadowed by the first value
    (``X-TT-ACK-Signature`` vs ``x-tt-ack-signature``), or an explicit array value that carries two
    values under one name.
    """
    seen: set[str] = set()
    for key, value in headers.items():
        if not isinstance(key, str):
            continue
        lowered = key.lower()
        if not lowered.startswith("x-tt-ack-"):
            continue
        if lowered in seen:
            raise HostileAckError("Duplicate ACK header")
        seen.add(lowered)
        if isinstance(value, (list, tuple)):
            raise HostileAckError("Duplicate ACK header")


def verify_ack(
    ack_bytes: bytes,
    headers: Mapping[str, Any],
    request_bytes: bytes,
    *,
    path: str = PATH,
    batch_id: str,
    node_id: str,
    generation_id: str,
    fence: int,
    request_credential_id: str,
    signer_credential_id: str,
    signer_secret: bytes,
) -> Optional[dict[str, Any]]:
    """Verify a v1 ACK end to end against pinned request/attempt facts.

    Returns the parsed ACK dict on success. Returns ``None`` for an ACK that is malformed,
    unsigned, noncanonical, or bound to a different request/attempt; those acknowledge nothing.
    Raises :class:`HostileAckError` when the claimed signer, signature encoding, or signature value
    is wrong, which is an active attack rather than a stale/mismatched response.
    """
    if not isinstance(ack_bytes, bytes) or not isinstance(request_bytes, bytes):
        raise TypeError("ACK and request bytes must be exact bytes")
    # Bound the received ACK before any hash or parse so an oversized response cannot force work.
    if len(ack_bytes) > ACK_BODY_MAX_BYTES:
        return None
    # Duplicate headers (case alias or array value) are rejected before any lookup.
    _assert_no_duplicate_ack_headers(headers)

    protocol_version = _header(headers, "X-TT-ACK-Protocol-Version")
    claimed_sha = _header(headers, "X-TT-ACK-Body-SHA256")
    if protocol_version != ACK_PROTOCOL_VERSION or not isinstance(claimed_sha, str):
        return None
    digest = hashlib.sha256(ack_bytes).hexdigest()
    if claimed_sha != digest:
        return None

    claimed_signer = _header(headers, "X-TT-ACK-Signing-Credential-Id")
    claimed_signature = _header(headers, "X-TT-ACK-Signature")
    if claimed_signer != signer_credential_id or not isinstance(claimed_signature, str):
        raise HostileAckError("Sensor ACK signer or signature encoding is invalid")
    if _HEX.fullmatch(claimed_signature) is None:
        raise HostileAckError("Sensor ACK signer or signature encoding is invalid")

    request_digest = hashlib.sha256(request_bytes).hexdigest()

    try:
        parsed = json.loads(ack_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(parsed, dict) or tuple(parsed) != ACK_KEYS:
        return None
    try:
        reencoded = json.dumps(parsed, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except UnicodeEncodeError:
        # A lone surrogate parsed from an escape cannot round-trip to UTF-8; refuse rather than let
        # the encode raise an unexpected error.
        return None
    if reencoded != ack_bytes:
        return None
    try:
        serialize_ack(parsed)
    except (ValueError, TypeError, UnicodeEncodeError):
        return None
    if (
        parsed["batch_id"] != batch_id
        or parsed["generation_id"] != generation_id
        or parsed["node_id"] != node_id
        or parsed["fence"] != fence
        or parsed["protocol_version"] != ACK_PROTOCOL_VERSION
        or parsed["request_body_sha256"] != request_digest
        or parsed["request_credential_id"] != request_credential_id
        or parsed["signing_credential_id"] != claimed_signer
        or not _is_nonnegative_int(parsed["committed_through_sequence"])
    ):
        return None

    expected = hmac.new(signer_secret, ack_signing_base(parsed, path), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, claimed_signature):
        raise HostileAckError("Sensor ACK signature verification failed")
    return parsed


__all__ = [
    "PATH",
    "RECOVERY_REPLAY_PATH",
    "ACK_PROTOCOL_VERSION",
    "ACK_BODY_MAX_BYTES",
    "ACK_KEYS",
    "HostileAckError",
    "build_ack",
    "serialize_ack",
    "ack_signing_base",
    "sign_ack_headers",
    "sign_request_headers",
    "verify_ack",
]
