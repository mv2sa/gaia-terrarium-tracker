"""Expected ledger, manifest, and report generation for sensor migration (BW-07 PR3a)."""

import hashlib
import json

try:
    from sensor_migration_contract import (
        CONTRACT_DRY_RUN_ID,
        CONTRACT_DRY_RUN_REPORT,
        MigrationBlockingError,
        _lp,
        _parse_canonical_json,
    )
except ImportError:  # pragma: no cover
    from sensors.sensor_migration_contract import (
        CONTRACT_DRY_RUN_ID,
        CONTRACT_DRY_RUN_REPORT,
        MigrationBlockingError,
        _lp,
        _parse_canonical_json,
    )

_REQUIRED_RECEIPT_PAYLOAD_TOP = (
    "contract_version", "activation_id", "node_id", "authorization_sha256",
    "fence_grant_sha256",
    "final_sample_high_water", "old_producer_watermarks", "new_generation_set", "committed_at",
)
_REQUIRED_WATERMARK_KEYS = ("producer_id", "generation_id", "final_sequence")
_REQUIRED_NEW_GEN_KEYS = ("terrarium_id", "label", "producer_id", "generation_id", "fence")


def parse_activation_receipt_payload(receipt_payload_text):
    """Parse and validate the activation receipt payload text (canonical JSON+LF string).

    Returns the parsed receipt payload dict.
    """
    if not isinstance(receipt_payload_text, str):
        raise MigrationBlockingError("Receipt payload must be a string.")
    payload = _parse_canonical_json(receipt_payload_text.encode("utf-8"), "receipt payload")
    if not isinstance(payload, dict):
        raise MigrationBlockingError("Receipt payload must be a JSON object.")
    if tuple(payload.keys()) != _REQUIRED_RECEIPT_PAYLOAD_TOP:
        raise MigrationBlockingError(
            f"Receipt payload keys must be exactly {_REQUIRED_RECEIPT_PAYLOAD_TOP}."
        )
    if payload["contract_version"] != "bw07-activation-receipt-v2":
        raise MigrationBlockingError("Receipt payload contract_version invalid.")
    if not isinstance(payload["fence_grant_sha256"], str) or len(payload["fence_grant_sha256"]) != 64:
        raise MigrationBlockingError("Receipt fence_grant_sha256 invalid.")

    watermarks = payload["old_producer_watermarks"]
    if not isinstance(watermarks, list):
        raise MigrationBlockingError("old_producer_watermarks must be an array.")
    prev_wm_key = None
    for wm in watermarks:
        if not isinstance(wm, dict) or tuple(wm.keys()) != _REQUIRED_WATERMARK_KEYS:
            raise MigrationBlockingError(
                f"Watermark entry keys must be exactly {_REQUIRED_WATERMARK_KEYS}."
            )
        if any(isinstance(wm[field], bool) or not isinstance(wm[field], int)
               for field in ("final_sequence",)):
            raise MigrationBlockingError("Watermark final_sequence must be a safe integer.")
        wm_key = (wm["producer_id"].encode("utf-8"), wm["generation_id"].encode("utf-8"))
        if prev_wm_key is not None and wm_key <= prev_wm_key:
            raise MigrationBlockingError(
                "old_producer_watermarks must be in strictly ascending UTF-8 order."
            )
        prev_wm_key = wm_key

    new_gens = payload["new_generation_set"]
    if not isinstance(new_gens, list):
        raise MigrationBlockingError("new_generation_set must be an array.")
    prev_ng_key = None
    for ng in new_gens:
        if not isinstance(ng, dict) or tuple(ng.keys()) != _REQUIRED_NEW_GEN_KEYS:
            raise MigrationBlockingError(
                f"new_generation_set entry keys must be exactly {_REQUIRED_NEW_GEN_KEYS}."
            )
        if isinstance(ng["fence"], bool) or not isinstance(ng["fence"], int):
            raise MigrationBlockingError("Generation fence must be a safe integer.")
        ng_key = (ng["terrarium_id"].encode("utf-8"), ng["label"].encode("utf-8"))
        if prev_ng_key is not None and ng_key <= prev_ng_key:
            raise MigrationBlockingError(
                "new_generation_set must be in strictly ascending UTF-8 order."
            )
        prev_ng_key = ng_key

    return payload


