"""Tests for the TS-00 qualification runner: provenance, CLI, and case lifecycle."""

from __future__ import annotations

import json
import os
import runpy
import subprocess
import sys
from unittest.mock import Mock, patch

import numpy as np
import pytest

import scripts.timelapse_stabilization_qualification as tsq
from scripts.timelapse_stabilization_qualification import (
    DIR_MODE,
    QualificationRunner,
    collect_module_sha256,
    collect_provenance,
    main,
    resolve_case_catalog,
    resolve_generate_case,
    resolve_stabilize_frames,
    resolve_verify_case,
)
from scripts.ts00_io import compute_file_sha256, safe_write_bytes, safe_write_json
from scripts.ts00_video import save_rgb_image
from vision.tests.ts00_runner_test_helpers import make_case, stage_frames


def _spawn_aligned(stg_dir, out_json, count, status="aligned", matrices=None):
    staged = stage_frames(stg_dir, count)
    safe_write_json(out_json, {
        "status": status,
        "reason": "test_reason",
        "matrices": matrices if matrices is not None else [np.eye(3).tolist() for _ in range(count)],
        "viewport": [0, 0, 32, 32],
        "retained_area": 1.0,
        "timestamps": [0.0],
        "source_ids": ["f0"],
        "peak_rss_kib": 100,
        "peak_rss_source": "proc_self_status_VmHWM",
        "elapsed_seconds": 0.01,
        "frame_count": count,
        "decode_hash_seconds_per_frame_max": 0.01,
        "staged_frame_paths": staged,
    })


def test_chronos_provenance_binds_current_and_explicit_reference_sources():
    import functools

    current = collect_provenance()
    assert current["evaluation_boundary"] == "current_v5"
    assert current["admission_profile"]["version"] == 5
    for name, filename in {
        "planner": "stabilization_planner", "admission": "stabilization_admission",
        "motion_admission": "stabilization_motion_admission", "validation_tracks": "stabilization_validation_tracks",
        "resampling": "stabilization_resampling", "analysis_profile": "analysis_profile",
    }.items():
        assert current["code_hashes"][name] == collect_module_sha256("vision/" + filename + ".py")
    assert not any(name.startswith("reference_") for name in current["code_hashes"])
    assert current["code_hashes"]["vision_package"] == collect_module_sha256("vision/__init__.py")
    assert current["code_hashes"]["fixture_package"] == collect_module_sha256("vision/tests/__init__.py")
    for version in (1, 2, 3, 4):
        historical = collect_provenance(reference_version=version)
        assert historical["evaluation_boundary"] == "test_only_historical_reference"
        assert historical["admission_profile"]["version"] == version
        constructor = resolve_stabilize_frames(reference_version=version)
        assert isinstance(constructor, functools.partial)
        assert constructor.func.__module__ == "vision.tests.references.stabilization"
        assert constructor.keywords["admission_profile"] == historical["admission_profile"]
        assert historical["code_hashes"]["reference_anchor_tracking"] == collect_module_sha256(
            "vision/stabilization_anchor_tracking.py")
        for name in ("__init__", "stabilization", "admission", "admission_v3", "motion"):
            assert historical["code_hashes"]["reference_" + name] == collect_module_sha256(
                "vision/tests/references/" + name + ".py")
    for function in (resolve_stabilize_frames, collect_provenance):
        with pytest.raises(ValueError, match="invalid_reference_version"):
            function(reference_version=5)


