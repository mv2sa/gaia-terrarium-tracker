"""Attestation builder for BW-07 Raspberry Pi recovery.

Constructs canonical attestation artifacts binding local hardware/assignment state,
coherent outbox sequence counters, historical tail seals, and Pi-known issued fences.

Every incoming control artifact must be a *signed* recovery envelope whose HMAC is
verified with the pinned fresh candidate key and the Owner-pinned common binding B
before any persisted state is read or written. Bare canonical artifacts and semantic
context validators are never accepted as authentication.
"""

from __future__ import annotations

import os
import hashlib
import json
import sqlite3
import time
from typing import Any, Callable, Optional, Union

from sensors.sensor_recovery_protocol import (
    B_KEYS,
    ENVELOPE_KEYS,
    MAX_REPLAY_REQUEST_BYTES,
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
    canonical_recovery_artifact,
    parse_recovery_artifact,
    sign_recovery_envelope,
    strict_load_json,
    validate_recovery_attestation_context,
    verify_recovery_envelope,
)

from sensors.sensor_recovery_pi_schema import init_recovery_schema


class RecoveryDisabledError(RuntimeError):
    """Raised when recovery operations are invoked while recovery is disabled."""


class RecoveryAttestationError(RuntimeError):
    """Raised when local database state cannot form a valid attestation."""


class RecoveryStateError(RuntimeError):
    """Raised when recovery state transitions are invalid or conflicting."""


def verify_signed_artifact(
    artifact: Any,
    candidate_key: bytes,
    opts: Optional[dict[str, Any]],
    *,
    expected_b: dict[str, Any],
    label: str = "artifact",
) -> EnvelopeResult:
    """Strictly verify a signed recovery envelope with the fresh candidate key.

    Rejects bare canonical artifacts, wrapper dictionaries, and malformed input.
    Requires the full Owner-pinned B binding. Raises RecoveryProtocolError on any
    tamper, wrong key, wrong signer, or B mismatch, before any caller mutation.
    """
    if isinstance(artifact, EnvelopeResult):
        raw: Any = artifact.raw
    elif isinstance(artifact, (bytes, str)):
        raw = artifact
    elif isinstance(artifact, dict) and tuple(artifact.keys()) == ENVELOPE_KEYS:
        raw = artifact
    else:
        raise RecoveryProtocolError(
            f"{label} must be an actual signed recovery envelope, not a bare artifact"
        )
    return verify_recovery_envelope(raw, candidate_key, opts, expected_b=expected_b)


def peek_envelope_payload(artifact: Any, opts: Optional[dict[str, Any]]) -> dict[str, Any]:
    """Parse a signed envelope's artifact payload *without* trusting its signature.

    Used only to discover the operation and binding fields needed to locate the
    durable attested row; the envelope is cryptographically verified afterwards.
    """
    if isinstance(artifact, EnvelopeResult):
        env_doc = strict_load_json(artifact.raw, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
    elif isinstance(artifact, (bytes, str)):
        raw = artifact if isinstance(artifact, bytes) else artifact.encode("utf-8")
        env_doc = strict_load_json(raw, lf=False, limit=MAX_REPLAY_REQUEST_BYTES)
    elif isinstance(artifact, dict) and tuple(artifact.keys()) == ENVELOPE_KEYS:
        env_doc = artifact
    else:
        raise RecoveryProtocolError(
            "control artifact must be an actual signed recovery envelope, not a bare artifact"
        )
    return parse_recovery_artifact(env_doc["artifact"].encode("utf-8"), opts).value


def binding_from_row(row: tuple[Any, ...], offset: int = 0) -> dict[str, Any]:
    """Reconstruct the exact common binding B previously persisted for a row."""
    return {
        "recovery_id": row[offset + 0],
        "recovery_root_id": row[offset + 1],
        "installation_id": row[offset + 2],
        "endpoint": row[offset + 3],
        "node_id": row[offset + 4],
        "fresh_credential_id": row[offset + 5],
        "operation_id": row[offset + 6],
        "archive_sha256": row[offset + 7],
        "dla_root_sha256": row[offset + 8],
        "owner_input_sha256": row[offset + 9],
    }


def row_to_pointer(row: Any) -> dict[str, Any]:
    """Convert a database row into a canonical capture pointer (P)."""
    (
        terrarium_id,
        label,
        _slot,
        producer_id,
        generation_id,
        fence,
        cfg_id,
        cfg_sha,
        cal_id,
        cal_sha,
        cfg_hex,
        cal_hex,
    ) = row[:12]
    return {
        "terrarium_id": terrarium_id,
        "label": label,
        "producer_id": producer_id,
        "generation_id": generation_id,
        "fence": fence,
        "config_revision": {
            "id": cfg_id,
            "sha256": cfg_sha,
            "payload_hex": cfg_hex,
        },
        "calibration_revision": {
            "id": cal_id,
            "sha256": cal_sha,
            "payload_hex": cal_hex,
        },
    }


def get_outbox_sequence(database: sqlite3.Connection, producer_id: str, generation_id: str) -> int:
    """Return the coherent last_sequence recorded for a generation, or 0."""
    row = database.execute(
        "SELECT last_sequence FROM sensor_outbox_sequences WHERE producer_id=? AND generation_id=?",
        (producer_id, generation_id),
    ).fetchone()
    return int(row[0]) if row and row[0] is not None else 0


def get_sample_high_water(database: sqlite3.Connection) -> int:
    """Return the local sample high water mark."""
    table_exists = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_samples'"
    ).fetchone()
    if not table_exists:
        return 0
    row = database.execute("SELECT COALESCE(MAX(id), 0) FROM sensor_samples").fetchone()
    return int(row[0]) if row and row[0] is not None else 0


