"""BW-07 sensor-migration artifact parsing and validation.

Canonical JSON / UTF-8 ordering / identity / timestamp primitives live in
sensor_migration_canonical.py and are re-exported here so existing imports from
sensor_migration_contract continue to work.
"""

import hashlib
import re as _re

try:
    from sensor_migration_canonical import (
        DOMAIN_LEGACY_EVENT,
        DOMAIN_CANONICAL_EVENT_ID,
        PROJ_TEMPERATURE,
        PROJ_HUMIDITY,
        PROJ_HEATER_MARKER,
        SENSOR_SAMPLES_PROJECTIONS,
        SENSOR_READINGS_PROJECTIONS,
        TABLE_RANK,
        DST_POLICY_REJECT_REJECT,
        DST_POLICY_EARLIER_REJECT,
        DST_POLICY_LATER_REJECT,
        VALID_DST_POLICIES,
        TS_VALID,
        TS_AMBIGUOUS,
        TS_NONEXISTENT,
        TS_MALFORMED,
        CONTRACT_ALLOCATION_POLICY,
        CONTRACT_SOURCE_MAPPING_PROOF,
        CONTRACT_PREMAP_EVIDENCE,
        CONTRACT_DRY_RUN_REPORT,
        CONTRACT_METADATA,
        CONTRACT_SENTINEL_REVISION,
        CONTRACT_DRY_RUN_ID,
        CONTRACT_FINAL_METADATA,
        CONTRACT_FINAL_DRY_RUN_ID,
        _MAX_SAFE_INT,
        MigrationBlockingError,
        _check_scalar,
        _encode_string_no_normalization,
        canonical_json_bytes,
        _reject_duplicate_keys,
        _parse_canonical_json,
        canonical_json_sha256,
        utf8_bytes_key,
        utf8_bytes_less,
        utf8_sort,
        utf8_sort_by_components,
        _lp,
        legacy_id,
        legacy_id_samples,
        legacy_id_readings,
        canonical_event_id,
        _NAIVE_ISO_RE,
        _OFFSET_ISO_RE,
        _offset_timestamp,
        classify_timestamp,
        resolve_timestamp,
        utc_to_observed_at_str,
    )
except ImportError:  # pragma: no cover - package-relative import path
    from sensors.sensor_migration_canonical import (
        DOMAIN_LEGACY_EVENT,
        DOMAIN_CANONICAL_EVENT_ID,
        PROJ_TEMPERATURE,
        PROJ_HUMIDITY,
        PROJ_HEATER_MARKER,
        SENSOR_SAMPLES_PROJECTIONS,
        SENSOR_READINGS_PROJECTIONS,
        TABLE_RANK,
        DST_POLICY_REJECT_REJECT,
        DST_POLICY_EARLIER_REJECT,
        DST_POLICY_LATER_REJECT,
        VALID_DST_POLICIES,
        TS_VALID,
        TS_AMBIGUOUS,
        TS_NONEXISTENT,
        TS_MALFORMED,
        CONTRACT_ALLOCATION_POLICY,
        CONTRACT_SOURCE_MAPPING_PROOF,
        CONTRACT_PREMAP_EVIDENCE,
        CONTRACT_DRY_RUN_REPORT,
        CONTRACT_METADATA,
        CONTRACT_SENTINEL_REVISION,
        CONTRACT_DRY_RUN_ID,
        CONTRACT_FINAL_METADATA,
        CONTRACT_FINAL_DRY_RUN_ID,
        _MAX_SAFE_INT,
        MigrationBlockingError,
        _check_scalar,
        _encode_string_no_normalization,
        canonical_json_bytes,
        _reject_duplicate_keys,
        _parse_canonical_json,
        canonical_json_sha256,
        utf8_bytes_key,
        utf8_bytes_less,
        utf8_sort,
        utf8_sort_by_components,
        _lp,
        legacy_id,
        legacy_id_samples,
        legacy_id_readings,
        canonical_event_id,
        _NAIVE_ISO_RE,
        _OFFSET_ISO_RE,
        _offset_timestamp,
        classify_timestamp,
        resolve_timestamp,
        utc_to_observed_at_str,
    )


# ---------------------------------------------------------------------------
# Allocation-policy parsing and validation
# ---------------------------------------------------------------------------

