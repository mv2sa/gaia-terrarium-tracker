"""Deterministic Phase 0 BW-07 fault-recovery contract vector.

The emitted artifact is intentionally a manifest of hashes and identities only:
raw fault/sample detail does not cross this boundary.
"""

from __future__ import annotations

import hashlib
import json

try:
    from .sensor_migration_contract import legacy_id_samples
except ImportError:
    from sensor_migration_contract import legacy_id_samples

CONTRACT_VERSION = "bw07-fault-accounting-manifest-v1"
SOURCE_NAMESPACE = "bw07-fault-recovery-fixture-v1"
MANIFEST_KEYS = (
    "contract_version", "operation_id", "activation_id", "source_namespace",
    "premap_evidence_manifest_sha256", "rehearsal_metadata_sha256",
    "rehearsal_snapshot_sha256", "rehearsal_mapping_manifest_sha256",
    "rehearsal_sensor_samples_high_water", "entries",
)
ENTRY_KEYS = ("fault_id", "sample_id", "boundary", "fault_row_sha256", "sample_row_sha256", "projections")
PROJECTION_KEYS = ("projection_name", "legacy_id", "allocation_kind")
PROJECTIONS = ("temperature", "humidity", "heater-marker")


def _sha(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _canonical_row(row: dict) -> bytes:
    """Canonical ordered JSON row representation, including resolved=0."""
    return (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def _row_hash(row: dict) -> str:
    return _sha(_canonical_row(row))


def _projection(sample_id: int, name: str) -> dict:
    return {
        "projection_name": name,
        "legacy_id": legacy_id_samples(SOURCE_NAMESPACE, sample_id, name),
        "allocation_kind": "legacy_import",
    }


def build_manifest() -> dict:
    entries = []
    for fault_id in range(1, 15):
        sample_id = 1000 + fault_id if fault_id < 12 else 26502 + fault_id
        projection_names = PROJECTIONS[:2] if fault_id <= 8 else PROJECTIONS[2:]
        terrarium = ("ambient", "gaia", "bicho-s-woodland")[(fault_id - 1) % 3]
        label = f"fixture-label-{fault_id}" if fault_id <= 8 else ""
        fault_row = {
            "id": fault_id,
            "timestamp": f"2026-01-{fault_id:02d}T00:00:00-08:00",
            "terrarium": terrarium,
            "label": label,
            "reason": "unprovisioned",
            "detail": "fixture-unprovisioned",
            "resolved": 0,
            "producer_id": None,
            "generation_id": None,
            "config_revision_id": None,
            "calibration_revision_id": None,
            "omitted_event_count": None,
        }
        sample_row = {
            "id": sample_id,
            "timestamp": fault_row["timestamp"],
            "terrarium": terrarium,
            "label": label,
            "temp_c": 20.0 + fault_id if fault_id <= 8 else None,
            "humidity_pct": 40.0 + fault_id if fault_id <= 8 else None,
            "heater_active": 0 if fault_id <= 8 else 1,
        }
        entries.append({
            "fault_id": fault_id,
            "sample_id": sample_id,
            "boundary": "rehearsal" if fault_id <= 11 else "post_rehearsal",
            "fault_row_sha256": _row_hash(fault_row),
            "sample_row_sha256": _row_hash(sample_row),
            "projections": [_projection(sample_id, name) for name in projection_names],
        })
    return {
        "contract_version": CONTRACT_VERSION,
        "operation_id": "bw07-fault-recovery-operation-fixture-v1",
        "activation_id": "bw07-fault-recovery-activation-fixture-v1",
        "source_namespace": SOURCE_NAMESPACE,
        "premap_evidence_manifest_sha256": _sha(b"bw07-premark-evidence-fixture-v1"),
        "rehearsal_metadata_sha256": _sha(b"bw07-rehearsal-metadata-fixture-v1"),
        "rehearsal_snapshot_sha256": _sha(b"bw07-rehearsal-snapshot-fixture-v1"),
        "rehearsal_mapping_manifest_sha256": _sha(b"bw07-rehearsal-mapping-fixture-v1"),
        "rehearsal_sensor_samples_high_water": 1011,
        "entries": entries,
    }


def artifact_bytes(manifest: dict | None = None) -> bytes:
    return (json.dumps(build_manifest() if manifest is None else manifest,
                       ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def artifact_sha256(manifest: dict | None = None) -> str:
    return _sha(artifact_bytes(manifest))


if __name__ == "__main__":
    print(artifact_bytes().decode(), end="")
