"""Owner input and recovery artifact canonicalization, validation, and parsing for the BW-07 recovery protocol."""

from __future__ import annotations

import json
from typing import Any, Callable, Optional, Union

from sensors.sensor_assignment_v3 import bytes_for, sha256
from sensors.sensor_recovery_protocol_schema import (
    get_pointer_channel,
    validate_a,
    validate_b,
    validate_byte_hex,
    validate_endpoint,
    validate_f,
    validate_machine_id,
    validate_p,
    validate_q_array,
    validate_recovery_id,
    validate_s,
    validate_uuid4,
)
from sensors.sensor_recovery_protocol_types import (
    ARTIFACT_SUFFIX_KEYS,
    B_KEYS,
    MAX_ASSIGNMENTS,
    MAX_CONTROL_PAYLOAD_BYTES,
    MAX_HISTORICAL_SEALS,
    MAX_REPLAY_ACK_DECODED_BYTES,
    MAX_REPLAY_BATCH_BYTES,
    MAX_REPLAY_BATCH_EVENTS,
    MAX_REPLAY_REQUEST_BYTES,
    MAX_REPLAY_RESPONSE_BYTES,
    OWNER_INPUT_KEYS,
    OWNER_NODE_KEYS,
    PAIR_EXPIRY_MS,
    CanonicalResult,
    RecoveryProtocolError,
    safe_nonnegative_int,
    strict_load_json,
    validate_hex64,
)

# Normative payload limits per version
ARTIFACT_PAYLOAD_LIMITS: dict[str, int] = {
    "bw07-recovery-pair-v1": MAX_CONTROL_PAYLOAD_BYTES,
    "bw07-recovery-attestation-v1": MAX_CONTROL_PAYLOAD_BYTES,
    "bw07-recovery-authorization-v1": MAX_CONTROL_PAYLOAD_BYTES,
    "bw07-recovery-activation-receipt-v1": MAX_CONTROL_PAYLOAD_BYTES,
    "bw07-recovery-activation-ack-v1": MAX_CONTROL_PAYLOAD_BYTES,
    "bw07-recovery-replay-request-v1": MAX_REPLAY_REQUEST_BYTES,
    "bw07-recovery-replay-ack-v1": MAX_REPLAY_RESPONSE_BYTES,
}

EXPECTED_STATES: dict[str, str] = {
    "bw07-recovery-pair-v1": "prepared",
    "bw07-recovery-attestation-v1": "attested",
    "bw07-recovery-authorization-v1": "staged",
    "bw07-recovery-activation-receipt-v1": "switched",
    "bw07-recovery-activation-ack-v1": "activated",
    "bw07-recovery-replay-request-v1": "replay",
    "bw07-recovery-replay-ack-v1": "accepted",
}


