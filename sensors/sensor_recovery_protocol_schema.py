"""Nested schema structures (R, P, A, S, F, Q, B) and endpoint validation for the BW-07 recovery protocol."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from typing import Any, Optional

from sensors.sensor_assignment_v3 import pointer
from sensors.sensor_recovery_protocol_types import (
    A_KEYS,
    B_KEYS,
    F_KEYS,
    MAX_ASSIGNMENTS,
    MAX_CALIBRATION_PAYLOAD_BYTES,
    MAX_CONFIG_PAYLOAD_BYTES,
    P_KEYS,
    Q_KEYS,
    R_KEYS,
    S_KEYS,
    RecoveryProtocolError,
    safe_nonnegative_int,
    safe_positive_int,
    validate_byte_hex,
    validate_canonical_scope,
    validate_hex64,
    validate_machine_id,
    validate_port,
    validate_recovery_id,
    validate_uuid4,
)


def validate_endpoint(endpoint: Any, *, isolated_loopback: bool = False) -> str:
    """Validate exact canonical HTTPS origin or explicit isolated loopback HTTP with port.

    Canonical HTTPS origin has no userinfo, path, query, or fragment, and rejects noncanonical
    spelling such as explicit default port :443 or uncompressed/uppercase IPv6 aliases.
    HTTP is rejected by default; it is permitted only when isolated_loopback=True for literal
    loopback 127.0.0.1 or [::1] with an explicit port (rejecting default port :80).
    Remote HTTP is never permitted.
    """
    if not isinstance(endpoint, str) or not endpoint:
        raise RecoveryProtocolError("endpoint must be a non-empty string")
    if any(char in endpoint for char in ("@", "?", "#")):
        raise RecoveryProtocolError("endpoint cannot contain userinfo, query, or fragment")

    if endpoint.startswith("https://"):
        body = endpoint[8:]
        if "/" in body:
            raise RecoveryProtocolError("endpoint cannot contain path components or trailing slash")
        if body.startswith("["):
            if "]" not in body:
                raise RecoveryProtocolError("unclosed IPv6 bracket in endpoint")
            bracket_idx = body.index("]")
            ip_str = body[1:bracket_idx]
            rest = body[bracket_idx + 1 :]
            if ip_str != ip_str.lower():
                raise RecoveryProtocolError("IPv6 literal in endpoint must be lowercase")
            try:
                ip_obj = ipaddress.IPv6Address(ip_str)
            except ValueError as err:
                raise RecoveryProtocolError("invalid IPv6 literal in endpoint") from err
            if ip_obj.compressed != ip_str:
                raise RecoveryProtocolError(
                    "IPv6 literal in endpoint must be in canonical compressed form"
                )
            if rest.startswith(":"):
                port = validate_port(rest[1:])
                if port == 443:
                    raise RecoveryProtocolError(
                        "explicit default port 443 is noncanonical for HTTPS endpoint"
                    )
            elif rest != "":
                raise RecoveryProtocolError("invalid characters after IPv6 bracket in endpoint")
        else:
            if ":" in body:
                host_str, port_str = body.split(":", 1)
                port = validate_port(port_str)
                if port == 443:
                    raise RecoveryProtocolError(
                        "explicit default port 443 is noncanonical for HTTPS endpoint"
                    )
            else:
                host_str = body
            if host_str != host_str.lower():
                raise RecoveryProtocolError("hostname must be lowercase")
            parts = host_str.split(".")
            if len(parts) == 4 and all(p.isdigit() for p in parts):
                if any(len(p) > 1 and p.startswith("0") for p in parts):
                    raise RecoveryProtocolError(
                        "IPv4 octet with leading zero forbidden in endpoint"
                    )
                if any(int(p) > 255 for p in parts):
                    raise RecoveryProtocolError("IPv4 octet out of range 0..255 in endpoint")
            else:
                if parts[-1].isdigit():
                    raise RecoveryProtocolError("DNS TLD cannot be all-numeric in endpoint")
                for lbl in parts:
                    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", lbl):
                        raise RecoveryProtocolError(f"invalid DNS label '{lbl}' in endpoint")
                if len(host_str) > 253:
                    raise RecoveryProtocolError("endpoint hostname exceeds maximum length")
    elif endpoint.startswith("http://"):
        if isolated_loopback is not True:
            raise RecoveryProtocolError(
                "HTTP endpoint rejected: default contract is HTTPS only (requires explicit isolated_loopback=True)"
            )
        body = endpoint[7:]
        if "/" in body:
            raise RecoveryProtocolError("endpoint cannot contain path components or trailing slash")
        if body.startswith("127.0.0.1:"):
            validate_port(body[len("127.0.0.1:") :])
        elif body.startswith("[::1]:"):
            validate_port(body[len("[::1]:") :])
        else:
            raise RecoveryProtocolError(
                "HTTP endpoint permitted only for literal loopback 127.0.0.1 or [::1] with explicit port"
            )
    else:
        raise RecoveryProtocolError(
            "endpoint must start with https:// (or http:// for isolated loopback)"
        )

    return endpoint


def validate_r(
    value: Any, *, is_historical: bool = False, kind: Optional[str] = None
) -> dict[str, Any]:
    """Validate revision representation R (id, sha256, payload_hex)."""
    if not isinstance(value, dict) or tuple(value.keys()) != R_KEYS:
        raise RecoveryProtocolError("invalid revision R keys")
    validate_machine_id(value["id"], "revision id")
    expected_sha = validate_hex64(value["sha256"], "revision sha256")
    validate_byte_hex(value["payload_hex"], "revision payload_hex")
    payload_bytes = bytes.fromhex(value["payload_hex"])

    if hashlib.sha256(payload_bytes).hexdigest() != expected_sha:
        raise RecoveryProtocolError("revision payload SHA-256 mismatch")

    try:
        payload_bytes.decode("utf-8")
    except UnicodeDecodeError as err:
        raise RecoveryProtocolError("revision payload is not valid UTF-8") from err

    if not is_historical:
        if kind == "config" and len(payload_bytes) > MAX_CONFIG_PAYLOAD_BYTES:
            raise RecoveryProtocolError(
                f"config revision payload exceeds {MAX_CONFIG_PAYLOAD_BYTES} bytes"
            )
        if kind == "calibration" and len(payload_bytes) > MAX_CALIBRATION_PAYLOAD_BYTES:
            raise RecoveryProtocolError(
                f"calibration revision payload exceeds {MAX_CALIBRATION_PAYLOAD_BYTES} bytes"
            )

    return value


def validate_p(value: Any, *, is_historical: bool = False) -> dict[str, Any]:
    """Validate capture pointer P."""
    if not isinstance(value, dict) or tuple(value.keys()) != P_KEYS:
        raise RecoveryProtocolError("invalid pointer P keys")
    validate_canonical_scope(value["terrarium_id"], value["label"])
    validate_machine_id(value["producer_id"], "producer_id")
    validate_machine_id(value["generation_id"], "generation_id")
    safe_positive_int(value["fence"], "fence")

    validate_r(value["config_revision"], is_historical=is_historical, kind="config")
    validate_r(value["calibration_revision"], is_historical=is_historical, kind="calibration")

    if not is_historical:
        cfg_bytes = bytes.fromhex(value["config_revision"]["payload_hex"])
        cal_bytes = bytes.fromhex(value["calibration_revision"]["payload_hex"])
        cfg_text = cfg_bytes.decode("utf-8")
        cal_text = cal_bytes.decode("utf-8")

        v3_adapted = {
            **value,
            "config_revision": {
                "id": value["config_revision"]["id"],
                "sha256": value["config_revision"]["sha256"],
                "payload": cfg_text,
            },
            "calibration_revision": {
                "id": value["calibration_revision"]["id"],
                "sha256": value["calibration_revision"]["sha256"],
                "payload": cal_text,
            },
        }
        try:
            pointer(v3_adapted)
        except Exception as err:
            raise RecoveryProtocolError(f"invalid capture pointer revision profile: {err}") from err

    return value


def validate_a(value: Any) -> dict[str, Any]:
    """Validate active observation A (pointer, counter_at_attestation)."""
    if not isinstance(value, dict) or tuple(value.keys()) != A_KEYS:
        raise RecoveryProtocolError("invalid active observation A keys")
    validate_p(value["pointer"], is_historical=False)
    safe_nonnegative_int(value["counter_at_attestation"], "counter_at_attestation")
    return value


def validate_s(value: Any) -> dict[str, Any]:
    """Validate historical seal S (pointer, final_sequence)."""
    if not isinstance(value, dict) or tuple(value.keys()) != S_KEYS:
        raise RecoveryProtocolError("invalid historical seal S keys")
    validate_p(value["pointer"], is_historical=True)
    safe_nonnegative_int(value["final_sequence"], "final_sequence")
    return value


def validate_f(value: Any) -> dict[str, Any]:
    """Validate maximum known fence F (terrarium_id, label, max_known_fence)."""
    if not isinstance(value, dict) or tuple(value.keys()) != F_KEYS:
        raise RecoveryProtocolError("invalid max known fence F keys")
    validate_canonical_scope(value["terrarium_id"], value["label"])
    safe_nonnegative_int(value["max_known_fence"], "max_known_fence")
    return value


def validate_q(value: Any) -> dict[str, Any]:
    """Validate scope specification Q."""
    if not isinstance(value, dict) or tuple(value.keys()) != Q_KEYS:
        raise RecoveryProtocolError("invalid scope specification Q keys")
    t_id, lbl = validate_canonical_scope(value["terrarium_id"], value["label"])
    safe_nonnegative_int(value["max_archived_fence"], "max_archived_fence")

    validate_r(value["config_revision"], is_historical=False, kind="config")
    validate_r(value["calibration_revision"], is_historical=False, kind="calibration")

    cfg_bytes = bytes.fromhex(value["config_revision"]["payload_hex"])
    cal_bytes = bytes.fromhex(value["calibration_revision"]["payload_hex"])
    cfg_text = cfg_bytes.decode("utf-8")
    cal_text = cal_bytes.decode("utf-8")

    dummy_p = {
        "terrarium_id": t_id,
        "label": lbl,
        "producer_id": "dummy-p",
        "generation_id": "dummy-g",
        "fence": 1,
        "config_revision": {
            "id": value["config_revision"]["id"],
            "sha256": value["config_revision"]["sha256"],
            "payload": cfg_text,
        },
        "calibration_revision": {
            "id": value["calibration_revision"]["id"],
            "sha256": value["calibration_revision"]["sha256"],
            "payload": cal_text,
        },
    }
    try:
        pointer(dummy_p)
    except Exception as err:
        raise RecoveryProtocolError(f"invalid Q revision profile: {err}") from err

    return value


def get_pointer_channel(p: dict[str, Any]) -> int:
    """Extract physical channel from a pointer's config revision payload."""
    cfg_bytes = bytes.fromhex(p["config_revision"]["payload_hex"])
    cfg_obj = json.loads(cfg_bytes.decode("utf-8"))
    return int(cfg_obj["channel"])


