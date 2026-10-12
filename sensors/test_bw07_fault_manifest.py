import json
import subprocess
import sys
from pathlib import Path

from bw07_fault_manifest import ENTRY_KEYS, MANIFEST_KEYS, PROJECTION_KEYS, artifact_bytes, artifact_sha256, build_manifest


def test_frozen_manifest_shape_and_exact_ids():
    manifest = build_manifest()
    assert tuple(manifest) == MANIFEST_KEYS
    assert len(manifest["entries"]) == 14
    assert all(tuple(entry) == ENTRY_KEYS for entry in manifest["entries"])
    assert [entry["fault_id"] for entry in manifest["entries"]] == list(range(1, 15))
    assert [entry["sample_id"] for entry in manifest["entries"][:11]] == list(range(1001, 1012))
    assert [entry["sample_id"] for entry in manifest["entries"][-3:]] == [26514, 26515, 26516]
    assert manifest["rehearsal_sensor_samples_high_water"] == 1011
    assert all(entry["sample_id"] <= 1011 for entry in manifest["entries"][:11])
    assert all(entry["sample_id"] > 1011 for entry in manifest["entries"][11:])
    assert all(tuple(projection) == PROJECTION_KEYS for entry in manifest["entries"] for projection in entry["projections"])
    assert sum(len(entry["projections"]) for entry in manifest["entries"]) == 22
    assert all(projection["allocation_kind"] == "legacy_import" for entry in manifest["entries"] for projection in entry["projections"])
    assert all("raw" not in entry and "detail" not in entry for entry in manifest["entries"])


def test_frozen_artifact_vector():
    artifact = artifact_bytes()
    assert artifact.endswith(b"\n")
    assert json.loads(artifact) == build_manifest()
    assert artifact_sha256() == "717280165cde86b3ce30650a5b50178f3023662d0995a7b2a4054e31198161e3"
    fixture = Path(__file__).parent / "fixtures/bw07-fault-accounting-manifest-v1.json"
    assert fixture.read_bytes() == artifact


def test_documented_package_invocation_emits_frozen_bytes():
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [sys.executable, "-m", "sensors.bw07_fault_manifest"],
        cwd=root,
        check=True,
        capture_output=True,
    )
    assert result.stdout == artifact_bytes()


def test_manifest_projection_order_and_hash_are_deterministic():
    first = build_manifest(); second = build_manifest()
    assert first == second
    assert artifact_bytes(first) == artifact_bytes(second)
    assert artifact_sha256(first) == artifact_sha256(second)
    assert [p["projection_name"] for p in first["entries"][0]["projections"]] == ["temperature", "humidity"]
    assert [p["projection_name"] for p in first["entries"][-1]["projections"]] == ["heater-marker"]