def canonical_owner_input(
    value: Union[dict[str, Any], bytes, str], opts: Optional[dict[str, Any]] = None
) -> CanonicalResult:
    """Canonicalize, validate, serialize (no LF) and hash the Owner-approved recovery input document."""
    if isinstance(value, (bytes, str)):
        raw_bytes = value if isinstance(value, bytes) else value.encode("utf-8")
        parsed = strict_load_json(raw_bytes, lf=False, limit=MAX_CONTROL_PAYLOAD_BYTES)
    elif isinstance(value, dict):
        parsed = value
    else:
        raise RecoveryProtocolError("owner input value must be dict, bytes, or str")

    if tuple(parsed.keys()) != OWNER_INPUT_KEYS:
        raise RecoveryProtocolError("owner input keys or order invalid")

    if parsed["contract_version"] != "bw07-recovery-owner-input-v1":
        raise RecoveryProtocolError("invalid owner input contract_version")

    validate_recovery_id(parsed["recovery_id"])
    validate_uuid4(parsed["recovery_root_id"], "recovery_root_id")
    validate_uuid4(parsed["installation_id"], "installation_id")
    validate_hex64(parsed["archive_sha256"], "archive_sha256")
    validate_hex64(parsed["dla_root_sha256"], "dla_root_sha256")

    isolated = opts.get("isolated_loopback") is True if opts else False
    validate_endpoint(parsed["endpoint"], isolated_loopback=isolated)

    nodes = parsed.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        raise RecoveryProtocolError("owner input nodes cannot be empty")

    seen_node_ids: set[str] = set()
    seen_credential_ids: set[str] = set()
    seen_operation_ids: set[str] = set()
    seen_global_scopes: set[tuple[str, str]] = set()
    validated_nodes: list[dict[str, Any]] = []

    for node in nodes:
        if not isinstance(node, dict) or tuple(node.keys()) != OWNER_NODE_KEYS:
            raise RecoveryProtocolError("invalid owner input node entry keys")
        n_id = validate_machine_id(node["node_id"], "node_id")
        if n_id in seen_node_ids:
            raise RecoveryProtocolError(f"duplicate node_id '{n_id}' in owner input")
        seen_node_ids.add(n_id)

        cred_id = validate_machine_id(node["fresh_credential_id"], "fresh_credential_id")
        if cred_id in seen_credential_ids:
            raise RecoveryProtocolError(
                f"duplicate fresh_credential_id '{cred_id}' across nodes in owner input"
            )
        seen_credential_ids.add(cred_id)

        op_id = validate_uuid4(node["operation_id"], "operation_id")
        if op_id in seen_operation_ids:
            raise RecoveryProtocolError(
                f"duplicate operation_id '{op_id}' across nodes in owner input"
            )
        seen_operation_ids.add(op_id)

        if not node.get("scopes"):
            raise RecoveryProtocolError(f"node '{n_id}' scopes cannot be empty")
        validate_q_array(node["scopes"])

        for q in node["scopes"]:
            sc = (q["terrarium_id"], q["label"])
            if sc in seen_global_scopes:
                raise RecoveryProtocolError(
                    f"global scope collision: scope {sc} assigned to multiple nodes"
                )
            seen_global_scopes.add(sc)

        validated_nodes.append({k: node[k] for k in OWNER_NODE_KEYS})

    sorted_nodes = sorted(validated_nodes, key=lambda n: n["node_id"].encode("utf-8"))
    if validated_nodes != sorted_nodes:
        raise RecoveryProtocolError(
            "owner input nodes array must be sorted by node_id in unsigned UTF-8 byte order"
        )

    if opts:
        for k in (
            "recovery_id",
            "recovery_root_id",
            "installation_id",
            "archive_sha256",
            "dla_root_sha256",
            "endpoint",
        ):
            pin_k = f"pinned_{k}"
            if pin_k in opts and opts[pin_k] is not None and parsed[k] != opts[pin_k]:
                raise RecoveryProtocolError(f"pinned owner input value mismatch for '{k}'")

    ordered_doc = {k: parsed[k] for k in OWNER_INPUT_KEYS}
    ordered_doc["nodes"] = validated_nodes

    raw = bytes_for(ordered_doc, lf=False, limit=MAX_CONTROL_PAYLOAD_BYTES)
    digest = sha256(raw)

    return CanonicalResult(value=ordered_doc, raw=raw, sha256=digest)


# Refactored Version-Specific Artifact Validators


def _validate_pair_suffix(parsed: dict[str, Any], _opts: Optional[dict[str, Any]]) -> None:
    issued = safe_nonnegative_int(parsed["issued_at_ms"], "issued_at_ms")
    expires = safe_nonnegative_int(parsed["expires_at_ms"], "expires_at_ms")
    if expires != issued + PAIR_EXPIRY_MS:
        raise RecoveryProtocolError(f"expires_at_ms must equal issued_at_ms + {PAIR_EXPIRY_MS}")
    if not parsed.get("scopes"):
        raise RecoveryProtocolError("pair scopes cannot be empty")
    validate_q_array(parsed["scopes"])


def _validate_seals_array(seals: Any, max_limit: int, name: str) -> None:
    if not isinstance(seals, list) or len(seals) > max_limit:
        raise RecoveryProtocolError(f"{name} must be a list with at most {max_limit} entries")
    seen_seal_pgs: set[tuple[str, str]] = set()
    for item in seals:
        s = validate_s(item)
        pg = (s["pointer"]["producer_id"], s["pointer"]["generation_id"])
        if pg in seen_seal_pgs:
            raise RecoveryProtocolError(f"duplicate producer/generation pair in {name}: {pg}")
        seen_seal_pgs.add(pg)
    if seals != sorted(
        seals,
        key=lambda s: (
            s["pointer"]["terrarium_id"].encode("utf-8"),
            s["pointer"]["label"].encode("utf-8"),
            s["pointer"]["producer_id"].encode("utf-8"),
            s["pointer"]["generation_id"].encode("utf-8"),
        ),
    ):
        raise RecoveryProtocolError(
            f"{name} must be sorted by (terrarium_id, label, producer_id, generation_id) unsigned UTF-8"
        )