_REQUIRED_ALLOCATION_POLICY_TOP = (
    "contract_version", "source_namespace", "migration_principal_id", "scopes",
)
_REQUIRED_SCOPE_KEYS = (
    "terrarium_id", "label", "producer_id", "producer_allocation", "producer_node_id",
    "generation_id",
    "sequence_start", "sequence_end",
    "sentinel_config_revision_id", "sentinel_config_revision_sha256",
    "sentinel_config_revision_payload",
    "sentinel_calibration_revision_id", "sentinel_calibration_revision_sha256",
    "sentinel_calibration_revision_payload",
)
_REQUIRED_SENTINEL_KEYS = ("contract_version", "revision_kind", "provenance", "terrarium_id", "label")
_MACHINE_ID_RE = _re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _validate_machine_id(value, field):
    if not isinstance(value, str) or not _MACHINE_ID_RE.fullmatch(value):
        raise MigrationBlockingError(f"Invalid machine id for {field!r}: {value!r}")
    return value


def _validate_sha256(value, field):
    if not isinstance(value, str) or len(value) != 64 or not all(c in "0123456789abcdef" for c in value):
        raise MigrationBlockingError(f"Invalid SHA-256 for {field!r}: {value!r}")
    return value


def parse_allocation_policy(raw_bytes):
    """Parse and strictly validate allocation-policy canonical JSON bytes.

    Returns the parsed policy dict. Raises MigrationBlockingError on any violation.
    """
    policy = _parse_canonical_json(raw_bytes, "allocation-policy")
    # Exact key order
    if not isinstance(policy, dict):
        raise MigrationBlockingError("allocation-policy must be a JSON object.")
    if tuple(policy.keys()) != _REQUIRED_ALLOCATION_POLICY_TOP:
        raise MigrationBlockingError(
            f"allocation-policy top-level keys must be exactly "
            f"{_REQUIRED_ALLOCATION_POLICY_TOP}; got {tuple(policy.keys())}"
        )
    if policy["contract_version"] != CONTRACT_ALLOCATION_POLICY:
        raise MigrationBlockingError(
            f"allocation-policy contract_version must be {CONTRACT_ALLOCATION_POLICY!r}."
        )
    if not isinstance(policy["source_namespace"], str) or not policy["source_namespace"]:
        raise MigrationBlockingError("allocation-policy source_namespace must be a non-empty string.")
    _validate_machine_id(policy["migration_principal_id"], "migration_principal_id")
    scopes = policy["scopes"]
    if not isinstance(scopes, list):
        raise MigrationBlockingError("allocation-policy scopes must be an array.")

    # Validate each scope
    seen_scopes = set()
    seen_producers = {}  # (producer_id, generation_id) -> scope
    prev_scope_key = None
    for scope in scopes:
        if not isinstance(scope, dict):
            raise MigrationBlockingError("Each allocation scope must be an object.")
        if tuple(scope.keys()) != _REQUIRED_SCOPE_KEYS:
            raise MigrationBlockingError(
                f"Scope keys must be exactly {_REQUIRED_SCOPE_KEYS}; got {tuple(scope.keys())}"
            )
        tid = scope["terrarium_id"]
        label = scope["label"]
        if not isinstance(tid, str) or not tid:
            raise MigrationBlockingError("Scope terrarium_id must be non-empty string.")
        if not isinstance(label, str):
            raise MigrationBlockingError("Scope label must be a string.")
        scope_key = (tid, label)
        if scope_key in seen_scopes:
            raise MigrationBlockingError(
                f"Duplicate scope (terrarium_id={tid!r}, label={label!r}) in allocation-policy."
            )
        # Verify ascending UTF-8 bytewise sort order
        sort_key = (tid.encode("utf-8"), label.encode("utf-8"))
        if prev_scope_key is not None and sort_key < prev_scope_key:
            raise MigrationBlockingError("allocation-policy scopes are not in ascending UTF-8 sort order.")
        if prev_scope_key is not None and sort_key == prev_scope_key:
            raise MigrationBlockingError("allocation-policy scope sort key collision.")
        prev_scope_key = sort_key
        seen_scopes.add(scope_key)

        _validate_machine_id(scope["producer_id"], "producer_id")
        if scope["producer_allocation"] not in ("existing_exact", "reserve_missing_exact_scope"):
            raise MigrationBlockingError("Scope producer_allocation is invalid.")
        _validate_machine_id(scope["producer_node_id"], "producer_node_id")
        _validate_machine_id(scope["generation_id"], "generation_id")

        gen_key = (scope["producer_id"], scope["generation_id"])
        if gen_key in seen_producers:
            raise MigrationBlockingError(
                f"Duplicate (producer_id, generation_id) {gen_key!r} in allocation-policy."
            )
        seen_producers[gen_key] = scope_key

        seq_start = scope["sequence_start"]
        seq_end = scope["sequence_end"]
        if (not isinstance(seq_start, int) or isinstance(seq_start, bool)
                or not isinstance(seq_end, int) or isinstance(seq_end, bool)
                or seq_start <= 0 or seq_end < seq_start):
            raise MigrationBlockingError(
                f"Scope sequence range [{seq_start}, {seq_end}] is invalid."
            )

        # Validate sentinel revision payloads
        for kind in ("config", "calibration"):
            payload_key = f"sentinel_{kind}_revision_payload"
            sha_key = f"sentinel_{kind}_revision_sha256"
            rev_id_key = f"sentinel_{kind}_revision_id"
            payload_str = scope[payload_key]
            if not isinstance(payload_str, str):
                raise MigrationBlockingError(f"Sentinel {kind} payload must be a string.")
            # Validate the sentinel payload is canonical JSON+LF
            sentinel = _parse_canonical_json(payload_str.encode("utf-8"), f"sentinel {kind}")
            if not isinstance(sentinel, dict) or tuple(sentinel.keys()) != _REQUIRED_SENTINEL_KEYS:
                raise MigrationBlockingError(
                    f"Sentinel {kind} payload keys must be exactly {_REQUIRED_SENTINEL_KEYS}."
                )
            if sentinel["contract_version"] != CONTRACT_SENTINEL_REVISION:
                raise MigrationBlockingError(
                    f"Sentinel {kind} contract_version must be {CONTRACT_SENTINEL_REVISION!r}."
                )
            if sentinel["revision_kind"] != kind:
                raise MigrationBlockingError(
                    f"Sentinel revision_kind must be {kind!r}, got {sentinel['revision_kind']!r}."
                )
            if sentinel["provenance"] != "unknown":
                raise MigrationBlockingError("Sentinel provenance must be 'unknown'.")
            if sentinel["terrarium_id"] != tid:
                raise MigrationBlockingError(
                    f"Sentinel terrarium_id {sentinel['terrarium_id']!r} != scope {tid!r}."
                )
            if sentinel["label"] != label:
                raise MigrationBlockingError(
                    f"Sentinel label {sentinel['label']!r} != scope {label!r}."
                )
            # Verify hash: SHA-256 of exact payload_str bytes (payload_str ends with LF as per contract)
            if not payload_str.endswith("\n"):
                raise MigrationBlockingError(
                    f"Sentinel {kind} payload must end with exactly one LF."
                )
            expected_sha = hashlib.sha256(payload_str.encode("utf-8")).hexdigest()
            _validate_sha256(scope[sha_key], sha_key)
            if scope[sha_key] != expected_sha:
                raise MigrationBlockingError(
                    f"Sentinel {kind} SHA-256 mismatch: expected {expected_sha!r}, "
                    f"got {scope[sha_key]!r}."
                )
            _validate_machine_id(scope[rev_id_key], rev_id_key)

    return policy