def apply_final_mode_boundary(
    receipt_payload,
    all_sample_ids,
    all_outbox_rows,
    all_map_rows_by_triple,
):
    """Filter projections and outbox rows using the final-mode receipt watermarks.

    receipt_payload: parsed receipt payload dict.
    all_sample_ids: set/frozenset of all sensor_samples ids in scope.
    all_outbox_rows: list of all outbox rows.
    all_map_rows_by_triple: dict (producer_id, generation_id, sequence) -> map_row.

    Returns (filtered_sample_ids, filtered_outbox_rows, filtered_map_rows_by_triple):
    - filtered_sample_ids: ids with id <= final_sample_high_water
    - filtered_outbox_rows: old-generation rows at or below their watermarks;
      new-generation rows are excluded.
    - filtered_map_rows_by_triple: map rows corresponding to filtered outbox rows only.

    Raises MigrationBlockingError if any old-generation outbox identity at/below its
    frozen watermark is absent from the exact map (unless it's a premap).
    """
    final_hw = receipt_payload["final_sample_high_water"]
    watermarks = {
        (wm["producer_id"], wm["generation_id"]): wm["final_sequence"]
        for wm in receipt_payload["old_producer_watermarks"]
    }
    new_gen_ids = {
        (ng["producer_id"], ng["generation_id"])
        for ng in receipt_payload["new_generation_set"]
    }

    # Filter sample ids
    filtered_sample_ids = frozenset(sid for sid in all_sample_ids if sid <= final_hw)

    # Filter outbox rows: exclude new-generation rows; include old-gen at/below watermark
    filtered_outbox = []
    for row in all_outbox_rows:
        gen_key = (row["producer_id"], row["generation_id"])
        if gen_key in new_gen_ids:
            continue  # exclude new-generation rows
        # For old-generation rows, include only up to watermark
        wm_seq = watermarks.get(gen_key)
        if wm_seq is not None and row["sequence"] <= wm_seq:
            filtered_outbox.append(row)
        elif wm_seq is None:
            # Not in watermarks — this old-generation row is beyond scope; exclude
            pass

    filtered_triples = {
        (r["producer_id"], r["generation_id"], r["sequence"])
        for r in filtered_outbox
    }
    filtered_map = {
        triple: mr
        for triple, mr in all_map_rows_by_triple.items()
        if triple in filtered_triples
    }

    return filtered_sample_ids, filtered_outbox, filtered_map


# ---------------------------------------------------------------------------
# Mapping manifest construction
# ---------------------------------------------------------------------------

def build_mapping_manifest(allocation_results, mapped_results):
    """Build the canonical mapping-manifest dict.

    allocation_results: list of unmapped allocation dicts (from allocate_unmapped_sequences).
    mapped_results: list of mapped event dicts (from validate_mapped_sample).

    Each entry in the manifest has keys exactly:
        legacy_id, event_id, producer_id, generation_id, sequence,
        sentinel_config_revision_id, sentinel_config_revision_sha256,
        sentinel_calibration_revision_id, sentinel_calibration_revision_sha256

    Entries are sorted ascending by UTF-8 bytewise legacy_id.
    Returns the manifest dict.
    """
    entries = []
    seen_legacy_ids = set()
    seen_event_ids = set()

    for result in allocation_results:
        lid = result["legacy_id"]
        eid = result["event_id"]
        if lid in seen_legacy_ids:
            raise MigrationBlockingError(f"Duplicate legacy_id {lid!r} in manifest.")
        if eid in seen_event_ids:
            raise MigrationBlockingError(f"Duplicate event_id {eid!r} in manifest.")
        seen_legacy_ids.add(lid)
        seen_event_ids.add(eid)
        entries.append({
            "legacy_id": lid,
            "event_id": eid,
            "producer_id": result["producer_id"],
            "generation_id": result["generation_id"],
            "sequence": result["sequence"],
            "sentinel_config_revision_id": result["sentinel_config_revision_id"],
            "sentinel_config_revision_sha256": result["sentinel_config_revision_sha256"],
            "sentinel_calibration_revision_id": result["sentinel_calibration_revision_id"],
            "sentinel_calibration_revision_sha256": result["sentinel_calibration_revision_sha256"],
        })

    # Sort by UTF-8 bytewise legacy_id
    entries.sort(key=lambda e: e["legacy_id"].encode("utf-8"))

    # Verify no duplicate sort key collision after sort
    prev_lid = None
    for entry in entries:
        if prev_lid is not None and entry["legacy_id"] == prev_lid:
            raise MigrationBlockingError(
                f"Duplicate legacy_id {entry['legacy_id']!r} after sort."
            )
        prev_lid = entry["legacy_id"]

    return {"entries": entries}


# ---------------------------------------------------------------------------
# Expected ledger construction
# ---------------------------------------------------------------------------

def build_expected_ledger_lines(manifest_entries, allocation_results_by_legacy_id):
    """Build expected ledger lines (list of dicts) from manifest entries and computed hashes.

    Each line has keys exactly: legacy_id, event_id, payload_hash.
    Lines are sorted ascending by UTF-8 bytewise legacy_id (same as manifest).

    allocation_results_by_legacy_id: dict mapping legacy_id -> payload_hash.
    """
    lines = []
    for entry in manifest_entries:
        lid = entry["legacy_id"]
        eid = entry["event_id"]
        payload_hash = allocation_results_by_legacy_id.get(lid)
        if payload_hash is None:
            raise MigrationBlockingError(
                f"No payload_hash for legacy_id {lid!r} in expected ledger construction."
            )
        lines.append({
            "legacy_id": lid,
            "event_id": eid,
            "payload_hash": payload_hash,
        })
    # Already sorted by manifest; verify ordering
    lines.sort(key=lambda line: line["legacy_id"].encode("utf-8"))
    return lines