def test_provenance_and_resolvers():
    prof_json = json.dumps({"min_retained_area": 0.85})
    prov = collect_provenance(prof_json)
    assert "runner" in prov["code_hashes"]
    assert "video_module" in prov["code_hashes"]
    assert prov["profile"]["configuration"]["min_retained_area"] == 0.85
    assert isinstance(prov["profile"]["sha256"], str) and len(prov["profile"]["sha256"]) == 64
    assert "python" in prov["environment_versions"]

    # Configuration is captured, not merely a profile name/hash identity
    prov_default = collect_provenance(None)
    assert prov_default["profile"]["sha256"] != prov["profile"]["sha256"]
    assert prov_default["profile"]["configuration"]["min_retained_area"] == 0.90

    # Existing module path yields a real digest; a non-module file skips the origin guard;
    # a missing path is unavailable; an origin mismatch fails closed.
    real_hash = collect_module_sha256("scripts/ts00_io.py")
    assert isinstance(real_hash, str) and len(real_hash) == 64
    assert collect_module_sha256("ruff.toml") == collect_module_sha256("ruff.toml")
    assert collect_module_sha256("nonexistent/file/path.py") == "unavailable"

    fake_mod = Mock()
    fake_mod.__file__ = "/somewhere/else/ts00_io.py"
    with patch.dict(sys.modules, {"scripts.ts00_io": fake_mod}):
        with pytest.raises(RuntimeError, match="qualification_module_origin_mismatch"):
            collect_module_sha256("scripts/ts00_io.py")

    assert resolve_case_catalog(lambda: [{"id": "c1"}]) == [{"id": "c1"}]
    assert resolve_generate_case(lambda cid: {"id": cid})("test") == {"id": "test"}
    assert resolve_verify_case(lambda c, r: {"passed": True})({}, {}) == {"passed": True}
    assert resolve_stabilize_frames(lambda f: {"status": "aligned"})([]) == {"status": "aligned"}

    catalog = resolve_case_catalog(None)
    assert isinstance(catalog, list) and len(catalog) > 0
    assert callable(resolve_generate_case(None))
    assert callable(resolve_verify_case(None))
    assert callable(resolve_stabilize_frames(None))


def test_constructor_validation(tmp_path):
    runner = QualificationRunner(
        output_dir=str(tmp_path / "out_valid"),
        timeout_seconds=0.5,
        profile=json.dumps({"min_retained_area": 0.85}),
    )
    assert runner.profile is not None

    with pytest.raises(json.JSONDecodeError):
        QualificationRunner(output_dir=str(tmp_path / "out_bad_prof"), profile="not_json")

    with pytest.raises(ValueError, match="invalid_profile"):
        QualificationRunner(
            output_dir=str(tmp_path / "out_bad_prof2"),
            profile=json.dumps({"max_rotation_deg": float("nan")}),
        )

    invalid_kwargs = [
        {"rss_limit_bytes": 0},
        {"rss_limit_bytes": -1},
        {"rss_limit_bytes": "100"},
        {"scratch_limit_bytes": 0},
        {"scratch_limit_bytes": 1.5},
        {"timeout_seconds": 0.0},
        {"timeout_seconds": float("inf")},
        {"per_frame_budget_seconds": 0.0},
        {"per_frame_budget_seconds": float("nan")},
    ]
    for idx, kwargs in enumerate(invalid_kwargs):
        with pytest.raises(ValueError, match="finite and positive"):
            QualificationRunner(output_dir=str(tmp_path / f"out_lim_{idx}"), **kwargs)


def test_spawn_worker(tmp_path):
    runner = QualificationRunner(
        output_dir=str(tmp_path / "out"),
        timeout_seconds=0.5,
        profile=json.dumps({"min_retained_area": 0.85}),
    )

    mock_timeout_proc = Mock()
    mock_timeout_proc.communicate.side_effect = [
        subprocess.TimeoutExpired(cmd="test", timeout=0.5),
        ("", ""),
    ]
    with patch("subprocess.Popen", return_value=mock_timeout_proc):
        with pytest.raises(subprocess.TimeoutExpired):
            runner.spawn_worker(str(tmp_path / "m.json"), str(tmp_path / "stg"), str(tmp_path / "out.json"))

    mock_err_proc = Mock(returncode=1)
    mock_err_proc.communicate.return_value = ("", "Failure stderr")
    with patch("subprocess.Popen", return_value=mock_err_proc):
        with pytest.raises(RuntimeError, match="candidate_worker_exit_1"):
            runner.spawn_worker(str(tmp_path / "m.json"), str(tmp_path / "stg"), str(tmp_path / "out.json"))

    runner_no_prof = QualificationRunner(output_dir=str(tmp_path / "out_np"), profile=None)
    mock_ok_proc = Mock(returncode=0)
    mock_ok_proc.communicate.return_value = ("", "")
    with patch("subprocess.Popen", return_value=mock_ok_proc) as mock_popen:
        runner_no_prof.spawn_worker(str(tmp_path / "m.json"), str(tmp_path / "stg"), str(tmp_path / "out.json"))
        assert "--profile" not in mock_popen.call_args[0][0]


