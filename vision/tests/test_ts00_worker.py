"""Tests for ts00_worker: child worker execution, safe snapshot intake, and cropped staging."""

from __future__ import annotations

import json
from json import JSONDecodeError

import cv2
import numpy as np
import pytest

from scripts.ts00_io import DIR_MODE, compute_file_sha256, safe_write_json
from scripts.ts00_video import load_rgb_image, save_rgb_image
from scripts.ts00_worker import process_peak_rss_kib, run_worker
from vision.stabilization_geometry import identity_matrix
from vision.tests.stabilization_test_helpers import make_textured_image
from vision.timelapse_stabilization import stabilize_frames


def make_dummy_rgb_frames(count: int = 3, h: int = 64, w: int = 64) -> list[np.ndarray]:
    """Generates synthetic RGB frames with distinctive color and corner markings."""
    frames = []
    for i in range(count):
        img = np.zeros((h, w, 3), dtype=np.uint8)
        img[:, :, 0] = 50 + i * 10
        img[:, :, 1] = 100 + i * 5
        img[:, :, 2] = 150
        img[5 + i * 2 : 25 + i * 2, 5 + i * 2 : 25 + i * 2] = [220, 180, 40]
        frames.append(img)
    return frames


def test_run_worker_manifest_validation(tmp_path):
    # Manifest path checks
    with pytest.raises(ValueError, match="Invalid manifest path"):
        run_worker("", str(tmp_path / "stg"), str(tmp_path / "out.json"))
    with pytest.raises(ValueError, match="Invalid manifest path"):
        run_worker("relative/m.json", str(tmp_path / "stg"), str(tmp_path / "out.json"))
    with pytest.raises(ValueError, match="Invalid manifest path"):
        run_worker(str(tmp_path / "missing_m.json"), str(tmp_path / "stg"), str(tmp_path / "out.json"))

    # Empty manifest entries
    empty_m = tmp_path / "empty_m.json"
    safe_write_json(str(empty_m), [])
    with pytest.raises(ValueError, match="non-empty list"):
        run_worker(str(empty_m), str(tmp_path / "stg"), str(tmp_path / "out.json"))

    # Manifest not a list (dict)
    dict_m = tmp_path / "dict_m.json"
    safe_write_json(str(dict_m), {"not": "a list"})
    with pytest.raises(ValueError, match="non-empty list"):
        run_worker(str(dict_m), str(tmp_path / "stg"), str(tmp_path / "out.json"))


def test_run_worker_hash_mismatch_and_malformed_profile(tmp_path):
    snap_dir = tmp_path / "snaps"
    snap_dir.mkdir(mode=DIR_MODE)
    f0 = snap_dir / "f0.png"
    save_rgb_image(str(f0), np.zeros((32, 32, 3), dtype=np.uint8))

    mismatch_m = snap_dir / "mismatch.json"
    safe_write_json(str(mismatch_m), [{"path": str(f0), "sha256": "wrong_hash"}])
    with pytest.raises(ValueError, match="hash mismatch"):
        run_worker(str(mismatch_m), str(tmp_path / "stg"), str(tmp_path / "out.json"))

    # Malformed profile JSON fails closed
    good_m = snap_dir / "good.json"
    safe_write_json(str(good_m), [{"path": str(f0), "sha256": compute_file_sha256(str(f0))}])
    with pytest.raises(JSONDecodeError):
        run_worker(str(good_m), str(tmp_path / "stg2"), str(tmp_path / "out2.json"), profile="malformed_json_not_valid")