def get_historical_seals(
    database: sqlite3.Connection,
) -> list[dict[str, Any]]:
    """Return sorted historical seals S from database evidence."""
    table_exists = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_config_transition_sealed_assignments'"
    ).fetchone()
    rows = (
        database.execute(
            "SELECT operation_id,terrarium_id,label,producer_id,generation_id,fence,"
            "config_revision_id,config_revision_sha256,calibration_revision_id,"
            "calibration_revision_sha256,config_hex,calibration_hex,final_sequence "
            "FROM sensor_config_transition_sealed_assignments "
            "ORDER BY terrarium_id,label,producer_id,generation_id,operation_id"
        ).fetchall()
        if table_exists
        else []
    )

    seals = []
    by_generation: dict[tuple[str, str], dict[str, Any]] = {}
    for row in rows:
        key = (row[3], row[4])
        ptr = {
            "terrarium_id": row[1],
            "label": row[2],
            "producer_id": row[3],
            "generation_id": row[4],
            "fence": row[5],
            "config_revision": {
                "id": row[6],
                "sha256": row[7],
                "payload_hex": row[10],
            },
            "calibration_revision": {
                "id": row[8],
                "sha256": row[9],
                "payload_hex": row[11],
            },
        }
        seal = {"pointer": ptr, "final_sequence": int(row[12])}
        existing = by_generation.get(key)
        if existing is not None:
            detail = "conflicting" if existing != seal else "duplicate"
            raise RecoveryAttestationError(
                f"{detail} historical seal identity for "
                f"producer_id={key[0]!r}, generation_id={key[1]!r} "
                f"(transition operation_id={row[0]!r})"
            )
        by_generation[key] = seal
        seals.append(seal)

    # Gate3c's production evidence is split across the activation authorization,
    # activation receipt, and generation-seal tables. Its authorization retains the
    # old pointer's scalar/revision identities, while the receipt retains final
    # sequence watermarks. It does not retain revision bytes. Therefore a Gate3c
    # seal is attestable only when exact retired pointer/revision bytes are also
    # retained by the later v3 seal ledger; otherwise fail here, before authorization
    # or the irreversible switch can be attempted.
    has_generation_seals = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_generation_seals'"
    ).fetchone()
    has_epochs = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_activation_epochs'"
    ).fetchone()
    if has_generation_seals:
        gate3c_rows = database.execute(
            "SELECT activation_id,producer_id,generation_id,final_sequence "
            "FROM sensor_generation_seals ORDER BY activation_id,producer_id,generation_id"
        ).fetchall()
        seals_by_activation: dict[str, list[tuple[str, str, int]]] = {}
        for aid, pid, gid, final in gate3c_rows:
            seals_by_activation.setdefault(aid, []).append((pid, gid, final))
        for activation_id, producer_id, generation_id, final_sequence in gate3c_rows:
            key = (producer_id, generation_id)
            epoch = None
            if has_epochs:
                epoch = database.execute(
                    "SELECT authorization_json,receipt_json,node_id "
                    "FROM sensor_activation_epochs WHERE activation_id=?",
                    (activation_id,),
                ).fetchone()
            if not epoch or not epoch[1]:
                raise RecoveryAttestationError(
                    "Gate3c historical seal lacks committed activation receipt evidence: "
                    f"activation_id={activation_id!r}, producer_id={producer_id!r}, "
                    f"generation_id={generation_id!r}, final_sequence={final_sequence!r}"
                )
            try:
                authorization = strict_load_json(epoch[0].encode("utf-8"), lf=True)
                envelope = strict_load_json(epoch[1].encode("utf-8"), lf=False)
                if (
                    tuple(authorization)
                    != (
                        "contract_version",
                        "activation_id",
                        "node_id",
                        "expires_at",
                        "assignments",
                    )
                    or authorization.get("contract_version") != "bw07-staged-activation-v1"
                ):
                    raise ValueError("activation authorization has an invalid Gate3c shape")
                if (
                    authorization.get("activation_id") != activation_id
                    or authorization.get("node_id") != epoch[2]
                    or tuple(envelope)
                    != ("receipt", "receipt_sha256", "signature", "signing_credential_id")
                ):
                    raise ValueError("activation record identity or envelope shape mismatch")
                receipt_text = envelope["receipt"]
                if not isinstance(receipt_text, str):
                    raise ValueError("receipt payload is not text")
                if (
                    hashlib.sha256(receipt_text.encode("utf-8")).hexdigest()
                    != envelope["receipt_sha256"]
                ):
                    raise ValueError("receipt payload digest mismatch")
                receipt = strict_load_json(receipt_text.encode("utf-8"), lf=True)
                if (
                    tuple(receipt)
                    != (
                        "contract_version",
                        "activation_id",
                        "node_id",
                        "authorization_sha256",
                        "fence_grant_sha256",
                        "final_sample_high_water",
                        "old_producer_watermarks",
                        "new_generation_set",
                        "committed_at",
                    )
                    or receipt.get("contract_version") != "bw07-activation-receipt-v2"
                    or receipt.get("activation_id") != activation_id
                    or receipt.get("node_id") != epoch[2]
                    or receipt.get("authorization_sha256")
                    != hashlib.sha256(epoch[0].encode("utf-8")).hexdigest()
                ):
                    raise ValueError("receipt identity mismatch")
                watermarks = [
                    (item.get("producer_id"), item.get("generation_id"), item.get("final_sequence"))
                    for item in receipt["old_producer_watermarks"]
                ]
                if watermarks != seals_by_activation[activation_id]:
                    raise ValueError("receipt watermarks do not exactly match activation seals")
                auth_assignments = authorization["assignments"]
                if not isinstance(auth_assignments, list):
                    raise ValueError("activation assignments are not an array")
                auth_identities = [
                    (item.get("old_producer_id"), item.get("old_generation_id"))
                    for item in auth_assignments
                    if isinstance(item, dict)
                ]
                expected_identities = [
                    (pid, gid) for pid, gid, _ in seals_by_activation[activation_id]
                ]
                if len(auth_identities) != len(auth_assignments) or sorted(
                    auth_identities
                ) != sorted(expected_identities):
                    raise ValueError("authorization pointers do not exactly match activation seals")
                auth_entry = next(
                    item
                    for item in auth_assignments
                    if (item.get("old_producer_id"), item.get("old_generation_id")) == key
                )
            except (
                KeyError,
                TypeError,
                ValueError,
                json.JSONDecodeError,
                RecoveryProtocolError,
            ) as exc:
                raise RecoveryAttestationError(
                    "invalid Gate3c historical seal evidence for "
                    f"activation_id={activation_id!r}, producer_id={producer_id!r}, "
                    f"generation_id={generation_id!r}: {exc}"
                ) from exc

            retained = by_generation.get(key)
            if retained is None:
                raise RecoveryAttestationError(
                    "Gate3c historical seal has no retained exact pointer/revision evidence: "
                    f"activation_id={activation_id!r}, producer_id={producer_id!r}, "
                    f"generation_id={generation_id!r}, final_sequence={final_sequence!r}"
                )
            pointer = retained["pointer"]
            expected_auth = (
                pointer["terrarium_id"],
                pointer["label"],
                pointer["fence"],
                pointer["config_revision"]["id"],
                pointer["config_revision"]["sha256"],
                pointer["calibration_revision"]["id"],
                pointer["calibration_revision"]["sha256"],
            )
            actual_auth = (
                auth_entry.get("terrarium_id"),
                auth_entry.get("label"),
                auth_entry.get("old_fence"),
                auth_entry.get("old_config_revision_id"),
                auth_entry.get("old_config_revision_sha256"),
                auth_entry.get("old_calibration_revision_id"),
                auth_entry.get("old_calibration_revision_sha256"),
            )
            if actual_auth != expected_auth or retained["final_sequence"] != final_sequence:
                raise RecoveryAttestationError(
                    "conflicting Gate3c pointer or watermark evidence for "
                    f"activation_id={activation_id!r}, producer_id={producer_id!r}, "
                    f"generation_id={generation_id!r}"
                )

    return sorted(
        seals,
        key=lambda s: (
            s["pointer"]["terrarium_id"].encode("utf-8"),
            s["pointer"]["label"].encode("utf-8"),
            s["pointer"]["producer_id"].encode("utf-8"),
            s["pointer"]["generation_id"].encode("utf-8"),
        ),
    )


