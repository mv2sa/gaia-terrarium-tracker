"""Fundamental types, constants, result models, and scalar validators for the BW-07 recovery protocol."""

from __future__ import annotations

import json
import re
from typing import Any, NamedTuple, Optional

from sensors.sensor_assignment_v3 import (
    HEX,
    MAX_CALIBRATION,
    MAX_CONFIG,
    MAX_SAFE,
    UUID4,
    bytes_for,
    label,
    machine_id,
    terrarium,
)

# Normative protocol quotas and limits
MAX_CONTROL_PAYLOAD_BYTES = 1024 * 1024  # 1 MiB for control artifacts
MAX_HISTORICAL_SEALS = 4096
MAX_ASSIGNMENTS = 8
MAX_CONFIG_PAYLOAD_BYTES = MAX_CONFIG  # 512 bytes
MAX_CALIBRATION_PAYLOAD_BYTES = MAX_CALIBRATION  # 128 bytes
MAX_REPLAY_BATCH_BYTES = 1024 * 1024  # 1 MiB decoded batch (V)
MAX_REPLAY_BATCH_EVENTS = 256
MAX_REPLAY_REQUEST_BYTES = 2 * 1024 * 1024 + 16 * 1024  # 2 MiB + 16 KiB (2,113,536 bytes)
MAX_REPLAY_ACK_DECODED_BYTES = 4096  # 4 KiB decoded ACK (A)
MAX_REPLAY_RESPONSE_BYTES = 16 * 1024  # 16 KiB response envelope (Z)
PAIR_EXPIRY_MS = 900_000  # 15 minutes in milliseconds

# Regular expressions
RECOVERY_ID_RE = re.compile(r"^[0-9a-f]{32}$")
BYTE_HEX_RE = re.compile(r"^(?:[0-9a-f]{2})*$")

# Ordered keys for Common Binding Macro B (expanded directly, not a JSON field)
B_KEYS = (
    "recovery_id",
    "recovery_root_id",
    "installation_id",
    "archive_sha256",
    "dla_root_sha256",
    "owner_input_sha256",
    "endpoint",
    "node_id",
    "fresh_credential_id",
    "operation_id",
)

# Ordered keys for Owner Input document
OWNER_INPUT_KEYS = (
    "contract_version",
    "recovery_id",
    "recovery_root_id",
    "installation_id",
    "archive_sha256",
    "dla_root_sha256",
    "endpoint",
    "nodes",
)

OWNER_NODE_KEYS = (
    "node_id",
    "fresh_credential_id",
    "operation_id",
    "scopes",
)

# Ordered keys for nested types
R_KEYS = ("id", "sha256", "payload_hex")
P_KEYS = (
    "terrarium_id",
    "label",
    "producer_id",
    "generation_id",
    "fence",
    "config_revision",
    "calibration_revision",
)
A_KEYS = ("pointer", "counter_at_attestation")
S_KEYS = ("pointer", "final_sequence")
F_KEYS = ("terrarium_id", "label", "max_known_fence")
Q_KEYS = (
    "terrarium_id",
    "label",
    "max_archived_fence",
    "config_revision",
    "calibration_revision",
)

# Suffix keys for each of the 7 artifact versions
ARTIFACT_SUFFIX_KEYS = {
    "bw07-recovery-pair-v1": ("state", "nonce", "issued_at_ms", "expires_at_ms", "scopes"),
    "bw07-recovery-attestation-v1": (
        "state",
        "nonce",
        "pair_sha256",
        "challenge_nonce",
        "active_assignments",
        "historical_seals",
        "max_known_fences",
        "local_sample_high_water",
    ),
    "bw07-recovery-authorization-v1": (
        "state",
        "nonce",
        "pair_sha256",
        "attestation_sha256",
        "issued_at_ms",
        "expires_at_ms",
        "old_assignments",
        "new_assignments",
        "historical_seals",
    ),
    "bw07-recovery-activation-receipt-v1": (
        "state",
        "nonce",
        "pair_sha256",
        "attestation_sha256",
        "authorization_sha256",
        "old_seals",
        "new_assignments",
        "active_map_sha256",
        "transport_binding_sha256",
        "local_sample_high_water",
        "switch_record_sha256",
    ),
    "bw07-recovery-activation-ack-v1": (
        "state",
        "nonce",
        "authorization_sha256",
        "receipt_sha256",
        "active_map_sha256",
        "transport_binding_sha256",
    ),
    "bw07-recovery-replay-request-v1": (
        "state",
        "nonce",
        "sent_at_ms",
        "receipt_sha256",
        "cursor_before",
        "cursor_after",
        "batch_hex",
    ),
    "bw07-recovery-replay-ack-v1": (
        "state",
        "nonce",
        "request_sha256",
        "receipt_sha256",
        "cursor_before",
        "cursor_after",
        "batch_id",
        "batch_body_sha256",
        "ack_body_hex",
    ),
}