def validate_q_array(scopes: Any) -> list[dict[str, Any]]:
    """Validate an array of Q scope specifications."""
    if not isinstance(scopes, list):
        raise RecoveryProtocolError("scopes must be a list")
    if len(scopes) > MAX_ASSIGNMENTS:
        raise RecoveryProtocolError(
            f"scopes array exceeds maximum allowed entries ({MAX_ASSIGNMENTS})"
        )

    seen_scopes: set[tuple[str, str]] = set()
    seen_channels: set[int] = set()

    for item in scopes:
        q = validate_q(item)
        scope_key = (q["terrarium_id"], q["label"])
        if scope_key in seen_scopes:
            raise RecoveryProtocolError(f"duplicate scope in Q scopes: {scope_key}")
        seen_scopes.add(scope_key)

        channel = get_pointer_channel(q)
        if channel in seen_channels:
            raise RecoveryProtocolError(f"duplicate channel {channel} in Q scopes")
        seen_channels.add(channel)

    sorted_scopes = sorted(
        scopes, key=lambda s: (s["terrarium_id"].encode("utf-8"), s["label"].encode("utf-8"))
    )
    if scopes != sorted_scopes:
        raise RecoveryProtocolError(
            "scopes array must be sorted by (terrarium_id, label) in unsigned UTF-8 byte order"
        )

    return scopes


