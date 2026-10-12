"""Projection, allocation, mapping, and report logic for sensor migration."""

import hashlib
import json
import struct

try:
    from sensor_event_payload import canonicalize_sensor_payload
except ImportError:
    from sensors.sensor_event_payload import canonicalize_sensor_payload

try:
    from sensor_migration_contract import (
        CONTRACT_ALLOCATION_POLICY, CONTRACT_DRY_RUN_ID, CONTRACT_DRY_RUN_REPORT,
        CONTRACT_PREMAP_EVIDENCE, CONTRACT_SENTINEL_REVISION, CONTRACT_SOURCE_MAPPING_PROOF,
        DOMAIN_CANONICAL_EVENT_ID, DOMAIN_LEGACY_EVENT, DST_POLICY_EARLIER_REJECT,
        DST_POLICY_LATER_REJECT, DST_POLICY_REJECT_REJECT, PROJ_HEATER_MARKER, PROJ_HUMIDITY,
        PROJ_TEMPERATURE, SENSOR_READINGS_PROJECTIONS, SENSOR_SAMPLES_PROJECTIONS, TABLE_RANK,
        TS_AMBIGUOUS, TS_MALFORMED, TS_NONEXISTENT, TS_VALID, MigrationBlockingError, _lp,
        _parse_canonical_json, canonical_event_id, canonical_json_bytes, canonical_json_sha256,
        classify_timestamp, legacy_id, legacy_id_readings, legacy_id_samples,
        parse_allocation_policy, parse_premap_evidence_manifest, parse_source_mapping_proof,
        resolve_timestamp, utf8_bytes_key, utf8_bytes_less, utf8_sort, utc_to_observed_at_str,
    )

except ImportError:
    from sensors.sensor_migration_contract import (
        CONTRACT_ALLOCATION_POLICY, CONTRACT_DRY_RUN_ID, CONTRACT_DRY_RUN_REPORT,
        CONTRACT_PREMAP_EVIDENCE, CONTRACT_SENTINEL_REVISION, CONTRACT_SOURCE_MAPPING_PROOF,
        DOMAIN_CANONICAL_EVENT_ID, DOMAIN_LEGACY_EVENT, DST_POLICY_EARLIER_REJECT,
        DST_POLICY_LATER_REJECT, DST_POLICY_REJECT_REJECT, PROJ_HEATER_MARKER, PROJ_HUMIDITY,
        PROJ_TEMPERATURE, SENSOR_READINGS_PROJECTIONS, SENSOR_SAMPLES_PROJECTIONS, TABLE_RANK,
        TS_AMBIGUOUS, TS_MALFORMED, TS_NONEXISTENT, TS_VALID, MigrationBlockingError, _lp,
        _parse_canonical_json, canonical_event_id, canonical_json_bytes, canonical_json_sha256,
        classify_timestamp, legacy_id, legacy_id_readings, legacy_id_samples,
        parse_allocation_policy, parse_premap_evidence_manifest, parse_source_mapping_proof,
        resolve_timestamp, utf8_bytes_key, utf8_bytes_less, utf8_sort, utc_to_observed_at_str,
    )

__all__ = (
    "CONTRACT_ALLOCATION_POLICY", "CONTRACT_DRY_RUN_REPORT", "CONTRACT_PREMAP_EVIDENCE",
    "CONTRACT_SENTINEL_REVISION", "CONTRACT_SOURCE_MAPPING_PROOF", "DOMAIN_CANONICAL_EVENT_ID",
    "DOMAIN_LEGACY_EVENT", "DST_POLICY_EARLIER_REJECT", "DST_POLICY_LATER_REJECT",
    "DST_POLICY_REJECT_REJECT", "PROJ_HEATER_MARKER", "PROJ_HUMIDITY", "PROJ_TEMPERATURE",
    "SENSOR_READINGS_PROJECTIONS", "SENSOR_SAMPLES_PROJECTIONS", "TS_AMBIGUOUS", "TS_MALFORMED",
    "TS_NONEXISTENT", "TS_VALID", "MigrationBlockingError", "canonical_event_id",
    "canonical_json_bytes", "canonical_json_sha256", "classify_timestamp", "legacy_id",
    "legacy_id_readings", "legacy_id_samples", "parse_allocation_policy",
    "parse_premap_evidence_manifest", "parse_source_mapping_proof", "resolve_timestamp",
    "utf8_bytes_key", "utf8_bytes_less", "utf8_sort", "utc_to_observed_at_str",
)