EXPECTED_STATES = {
    "bw07-recovery-pair-v1": "prepared",
    "bw07-recovery-attestation-v1": "attested",
    "bw07-recovery-authorization-v1": "staged",
    "bw07-recovery-activation-receipt-v1": "switched",
    "bw07-recovery-activation-ack-v1": "activated",
    "bw07-recovery-replay-request-v1": "replay",
    "bw07-recovery-replay-ack-v1": "accepted",
}

ENVELOPE_KEYS = ("artifact", "sha256", "signing_credential_id", "signature")

ACTIVE_MAP_KEYS = ("contract_version", "node_id", "assignments")
TRANSPORT_BINDING_KEYS = ("contract_version",) + B_KEYS + ("pair_sha256", "authorization_sha256")
SWITCH_RECORD_KEYS = (
    ("contract_version",)
    + B_KEYS
    + (
        "authorization_sha256",
        "old_seals",
        "new_assignments",
        "active_map_sha256",
        "transport_binding_sha256",
        "local_sample_high_water",
    )
)


class RecoveryProtocolError(ValueError):
    """Raised when recovery protocol validation or canonical encoding fails."""


class CanonicalResult(NamedTuple):
    """Result of canonical serialization and hashing."""

    value: dict[str, Any]
    raw: bytes
    sha256: str

    @property
    def bytes(self) -> bytes:
        return self.raw

    @property
    def digest(self) -> str:
        return self.sha256


class EnvelopeResult(NamedTuple):
    """Result of envelope signing or verification."""

    value: dict[str, Any]
    raw: bytes
    sha256: str
    signature: str
    artifact_payload: dict[str, Any]

    @property
    def bytes(self) -> bytes:
        return self.raw

    @property
    def digest(self) -> str:
        return self.sha256


class SwitchDigestsResult(NamedTuple):
    """Result of computing atomic switch record digests."""

    active_map: CanonicalResult
    transport_binding: CanonicalResult
    switch_record: CanonicalResult
    active_map_sha256: str
    transport_binding_sha256: str
    switch_record_sha256: str


def safe_nonnegative_int(value: Any, name: str = "integer") -> int:
    """Validate that value is a safe nonnegative JSON integer (0..MAX_SAFE)."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > MAX_SAFE:
        raise RecoveryProtocolError(f"{name} must be a safe nonnegative integer (0..{MAX_SAFE})")
    return value


def safe_positive_int(value: Any, name: str = "fence") -> int:
    """Validate that value is a safe positive JSON integer (1..MAX_SAFE)."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > MAX_SAFE:
        raise RecoveryProtocolError(f"{name} must be a safe positive integer (1..{MAX_SAFE})")
    return value


def validate_hex64(value: Any, name: str = "hash") -> str:
    """Validate 64 lowercase hexadecimal characters."""
    if not isinstance(value, str) or not HEX.fullmatch(value):
        raise RecoveryProtocolError(f"{name} must be exactly 64 lowercase hex characters")
    return value


def validate_recovery_id(value: Any) -> str:
    """Validate 32 lowercase hexadecimal characters for recovery_id."""
    if not isinstance(value, str) or not RECOVERY_ID_RE.fullmatch(value):
        raise RecoveryProtocolError("recovery_id must be exactly 32 lowercase hex characters")
    return value