def _validate_assignments_array(
    assignments: Any, name: str, *, require_uuid4_gen: bool = False
) -> None:
    if not isinstance(assignments, list) or len(assignments) > MAX_ASSIGNMENTS:
        raise RecoveryProtocolError(f"{name} must be a list with at most {MAX_ASSIGNMENTS} entries")
    if not assignments:
        raise RecoveryProtocolError(f"{name} cannot be empty")
    seen_scopes: set[tuple[str, str]] = set()
    seen_prods: set[tuple[str, str]] = set()
    seen_channels: set[int] = set()
    for item in assignments:
        p = validate_p(item, is_historical=False)
        if require_uuid4_gen:
            validate_uuid4(p["generation_id"], f"{name} generation_id")
        sc = (p["terrarium_id"], p["label"])
        if sc in seen_scopes:
            raise RecoveryProtocolError(f"duplicate scope in {name}: {sc}")
        seen_scopes.add(sc)
        pg = (p["producer_id"], p["generation_id"])
        if pg in seen_prods:
            raise RecoveryProtocolError(f"duplicate producer/generation in {name}: {pg}")
        seen_prods.add(pg)
        ch = get_pointer_channel(p)
        if ch in seen_channels:
            raise RecoveryProtocolError(f"duplicate physical channel {ch} in {name}")
        seen_channels.add(ch)
    if assignments != sorted(
        assignments,
        key=lambda p: (
            p["terrarium_id"].encode("utf-8"),
            p["label"].encode("utf-8"),
        ),
    ):
        raise RecoveryProtocolError(
            f"{name} must be sorted by (terrarium_id, label) unsigned UTF-8"
        )


def _validate_attestation_suffix(parsed: dict[str, Any], _opts: Optional[dict[str, Any]]) -> None:
    validate_hex64(parsed["pair_sha256"], "pair_sha256")
    validate_hex64(parsed["challenge_nonce"], "challenge_nonce")

    active = parsed["active_assignments"]
    if not isinstance(active, list) or len(active) > MAX_ASSIGNMENTS:
        raise RecoveryProtocolError("active_assignments must be a list with at most 8 entries")
    if not active:
        raise RecoveryProtocolError("active_assignments cannot be empty")
    seen_scopes: set[tuple[str, str]] = set()
    seen_prods: set[tuple[str, str]] = set()
    seen_channels: set[int] = set()
    for item in active:
        a = validate_a(item)
        p = a["pointer"]
        sc = (p["terrarium_id"], p["label"])
        if sc in seen_scopes:
            raise RecoveryProtocolError(f"duplicate scope in active_assignments: {sc}")
        seen_scopes.add(sc)
        pg = (p["producer_id"], p["generation_id"])
        if pg in seen_prods:
            raise RecoveryProtocolError(
                f"duplicate producer/generation in active_assignments: {pg}"
            )
        seen_prods.add(pg)
        ch = get_pointer_channel(p)
        if ch in seen_channels:
            raise RecoveryProtocolError(f"duplicate physical channel {ch} in active_assignments")
        seen_channels.add(ch)
    if active != sorted(
        active,
        key=lambda a: (
            a["pointer"]["terrarium_id"].encode("utf-8"),
            a["pointer"]["label"].encode("utf-8"),
        ),
    ):
        raise RecoveryProtocolError(
            "active_assignments must be sorted by (terrarium_id, label) unsigned UTF-8"
        )

    _validate_seals_array(parsed["historical_seals"], MAX_HISTORICAL_SEALS, "historical_seals")

    fences = parsed["max_known_fences"]
    if not isinstance(fences, list) or len(fences) > MAX_ASSIGNMENTS:
        raise RecoveryProtocolError("max_known_fences must be a list with at most 8 entries")
    seen_fence_scopes: set[tuple[str, str]] = set()
    for item in fences:
        f = validate_f(item)
        sc = (f["terrarium_id"], f["label"])
        if sc in seen_fence_scopes:
            raise RecoveryProtocolError(f"duplicate scope in max_known_fences: {sc}")
        seen_fence_scopes.add(sc)
    if fences != sorted(
        fences,
        key=lambda f: (
            f["terrarium_id"].encode("utf-8"),
            f["label"].encode("utf-8"),
        ),
    ):
        raise RecoveryProtocolError(
            "max_known_fences must be sorted by (terrarium_id, label) unsigned UTF-8"
        )

    safe_nonnegative_int(parsed["local_sample_high_water"], "local_sample_high_water")


def _validate_authorization_suffix(parsed: dict[str, Any], _opts: Optional[dict[str, Any]]) -> None:
    validate_hex64(parsed["pair_sha256"], "pair_sha256")
    validate_hex64(parsed["attestation_sha256"], "attestation_sha256")
    safe_nonnegative_int(parsed["issued_at_ms"], "issued_at_ms")
    safe_nonnegative_int(parsed["expires_at_ms"], "expires_at_ms")
    _validate_assignments_array(
        parsed["old_assignments"], "old_assignments", require_uuid4_gen=False
    )
    _validate_assignments_array(
        parsed["new_assignments"], "new_assignments", require_uuid4_gen=True
    )
    _validate_seals_array(parsed["historical_seals"], MAX_HISTORICAL_SEALS, "historical_seals")