# ---------------------------------------------------------------------------
# Source-mapping-proof parsing and validation
# ---------------------------------------------------------------------------

_REQUIRED_PROOF_TOP = (
    "contract_version", "source_namespace", "evidence",
    "sensor_samples", "sensor_readings", "sensor_readings_secondary",
)
_REQUIRED_EVIDENCE_KEYS = ("commit", "claim")
_REQUIRED_SAMPLES_KEYS = ("temperature", "humidity", "heater-marker")
_REQUIRED_SCALAR_MAPPING_KEYS = ("terrarium_source", "label_source", "unit")
_REQUIRED_HEATER_MAPPING_KEYS = ("terrarium_source", "target_label", "state", "reason")
_REQUIRED_READINGS_ENTRY_KEYS = ("column", "projection_name", "terrarium_id", "label", "unit")
_REQUIRED_SECONDARY_KEYS = ("required_row_count",)


def parse_source_mapping_proof(raw_bytes):
    """Parse and strictly validate source-mapping-proof canonical JSON bytes.

    Returns the parsed proof dict. Raises MigrationBlockingError on any violation.
    """
    proof = _parse_canonical_json(raw_bytes, "source-mapping-proof")
    if not isinstance(proof, dict):
        raise MigrationBlockingError("source-mapping-proof must be a JSON object.")
    if tuple(proof.keys()) != _REQUIRED_PROOF_TOP:
        raise MigrationBlockingError(
            f"source-mapping-proof top-level keys must be exactly {_REQUIRED_PROOF_TOP}; "
            f"got {tuple(proof.keys())}"
        )
    if proof["contract_version"] != CONTRACT_SOURCE_MAPPING_PROOF:
        raise MigrationBlockingError(
            f"source-mapping-proof contract_version must be {CONTRACT_SOURCE_MAPPING_PROOF!r}."
        )
    if not isinstance(proof["source_namespace"], str) or not proof["source_namespace"]:
        raise MigrationBlockingError("source-mapping-proof source_namespace must be non-empty string.")

    # Validate evidence array
    evidence = proof["evidence"]
    if not isinstance(evidence, list):
        raise MigrationBlockingError("source-mapping-proof evidence must be an array.")
    prev_ev_key = None
    for ev in evidence:
        if not isinstance(ev, dict) or tuple(ev.keys()) != _REQUIRED_EVIDENCE_KEYS:
            raise MigrationBlockingError(
                f"evidence entries must have keys exactly {_REQUIRED_EVIDENCE_KEYS}."
            )
        if not isinstance(ev["commit"], str) or not isinstance(ev["claim"], str):
            raise MigrationBlockingError("evidence commit and claim must be strings.")
        ev_key = (ev["commit"].encode("utf-8"), ev["claim"].encode("utf-8"))
        if prev_ev_key is not None and ev_key < prev_ev_key:
            raise MigrationBlockingError("evidence entries are not in ascending UTF-8 sort order.")
        if prev_ev_key is not None and ev_key == prev_ev_key:
            raise MigrationBlockingError("Duplicate evidence entry detected.")
        prev_ev_key = ev_key

    # Validate sensor_samples section
    samples = proof["sensor_samples"]
    if not isinstance(samples, dict) or tuple(samples.keys()) != _REQUIRED_SAMPLES_KEYS:
        raise MigrationBlockingError(
            f"sensor_samples keys must be exactly {_REQUIRED_SAMPLES_KEYS}."
        )
    for proj in ("temperature", "humidity"):
        mapping = samples[proj]
        if not isinstance(mapping, dict) or tuple(mapping.keys()) != _REQUIRED_SCALAR_MAPPING_KEYS:
            raise MigrationBlockingError(
                f"sensor_samples[{proj!r}] keys must be exactly {_REQUIRED_SCALAR_MAPPING_KEYS}."
            )
        for field in _REQUIRED_SCALAR_MAPPING_KEYS:
            if not isinstance(mapping[field], str) or not mapping[field]:
                raise MigrationBlockingError(
                    f"sensor_samples[{proj!r}][{field!r}] must be non-empty string."
                )
    heater = samples["heater-marker"]
    if not isinstance(heater, dict) or tuple(heater.keys()) != _REQUIRED_HEATER_MAPPING_KEYS:
        raise MigrationBlockingError(
            f"sensor_samples['heater-marker'] keys must be exactly {_REQUIRED_HEATER_MAPPING_KEYS}."
        )
    for field in _REQUIRED_HEATER_MAPPING_KEYS:
        if not isinstance(heater[field], str) or not heater[field]:
            raise MigrationBlockingError(
                f"sensor_samples['heater-marker'][{field!r}] must be non-empty string."
            )

    # Validate sensor_readings section: exactly 8 entries in frozen projection order
    readings = proof["sensor_readings"]
    if not isinstance(readings, list) or len(readings) != 8:
        raise MigrationBlockingError(
            "sensor_readings must be an array of exactly 8 entries."
        )
    seen_columns = set()
    seen_projections = set()
    for idx, entry in enumerate(readings):
        if not isinstance(entry, dict) or tuple(entry.keys()) != _REQUIRED_READINGS_ENTRY_KEYS:
            raise MigrationBlockingError(
                f"sensor_readings[{idx}] keys must be exactly {_REQUIRED_READINGS_ENTRY_KEYS}."
            )
        if entry["projection_name"] != SENSOR_READINGS_PROJECTIONS[idx]:
            raise MigrationBlockingError(
                f"sensor_readings[{idx}] projection_name must be "
                f"{SENSOR_READINGS_PROJECTIONS[idx]!r}; got {entry['projection_name']!r}."
            )
        col = entry["column"]
        proj = entry["projection_name"]
        if col in seen_columns:
            raise MigrationBlockingError(f"Duplicate column {col!r} in sensor_readings mapping.")
        if proj in seen_projections:
            raise MigrationBlockingError(f"Duplicate projection_name {proj!r} in sensor_readings.")
        seen_columns.add(col)
        seen_projections.add(proj)
        for field in _REQUIRED_READINGS_ENTRY_KEYS:
            if not isinstance(entry[field], str) or not entry[field]:
                raise MigrationBlockingError(
                    f"sensor_readings[{idx}][{field!r}] must be non-empty string."
                )

    # Validate sensor_readings_secondary
    secondary = proof["sensor_readings_secondary"]
    if not isinstance(secondary, dict) or tuple(secondary.keys()) != _REQUIRED_SECONDARY_KEYS:
        raise MigrationBlockingError(
            f"sensor_readings_secondary keys must be exactly {_REQUIRED_SECONDARY_KEYS}."
        )
    if secondary["required_row_count"] != 0:
        raise MigrationBlockingError(
            "sensor_readings_secondary required_row_count must be 0; "
            f"got {secondary['required_row_count']!r}."
        )

    return proof