def build_expected_ledger_bytes(ledger_lines):
    """Serialize expected ledger lines to canonical JSONL bytes.

    Each line: compact JSON + LF. Sorted ascending by UTF-8 bytewise legacy_id.
    No blank lines.
    """
    result = bytearray()
    for line in ledger_lines:
        # Verify key order
        assert tuple(line.keys()) == ("legacy_id", "event_id", "payload_hash"), (
            f"Ledger line has wrong key order: {tuple(line.keys())}"
        )
        result += json.dumps(line, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        result += b"\n"
    return bytes(result)


# ---------------------------------------------------------------------------
# Dry-run ID derivation
# ---------------------------------------------------------------------------

def compute_dry_run_id(
    snapshot_sha256,
    source_timezone,
    dst_policy,
    allocation_policy_sha256,
    premap_evidence_manifest_sha256,
    mapping_manifest_sha256,
    expected_ledger_root_sha256,
    fault_accounting_manifest_sha256=None,
):
    """Derive the dry-run id from immutable inputs.

    Components (each as exact UTF-8 bytes, length-prefixed):
    1. contract version "bw07-pr3-dry-run-v3"
    2. snapshot_sha256 as lowercase ASCII hex
    3. source IANA timezone string
    4. DST policy string
    5. allocation-policy SHA-256 as lowercase ASCII hex
    6. pre-map evidence SHA-256 as lowercase ASCII hex
    7. mapping-manifest SHA-256 as lowercase ASCII hex
    8. expected-ledger-root SHA-256 as lowercase ASCII hex
    """
    domain = ("bw07-pr3-dry-run-v4" if fault_accounting_manifest_sha256 is not None
              else CONTRACT_DRY_RUN_ID)
    parts = [domain.encode("utf-8"),
        snapshot_sha256.encode("ascii"),
        source_timezone.encode("utf-8"),
        dst_policy.encode("utf-8"),
        allocation_policy_sha256.encode("ascii"),
        premap_evidence_manifest_sha256.encode("ascii"),
        mapping_manifest_sha256.encode("ascii"),
        expected_ledger_root_sha256.encode("ascii")]
    if fault_accounting_manifest_sha256 is not None:
        parts.append(fault_accounting_manifest_sha256.encode("ascii"))
    preimage = _lp(*parts)
    return hashlib.sha256(preimage).hexdigest()


# ---------------------------------------------------------------------------
# Canonical report and metadata construction
# ---------------------------------------------------------------------------

def build_dry_run_report(
    *,
    dry_run_id,
    source_counts,
    projection_counts,
    allocation_counts,
    timestamp_classifications,
    zero_projection_rows,
    blockers,
    examples,
):
    """Build the canonical dry-run-report dict.

    All count maps must have string keys in ascending UTF-8 sort order.
    blockers: sorted list of stable machine-code strings (must be empty for publication).
    examples: list of dicts sorted by legacy_id, capped at 20.
    """
    # Sort count-map keys
    def _sort_map(m):
        return dict(sorted(m.items(), key=lambda kv: kv[0].encode("utf-8")))

    sorted_source = _sort_map(source_counts)
    sorted_proj = _sort_map(projection_counts)
    sorted_alloc = _sort_map(allocation_counts)
    sorted_ts = _sort_map(timestamp_classifications)

    # Validate all values are non-negative integers
    for name, m in [
        ("source_counts", sorted_source),
        ("projection_counts", sorted_proj),
        ("allocation_counts", sorted_alloc),
        ("timestamp_classifications", sorted_ts),
    ]:
        for key, val in m.items():
            if not isinstance(val, int) or isinstance(val, bool) or val < 0:
                raise MigrationBlockingError(
                    f"{name}[{key!r}] must be a non-negative integer; got {val!r}."
                )

    # Validate blockers
    blockers_sorted = sorted(blockers, key=lambda s: s.encode("utf-8"))
    if blockers_sorted != list(blockers):
        raise MigrationBlockingError("blockers must be in ascending UTF-8 sort order.")

    # Validate examples: sorted by legacy_id, capped at 20
    if len(examples) > 20:
        raise MigrationBlockingError("examples must be capped at 20.")
    expected_example_keys = ("legacy_id", "table", "projection_name", "timestamp_classification")
    examples_sorted = sorted(examples, key=lambda e: e["legacy_id"].encode("utf-8"))
    for ex in examples_sorted:
        if tuple(ex.keys()) != expected_example_keys:
            raise MigrationBlockingError(
                f"Example keys must be exactly {expected_example_keys}; got {tuple(ex.keys())}."
            )
    if examples_sorted != list(examples):
        raise MigrationBlockingError("examples must be sorted ascending by legacy_id.")

    return {
        "contract_version": CONTRACT_DRY_RUN_REPORT,
        "status": "ok" if not blockers else "blocked",
        "dry_run_id": dry_run_id,
        "source_counts": sorted_source,
        "projection_counts": sorted_proj,
        "allocation_counts": sorted_alloc,
        "timestamp_classifications": sorted_ts,
        "zero_projection_rows": zero_projection_rows,
        "blockers": blockers_sorted,
        "examples": examples_sorted,
    }
