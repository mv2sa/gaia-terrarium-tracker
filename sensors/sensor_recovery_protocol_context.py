"""Context and predecessor artifact validation for the BW-07 recovery protocol.

This module validates that recovery artifacts bind to exact approved Owner inputs,
retained dependencies, coherent sequence nonces, and strictly higher fences.
"""

from __future__ import annotations

import hashlib
from typing import Any, Optional

from sensors.sensor_assignment_v3 import bytes_for
from sensors.sensor_recovery_protocol_artifacts import (
    canonical_owner_input,
    canonical_recovery_artifact,
    parse_recovery_artifact,
)
from sensors.sensor_recovery_protocol_transport import recovery_switch_digests
from sensors.sensor_recovery_protocol_types import (
    ARTIFACT_SUFFIX_KEYS,
    B_KEYS,
    ENVELOPE_KEYS,
    MAX_REPLAY_REQUEST_BYTES,
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
    safe_nonnegative_int,
    strict_load_json,
)

_KNOWN_ARTIFACT_MARKERS = tuple(
    f'"contract_version":"{version}"'.encode("ascii") for version in sorted(ARTIFACT_SUFFIX_KEYS)
)


def _reparse_semantic_bytes(
    raw_b: bytes, opts: Optional[dict[str, Any]] = None
) -> tuple[dict[str, Any], str]:
    """Re-canonicalize raw bytes and return (payload, digest); a wrapper claim is never trusted.

    Known artifact versions are fully validated here; an unsupported version is returned
    structurally so the dispatcher owns the rejection (and its error contract).
    """
    if b"bw07-recovery-owner-input-v1" in raw_b:
        res = canonical_owner_input(raw_b, opts)
        return res.value, res.sha256
    if any(marker in raw_b for marker in _KNOWN_ARTIFACT_MARKERS):
        res = parse_recovery_artifact(raw_b, opts)
        return res.value, res.sha256
    parsed = strict_load_json(raw_b, lf=True, limit=MAX_REPLAY_REQUEST_BYTES)
    return parsed, hashlib.sha256(raw_b).hexdigest()


def _context_opts(context: Any) -> dict[str, Any]:
    return {
        "isolated_loopback": isinstance(context, dict) and context.get("isolated_loopback") is True
    }