def validate_b(
    data: dict[str, Any], opts: Optional[dict[str, Any]] = None, *, require_full_b: bool = False
) -> dict[str, str]:
    """Validate Common Binding macro B values directly extracted from a document."""
    result: dict[str, str] = {}
    for key in B_KEYS:
        val = data.get(key)
        if val is None:
            raise RecoveryProtocolError(f"missing B macro key '{key}'")
        if not isinstance(val, str):
            raise RecoveryProtocolError(f"B macro key '{key}' must be string")
        result[key] = val

    validate_recovery_id(result["recovery_id"])
    validate_uuid4(result["recovery_root_id"], "recovery_root_id")
    validate_uuid4(result["installation_id"], "installation_id")
    validate_hex64(result["archive_sha256"], "archive_sha256")
    validate_hex64(result["dla_root_sha256"], "dla_root_sha256")
    validate_hex64(result["owner_input_sha256"], "owner_input_sha256")

    isolated = opts.get("isolated_loopback") is True if opts else False
    validate_endpoint(result["endpoint"], isolated_loopback=isolated)

    validate_machine_id(result["node_id"], "node_id")
    validate_machine_id(result["fresh_credential_id"], "fresh_credential_id")
    validate_uuid4(result["operation_id"], "operation_id")

    if opts:
        pinned_b = opts.get("pinned_b")
        if pinned_b is not None:
            if not isinstance(pinned_b, dict):
                raise RecoveryProtocolError("pinned_b must be a dict")
            for k in pinned_b:
                if k not in B_KEYS:
                    raise RecoveryProtocolError(f"unknown key in pinned_b: '{k}'")
            if require_full_b:
                for k in B_KEYS:
                    if k not in pinned_b:
                        raise RecoveryProtocolError(f"missing required B key in pinned_b: '{k}'")
            for k, expected_v in pinned_b.items():
                if result[k] != expected_v:
                    raise RecoveryProtocolError(f"pinned B value mismatch for '{k}'")

        for opt_k in opts:
            if opt_k.startswith("pinned_") and opt_k != "pinned_b":
                field = opt_k[len("pinned_") :]
                if field not in B_KEYS and field != "credential_id":
                    raise RecoveryProtocolError(f"unknown pinned option '{opt_k}'")
                if field in B_KEYS and opts[opt_k] is not None and result[field] != opts[opt_k]:
                    raise RecoveryProtocolError(f"pinned B value mismatch for '{field}'")

    return result