def test_run_worker_aligned_and_bypassed_lifecycle(tmp_path):
    snap_dir = tmp_path / "snaps"
    snap_dir.mkdir(mode=DIR_MODE)
    frames = make_dummy_rgb_frames(2, 32, 32)
    entries = []
    for idx, f in enumerate(frames):
        p = snap_dir / f"f_{idx}.png"
        save_rgb_image(str(p), f)
        entries.append({
            "path": str(p),
            "sha256": compute_file_sha256(str(p)),
            "timestamp": float(idx * 10),
            "source_id": f"src_{idx}",
        })
    m_file = snap_dir / "m.json"
    safe_write_json(str(m_file), entries)

    # 1. Aligned candidate with frame count mismatch error
    def mock_bad_count(fms, profile=None):
        return {"status": "aligned", "frames": [fms[0]]}

    with pytest.raises(RuntimeError, match="expected 2"):
        run_worker(str(m_file), str(tmp_path / "stg_err1"), str(tmp_path / "out_err1.json"), stabilize_fn=mock_bad_count)

    # 2. Normal aligned candidate with profile override
    def mock_aligned(fms, profile=None):
        return {
            "status": "aligned",
            "matrices": [np.eye(3).tolist() for _ in fms],
            "viewport": [0, 0, 32, 32],
            "frames": fms,
            "retained_area": 1.0,
        }

    stg_aligned = tmp_path / "stg_aligned"
    out_aligned = tmp_path / "out_aligned.json"
    run_worker(str(m_file), str(stg_aligned), str(out_aligned), profile='{"min_retained_area": 0.85}', stabilize_fn=mock_aligned)
    data_aligned = json.loads(out_aligned.read_text())
    assert data_aligned["status"] == "aligned"
    assert len(data_aligned["staged_frame_paths"]) == 2
    assert data_aligned["timestamps"] == [0.0, 10.0]
    assert data_aligned["source_ids"] == ["src_0", "src_1"]
    # Exec-reset VmHWM provenance is recorded on every case
    assert data_aligned["peak_rss_source"] == "proc_self_status_VmHWM"
    assert data_aligned["peak_rss_kib"] is None or data_aligned["peak_rss_kib"] > 0

    # 3. Bypass candidate with corrupted source frame
    def mock_bad_bypass(fms, profile=None):
        corrupted = [fms[0].copy(), np.ones((32, 32, 3), dtype=np.uint8)]
        return {"status": "bypassed", "reason": "test", "frames": corrupted}

    with pytest.raises(RuntimeError, match="corrupted source frame"):
        run_worker(str(m_file), str(tmp_path / "stg_err2"), str(tmp_path / "out_bp_fail.json"), stabilize_fn=mock_bad_bypass)

    # 4. Bypass candidate with frame count mismatch
    def mock_bad_bypass_count(fms, profile=None):
        return {"status": "bypassed", "reason": "test", "frames": []}

    with pytest.raises(RuntimeError, match="matching source frame count"):
        run_worker(str(m_file), str(tmp_path / "stg_err3"), str(tmp_path / "out_bp_fail2.json"), stabilize_fn=mock_bad_bypass_count)

    # 5. Normal bypass candidate
    def mock_good_bypass(fms, profile=None):
        return {
            "status": "bypassed",
            "reason": "poor_reference",
            "matrices": [np.eye(3).tolist() for _ in fms],
            "viewport": [0, 0, 32, 32],
            "frames": fms,
            "retained_area": 1.0,
        }

    stg_good_bp = tmp_path / "stg_good_bp"
    out_json_good_bp = tmp_path / "out_good_bp.json"
    run_worker(str(m_file), str(stg_good_bp), str(out_json_good_bp), profile='{"min_retained_area": 0.80}', stabilize_fn=mock_good_bypass)
    data_bp = json.loads(out_json_good_bp.read_text())
    assert data_bp["status"] == "bypassed"
    assert data_bp["retained_area"] == 1.0
    assert len(data_bp["staged_frame_paths"]) == 2

    # 6. Candidate raising exception: worker records a bounded candidate_exception reason
    def mock_throwing(fms, profile=None):
        raise ValueError("Simulated algorithm crash")

    out_json_err = tmp_path / "out_err.json"
    run_worker(str(m_file), str(tmp_path / "stg_err4"), str(out_json_err), stabilize_fn=mock_throwing)
    data_err = json.loads(out_json_err.read_text())
    assert data_err["status"] == "error"
    assert data_err["reason"] == "candidate_exception_ValueError"

    # 7. Worker using default stabilize_frames from vision (no injected stabilize_fn)
    stg_real = tmp_path / "stg_real"
    out_real = tmp_path / "out_real.json"
    run_worker(str(m_file), str(stg_real), str(out_real), stabilize_fn=None)
    data_real = json.loads(out_real.read_text())
    assert data_real["status"] in ("aligned", "bypassed")
    assert len(data_real["staged_frame_paths"]) == 2


def test_run_worker_entry_defaults(tmp_path):
    snap_dir = tmp_path / "snaps_def"
    snap_dir.mkdir(mode=DIR_MODE)
    f0 = snap_dir / "f0.png"
    save_rgb_image(str(f0), np.zeros((32, 32, 3), dtype=np.uint8))
    # Entry missing timestamp and source_id keys
    entry = {"path": str(f0), "sha256": compute_file_sha256(str(f0))}
    m_file = snap_dir / "m_def.json"
    safe_write_json(str(m_file), [entry])

    stg = tmp_path / "stg_def"
    out_j = tmp_path / "out_def.json"
    run_worker(str(m_file), str(stg), str(out_j))
    data = json.loads(out_j.read_text())
    assert data["timestamps"] == [0.0]
    assert data["source_ids"] == ["frame_0"]
    assert data["peak_rss_source"] == "proc_self_status_VmHWM"


def _write_status(tmp_path, name, content):
    path = tmp_path / name
    path.write_text(content, encoding="utf-8")
    return str(path)


