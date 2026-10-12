"""Transport envelopes, switch digest generation, replay wire bindings, and trust verification for the BW-07 recovery protocol."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from typing import Any, Optional, Union

from sensors.sensor_assignment_v3 import bytes_for, inner_signature, sha256
from sensors.sensor_recovery_protocol_artifacts import (
    canonical_recovery_artifact,
    parse_recovery_artifact,
)
from sensors.sensor_recovery_protocol_schema import (
    get_pointer_channel,
    validate_b,
    validate_machine_id,
    validate_p,
    validate_s,
    validate_uuid4,
)
from sensors.sensor_recovery_protocol_types import (
    B_KEYS,
    ENVELOPE_KEYS,
    MAX_ASSIGNMENTS,
    MAX_CONTROL_PAYLOAD_BYTES,
    MAX_HISTORICAL_SEALS,
    MAX_REPLAY_ACK_DECODED_BYTES,
    MAX_REPLAY_BATCH_BYTES,
    MAX_REPLAY_BATCH_EVENTS,
    MAX_REPLAY_REQUEST_BYTES,
    MAX_REPLAY_RESPONSE_BYTES,
    PAIR_EXPIRY_MS,
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
    SwitchDigestsResult,
    safe_nonnegative_int,
    safe_positive_int,
    strict_load_json,
    validate_hex64,
)


def recovery_switch_digests(
    data: Optional[dict[str, Any]] = None,
    *,
    b: Optional[dict[str, Any]] = None,
    node_id: Optional[str] = None,
    new_assignments: Optional[list[dict[str, Any]]] = None,
    pair_sha256: Optional[str] = None,
    authorization_sha256: Optional[str] = None,
    old_seals: Optional[list[dict[str, Any]]] = None,
    local_sample_high_water: Optional[int] = None,
    active_map_sha256: Optional[str] = None,
    transport_binding_sha256: Optional[str] = None,
    opts: Optional[dict[str, Any]] = None,
) -> SwitchDigestsResult:
    """Compute the three atomic switch record documents (no LF) and their SHA-256 digests."""
    source = data or {}

    b_dict: dict[str, Any] = (
        b if b is not None else {k: source.get(k) for k in B_KEYS if k in source}
    )
    validated_b = validate_b(b_dict, opts)

    if node_id is not None and node_id != validated_b["node_id"]:
        raise RecoveryProtocolError("node_id override must equal B.node_id")
    nid = validated_b["node_id"]

    assignments = new_assignments if new_assignments is not None else source.get("new_assignments")
    if not isinstance(assignments, list) or len(assignments) > MAX_ASSIGNMENTS:
        raise RecoveryProtocolError("new_assignments must be a list of at most 8 entries")
    if not assignments:
        raise RecoveryProtocolError("new_assignments cannot be empty")

    seen_scopes: set[tuple[str, str]] = set()
    seen_prods: set[tuple[str, str]] = set()
    seen_channels: set[int] = set()
    for item in assignments:
        p = validate_p(item, is_historical=False)
        validate_uuid4(p["generation_id"], "new_assignment generation_id")
        sc = (p["terrarium_id"], p["label"])
        if sc in seen_scopes:
            raise RecoveryProtocolError(f"duplicate scope in new_assignments: {sc}")
        seen_scopes.add(sc)
        pg = (p["producer_id"], p["generation_id"])
        if pg in seen_prods:
            raise RecoveryProtocolError(f"duplicate producer/generation in new_assignments: {pg}")
        seen_prods.add(pg)
        ch = get_pointer_channel(p)
        if ch in seen_channels:
            raise RecoveryProtocolError(f"duplicate physical channel {ch} in new_assignments")
        seen_channels.add(ch)
    if assignments != sorted(
        assignments, key=lambda p: (p["terrarium_id"].encode("utf-8"), p["label"].encode("utf-8"))
    ):
        raise RecoveryProtocolError(
            "new_assignments must be sorted by (terrarium_id, label) unsigned UTF-8"
        )

    # 1. Active Map
    active_map_dict = {
        "contract_version": "bw07-recovery-active-map-v1",
        "node_id": nid,
        "assignments": assignments,
    }
    active_map_raw = bytes_for(active_map_dict, lf=False, limit=MAX_CONTROL_PAYLOAD_BYTES)
    computed_active_map_sha256 = sha256(active_map_raw)
    active_map_res = CanonicalResult(
        value=active_map_dict, raw=active_map_raw, sha256=computed_active_map_sha256
    )

    if active_map_sha256 is not None and active_map_sha256 != computed_active_map_sha256:
        raise RecoveryProtocolError("provided active_map_sha256 does not match computed digest")

    # 2. Transport Binding (bw07-recovery-active-trust-v1)
    p_sha = pair_sha256 or source.get("pair_sha256")
    validate_hex64(p_sha, "pair_sha256")
    auth_sha = authorization_sha256 or source.get("authorization_sha256")
    validate_hex64(auth_sha, "authorization_sha256")

    transport_dict: dict[str, Any] = {"contract_version": "bw07-recovery-active-trust-v1"}
    for k in B_KEYS:
        transport_dict[k] = validated_b[k]
    transport_dict["pair_sha256"] = p_sha
    transport_dict["authorization_sha256"] = auth_sha

    transport_raw = bytes_for(transport_dict, lf=False, limit=MAX_CONTROL_PAYLOAD_BYTES)
    computed_transport_sha256 = sha256(transport_raw)
    transport_res = CanonicalResult(
        value=transport_dict, raw=transport_raw, sha256=computed_transport_sha256
    )

    if (
        transport_binding_sha256 is not None
        and transport_binding_sha256 != computed_transport_sha256
    ):
        raise RecoveryProtocolError(
            "provided transport_binding_sha256 does not match computed digest"
        )

    # 3. Switch Record (bw07-recovery-switch-record-v1)
    seals = old_seals if old_seals is not None else source.get("old_seals", [])
    if not isinstance(seals, list) or len(seals) > MAX_HISTORICAL_SEALS:
        raise RecoveryProtocolError("old_seals must be a list of at most 4096 entries")
    seen_seal_pgs: set[tuple[str, str]] = set()
    for item in seals:
        s = validate_s(item)
        pg = (s["pointer"]["producer_id"], s["pointer"]["generation_id"])
        if pg in seen_seal_pgs:
            raise RecoveryProtocolError(f"duplicate producer/generation in old_seals: {pg}")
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
            "old_seals must be sorted by (terrarium_id, label, producer_id, generation_id) unsigned UTF-8"
        )

    hw = (
        local_sample_high_water
        if local_sample_high_water is not None
        else source.get("local_sample_high_water")
    )
    safe_nonnegative_int(hw, "local_sample_high_water")

    switch_dict: dict[str, Any] = {"contract_version": "bw07-recovery-switch-record-v1"}
    for k in B_KEYS:
        switch_dict[k] = validated_b[k]
    switch_dict["authorization_sha256"] = auth_sha
    switch_dict["old_seals"] = seals
    switch_dict["new_assignments"] = assignments
    switch_dict["active_map_sha256"] = computed_active_map_sha256
    switch_dict["transport_binding_sha256"] = computed_transport_sha256
    switch_dict["local_sample_high_water"] = hw

    switch_raw = bytes_for(switch_dict, lf=False, limit=MAX_CONTROL_PAYLOAD_BYTES)
    computed_switch_sha256 = sha256(switch_raw)
    switch_res = CanonicalResult(value=switch_dict, raw=switch_raw, sha256=computed_switch_sha256)

    return SwitchDigestsResult(
        active_map=active_map_res,
        transport_binding=transport_res,
        switch_record=switch_res,
        active_map_sha256=computed_active_map_sha256,
        transport_binding_sha256=computed_transport_sha256,
        switch_record_sha256=computed_switch_sha256,
    )


def sign_recovery_envelope(
    artifact: Union[CanonicalResult, dict[str, Any], bytes, str],
    key: bytes,
    opts: Optional[dict[str, Any]] = None,
) -> EnvelopeResult:
    """Sign a recovery artifact with fresh 32-byte key K, producing a compact signing envelope (no LF)."""
    if not isinstance(key, bytes) or len(key) != 32:
        raise RecoveryProtocolError("recovery signing key must be exactly 32 bytes")

    if isinstance(artifact, CanonicalResult):
        res = parse_recovery_artifact(artifact.raw, opts)
        if res.raw != artifact.raw or res.sha256 != artifact.sha256 or res.value != artifact.value:
            raise RecoveryProtocolError("untrusted CanonicalResult wrapper inconsistency")
        artifact_text = artifact.raw.decode("utf-8")
        art_sha256 = res.sha256
        payload = res.value
    elif isinstance(artifact, bytes):
        res = parse_recovery_artifact(artifact, opts)
        artifact_text = artifact.decode("utf-8")
        art_sha256 = res.sha256
        payload = res.value
    elif isinstance(artifact, str):
        raw_b = artifact.encode("utf-8")
        res = parse_recovery_artifact(raw_b, opts)
        artifact_text = artifact
        art_sha256 = res.sha256
        payload = res.value
    elif isinstance(artifact, dict):
        res = canonical_recovery_artifact(artifact, opts)
        artifact_text = res.raw.decode("utf-8")
        art_sha256 = res.sha256
        payload = res.value
    else:
        raise RecoveryProtocolError("artifact must be CanonicalResult, dict, bytes, or str")

    fresh_cred_id = payload["fresh_credential_id"]
    if opts:
        pinned_cred = opts.get("pinned_credential_id")
        if pinned_cred is not None and pinned_cred != fresh_cred_id:
            raise RecoveryProtocolError(
                f"signing credential mismatch with pinned_credential_id: '{fresh_cred_id}' != '{pinned_cred}'"
            )

    sig = inner_signature(
        key,
        payload["contract_version"],
        payload["operation_id"],
        fresh_cred_id,
        art_sha256,
    )

    envelope = {
        "artifact": artifact_text,
        "sha256": art_sha256,
        "signing_credential_id": fresh_cred_id,
        "signature": sig,
    }

    ver = payload["contract_version"]
    env_limit = (
        MAX_REPLAY_REQUEST_BYTES
        if ver == "bw07-recovery-replay-request-v1"
        else (
            MAX_REPLAY_RESPONSE_BYTES
            if ver == "bw07-recovery-replay-ack-v1"
            else MAX_CONTROL_PAYLOAD_BYTES
        )
    )
    try:
        env_raw = bytes_for(envelope, lf=False, limit=env_limit)
    except Exception as err:
        raise RecoveryProtocolError(
            f"signed envelope exceeds quota of {env_limit} bytes for {ver}"
        ) from err
    env_sha256 = sha256(env_raw)

    return EnvelopeResult(
        value=envelope,
        raw=env_raw,
        sha256=env_sha256,
        signature=sig,
        artifact_payload=payload,
    )


def verify_recovery_trust(
    envelope_or_payload: Union[EnvelopeResult, dict[str, Any]],
    expected_b: dict[str, Any],
    expected_credential_id: Optional[str] = None,
) -> bool:
    """Strictly verify that an artifact payload binds the full expected Common Binding B and fresh credential ID."""
    payload = (
        envelope_or_payload.artifact_payload
        if isinstance(envelope_or_payload, EnvelopeResult)
        else envelope_or_payload
    )

    if not isinstance(expected_b, dict):
        raise RecoveryProtocolError("expected_b must be a dictionary")

    if set(expected_b.keys()) != set(B_KEYS):
        raise RecoveryProtocolError(
            "expected_b must contain exactly the 10 B keys (no extra or missing keys)"
        )

    for k in B_KEYS:
        if payload.get(k) != expected_b[k]:
            raise RecoveryProtocolError(f"recovery trust verification failed: B key '{k}' mismatch")

    if expected_credential_id is not None:
        if payload.get("fresh_credential_id") != expected_credential_id:
            raise RecoveryProtocolError(
                f"recovery trust verification failed: fresh_credential_id mismatch: '{payload.get('fresh_credential_id')}' != '{expected_credential_id}'"
            )

    return True


def verify_recovery_envelope(
    raw_or_dict: Union[bytes, str, dict[str, Any]],
    key: bytes,
    opts: Optional[dict[str, Any]] = None,
    *,
    expected_b: Optional[dict[str, Any]] = None,
) -> EnvelopeResult:
    """Verify an incoming recovery signing envelope against key K and require full expected B trust binding."""
    if not isinstance(key, bytes) or len(key) != 32:
        raise RecoveryProtocolError("recovery verification key must be exactly 32 bytes")

    if isinstance(raw_or_dict, (bytes, str)):
        raw_b = raw_or_dict if isinstance(raw_or_dict, bytes) else raw_or_dict.encode("utf-8")
        envelope = strict_load_json(raw_b, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
        env_raw = raw_b
    elif isinstance(raw_or_dict, dict):
        envelope = raw_or_dict
        env_raw = bytes_for(envelope, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
    else:
        raise RecoveryProtocolError("envelope must be dict, bytes, or str")

    if tuple(envelope.keys()) != ENVELOPE_KEYS:
        raise RecoveryProtocolError("invalid envelope keys or order")

    validate_hex64(envelope["sha256"], "envelope sha256")
    validate_machine_id(envelope["signing_credential_id"], "signing_credential_id")
    validate_hex64(envelope["signature"], "envelope signature")

    art_text = envelope["artifact"]
    if not isinstance(art_text, str) or not art_text.endswith("\n") or art_text.endswith("\n\n"):
        raise RecoveryProtocolError("envelope artifact must be string ending with exactly one LF")

    art_bytes = art_text.encode("utf-8")
    if hashlib.sha256(art_bytes).hexdigest() != envelope["sha256"]:
        raise RecoveryProtocolError("envelope sha256 does not match SHA-256 of artifact bytes")

    payload_res = parse_recovery_artifact(art_bytes, opts)
    payload = payload_res.value

    ver = payload["contract_version"]
    env_limit = (
        MAX_REPLAY_REQUEST_BYTES
        if ver == "bw07-recovery-replay-request-v1"
        else (
            MAX_REPLAY_RESPONSE_BYTES
            if ver == "bw07-recovery-replay-ack-v1"
            else MAX_CONTROL_PAYLOAD_BYTES
        )
    )
    if len(env_raw) > env_limit:
        raise RecoveryProtocolError(f"envelope exceeds quota of {env_limit} bytes for {ver}")

    if envelope["signing_credential_id"] != payload["fresh_credential_id"]:
        raise RecoveryProtocolError(
            "envelope signing_credential_id does not match artifact fresh_credential_id"
        )

    expected_sig = inner_signature(
        key,
        payload["contract_version"],
        payload["operation_id"],
        payload["fresh_credential_id"],
        envelope["sha256"],
    )

    if not hmac.compare_digest(envelope["signature"], expected_sig):
        raise RecoveryProtocolError("invalid recovery signature")

    # Trust verification against expected B context
    target_b = (
        expected_b
        or (opts.get("expected_b") if opts else None)
        or (opts.get("pinned_b") if opts else None)
    )
    if target_b is None:
        raise RecoveryProtocolError(
            "verify_recovery_envelope requires full expected_b context binding"
        )
    verify_recovery_trust(payload, target_b)

    if opts:
        pinned_cred = opts.get("pinned_credential_id")
        if pinned_cred is not None and pinned_cred != envelope["signing_credential_id"]:
            raise RecoveryProtocolError(
                f"signing credential mismatch with pinned_credential_id: '{envelope['signing_credential_id']}' != '{pinned_cred}'"
            )

    return EnvelopeResult(
        value=envelope,
        raw=env_raw,
        sha256=sha256(env_raw),
        signature=envelope["signature"],
        artifact_payload=payload,
    )


def check_first_publication_expiry(issued_at_ms: int, expires_at_ms: int, now_ms: int) -> bool:
    """Validate server-side deadline for first durable publication."""
    issued = safe_nonnegative_int(issued_at_ms, "issued_at_ms")
    expires = safe_nonnegative_int(expires_at_ms, "expires_at_ms")
    now = safe_nonnegative_int(now_ms, "now_ms")

    if expires != issued + PAIR_EXPIRY_MS:
        raise RecoveryProtocolError(f"expires_at_ms must equal issued_at_ms + {PAIR_EXPIRY_MS}")

    if now >= expires:
        raise RecoveryProtocolError("first publication expired")

    return True


def validate_control_retry(original_raw: bytes, retry_raw: bytes) -> bool:
    """Validate durable control retry byte-for-byte identity. Divergent reuse rejects."""
    if not isinstance(original_raw, bytes) or not isinstance(retry_raw, bytes):
        raise RecoveryProtocolError("control retry comparison requires bytes")
    if original_raw != retry_raw:
        raise RecoveryProtocolError("control retry bytes diverged; conflicting reuse rejected")
    return True


def validate_challenge_nonce(attestation_challenge_nonce: str, pair_nonce: str) -> bool:
    """Validate that attestation challenge_nonce equals the retained pair nonce."""
    validate_hex64(attestation_challenge_nonce, "challenge_nonce")
    validate_hex64(pair_nonce, "pair nonce")
    if attestation_challenge_nonce != pair_nonce:
        raise RecoveryProtocolError("attestation challenge_nonce does not match pair nonce")
    return True


def validate_replay_request_headers(
    sent_at_ms: int,
    artifact_nonce: str,
    headers: dict[str, str],
    server_now_ms: int,
    window_sec: int = 30,
    *,
    request_envelope_bytes: Optional[bytes] = None,
) -> bool:
    """Validate replay request headers against artifact nonce/timestamp, actual W bytes, and mandatory freshness."""
    safe_nonnegative_int(sent_at_ms, "sent_at_ms")
    validate_hex64(artifact_nonce, "artifact_nonce")
    if not isinstance(headers, dict):
        raise RecoveryProtocolError("headers must be a dict")

    raw_keys = list(headers.keys())
    lower_keys = [k.lower() for k in raw_keys]
    if len(lower_keys) != len(set(lower_keys)):
        raise RecoveryProtocolError("duplicate header with different case")

    lower_headers = {k.lower(): v for k, v in headers.items()}

    if not isinstance(request_envelope_bytes, bytes):
        raise RecoveryProtocolError("request_envelope_bytes actual transmitted W is required")
    hdr_body_sha = lower_headers.get("x-tt-body-sha256")
    if hdr_body_sha is None:
        raise RecoveryProtocolError("missing X-TT-Body-SHA256 header")
    validate_hex64(hdr_body_sha, "X-TT-Body-SHA256")
    if hdr_body_sha != hashlib.sha256(request_envelope_bytes).hexdigest():
        raise RecoveryProtocolError(
            "X-TT-Body-SHA256 does not match SHA256(W) transmitted request envelope"
        )

    hdr_nonce = lower_headers.get("x-tt-nonce")
    if hdr_nonce is None:
        raise RecoveryProtocolError("missing X-TT-Nonce header")
    if hdr_nonce != artifact_nonce:
        raise RecoveryProtocolError("X-TT-Nonce header does not match artifact nonce")

    hdr_ts_raw = lower_headers.get("x-tt-timestamp")
    if hdr_ts_raw is None:
        raise RecoveryProtocolError("missing X-TT-Timestamp header")
    if not isinstance(hdr_ts_raw, str) or not re.fullmatch(r"0|[1-9][0-9]*", hdr_ts_raw):
        raise RecoveryProtocolError(
            "X-TT-Timestamp must be exact decimal string without signs, leading zeros, or whitespace"
        )
    hdr_ts = int(hdr_ts_raw)

    expected_ts = sent_at_ms // 1000
    if hdr_ts != expected_ts:
        raise RecoveryProtocolError(
            f"X-TT-Timestamp {hdr_ts} does not equal floor(sent_at_ms / 1000) {expected_ts}"
        )

    server_now = safe_nonnegative_int(server_now_ms, "server_now_ms")
    window = safe_nonnegative_int(window_sec, "window_sec")
    if window > 30:
        raise RecoveryProtocolError(
            "window_sec cannot exceed the frozen 30-second freshness window"
        )
    server_ts = server_now // 1000
    if abs(server_ts - hdr_ts) > window:
        raise RecoveryProtocolError(
            f"replay request timestamp {hdr_ts} outside ±{window}s server freshness window"
        )

    return True


def validate_cursor_transition(
    cursor_before: int, cursor_after: int, last_submitted_starting_sequence: int
) -> bool:
    """Validate replay cursor transition."""
    cb = safe_nonnegative_int(cursor_before, "cursor_before")
    ca = safe_nonnegative_int(cursor_after, "cursor_after")
    last_seq = safe_nonnegative_int(
        last_submitted_starting_sequence, "last_submitted_starting_sequence"
    )

    if ca != last_seq:
        raise RecoveryProtocolError(
            f"cursor_after ({ca}) must equal last submitted event's starting sequence ({last_seq})"
        )
    if ca <= cb:
        raise RecoveryProtocolError(
            f"cursor_after ({ca}) must be strictly greater than cursor_before ({cb}) (no empty-batch advancement)"
        )

    return True


def validate_replay_wire_bindings(
    v_bytes: bytes,
    w_bytes: bytes,
    a_bytes: bytes,
    z_bytes: bytes,
    *,
    request_headers: dict[str, str],
    response_headers: dict[str, str],
    recovery_ack_payload: dict[str, Any],
    inner_ack_payload: dict[str, Any],
    pending_receipt_sha256: Optional[str] = None,
    pending_nonce: Optional[str] = None,
    pending_cursor_before: Optional[int] = None,
    pending_cursor_after: Optional[int] = None,
    pending_batch_id: Optional[str] = None,
    pending_generation_id: Optional[str] = None,
    pending_fence: Optional[int] = None,
    pending_final_sequence: Optional[int] = None,
    pending_b: Optional[dict[str, Any]] = None,
    shared_v1_verified: bool = False,
    isolated_loopback: bool = False,
) -> bool:
    """Pure check adapter for V, W, A, Z byte-domain SHA-256 bindings."""
    if not all(isinstance(b, bytes) for b in (v_bytes, w_bytes, a_bytes, z_bytes)):
        raise RecoveryProtocolError("V, W, A, Z must all be bytes")

    if len(v_bytes) > MAX_REPLAY_BATCH_BYTES:
        raise RecoveryProtocolError(f"V bytes exceeds {MAX_REPLAY_BATCH_BYTES} byte limit")
    try:
        v_obj = json.loads(v_bytes.decode("utf-8"))
        if isinstance(v_obj, dict) and "events" in v_obj and isinstance(v_obj["events"], list):
            if len(v_obj["events"]) > MAX_REPLAY_BATCH_EVENTS:
                raise RecoveryProtocolError(
                    f"V batch events exceeds {MAX_REPLAY_BATCH_EVENTS} event limit"
                )
    except Exception as err:
        if isinstance(err, RecoveryProtocolError):
            raise

    if len(w_bytes) > MAX_REPLAY_REQUEST_BYTES:
        raise RecoveryProtocolError(f"W bytes exceeds {MAX_REPLAY_REQUEST_BYTES} byte limit")
    if len(a_bytes) > MAX_REPLAY_ACK_DECODED_BYTES:
        raise RecoveryProtocolError(f"A bytes exceeds {MAX_REPLAY_ACK_DECODED_BYTES} byte limit")
    if len(z_bytes) > MAX_REPLAY_RESPONSE_BYTES:
        raise RecoveryProtocolError(f"Z bytes exceeds {MAX_REPLAY_RESPONSE_BYTES} byte limit")

    if not isinstance(request_headers, dict):
        raise RecoveryProtocolError("request_headers is required")
    if not isinstance(response_headers, dict):
        raise RecoveryProtocolError("response_headers is required")
    if not isinstance(recovery_ack_payload, dict):
        raise RecoveryProtocolError("recovery_ack_payload is required")
    if not isinstance(inner_ack_payload, dict):
        raise RecoveryProtocolError("inner_ack_payload is required")

    def _check_case_headers(hdrs: dict[str, str], name: str) -> dict[str, str]:
        raw_keys = list(hdrs.keys())
        low_keys = [k.lower() for k in raw_keys]
        if len(low_keys) != len(set(low_keys)):
            raise RecoveryProtocolError(f"duplicate header with different case in {name}")
        return {k.lower(): v for k, v in hdrs.items()}

    low_req = _check_case_headers(request_headers, "request_headers")
    low_resp = _check_case_headers(response_headers, "response_headers")

    sha_v = hashlib.sha256(v_bytes).hexdigest()
    sha_w = hashlib.sha256(w_bytes).hexdigest()
    sha_a = hashlib.sha256(a_bytes).hexdigest()
    sha_z = hashlib.sha256(z_bytes).hexdigest()

    req_body_sha = low_req.get("x-tt-body-sha256")
    if req_body_sha is None or req_body_sha != sha_w:
        raise RecoveryProtocolError(
            f"request X-TT-Body-SHA256 '{req_body_sha}' does not match SHA256(W) '{sha_w}'"
        )

    resp_ack_sha = low_resp.get("x-tt-ack-body-sha256")
    if resp_ack_sha is None:
        raise RecoveryProtocolError("response X-TT-ACK-Body-SHA256 is required")
    if resp_ack_sha == sha_z:
        raise RecoveryProtocolError(
            "response X-TT-ACK-Body-SHA256 matches SHA256(Z); it must match SHA256(A)"
        )
    if resp_ack_sha != sha_a:
        raise RecoveryProtocolError(
            f"response X-TT-ACK-Body-SHA256 '{resp_ack_sha}' does not match SHA256(A) '{sha_a}'"
        )

    if recovery_ack_payload.get("request_sha256") != sha_w:
        raise RecoveryProtocolError(
            f"recovery ACK request_sha256 '{recovery_ack_payload.get('request_sha256')}' does not match SHA256(W) '{sha_w}'"
        )
    if recovery_ack_payload.get("batch_body_sha256") != sha_v:
        raise RecoveryProtocolError(
            f"recovery ACK batch_body_sha256 '{recovery_ack_payload.get('batch_body_sha256')}' does not match SHA256(V) '{sha_v}'"
        )

    if inner_ack_payload.get("request_body_sha256") != sha_w:
        raise RecoveryProtocolError(
            f"inner v1 ACK request_body_sha256 '{inner_ack_payload.get('request_body_sha256')}' does not match SHA256(W) '{sha_w}'"
        )

    # Mandatory caller's pending/current-attempt context verification
    if not isinstance(shared_v1_verified, bool):
        raise RecoveryProtocolError("shared_v1_verified must be a boolean")
    required_pending = {
        "pending_receipt_sha256": pending_receipt_sha256,
        "pending_nonce": pending_nonce,
        "pending_cursor_before": pending_cursor_before,
        "pending_cursor_after": pending_cursor_after,
        "pending_batch_id": pending_batch_id,
        "pending_generation_id": pending_generation_id,
        "pending_fence": pending_fence,
        "pending_final_sequence": pending_final_sequence,
    }
    for name, val in required_pending.items():
        if val is None:
            raise RecoveryProtocolError(f"{name} is required for replay wire binding validation")
    validate_hex64(pending_receipt_sha256, "pending_receipt_sha256")
    validate_hex64(pending_nonce, "pending_nonce")
    validate_machine_id(pending_batch_id, "pending_batch_id")
    validate_machine_id(pending_generation_id, "pending_generation_id")
    safe_nonnegative_int(pending_cursor_before, "pending_cursor_before")
    safe_nonnegative_int(pending_cursor_after, "pending_cursor_after")
    safe_positive_int(pending_fence, "pending_fence")
    safe_nonnegative_int(pending_final_sequence, "pending_final_sequence")
    if not isinstance(inner_ack_payload.get("generation_id"), str):
        raise RecoveryProtocolError("inner_ack_payload generation_id is required")
    if inner_ack_payload.get("fence") is None:
        raise RecoveryProtocolError("inner_ack_payload fence is required")
    # The frozen v1 ACK wire body has no ``final_sequence``; its coverage field is
    # ``committed_through_sequence``. The expected pending context keeps the internal name
    # ``final_sequence`` meaning the last batch-covered endpoint (including a gap range end),
    # never a generation seal.
    if inner_ack_payload.get("committed_through_sequence") is None:
        raise RecoveryProtocolError("inner_ack_payload committed_through_sequence is required")
    validate_machine_id(inner_ack_payload.get("generation_id"), "inner generation_id")
    safe_positive_int(inner_ack_payload.get("fence"), "inner fence")
    safe_nonnegative_int(
        inner_ack_payload.get("committed_through_sequence"), "inner committed_through_sequence"
    )
    if not isinstance(pending_b, dict):
        raise RecoveryProtocolError("pending_b current attempt binding is required")
    validated_pending_b = validate_b(pending_b, {"isolated_loopback": isolated_loopback})
    for k in B_KEYS:
        if recovery_ack_payload.get(k) != validated_pending_b.get(k):
            raise RecoveryProtocolError(
                f"recovery ACK binding field '{k}' does not match pending current attempt B"
            )

    if recovery_ack_payload.get("receipt_sha256") != pending_receipt_sha256:
        raise RecoveryProtocolError("recovery ACK receipt_sha256 does not match pending receipt")
    if recovery_ack_payload.get("nonce") != pending_nonce:
        raise RecoveryProtocolError("recovery ACK nonce does not match pending nonce")
    if recovery_ack_payload.get("cursor_before") != pending_cursor_before:
        raise RecoveryProtocolError("recovery ACK cursor_before does not match pending cursor")
    if recovery_ack_payload.get("cursor_after") != pending_cursor_after:
        raise RecoveryProtocolError("recovery ACK cursor_after does not match pending cursor")
    if recovery_ack_payload.get("batch_id") != pending_batch_id:
        raise RecoveryProtocolError("recovery ACK batch_id does not match pending batch_id")
    if inner_ack_payload.get("generation_id") != pending_generation_id:
        raise RecoveryProtocolError(
            "inner v1 ACK generation_id does not match pending generation_id"
        )
    if inner_ack_payload.get("fence") != pending_fence:
        raise RecoveryProtocolError("inner v1 ACK fence does not match pending fence")
    if inner_ack_payload.get("committed_through_sequence") < pending_final_sequence:
        raise RecoveryProtocolError(
            "inner v1 ACK committed_through_sequence does not cover pending final_sequence"
        )

    return True