def test_execute_case_provenance_change_detected(tmp_path):
    runner = QualificationRunner(output_dir=str(tmp_path / "out"))
    # First (baseline) differs from second (guard) call -> fail closed before any work.
    with patch.object(tsq, "collect_provenance", side_effect=[{"rev": 1}, {"rev": 2}]):
        with pytest.raises(RuntimeError, match="qualification_code_or_profile_changed"):
            runner.execute_case("tuning_trans_025")


def test_execute_case_worker_timeout_and_spawn_walltime(tmp_path):
    case_data = make_case("timeout_case", "align_or_bypass", 1)
    out_dir = tmp_path / "out_timeout"
    runner = QualificationRunner(
        output_dir=str(out_dir),
        video_enabled=False,
        per_frame_budget_seconds=0.000001,
    )
    runner.generate_case_fn = lambda cid: case_data
    runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner.spawn_worker = Mock(
        side_effect=subprocess.TimeoutExpired(cmd="worker", timeout=1.0)
    )

    report = runner.execute_case("timeout_case")
    assert report["candidate"]["status"] == "error"
    assert report["candidate"]["reason"] == "TimeoutExpired"
    # Timeout is the only failure mode that flips timeout_passed false
    assert report["performance"]["limits"]["timeout_passed"] is False
    # Worker crash never reports a measured RSS
    assert report["performance"]["peak_rss_bytes"] is None
    assert report["qualification_verdict"]["passed"] is False
    # Average is derived from the parent-measured spawn wall time, not worker self-report
    assert report["performance"]["frame_count"] == 1
    assert report["performance"]["seconds_per_frame_avg"] == report["performance"]["elapsed_seconds"]
    assert report["performance"]["elapsed_seconds"] >= 0.0


def test_execute_case_unmeasured_rss_flows_case_false(tmp_path):
    """A candidate with no exec-reset RSS fails the case and reports an unmeasured source."""
    case_data = make_case("rss_none_case", "align", 1)
    out_dir = tmp_path / "out_rss_none"
    runner = QualificationRunner(output_dir=str(out_dir), video_enabled=False)
    runner.generate_case_fn = lambda cid: case_data
    runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}

    def spawn_no_rss(m_path, stg_dir, out_json):
        staged = stage_frames(stg_dir, 1)
        safe_write_json(out_json, {
            "status": "aligned",
            "reason": None,
            "matrices": [np.eye(3).tolist()],
            "viewport": [0, 0, 32, 32],
            "retained_area": 1.0,
            "timestamps": [0.0],
            "source_ids": ["f0"],
            # peak_rss_kib and peak_rss_source intentionally absent
            "frame_count": 1,
            "staged_frame_paths": staged,
        })

    runner.spawn_worker = spawn_no_rss
    report = runner.execute_case("rss_none_case")
    assert report["performance"]["peak_rss_kib"] is None
    assert report["performance"]["peak_rss_bytes"] is None
    assert report["performance"]["limits"]["rss_passed"] is None
    assert report["performance"]["peak_rss_source"] == "unmeasured"
    assert report["qualification_verdict"]["passed"] is False
    assert any("RSS unmeasured" in f for f in report["qualification_verdict"]["failures"])


def test_execute_case_path_checks_and_tamper(tmp_path):
    out_dir = tmp_path / "out"
    runner = QualificationRunner(output_dir=str(out_dir))

    with pytest.raises(ValueError, match="Invalid case ID"):
        runner.execute_case("../escaped_id")
    with pytest.raises(ValueError, match="Invalid case ID"):
        runner.execute_case("sub/dir")

    dest = out_dir / "tuning_trans_025"
    dest.mkdir(mode=DIR_MODE)
    with pytest.raises(FileExistsError, match="already exists"):
        runner.execute_case("tuning_trans_025")

    def tamper_spawn(manifest_path, staging_dir, output_json):
        with open(manifest_path, "r") as f:
            entries = json.load(f)
        with open(entries[0]["path"], "wb") as f:
            f.write(b"tampered_data")

    runner.spawn_worker = tamper_spawn
    with pytest.raises(ValueError, match="Tamper detected"):
        runner.execute_case("tuning_trans_050")