# ---------------------------------------------------------------------------
# Projection enumeration
# ---------------------------------------------------------------------------

def enumerate_sensor_samples_projections(rows):
    """Enumerate projections from sensor_samples rows.

    rows: iterable of dicts with keys:
        id (int), timestamp (str), temp_c (float|None), humidity_pct (float|None),
        heater_active (int, 0 or 1)

    Yields (row_id, projection_name, row) for each applicable projection.
    Rows emitting zero projections are not yielded.

    Emission rules:
    - non-null temp_c → "temperature" projection
    - non-null humidity_pct → "humidity" projection
    - heater_active == 1 → "heater-marker" projection
    Combinations emit each independently.
    """
    for row in rows:
        row_id = row["id"]
        emitted = False
        if row.get("temp_c") is not None:
            yield (row_id, PROJ_TEMPERATURE, row)
            emitted = True
        if row.get("humidity_pct") is not None:
            yield (row_id, PROJ_HUMIDITY, row)
            emitted = True
        if row.get("heater_active") == 1:
            yield (row_id, PROJ_HEATER_MARKER, row)
            emitted = True
        if not emitted:
            yield (row_id, None, row)  # Zero-projection row signaled with None


def enumerate_sensor_readings_projections_with_map(rows, column_mappings):
    """Enumerate projections from sensor_readings rows using a frozen column mapping.

    column_mappings: list of (column_name, projection_name) in frozen projection order.

    Yields (timestamp_blob_bytes, projection_name, column_name, row) for each non-null column.
    timestamp_blob_bytes is the exact CAST(timestamp AS BLOB) bytes (UTF-8 encoding of the text).
    """
    for row in rows:
        ts_text = row["timestamp"]
        # CAST(timestamp AS BLOB) in SQLite: text becomes its UTF-8 bytes
        ts_blob = ts_text.encode("utf-8") if isinstance(ts_text, str) else ts_text
        for column_name, projection_name in column_mappings:
            val = row.get(column_name)
            if val is not None:
                yield (ts_blob, projection_name, column_name, row)


# ---------------------------------------------------------------------------
# Sequence allocation: unmapped projections
# ---------------------------------------------------------------------------