def _get_payload_and_sha(
    artifact: Any, opts: Optional[dict[str, Any]] = None
) -> tuple[dict[str, Any], str]:
    if isinstance(artifact, EnvelopeResult):
        env = strict_load_json(artifact.raw, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
        if tuple(env.keys()) != ENVELOPE_KEYS:
            raise RecoveryProtocolError("EnvelopeResult envelope keys or order invalid")
        if artifact.value != env:
            raise RecoveryProtocolError("EnvelopeResult value does not match raw envelope bytes")
        if artifact.sha256 != hashlib.sha256(artifact.raw).hexdigest():
            raise RecoveryProtocolError("EnvelopeResult sha256 does not match raw envelope bytes")
        art_text = env["artifact"]
        if not isinstance(art_text, str):
            raise RecoveryProtocolError("envelope artifact must be string")
        art_bytes = art_text.encode("utf-8")
        if hashlib.sha256(art_bytes).hexdigest() != env["sha256"]:
            raise RecoveryProtocolError("envelope sha256 does not match artifact bytes")
        payload, digest = _reparse_semantic_bytes(art_bytes, opts)
        if artifact.artifact_payload != payload:
            raise RecoveryProtocolError(
                "EnvelopeResult artifact_payload does not match reparsed artifact"
            )
        return payload, digest

    if isinstance(artifact, CanonicalResult):
        if artifact.sha256 != hashlib.sha256(artifact.raw).hexdigest():
            raise RecoveryProtocolError("CanonicalResult sha256 does not match raw bytes")
        payload, digest = _reparse_semantic_bytes(artifact.raw, opts)
        if artifact.value != payload:
            raise RecoveryProtocolError("CanonicalResult value does not match reparsed bytes")
        return payload, digest

    if isinstance(artifact, dict):
        if "artifact" in artifact and "signature" in artifact:
            # Envelope dictionary form
            art_text = artifact["artifact"]
            if not isinstance(art_text, str):
                raise RecoveryProtocolError("envelope artifact must be string")
            computed_sha = hashlib.sha256(art_text.encode("utf-8")).hexdigest()
            if artifact.get("sha256") and artifact["sha256"] != computed_sha:
                raise RecoveryProtocolError("envelope sha256 does not match artifact bytes")
            parsed = parse_recovery_artifact(art_text.encode("utf-8"), opts)
            return parsed.value, computed_sha

        if "value" in artifact and isinstance(artifact["value"], dict):
            # Wrapper dictionary form: re-canonicalize the value; never trust wrapper sha
            val = artifact["value"]
            if val.get("contract_version") == "bw07-recovery-owner-input-v1":
                res = canonical_owner_input(val, opts)
            else:
                res = canonical_recovery_artifact(val, opts)
            if artifact.get("sha256") and artifact["sha256"] != res.sha256:
                raise RecoveryProtocolError(
                    "wrapper sha256 does not match canonical artifact digest"
                )
            return res.value, res.sha256

        if artifact.get("contract_version") == "bw07-recovery-owner-input-v1":
            res = canonical_owner_input(artifact, opts)
            return res.value, res.sha256

        res = canonical_recovery_artifact(artifact, opts)
        return res.value, res.sha256

    if isinstance(artifact, (bytes, str)):
        raw_b = artifact if isinstance(artifact, bytes) else artifact.encode("utf-8")
        return _reparse_semantic_bytes(raw_b, opts)

    raise RecoveryProtocolError("unsupported artifact format in context validation")


def validate_recovery_pair_context(pair_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(pair_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-pair-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-pair-v1")

    if "owner_input" not in context or context["owner_input"] is None:
        raise RecoveryProtocolError(
            "context validation for bw07-recovery-pair-v1 requires 'owner_input'"
        )

    owner_doc, owner_sha = _get_payload_and_sha(context["owner_input"], opts)
    if payload.get("owner_input_sha256") != owner_sha:
        raise RecoveryProtocolError(
            "payload owner_input_sha256 does not match canonical owner_input"
        )

    for k in (
        "recovery_id",
        "recovery_root_id",
        "installation_id",
        "archive_sha256",
        "dla_root_sha256",
        "endpoint",
    ):
        if payload.get(k) != owner_doc.get(k):
            raise RecoveryProtocolError(f"payload B field '{k}' does not match owner_input")

    matching_nodes = [
        n for n in owner_doc.get("nodes", []) if n["node_id"] == payload.get("node_id")
    ]
    if not matching_nodes:
        raise RecoveryProtocolError(
            f"node '{payload.get('node_id')}' not registered in owner_input"
        )
    approved_node = matching_nodes[0]

    if payload.get("fresh_credential_id") != approved_node["fresh_credential_id"]:
        raise RecoveryProtocolError(
            "payload fresh_credential_id does not match owner_input approved credential"
        )
    if payload.get("operation_id") != approved_node["operation_id"]:
        raise RecoveryProtocolError(
            "payload operation_id does not match owner_input approved operation"
        )

    approved_q = {(q["terrarium_id"], q["label"]): q for q in approved_node.get("scopes", [])}
    pair_scopes = {(q["terrarium_id"], q["label"]): q for q in payload.get("scopes", [])}
    if set(pair_scopes.keys()) != set(approved_q.keys()):
        raise RecoveryProtocolError("pair scopes do not match approved owner_input scopes")
    for sc, q in pair_scopes.items():
        if q != approved_q[sc]:
            raise RecoveryProtocolError(f"pair scope {sc} does not match approved Q specification")

    if "now_ms" in context and context["now_ms"] is not None:
        now_ms = safe_nonnegative_int(context["now_ms"], "now_ms")
        if now_ms < payload["issued_at_ms"] or now_ms >= payload["expires_at_ms"]:
            raise RecoveryProtocolError("pair artifact has expired or is premature")

    return True


def validate_recovery_attestation_context(att_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(att_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-attestation-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-attestation-v1")

    if "pair" not in context or context["pair"] is None:
        raise RecoveryProtocolError("context validation for attestation requires 'pair'")
    pair_doc, pair_sha = _get_payload_and_sha(context["pair"], opts)
    if pair_doc.get("contract_version") != "bw07-recovery-pair-v1":
        raise RecoveryProtocolError("attestation context pair must be bw07-recovery-pair-v1")

    for k in B_KEYS:
        if payload.get(k) != pair_doc.get(k):
            raise RecoveryProtocolError(f"attestation B field '{k}' does not match pair")

    if payload.get("pair_sha256") != pair_sha:
        raise RecoveryProtocolError("attestation pair_sha256 does not match context pair SHA-256")
    if payload.get("challenge_nonce") != pair_doc.get("nonce"):
        raise RecoveryProtocolError("attestation challenge_nonce does not match pair nonce")

    pair_scopes = {(q["terrarium_id"], q["label"]) for q in pair_doc.get("scopes", [])}
    active_scopes = {
        (a["pointer"]["terrarium_id"], a["pointer"]["label"])
        for a in payload.get("active_assignments", [])
    }
    if active_scopes != pair_scopes:
        raise RecoveryProtocolError(
            "attestation active_assignments scopes do not match approved owner scopes"
        )

    fence_scopes = {(f["terrarium_id"], f["label"]) for f in payload.get("max_known_fences", [])}
    if fence_scopes != pair_scopes:
        raise RecoveryProtocolError("attestation max_known_fences must cover all approved scopes")

    return True


def _assert_attestation_binds_pair(
    att_doc: dict[str, Any], pair_doc: dict[str, Any], pair_sha: str, label: str
) -> None:
    for k in B_KEYS:
        if att_doc.get(k) != pair_doc.get(k):
            raise RecoveryProtocolError(f"{label} attestation B field '{k}' does not match pair")
    if att_doc.get("pair_sha256") != pair_sha:
        raise RecoveryProtocolError(f"{label} attestation pair_sha256 does not match pair digest")
    if att_doc.get("challenge_nonce") != pair_doc.get("nonce"):
        raise RecoveryProtocolError(
            f"{label} attestation challenge_nonce does not match pair nonce"
        )


def _assert_authorization_binds_prerequisites(
    auth_doc: dict[str, Any], pair_doc: dict[str, Any], pair_sha: str, att_sha: str
) -> None:
    for k in B_KEYS:
        if auth_doc.get(k) != pair_doc.get(k):
            raise RecoveryProtocolError(f"receipt authorization B field '{k}' does not match pair")
    if auth_doc.get("pair_sha256") != pair_sha:
        raise RecoveryProtocolError("receipt authorization pair_sha256 does not match pair digest")
    if auth_doc.get("attestation_sha256") != att_sha:
        raise RecoveryProtocolError(
            "receipt authorization attestation_sha256 does not match attestation digest"
        )
    if auth_doc.get("expires_at_ms") != pair_doc.get("expires_at_ms"):
        raise RecoveryProtocolError(
            "receipt authorization must inherit exact pair expires_at_ms deadline"
        )


def validate_recovery_authorization_context(auth_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(auth_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-authorization-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-authorization-v1")

    if "pair" not in context or context["pair"] is None:
        raise RecoveryProtocolError("context validation for authorization requires 'pair'")
    if "attestation" not in context or context["attestation"] is None:
        raise RecoveryProtocolError("context validation for authorization requires 'attestation'")

    pair_doc, pair_sha = _get_payload_and_sha(context["pair"], opts)
    att_doc, att_sha = _get_payload_and_sha(context["attestation"], opts)
    if pair_doc.get("contract_version") != "bw07-recovery-pair-v1":
        raise RecoveryProtocolError("authorization context pair must be bw07-recovery-pair-v1")
    if att_doc.get("contract_version") != "bw07-recovery-attestation-v1":
        raise RecoveryProtocolError(
            "authorization context attestation must be bw07-recovery-attestation-v1"
        )

    for k in B_KEYS:
        if payload.get(k) != pair_doc.get(k):
            raise RecoveryProtocolError(f"authorization B field '{k}' does not match pair")

    if payload.get("pair_sha256") != pair_sha:
        raise RecoveryProtocolError("authorization pair_sha256 does not match context pair SHA-256")
    if payload.get("attestation_sha256") != att_sha:
        raise RecoveryProtocolError(
            "authorization attestation_sha256 does not match context attestation SHA-256"
        )
    if payload.get("expires_at_ms") != pair_doc.get("expires_at_ms"):
        raise RecoveryProtocolError("authorization must inherit exact pair expires_at_ms deadline")

    _assert_attestation_binds_pair(att_doc, pair_doc, pair_sha, "authorization")
    approved_active = {
        (a["pointer"]["terrarium_id"], a["pointer"]["label"])
        for a in att_doc.get("active_assignments", [])
    }
    approved_pair = {(q["terrarium_id"], q["label"]) for q in pair_doc.get("scopes", [])}
    for extra_scope in sorted(approved_active - approved_pair):
        raise RecoveryProtocolError(
            f"authorization attestation contains active assignment scope {extra_scope} not in approved pair scopes"
        )

    if "now_ms" in context and context["now_ms"] is not None:
        now_ms = safe_nonnegative_int(context["now_ms"], "now_ms")
        if now_ms >= payload["expires_at_ms"]:
            raise RecoveryProtocolError("authorization first publication deadline has expired")

    # Old pointers exactly attested
    att_active_pointers = [a["pointer"] for a in att_doc.get("active_assignments", [])]
    if payload.get("old_assignments") != att_active_pointers:
        raise RecoveryProtocolError(
            "authorization old_assignments must exactly match attested active assignments"
        )

    # Historical seals preserved
    if payload.get("historical_seals") != att_doc.get("historical_seals"):
        raise RecoveryProtocolError(
            "authorization historical_seals must exactly match attested historical seals"
        )

    approved_q = {(q["terrarium_id"], q["label"]): q for q in pair_doc.get("scopes", [])}
    new_scopes = {(p["terrarium_id"], p["label"]) for p in payload.get("new_assignments", [])}
    if new_scopes != set(approved_q.keys()):
        raise RecoveryProtocolError(
            "authorization new_assignments scopes must match approved owner scopes"
        )

    old_gen_ids = {p["generation_id"] for p in payload.get("old_assignments", [])} | {
        s["pointer"]["generation_id"] for s in payload.get("historical_seals", [])
    }
    seen_new_gens: set[str] = set()

    for new_p in payload.get("new_assignments", []):
        sc = (new_p["terrarium_id"], new_p["label"])
        q = approved_q[sc]
        if new_p["config_revision"] != q["config_revision"]:
            raise RecoveryProtocolError(
                f"new assignment {sc} config revision differs from approved Q"
            )
        if new_p["calibration_revision"] != q["calibration_revision"]:
            raise RecoveryProtocolError(
                f"new assignment {sc} calibration revision differs from approved Q"
            )

        if new_p["generation_id"] in old_gen_ids:
            raise RecoveryProtocolError(
                f"new_assignment generation_id '{new_p['generation_id']}' must be completely fresh"
            )
        if new_p["generation_id"] in seen_new_gens:
            raise RecoveryProtocolError(
                f"duplicate generation_id '{new_p['generation_id']}' in new_assignments"
            )
        seen_new_gens.add(new_p["generation_id"])

        max_archived = q["max_archived_fence"]
        att_fence = next(
            f["max_known_fence"]
            for f in att_doc.get("max_known_fences", [])
            if (f["terrarium_id"], f["label"]) == sc
        )
        old_fence = next(
            p["fence"]
            for p in payload.get("old_assignments", [])
            if (p["terrarium_id"], p["label"]) == sc
        )

        if new_p["fence"] <= max_archived:
            raise RecoveryProtocolError(
                f"new generation fence {new_p['fence']} must exceed archived fence {max_archived}"
            )
        if new_p["fence"] <= att_fence:
            raise RecoveryProtocolError(
                f"new generation fence {new_p['fence']} must exceed attested max fence {att_fence}"
            )
        if new_p["fence"] <= old_fence:
            raise RecoveryProtocolError(
                f"new generation fence {new_p['fence']} must exceed previous active fence {old_fence}"
            )

    return True


def validate_recovery_receipt_context(receipt_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(receipt_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-activation-receipt-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-activation-receipt-v1")

    if "pair" not in context or context["pair"] is None:
        raise RecoveryProtocolError("context validation for activation receipt requires 'pair'")
    if "attestation" not in context or context["attestation"] is None:
        raise RecoveryProtocolError(
            "context validation for activation receipt requires 'attestation'"
        )
    if "authorization" not in context or context["authorization"] is None:
        raise RecoveryProtocolError(
            "context validation for activation receipt requires 'authorization'"
        )

    pair_doc, pair_sha = _get_payload_and_sha(context["pair"], opts)
    att_doc, att_sha = _get_payload_and_sha(context["attestation"], opts)
    auth_doc, auth_sha = _get_payload_and_sha(context["authorization"], opts)
    if pair_doc.get("contract_version") != "bw07-recovery-pair-v1":
        raise RecoveryProtocolError("receipt context pair must be bw07-recovery-pair-v1")
    if att_doc.get("contract_version") != "bw07-recovery-attestation-v1":
        raise RecoveryProtocolError(
            "receipt context attestation must be bw07-recovery-attestation-v1"
        )
    if auth_doc.get("contract_version") != "bw07-recovery-authorization-v1":
        raise RecoveryProtocolError(
            "receipt context authorization must be bw07-recovery-authorization-v1"
        )

    for k in B_KEYS:
        if payload.get(k) != pair_doc.get(k):
            raise RecoveryProtocolError(f"receipt B field '{k}' does not match pair")

    if payload.get("pair_sha256") != pair_sha:
        raise RecoveryProtocolError("receipt pair_sha256 does not match context pair SHA-256")
    if payload.get("attestation_sha256") != att_sha:
        raise RecoveryProtocolError(
            "receipt attestation_sha256 does not match context attestation SHA-256"
        )
    if payload.get("authorization_sha256") != auth_sha:
        raise RecoveryProtocolError(
            "receipt authorization_sha256 does not match context authorization SHA-256"
        )

    _assert_attestation_binds_pair(att_doc, pair_doc, pair_sha, "receipt")
    _assert_authorization_binds_prerequisites(auth_doc, pair_doc, pair_sha, att_sha)
    # Enforce the full authorization semantics (approved revisions, fresh generations, higher fences).
    validate_recovery_authorization_context(
        context["authorization"],
        {
            "pair": context["pair"],
            "attestation": context["attestation"],
            "isolated_loopback": opts["isolated_loopback"],
        },
    )

    if payload.get("new_assignments") != auth_doc.get("new_assignments"):
        raise RecoveryProtocolError(
            "receipt new_assignments must match authorization new_assignments"
        )

    # Old seals: exactly active closing seals (final_sequence >= counter_at_attestation) + immutable historical seals
    expected_seals_count = len(att_doc.get("historical_seals", [])) + len(
        att_doc.get("active_assignments", [])
    )
    if len(payload.get("old_seals", [])) != expected_seals_count:
        raise RecoveryProtocolError(
            f"receipt old_seals count ({len(payload.get('old_seals', []))}) must exactly equal historical seals ({len(att_doc.get('historical_seals', []))}) plus active closing seals ({len(att_doc.get('active_assignments', []))})"
        )

    for hist_s in att_doc.get("historical_seals", []):
        match = next(
            (
                s
                for s in payload.get("old_seals", [])
                if (s["pointer"]["producer_id"], s["pointer"]["generation_id"])
                == (hist_s["pointer"]["producer_id"], hist_s["pointer"]["generation_id"])
            ),
            None,
        )
        if match is None:
            raise RecoveryProtocolError("receipt old_seals missing immutable historical seal")
        if match["final_sequence"] != hist_s["final_sequence"]:
            raise RecoveryProtocolError(
                "receipt old_seals modified immutable historical seal final sequence"
            )
        if match["pointer"] != hist_s["pointer"]:
            raise RecoveryProtocolError(
                "receipt old_seals modified immutable historical seal pointer"
            )

    for act_obs in att_doc.get("active_assignments", []):
        match = next(
            (
                s
                for s in payload.get("old_seals", [])
                if (s["pointer"]["producer_id"], s["pointer"]["generation_id"])
                == (act_obs["pointer"]["producer_id"], act_obs["pointer"]["generation_id"])
            ),
            None,
        )
        if match is None:
            raise RecoveryProtocolError("receipt old_seals missing active-generation closing seal")
        if match["final_sequence"] < act_obs["counter_at_attestation"]:
            raise RecoveryProtocolError(
                f"closing seal sequence {match['final_sequence']} must be >= attested counter {act_obs['counter_at_attestation']}"
            )
        if match["pointer"] != act_obs["pointer"]:
            raise RecoveryProtocolError(
                "closing seal pointer does not match attested active pointer"
            )

    # Recompute switch digests directly from validated content; never trust caller wrapper
    sw_res = recovery_switch_digests(
        b={k: payload[k] for k in B_KEYS},
        node_id=payload["node_id"],
        new_assignments=payload["new_assignments"],
        pair_sha256=pair_sha,
        authorization_sha256=auth_sha,
        old_seals=payload["old_seals"],
        local_sample_high_water=payload["local_sample_high_water"],
        opts=opts,
    )
    if payload.get("active_map_sha256") != sw_res.active_map_sha256:
        raise RecoveryProtocolError(
            "receipt active_map_sha256 does not match computed switch active map digest"
        )
    if payload.get("transport_binding_sha256") != sw_res.transport_binding_sha256:
        raise RecoveryProtocolError(
            "receipt transport_binding_sha256 does not match computed switch transport digest"
        )
    if payload.get("switch_record_sha256") != sw_res.switch_record_sha256:
        raise RecoveryProtocolError(
            "receipt switch_record_sha256 does not match computed switch record digest"
        )

    return True


def validate_recovery_activation_ack_context(ack_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(ack_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-activation-ack-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-activation-ack-v1")

    if "authorization" not in context or context["authorization"] is None:
        raise RecoveryProtocolError(
            "context validation for activation ACK requires 'authorization'"
        )
    if "receipt" not in context or context["receipt"] is None:
        raise RecoveryProtocolError("context validation for activation ACK requires 'receipt'")

    auth_doc, auth_sha = _get_payload_and_sha(context["authorization"], opts)
    receipt_doc, rec_sha = _get_payload_and_sha(context["receipt"], opts)
    if auth_doc.get("contract_version") != "bw07-recovery-authorization-v1":
        raise RecoveryProtocolError(
            "activation ACK context authorization must be bw07-recovery-authorization-v1"
        )
    if receipt_doc.get("contract_version") != "bw07-recovery-activation-receipt-v1":
        raise RecoveryProtocolError(
            "activation ACK context receipt must be bw07-recovery-activation-receipt-v1"
        )

    for k in B_KEYS:
        if payload.get(k) != receipt_doc.get(k):
            raise RecoveryProtocolError(
                f"activation ACK binding field '{k}' does not match receipt"
            )

    if payload.get("authorization_sha256") != auth_sha:
        raise RecoveryProtocolError("activation ACK authorization_sha256 mismatch")
    if payload.get("receipt_sha256") != rec_sha:
        raise RecoveryProtocolError("activation ACK receipt_sha256 mismatch")
    if payload.get("active_map_sha256") != receipt_doc.get("active_map_sha256"):
        raise RecoveryProtocolError("activation ACK active_map_sha256 mismatch")
    if payload.get("transport_binding_sha256") != receipt_doc.get("transport_binding_sha256"):
        raise RecoveryProtocolError("activation ACK transport_binding_sha256 mismatch")

    # The authorization actually used must be the one embedded in the receipt, not merely rehashed.
    for k in B_KEYS:
        if auth_doc.get(k) != receipt_doc.get(k):
            raise RecoveryProtocolError(
                f"activation ACK authorization binding field '{k}' does not match receipt"
            )
    if auth_doc.get("pair_sha256") != receipt_doc.get("pair_sha256"):
        raise RecoveryProtocolError(
            "activation ACK authorization pair_sha256 does not match receipt"
        )
    if auth_doc.get("attestation_sha256") != receipt_doc.get("attestation_sha256"):
        raise RecoveryProtocolError(
            "activation ACK authorization attestation_sha256 does not match receipt"
        )

    return True


def validate_recovery_replay_request_context(req_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(req_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-replay-request-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-replay-request-v1")

    if "receipt" not in context or context["receipt"] is None:
        raise RecoveryProtocolError("context validation for replay request requires 'receipt'")
    receipt_doc, rec_sha = _get_payload_and_sha(context["receipt"], opts)
    if receipt_doc.get("contract_version") != "bw07-recovery-activation-receipt-v1":
        raise RecoveryProtocolError(
            "replay request context receipt must be bw07-recovery-activation-receipt-v1"
        )

    for k in B_KEYS:
        if payload.get(k) != receipt_doc.get(k):
            raise RecoveryProtocolError(
                f"replay request binding field '{k}' does not match receipt"
            )

    if payload.get("receipt_sha256") != rec_sha:
        raise RecoveryProtocolError("replay request receipt_sha256 mismatch")

    return True


def validate_recovery_replay_ack_context(ack_artifact: Any, context: dict[str, Any]) -> bool:
    opts = _context_opts(context)
    payload, _ = _get_payload_and_sha(ack_artifact, opts)
    if payload.get("contract_version") != "bw07-recovery-replay-ack-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-replay-ack-v1")

    if "replay_request" not in context or context["replay_request"] is None:
        raise RecoveryProtocolError("context validation for replay ACK requires 'replay_request'")
    if "receipt" not in context or context["receipt"] is None:
        raise RecoveryProtocolError("context validation for replay ACK requires 'receipt'")

    req_doc, req_sha = _get_payload_and_sha(context["replay_request"], opts)
    receipt_doc, rec_sha = _get_payload_and_sha(context["receipt"], opts)
    if req_doc.get("contract_version") != "bw07-recovery-replay-request-v1":
        raise RecoveryProtocolError(
            "replay ACK context replay_request must be bw07-recovery-replay-request-v1"
        )
    if receipt_doc.get("contract_version") != "bw07-recovery-activation-receipt-v1":
        raise RecoveryProtocolError(
            "replay ACK context receipt must be bw07-recovery-activation-receipt-v1"
        )

    envelope_input = context.get("request_envelope")
    if envelope_input is None:
        raise RecoveryProtocolError(
            "request_envelope actual signed bytes are required for replay ACK context validation"
        )
    env_bytes = _replay_envelope_bytes(envelope_input)
    env = strict_load_json(env_bytes, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
    if tuple(env.keys()) != ENVELOPE_KEYS:
        raise RecoveryProtocolError("request_envelope keys or order invalid")
    art_text = env["artifact"]
    if not isinstance(art_text, str):
        raise RecoveryProtocolError("request_envelope artifact must be string")
    art_bytes = art_text.encode("utf-8")
    if hashlib.sha256(art_bytes).hexdigest() != env["sha256"]:
        raise RecoveryProtocolError("request_envelope sha256 does not match artifact bytes")
    parsed_req = parse_recovery_artifact(art_bytes, opts)
    if parsed_req.sha256 != req_sha:
        raise RecoveryProtocolError("request_envelope does not contain the replay request artifact")
    transmitted_sha = hashlib.sha256(env_bytes).hexdigest()

    for k in B_KEYS:
        if payload.get(k) != receipt_doc.get(k):
            raise RecoveryProtocolError(f"replay ACK binding field '{k}' does not match receipt")
        if req_doc.get(k) != receipt_doc.get(k):
            raise RecoveryProtocolError(
                f"replay request binding field '{k}' does not match receipt"
            )

    if payload.get("request_sha256") != transmitted_sha:
        raise RecoveryProtocolError(
            "replay ACK request_sha256 mismatch with SHA256(W) transmitted request envelope"
        )
    if payload.get("receipt_sha256") != rec_sha:
        raise RecoveryProtocolError("replay ACK receipt_sha256 mismatch")
    if payload.get("nonce") != req_doc.get("nonce"):
        raise RecoveryProtocolError(
            "replay ACK nonce does not echo the replay request attempt nonce"
        )
    if payload.get("cursor_before") != req_doc.get("cursor_before"):
        raise RecoveryProtocolError("replay ACK cursor_before mismatch")
    if payload.get("cursor_after") != req_doc.get("cursor_after"):
        raise RecoveryProtocolError("replay ACK cursor_after mismatch")

    return True


def _replay_envelope_bytes(envelope_input: Any) -> bytes:
    """Extract the actual transmitted signed request-envelope bytes for a replay attempt."""
    if isinstance(envelope_input, EnvelopeResult):
        return envelope_input.raw
    if isinstance(envelope_input, bytes):
        return envelope_input
    if isinstance(envelope_input, str):
        return envelope_input.encode("utf-8")
    if isinstance(envelope_input, dict):
        if "artifact" in envelope_input and "signature" in envelope_input:
            return bytes_for(envelope_input, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
        if "value" in envelope_input and isinstance(envelope_input["value"], dict):
            return bytes_for(envelope_input["value"], lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
    raise RecoveryProtocolError(
        "request_envelope actual signed bytes are required for replay ACK context validation"
    )


def validate_recovery_artifact_context(
    payload_or_artifact: Any,
    context: dict[str, Any],
) -> bool:
    """Validate a recovery artifact against its required predecessor and dependency context."""
    if not isinstance(context, dict):
        raise RecoveryProtocolError("context must be a dictionary")

    payload, _ = _get_payload_and_sha(payload_or_artifact, _context_opts(context))
    version = payload.get("contract_version")

    if version == "bw07-recovery-pair-v1":
        return validate_recovery_pair_context(payload, context)
    if version == "bw07-recovery-attestation-v1":
        return validate_recovery_attestation_context(payload, context)
    if version == "bw07-recovery-authorization-v1":
        return validate_recovery_authorization_context(payload, context)
    if version == "bw07-recovery-activation-receipt-v1":
        return validate_recovery_receipt_context(payload, context)
    if version == "bw07-recovery-activation-ack-v1":
        return validate_recovery_activation_ack_context(payload, context)
    if version == "bw07-recovery-replay-request-v1":
        return validate_recovery_replay_request_context(payload, context)
    if version == "bw07-recovery-replay-ack-v1":
        return validate_recovery_replay_ack_context(payload, context)

    raise RecoveryProtocolError(f"unsupported contract_version '{version}' for context validation")