def test_execute_case_worker_error_and_status_matrix(tmp_path):
    out_dir = tmp_path / "out"
    runner = QualificationRunner(
        output_dir=str(out_dir),
        video_enabled=False,
        rss_limit_bytes=100,
        scratch_limit_bytes=100,
        per_frame_budget_seconds=0.000001,
    )

    runner.spawn_worker = Mock(side_effect=RuntimeError("Subprocess failed"))
    report_err = runner.execute_case("tuning_trans_025")
    assert report_err["candidate"]["status"] == "error"
    assert report_err["qualification_verdict"]["passed"] is False
    assert any("RSS unmeasured" in f for f in report_err["qualification_verdict"]["failures"])
    assert report_err["performance"]["peak_rss_bytes"] is None
    assert report_err["performance"]["limits"]["rss_passed"] is None
    # Unmeasured crash has no exec-reset source to attribute
    assert report_err["performance"]["peak_rss_source"] == "unmeasured"
    # Failure reason is a path-free exception type, not raw message text
    assert report_err["candidate"]["reason"] == "RuntimeError"
    assert "/" not in report_err["candidate"]["reason"]
    # Non-timeout worker crash leaves timeout_passed True
    assert report_err["performance"]["limits"]["timeout_passed"] is True

    cases = [
        ("align_ok", "align", "aligned", 1),
        ("align_failed", "align", "bypassed", 1),
        ("bypass_ok", "bypass", "bypassed", 2),
        ("bypass_failed", "bypass", "aligned", 1),
        ("identity_bad_status", "identity", "error_status", 1),
        ("align_or_bypass_ok", "align_or_bypass", "aligned", 1),
        ("align_or_bypass_bad", "align_or_bypass", "unknown_status", 1),
        ("unknown_expected", "other_expected", "aligned", 1),
    ]
    for case_id, expected, status, count in cases:
        case_data = make_case(case_id, expected, count)

        def mock_spawn(m_path, stg_dir, out_json, c_count=count, c_status=status):
            _spawn_aligned(stg_dir, out_json, c_count, status=c_status)

        runner.generate_case_fn = lambda cid, c=case_data: c
        runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
        runner.spawn_worker = mock_spawn

        rep = runner.execute_case(case_id)
        assert rep["case_id"] == case_id
        assert rep["qualification_verdict"]["passed"] is False
        # Exec-reset VmHWM source is persisted per case from the candidate
        assert rep["performance"]["peak_rss_source"] == "proc_self_status_VmHWM"

    # Aligned matches identity requirement, then bad matrices and bypass identity paths
    identity_ok = make_case("identity_ok", "identity", 1)
    runner.generate_case_fn = lambda cid: identity_ok
    runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 1, status="aligned")
    rep_ok = runner.execute_case("identity_ok")
    assert rep_ok["candidate"]["status"] == "aligned"

    # Aligned with non-identity matrices triggers identity mismatch failure
    identity_bad = make_case("identity_bad", "identity", 1)
    runner.generate_case_fn = lambda cid: identity_bad
    non_identity = [[[2.0, 0.0, 0.0], [0.0, 2.0, 0.0], [0.0, 0.0, 1.0]]]
    runner.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 1, status="aligned", matrices=non_identity)
    rep_ib = runner.execute_case("identity_bad")
    assert rep_ib["qualification_verdict"]["passed"] is False

    # Identity expected and bypassed is acceptable status
    runner.generate_case_fn = lambda cid: make_case("identity_byp", "identity", 1)
    runner.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 1, status="bypassed")
    rep_iby = runner.execute_case("identity_byp")
    assert rep_iby["candidate"]["status"] == "bypassed"

    # Staged frame count mismatch raises
    def staged_empty(m_path, stg_dir, out_json):
        safe_write_json(out_json, {
            "status": "aligned",
            "matrices": [np.eye(3).tolist()],
            "viewport": [0, 0, 32, 32],
            "retained_area": 1.0,
            "staged_frame_paths": [],
        })

    runner.spawn_worker = staged_empty
    with pytest.raises(RuntimeError, match="staged frame count does not match"):
        runner.execute_case("identity_ok2")

    # Bypassed status with absent staged frame paths also fails the count guard
    runner.generate_case_fn = lambda cid: make_case("bypass_empty", "bypass", 1)

    def staged_empty_bypass(m_path, stg_dir, out_json):
        safe_write_json(out_json, {
            "status": "bypassed",
            "reason": "poor_reference",
            "matrices": [np.eye(3).tolist()],
            "viewport": [0, 0, 32, 32],
            "retained_area": 1.0,
            "staged_frame_paths": [],
        })

    runner.spawn_worker = staged_empty_bypass
    with pytest.raises(RuntimeError, match="staged frame count does not match"):
        runner.execute_case("bypass_empty")


