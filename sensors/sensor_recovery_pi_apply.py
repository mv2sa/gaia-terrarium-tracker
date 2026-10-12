"""Atomic authorization application and receipt generation for BW-07 recovery.

Executes a single atomic SQLite transaction using TransitionStore semantics:
commits counter/tail seals, switches capture pointers with strictly higher fences,
persists receipt bytes, and cuts over the trust epoch. Drift blocks the switch.

All three predecessor control artifacts (pair, attestation, authorization) must be
actually signed envelopes verified with the pinned fresh key against the B binding
persisted at attestation, and must exactly match the persisted pair/attestation
digests. A missing attested row never permits a direct switch.
"""

from __future__ import annotations

import os
import sqlite3
import time
from typing import Any, Callable, Optional, Union

from sensors.sensor_recovery_protocol import (
    B_KEYS,
    CanonicalResult,
    EnvelopeResult,
    RecoveryProtocolError,
    canonical_recovery_artifact,
    parse_recovery_artifact,
    recovery_switch_digests,
    sign_recovery_envelope,
    validate_recovery_activation_ack_context,
    validate_recovery_authorization_context,
    validate_recovery_receipt_context,
)

from sensors.sensor_recovery_pi_attest import (
    RecoveryDisabledError,
    RecoveryStateError,
    binding_from_row,
    get_historical_seals,
    get_outbox_sequence,
    get_sample_high_water,
    peek_envelope_payload,
    row_to_pointer,
    verify_signed_artifact,
)
from sensors.sensor_recovery_pi_schema import init_recovery_schema
from sensors.sensor_transition_store import TransitionStore


class RecoveryDriftError(RuntimeError):
    """Raised when local database state drifts between attestation and apply."""


_NONTERMINAL_OPERATION_STATES = ("fetched", "staged", "acknowledged", "switched")


def _int_clock(clock: Optional[Callable[[], float]]) -> Callable[[], int]:
    """Wrap a float clock as an integer-seconds clock for TransitionStore."""
    source = clock or time.time
    return lambda: int(source())


def _validate_apply_preconditions(
    database: sqlite3.Connection,
    att_doc: dict[str, Any],
    auth_doc: dict[str, Any],
    known_fences: Optional[dict[tuple[str, str], int]],
) -> None:
    """Authenticated immutability recheck that MUST run immediately after BEGIN IMMEDIATE.

    The shared completion helper invokes this as its mandatory ``validate`` hook on the same
    connection, *before* any counter seal or capture-pointer write. It refuses on active
    pointer drift, a leftover staged assignment, a nonterminal transition operation, drifted
    historical seals, or a new fence that is not strictly higher than every database-known
    issued fence.

    Counter/coverage validation is intentionally NOT performed here: the shared helper's
    ``_closing_seals`` derives the real ``sensor_outbox_sequences.last_sequence`` and refuses
    (``outbox exceeds seal``) after these structural preconditions pass, inside the same
    transaction. ``_assert_apply_preconditions`` retains the full guard for direct use.
    """
    active_rows = database.execute(
        "SELECT terrarium_id,label,slot,producer_id,generation_id,fence,"
        "config_revision_id,config_revision_sha256,calibration_revision_id,"
        "calibration_revision_sha256,config_hex,calibration_hex "
        "FROM sensor_capture_assignments WHERE slot='active' "
        "ORDER BY terrarium_id,label"
    ).fetchall()
    current_pointers = [row_to_pointer(r) for r in active_rows]
    att_pointers = [a["pointer"] for a in att_doc.get("active_assignments", [])]
    if current_pointers != att_pointers:
        raise RecoveryDriftError("Active capture pointers drifted between attestation and apply")

    if database.execute(
        "SELECT 1 FROM sensor_capture_assignments WHERE slot='staged' LIMIT 1"
    ).fetchone():
        raise RecoveryStateError("leftover staged capture assignment blocks recovery apply")

    has_ops = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_config_transition_operations'"
    ).fetchone()
    if has_ops:
        placeholders = ",".join("?" for _ in _NONTERMINAL_OPERATION_STATES)
        if database.execute(
            f"SELECT 1 FROM sensor_config_transition_operations WHERE state IN ({placeholders}) LIMIT 1",
            _NONTERMINAL_OPERATION_STATES,
        ).fetchone():
            raise RecoveryStateError("nonterminal transition operation blocks recovery apply")

    if get_historical_seals(database) != att_doc.get("historical_seals", []):
        raise RecoveryDriftError("Historical seals drifted between attestation and apply")

    for new_p in auth_doc["new_assignments"]:
        t_id = new_p["terrarium_id"]
        lbl = new_p["label"]
        max_row = database.execute(
            "SELECT COALESCE(MAX(fence), 0) FROM sensor_capture_assignments WHERE terrarium_id=? AND label=?",
            (t_id, lbl),
        ).fetchone()
        cur_max_fence = int(max_row[0]) if max_row else 0
        if known_fences and (t_id, lbl) in known_fences:
            cur_max_fence = max(cur_max_fence, known_fences[(t_id, lbl)])
        if new_p["fence"] <= cur_max_fence:
            raise RecoveryDriftError(
                f"New fence {new_p['fence']} for {(t_id, lbl)} is not strictly higher than database max fence {cur_max_fence}"
            )


