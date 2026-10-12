"""Shared helpers for BW-07 Raspberry Pi recovery tests.

Builds really signed recovery envelopes with the pinned fresh test key, initializes the
**real production schema** (TransitionStore + SensorOutboxStore + sensor_mapping), seeds a
realistic active capture assignment/outbox, and constructs the full
pair -> Pi attestation -> signed authorization -> Pi apply -> R1 ACK -> Pi replay chain.

Production-facing test helpers must never invent missing foreign keys or replacement
schemas; they initialize the same modules production uses with ``PRAGMA foreign_keys=ON``.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from typing import Any, Optional

from sensors.sensor_mapping import initialize_mapping, seed_active_assignments
from sensors.sensor_outbox import SensorOutboxStore
from sensors.sensor_recovery_pi_schema import init_recovery_schema
from sensors.sensor_transition_store import TransitionStore
from sensors.sensor_recovery_protocol import (
    PAIR_EXPIRY_MS,
    canonical_owner_input,
    canonical_recovery_artifact,
    sign_recovery_envelope,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
    make_b_fields,
    make_test_owner_input,
)

OPTS = {"isolated_loopback": True}


def owner_b() -> tuple[Any, dict[str, Any]]:
    owner_res = canonical_owner_input(make_test_owner_input())
    return owner_res, make_b_fields(owner_res.sha256)


def signed_pair(owner_sha: Optional[str] = None):
    """Return (pair_res, pair_env, pair_doc) signed with the pinned fresh test key."""
    if owner_sha is None:
        owner_sha = canonical_owner_input(make_test_owner_input()).sha256
    from sensors.test_sensor_recovery_protocol_fixtures import make_valid_pair_doc

    pair_doc = make_valid_pair_doc(owner_sha)
    pair_res = canonical_recovery_artifact(pair_doc, OPTS)
    pair_env = sign_recovery_envelope(pair_res, TEST_KEY, OPTS)
    return pair_res, pair_env, pair_doc


def attest(conn: sqlite3.Connection, pair_env, b_fields: dict[str, Any], **kwargs):
    from sensors.sensor_recovery_pi import build_recovery_attestation

    return build_recovery_attestation(
        conn,
        pair_env,
        candidate_key=TEST_KEY,
        expected_b=b_fields,
        enabled=True,
        isolated_loopback=True,
        **kwargs,
    )


def authorization(
    pair_res,
    att_res,
    b_fields: dict[str, Any],
    old_p: dict[str, Any],
    new_p: dict[str, Any],
    *,
    nonce: str = "3" * 64,
    historical_seals: Optional[list[dict[str, Any]]] = None,
    issued_at_ms: int = 1700000000100,
    extra: Optional[dict[str, Any]] = None,
):
    auth_doc = {
        "contract_version": "bw07-recovery-authorization-v1",
        **b_fields,
        "state": "staged",
        "nonce": nonce,
        "pair_sha256": pair_res.sha256,
        "attestation_sha256": att_res.sha256,
        "issued_at_ms": issued_at_ms,
        "expires_at_ms": 1700000000000 + PAIR_EXPIRY_MS,
        "old_assignments": [old_p],
        "new_assignments": [new_p],
        "historical_seals": [] if historical_seals is None else historical_seals,
    }
    if extra:
        auth_doc.update(extra)
    auth_res = canonical_recovery_artifact(auth_doc, OPTS)
    auth_env = sign_recovery_envelope(auth_res, TEST_KEY, OPTS)
    return auth_res, auth_env, auth_doc


def activation_ack(b_fields: dict[str, Any], auth_res, receipt_res):
    ack_doc = {
        "contract_version": "bw07-recovery-activation-ack-v1",
        **b_fields,
        "state": "activated",
        "nonce": "5" * 64,
        "authorization_sha256": auth_res.sha256,
        "receipt_sha256": receipt_res.sha256,
        "active_map_sha256": receipt_res.value["active_map_sha256"],
        "transport_binding_sha256": receipt_res.value["transport_binding_sha256"],
    }
    ack_res = canonical_recovery_artifact(ack_doc, OPTS)
    ack_env = sign_recovery_envelope(ack_res, TEST_KEY, OPTS)
    return ack_res, ack_env, ack_doc


# -----------------------------------------------------------------------------
# Real production schema initialization
# -----------------------------------------------------------------------------


def _revision_bytes(p: dict[str, Any], kind: str) -> bytes:
    rev = p[f"{kind}_revision"]
    return bytes.fromhex(rev["payload_hex"])


def _assignment_tuple(p: dict[str, Any], slot: str) -> tuple[Any, ...]:
    """The exact 12-column sensor_capture_assignments row tuple in production order."""
    return (
        p["terrarium_id"],
        p["label"],
        slot,
        p["producer_id"],
        p["generation_id"],
        p["fence"],
        p["config_revision"]["id"],
        p["config_revision"]["sha256"],
        p["calibration_revision"]["id"],
        p["calibration_revision"]["sha256"],
        p["config_revision"]["payload_hex"],
        p["calibration_revision"]["payload_hex"],
    )


def _verified_assignment(p: dict[str, Any]):
    """Wrap a test pointer as a (assignment, config_bytes, calibration_bytes) verified triple.

    The assignment dict uses the flat production keys expected by sensor_mapping._seed.
    """
    assignment = {
        "terrarium_id": p["terrarium_id"],
        "label": p["label"],
        "producer_id": p["producer_id"],
        "generation_id": p["generation_id"],
        "fence": p["fence"],
        "config_revision_id": p["config_revision"]["id"],
        "config_revision_sha256": p["config_revision"]["sha256"],
        "calibration_revision_id": p["calibration_revision"]["id"],
        "calibration_revision_sha256": p["calibration_revision"]["sha256"],
    }
    return (assignment, _revision_bytes(p, "config"), _revision_bytes(p, "calibration"))


def init_real_schema(conn: sqlite3.Connection) -> TransitionStore:
    """Initialize the real production schema (readings + mapping + outbox + TransitionStore).

    Uses the same initializers production uses, with ``PRAGMA foreign_keys=ON`` and the real
    v3 transition-table immutable triggers installed. No replacement/FK-less schema.
    """
    from sensors.sensor_daemon_support import init_schema_tables

    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA synchronous = FULL")
    if conn.in_transaction:
        conn.commit()
    init_schema_tables(conn)
    if conn.in_transaction:
        conn.commit()
    initialize_mapping(conn)
    init_recovery_schema(conn)
    # SensorOutboxStore.initialize only needs a connection to install the schema; the
    # provisioning gate is never consulted by initialize().
    SensorOutboxStore(":memory:", lambda *_: True).initialize(connection=conn)
    if conn.in_transaction:
        conn.commit()
    return TransitionStore(conn)


def seed_real_active(conn: sqlite3.Connection, p_old: dict[str, Any]) -> None:
    """Seed one verified active capture assignment through the production seeding path."""
    initialize_mapping(conn, expected_scopes=[(p_old["terrarium_id"], p_old["label"])])
    seed_active_assignments(conn, [_verified_assignment(p_old)])


def insert_assignment(conn: sqlite3.Connection, p: dict[str, Any], slot: str = "active") -> None:
    """Insert one assignment row directly (tests that need staged/invalid states)."""
    conn.execute(
        "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        _assignment_tuple(p, slot),
    )


def insert_state_row(
    conn: sqlite3.Connection,
    b_fields: dict[str, Any],
    *,
    state: str = "attested",
    pair_sha256: str,
    attestation_sha256: str,
    authorization_sha256: str = "",
    receipt_sha256: str = "",
    receipt_bytes: bytes = b"",
    active_map_sha256: str = "",
    transport_binding_sha256: str = "",
    **extra: Any,
) -> None:
    """Insert a sensor_recovery_state row by name (schema has extra binding columns)."""
    values: dict[str, Any] = {
        "operation_id": b_fields["operation_id"],
        "recovery_id": b_fields["recovery_id"],
        "recovery_root_id": b_fields["recovery_root_id"],
        "installation_id": b_fields["installation_id"],
        "endpoint": b_fields["endpoint"],
        "node_id": b_fields["node_id"],
        "fresh_credential_id": b_fields["fresh_credential_id"],
        "state": state,
        "pair_sha256": pair_sha256,
        "attestation_sha256": attestation_sha256,
        "authorization_sha256": authorization_sha256,
        "receipt_sha256": receipt_sha256,
        "receipt_bytes": receipt_bytes,
        "active_map_sha256": active_map_sha256,
        "transport_binding_sha256": transport_binding_sha256,
        "switch_record_sha256": "",
        "local_sample_high_water": 0,
        "switched_at_ms": 0,
        "activation_ack_bytes": None,
        "created_at_ms": 0,
        "updated_at_ms": 0,
        "archive_sha256": b_fields["archive_sha256"],
        "dla_root_sha256": b_fields["dla_root_sha256"],
        "owner_input_sha256": b_fields["owner_input_sha256"],
        "attestation_envelope_bytes": None,
    }
    values.update(extra)
    cols = ", ".join(values)
    placeholders = ",".join("?" for _ in values)
    conn.execute(
        f"INSERT INTO sensor_recovery_state ({cols}) VALUES ({placeholders})",
        tuple(values.values()),
    )
    conn.commit()


def insert_parent_operation(conn: sqlite3.Connection, operation_id: str, state: str) -> None:
    """Insert a real sensor_config_transition_operations parent row (for FK-bound children)."""
    conn.execute(
        "INSERT INTO sensor_config_transition_operations "
        "(operation_id, node_id, state, operation_bytes, operation_sha256, publication_bytes, "
        "publication_sha256, publication_signature, pinned_signer, request_sha256, "
        "operation_set_sha256, created_at, published_at, updated_at) "
        "VALUES (?, 'node-a', ?, X'', '', X'', '', X'', 'signer', '', '', 0, 0, 0)",
        (operation_id, state),
    )


def insert_historical_seal(
    conn: sqlite3.Connection,
    operation_id: str,
    p_hist: dict[str, Any],
    final_sequence: int,
    *,
    parent_state: str = "committed",
) -> None:
    """Insert a real sealed assignment plus its FK parent operation row."""
    insert_parent_operation(conn, operation_id, parent_state)
    conn.execute(
        "INSERT INTO sensor_config_transition_sealed_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            operation_id,
            p_hist["terrarium_id"],
            p_hist["label"],
            p_hist["producer_id"],
            p_hist["generation_id"],
            p_hist["fence"],
            p_hist["config_revision"]["id"],
            p_hist["config_revision"]["sha256"],
            p_hist["calibration_revision"]["id"],
            p_hist["calibration_revision"]["sha256"],
            p_hist["config_revision"]["payload_hex"],
            p_hist["calibration_revision"]["payload_hex"],
            final_sequence,
            b"",
            "",
        ),
    )


def seed_outbox(
    conn: sqlite3.Connection,
    p_old: dict[str, Any],
    count: int = 10,
    *,
    acknowledged_through: int = 5,
) -> None:
    """Insert the counter and retained outbox rows matching the production JSON event shape.

    Retained rows carry the full producer/generation/terrarium/label identity so the scope
    checks and the sealed-envelope sender validation agree with production.
    """
    conn.execute(
        "INSERT INTO sensor_outbox_sequences VALUES (?,?,?)",
        (p_old["producer_id"], p_old["generation_id"], count),
    )
    for seq in range(1, count + 1):
        ev = {
            "producer_id": p_old["producer_id"],
            "generation_id": p_old["generation_id"],
            "terrarium_id": p_old["terrarium_id"],
            "label": p_old["label"],
            "config_revision_id": p_old["config_revision"]["id"],
            "calibration_revision_id": p_old["calibration_revision"]["id"],
            "sequence": seq,
            "event_type": "reading",
            "observed_at_utc": f"2026-10-04T00:00:{seq:02d}Z",
        }
        ev_json = json.dumps(ev, separators=(",", ":"))
        ack = 1 if seq <= acknowledged_through else 0
        state = "acknowledged" if ack else "unsent"
        conn.execute(
            "INSERT INTO sensor_outbox VALUES (?,?,?,?,?,?,?,?)",
            (
                p_old["producer_id"],
                p_old["generation_id"],
                seq,
                hashlib.sha256(ev_json.encode()).hexdigest(),
                "reading",
                ev_json,
                ack,
                state,
            ),
        )


def seed_db(
    conn: sqlite3.Connection,
    p_old: dict[str, Any],
    count: int = 10,
    *,
    acknowledged_through: int = 5,
) -> None:
    """Initialize real schema, seed one active assignment, outbox rows, and a sample."""
    init_real_schema(conn)
    seed_real_active(conn, p_old)
    seed_outbox(conn, p_old, count, acknowledged_through=acknowledged_through)
    conn.execute(
        "INSERT INTO sensor_samples VALUES (100, '2026-10-04T00:00:00Z', 'terra', 'temp', 24.5, 60.0, 0)"
    )
    conn.commit()


# -----------------------------------------------------------------------------
# R1-side signed ACK builder (Node format, shared v1 codec)
# -----------------------------------------------------------------------------


def build_r1_ack_body(
    *,
    batch_id: str,
    committed_through_sequence: int,
    fence: str,
    generation_id: str,
    node_id: str,
    request_body_sha256: str,
    request_credential_id: str,
    signing_credential_id: str,
) -> bytes:
    """Build exact v1 ACK bytes via the shared codec (no invented nine-key shape)."""
    from sensors.sensor_v1_transport import build_ack, serialize_ack

    return serialize_ack(
        build_ack(
            batch_id=batch_id,
            committed_through_sequence=committed_through_sequence,
            fence=int(fence),
            generation_id=generation_id,
            node_id=node_id,
            request_body_sha256=request_body_sha256,
            request_credential_id=request_credential_id,
            signing_credential_id=signing_credential_id,
        )
    )


def build_recovery_ack_envelope(
    b_fields: dict[str, Any],
    *,
    request_nonce: str,
    request_sha256: str,
    receipt_sha256: str,
    cursor_before: int,
    cursor_after: int,
    batch_id: str,
    batch_body_sha256: str,
    ack_body: bytes,
) -> bytes:
    """Sign the R1 recovery replay ACK envelope Z binding the actual v1 ACK body A."""
    doc = {
        "contract_version": "bw07-recovery-replay-ack-v1",
        **b_fields,
        "state": "accepted",
        "nonce": request_nonce,
        "request_sha256": request_sha256,
        "receipt_sha256": receipt_sha256,
        "cursor_before": cursor_before,
        "cursor_after": cursor_after,
        "batch_id": batch_id,
        "batch_body_sha256": batch_body_sha256,
        "ack_body_hex": ack_body.hex(),
    }
    res = canonical_recovery_artifact(doc, OPTS)
    return sign_recovery_envelope(res, TEST_KEY, OPTS).raw