def test_execute_case_video_parity_and_publication(tmp_path):
    dummy = make_case("post_vid_case", "bypass", 2)

    # Parity failure fails the case verdict
    out_dir = tmp_path / "out_parity"
    runner = QualificationRunner(output_dir=str(out_dir), video_enabled=True)
    runner.generate_case_fn = lambda cid: dummy
    runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 2, status="bypassed")
    with patch.object(
        tsq,
        "generate_case_videos",
        return_value={
            "before_hardcut": {"path": "v.mp4"},
            "comparison_hardcut": {"frame_count_match": False},
            "comparison_crossfade": {"frame_count_match": True},
        },
    ):
        rep_parity = runner.execute_case("post_vid_case")
    assert rep_parity["qualification_verdict"]["passed"] is False
    assert any("parity" in f.lower() for f in rep_parity["qualification_verdict"]["failures"])

    # Post-video scratch limit exceeded
    out_dir_s = tmp_path / "out_scratch"
    runner_s = QualificationRunner(output_dir=str(out_dir_s), video_enabled=True)
    runner_s.generate_case_fn = lambda cid: dummy
    runner_s.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner_s.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 2, status="bypassed")
    runner_s.scratch_limit_bytes = 100
    with patch.object(
        tsq,
        "generate_case_videos",
        return_value={
            "before_hardcut": {"path": "v.mp4"},
            "comparison_hardcut": {"frame_count_match": True},
            "comparison_crossfade": {"frame_count_match": True},
        },
    ), patch.object(tsq, "compute_tree_size", return_value=999999):
        rep_scratch = runner_s.execute_case("post_vid_case")
    assert rep_scratch["qualification_verdict"]["passed"] is False

    # Successful video generation publishes accompanying clip artifacts
    out_dir_ok = tmp_path / "out_vid_ok"
    runner_ok = QualificationRunner(output_dir=str(out_dir_ok), video_enabled=True)
    runner_ok.generate_case_fn = lambda cid: dummy
    runner_ok.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner_ok.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 2, status="bypassed")

    def gen_videos_ok(**kwargs):
        work_dir = kwargs["work_dir"]
        vdir = os.path.join(work_dir, "videos")
        os.makedirs(vdir, mode=DIR_MODE, exist_ok=True)
        safe_write_bytes(os.path.join(vdir, "clip.mp4"), b"video_data")
        return {
            "clip": {"path": "videos/clip.mp4", "sha256": "abc"},
            "comparison_hardcut": {"frame_count_match": True, "duration_match": True, "pts_match": True},
            "comparison_crossfade": {"frame_count_match": True, "duration_match": True, "pts_match": True},
        }

    with patch.object(tsq, "generate_case_videos", side_effect=gen_videos_ok):
        rep_ok = runner_ok.execute_case("post_vid_case")
    assert rep_ok["qualification_verdict"]["passed"] is True
    assert os.path.exists(os.path.join(str(out_dir_ok), "post_vid_case", "videos", "clip.mp4"))

    # Pre-publish tamper is detected after successful verification
    out_dir_t = tmp_path / "out_tamper"
    runner_t = QualificationRunner(output_dir=str(out_dir_t), video_enabled=False)
    runner_t.generate_case_fn = lambda cid: dummy
    captured: list[str] = []

    def spawn_capture(mp, sd, oj):
        _spawn_aligned(sd, oj, 2, status="bypassed")
        with open(mp, "r") as f:
            captured.append(json.load(f)[0]["path"])

    def tamper_verify(case, cand):
        with open(captured[0], "wb") as f:
            f.write(b"tampered_right_before_publish")
        return {"passed": True, "failures": [], "metrics": {}}

    runner_t.spawn_worker = spawn_capture
    runner_t.verify_case_fn = tamper_verify
    with pytest.raises(ValueError, match="Pre-publish tamper detected"):
        runner_t.execute_case("post_vid_case")