def _assert_apply_preconditions(
    database: sqlite3.Connection,
    att_doc: dict[str, Any],
    auth_doc: dict[str, Any],
    known_fences: Optional[dict[tuple[str, str], int]],
) -> list[dict[str, Any]]:
    """Full boundary guard: structural preconditions plus counter/coverage, direct use.

    Returns the closing active seals (pointer + actual counter) for the receipt. The shared
    completion helper uses :func:`_validate_apply_preconditions` for the pre-write boundary
    and its own ``_closing_seals`` for the counter/coverage refusals; this wrapper keeps the
    complete independent guard available to callers and focused tests.
    """
    _validate_apply_preconditions(database, att_doc, auth_doc, known_fences)

    closing_active_seals = []
    has_outbox = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_outbox'"
    ).fetchone()
    for a in att_doc.get("active_assignments", []):
        ptr = a["pointer"]
        cur_seq = get_outbox_sequence(database, ptr["producer_id"], ptr["generation_id"])
        if cur_seq < a["counter_at_attestation"]:
            raise RecoveryDriftError(
                f"Outbox counter dropped for {ptr['producer_id']}/{ptr['generation_id']}: "
                f"{cur_seq} < {a['counter_at_attestation']}"
            )

    for old_p in auth_doc["old_assignments"]:
        final_seq = get_outbox_sequence(database, old_p["producer_id"], old_p["generation_id"])
        if has_outbox:
            max_outbox_row = database.execute(
                "SELECT COALESCE(MAX(sequence), 0) FROM sensor_outbox WHERE producer_id=? AND generation_id=?",
                (old_p["producer_id"], old_p["generation_id"]),
            ).fetchone()
            max_outbox_seq = int(max_outbox_row[0]) if max_outbox_row else 0
            if max_outbox_seq > final_seq:
                raise RecoveryDriftError(
                    f"Outbox contains sequences ({max_outbox_seq}) exceeding sequence counter ({final_seq})"
                )
        closing_active_seals.append({"pointer": old_p, "final_sequence": final_seq})
    return closing_active_seals


def _receipt_old_seals(
    att_doc: dict[str, Any],
    auth_doc: dict[str, Any],
    database: sqlite3.Connection,
) -> list[dict[str, Any]]:
    """Assemble the receipt's complete old_seals (historical + actual closing active)."""
    closing = []
    for old_p in auth_doc["old_assignments"]:
        final_seq = get_outbox_sequence(database, old_p["producer_id"], old_p["generation_id"])
        closing.append({"pointer": old_p, "final_sequence": final_seq})
    seals = list(att_doc.get("historical_seals", [])) + closing
    seals.sort(
        key=lambda s: (
            s["pointer"]["terrarium_id"].encode("utf-8"),
            s["pointer"]["label"].encode("utf-8"),
            s["pointer"]["producer_id"].encode("utf-8"),
            s["pointer"]["generation_id"].encode("utf-8"),
        )
    )
    return seals