def test_process_peak_rss_kib_valid(tmp_path):
    """Reads the exec-reset VmHWM high-water mark, skipping earlier status lines."""
    status = _write_status(
        tmp_path,
        "status_valid",
        "Name:\tpython3\nVmPeak:\t 999999 kB\nVmHWM:\t  106120 kB\nVmRSS:\t 100000 kB\n",
    )
    assert process_peak_rss_kib(status) == 106120


def test_process_peak_rss_kib_missing_line_returns_none(tmp_path):
    """A status file without a VmHWM line yields None (no resource fallback)."""
    status = _write_status(tmp_path, "status_none", "Name:\tpython3\nVmRSS:\t 100000 kB\n")
    assert process_peak_rss_kib(status) is None

    empty = _write_status(tmp_path, "status_empty", "")
    assert process_peak_rss_kib(empty) is None


def test_process_peak_rss_kib_malformed_values_return_none(tmp_path):
    """Malformed unit, non-integer, wrong field count, and non-positive values all yield None."""
    cases = {
        "status_unit": "VmHWM:\t12345 MB\n",
        "status_nonint": "VmHWM:\t12x45 kB\n",
        "status_toofew": "VmHWM:\t12345\n",
        "status_negative": "VmHWM:\t-5 kB\n",
        "status_zero": "VmHWM:\t0 kB\n",
    }
    for name, content in cases.items():
        status = _write_status(tmp_path, name, content)
        assert process_peak_rss_kib(status) is None, name


def test_process_peak_rss_kib_unreadable_and_unicode_return_none(tmp_path):
    """Missing/unreadable paths and non-ASCII bytes return None instead of raising."""
    assert process_peak_rss_kib(str(tmp_path / "does_not_exist")) is None

    binary = tmp_path / "status_binary"
    binary.write_bytes(b"VmHWM:\t\xff\xfe kB\n")
    assert process_peak_rss_kib(str(binary)) is None


def _write_snapshot_manifest(tmp_path, frames, name="m.json", mutate_second_hash=False):
    snap_dir = tmp_path / f"snaps_{name.replace('.', '_')}"
    snap_dir.mkdir(mode=DIR_MODE)
    entries, paths = [], []
    for index, frame in enumerate(frames):
        path = snap_dir / f"f_{index}.png"
        save_rgb_image(str(path), frame)
        entries.append({"path": str(path), "sha256": compute_file_sha256(str(path)),
                        "timestamp": float(index), "source_id": f"s{index}"})
        paths.append(str(path))
    if mutate_second_hash and len(entries) > 1:
        entries[1]["sha256"] = "0" * 64
    manifest = snap_dir / name
    safe_write_json(str(manifest), entries)
    return str(manifest), paths, entries


def _bypass_plan(count, width=16, height=16):
    return {
        "status": "bypassed",
        "reason": "poor_reference",
        "matrices": [identity_matrix() for _ in range(count)],
        "viewport": [0, 0, width, height],
        "retained_area": 1.0,
    }


def test_run_worker_lazy_aligned_matches_in_memory_render(tmp_path):
    ref = make_textured_image(640, 480)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    moved_again = cv2.warpAffine(ref, np.array([[1.0, 0.0, -1.0], [0.0, 1.0, 0.6]], np.float32),
                                 (640, 480), borderMode=cv2.BORDER_REFLECT)
    frames = [ref, moved, moved_again]
    manifest, _, _ = _write_snapshot_manifest(tmp_path, frames, name="aligned.json")
    out = tmp_path / "out_aligned.json"
    run_worker(manifest, str(tmp_path / "stg_aligned"), str(out))
    data = json.loads(out.read_text())

    expected = stabilize_frames(frames)
    assert data["status"] == "aligned"
    assert data["matrices"] == expected["matrices"]
    assert data["viewport"] == expected["viewport"]
    assert data["retained_area"] == expected["retained_area"]
    assert len(data["staged_frame_paths"]) == 3
    for index, staged in enumerate(data["staged_frame_paths"]):
        assert np.array_equal(load_rgb_image(staged), expected["frames"][index])


def test_run_worker_lazy_two_frame_motion_preserves_baseline(tmp_path):
    ref = make_textured_image(640, 480)
    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, 1.0], [0.0, 1.0, 0.5]], np.float32),
                           (640, 480), borderMode=cv2.BORDER_REFLECT)
    manifest, paths, _ = _write_snapshot_manifest(tmp_path, [ref, moved], name="two_frame.json")
    out = tmp_path / "out_two_frame.json"
    run_worker(manifest, str(tmp_path / "stg_two_frame"), str(out))
    data = json.loads(out.read_text())
    assert data["status"] == "bypassed" and data["reason"] == "anchor_unavailable"
    assert data["retained_area"] == 1.0
    assert data["matrices"] == [identity_matrix(), identity_matrix()]
    assert len(data["staged_frame_paths"]) == len(paths) == 2
    for staged, original in zip(data["staged_frame_paths"], paths):
        assert np.array_equal(load_rgb_image(staged), load_rgb_image(original))