def test_execute_case_provenance_change_before_publish(tmp_path):
    dummy = make_case("change_case", "bypass", 1)
    out_dir = tmp_path / "out_change"
    runner = QualificationRunner(output_dir=str(out_dir), video_enabled=False)
    runner.generate_case_fn = lambda cid: dummy
    runner.verify_case_fn = lambda c, r: {"passed": True, "failures": [], "metrics": {}}
    runner.spawn_worker = lambda mp, sd, oj: _spawn_aligned(sd, oj, 1, status="bypassed")

    with patch.object(tsq, "collect_provenance", side_effect=[{"rev": 1}, {"rev": 1}, {"rev": 2}]):
        with pytest.raises(RuntimeError, match="qualification_code_or_profile_changed"):
            runner.execute_case("change_case")


def test_run_all_and_cli(tmp_path):
    out_dir = tmp_path / "out_cli"
    runner = QualificationRunner(output_dir=str(out_dir), video_enabled=False)

    with pytest.raises(KeyError, match="not found"):
        runner.run_all(["nonexistent_case"])

    summary = runner.run_all(["tuning_trans_025"])
    assert summary["total_cases"] == 1
    assert os.path.exists(os.path.join(str(out_dir), "summary_report.json"))

    # Default catalog run (case_ids=None) with mocked execute_case
    with patch.object(
        runner, "execute_case", return_value={"qualification_verdict": {"passed": True, "failures": []}}
    ):
        summary_all = runner.run_all(None)
    assert summary_all["total_cases"] > 0
    assert summary_all["passed_cases"] == summary_all["total_cases"]

    # CLI --worker missing args
    assert main(["--worker"]) == 2

    # CLI --worker valid args
    manifest_p = tmp_path / "worker_m.json"
    f0 = tmp_path / "f0.png"
    save_rgb_image(str(f0), np.zeros((16, 16, 3), dtype=np.uint8))
    safe_write_json(str(manifest_p), [{"path": str(f0), "sha256": compute_file_sha256(str(f0))}])
    rc_worker = main([
        "--worker",
        "--manifest",
        str(manifest_p),
        "--staging-dir",
        str(tmp_path / "stg_w"),
        "--output-json",
        str(tmp_path / "out_w.json"),
    ])
    assert rc_worker == 0
    assert (tmp_path / "out_w.json").exists()

    # CLI --list
    assert main(["--list"]) == 0

    # CLI missing --output
    assert main([]) == 2

    # CLI full run with success / failure / exception
    with patch.object(tsq.QualificationRunner, "run_all", return_value={"failed_cases": 0}):
        assert main(["--output", str(tmp_path / "c1"), "--case", "tuning_trans_025", "--no-video"]) == 0
    with patch.object(tsq.QualificationRunner, "run_all", return_value={"failed_cases": 1}):
        assert main(["--output", str(tmp_path / "c2")]) == 1
    with patch.object(tsq.QualificationRunner, "run_all", side_effect=RuntimeError("disk full")):
        assert main(["--output", str(tmp_path / "c3")]) == 1


def test_run_as_script():
    script_path = os.path.abspath(tsq.__file__)
    with patch("sys.argv", [script_path, "--list"]):
        with pytest.raises(SystemExit) as exc:
            runpy.run_path(script_path, run_name="__main__")
        assert exc.value.code == 0

def test_run_all_counts_failed_case_without_changing_its_verdict(tmp_path):
    runner = QualificationRunner(output_dir=str(tmp_path / "summary-counts"), video_enabled=False)
    runner.case_catalog_fn = lambda: [{"id": "pass"}, {"id": "fail"}]
    runner.execute_case = lambda case_id: {
        "qualification_verdict": {"passed": case_id == "pass", "failures": [] if case_id == "pass" else ["rejected"]}
    }
    summary = runner.run_all()
    assert summary["total_cases"] == 2
    assert summary["passed_cases"] == 1
    assert summary["failed_cases"] == 1
    assert summary["cases"]["fail"] == {"passed": False, "failures": ["rejected"]}