def _sorted_unmapped_key(proj):
    """Sort key for unmapped projection allocation."""
    table = proj["table"]
    rank = TABLE_RANK.get(table, 99)
    pk_bytes = proj["pk_bytes"] if isinstance(proj["pk_bytes"], bytes) else bytes(proj["pk_bytes"])
    projection_name = proj["projection_name"]
    # Within sensor_readings: sort by pk_bytes; within sensor_samples: sort by int pk
    if table == "sensor_readings":
        pk_sort = pk_bytes
    else:
        # Parse integer from decimal bytes for numeric sort
        try:
            pk_int = int(pk_bytes.decode("ascii"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise MigrationBlockingError("sensor_samples primary-key bytes are invalid.") from exc
        # Represent as 8-byte big-endian for correct numeric comparison
        pk_sort = struct.pack(">Q", pk_int)
    # Frozen projection order within row
    proj_order = SENSOR_SAMPLES_PROJECTIONS if table == "sensor_samples" else SENSOR_READINGS_PROJECTIONS
    try:
        proj_idx = list(proj_order).index(projection_name)
    except ValueError as exc:
        raise MigrationBlockingError("Projection name is not frozen for its source table.") from exc
    return (rank, pk_sort, proj_idx)


def allocate_unmapped_sequences(unmapped_projections, scopes_map):
    """Allocate sequences to unmapped projections within each scope.

    unmapped_projections: list of dicts, each containing:
        "table", "pk_bytes" (bytes), "pk_kind", "projection_name", "source_namespace"
        "terrarium_id", "label" (scope identity)
        "legacy_id" (pre-computed string)

    scopes_map: dict mapping (terrarium_id, label) ->
        {"producer_id", "generation_id", "sequence_start", "sequence_end", ...}
        (from the allocation_policy scopes, keyed by scope)

    Returns list of result dicts:
        "legacy_id", "event_id", "sequence", "producer_id", "generation_id",
        "terrarium_id", "label",
        "sentinel_config_revision_id", "sentinel_config_revision_sha256",
        "sentinel_calibration_revision_id", "sentinel_calibration_revision_sha256"

    Raises MigrationBlockingError on any range violation or unknown scope.
    """
    # Group by scope
    by_scope = {}
    for proj in unmapped_projections:
        scope_key = (proj["terrarium_id"], proj["label"])
        by_scope.setdefault(scope_key, []).append(proj)

    results = []
    for scope_key, projs in by_scope.items():
        if scope_key not in scopes_map:
            raise MigrationBlockingError(
                f"Unmapped projection scope {scope_key!r} not found in allocation policy."
            )
        scope = scopes_map[scope_key]
        seq_start = scope["sequence_start"]
        seq_end = scope["sequence_end"]
        producer_id = scope["producer_id"]
        generation_id = scope["generation_id"]

        # Sort within scope
        sorted_projs = sorted(projs, key=_sorted_unmapped_key)

        if len(sorted_projs) > (seq_end - seq_start + 1):
            raise MigrationBlockingError(
                f"Scope {scope_key!r}: {len(sorted_projs)} projections exceed range "
                f"[{seq_start}, {seq_end}] (capacity {seq_end - seq_start + 1})."
            )

        for idx, proj in enumerate(sorted_projs):
            seq = seq_start + idx
            eid = canonical_event_id(producer_id, generation_id, seq)
            results.append({
                "legacy_id": proj["legacy_id"],
                "event_id": eid,
                "sequence": seq,
                "producer_id": producer_id,
                "generation_id": generation_id,
                "terrarium_id": scope_key[0],
                "label": scope_key[1],
                "sentinel_config_revision_id": scope["sentinel_config_revision_id"],
                "sentinel_config_revision_sha256": scope["sentinel_config_revision_sha256"],
                "sentinel_calibration_revision_id": scope["sentinel_calibration_revision_id"],
                "sentinel_calibration_revision_sha256": scope["sentinel_calibration_revision_sha256"],
            })

    return results


# ---------------------------------------------------------------------------
# Canonical payload construction for migration (source-side only)
# ---------------------------------------------------------------------------

def build_legacy_reading_payload(
    *,
    producer_id,
    generation_id,
    sequence,
    terrarium_id,
    label,
    sentinel_config_revision_id,
    sentinel_calibration_revision_id,
    observed_at_utc,
    original_timestamp,
    source_timezone,
    calibrated_value,
    calibrated_unit,
):
    """Build canonical reading payload dict for a legacy (unmapped) source row.

    raw_value/raw_unit are null on the import path (unknown provenance).
    """
    return {
        "event_type": "reading",
        "producer_id": producer_id,
        "generation_id": generation_id,
        "sequence": sequence,
        "terrarium_id": terrarium_id,
        "label": label,
        "config_revision_id": sentinel_config_revision_id,
        "calibration_revision_id": sentinel_calibration_revision_id,
        "observed_at_utc": observed_at_utc,
        "original_timestamp": original_timestamp,
        "source_timezone": source_timezone,
        "raw_value": None,
        "raw_unit": None,
        "calibrated_value": calibrated_value,
        "calibrated_unit": calibrated_unit,
        "heater_state": None,
        "heater_reason": None,
        "gap_range_end": None,
        "gap_reason": None,
    }


def build_legacy_heater_payload(
    *,
    producer_id,
    generation_id,
    sequence,
    terrarium_id,
    label,
    sentinel_config_revision_id,
    sentinel_calibration_revision_id,
    observed_at_utc,
    original_timestamp,
    source_timezone,
    heater_state,
    heater_reason,
):
    """Build canonical heater_marker payload dict for a legacy (unmapped) source row."""
    return {
        "event_type": "heater_marker",
        "producer_id": producer_id,
        "generation_id": generation_id,
        "sequence": sequence,
        "terrarium_id": terrarium_id,
        "label": label,
        "config_revision_id": sentinel_config_revision_id,
        "calibration_revision_id": sentinel_calibration_revision_id,
        "observed_at_utc": observed_at_utc,
        "original_timestamp": original_timestamp,
        "source_timezone": source_timezone,
        "raw_value": None,
        "raw_unit": None,
        "calibrated_value": None,
        "calibrated_unit": None,
        "heater_state": heater_state,
        "heater_reason": heater_reason,
        "gap_range_end": None,
        "gap_reason": None,
    }


def compute_payload_hash(payload_dict):
    """Compute payload hash using the canonical sensor event payload serializer."""
    return hashlib.sha256(
        canonicalize_sensor_payload(payload_dict).encode("utf-8")
    ).hexdigest()


# ---------------------------------------------------------------------------
# Mapped sample validation
# ---------------------------------------------------------------------------

_REQUIRED_OUTBOX_KEYS = frozenset({
    "producer_id", "generation_id", "sequence", "payload_hash",
    "event_type", "terrarium_id", "label",
})


def validate_mapped_sample(
    *,
    sample_id,
    projection_name,
    map_row,
    outbox_row,
    source_row,
    source_timezone,
    dst_policy,
    proof_scope,
    scope_sentinel,
):
    """Validate an exact mapped projection: map+outbox triple/hash/type, independently canonicalized.

    map_row: dict with keys producer_id, generation_id, sequence, payload_hash, event_type
    outbox_row: dict with keys producer_id, generation_id, sequence, payload_hash, event_type,
                event_json (the stored canonical JSON string)
    source_row: the original sensor_samples row dict (has timestamp, temp_c, humidity_pct, etc.)
    proof_scope: the sensor_samples section of the source-mapping-proof (for unit/label/terrarium)
    scope_sentinel: dict with sentinel_config_revision_id, sentinel_calibration_revision_id

    Returns validated event dict (with event_id derived from triple).
    Raises MigrationBlockingError on any mismatch.
    """
    # Step 1: map triple must match outbox triple
    map_triple = (map_row["producer_id"], map_row["generation_id"], map_row["sequence"])
    outbox_triple = (outbox_row["producer_id"], outbox_row["generation_id"], outbox_row["sequence"])
    if map_triple != outbox_triple:
        raise MigrationBlockingError(
            f"sample_id={sample_id} projection={projection_name!r}: "
            f"map triple {map_triple} != outbox triple {outbox_triple}."
        )
    # Step 2: map hash must match outbox hash
    if map_row["payload_hash"] != outbox_row["payload_hash"]:
        raise MigrationBlockingError(
            f"sample_id={sample_id} projection={projection_name!r}: "
            f"map payload_hash {map_row['payload_hash']!r} != outbox {outbox_row['payload_hash']!r}."
        )
    # Step 3: event_type must match
    if map_row["event_type"] != outbox_row["event_type"]:
        raise MigrationBlockingError(
            f"sample_id={sample_id} projection={projection_name!r}: "
            f"map event_type {map_row['event_type']!r} != outbox {outbox_row['event_type']!r}."
        )
    # Step 4: independently parse and canonicalize the exact stored event payload.
    try:
        event = json.loads(outbox_row["event_json"])
    except (TypeError, json.JSONDecodeError) as exc:
        raise MigrationBlockingError("Mapped outbox event_json is invalid.") from exc
    if not isinstance(event, dict):
        raise MigrationBlockingError("Mapped outbox event_json must be an object.")
    recomputed_hash = compute_payload_hash(event)
    if recomputed_hash != outbox_row["payload_hash"]:
        raise MigrationBlockingError(
            f"sample_id={sample_id} projection={projection_name!r}: "
            f"independently recomputed hash {recomputed_hash!r} != stored {outbox_row['payload_hash']!r}."
        )

    # Step 5: compare source-observable semantics without inventing raw values or revisions.
    naive_ts = source_row.get("timestamp", "")
    utc_dt, _ = resolve_timestamp(naive_ts, source_timezone, dst_policy)
    observed_at = utc_to_observed_at_str(utc_dt)

    producer_id, generation_id, sequence = map_triple
    terrarium_id = event.get("terrarium_id", "")
    label = event.get("label", "")
    if terrarium_id != scope_sentinel.get("terrarium_id") or label != scope_sentinel.get("label"):
        raise MigrationBlockingError("Mapped event scope does not match the source projection.")
    if event.get("producer_id") != producer_id or event.get("generation_id") != generation_id or event.get("sequence") != sequence:
        raise MigrationBlockingError("Mapped event identity fields do not match its triple.")
    if event.get("original_timestamp") != source_row.get("timestamp") or event.get("source_timezone") != source_timezone or event.get("observed_at_utc") != observed_at:
        raise MigrationBlockingError("Mapped event timestamp semantics do not match the source sample.")

    if projection_name == PROJ_TEMPERATURE:
        expected_value, expected_unit, expected_type = source_row["temp_c"], proof_scope["temperature"]["unit"], "reading"
    elif projection_name == PROJ_HUMIDITY:
        expected_value, expected_unit, expected_type = source_row["humidity_pct"], proof_scope["humidity"]["unit"], "reading"
    elif projection_name == PROJ_HEATER_MARKER:
        heater_mapping = proof_scope["heater-marker"]
        if event.get("event_type") != "heater_marker" or event.get("heater_state") != heater_mapping["state"] or event.get("heater_reason") != heater_mapping["reason"]:
            raise MigrationBlockingError("Mapped heater semantics do not match the source proof.")
        expected_value = expected_unit = expected_type = None
    else:
        raise MigrationBlockingError(f"Unknown projection_name: {projection_name!r}")

    if expected_type is not None and (event.get("event_type") != expected_type or event.get("calibrated_value") != expected_value or event.get("calibrated_unit") != expected_unit):
        raise MigrationBlockingError("Mapped reading semantics do not match the source sample.")

    eid = canonical_event_id(producer_id, generation_id, sequence)
    return {
        "event_id": eid,
        "producer_id": producer_id,
        "generation_id": generation_id,
        "sequence": sequence,
        "payload_hash": outbox_row["payload_hash"],
        "event_type": outbox_row["event_type"],
        "config_revision_id": event.get("config_revision_id"),
        "calibration_revision_id": event.get("calibration_revision_id"),
    }


# ---------------------------------------------------------------------------
# Premap exemption verification
# ---------------------------------------------------------------------------

def verify_premap_exemptions(
    premap_manifest,
    selected_outbox_rows,
    map_rows_by_triple,
):
    """Verify premap events: each manifest entry must match exactly one outbox row with no map.

    premap_manifest: parsed manifest dict from parse_premap_evidence_manifest.
    selected_outbox_rows: list of dicts representing outbox rows in the rehearsal/final boundary.
        Each must have: producer_id, generation_id, sequence, payload_hash, event_type.
    map_rows_by_triple: dict mapping (producer_id, generation_id, sequence) -> map_row or None.
        A missing key or None value means no map row exists.

    Returns set of exempt triples (producer_id, generation_id, sequence).
    Raises MigrationBlockingError on any mismatch, miss, extra, or mapped premap.
    """
    entries = premap_manifest["entries"]
    # Build outbox index
    outbox_index = {}
    for row in selected_outbox_rows:
        triple = (row["producer_id"], row["generation_id"], row["sequence"])
        outbox_index[triple] = row

    exempt_triples = set()
    for entry in entries:
        triple = (entry["producer_id"], entry["generation_id"], entry["sequence"])
        # Must have no map row
        map_row = map_rows_by_triple.get(triple)
        if map_row is not None:
            raise MigrationBlockingError(
                f"Premap entry {triple!r} has a map row — premaps must be unmapped."
            )
        # Must match an outbox row
        outbox_row = outbox_index.get(triple)
        if outbox_row is None:
            raise MigrationBlockingError(
                f"Premap entry {triple!r} not found in selected outbox rows."
            )
        if outbox_row["payload_hash"] != entry["payload_hash"]:
            raise MigrationBlockingError(
                f"Premap {triple!r} payload_hash mismatch: "
                f"manifest {entry['payload_hash']!r} != outbox {outbox_row['payload_hash']!r}."
            )
        if outbox_row["event_type"] != entry["event_type"]:
            raise MigrationBlockingError(
                f"Premap {triple!r} event_type mismatch: "
                f"manifest {entry['event_type']!r} != outbox {outbox_row['event_type']!r}."
            )
        exempt_triples.add(triple)

    # Every selected canonical outbox row without a reverse map must be either a premap or blocked
    manifest_triples = {
        (e["producer_id"], e["generation_id"], e["sequence"]) for e in entries
    }
    if exempt_triples != manifest_triples:
        raise MigrationBlockingError("Premap manifest triple set mismatch.")

    return exempt_triples


def check_reverse_map_corruption(
    selected_outbox_rows,
    map_rows_by_triple,
    exempt_triples,
):
    """Verify no unexempted outbox event is missing its reverse map (corruption check).

    selected_outbox_rows: outbox rows in the boundary.
    map_rows_by_triple: dict (producer_id, generation_id, sequence) -> map_row|None.
    exempt_triples: set of premap-exempt triples.

    Raises MigrationBlockingError if any non-exempt outbox row lacks a reverse map.
    """
    for row in selected_outbox_rows:
        triple = (row["producer_id"], row["generation_id"], row["sequence"])
        if triple in exempt_triples:
            continue
        map_row = map_rows_by_triple.get(triple)
        if map_row is None:
            raise MigrationBlockingError(
                f"Outbox event {triple!r} has no reverse map entry and is not a premap — "
                "this is a corruption condition."
            )


# ---------------------------------------------------------------------------
# Final-mode activation receipt boundary filtering
# ---------------------------------------------------------------------------



# ---------------------------------------------------------------------------
# Re-exported from sensors.sensor_migration_ledger
# ---------------------------------------------------------------------------

try:
    from sensor_migration_ledger import (  # noqa: E402
        _REQUIRED_RECEIPT_PAYLOAD_TOP,
        _REQUIRED_WATERMARK_KEYS,
        _REQUIRED_NEW_GEN_KEYS,
        parse_activation_receipt_payload,
        apply_final_mode_boundary,
        build_mapping_manifest,
        build_expected_ledger_lines,
        build_expected_ledger_bytes,
        compute_dry_run_id,
        build_dry_run_report,
    )
except ImportError:
    from sensors.sensor_migration_ledger import (  # noqa: E402
        _REQUIRED_RECEIPT_PAYLOAD_TOP,
        _REQUIRED_WATERMARK_KEYS,
        _REQUIRED_NEW_GEN_KEYS,
        parse_activation_receipt_payload,
        apply_final_mode_boundary,
        build_mapping_manifest,
        build_expected_ledger_lines,
        build_expected_ledger_bytes,
        compute_dry_run_id,
        build_dry_run_report,
    )

__all__ = [
    "CONTRACT_DRY_RUN_ID",
    "_lp",
    "_parse_canonical_json",
    "_REQUIRED_RECEIPT_PAYLOAD_TOP",
    "_REQUIRED_WATERMARK_KEYS",
    "_REQUIRED_NEW_GEN_KEYS",
    "parse_activation_receipt_payload",
    "apply_final_mode_boundary",
    "build_mapping_manifest",
    "build_expected_ledger_lines",
    "build_expected_ledger_bytes",
    "compute_dry_run_id",
    "build_dry_run_report",
]