def validate_uuid4(value: Any, name: str = "UUIDv4") -> str:
    """Validate lowercase UUIDv4 format."""
    if not isinstance(value, str) or not UUID4.fullmatch(value):
        raise RecoveryProtocolError(f"{name} must be a valid lowercase UUIDv4")
    return value


def validate_machine_id(value: Any, name: str = "id") -> str:
    """Validate machine ID string matching ^[A-Za-z0-9_-]{1,64}$."""
    if not isinstance(value, str):
        raise RecoveryProtocolError(f"{name} must be string")
    try:
        return machine_id(value)
    except Exception as err:
        raise RecoveryProtocolError(f"{name} is an invalid machine id") from err


def validate_canonical_scope(terrarium_id: Any, label_val: Any) -> tuple[str, str]:
    """Validate canonical scope strings without silent normalization."""
    if not isinstance(terrarium_id, str):
        raise RecoveryProtocolError("terrarium_id must be string")
    if not isinstance(label_val, str):
        raise RecoveryProtocolError("label must be string")
    try:
        t_canonical = terrarium(terrarium_id)
        l_canonical = label(label_val)
    except Exception as err:
        raise RecoveryProtocolError("invalid scope string") from err
    if t_canonical != terrarium_id or l_canonical != label_val:
        raise RecoveryProtocolError("scope string must be canonical (no silent normalization)")
    return t_canonical, l_canonical


def validate_byte_hex(value: Any, name: str = "byte_hex") -> str:
    """Validate even-length lowercase byte hex with canonical re-encode equality."""
    if not isinstance(value, str) or len(value) % 2 != 0 or not BYTE_HEX_RE.fullmatch(value):
        raise RecoveryProtocolError(f"{name} must be even-length lowercase byte hex")
    return value


def validate_port(port_str: str) -> int:
    """Validate port digits (1..65535) with no leading zero."""
    if not re.fullmatch(r"[1-9][0-9]{0,4}", port_str):
        raise RecoveryProtocolError("invalid port syntax")
    port = int(port_str)
    if not (1 <= port <= 65535):
        raise RecoveryProtocolError("port out of range (1..65535)")
    return port


def strict_load_json(raw: Any, *, lf: bool, limit: Optional[int] = None) -> dict[str, Any]:
    """Parse JSON bytes with strict canonical enforcement, rejecting BOM, duplicates, and noncanonical bytes."""
    if not isinstance(raw, bytes):
        raise RecoveryProtocolError("raw payload must be bytes")
    if raw.startswith(b"\xef\xbb\xbf"):
        raise RecoveryProtocolError("UTF-8 BOM is forbidden")
    if limit is not None and len(raw) > limit:
        raise RecoveryProtocolError("payload exceeds maximum allowed byte limit")

    if lf:
        if not raw.endswith(b"\n"):
            raise RecoveryProtocolError("payload must end with exactly one LF")
        if raw.endswith(b"\n\n"):
            raise RecoveryProtocolError("multiple trailing LFs forbidden")
        text_bytes = raw[:-1]
    else:
        if raw.endswith(b"\n"):
            raise RecoveryProtocolError("trailing LF forbidden in non-artifact documents")
        text_bytes = raw

    try:
        text = text_bytes.decode("utf-8")

        def pairs_hook(items: list[tuple[str, Any]]) -> dict[str, Any]:
            result: dict[str, Any] = {}
            for k, v in items:
                if k in result:
                    raise RecoveryProtocolError(f"duplicate JSON key '{k}'")
                result[k] = v
            return result

        parsed = json.loads(
            text,
            object_pairs_hook=pairs_hook,
            parse_constant=lambda val: (_ for _ in ()).throw(
                RecoveryProtocolError(f"unsupported JSON constant: {val}")
            ),
        )
    except RecoveryProtocolError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise RecoveryProtocolError("invalid UTF-8 JSON") from err

    if not isinstance(parsed, dict):
        raise RecoveryProtocolError("top-level JSON value must be an object")

    try:
        re_encoded = bytes_for(parsed, lf=lf)
    except Exception as err:
        raise RecoveryProtocolError("noncanonical JSON value formatting") from err

    if re_encoded != raw:
        raise RecoveryProtocolError("noncanonical JSON bytes representation")

    return parsed