def _persist_receipt_and_trust(
    connection: sqlite3.Connection,
    *,
    att_doc: dict[str, Any],
    auth_doc: dict[str, Any],
    auth_sha: str,
    pair_sha: str,
    att_sha: str,
    op_id: str,
    context: dict[str, Any],
    candidate_key: bytes,
    nonce_factory: Optional[Callable[[], str]],
    clock: Optional[Callable[[], float]],
    isolated_loopback: bool,
    opts: dict[str, Any],
) -> tuple[CanonicalResult, EnvelopeResult]:
    """Build the receipt and persist receipt/trust atomically.

    Invoked by ``complete_recovery_switch`` inside its BEGIN IMMEDIATE transaction after the
    mandatory ``validate`` hook, counter seals, and the pointer switch have run; any failure
    rolls the whole switch back. It must not commit or roll back: the shared completion helper
    owns the transaction boundary.
    """
    receipt_seals = _receipt_old_seals(att_doc, auth_doc, connection)
    sample_high_water = get_sample_high_water(connection)
    b_dict = {k: auth_doc[k] for k in B_KEYS}
    sw_digests = recovery_switch_digests(
        b=b_dict,
        node_id=auth_doc["node_id"],
        new_assignments=auth_doc["new_assignments"],
        pair_sha256=pair_sha,
        authorization_sha256=auth_sha,
        old_seals=receipt_seals,
        local_sample_high_water=sample_high_water,
        opts=opts,
    )

    nonce_fn = nonce_factory or (lambda: os.urandom(32).hex())
    receipt_doc = {
        "contract_version": "bw07-recovery-activation-receipt-v1",
        **b_dict,
        "state": "switched",
        "nonce": nonce_fn(),
        "pair_sha256": pair_sha,
        "attestation_sha256": att_sha,
        "authorization_sha256": auth_sha,
        "old_seals": receipt_seals,
        "new_assignments": auth_doc["new_assignments"],
        "active_map_sha256": sw_digests.active_map_sha256,
        "transport_binding_sha256": sw_digests.transport_binding_sha256,
        "local_sample_high_water": sample_high_water,
        "switch_record_sha256": sw_digests.switch_record_sha256,
    }
    receipt_res = canonical_recovery_artifact(receipt_doc, opts)

    validate_recovery_receipt_context(
        receipt_res,
        {
            "pair": context["pair"],
            "attestation": context["attestation"],
            "authorization": context["authorization"],
            "isolated_loopback": isolated_loopback,
        },
    )
    receipt_env = sign_recovery_envelope(receipt_res, candidate_key, opts)

    now_ms = int((clock or time.time)() * 1000)
    connection.execute(
        "UPDATE sensor_recovery_state SET "
        "state='switched', authorization_sha256=?, receipt_sha256=?, receipt_bytes=?, "
        "active_map_sha256=?, transport_binding_sha256=?, switch_record_sha256=?, local_sample_high_water=?, "
        "switched_at_ms=?, updated_at_ms=? WHERE operation_id=?",
        (
            auth_sha,
            receipt_res.sha256,
            receipt_res.bytes,
            sw_digests.active_map_sha256,
            sw_digests.transport_binding_sha256,
            sw_digests.switch_record_sha256,
            sample_high_water,
            now_ms,
            now_ms,
            op_id,
        ),
    )

    for seal in receipt_seals:
        p = seal["pointer"]
        connection.execute(
            "INSERT INTO sensor_recovery_replay_state ("
            "operation_id, producer_id, generation_id, terrarium_id, label, fence, "
            "final_sequence, cursor, status, updated_at_ms"
            ") VALUES (?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(operation_id, producer_id, generation_id) DO UPDATE SET "
            "final_sequence=excluded.final_sequence, updated_at_ms=excluded.updated_at_ms",
            (
                op_id,
                p["producer_id"],
                p["generation_id"],
                p["terrarium_id"],
                p["label"],
                p["fence"],
                seal["final_sequence"],
                0,
                "in_progress",
                now_ms,
            ),
        )

    return receipt_res, receipt_env