# ---------------------------------------------------------------------------
# Premap-evidence manifest parsing and validation
# ---------------------------------------------------------------------------

_REQUIRED_PILOT_TOP = ("contract_version", "source_namespace", "entries")
_REQUIRED_PILOT_ENTRY_KEYS = (
    "producer_id", "generation_id", "sequence", "payload_hash", "event_type"
)
_VALID_EVENT_TYPES = frozenset({"reading", "heater_marker", "gap_marker"})
_REVIEWED_PREMAP_PAIRS = frozenset({
    ("ambient-terrarium-room", "gen-1"), ("bicho-s-woodland-basking", "gen-1"),
    ("bicho-s-woodland-cold-side", "gen-1"), ("bicho-s-woodland-hot-side", "gen-1"),
    ("gaia-bask", "gen-1"), ("gaia-canopy", "gen-1"),
    ("gaia-forest-floor", "gen-1"), ("gaia-mid-height", "gen-1"),
})
_PREMAP_SEQUENCE_COUNT = 62


def parse_premap_evidence_manifest(raw_bytes):
    """Parse and strictly validate premap-evidence-manifest canonical JSON bytes.

    Returns the parsed manifest dict. Raises MigrationBlockingError on any violation.
    """
    manifest = _parse_canonical_json(raw_bytes, "premap-evidence-manifest")
    if not isinstance(manifest, dict):
        raise MigrationBlockingError("premap-evidence-manifest must be a JSON object.")
    if tuple(manifest.keys()) != _REQUIRED_PILOT_TOP:
        raise MigrationBlockingError(
            f"premap-evidence-manifest top-level keys must be exactly {_REQUIRED_PILOT_TOP}."
        )
    if manifest["contract_version"] != CONTRACT_PREMAP_EVIDENCE:
        raise MigrationBlockingError(
            f"premap-evidence-manifest contract_version must be {CONTRACT_PREMAP_EVIDENCE!r}."
        )
    if not isinstance(manifest["source_namespace"], str) or not manifest["source_namespace"]:
        raise MigrationBlockingError(
            "premap-evidence-manifest source_namespace must be non-empty string."
        )
    entries = manifest["entries"]
    if not isinstance(entries, list):
        raise MigrationBlockingError("premap-evidence-manifest entries must be an array.")
    if len(entries) != 496:
        raise MigrationBlockingError("premap-evidence-manifest must contain exactly 496 entries.")

    seen = set()
    prev_sort_key = None
    for idx, entry in enumerate(entries):
        if not isinstance(entry, dict) or tuple(entry.keys()) != _REQUIRED_PILOT_ENTRY_KEYS:
            raise MigrationBlockingError(
                f"premap entry [{idx}] keys must be exactly {_REQUIRED_PILOT_ENTRY_KEYS}."
            )
        _validate_machine_id(entry["producer_id"], "producer_id")
        _validate_machine_id(entry["generation_id"], "generation_id")
        seq = entry["sequence"]
        if not isinstance(seq, int) or isinstance(seq, bool) or seq <= 0 or seq > _MAX_SAFE_INT:
            raise MigrationBlockingError(f"premap entry [{idx}] sequence must be a positive safe integer.")
        _validate_sha256(entry["payload_hash"], "payload_hash")
        if entry["event_type"] != "reading":
            raise MigrationBlockingError(
                f"premap entry [{idx}] event_type must be 'reading'."
            )
        if (entry["producer_id"], entry["generation_id"]) not in _REVIEWED_PREMAP_PAIRS:
            raise MigrationBlockingError(f"premap entry [{idx}] is not a reviewed old producer/gen-1 pair.")
        triple = (entry["producer_id"], entry["generation_id"], seq)
        if triple in seen:
            raise MigrationBlockingError(
                f"Duplicate premap entry triple {triple!r} at index {idx}."
            )
        seen.add(triple)
        # Verify ascending sort by (producer_id, generation_id, sequence) UTF-8 bytewise
        sort_key = (
            entry["producer_id"].encode("utf-8"),
            entry["generation_id"].encode("utf-8"),
            str(seq).encode("utf-8"),
        )
        if prev_sort_key is not None and sort_key < prev_sort_key:
            raise MigrationBlockingError(
                "premap entries are not in ascending UTF-8 sort order by (producer_id, generation_id, sequence)."
            )
        prev_sort_key = sort_key

    expected = {(producer, generation, sequence)
                for producer, generation in _REVIEWED_PREMAP_PAIRS
                for sequence in range(1, _PREMAP_SEQUENCE_COUNT + 1)}
    if seen != expected:
        raise MigrationBlockingError("premap entries must contain exactly sequences 1..62 for each reviewed pair.")
    return manifest