def get_max_known_fences(
    database: sqlite3.Connection,
    scopes: list[tuple[str, str]],
    known_fences: Optional[dict[tuple[str, str], int]] = None,
) -> list[dict[str, Any]]:
    """Return sorted max known fences F for each approved scope."""
    result = []
    for terrarium_id, label in scopes:
        max_fence = 0

        # 1. From capture assignments (both active and staged)
        row = database.execute(
            "SELECT COALESCE(MAX(fence), 0) FROM sensor_capture_assignments WHERE terrarium_id=? AND label=?",
            (terrarium_id, label),
        ).fetchone()
        if row and row[0]:
            max_fence = max(max_fence, int(row[0]))

        # 2. From historical sealed assignments if available
        has_sealed = database.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_config_transition_sealed_assignments'"
        ).fetchone()
        if has_sealed:
            row_sealed = database.execute(
                "SELECT COALESCE(MAX(fence), 0) FROM sensor_config_transition_sealed_assignments WHERE terrarium_id=? AND label=?",
                (terrarium_id, label),
            ).fetchone()
            if row_sealed and row_sealed[0]:
                max_fence = max(max_fence, int(row_sealed[0]))

        # 3. From explicit known fences map
        if known_fences and (terrarium_id, label) in known_fences:
            max_fence = max(max_fence, int(known_fences[(terrarium_id, label)]))

        result.append(
            {
                "terrarium_id": terrarium_id,
                "label": label,
                "max_known_fence": max_fence,
            }
        )

    return sorted(
        result,
        key=lambda f: (
            f["terrarium_id"].encode("utf-8"),
            f["label"].encode("utf-8"),
        ),
    )