def test_run_worker_lazy_identity_and_bypass_stage_exact_snapshot(tmp_path):
    ref = make_textured_image(320, 240)
    manifest, paths, _ = _write_snapshot_manifest(tmp_path, [ref, ref], name="identity.json")
    out = tmp_path / "out_identity.json"
    run_worker(manifest, str(tmp_path / "stg_identity"), str(out))
    data = json.loads(out.read_text())
    assert data["status"] == "aligned"
    for index, staged in enumerate(data["staged_frame_paths"]):
        assert np.array_equal(load_rgb_image(staged), load_rgb_image(paths[index]))

    flat = np.full((100, 100, 3), 128, np.uint8)
    manifest2, paths2, _ = _write_snapshot_manifest(tmp_path, [flat, flat], name="bypass.json")
    out2 = tmp_path / "out_bypass.json"
    run_worker(manifest2, str(tmp_path / "stg_bypass"), str(out2))
    data2 = json.loads(out2.read_text())
    assert data2["status"] == "bypassed" and data2["reason"] == "poor_reference"
    for index, staged in enumerate(data2["staged_frame_paths"]):
        assert np.array_equal(load_rgb_image(staged), load_rgb_image(paths2[index]))


def test_run_worker_lazy_later_hash_mismatch_raises(tmp_path):
    ref = make_textured_image(320, 240)
    manifest, _, _ = _write_snapshot_manifest(tmp_path, [ref, ref], name="bad.json", mutate_second_hash=True)
    with pytest.raises(ValueError, match="hash mismatch"):
        run_worker(manifest, str(tmp_path / "stg_bad"), str(tmp_path / "out_bad.json"))


def test_run_worker_lazy_rejects_invalid_plan_status(tmp_path, monkeypatch):
    ref = np.zeros((16, 16, 3), np.uint8)
    manifest, _, _ = _write_snapshot_manifest(tmp_path, [ref], name="invalid.json")
    monkeypatch.setattr(
        "scripts.ts00_worker.plan_stabilization",
        lambda count, loader, profile=None: {"status": "error", "matrices": [], "viewport": [0, 0, 16, 16]},
    )
    with pytest.raises(RuntimeError, match="invalid_plan_status"):
        run_worker(manifest, str(tmp_path / "stg_invalid"), str(tmp_path / "out_invalid.json"))


def test_run_worker_lazy_rejects_non_uint8_staged_frame(tmp_path, monkeypatch):
    ref = np.zeros((16, 16, 3), np.uint8)
    manifest, _, _ = _write_snapshot_manifest(tmp_path, [ref], name="float.json")
    monkeypatch.setattr("scripts.ts00_worker.plan_stabilization", lambda count, loader, profile=None: _bypass_plan(count))
    monkeypatch.setattr("scripts.ts00_worker.load_rgb_image", lambda path: np.zeros((16, 16, 3), np.float64))
    with pytest.raises(RuntimeError, match="invalid_staged_frame"):
        run_worker(manifest, str(tmp_path / "stg_float"), str(tmp_path / "out_float.json"))


def test_run_worker_lazy_rechecks_source_hash_before_publication(tmp_path, monkeypatch):
    ref = np.zeros((16, 16, 3), np.uint8)
    manifest, _, entries = _write_snapshot_manifest(tmp_path, [ref], name="mutate.json")
    monkeypatch.setattr("scripts.ts00_worker.plan_stabilization", lambda count, loader, profile=None: _bypass_plan(count))
    calls = {"n": 0}

    def fake_sha(path):
        calls["n"] += 1
        return entries[0]["sha256"] if calls["n"] == 1 else "0" * 64

    monkeypatch.setattr("scripts.ts00_worker.compute_file_sha256", fake_sha)
    with pytest.raises(ValueError, match="hash mismatch"):
        run_worker(manifest, str(tmp_path / "stg_mutate"), str(tmp_path / "out_mutate.json"))


def test_run_worker_lazy_unmeasured_timing_falls_back_to_average(tmp_path, monkeypatch):
    ref = np.zeros((16, 16, 3), np.uint8)
    manifest, _, _ = _write_snapshot_manifest(tmp_path, [ref], name="timing.json")
    monkeypatch.setattr("scripts.ts00_worker.plan_stabilization", lambda count, loader, profile=None: _bypass_plan(count))
    monkeypatch.setattr(
        "scripts.ts00_worker._load_snapshot",
        lambda entry, snapshot_dir, timings: np.zeros((16, 16, 3), np.uint8),
    )
    out = tmp_path / "out_timing.json"
    run_worker(manifest, str(tmp_path / "stg_timing"), str(out))
    data = json.loads(out.read_text())
    assert data["decode_hash_seconds_per_frame_max"] == data["seconds_per_frame_avg"]