def _validate_activation_receipt_suffix(
    parsed: dict[str, Any], _opts: Optional[dict[str, Any]]
) -> None:
    validate_hex64(parsed["pair_sha256"], "pair_sha256")
    validate_hex64(parsed["attestation_sha256"], "attestation_sha256")
    validate_hex64(parsed["authorization_sha256"], "authorization_sha256")
    _validate_seals_array(parsed["old_seals"], MAX_HISTORICAL_SEALS, "old_seals")
    _validate_assignments_array(
        parsed["new_assignments"], "new_assignments", require_uuid4_gen=True
    )
    validate_hex64(parsed["active_map_sha256"], "active_map_sha256")
    validate_hex64(parsed["transport_binding_sha256"], "transport_binding_sha256")
    safe_nonnegative_int(parsed["local_sample_high_water"], "local_sample_high_water")
    validate_hex64(parsed["switch_record_sha256"], "switch_record_sha256")


def _validate_activation_ack_suffix(
    parsed: dict[str, Any], _opts: Optional[dict[str, Any]]
) -> None:
    validate_hex64(parsed["authorization_sha256"], "authorization_sha256")
    validate_hex64(parsed["receipt_sha256"], "receipt_sha256")
    validate_hex64(parsed["active_map_sha256"], "active_map_sha256")
    validate_hex64(parsed["transport_binding_sha256"], "transport_binding_sha256")


def _validate_replay_request_suffix(
    parsed: dict[str, Any], _opts: Optional[dict[str, Any]]
) -> None:
    safe_nonnegative_int(parsed["sent_at_ms"], "sent_at_ms")
    validate_hex64(parsed["receipt_sha256"], "receipt_sha256")
    cb = safe_nonnegative_int(parsed["cursor_before"], "cursor_before")
    ca = safe_nonnegative_int(parsed["cursor_after"], "cursor_after")
    if ca < cb:
        raise RecoveryProtocolError("cursor_after cannot be smaller than cursor_before")
    validate_byte_hex(parsed["batch_hex"], "batch_hex")
    batch_bytes = bytes.fromhex(parsed["batch_hex"])
    if len(batch_bytes) > MAX_REPLAY_BATCH_BYTES:
        raise RecoveryProtocolError(
            f"replay request batch exceeds decoded limit ({MAX_REPLAY_BATCH_BYTES} bytes)"
        )
    try:
        batch_obj = json.loads(batch_bytes.decode("utf-8"))
        if (
            isinstance(batch_obj, dict)
            and "events" in batch_obj
            and isinstance(batch_obj["events"], list)
        ):
            if len(batch_obj["events"]) > MAX_REPLAY_BATCH_EVENTS:
                raise RecoveryProtocolError(
                    f"replay request batch exceeds event limit ({MAX_REPLAY_BATCH_EVENTS})"
                )
    except Exception as err:
        if isinstance(err, RecoveryProtocolError):
            raise


