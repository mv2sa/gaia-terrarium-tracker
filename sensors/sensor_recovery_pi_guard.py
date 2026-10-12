"""Authority guards for BW-07 Raspberry Pi recovery.

Rejects requests, responses, and cached transport artifacts bound to the old trust epoch
or carrying superseded fences outside attested seals.
"""

from __future__ import annotations

import sqlite3
from typing import Optional


class OldServerRejectedError(RuntimeError):
    """Raised when an operation, header, or ACK binds to the old trust epoch or superseded fence."""


def validate_active_epoch_and_fence(
    database: sqlite3.Connection,
    *,
    credential_id: str,
    fence: int,
    terrarium_id: str,
    label: str,
    producer_id: str,
    generation_id: str,
    sequence: Optional[int] = None,
    gap_range_end: Optional[int] = None,
    endpoint: Optional[str] = None,
    operation_id: Optional[str] = None,
) -> bool:
    """Validate that credential and fence belong to active epoch or valid attested replay seal.

    Rejects old server credentials and superseded fences outside seals.
    """
    has_state_table = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_recovery_state'"
    ).fetchone()
    if not has_state_table:
        return True

    # Find active recovery state
    row = database.execute(
        "SELECT operation_id,fresh_credential_id,endpoint,state "
        "FROM sensor_recovery_state WHERE state IN ('switched','activated','completed') "
        "ORDER BY switched_at_ms DESC,created_at_ms DESC,rowid DESC LIMIT 1"
    ).fetchone()
    if not row:
        # No switched epoch yet; recovery has not cut over
        return True

    active_op_id, fresh_cred_id, active_endpoint, _state = row

    # A caller-supplied operation is only a consistency assertion. It must never
    # select an older committed epoch over the durable newest switch.
    if operation_id is not None and operation_id != active_op_id:
        raise OldServerRejectedError(
            f"Recovery operation {operation_id!r} is not the newest committed epoch"
        )

    # 1. Credential check: old/superseded credentials rejected immediately
    if credential_id != fresh_cred_id:
        raise OldServerRejectedError(
            f"Rejected old server credential '{credential_id}'; active epoch requires '{fresh_cred_id}'"
        )
    if endpoint is None or endpoint != active_endpoint:
        raise OldServerRejectedError("Recovery endpoint does not match the pinned active epoch")
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence <= 0:
        raise OldServerRejectedError("A positive event sequence is required for epoch validation")
    covered_end = sequence if gap_range_end is None else gap_range_end
    if isinstance(covered_end, bool) or not isinstance(covered_end, int) or covered_end < sequence:
        raise OldServerRejectedError("Gap endpoint must be an integer at or after its start")

    # 2. Check active pointer fence for this scope
    has_cap_table = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_capture_assignments'"
    ).fetchone()
    if has_cap_table:
        active_row = database.execute(
            "SELECT fence, producer_id, generation_id FROM sensor_capture_assignments "
            "WHERE terrarium_id=? AND label=? AND slot='active'",
            (terrarium_id, label),
        ).fetchone()

        if active_row:
            act_fence, act_prod, act_gen = active_row
            if (producer_id, generation_id) == (act_prod, act_gen):
                if fence != act_fence:
                    raise OldServerRejectedError(
                        f"Active generation {(producer_id, generation_id)} fence mismatch: {fence} != {act_fence}"
                    )
                sequence_row = database.execute(
                    "SELECT last_sequence FROM sensor_outbox_sequences "
                    "WHERE producer_id=? AND generation_id=?",
                    (producer_id, generation_id),
                ).fetchone()
                if sequence_row is None or covered_end > sequence_row[0]:
                    raise OldServerRejectedError(
                        "Active event sequence or gap endpoint exceeds the committed outbox counter"
                    )
                return True

    # 3. Not active: must be an attested old generation within tail seal
    has_replay_table = database.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_recovery_replay_state'"
    ).fetchone()
    if has_replay_table:
        seal_row = database.execute(
            "SELECT fence,final_sequence,terrarium_id,label FROM sensor_recovery_replay_state "
            "WHERE operation_id=? AND producer_id=? AND generation_id=?",
            (active_op_id, producer_id, generation_id),
        ).fetchone()

        if seal_row:
            sealed_fence, final_seq, sealed_terrarium, sealed_label = seal_row
            if (terrarium_id, label) != (sealed_terrarium, sealed_label):
                raise OldServerRejectedError(
                    "Old generation scope does not match its attested tail seal"
                )
            if fence != sealed_fence:
                raise OldServerRejectedError(
                    f"Old generation {(producer_id, generation_id)} fence mismatch: {fence} != {sealed_fence}"
                )
            if sequence > final_seq or covered_end > final_seq:
                raise OldServerRejectedError(
                    f"Superseded fence event interval {sequence}..{covered_end} exceeds attested tail seal {final_seq}"
                )
            return True

    # Neither active nor attested sealed generation
    raise OldServerRejectedError(
        f"Superseded fence {fence} for {(producer_id, generation_id)} is outside active map and attested seals"
    )