def apply_recovery_authorization(
    database: sqlite3.Connection,
    authorization_envelope: Union[EnvelopeResult, dict[str, Any], bytes, str],
    *,
    candidate_key: bytes,
    context: dict[str, Any],
    clock: Optional[Callable[[], float]] = None,
    nonce_factory: Optional[Callable[[], str]] = None,
    step: Optional[Callable[[str, sqlite3.Connection], None]] = None,
    known_fences: Optional[dict[tuple[str, str], int]] = None,
    enabled: bool = False,
    isolated_loopback: bool = False,
) -> tuple[CanonicalResult, EnvelopeResult]:
    """Execute ONE atomic SQLite transaction applying recovery authorization.

    The authorization, pair, and attestation must be actually signed envelopes.
    They are verified with the fresh candidate key against the B binding persisted
    by attestation before any mutation; a missing attested row is rejected.

    Default-off: raises RecoveryDisabledError if enabled is False.
    Drift blocks switch. Crash before commit rolls back wholly to old state.
    """
    if not enabled:
        raise RecoveryDisabledError("Recovery is disabled by default")

    if not isinstance(context, dict):
        raise RecoveryProtocolError("authorization context is required")

    init_recovery_schema(database)

    opts = {"isolated_loopback": isolated_loopback}

    # 1. Untrusted structural peek only to locate the persisted attested row.
    auth_peek = peek_envelope_payload(authorization_envelope, opts)
    op_id = auth_peek.get("operation_id")
    if not isinstance(op_id, str):
        raise RecoveryProtocolError("authorization envelope operation_id is required")

    row = database.execute(
        "SELECT state, pair_sha256, attestation_sha256, authorization_sha256, receipt_bytes, "
        "recovery_id, recovery_root_id, installation_id, endpoint, node_id, fresh_credential_id, operation_id, "
        "archive_sha256, dla_root_sha256, owner_input_sha256 "
        "FROM sensor_recovery_state WHERE operation_id=?",
        (op_id,),
    ).fetchone()
    if row is None:
        raise RecoveryStateError(f"no persisted attested row for operation_id {op_id}")

    expected_b = binding_from_row(row, 5)

    # 2. Cryptographic verification of ALL predecessor envelopes BEFORE any mutation.
    pair_env = verify_signed_artifact(
        context.get("pair"), candidate_key, opts, expected_b=expected_b, label="pair"
    )
    att_env = verify_signed_artifact(
        context.get("attestation"), candidate_key, opts, expected_b=expected_b, label="attestation"
    )
    auth_env = verify_signed_artifact(
        authorization_envelope, candidate_key, opts, expected_b=expected_b, label="authorization"
    )

    # 3. Exact local persisted digest and B binding.
    if pair_env.value["sha256"] != row[1]:
        raise RecoveryStateError("pair artifact digest does not match persisted attested row")
    if att_env.value["sha256"] != row[2]:
        raise RecoveryStateError(
            "attestation artifact digest does not match persisted attested row"
        )
    if att_env.artifact_payload.get("pair_sha256") != row[1]:
        raise RecoveryStateError("attestation does not bind the persisted pair digest")

    auth_res = canonical_recovery_artifact(auth_env.artifact_payload, opts)
    auth_doc = auth_res.value
    if auth_doc.get("contract_version") != "bw07-recovery-authorization-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-authorization-v1")

    # 4. Semantic context validation (after cryptographic authentication) using the
    #    verified envelopes, never the caller's raw context objects.
    validate_recovery_authorization_context(
        auth_env,
        {"pair": pair_env, "attestation": att_env, "isolated_loopback": isolated_loopback},
    )

    att_doc = att_env.artifact_payload

    # Check idempotent re-apply
    if row[0] in ("switched", "activated", "completed"):
        if row[3] != auth_res.sha256:
            raise RecoveryStateError(
                "operation_id already committed under different authorization SHA-256"
            )
        receipt_res = parse_recovery_artifact(bytes(row[4]), opts)
        receipt_env = sign_recovery_envelope(receipt_res, candidate_key, opts)
        return receipt_res, receipt_env

    pair_sha = pair_env.value["sha256"]
    att_sha = att_env.value["sha256"]

    # The shared completion helper applies the recovery-owned authenticated immutability
    # validation as its mandatory ``validate`` hook on the same connection, immediately after
    # BEGIN IMMEDIATE and BEFORE any counter-seal or capture-pointer write. Any drift and the
    # switch are therefore atomic. The caller's ``step`` callback is passed through unchanged
    # and is purely observational: it never performs authorization checks.
    from sensors.sensor_recovery_completion import complete_recovery_switch

    store = TransitionStore(database, clock=_int_clock(clock), step=step)

    def _persist(connection: sqlite3.Connection) -> tuple[CanonicalResult, EnvelopeResult]:
        return _persist_receipt_and_trust(
            connection,
            att_doc=att_doc,
            auth_doc=auth_doc,
            auth_sha=auth_res.sha256,
            pair_sha=pair_sha,
            att_sha=att_sha,
            op_id=op_id,
            context={"pair": pair_env, "attestation": att_env, "authorization": auth_env},
            candidate_key=candidate_key,
            nonce_factory=nonce_factory,
            clock=clock,
            isolated_loopback=isolated_loopback,
            opts=opts,
        )

    receipt_res, receipt_env = complete_recovery_switch(
        store,
        seal_owner=op_id,
        old_pointers=auth_doc["old_assignments"],
        new_assignments=auth_doc["new_assignments"],
        receipt_old_seals=_receipt_old_seals(att_doc, auth_doc, database),
        validate=lambda connection: _validate_apply_preconditions(
            connection, att_doc, auth_doc, known_fences
        ),
        persist=_persist,
        step=step,
    )

    return receipt_res, receipt_env