def _validate_replay_ack_suffix(parsed: dict[str, Any], _opts: Optional[dict[str, Any]]) -> None:
    validate_hex64(parsed["request_sha256"], "request_sha256")
    validate_hex64(parsed["receipt_sha256"], "receipt_sha256")
    cb = safe_nonnegative_int(parsed["cursor_before"], "cursor_before")
    ca = safe_nonnegative_int(parsed["cursor_after"], "cursor_after")
    if ca < cb:
        raise RecoveryProtocolError("cursor_after cannot be smaller than cursor_before")
    validate_uuid4(parsed["batch_id"], "batch_id")
    validate_hex64(parsed["batch_body_sha256"], "batch_body_sha256")
    validate_byte_hex(parsed["ack_body_hex"], "ack_body_hex")
    if (len(parsed["ack_body_hex"]) // 2) > MAX_REPLAY_ACK_DECODED_BYTES:
        raise RecoveryProtocolError(
            f"replay ack body exceeds decoded limit ({MAX_REPLAY_ACK_DECODED_BYTES} bytes)"
        )


_ARTIFACT_VALIDATORS: dict[str, Callable[[dict[str, Any], Optional[dict[str, Any]]], None]] = {
    "bw07-recovery-pair-v1": _validate_pair_suffix,
    "bw07-recovery-attestation-v1": _validate_attestation_suffix,
    "bw07-recovery-authorization-v1": _validate_authorization_suffix,
    "bw07-recovery-activation-receipt-v1": _validate_activation_receipt_suffix,
    "bw07-recovery-activation-ack-v1": _validate_activation_ack_suffix,
    "bw07-recovery-replay-request-v1": _validate_replay_request_suffix,
    "bw07-recovery-replay-ack-v1": _validate_replay_ack_suffix,
}


def canonical_recovery_artifact(
    payload: Union[dict[str, Any], bytes, str], opts: Optional[dict[str, Any]] = None
) -> CanonicalResult:
    """Canonicalize, validate, serialize (with exactly one LF) and hash a recovery artifact."""
    if isinstance(payload, (bytes, str)):
        raw_bytes = payload if isinstance(payload, bytes) else payload.encode("utf-8")
        parsed = strict_load_json(raw_bytes, lf=True, limit=MAX_REPLAY_REQUEST_BYTES)
    elif isinstance(payload, dict):
        parsed = payload
    else:
        raise RecoveryProtocolError("artifact payload must be dict, bytes, or str")

    if "B" in parsed:
        raise RecoveryProtocolError("B is an ordered macro, not a JSON field")

    contract_version = parsed.get("contract_version")
    if contract_version not in _ARTIFACT_VALIDATORS:
        raise RecoveryProtocolError(
            f"unknown or unsupported artifact contract_version '{contract_version}'"
        )

    expected_keys = ("contract_version",) + B_KEYS + ARTIFACT_SUFFIX_KEYS[contract_version]
    if tuple(parsed.keys()) != expected_keys:
        raise RecoveryProtocolError(
            f"artifact keys or order invalid for version '{contract_version}'"
        )

    validate_b(parsed, opts)

    expected_state = EXPECTED_STATES[contract_version]
    if parsed["state"] != expected_state:
        raise RecoveryProtocolError(
            f"artifact state '{parsed['state']}' invalid for {contract_version}; expected '{expected_state}'"
        )

    validate_hex64(parsed["nonce"], "nonce")

    # Run refactored version validator
    _ARTIFACT_VALIDATORS[contract_version](parsed, opts)

    # Scope coverage and higher-fence consistency checks if provided in opts
    if opts:
        expected_scopes = opts.get("expected_scopes")
        if expected_scopes is not None:
            target_scopes: Optional[list[tuple[str, str]]] = None
            if "scopes" in parsed:
                target_scopes = [(q["terrarium_id"], q["label"]) for q in parsed["scopes"]]
            elif "active_assignments" in parsed:
                target_scopes = [
                    (a["pointer"]["terrarium_id"], a["pointer"]["label"])
                    for a in parsed["active_assignments"]
                ]
            elif "new_assignments" in parsed:
                target_scopes = [(p["terrarium_id"], p["label"]) for p in parsed["new_assignments"]]

            if target_scopes is not None:
                exp_list = list(expected_scopes)
                if target_scopes != exp_list:
                    raise RecoveryProtocolError(
                        f"artifact scopes {target_scopes} do not match approved scope set {exp_list}"
                    )

        max_fences = opts.get("max_fences")
        if max_fences is not None and "new_assignments" in parsed:
            for p in parsed["new_assignments"]:
                sc = (p["terrarium_id"], p["label"])
                if sc in max_fences:
                    limit_fence = max_fences[sc]
                    if p["fence"] <= limit_fence:
                        raise RecoveryProtocolError(
                            f"new generation fence {p['fence']} for scope {sc} must exceed max fence {limit_fence}"
                        )

    limit = ARTIFACT_PAYLOAD_LIMITS[contract_version]
    ordered_dict = {k: parsed[k] for k in expected_keys}
    raw = bytes_for(ordered_dict, lf=True, limit=limit)
    digest = sha256(raw)

    return CanonicalResult(value=ordered_dict, raw=raw, sha256=digest)


def parse_recovery_artifact(raw: bytes, opts: Optional[dict[str, Any]] = None) -> CanonicalResult:
    """Parse, strictly validate, and canonicalize a recovery artifact from raw bytes."""
    if not isinstance(raw, bytes):
        raise RecoveryProtocolError("raw artifact must be bytes")
    if len(raw) > MAX_REPLAY_REQUEST_BYTES:
        raise RecoveryProtocolError(
            f"artifact exceeds maximum allowable size ({MAX_REPLAY_REQUEST_BYTES} bytes)"
        )
    parsed = strict_load_json(raw, lf=True, limit=MAX_REPLAY_REQUEST_BYTES)
    return canonical_recovery_artifact(parsed, opts)