def build_recovery_attestation(
    database: sqlite3.Connection,
    pair_envelope: Union[EnvelopeResult, dict[str, Any], bytes, str],
    *,
    candidate_key: bytes,
    expected_b: Optional[dict[str, Any]] = None,
    context: Optional[dict[str, Any]] = None,
    clock: Optional[Callable[[], float]] = None,
    nonce_factory: Optional[Callable[[], str]] = None,
    known_fences: Optional[dict[tuple[str, str], int]] = None,
    enabled: bool = False,
    isolated_loopback: bool = False,
) -> tuple[CanonicalResult, EnvelopeResult]:
    """Build canonical attestation and sign envelope from local Raspberry Pi state.

    The pair must arrive as an actually signed envelope verified with ``candidate_key``
    and the owner-pinned B before any mutation. A same-operation retry returns the
    byte-identical persisted artifact and envelope; any pair/B drift is rejected.

    Default-off: raises RecoveryDisabledError if enabled is False.
    """
    if not enabled:
        raise RecoveryDisabledError("Recovery is disabled by default")

    if not isinstance(expected_b, dict) or set(expected_b.keys()) != set(B_KEYS):
        raise RecoveryProtocolError("attestation requires the full Owner-pinned B context")

    opts = {"isolated_loopback": isolated_loopback}
    pair_env = verify_signed_artifact(
        pair_envelope, candidate_key, opts, expected_b=expected_b, label="pair"
    )

    pair_doc = pair_env.artifact_payload
    if pair_doc.get("contract_version") != "bw07-recovery-pair-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-pair-v1")

    pair_sha = pair_env.value["sha256"]
    op_id = pair_doc["operation_id"]

    # Authentication and B binding are established before even additive schema
    # initialization touches persistent state.
    init_recovery_schema(database)

    existing = database.execute(
        "SELECT state, pair_sha256, attestation_sha256, "
        "recovery_id, recovery_root_id, installation_id, endpoint, node_id, fresh_credential_id, operation_id, "
        "archive_sha256, dla_root_sha256, owner_input_sha256, attestation_envelope_bytes "
        "FROM sensor_recovery_state WHERE operation_id=?",
        (op_id,),
    ).fetchone()

    if existing is not None:
        if existing[0] != "attested":
            raise RecoveryStateError(
                f"cannot re-attest operation_id {op_id} in state {existing[0]}"
            )
        if existing[1] != pair_sha or binding_from_row(existing, 3) != expected_b:
            raise RecoveryStateError("attestation retry context drift for operation_id")
        stored_env = existing[13]
        if not stored_env:
            raise RecoveryStateError("attestation retry missing persisted signed envelope")
        att_env = verify_signed_artifact(
            bytes(stored_env), candidate_key, opts, expected_b=expected_b, label="attestation"
        )
        return canonical_recovery_artifact(att_env.artifact_payload, opts), att_env

    # Read active assignments
    rows = database.execute(
        "SELECT terrarium_id,label,slot,producer_id,generation_id,fence,"
        "config_revision_id,config_revision_sha256,calibration_revision_id,"
        "calibration_revision_sha256,config_hex,calibration_hex "
        "FROM sensor_capture_assignments WHERE slot='active' "
        "ORDER BY terrarium_id,label"
    ).fetchall()

    if not rows:
        raise RecoveryAttestationError("No active capture assignments found in database")

    active_assignments = []
    scopes = []
    for r in rows:
        ptr = row_to_pointer(r)
        counter = get_outbox_sequence(database, ptr["producer_id"], ptr["generation_id"])
        active_assignments.append({"pointer": ptr, "counter_at_attestation": counter})
        scopes.append((ptr["terrarium_id"], ptr["label"]))

    active_assignments.sort(
        key=lambda a: (
            a["pointer"]["terrarium_id"].encode("utf-8"),
            a["pointer"]["label"].encode("utf-8"),
        )
    )

    # Collect historical seals
    hist_seals = get_historical_seals(database)

    # Collect max known fences
    max_known_fences = get_max_known_fences(database, scopes, known_fences)

    # Read sample high water
    sample_high_water = get_sample_high_water(database)

    nonce_fn = nonce_factory or (lambda: os.urandom(32).hex())
    att_nonce = nonce_fn()

    att_doc = {
        "contract_version": "bw07-recovery-attestation-v1",
        **{k: pair_doc[k] for k in B_KEYS},
        "state": "attested",
        "nonce": att_nonce,
        "pair_sha256": pair_sha,
        "challenge_nonce": pair_doc["nonce"],
        "active_assignments": active_assignments,
        "historical_seals": hist_seals,
        "max_known_fences": max_known_fences,
        "local_sample_high_water": sample_high_water,
    }

    att_res = canonical_recovery_artifact(att_doc, opts)

    # Semantic context validation (after cryptographic authentication)
    validate_recovery_attestation_context(
        att_res,
        {
            "pair": pair_env,
            "isolated_loopback": isolated_loopback,
        },
    )

    att_env = sign_recovery_envelope(att_res, candidate_key, opts)

    # Record attestation state in SQLite
    now_ms = int((clock or time.time)() * 1000)
    database.execute(
        "INSERT INTO sensor_recovery_state ("
        "operation_id, recovery_id, recovery_root_id, installation_id, endpoint, node_id, fresh_credential_id, "
        "state, pair_sha256, attestation_sha256, authorization_sha256, receipt_sha256, receipt_bytes, "
        "active_map_sha256, transport_binding_sha256, switch_record_sha256, local_sample_high_water, "
        "switched_at_ms, created_at_ms, updated_at_ms, "
        "archive_sha256, dla_root_sha256, owner_input_sha256, attestation_envelope_bytes"
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            op_id,
            pair_doc["recovery_id"],
            pair_doc["recovery_root_id"],
            pair_doc["installation_id"],
            pair_doc["endpoint"],
            pair_doc["node_id"],
            pair_doc["fresh_credential_id"],
            "attested",
            pair_sha,
            att_res.sha256,
            "",
            "",
            b"",
            "",
            "",
            "",
            sample_high_water,
            0,
            now_ms,
            now_ms,
            pair_doc["archive_sha256"],
            pair_doc["dla_root_sha256"],
            pair_doc["owner_input_sha256"],
            att_env.raw,
        ),
    )
    database.commit()

    return att_res, att_env