__all__ = [
    "CONTRACT_ALLOCATION_POLICY",
    "CONTRACT_DRY_RUN_ID",
    "CONTRACT_DRY_RUN_REPORT",
    "CONTRACT_FINAL_DRY_RUN_ID",
    "CONTRACT_FINAL_METADATA",
    "CONTRACT_METADATA",
    "CONTRACT_PREMAP_EVIDENCE",
    "CONTRACT_SENTINEL_REVISION",
    "CONTRACT_SOURCE_MAPPING_PROOF",
    "DOMAIN_CANONICAL_EVENT_ID",
    "DOMAIN_LEGACY_EVENT",
    "DST_POLICY_EARLIER_REJECT",
    "DST_POLICY_LATER_REJECT",
    "DST_POLICY_REJECT_REJECT",
    "MigrationBlockingError",
    "PROJ_HEATER_MARKER",
    "PROJ_HUMIDITY",
    "PROJ_TEMPERATURE",
    "SENSOR_READINGS_PROJECTIONS",
    "SENSOR_SAMPLES_PROJECTIONS",
    "TABLE_RANK",
    "TS_AMBIGUOUS",
    "TS_MALFORMED",
    "TS_NONEXISTENT",
    "TS_VALID",
    "VALID_DST_POLICIES",
    "_MAX_SAFE_INT",
    "_NAIVE_ISO_RE",
    "_OFFSET_ISO_RE",
    "_check_scalar",
    "_encode_string_no_normalization",
    "_lp",
    "_offset_timestamp",
    "_parse_canonical_json",
    "_reject_duplicate_keys",
    "_validate_machine_id",
    "_validate_sha256",
    "canonical_event_id",
    "canonical_json_bytes",
    "canonical_json_sha256",
    "classify_timestamp",
    "legacy_id",
    "legacy_id_readings",
    "legacy_id_samples",
    "parse_allocation_policy",
    "parse_premap_evidence_manifest",
    "parse_source_mapping_proof",
    "resolve_timestamp",
    "utc_to_observed_at_str",
    "utf8_bytes_key",
    "utf8_bytes_less",
    "utf8_sort",
    "utf8_sort_by_components",
]
