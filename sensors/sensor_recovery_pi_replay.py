"""Replay coordinator for BW-07 Raspberry Pi recovery.

Replays ALL retained old-generation outbox rows within attested tail seals.
Does NOT rewrite outbox delivery state. Advances cursor only after verified
inner v1 ACK and strict validate_replay_wire_bindings validation.
Missing retained sequence intervals are itemized and reported, never synthesized.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
import sqlite3
import time
from typing import Any, Callable, Optional
import uuid

from sensors.sensor_recovery_protocol import (
    B_KEYS,
    MAX_REPLAY_ACK_DECODED_BYTES,
    MAX_REPLAY_RESPONSE_BYTES,
    RecoveryProtocolError,
    canonical_recovery_artifact,
    parse_recovery_artifact,
    sign_recovery_envelope,
    validate_cursor_transition,
    validate_recovery_replay_ack_context,
    validate_replay_wire_bindings,
    verify_recovery_envelope,
)

from sensors.sensor_recovery_pi_attest import RecoveryDisabledError, RecoveryStateError
from sensors.sensor_recovery_pi_schema import init_recovery_schema
from sensors.sensor_v1_transport import (
    RECOVERY_REPLAY_PATH,
    sign_request_headers,
    verify_ack,
)

REPLAY_ROUTE = RECOVERY_REPLAY_PATH


class RecoveryOutboxFault(RecoveryProtocolError):
    """Typed fault for a corrupt, reserved, or inconsistent retained outbox row.

    Faults block replay completion; they never imply a sequence gap and never
    authorize advancing past the offending row.
    """


class _HeaderView:
    """Read-only Mapping view over raw HTTP header pairs that PRESERVES duplicates.

    The shared v1 verifier expects a ``Mapping`` (``items()``/``__contains__``/
    ``__getitem__``). A real HTTP client exposes such a mapping; a plain list of pairs does
    not, so this view exposes the original pairs unchanged — including a repeated name or an
    array value — letting the shared verifier's duplicate detection fire.
    """

    __slots__ = ("_pairs",)

    def __init__(self, pairs: Any):
        self._pairs = list(pairs)

    def items(self):
        return list(self._pairs)

    def __contains__(self, name: Any) -> bool:
        lowered = str(name).lower()
        return any(str(key).lower() == lowered for key, _value in self._pairs)

    def __getitem__(self, name: Any) -> Any:
        lowered = str(name).lower()
        for key, value in self._pairs:
            if str(key).lower() == lowered:
                return value
        raise KeyError(name)


def _verifier_header_view(raw_headers: Any) -> Any:
    """Return a Mapping the shared v1 verifier can inspect, preserving raw duplicates."""
    if hasattr(raw_headers, "items") and not isinstance(raw_headers, (list, tuple)):
        return raw_headers
    if isinstance(raw_headers, (list, tuple)):
        return _HeaderView(raw_headers)
    return _HeaderView(list(dict(raw_headers).items()))


def _canonical_header_map(raw_headers: Any) -> dict[str, str]:
    """Derive a duplicate-free canonical header mapping for the pure wire-binding check.

    The shared v1 verifier is always handed the ORIGINAL header object first. This helper is
    used only afterwards by ``validate_replay_wire_bindings``, which requires a plain
    ``dict``; it refuses a header that appears twice under different case or as an array.
    """
    if hasattr(raw_headers, "items") and not isinstance(raw_headers, (list, tuple)):
        pairs = list(raw_headers.items())
    elif isinstance(raw_headers, (list, tuple)):
        pairs = list(raw_headers)
    else:
        pairs = list(dict(raw_headers).items())
    result: dict[str, str] = {}
    seen: set[str] = set()
    for key, value in pairs:
        lowered = str(key).lower()
        if lowered in seen:
            raise RecoveryProtocolError(f"duplicate response header with different case: {key}")
        seen.add(lowered)
        if isinstance(value, (list, tuple)):
            raise RecoveryProtocolError(f"response header {key} carries multiple values")
        result[str(key)] = str(value)
    return result


def _read_bounded(response: Any, limit: int) -> bytes:
    """Read a response body with a hard bound; either a stream or a body attribute."""
    if hasattr(response, "read"):
        raw = response.read(limit + 1)
    else:
        raw = getattr(response, "body", b"")
    if isinstance(raw, str):
        raw = raw.encode("utf-8")
    if not isinstance(raw, bytes):
        raise RecoveryProtocolError("replay response body is not bytes")
    if len(raw) > limit:
        raise RecoveryProtocolError("replay response envelope exceeds the 16 KiB quota")
    return raw


def _decode_bounded_ack(ack_body_hex: Any) -> bytes:
    """Decode the inner v1 ACK body hex, rejecting non-hex or oversize decoded bytes."""
    if not isinstance(ack_body_hex, str):
        raise RecoveryProtocolError("recovery ACK ack_body_hex must be a hex string")
    try:
        raw = bytes.fromhex(ack_body_hex)
    except ValueError as err:
        raise RecoveryProtocolError("recovery ACK ack_body_hex is not valid hex") from err
    if len(raw) > MAX_REPLAY_ACK_DECODED_BYTES:
        raise RecoveryProtocolError("decoded v1 ACK body exceeds the 4 KiB quota")
    return raw


@dataclass(frozen=True)
class ReplayResult:
    completed: bool
    total_events_replayed: int
    replayed_identities_count: int
    missing_intervals: dict[tuple[str, str], list[tuple[int, int]]] = field(default_factory=dict)


def _parse_outbox_event(
    sequence: int,
    event_json: Any,
    event_type: Any,
    producer_id: str,
    generation_id: str,
    terrarium_id: Optional[str],
    label: Optional[str],
) -> dict[str, Any]:
    """Parse and strictly validate one retained outbox event.

    Raises RecoveryOutboxFault for corrupt JSON, non-object payloads, reserved or
    mismatched sequence values, and producer/generation/scope mismatches.
    """
    if not isinstance(event_json, str):
        raise RecoveryOutboxFault(f"outbox row {sequence} event_json is not text")
    try:
        ev = json.loads(event_json)
    except (ValueError, TypeError) as err:
        raise RecoveryOutboxFault(f"outbox row {sequence} is not valid JSON") from err
    if not isinstance(ev, dict):
        raise RecoveryOutboxFault(f"outbox row {sequence} is not a JSON object")

    ev_seq = ev.get("sequence")
    if isinstance(ev_seq, bool) or not isinstance(ev_seq, int) or ev_seq != sequence:
        raise RecoveryOutboxFault(
            f"outbox row {sequence} JSON sequence is reserved or does not match the stored sequence"
        )

    for key, expected in (
        ("producer_id", producer_id),
        ("generation_id", generation_id),
        ("terrarium_id", terrarium_id),
        ("label", label),
    ):
        if key in ev and expected is not None and ev[key] != expected:
            raise RecoveryOutboxFault(f"outbox row {sequence} {key} scope mismatch")

    if event_type == "gap_marker" and "gap_range_end" not in ev:
        raise RecoveryOutboxFault(f"gap marker {sequence} lacks a gap_range_end")

    return ev


def _batch_covered_end(events: list[dict[str, Any]]) -> int:
    """Return the last sequence covered by a batch, honoring gap range ends."""
    end = 0
    for ev in events:
        seq = ev.get("sequence", 0)
        ev_end = ev.get("gap_range_end", seq)
        if ev_end > end:
            end = ev_end
    return end


def find_missing_outbox_intervals(
    database: sqlite3.Connection,
    producer_id: str,
    generation_id: str,
    final_sequence: int,
    *,
    terrarium_id: Optional[str] = None,
    label: Optional[str] = None,
) -> list[tuple[int, int]]:
    """Itemize missing sequence intervals [start, end] in retained outbox rows up to final_sequence.

    Never synthesizes dummy records or gaps. Handles both individual events and gap_marker
    rows. Corrupt, non-object, reserved, mismatched, or overshooting rows raise a typed
    RecoveryOutboxFault and never contribute coverage.
    """
    if final_sequence <= 0:
        return []

    rows = database.execute(
        "SELECT sequence, event_json, event_type, delivery_state FROM sensor_outbox "
        "WHERE producer_id=? AND generation_id=? AND sequence <= ? "
        "ORDER BY sequence",
        (producer_id, generation_id, final_sequence),
    ).fetchall()

    covered: list[tuple[int, int]] = []
    for seq, ev_json, ev_type, delivery_state in rows:
        if delivery_state == "reserved":
            raise RecoveryOutboxFault(f"outbox row {seq} is reserved")
        ev = _parse_outbox_event(
            seq, ev_json, ev_type, producer_id, generation_id, terrarium_id, label
        )
        range_end = seq
        if "gap_range_end" in ev:
            gap_end = ev["gap_range_end"]
            if isinstance(gap_end, bool) or not isinstance(gap_end, int) or gap_end < seq:
                raise RecoveryOutboxFault(
                    f"outbox row {seq} gap_range_end is reserved or before its start"
                )
            if gap_end > final_sequence:
                raise RecoveryOutboxFault(
                    f"outbox row {seq} gap_range_end {gap_end} overshoots final sequence {final_sequence}"
                )
            range_end = gap_end
        covered.append((seq, range_end))

    # Adjacent intervals are continuous; overlapping identities are never legitimate coverage.
    if not covered:
        return [(1, final_sequence)]

    covered.sort()
    merged: list[tuple[int, int]] = [covered[0]]
    for start, end in covered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            raise RecoveryOutboxFault(f"outbox coverage overlaps at sequence {start}")
        if start <= prev_end + 1:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))

    missing: list[tuple[int, int]] = []
    current = 1
    for start, end in merged:
        if start > current:
            missing.append((current, start - 1))
        current = max(current, end + 1)

    if current <= final_sequence:
        missing.append((current, final_sequence))

    return missing


class ReplayTransportError(RuntimeError):
    """Raised when transport fails during recovery replay."""


def run_recovery_replay(
    database: sqlite3.Connection,
    operation_id: str,
    *,
    candidate_key: bytes,
    transport: Callable[[str, str, dict[str, str], bytes, float], Any],
    context: Optional[dict[str, Any]] = None,
    clock: Optional[Callable[[], float]] = None,
    nonce_factory: Optional[Callable[[], str]] = None,
    batch_id_factory: Optional[Callable[[], str]] = None,
    max_events: int = 256,
    max_body_bytes: int = 1024 * 1024,
    max_batches: Optional[int] = None,
    enabled: bool = False,
    isolated_loopback: bool = False,
) -> ReplayResult:
    """Replay all retained old-generation outbox rows within attested tail seals.

    Only runs after activation (state in 'activated', 'completed').
    Leaves sensor_outbox delivery_state completely untouched.
    """
    if not enabled:
        raise RecoveryDisabledError("Recovery is disabled by default")

    init_recovery_schema(database)

    state_row = database.execute(
        "SELECT operation_id, recovery_id, recovery_root_id, installation_id, endpoint, "
        "node_id, fresh_credential_id, state, receipt_sha256, receipt_bytes, "
        "pair_sha256, attestation_sha256, authorization_sha256, "
        "archive_sha256, dla_root_sha256, owner_input_sha256 "
        "FROM sensor_recovery_state WHERE operation_id=?",
        (operation_id,),
    ).fetchone()

    if not state_row:
        raise RuntimeError(f"No recovery state found for operation_id {operation_id}")

    current_state = state_row[7]
    if current_state not in ("activated", "completed"):
        raise RuntimeError(
            f"Recovery replay requires 'activated' state; current state is '{current_state}'"
        )

    # Binding B is derived exclusively from the persisted recovery row, never from
    # a caller-supplied pair/context (which could override the endpoint).
    b_dict = {
        "recovery_id": state_row[1],
        "recovery_root_id": state_row[2],
        "installation_id": state_row[3],
        "archive_sha256": state_row[13],
        "dla_root_sha256": state_row[14],
        "owner_input_sha256": state_row[15],
        "endpoint": state_row[4],
        "node_id": state_row[5],
        "fresh_credential_id": state_row[6],
        "operation_id": state_row[0],
    }

    opts = {"isolated_loopback": isolated_loopback}
    receipt_bytes = bytes(state_row[9])
    receipt_res = parse_recovery_artifact(receipt_bytes, opts)

    # Cross-check the persisted receipt's B against the persisted row before trusting it.
    for k in B_KEYS:
        if receipt_res.value.get(k) != b_dict[k]:
            raise RecoveryProtocolError(
                f"persisted receipt B field '{k}' does not match the persisted recovery row"
            )

    # Itemize missing sequence intervals across all replay generations
    replay_gens = database.execute(
        "SELECT producer_id, generation_id, terrarium_id, label, fence, final_sequence, cursor, status "
        "FROM sensor_recovery_replay_state WHERE operation_id=? "
        "ORDER BY terrarium_id, label, producer_id, generation_id",
        (operation_id,),
    ).fetchall()

    missing_intervals_map: dict[tuple[str, str], list[tuple[int, int]]] = {}
    gen_gaps: dict[tuple[str, str], list[tuple[int, int]]] = {}
    for r in replay_gens:
        p_id, g_id, t_id, lbl, _f, f_seq = r[0], r[1], r[2], r[3], r[4], r[5]
        gaps = find_missing_outbox_intervals(
            database, p_id, g_id, f_seq, terrarium_id=t_id, label=lbl
        )
        gen_gaps[(p_id, g_id)] = gaps
        if gaps:
            missing_intervals_map[(p_id, g_id)] = gaps

    total_events_replayed = 0
    replayed_identities = 0
    batches_sent = 0

    for r in replay_gens:
        producer_id, generation_id, terrarium_id, label, fence, final_sequence, cursor, status = r

        gaps = gen_gaps[(producer_id, generation_id)]
        # Completion is proven from full retained coverage, never trusted from persisted status.
        if not gaps and (final_sequence == 0 or cursor >= final_sequence or status == "completed"):
            database.execute(
                "UPDATE sensor_recovery_replay_state SET status='completed', updated_at_ms=? "
                "WHERE operation_id=? AND producer_id=? AND generation_id=?",
                (
                    int((clock or time.time)() * 1000),
                    operation_id,
                    producer_id,
                    generation_id,
                ),
            )
            database.commit()
            continue

        while cursor < final_sequence:
            # Check for existing pending request (lost response retry)
            pending = database.execute(
                "SELECT pending_batch_id, pending_batch_bytes, pending_cursor_before, "
                "pending_cursor_after, pending_nonce, pending_sent_at_ms, pending_w_bytes "
                "FROM sensor_recovery_replay_state "
                "WHERE operation_id=? AND producer_id=? AND generation_id=?",
                (operation_id, producer_id, generation_id),
            ).fetchone()

            is_retry = pending and pending[0] is not None
            if is_retry:
                batch_id = pending[0]
                v_bytes = bytes(pending[1])
                cursor_before = int(pending[2])
                cursor_after = int(pending[3])
                nonce_fn = nonce_factory or (lambda: os.urandom(32).hex())
                nonce = nonce_fn()
                sent_at_ms = int((clock or time.time)() * 1000)

                # Reconstruct and re-sign W with fresh nonce/time
                req_doc = {
                    "contract_version": "bw07-recovery-replay-request-v1",
                    **b_dict,
                    "state": "replay",
                    "nonce": nonce,
                    "sent_at_ms": sent_at_ms,
                    "receipt_sha256": state_row[8],
                    "cursor_before": cursor_before,
                    "cursor_after": cursor_after,
                    "batch_hex": v_bytes.hex(),
                }
                req_res = canonical_recovery_artifact(req_doc, opts)
                req_env = sign_recovery_envelope(req_res, candidate_key, opts)
                w_bytes = req_env.raw
                # Refresh the pending attempt transport fields with the fresh nonce/time while
                # keeping the immutable pending batch V identical (protocol §5).
                database.execute(
                    "UPDATE sensor_recovery_replay_state SET pending_w_bytes=?, pending_nonce=?, "
                    "pending_sent_at_ms=?, updated_at_ms=? "
                    "WHERE operation_id=? AND producer_id=? AND generation_id=? AND pending_batch_id=?",
                    (
                        w_bytes,
                        nonce,
                        sent_at_ms,
                        sent_at_ms,
                        operation_id,
                        producer_id,
                        generation_id,
                        batch_id,
                    ),
                )
                database.commit()
                retry_obj = json.loads(v_bytes.decode("utf-8"))
                retry_events = retry_obj.get("events", [])
                batch_end = _batch_covered_end(retry_events)
                batch_event_count = len(retry_events)
            else:
                # Select rows: sequence > cursor AND sequence <= final_sequence
                # Replays ALL rows (including previously acknowledged rows)
                rows = database.execute(
                    "SELECT sequence, event_json, event_type, delivery_state FROM sensor_outbox "
                    "WHERE producer_id=? AND generation_id=? AND sequence > ? AND sequence <= ? "
                    "ORDER BY sequence LIMIT ?",
                    (producer_id, generation_id, cursor, final_sequence, max_events),
                ).fetchall()

                if not rows:
                    # No further retained rows; completion is only proven by coverage below.
                    break

                events = []
                for seq, ev_json, ev_type, delivery_state in rows:
                    if delivery_state == "reserved":
                        raise RecoveryOutboxFault(f"outbox row {seq} is reserved")
                    events.append(
                        _parse_outbox_event(
                            seq, ev_json, ev_type, producer_id, generation_id, terrarium_id, label
                        )
                    )

                batch_id_fn = batch_id_factory or (lambda: str(uuid.uuid4()))
                batch_id = batch_id_fn()
                cursor_before = cursor
                # Protocol §7: cursor_after is the stored starting sequence of the last
                # submitted event (never an untrusted JSON value or a gap range end).
                cursor_after = rows[-1][0]
                batch_end = _batch_covered_end(events)
                batch_event_count = len(events)

                batch_envelope = {
                    "batch_id": batch_id,
                    "node_id": b_dict["node_id"],
                    "producer_id": producer_id,
                    "generation_id": generation_id,
                    "fence": fence,
                    "terrarium_id": terrarium_id,
                    "label": label,
                    "events": events,
                }
                v_bytes = json.dumps(
                    batch_envelope, separators=(",", ":"), ensure_ascii=False
                ).encode("utf-8")

                nonce_fn = nonce_factory or (lambda: os.urandom(32).hex())
                nonce = nonce_fn()
                sent_at_ms = int((clock or time.time)() * 1000)

                req_doc = {
                    "contract_version": "bw07-recovery-replay-request-v1",
                    **b_dict,
                    "state": "replay",
                    "nonce": nonce,
                    "sent_at_ms": sent_at_ms,
                    "receipt_sha256": state_row[8],
                    "cursor_before": cursor_before,
                    "cursor_after": cursor_after,
                    "batch_hex": v_bytes.hex(),
                }
                req_res = canonical_recovery_artifact(req_doc, opts)
                req_env = sign_recovery_envelope(req_res, candidate_key, opts)
                w_bytes = req_env.raw

                # Persist pending batch before transmission
                database.execute(
                    "UPDATE sensor_recovery_replay_state SET "
                    "pending_batch_id=?, pending_batch_bytes=?, pending_w_bytes=?, "
                    "pending_nonce=?, pending_sent_at_ms=?, pending_cursor_before=?, "
                    "pending_cursor_after=?, updated_at_ms=? "
                    "WHERE operation_id=? AND producer_id=? AND generation_id=?",
                    (
                        batch_id,
                        v_bytes,
                        w_bytes,
                        nonce,
                        sent_at_ms,
                        cursor_before,
                        cursor_after,
                        sent_at_ms,
                        operation_id,
                        producer_id,
                        generation_id,
                    ),
                )
                database.commit()

            # Transmit over injected transport using the SHARED v1 signed-request header
            # builder. It hashes the EXACT transmitted W bytes, signs with the persisted fresh
            # credential/node, and uses the SAVED attempt nonce/time without regenerating them.
            req_headers = sign_request_headers(
                body_bytes=w_bytes,
                method="POST",
                path=REPLAY_ROUTE,
                credential_id=b_dict["fresh_credential_id"],
                node_id=b_dict["node_id"],
                batch_id=batch_id,
                generation_id=generation_id,
                fence=str(fence),
                timestamp=str(sent_at_ms // 1000),
                nonce=nonce,
                secret=candidate_key,
            )

            url = f"{b_dict['endpoint']}{REPLAY_ROUTE}"
            try:
                response = transport("POST", url, req_headers, w_bytes, 30.0)
            except Exception as err:
                raise ReplayTransportError(f"Replay transport failed: {err}") from err

            # Read response envelope Z and headers with an explicit bounded read:
            # Z <= 16 KiB plus one overflow byte to detect oversize. A response with a missing,
            # non-integer, or non-2xx status acknowledges nothing.
            status = getattr(response, "status", None)
            if not isinstance(status, int) or isinstance(status, bool):
                raise ReplayTransportError(
                    f"replay response status {status!r} is missing or not an integer"
                )
            if not (200 <= status < 300):
                raise ReplayTransportError(f"replay response status {status} is not 2xx")
            z_bytes = _read_bounded(response, MAX_REPLAY_RESPONSE_BYTES)
            # Pass the ORIGINAL response header object to the shared v1 verifier so a duplicate
            # ACK header (case alias or repeated name) is rejected there, never silently
            # flattened. Only AFTER shared verification is a canonical, duplicate-free mapping
            # derived for the pure wire-binding check.
            raw_resp_headers = getattr(response, "headers", {})
            verifier_headers: Any = _verifier_header_view(raw_resp_headers)

            # 1. Verify response envelope Z against the persisted B before trusting its A.
            env_res = verify_recovery_envelope(
                z_bytes,
                candidate_key,
                opts,
                expected_b=b_dict,
            )
            recovery_ack_payload = env_res.artifact_payload
            validate_recovery_replay_ack_context(
                recovery_ack_payload,
                {
                    "replay_request": req_res,
                    "receipt": receipt_res,
                    "request_envelope": w_bytes,
                    "isolated_loopback": isolated_loopback,
                },
            )

            # 2. Decode the inner v1 ACK bytes A (bounded) and verify via the SHARED v1 codec,
            #    passing the original header object so duplicate headers are detected.
            a_bytes = _decode_bounded_ack(recovery_ack_payload["ack_body_hex"])
            verified_ack = verify_ack(
                a_bytes,
                verifier_headers,
                w_bytes,
                path=REPLAY_ROUTE,
                batch_id=batch_id,
                node_id=b_dict["node_id"],
                generation_id=generation_id,
                fence=fence,
                request_credential_id=b_dict["fresh_credential_id"],
                signer_credential_id=b_dict["fresh_credential_id"],
                signer_secret=candidate_key,
            )
            if verified_ack is None:
                raise RecoveryProtocolError(
                    "shared v1 ACK verification rejected the response (no acknowledgement)"
                )
            inner_ack_payload = verified_ack
            shared_v1_verified = True

            # Only after shared verification succeeds derive the canonical, duplicate-free
            # mapping used by the pure wire-binding check.
            resp_headers_dict = _canonical_header_map(raw_resp_headers)

            # 3. Complete validate_replay_wire_bindings check
            validate_replay_wire_bindings(
                v_bytes=v_bytes,
                w_bytes=w_bytes,
                a_bytes=a_bytes,
                z_bytes=z_bytes,
                request_headers=req_headers,
                response_headers=resp_headers_dict,
                recovery_ack_payload=recovery_ack_payload,
                inner_ack_payload=inner_ack_payload,
                pending_receipt_sha256=state_row[8],
                pending_nonce=nonce,
                pending_cursor_before=cursor_before,
                pending_cursor_after=cursor_after,
                pending_batch_id=batch_id,
                pending_generation_id=generation_id,
                pending_fence=fence,
                pending_final_sequence=batch_end,
                pending_b=b_dict,
                shared_v1_verified=shared_v1_verified,
                isolated_loopback=isolated_loopback,
            )

            validate_cursor_transition(cursor_before, cursor_after, cursor_after)

            # Advance cursor atomically with a stale-epoch CAS: the pending row's exact
            # attempt context must still match, so a concurrent writer cannot be clobbered.
            now_ms = int((clock or time.time)() * 1000)
            new_status = (
                "completed" if (not gaps and batch_end >= final_sequence) else "in_progress"
            )
            updated = database.execute(
                "UPDATE sensor_recovery_replay_state SET "
                "cursor=?, status=?, pending_batch_id=NULL, pending_batch_bytes=NULL, "
                "pending_w_bytes=NULL, pending_nonce=NULL, pending_sent_at_ms=NULL, "
                "pending_cursor_before=NULL, pending_cursor_after=NULL, updated_at_ms=? "
                "WHERE operation_id=? AND producer_id=? AND generation_id=? "
                "AND pending_batch_id=? AND pending_nonce=? AND pending_cursor_before=? "
                "AND pending_cursor_after=?",
                (
                    cursor_after,
                    new_status,
                    now_ms,
                    operation_id,
                    producer_id,
                    generation_id,
                    batch_id,
                    nonce,
                    cursor_before,
                    cursor_after,
                ),
            ).rowcount
            if updated != 1:
                database.rollback()
                raise RecoveryStateError(
                    "replay cursor advance CAS failed; pending attempt context changed"
                )
            database.commit()

            cursor = cursor_after
            status = new_status
            total_events_replayed += batch_event_count
            replayed_identities += batch_event_count
            batches_sent += 1
            if status == "completed":
                break
            if max_batches is not None and batches_sent >= max_batches:
                break

        if max_batches is not None and batches_sent >= max_batches:
            break

        # Persist proven coverage state for this generation; gaps cannot be completed.
        final_status = (
            "completed"
            if (not gaps and (cursor >= final_sequence or status == "completed"))
            else "in_progress"
        )
        database.execute(
            "UPDATE sensor_recovery_replay_state SET status=?, updated_at_ms=? "
            "WHERE operation_id=? AND producer_id=? AND generation_id=?",
            (
                final_status,
                int((clock or time.time)() * 1000),
                operation_id,
                producer_id,
                generation_id,
            ),
        )
        database.commit()

    # If all generations completed, mark recovery state completed
    uncompleted = database.execute(
        "SELECT COUNT(*) FROM sensor_recovery_replay_state WHERE operation_id=? AND status<>'completed'",
        (operation_id,),
    ).fetchone()[0]

    all_completed = uncompleted == 0
    if all_completed:
        now_ms = int((clock or time.time)() * 1000)
        database.execute(
            "UPDATE sensor_recovery_state SET state='completed', updated_at_ms=? WHERE operation_id=?",
            (now_ms, operation_id),
        )
        database.commit()

    return ReplayResult(
        completed=all_completed,
        total_events_replayed=total_events_replayed,
        replayed_identities_count=replayed_identities,
        missing_intervals=missing_intervals_map,
    )