def acknowledge_activation(
    database: sqlite3.Connection,
    activation_ack_envelope: Union[EnvelopeResult, dict[str, Any], bytes, str],
    *,
    candidate_key: bytes,
    context: dict[str, Any],
    clock: Optional[Callable[[], float]] = None,
    enabled: bool = False,
    isolated_loopback: bool = False,
) -> bool:
    """Verify a signed activation ACK and advance epoch state to 'activated'.

    Requires the full signed context (authorization and receipt envelopes) to be
    verified with the fresh candidate key and to exactly match the persisted row.

    Default-off: raises RecoveryDisabledError if enabled is False.
    """
    if not enabled:
        raise RecoveryDisabledError("Recovery is disabled by default")

    if not isinstance(context, dict):
        raise RecoveryProtocolError("activation ACK context is required")

    init_recovery_schema(database)

    opts = {"isolated_loopback": isolated_loopback}
    ack_peek = peek_envelope_payload(activation_ack_envelope, opts)
    op_id = ack_peek.get("operation_id")
    if not isinstance(op_id, str):
        raise RecoveryProtocolError("activation ACK envelope operation_id is required")

    row = database.execute(
        "SELECT state, pair_sha256, attestation_sha256, authorization_sha256, receipt_sha256, "
        "active_map_sha256, transport_binding_sha256, receipt_bytes, "
        "recovery_id, recovery_root_id, installation_id, endpoint, node_id, fresh_credential_id, operation_id, "
        "archive_sha256, dla_root_sha256, owner_input_sha256 "
        "FROM sensor_recovery_state WHERE operation_id=?",
        (op_id,),
    ).fetchone()

    if not row:
        raise RecoveryStateError(f"No recovery state found for operation_id {op_id}")

    if row[0] not in ("switched", "activated", "completed"):
        raise RecoveryStateError(f"Cannot acknowledge activation in state {row[0]}")

    existing_state = row[0]
    expected_b = binding_from_row(row, 8)

    ack_env = verify_signed_artifact(
        activation_ack_envelope, candidate_key, opts, expected_b=expected_b, label="activation ACK"
    )
    auth_env = verify_signed_artifact(
        context.get("authorization"),
        candidate_key,
        opts,
        expected_b=expected_b,
        label="authorization",
    )
    receipt_env = verify_signed_artifact(
        context.get("receipt"), candidate_key, opts, expected_b=expected_b, label="receipt"
    )

    if auth_env.value["sha256"] != row[3]:
        raise RecoveryStateError("signed authorization does not match persisted state")
    if receipt_env.value["sha256"] != row[4]:
        raise RecoveryStateError("signed receipt does not match persisted state")

    ack_doc = ack_env.artifact_payload
    if ack_doc.get("contract_version") != "bw07-recovery-activation-ack-v1":
        raise RecoveryProtocolError("Artifact must be bw07-recovery-activation-ack-v1")

    if existing_state in ("activated", "completed"):
        return True

    if ack_doc["authorization_sha256"] != row[3]:
        raise RecoveryStateError("Activation ACK authorization SHA-256 does not match state")
    if ack_doc["receipt_sha256"] != row[4]:
        raise RecoveryStateError("Activation ACK receipt SHA-256 does not match state")
    if ack_doc["active_map_sha256"] != row[5]:
        raise RecoveryStateError("Activation ACK active_map SHA-256 does not match state")
    if ack_doc["transport_binding_sha256"] != row[6]:
        raise RecoveryStateError("Activation ACK transport_binding SHA-256 does not match state")

    validate_recovery_activation_ack_context(
        ack_env,
        {
            "authorization": auth_env,
            "receipt": receipt_env,
            "isolated_loopback": isolated_loopback,
        },
    )

    now_ms = int((clock or time.time)() * 1000)
    database.execute(
        "UPDATE sensor_recovery_state SET state='activated', activation_ack_bytes=?, updated_at_ms=? WHERE operation_id=?",
        (ack_env.raw, now_ms, op_id),
    )
    database.commit()
    return True
